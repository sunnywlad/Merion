// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.36;

import {Test} from "forge-std/Test.sol";
import {PoolTestBase} from "./PoolTestBase.sol";
import {Pool} from "../contracts/Pool.sol";
import {MockWrappedBTC} from "../contracts/MockWrappedBTC.sol";

// Solidity layer of step I.2: the cross-multiplied bounds and the fee
// conservation invariant.
//
// This file is split into four sections, in the order they were added
// as migration I.2 progressed:
//
//   I]   Cross-multiplied bounds (test 5.2.4 + 10d)
//   II]  Deployment with a non-divisible FEE_DEN (test 10e)
//   III] Invariant I1: the pool's ERC-20 balances always cover the
//         reserves plus the two fee registries (build-auction.md 7.2
//         I1, step 8)
//   IV]  FEE_DEN migrations: the floor drift carries its unit (10e
//         part 2)
//
// The context of each section is in its header.

abstract contract FeeSplitTestBase is Test, PoolTestBase {

  // The manager of this file's mandates. A fixed address, distinct
  // from address(this) (the test contract is the pool owner, and
  // conflating the two would make the setFee access-control guard pass
  // for the wrong reason; see Pool.setFee.t.sol for the full
  // justification).
  address internal constant MANAGER = address(uint160(0xA11CE));

  function _warpTo(uint256 epoch, uint256 offset) internal {
    vm.warp(pool.GENESIS() + epoch * pool.EPOCH_DURATION() + offset);
  }

  // Seed at 1e10 on each leg. This is the value of all the other
  // TypeScript suites (SEED_AMOUNT = 100e8 = 1e10), and the minimal
  // condition for the swaps below to stay within the bands.
  function _seedBalancedPool() internal {
    pool.addLiquidity(0, 1e10, 0);
  }

  // _seedSkewedPool unbalances the pool with a preliminary swap that stays
  // within the bands. The swap goes from token0 to token2, making
  // token0 abundant and token2 scarce. Final reserves approx
  // [1.21e10, 1e10, 0.79e10], all within the 13-53 % band.
  function _seedSkewedPool() internal {
    pool.addLiquidity(0, 1e10, 0);
    pool.swap(0, 1e9, 2, 0);
  }

  // Set a manager for mandate `epoch`, carry the clock to the start of
  // this mandate, and call setFee(feeNum) if feeNum != 0.
  function _setManagerAndSetFee(uint256 epoch, uint256 feeNum) internal {
    pool.setManager(epoch, MANAGER);
    _warpTo(epoch, 0);
    if (feeNum > 0) {
      vm.prank(MANAGER);
      pool.setFee(feeNum);
    }
  }
}

// ---------------------------------------------------------------------------
// I] Cross-multiplied bounds (test 5.2.4 + 10d)
//
// Three bounds live in the contract, each hard-coded in its own unit
// (FEE_NUM over FEE_DEN, TOL_BPS over TOL_DEN, BPS over 10000). The
// following tests assert the INDEPENDENCE of these units by showing
// that the cross products do not telescope: a 50 bp (MAX_FEE_NUM *
// 10000) does not give the same result as a 50 bp (MAX_FEE_NUM *
// FEE_DEN). If a unit were silently replaced by another, one of these
// tests would fail. It is also the guard against a future
// refactoring that would try to factor out the
// denominators.
// ---------------------------------------------------------------------------

contract FeeSplitBoundednessTest is FeeSplitTestBase {

  function test_MaxFeeNumAsBpsEqualsFiftyBps() public view {
    // 50 bp in absolute value, over FEE_DEN. MAX_FEE_NUM = 50, FEE_DEN =
    // 10000, so 50 * 10000 = 5e5 = 50 * FEE_DEN. The protocol ceiling is
    // indeed 0.50 % of the swapper, never more.
    assertEq(
      pool.MAX_FEE_NUM() * 10000,
      50 * pool.FEE_DEN(),
      "MAX_FEE_NUM * 10000 must equal 50 * FEE_DEN (MAX_FEE_NUM is coded in bp, not as a fraction of FEE_DEN)"
    );
  }

  function test_MinFeeNumAsBpsEqualsOneBp() public view {
    // 1 bp in absolute value, over FEE_DEN. MIN_FEE_NUM is set at
    // construction, and the test Pool.constructor.test.ts II.B already pins
    // that _minFeeNum = 1 is accepted. This test fixes the SAME bound from
    // the unit's point of view, by showing that the contract did not rescale
    // the band to save a storage word.
    assertEq(
      pool.MIN_FEE_NUM() * 10000,
      1 * pool.FEE_DEN(),
      "MIN_FEE_NUM * 10000 must equal 1 * FEE_DEN (1 bp hard-coded, never 0)"
    );
  }

  function test_UnbalanceTolBpsTimes10000EqualsTwoHundredTps() public view {
    // 200 bps = 2 % in absolute value, over TOL_DEN (10000). The dead band
    // of the directional surcharge is indeed 2 %, and it is a contract
    // constant, not a deployment parameter. If a future refactoring
    // decided to expose UNBALANCE_TOL_BPS as a parameter, this test would
    // have to break, but its "hard-coded" nature is today a property of
    // the design.
    assertEq(
      pool.UNBALANCE_TOL_BPS() * 10000,
      200 * pool.TOL_DEN(),
      "UNBALANCE_TOL_BPS * 10000 must equal 200 * TOL_DEN (the dead band is hard-coded at 2 %)"
    );
  }
}

