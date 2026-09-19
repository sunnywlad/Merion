// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.36;

import {Test} from "forge-std/Test.sol";
import {PoolTestBase} from "./PoolTestBase.sol";
import {Pool} from "../contracts/Pool.sol";

// Two behaviours that are only observable by forging the state of the
// reserves with `vm.store`, because no legitimate sequence of ABI calls
// can produce them:
//
//   - G2 (ceilDiv): a leg at 1 satoshi facing a huge anchor.
//     Seeding is now at equal amounts (Pool.sol:93) and the bands
//     (floor = 13 %, Pool.sol:20) prevent any swap from draining a leg
//     below 13 % of the sum of the three reserves: on a realistically
//     sized pool, "13 % of the sum" stays far above 1 satoshi. The only
//     way to get a leg at 1 facing a much bigger anchor is therefore
//     to force the state.
//
//   - Bands from an already out-of-band state: addLiquidity and
//     removeLiquidity are proportional but never guarded (no band loop
//     exists in them), so a pool that were out of band would stay out of
//     band after either, with nothing to flag it. This starting state
//     is itself never reachable nominally (see the reasoning
//     above): it must be forced to observe how swap() reacts
//     to it.
//
// The technique for finding the `reserves` slot is duplicated from
// test/Pool.invariant.t.sol rather than shared: this file needs neither the
// PoolHandler nor the rest of the invariant apparatus, and the project's
// convention is to duplicate this kind of small helper rather than force a
// cross import between independent suites (see test/README.md).
contract PoolForgedStateTest is Test, PoolTestBase {

  function _findReservesSlot() internal returns (bytes32) {
    pool.addLiquidity(0, 1000e8, 0);

    uint256 r0 = pool.reserves(0);
    uint256 r1 = pool.reserves(1);
    uint256 r2 = pool.reserves(2);
    require(r0 == r1 && r1 == r2, "seed reserves not equal; bootstrap changed shape");
    uint256 packed = (r2 << 144) | (r1 << 72) | r0;

    for (uint256 i = 0; i < 20; i++) {
      bytes32 slot = bytes32(i);
      bytes32 value = vm.load(address(pool), slot);
      if (uint256(value) == packed) {
        return slot;
      }
    }
    revert("reserves slot not found in slots 0..19");
  }

  function _forgeReserves(bytes32 slot, uint256 r0, uint256 r1, uint256 r2) internal {
    uint256 packed = (r2 << 144) | (r1 << 72) | r0;
    vm.store(address(pool), slot, bytes32(packed));
    require(pool.reserves(0) == r0, "forge: reserves[0] mismatch");
    require(pool.reserves(1) == r1, "forge: reserves[1] mismatch");
    require(pool.reserves(2) == r2, "forge: reserves[2] mismatch");
  }

  // ---------------------------------------------------------------------
  // G2: ceilDiv yields at least 1 unit to the dust leg
  // ---------------------------------------------------------------------

  function test_AddLiquidityCeilDivDeliversAtLeastOneUnitOnDustLeg() public {
    bytes32 slot = _findReservesSlot();
    // totalSupply() = 3 * 1000e8 (depositor's mintedShares + MINIMUM_LIQUIDITY
    // burned to the dead address, Pool.sol:91-98): unchanged by the forging,
    // which only touches the `reserves` slot.
    uint256 supplyBefore = pool.totalSupply();
    assertEq(supplyBefore, 3 * 1000e8, "unexpected supplyBefore after seeding");

    uint256 anchorReserve = 1_000_000e8; // the "big leg" (anchor = token0)
    uint256 dustReserve = 1;             // the "very small leg (1 satoshi)" (token1)
    _forgeReserves(slot, anchorReserve, dustReserve, anchorReserve);

    uint256 amount = 1e8; // 1 BTC, anchored on token0
    // amounts[1] = ceilDiv(amount * dustReserve, anchorReserve)
    //            = ceilDiv(1e8 * 1, 1_000_000e8) = ceilDiv(1e8, 1e14)
    // A truncation (ordinary integer division) would give 1e8 / 1e14 = 0:
    // the leg would receive nothing, while mintedShares would remain
    // strictly positive (computed below): shares minted against
    // nothing deposited on this leg. ceilDiv rounds up as soon
    // as the remainder is non-zero: the result is 1, never 0.
    //
    // mintedShares = supplyBefore * amount / anchorReserve
    //              = 300,000,000,000 * 1e8 / 1e14
    //              = 300,000,000,000 / 1,000,000
    //              = 300,000 (exact division)
    uint256 expectedMintedShares = 300_000;

    uint256 mintedShares = pool.addLiquidity(0, amount, 0);

    assertEq(mintedShares, expectedMintedShares, "mintedShares does not match the hand calculation");
    assertEq(
      pool.reserves(1),
      dustReserve + 1,
      "ceilDiv must deliver at least 1 unit to the dust leg, never 0 as truncation would"
    );
  }

  // ---------------------------------------------------------------------
  // Bands: swap()'s guard never "forgives" an already out-of-band state
  // ---------------------------------------------------------------------

  function test_SwapRejectsAnyArrivalStateEvenFromAnAlreadyOutOfBandForgedState() public {
    bytes32 slot = _findReservesSlot();

    // reserves = [1000e8, 50e8, 1000e8], sum = 2050e8. token1 = 50/2050 =
    // 2.44 %, far below its floor (13 %); token0 and token2 = 1000/2050 =
    // 48.78 %, each inside its band. State unreachable
    // nominally (equal bootstrap, proportional add/remove, guarded swap):
    // observable only when forced.
    _forgeReserves(slot, 1000e8, 50e8, 1000e8);

    // A modest swap between legs 0 and 2 (token1 is neither the input nor
    // the output, and so does not move in absolute value): computed by hand
    // (feeNum = 5, amount = 1e8):
    //   amountAfterFee = 1e8 * 995 / 1000 = 99,500,000
    //   amountOut ~= 99,401,000 (amountAfterFee * 1000e8 / (amountAfterFee + 1000e8))
    //   afterSwapReserves ~= [100,100,000,000, 5,000,000,000, 99,900,599,000]
    //   sum ~= 205,000,599,000
    //   token0 ~= 48.83 % (5-53 OK), token1 ~= 2.44 % (< 13, in default)
    // The loop in Pool.sol (lines 151-154) handles index 0 first:
    // it passes both its checks (ceiling and floor), so it is index 1
    // that interrupts the call, with FloorTouched(1), never
    // CeilingTouched(0), and never a failure on index 2 (never reached).
    vm.expectRevert(abi.encodeWithSelector(Pool.FloorTouched.selector, 1));
    pool.swap(0, 1e8, 2, 0);
  }

  function test_AddAndRemoveLiquidityStayUnguardedWhilePoolIsForgedOutOfBand() public {
    bytes32 slot = _findReservesSlot();
    _forgeReserves(slot, 1000e8, 50e8, 1000e8);

    // Neither addLiquidity nor removeLiquidity carries the band loop
    // (it lives only in swap(), Pool.sol:151-154): unlike
    // swap(), a proportional deposit or withdrawal stays callable on this
    // already out-of-band pool. They do not fix it (they stay
    // proportional, hence preserve the out-of-band ratio), but they simply
    // do not see it: this is the trap fuzzing must be able to
    // reveal (see Pool.invariant.t.sol, invariant_bandsAlwaysRespected).
    uint256 mintedShares = pool.addLiquidity(0, 100e8, 0);
    assertGt(mintedShares, 0, "addLiquidity must stay callable on a pool forced out of band");

    uint256[3] memory minOut;
    uint256[3] memory amountsOut = pool.removeLiquidity(mintedShares, minOut);
    assertGt(
      amountsOut[0] + amountsOut[1] + amountsOut[2],
      0,
      "removeLiquidity must stay callable on a pool forced out of band"
    );
  }
}
