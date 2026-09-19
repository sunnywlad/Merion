// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.36;

import {Pool} from '../contracts/Pool.sol';
import {MockWrappedBTC} from '../contracts/MockWrappedBTC.sol';
import {Test} from "forge-std/Test.sol";
import {PoolTestBase} from './PoolTestBase.sol';
import {stdError} from 'forge-std/StdError.sol';
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";


contract SwapFuzz is Test, PoolTestBase {

  function setUp() public override {
    super.setUp();
    pool.addLiquidity(0, 1000e8, 0);
  }

  function boundIndices(uint256 _indexIn, uint256 _indexOut) internal pure returns (uint256 indexIn, uint256 indexOut) {
    indexIn = bound(_indexIn, 0, 2);
    indexOut = bound(_indexOut, 0, 1);
    if (indexOut >= indexIn) indexOut += 1;
  }

  // I.2: the swap uses effectiveFeeNum, not feeNum, to read the
  // effective fee. The amountAfterFee formula is no longer
  // amount * (FEE_DEN - feeNum) / FEE_DEN (which assumes feeNum is
  // a "direct" numerator, outside truncation), but
  // amount - Math.ceilDiv(amount * effective, FEE_DEN), which mirrors
  // the contract's computation exactly (Pool.sol:360). The ceilDiv is
  // rule E7 of build-auction.md: division rounds in the pool's favour,
  // never the caller's. On this contract's fixture
  // (equal reserves, hence effective == feeNum == 5), the two formulas
  // give the same result as at the start of the work, EXCEPT on very
  // small amounts where truncation matters.
  function expectedAmountOut(uint256 indexIn, uint256 amount, uint256 indexOut) internal view returns (uint256) {
    uint256 effective = pool.effectiveFeeNum(indexIn, indexOut);
    uint256 amountAfterFee = amount - Math.ceilDiv(amount * effective, pool.FEE_DEN());
    return amountAfterFee * pool.reserves(indexOut) / (amountAfterFee + pool.reserves(indexIn));
  }

  // Bounds of the fuzzable domain from this contract's fixture.
  //
  // setUp() seeds the pool at 1000e8 per leg. The band loop of swap()
  // (Pool.sol:151-154, floor = 13 %, ceiling = 53 %) rejects any swap that
  // would push a leg out of its band, which caps the swappable amount
  // well below the historical range of this suite
  // (20_000_000e8). The last accepted amount is exactly
  // 76,716,541,675 (~767.17 BTC), for all six pairs (indexIn, indexOut):
  // the three reserves being equal, the threshold does not depend on the pair.
  //
  // This domain is bounded explicitly rather than filtered by vm.assume:
  // over [1000, 20_000_000e8], only 0.0038 % of draws stay in
  // band, so a vm.assume would reject 99.996 % of cases and empty the
  // fuzz of its substance while leaving it green. A filter would also
  // have to reimplement the contract's formula, hence share its errors with
  // the oracle it serves. Both halves of the domain are tested: the
  // three nominal tests below under the threshold, and
  // test_FuzzSwapAboveBandsRevertsWithBandError above it.
  //
  // The constant is checked by test_MaxInBandAmountIsExactlyTheBoundary,
  // which fails if the seeding, the fees or the bands change.
  // After Minimax 2 (default 4), the band checks the same state as the write
  // (NET of the shared fee, not GROSS), which widens the upper boundary:
  // bisection search (script /tmp/boundary2.mjs), setup without a
  // manager (managerCut = 0, protocolCut = baseAmount / 10, ceilDiv on
  // the swap's feeAmount). Exact value: 76,627,560,281.
  uint256 constant MAX_IN_BAND_AMOUNT = 76_627_560_281;

  function test_FuzzSwapReturnsExpectedAmountOut(uint256 _indexIn, uint256 amount, uint256 _indexOut) public {
    (uint256 indexIn, uint256 indexOut) = boundIndices(_indexIn, _indexOut);
    amount = bound(amount, 1000, MAX_IN_BAND_AMOUNT);

    uint256 expected = expectedAmountOut(indexIn, amount, indexOut);
    uint256 amountOut = pool.swap(indexIn, amount, indexOut, 0);
    assertEq(amountOut, expected);
  }

  function test_FuzzSwap0RevertsWithZeroOutput(uint256 _indexIn, uint256 _indexOut) public {
    (uint256 indexIn, uint256 indexOut) = boundIndices(_indexIn, _indexOut);

    vm.expectRevert(Pool.ZeroOutput.selector);
    pool.swap(indexIn, 0, indexOut, 0);
  }

  function test_FuzzSwapWithSlippageSatisfied(uint256 _indexIn, uint256 amount, uint256 _indexOut, uint256 minOut) public {
    (uint256 indexIn, uint256 indexOut) = boundIndices(_indexIn, _indexOut);
    amount = bound(amount, 1000, MAX_IN_BAND_AMOUNT);
    uint256 expected = expectedAmountOut(indexIn, amount, indexOut);
    minOut = bound(minOut, 0, expected);

    uint256 amountOut = pool.swap(indexIn, amount, indexOut, minOut);
    assertEq(amountOut, expected);
  }

  function test_FuzzSwapRevertsWithBadSlippage(uint256 _indexIn, uint256 amount, uint256 _indexOut, uint256 minOut) public {
    (uint256 indexIn, uint256 indexOut) = boundIndices(_indexIn, _indexOut);
    amount = bound(amount, 1000, MAX_IN_BAND_AMOUNT);
    uint256 expected = expectedAmountOut(indexIn, amount, indexOut);
    minOut = bound(minOut, expected + 1, type(uint256).max);

    vm.expectRevert(Pool.BadSlippage.selector);
    pool.swap(indexIn, amount, indexOut, minOut);
  }

  // Checks that MAX_IN_BAND_AMOUNT really is the boundary, and not a
  // prudent value picked by eye: one satoshi above must revert. The call that
  // reverts leaves no state trace, so the second swap starts from the same
  // pool as the first.
  function test_MaxInBandAmountIsExactlyTheBoundary() public {
    vm.expectRevert(abi.encodeWithSelector(Pool.CeilingTouched.selector, uint256(0)));
    pool.swap(0, MAX_IN_BAND_AMOUNT + 1, 1, 0);

    uint256 amountOut = pool.swap(0, MAX_IN_BAND_AMOUNT, 1, 0);
    assertGt(amountOut, 0, "the last in-band amount must pass");
  }

  // The upper half of the domain: any amount above the threshold reverts via
  // the band guard, never anything else. The assertion does not pin
  // the index, because the loop sweeps 0, 1, 2 in order: just above the
  // threshold it is CeilingTouched(indexIn) that bites, but at very large amounts
  // leg 0 falls under its floor before the loop reaches
  // indexIn, and the error becomes FloorTouched(0). What is asserted here is
  // what must hold over the whole domain: the swap is refused by a
  // band error, and not by ZeroOutput, InsufficientReserve,
  // ReserveOverflow or a panic.
  function test_FuzzSwapAboveBandsRevertsWithBandError(uint256 _indexIn, uint256 amount, uint256 _indexOut) public {
    (uint256 indexIn, uint256 indexOut) = boundIndices(_indexIn, _indexOut);
    amount = bound(amount, MAX_IN_BAND_AMOUNT + 1, 20_000_000e8);

    try pool.swap(indexIn, amount, indexOut, 0) returns (uint256 amountOut) {
      assertTrue(false, string.concat("swap hors bande accepte, amountOut=", vm.toString(amountOut)));
    } catch (bytes memory reason) {
      bytes4 selector;
      assembly {
        selector := mload(add(reason, 32))
      }
      assertTrue(
        selector == Pool.CeilingTouched.selector || selector == Pool.FloorTouched.selector,
        string.concat(
          "attendu FloorTouched ou CeilingTouched, recu selecteur ",
          vm.toString(selector),
          " for amount=", vm.toString(amount),
          " indexIn=", vm.toString(indexIn),
          " indexOut=", vm.toString(indexOut)
        )
      );
    }
  }
}
