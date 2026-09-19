// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.36;

import {Test} from "forge-std/Test.sol";
import {PoolTestBase} from "./PoolTestBase.sol";
import {Pool} from "../contracts/Pool.sol";

// Solidity layer of I.4: the MECHANICS of the rent accumulator, isolated
// from any multi-account journey. Same split as Pool.feeInForce.t.sol vs
// Pool.feeInForce.test.ts: the TypeScript layer (test/Pool.rent.test.ts)
// reproduces the real journey (approve, addLiquidity, claimRent in MRN between
// distinct accounts), this one forces time to the second with `vm.warp`
// and checks two things the network journey does not state well:
//
//   1. `_updateRent` grows `accPerShare` by EXACTLY
//      `dt * rentRate / totalSupply()` per slice (single 1e18 scale,
//      build-auction.md 4.4). This is the formula, not an observed output.
//   2. The ORDER of `_update`, OZ v5's choke point (build-auction.md E5):
//      the SENDER's accrual is captured on its PRE-transfer balance, and the
//      RECEIVER inherits NO accrual older than the moment it receives
//      the shares (mint as well as transfer).
//
// address(this) plays owner, auction (via setAuction) and LP1 at once:
// intended, we want to isolate the accumulator, not access control
// (covered on the TypeScript side).

