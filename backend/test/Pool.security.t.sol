// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.36;

import {Test} from "forge-std/Test.sol";
import {PoolTestBase} from "./PoolTestBase.sol";
import {Pool} from "../contracts/Pool.sol";
import {MRN} from "../contracts/MRN.sol";
import {MockReentrantBTC} from "../contracts/MockReentrantBTC.sol";

// Non-regression suite for the four audit findings carried by
// Pool.sol that need no multi-account orchestration: F5 (the running
// rent burned into the dead address), F6 (the owner preempts every
// mandate), F7 (`setFee` unreachable during epoch 0), F8 (seeding
// without a uint72 overflow guard).
//
// Why Solidity and not TypeScript, here. All four are stated in TIME
// and INTERNAL STATE, never in user journeys. F5 requires emptying the
// pool IN THE MIDDLE of a rent stream and holding the clock to the
// second to compare a carry-over to the wei. F7 requires reaching a
// state the contract makes structurally unreachable through its own
// inputs (`managerOf[0]` CANNOT be written by `setManager`, whose guard
// is `_epoch > currentEpoch()`) and only `vm.store` gives access. F8
// requires a deposit beyond 2^72 - 1, out of reach of the 21M cap of
// `MockWrappedBTC`. F6 is the only one of the four that could have
// lived in TypeScript; it stays here to keep the four guards in a single
// file readable in one go. The network journey of rent and fees
// stays covered by test/Pool.rent.test.ts and
// test/Pool.setFee.test.ts, per the split described in
// test/README.md.
//
// Each test has two parts: the comment describes the attack AS IT
// SUCCEEDED before the fix, and the assertion pins what the contract
// does now.

// ---------------------------------------------------------------------------
// F5: The running rent burned into the dead address
//
// The attack as it succeeded: if all LPs exit during a stream,
// `totalSupply()` falls back to `MINIMUM_LIQUIDITY`, the 1000 shares of
// the dead address, which will never claim anything. Time kept passing.
// `_updateRent` still advanced `accPerShare` by `dt * rentRate /
// totalSupply`: the whole tail of the stream was attributed to the dead
// address, hence lost for good. The `rentLeftOver` guard only covered
// the case where `notifyRent` lands on an ALREADY empty pool, not the
// one where the pool empties DURING the stream. No malice was needed:
// all LPs merely had to leave, which the protocol guarantees they can
// do at any time, even when paused.
// ---------------------------------------------------------------------------