// ---------------------------------------------------------------------------
// II] Deployment with a non-divisible FEE_DEN (test 10e)
//
// The idea is to deploy a pool with a fee denominator that does not
// divide the bounds exactly, to verify that the constructor bounds in
// ABSOLUTE value and not as a fraction of FEE_DEN. In practice
// FEE_DEN is `constant` (Pool.sol:36), so it CANNOT be modified after
// deployment. The usual route (a fork wrapper) would need an external
// fixture, which is out of the scope
// of this file.
//
// The section is therefore documented as a FIXME and the test is
// systematically skipped. The migration (section IV) tries another
// route.
// ---------------------------------------------------------------------------

contract FeeSplitFeeDenNotDivisibleTest is FeeSplitTestBase {

  function test_MinFeeNumZeroIsAcceptedAsZeroBp() public {
    // FIXME: FEE_DEN is constant (Pool.sol:36), so a pool cannot be
    // deployed with a different denominator. This test cannot be
    // run without modifying Pool.sol, which is out of the scope
    // of I.2. The skip below is this file's explicit position:
    // the migration is documented in section IV, and this test would
    // come back into play when the fork or the FEE_DEN
    // parameterization is added.
    vm.skip(true);
  }
}

// ---------------------------------------------------------------------------
// III] Invariant I1: fee conservation
//
// The core of step 8 of the plan (build-auction.md 7.2 I1): for each
// token, the pool's ERC-20 balance covers its reserve plus the accrued
// and not yet withdrawn fees. This is the property that closes the
// silent regression "the pool promises more fees than it has money",
// and the basis on which the guarantee
// "claimManagerFees / claimProtocolFees will not revert for lack of
// funds" rests.
//
// Two invariants:
//
//   A) balance >= reserves + protocolFeesOwed + sum(feesOwed[m]):
//      for each token, the pool has not committed beyond its funds.
//      This is the invariant of the EXISTENCE of withdrawals.
//
//   B) strict conservation: the difference between the balance change
//      and the reserve change equals the registry change, on any
//      swap. This is the ACCOUNTING invariant, stronger than A: not
//      only does the pool cover its commitments, it also holds no
//      "phantom" money that the registries would not
//      trace.
// ---------------------------------------------------------------------------