contract PoolRentAccumulatorTest is Test, PoolTestBase {

  uint256 internal constant SEED = 100e8;      // seed per leg -> supply 3e10
  uint256 internal constant EPOCH = 14400;     // EPOCH_DURATION, see PoolTestBase
  uint256 internal constant RENT = 14400e18;   // rentRate lands exactly on 1e36
  uint256 internal constant SCALE = 1e18;

  address internal constant LP2 = address(0xB0B2);

  function setUp() public override {
    super.setUp();
    pool.setAuction(address(this)); // the test plays the auction
    pool.addLiquidity(0, SEED, 0);  // address(this) becomes LP1
  }

  function _notify(uint256 amount) internal {
    // M2 (I.7): the Pool PULLS, the Auction no longer PUSHES. `address(this)`
    // plays the auction (see setUp), it received all the MRN minted by the
    // MRN deployer (direct transfer to the test contract, or via MRN
    // pre-mint). The approval is set here, exactly the `max`
    // sufficient for a single notifyRent. Section V of
    // Pool.rent.test.ts sets `max` and checks solvency to the cent
    // exactly.
    mrn.approve(address(pool), amount);
    pool.notifyRent(amount);
  }

  // Minimal touch that triggers `_updateRent` without reseeding the stream or
  // moving totalSupply: a zero transfer to self.
  function _touch() internal {
    pool.transfer(address(this), 0);
  }

  // --- 1. The accumulator formula ----------------------------------------

  function test_UpdateRent_AccumulatorGrowsByExactlyDtRateOverSupply() public {
    _notify(RENT);
    uint256 rate = pool.rentRate();          // (RENT + 0) * 1e18 / EPOCH
    uint256 supply = pool.totalSupply();
    uint256 start = pool.rentLastUpdate();

    uint256 dt = EPOCH / 4;
    vm.warp(start + dt);
    _touch();

    // build-auction.md 4.4: accPerShare += dt * rentRate / totalSupply().
    assertEq(
      pool.accPerShare(),
      dt * rate / supply,
      "accPerShare must follow dt * rentRate / totalSupply (single 1e18 scale)"
    );
  }

  function test_UpdateRent_TwoTranchesSumToTheWholeStream() public {
    _notify(RENT);
    uint256 rate = pool.rentRate();
    uint256 supply = pool.totalSupply();
    uint256 start = pool.rentLastUpdate();

    vm.warp(start + EPOCH / 3);
    _touch();
    vm.warp(start + EPOCH);
    _touch();

    // Over the whole mandate, the accumulator equals EPOCH * rentRate / supply,
    // and rentRate * EPOCH / 1e18 == RENT: the whole stream is distributed.
    assertEq(pool.accPerShare(), EPOCH * rate / supply, "sum of slices == whole stream");
    assertEq(rate * EPOCH / SCALE, RENT, "rentRate * EPOCH / 1e18 returns the notified amount");
  }

  // --- 2. The order of `_update` (build-auction.md E5) ------------------

  function test_UpdateOnTransfer_SenderKeepsPreTransferAccrual_ReceiverGetsNothingPrior() public {
    _notify(RENT);
    uint256 rentEnd = pool.rentEnd();
    vm.warp(rentEnd - EPOCH / 2); // mid-stream

    uint256 balPre = pool.balanceOf(address(this));
    pool.transfer(LP2, balPre);

    uint256 acc = pool.accPerShare();

    // Sender: accrual captured on the PRE-transfer balance (its debt was 0).
    assertEq(
      pool.rentPending(address(this)),
      balPre * acc / SCALE,
      "the sender keeps the accrual of the period in which they held the shares"
    );
    // New receiver: NO accrual older than the transfer.
    assertEq(pool.rentPending(LP2), 0, "le receiver n'herite d'aucun accru anterieur");
    // Its debt starts from the current accumulator.
    assertEq(pool.rentDebt(LP2), balPre * acc / SCALE, "receiver debt = received balance * accPerShare / 1e18");
  }

  function test_UpdateOnMint_LateDepositorHasNoClaimOnEarlierRent() public {
    _notify(RENT);
    uint256 rentEnd = pool.rentEnd();
    vm.warp(rentEnd - EPOCH / 2);

    // LP2 funds itself and deposits mid-stream.
    wbtc.transfer(LP2, SEED);
    cbbtc.transfer(LP2, SEED);
    lbtc.transfer(LP2, SEED);
    vm.startPrank(LP2);
    wbtc.approve(address(pool), SEED);
    cbbtc.approve(address(pool), SEED);
    lbtc.approve(address(pool), SEED);
    pool.addLiquidity(0, SEED, 0);
    vm.stopPrank();

    assertEq(pool.rentPending(LP2), 0, "a mid-stream deposit gives no claim on the first half");
    assertEq(
      pool.rentDebt(LP2),
      pool.balanceOf(LP2) * pool.accPerShare() / SCALE,
      "the new LP's debt starts from the current accumulator"
    );
  }

  function test_UpdateOnBurn_HolderKeepsAccrualOnPreBurnBalance() public {
    _notify(RENT);
    uint256 rentEnd = pool.rentEnd();
    vm.warp(rentEnd - EPOCH / 2);

    uint256 balPre = pool.balanceOf(address(this));
    uint256[3] memory minOut;
    pool.removeLiquidity(balPre, minOut);

    assertEq(pool.balanceOf(address(this)), 0, "all shares burned");
    assertEq(
      pool.rentPending(address(this)),
      balPre * pool.accPerShare() / SCALE,
      "the accrual is frozen on the pre-burn balance (its debt was 0)"
    );
  }

  // --- 3. claimable(address): the view returns what claimRent transfers ----

  // claimable(u) must return, to the wei, what claimRent() transfers in
  // the same stride. This is the equality that the differential Foundry invariant I.6
  // will generalise; here we pin it on a concrete journey. address(this)
  // holds the LP1 shares set at setUp (see file header), so the
  // claimant is the test contract itself: neither a distinct account nor
  // vm.prank. `claimable` projects the accumulator via `_accProjected()` at
  // block.timestamp; `claimRent` calls `_updateRent()` which writes this
  // same projection then reads accPerShare. No warp between the two: same
  // timestamp, hence exact equality, not merely approximate.
  function test_ClaimableMatchesClaimRentTransfer() public {
    _notify(RENT);
    uint256 start = pool.rentLastUpdate();
    vm.warp(start + EPOCH / 2); // mid-stream: the live accrual is non-zero

    uint256 quoted = pool.claimable(address(this));
    assertGt(quoted, 0, "fixture: claimable must be nonzero to test the equality");

    uint256 balBefore = mrn.balanceOf(address(this));
    pool.claimRent();
    assertEq(
      mrn.balanceOf(address(this)) - balBefore,
      quoted,
      "claimable(u) must return exactly what claimRent() transfers"
    );
  }

  // claimable == 0 -> claimRent() reverts ZeroRentOwed. LP2 never held
  // shares: its view is zero and the pull must revert. This is the revert
  // surface the differential invariant will also cover (a zero view
  // authorises no transfer).
  function test_ClaimRentRevertsWhenClaimableIsZero() public {
    _notify(RENT);
    vm.warp(pool.rentLastUpdate() + EPOCH / 2);

    assertEq(pool.claimable(LP2), 0, "LP2 without shares: claimable must be zero");

    vm.prank(LP2);
    vm.expectRevert(Pool.ZeroRentOwed.selector);
    pool.claimRent();
  }

  // --- 4. M2 (I.7): pull from the Auction, approval guard ----

  // M2: the Pool PULLS, the Auction no longer PUSHES. Without approval from
  // the Auction (here `address(this)`) to the Pool, `safeTransferFrom`
  // reverts `ERC20InsufficientAllowance` and the whole `notifyRent`
  // is rolled back (CEI: no state effect committed). This is the loud
  // failure documented in I.7 #10, preferable to a silent over-declaration
  // by the Auction (the old push masked the missing approval:
  // a _settle reverting after the burn left the Auction
  // short of its 30%).
  //
  // No approval set in the harness: `address(this)` never
  // called `mrn.approve(address(pool), ...)`. Only `_notify`
  // sets the necessary approval, and the test below does not go
  // through it.
  function test_NotifyRentRevertsWithoutApproval() public {
    uint256 amount = 1e18;
    // setUp already seeded the pool (l. 39: `pool.addLiquidity(0, SEED, 0)`),
    // so the `else` branch (stream re-base) is already taken: here we see
    // the pull revert after rentRate, rentEnd, rentLastUpdate and
    // RentNotified have been set. CEI guarantees nothing that
    // precedes is committed.
    assertEq(mrn.allowance(address(this), address(pool)), 0, "no approval set by default");

    vm.expectRevert(); // ERC20InsufficientAllowance(address(pool), 0, 1e18)
    pool.notifyRent(amount);
  }
}