contract PoolRentLeftOverOnEmptyPoolTest is Test, PoolTestBase {

  uint256 internal constant SEED = 100e8;
  uint256 internal constant EPOCH = 14400;
  uint256 internal constant RENT = 14400e18; // rentRate lands on exactly 1e36
  uint256 internal constant SCALE = 1e18;

  address internal constant LP2 = address(0xB0B2);

  // Instant of the LPs' full exit, and instant of the wake-up. The slice
  // [exitTs, wakeTs] is the one that used to be lost.
  uint256 internal exitTs;
  uint256 internal wakeTs;

  function setUp() public override {
    super.setUp();
    pool.setAuction(address(this)); // the test plays the auction
    pool.addLiquidity(0, SEED, 0);  // address(this) becomes the sole LP
  }

  function _notify(uint256 amount) internal {
    mrn.approve(address(pool), amount);
    pool.notifyRent(amount);
  }

  // Minimal touch that triggers `_updateRent` without moving totalSupply:
  // a zero transfer to self. Same convention as
  // test/Pool.rent.t.sol.
  function _touch() internal {
    pool.transfer(address(this), 0);
  }

  // Seed the stream, let a quarter epoch run, make the sole LP exit,
  // then let another quarter epoch run on a pool where only the dead
  // address holds shares.
  function _emptyThePoolMidStream() internal {
    _notify(RENT);
    uint256 start = pool.rentLastUpdate();

    exitTs = start + EPOCH / 4;
    vm.warp(exitTs);
    uint256[3] memory minOut;
    pool.removeLiquidity(pool.balanceOf(address(this)), minOut);

    wakeTs = start + EPOCH / 2;
    vm.warp(wakeTs);
  }

  function test_FixtureLeavesOnlyTheDeadAddressHoldingShares() public {
    // Explicit precondition: without it, the following tests would pass
    // on a pool that is still populated and would establish nothing.
    _emptyThePoolMidStream();

    assertEq(
      pool.totalSupply(),
      pool.MINIMUM_LIQUIDITY(),
      "fixture: after the full exit, only the dead address's 1000 shares must remain"
    );
  }

  function test_AccPerShareDoesNotAdvanceWhileOnlyTheDeadAddressHoldsShares() public {
    // THE truth of F5. Before, this value rose by `dt * rentRate /
    // 1000`, and every unit earned was a unit owed to an address
    // that will never claim.
    _emptyThePoolMidStream();
    uint256 accAtExit = pool.accPerShare();

    _touch(); // triggers `_updateRent` on the empty pool

    assertEq(
      pool.accPerShare(),
      accAtExit,
      "F5: the accumulator must not advance when only the dead address holds shares"
    );
  }

  function test_TheRentOfTheEmptyPeriodIsParkedInRentLeftOver() public {
    // The other half of F5: the rent is not merely subtracted from the
    // dead address, it is CONSERVED. A fix that would just freeze
    // `accPerShare` without carrying the slice over would lose exactly the
    // same MRN, more quietly.
    _emptyThePoolMidStream();
    uint256 rate = pool.rentRate();

    _touch();

    assertEq(
      pool.rentLeftOver(),
      (wakeTs - exitTs) * rate / SCALE,
      "F5: the slice elapsed on an empty pool must be carried into rentLeftOver, to the wei"
    );
  }

  function test_RentLastUpdateIsRecalibratedSoTheTrancheIsCountedOnce() public {
    // The carry-over trap: if `rentLastUpdate` did not advance, the same
    // slice would be re-carried on every touch and `rentLeftOver` would
    // inflate with no counterpart.
    _emptyThePoolMidStream();
    _touch();
    uint256 parkedOnce = pool.rentLeftOver();

    _touch(); // second touch, at the SAME instant

    assertEq(
      pool.rentLeftOver(),
      parkedOnce,
      "F5: a second touch at the same instant must carry nothing more"
    );
  }

  function test_ClaimableAgreesWithTheWritingPathOnAnEmptyPool() public {
    // The trap flagged by the audit: `_accProjected` is shared between
    // `claimable()` and the writer path. If the F5 condition were only
    // set on the writer side, the view would promise the dead address a
    // rent that `claimRent` would never pay. So query the view on the dead
    // address itself, the only remaining holder.
    //
    // The assertion is taken on the WRITTEN accumulator, not on a second
    // read of the view. Comparing `claimable()` before and after a touch
    // would discriminate NOTHING: on the unfixed contract, the touch
    // advances `accPerShare` to the value the view already projected, and
    // both reads would coincide just as well. What separates the two
    // contracts is the gap between the PROJECTION and the state written
    // after a quarter epoch elapsed empty: zero here, strictly positive
    // before the fix.
    _emptyThePoolMidStream();
    address dead = 0x000000000000000000000000000000000000dEaD;

    assertEq(
      pool.claimable(dead),
      pool.balanceOf(dead) * pool.accPerShare() / SCALE,
      "F5: claimable() must not project anything beyond the written accumulator when only the dead address holds shares"
    );
  }

  function test_TheParkedRentIsFoldedIntoTheNextStream() public {
    // The purpose of the carry-over: the rent joins the next stream and
    // lands on real LPs. Without this last step, `rentLeftOver` would be
    // a graveyard rather than a waiting room.
    _emptyThePoolMidStream();
    _touch();
    uint256 parked = pool.rentLeftOver();
    assertGt(parked, 0, "fixture: the carried slice must be nonzero");

    // An LP comes back, then the auction notifies a new stream.
    wbtc.transfer(LP2, SEED);
    cbbtc.transfer(LP2, SEED);
    lbtc.transfer(LP2, SEED);
    vm.startPrank(LP2);
    wbtc.approve(address(pool), SEED);
    cbbtc.approve(address(pool), SEED);
    lbtc.approve(address(pool), SEED);
    pool.addLiquidity(0, SEED, 0);
    vm.stopPrank();

    uint256 leftOverBeforeNotify = pool.rentLeftOver();
    uint256 tailBeforeNotify = pool.rentRate() * (pool.rentEnd() - block.timestamp) / SCALE;
    _notify(RENT);

    assertEq(
      pool.rentRate(),
      (RENT + leftOverBeforeNotify + tailBeforeNotify) * SCALE / EPOCH,
      "F5: the new rate must include the carried slice, otherwise the carry is pointless"
    );
  }
}