contract FeeSplitInvariantTest is FeeSplitTestBase {

  // The Foundry invariant requires an explicit target. It is the pool
  // itself, set before the handler's setUp.
  function setUp() public override {
    super.setUp();
    targetContract(address(this));
  }

  // No handler: the invariant is set directly on the final state of the
  // pool, after a sequence of calls. To be as robust as a classic
  // Foundry invariant, a handler would be needed, but the scope of
  // this file is limited to migration I.2 and the full handler
  // belongs to Pool.invariant.t.sol. The tests below therefore use
  // sequences set up
  // by hand.

  function _totalOwedForToken(uint256 tokenIndex) internal view returns (uint256) {
    // Sum over all managers (in practice, 0 or 1 on this fixture) of the
    // registry feesOwed[m][tokenIndex]. The mapping is iterable in
    // theory but not in Solidity; we use the fact that only MANAGER is
    // likely to be named in our tests, and address(0) accumulates
    // nothing
    // (Pool.sol:354).
    return pool.feesOwed(MANAGER, tokenIndex) + pool.feesOwed(address(0), tokenIndex);
  }

  function _balanceCoversReservesAndOwed() internal view {
    for (uint256 i = 0; i < 3; i++) {
      uint256 bal;
      if (i == 0) bal = wbtc.balanceOf(address(pool));
      else if (i == 1) bal = cbbtc.balanceOf(address(pool));
      else bal = lbtc.balanceOf(address(pool));
      uint256 reserve = pool.reserves(i);
      uint256 owed = pool.protocolFeesOwed(i) + _totalOwedForToken(i);
      assertGe(
        bal,
        reserve + owed,
        string.concat(
          "I1 : balanceOf(pool, token", vm.toString(i),
          ")=", vm.toString(bal),
          " < reserves+owed = ", vm.toString(reserve + owed)
        )
      );
    }
  }

  // Sequence 1: a balanced swap on a pool with no manager, followed by
  // a claimProtocolFees. After the claim, the invariant still holds:
  // the balance dropped by the claim amount, and so did the registry,
  // by construction (CEI: zeroing
  // before the transfer).
  function test_InvariantI1_BalanceCoversReservesAndOwed_AfterSwapAndClaim() public {
    _seedBalancedPool();

    // A swap, which credits protocolFeesOwed[0] with protocolCut.
    pool.swap(0, 1e8, 1, 0);

    _balanceCoversReservesAndOwed();

    // A claim, which empties protocolFeesOwed[0] and decrements the
    // pool balance by the same amount.
    pool.claimProtocolFees(0);

    _balanceCoversReservesAndOwed();
  }

  // Sequence 2: a swap on a pool with a manager set, which credits
  // feesOwed[manager][0] AND protocolFeesOwed[0], followed by a
  // claimManagerFees then a claimProtocolFees. The invariant holds
  // at each step, which verifies that the contract's double write
  // (Pool.sol:354-358) does not create a phantom
  // commitment.
  function test_InvariantI1_BalanceCoversReservesAndOwed_WithManagerAndBothClaims() public {
    _seedBalancedPool();
    _setManagerAndSetFee(1, 10); // manager set, rate within the band

    // The setManagerAndSetFee test already carried the clock, but
    // _seedBalancedPool switched it back to epoch 0 (an immediate swap in
    // epoch 1 needs a re-warp). Switch again here.
    _warpTo(1, 0);

    pool.swap(0, 1e8, 1, 0);
    _balanceCoversReservesAndOwed();

    vm.prank(MANAGER);
    pool.claimManagerFees(0);
    _balanceCoversReservesAndOwed();

    pool.claimProtocolFees(0);
    _balanceCoversReservesAndOwed();
  }

  // Sequence 3: on a skewed pool, several successive swaps from the
  // abundant leg. Each swap credits a little fee, and the invariant
  // holds after each step. This is the I.2-aware version of the
  // invariant "the arbitraged pool stays solvent under the directional
  // surcharge".
  function test_InvariantI1_BalanceCoversReservesAndOwed_RepeatedSkewedSwaps() public {
    _seedSkewedPool();

    for (uint256 i = 0; i < 5; i++) {
      pool.swap(0, 1e7, 1, 0);
      _balanceCoversReservesAndOwed();
    }
  }

  // Sequence 4: strict conservation on a single swap. The sum
  // (balance - reserve) before the swap equals the sum (balance -
  // reserve - protocolFeesOwed - sum(feesOwed)) after the swap,
  // because the swap adds _amount to the balance, _amount -
  // protocolCut - managerCut to the reserve, and credits the registries
  // with the difference. The other terms (the swap does not touch the
  // outgoing balances) do not move.
  function test_InvariantI2_StrictConservationOfFeesPerSwap() public {
    _seedBalancedPool();

    uint256 balBefore = wbtc.balanceOf(address(pool));
    uint256 reserveBefore = pool.reserves(0);
    uint256 protocolOwedBefore = pool.protocolFeesOwed(0);

    pool.swap(0, 1e8, 1, 0);

    uint256 balAfter = wbtc.balanceOf(address(pool));
    uint256 reserveAfter = pool.reserves(0);
    uint256 protocolOwedAfter = pool.protocolFeesOwed(0);

    // Balance change = _amount (the incoming transferFrom).
    // Reserve change = _amount - protocolCut (without a
    // manager). Registry change = +protocolCut.
    // The difference (balance - reserve - protocolOwed) must be
    // unchanged:
    uint256 netBefore = balBefore - reserveBefore - protocolOwedBefore;
    uint256 netAfter = balAfter - reserveAfter - protocolOwedAfter;
    assertEq(
      netAfter,
      netBefore,
      string.concat(
        "I2 : balance - reserve - protocolFeesOwed a change de ",
        vm.toString(int256(netAfter) - int256(netBefore)),
        " (should be unchanged on a swap with no manager)"
      )
    );
  }
}

// ---------------------------------------------------------------------------
// IV] FEE_DEN migrations: the floor drift carries its unit
//
// If FEE_DEN were a constructor parameter (instead of a constant),
// deploying a pool with FEE_DEN = 1e6 and MIN_FEE_NUM = 10 would give
// an effective fee of 10/1e6 = 1e-5, i.e. 1 bp in absolute value,
// regardless of the denominator. This is the property this section
// would verify: the floor drift carries its unit, and a move to
// FEE_DEN = 1e6 does not change the effective 1 bp fee of the
// minimum.
//
// As things stand (FEE_DEN constant), this test cannot be run.
// The section stays in place as a reminder of the migration to come.
// ---------------------------------------------------------------------------

contract FeeSplitFeeDenMigrationTest is FeeSplitTestBase {

  function test_FeeDenMigration_FloorCarriesItsUnit() public {
    // FIXME: FEE_DEN is constant (Pool.sol:36). To deploy a
    // pool with a different denominator, one would need either a
    // fork on a mainnet, or a parameterization of the
    // constructor. Neither is in place within the
    // scope of I.2, so this test is skipped.
    vm.skip(true);
  }
}