// ---------------------------------------------------------------------------
// F6: The owner can preempt every mandate
//
// The attack as it succeeded: while `auction` is `address(0)`, the
// owner could name a manager for ANY future epoch, as many times as
// wanted, and `managerOf` is never rewritable. A malicious owner
// reserved the next N mandates before plugging in the auction;
// every settlement of those epochs then hit `ManagerAlreadySet`
// inside `_settle`, replaying exactly the F1 brick with another
// trigger.
// ---------------------------------------------------------------------------

contract PoolOwnerEpochBoundTest is Test, PoolTestBase {

  address internal constant SQUATTER = address(uint160(0x5A11));

  function test_OwnerCannotNominateBeyondTheNextEpoch() public {
    // The squat, played as is: the owner targets epoch 2 while the
    // current epoch is 0. The error carries the ceiling, so the caller
    // knows where to stop without rereading the contract.
    vm.expectRevert(abi.encodeWithSelector(Pool.OwnerEpochTooFar.selector, uint256(1)));
    pool.setManager(2, SQUATTER);
  }

  function test_OwnerCannotReserveAFarAwayMandate() public {
    // The long form of the same attack, the one from the attack script:
    // ten mandates ahead. The guard does not depend on distance.
    vm.expectRevert(abi.encodeWithSelector(Pool.OwnerEpochTooFar.selector, uint256(1)));
    pool.setManager(10, SQUATTER);
  }

  function test_OwnerCanStillNominateTheNextEpoch() public {
    // The counterpart, without which the guard would close the seeding:
    // the owner path stays open on the next epoch, the only one the
    // auction has not yet had time to take care of.
    pool.setManager(1, SQUATTER);

    assertEq(
      pool.managerOf(1),
      SQUATTER,
      "F6: the seeding route must stay open on currentEpoch() + 1"
    );
  }

  function test_TheOwnerBoundMovesWithTheClockNotWithTheCaller() public {
    // What the guard really costs the owner: one epoch of real time per
    // mandate. The ceiling follows the clock, it is not negotiable.
    vm.warp(pool.GENESIS() + 9 * pool.EPOCH_DURATION());
    pool.setManager(10, SQUATTER);

    assertEq(
      pool.managerOf(10),
      SQUATTER,
      "F6: epoch 10 becomes nameable once epoch 9 has begun, not before"
    );
  }

  function test_TheAuctionPathIsNotBoundByF6() public {
    // The guard targets ONLY the seeding path. The auction derives
    // `pendingEpoch` solely from its own `sellingEpoch`, always equal to
    // `currentEpoch() + 1`: imposing a second ceiling on it would create
    // a second clock to keep in sync. Here `address(this)` is plugged in
    // as the auction and targets epoch 5.
    pool.setAuction(address(this));
    pool.setManager(5, SQUATTER);

    assertEq(
      pool.managerOf(5),
      SQUATTER,
      "F6: the auction route is not bounded, the guard targets only the owner seeding"
    );
  }
}

// ---------------------------------------------------------------------------
// F7: `setFee` unreachable during epoch 0
//
// The attack as it succeeded: it is not one, it is a denial of
// service against the protocol itself: `lastSetFeeEpoch` was 0 at
// initialization and `currentEpoch()` is 0 during the first epoch.
// The guard `require(lastSetFeeEpoch != epoch,
// FeeAlreadySetThisEpoch())` was therefore FALSE from the start, and
// the epoch 0 manager received `FeeAlreadySetThisEpoch` without having
// written anything. Symmetrically, `feeInForce()` took the mandate
// branch throughout epoch 0, on a value nobody had
// chosen.
//
// The state tested here, `managerOf[0]` nonzero, is STRUCTURALLY
// unreachable through the contract's inputs: `setManager` requires
// `_epoch > currentEpoch()`, so epoch 0 will never have an elected
// manager. It is set with `vm.store`, and the slot is found by scanning
// rather than hard-coding a number that the slightest field reordering
// would silently invalidate. Same approach as the `_findFeeSlot()` of
// test/Pool.feeInForce.t.sol.
// ---------------------------------------------------------------------------

contract PoolFirstEpochFeeTest is Test, PoolTestBase {

  address internal constant MANAGER = address(uint160(0xA11CE));
  uint256 internal constant MANDATE_FEE_NUM = 3; // in the band, != nominal (5)

  // Scan the first thirty slots for the `managerOf` mapping, and write
  // MANAGER there for epoch 0. A mapping declared at slot `s` stores its
  // key `k` at `keccak256(abi.encode(k, s))`. Every visited slot is
  // restored before moving to the next, except the right one.
  function _forgeManagerOfEpochZero() internal {
    for (uint256 s = 0; s < 30; s++) {
      bytes32 entry = keccak256(abi.encode(uint256(0), s));
      bytes32 original = vm.load(address(pool), entry);
      vm.store(address(pool), entry, bytes32(uint256(uint160(MANAGER))));
      if (pool.managerOf(0) == MANAGER) return;
      vm.store(address(pool), entry, original);
    }
    revert("probe: managerOf mapping not found in slots 0..29");
  }

  function test_LastSetFeeEpochIsSeededToTheNeverSetSentinel() public view {
    // The fix, read directly. The default zero was a REAL epoch number,
    // and that is the whole problem: a sentinel must lie outside the domain
    // it flags.
    assertEq(
      uint256(pool.lastSetFeeEpoch()),
      uint256(type(uint32).max),
      "F7: the constructor must set the sentinel 'no mandate fee ever set'"
    );
  }

  function test_TheSentinelDoesNotCollideWithTheFirstEpoch() public view {
    // The property that matters, stated without reference to the chosen
    // value: a contract that replaced the sentinel with another
    // out-of-domain value would still pass here, and that is intended.
    assertTrue(
      uint256(pool.lastSetFeeEpoch()) != pool.currentEpoch(),
      "F7: the sentinel must not coincide with the current epoch at deployment"
    );
  }

  function test_TheFirstEpochManagerCanSetTheFee() public {
    // THE truth of F7, played on the state the contract cannot produce
    // itself. Before, this call reverted `FeeAlreadySetThisEpoch` without
    // any rate having been written.
    _forgeManagerOfEpochZero();
    vm.warp(pool.GENESIS() + 1); // offset 1 s, below PRIORITY_WINDOW (12 s)

    vm.prank(MANAGER);
    pool.setFee(MANDATE_FEE_NUM);

    assertEq(
      pool.feeInForce(),
      MANDATE_FEE_NUM,
      "F7: the epoch 0 manager must be able to set their fee once"
    );
  }

  function test_TheUnicityGuardStillClosesAfterTheFirstWrite() public {
    // The counterpart: the sentinel opens the door ONCE, it does not
    // disable it. A fix that simply removed the guard would pass the
    // previous test and fail this one.
    _forgeManagerOfEpochZero();
    vm.warp(pool.GENESIS() + 1);
    vm.prank(MANAGER);
    pool.setFee(MANDATE_FEE_NUM);

    vm.warp(pool.GENESIS() + 2);
    vm.expectRevert(Pool.FeeAlreadySetThisEpoch.selector);
    vm.prank(MANAGER);
    pool.setFee(MANDATE_FEE_NUM + 1);
  }

  function test_FeeInForceIsNominalDuringTheFirstEpochBeforeAnySetFee() public view {
    // The other reader of `lastSetFeeEpoch`. Before, the comparison was
    // true at epoch 0 and the view took the mandate branch; the figure
    // coincided by accident, because the constructor sets
    // `feeNum = NOMINAL_FEE_NUM`. The sentinel makes the fallback explicit.
    assertEq(
      pool.feeInForce(),
      pool.NOMINAL_FEE_NUM(),
      "F7: with no mandate fee, the view must take the nominal branch from epoch 0"
    );
  }
}

// ---------------------------------------------------------------------------
// F8: Seeding without a uint72 overflow guard
//
// The attack as it succeeded: unreachable with the current basket, and
// that is precisely the point: the `supply == 0` branch of
// `addLiquidity` did `_setReserves(uint72(amounts[0]), ...)` without the
// `require(... <= type(uint72).max, ReserveOverflow())` that the normal
// branch applies. A deposit beyond 2^72 - 1 would therefore have been
// truncated SILENTLY: the depositor received `3 * _amount -
// MINIMUM_LIQUIDITY` shares on a pool whose reserves only recorded the
// remainder modulo 2^72. The 21M cap of WBTC/cbBTC/LBTC made it
// unreachable, but that was an implicit dependency on the TOKEN, not an
// invariant of the POOL.
//
// The demonstration requires an 8-decimal token WITHOUT a cap:
// `MockWrappedBTC` stops at 21M (2.1e15), far below 2^72
// (4.7e21). `MockReentrantBTC` has no cap and satisfies the Pool
// constructor guards (three distinct nonzero addresses, 8
// decimals, distinct from MRN).
// ---------------------------------------------------------------------------

contract PoolBootstrapOverflowTest is Test {

  MockReentrantBTC internal t0;
  MockReentrantBTC internal t1;
  MockReentrantBTC internal t2;
  MRN internal mrn;
  Pool internal pool;

  uint256 internal constant OVER_UINT72 = uint256(type(uint72).max) + 1;

  function setUp() public {
    t0 = new MockReentrantBTC("Uncapped BTC 0", "uBTC0");
    t1 = new MockReentrantBTC("Uncapped BTC 1", "uBTC1");
    t2 = new MockReentrantBTC("Uncapped BTC 2", "uBTC2");
    mrn = new MRN();

    address[3] memory tokens = [address(t0), address(t1), address(t2)];
    pool = new Pool(tokens, 14400, 12, 1, 5, address(0xBEEF), address(mrn), address(this));

    t0.mint(address(this), OVER_UINT72);
    t1.mint(address(this), OVER_UINT72);
    t2.mint(address(this), OVER_UINT72);
    t0.approve(address(pool), type(uint256).max);
    t1.approve(address(pool), type(uint256).max);
    t2.approve(address(pool), type(uint256).max);
  }

  function test_BootstrapAboveTheUint72CeilingRevertsReserveOverflow() public {
    // The deposit that used to overflow silently. The guard now speaks,
    // with the SAME error as the normal branch: a caller need not know
    // which branch it went through.
    vm.expectRevert(Pool.ReserveOverflow.selector);
    pool.addLiquidity(0, OVER_UINT72, 0);
  }

  function test_BootstrapAtTheUint72CeilingIsStillAccepted() public {
    // The boundary, open side. A guard written with `<` instead of
    // `<=` would pass the previous test and wrongly close the largest
    // representable deposit.
    pool.addLiquidity(0, uint256(type(uint72).max), 0);

    assertEq(
      uint256(pool.reserves(0)),
      uint256(type(uint72).max),
      "F8: the exact ceiling must remain depositable, the guard bounds, it does not truncate"
    );
  }
}
