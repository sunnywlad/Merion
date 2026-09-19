// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.36;

import {Test} from "forge-std/Test.sol";
import {PoolTestBase} from "./PoolTestBase.sol";
import {Pool} from "../contracts/Pool.sol";
import {MockWrappedBTC} from "../contracts/MockWrappedBTC.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

// What the bands are worth against a real discount on one of the three wrappers.
//
// THE MODEL, which justifies the whole file
// -----------------------------------------
// The pool's three tokens (0 = WBTC, 1 = cbBTC, 2 = LBTC) all aim at parity
// with BTC, and the pool treats them at equal targets, one third each.
// If one of them trades at a discount `d` on the outside market (a doubt
// about the custodian, an LBTC depeg...), the pool still quotes the old
// parity: it is therefore arbitrageable. The arbitrageur dumps the
// discounted token into it and withdraws the other two, until the pool's
// marginal price meets the market's. On a constant-product curve, the
// marginal price of the pair (i, j) is r_i / r_j: equilibrium is reached when
//
//     r_discounted / r_other = 1 / (1 - d)
//
// that is, when the three reserves stand in the ratio
//
//     r_discounted : r_other : r_other  =  1/(1-d) : 1 : 1
//
// The arbitraged pool is therefore NOT an arbitrary state drawn at random:
// it is a function of the discount alone. Each test in this file builds
// exactly this state for a given discount, then checks whether the pool
// stays tradable in it. `_arbitragedReserves` is the literal translation
// of the formula above, with `1/(1-d) = 10000 / (10000 - depegBps)`.
//
// What the model gives, in plain terms (figures verified by the tests):
//
//     discount      discounted leg  the other two
//     -------------------------------------------------
//     0 bps            33.33 %         33.33 %
//     1000 bps         35.71 %         32.14 %
//     5000 bps         50.00 %         25.00 %
//     5566 bps         52.9998 %       23.5001 %  <- last in-band discount
//     5567 bps         53.0054 %       23.4972 %  <- first out-of-band
//     8000 bps         71.43 %         14.29 %
//
// It is ALWAYS the discounted leg's ceiling that bites first: the floor
// of the other two would only be reached at 1/(x+2) = 13 %, i.e.
// x = 5.6923, i.e. a discount of 8243 bps (82.4 %), far beyond the point
// where the ceiling has already closed the pool. The out-of-band domain
// tested here therefore stops at 8000 bps, where we are still in the
// "the ceiling bites" regime.
//
// HOW WE OBSERVE "THE POOL IS IN BAND"
// ------------------------------------
// The band loop of Pool.sol (lines 151-154) only applies to the ARRIVAL
// state of a `swap`: there is no direct read, no getter, no modifier
// saying "this pool is in band". The observable is therefore the
// acceptance of a PROBE swap: one small relative to the reserves
// (PROBE_AMOUNT, 0.01 % of a reserve), big enough for `amountOut > 0`,
// small enough not to move the ratios significantly. An in-band pool
// accepts it; an out-of-band pool rejects it.
//
// The nominal probe goes from a HEALTHY leg to the other healthy leg. This
// choice is deliberate: the discounted leg is neither input nor output, so
// its absolute value does not move, and its ratio only moves through the
// change in the sum (the fees, ~0.5 % of the probe, i.e. 5e-7 of the sum).
// The probe therefore cannot, by itself, flip the verdict it measures.
//
// THE INTERVAL ]5500, 5600[ IS DELIBERATELY LEFT OUT
// --------------------------------------------------
// Very close to the boundary, the probe itself can tip the ratio one way
// or the other: a fuzz that crossed the boundary would become ambiguous
// there. The gap is covered by
// test_BandFrontierSitsExactlyBetween5566And5567Bps, which pins the two
// integer values that bracket it.
contract PoolDepegBandsTest is Test, PoolTestBase {

  // Base reserve of the HEALTHY legs, before the discount: 1000 BTC per leg.
  // Big enough for the ratios to be clear (one satoshi is 1e-11 of the
  // reserve, so integer truncation plays no role in the band verdicts of
  // this file), small enough that the worst case tested,
  // 5 * BASE_RESERVE = 5e11 at 8000 bps, fits comfortably in a uint72
  // (max ~4.72e21). `_forgeArbitragedState` checks it on every call.
  uint256 constant BASE_RESERVE = 1000e8;

  // Probe: 0.01 % of a healthy reserve, i.e. 0.1 BTC. Expected output ~0.0995
  // BTC, so never ZeroOutput; and 1e-4 of the opposite reserve, so with no
  // measurable effect on the ratios.
  uint256 constant PROBE_AMOUNT = BASE_RESERVE / 10000;

  // Bounds of the fuzzed domains, in basis points of discount.
  uint256 constant NOMINAL_MAX_DEPEG_BPS = 1000;    // nominal regime: 10 %
  uint256 constant IN_BAND_MAX_DEPEG_BPS = 5500;    // below the boundary
  uint256 constant OUT_OF_BAND_MIN_DEPEG_BPS = 5600; // above the boundary
  uint256 constant OUT_OF_BAND_MAX_DEPEG_BPS = 8000; // before the floor comes into play

  // The exact boundary, pinned by test_BandFrontierSitsExactlyBetween5566And5567Bps.
  uint256 constant LAST_IN_BAND_DEPEG_BPS = 5566;
  uint256 constant FIRST_OUT_OF_BAND_DEPEG_BPS = 5567;

  bytes32 internal reservesSlot;

  function setUp() public override {
    super.setUp();
    reservesSlot = _findReservesSlot();
  }

  // -------------------------------------------------------------------
  // Fixture: forge the arbitraged state
  // -------------------------------------------------------------------

  // Slot of `reserves` in the Pool storage. The packing of a uint72[3]
  // puts the three values in a single slot: low-order bits = reserves[0],
  // then reserves[1] shifted by 72 bits, then reserves[2] by 144. The slot is
  // resolved at runtime by seeding the pool with equal amounts then
  // scanning the candidate slots, so that a layout change
  // (OZ, parent contracts) shows up as a clean probe failure
  // rather than a silently wrong write. Duplicated from
  // test/Pool.invariant.t.sol and test/Pool.forgedState.t.sol: the project
  // convention is to duplicate this small helper rather than force a
  // cross import between independent suites (see test/README.md).
  function _findReservesSlot() internal returns (bytes32) {
    pool.addLiquidity(0, BASE_RESERVE, 0);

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

  function _token(uint256 index) internal view returns (MockWrappedBTC) {
    if (index == 0) return wbtc;
    if (index == 1) return cbbtc;
    return lbtc;
  }

  // Literal translation of the model: 1/(1-d) : 1 : 1, with d in basis points.
  function _arbitragedReserves(uint256 legIndex, uint256 depegBps) internal pure returns (uint256[3] memory reserves) {
    reserves[0] = BASE_RESERVE;
    reserves[1] = BASE_RESERVE;
    reserves[2] = BASE_RESERVE;
    reserves[legIndex] = BASE_RESERVE * 10000 / (10000 - depegBps);
  }

  // Write the arbitraged state into the `reserves` slot, then top the pool's
  // ERC-20 balances back up. Without this second half, the swap's output
  // transfer would fail for lack of tokens, for a reason UNRELATED to the
  // bands: the test would then prove something other than what it claims.
  // The complement is transferred from address(this) and not minted: the
  // mocks are ERC20Capped at 21_000_000e8 and PoolTestBase already minted
  // the whole cap to the test contract, so any extra `mint` would revert.
  function _forgeArbitragedState(uint256 legIndex, uint256 depegBps) internal returns (uint256[3] memory reserves) {
    reserves = _arbitragedReserves(legIndex, depegBps);

    for (uint256 i; i < 3; i++) {
      assertLe(
        reserves[i],
        type(uint72).max,
        "broken fixture: the arbitrated reserve overflows uint72, the slot packing would be wrong"
      );
    }

    uint256 packed = (reserves[2] << 144) | (reserves[1] << 72) | reserves[0];
    vm.store(address(pool), reservesSlot, bytes32(packed));

    for (uint256 i; i < 3; i++) {
      assertEq(pool.reserves(i), reserves[i], "vm.store did not write the expected reserve");

      MockWrappedBTC token = _token(i);
      uint256 held = token.balanceOf(address(pool));
      if (held < reserves[i]) {
        token.transfer(address(pool), reserves[i] - held);
      }
      assertGe(
        token.balanceOf(address(pool)),
        reserves[i],
        "pool ERC-20 balance below its reserve: the swap would fail at the transfer, not on the bands"
      );
    }
  }

  // The two legs left at parity: the neutral probe goes from one to the other.
  function _healthyPair(uint256 legIndex) internal pure returns (uint256 indexIn, uint256 indexOut) {
    indexIn = (legIndex + 1) % 3;
    indexOut = (legIndex + 2) % 3;
  }

  // The contract formula (Pool.sol:359-360), replayed to serve as an oracle for
  // the accepted probe. The ceilDiv follows rule E7 of build-auction.md: the
  // division rounds in the pool's favour. The reduced form `amount *
  // (FEE_DEN - feeNum) / FEE_DEN` (FLOOR) underestimates by at most one unit
  // when `amount * feeNum % FEE_DEN != 0`; on the divisible values of
  // this probe, the two forms coincide, but the ceilDiv form remains the
  // formulation that matches the swap exactly after Minimax 2.
  function _expectedAmountOut(uint256 indexIn, uint256 amount, uint256 indexOut) internal view returns (uint256) {
    uint256 effective = pool.effectiveFeeNum(indexIn, indexOut);
    uint256 amountAfterFee = amount - Math.ceilDiv(amount * effective, pool.FEE_DEN());
    return amountAfterFee * pool.reserves(indexOut) / (amountAfterFee + pool.reserves(indexIn));
  }

  // -------------------------------------------------------------------
  // Fixture: diagnostics
  // -------------------------------------------------------------------

  // Four decimals, not two: at the boundary, 52.9998 % and 53.0054 %
  // would both round to "53.00 %" and the diagnostic would no longer say
  // which side of the band the pool is on.
  function _formatRatio(uint256 reserve, uint256 sum) internal pure returns (string memory) {
    uint256 tenThousandths = reserve * 1000000 / sum;
    uint256 whole = tenThousandths / 10000;
    uint256 frac = tenThousandths % 10000;

    string memory padding;
    if (frac < 10) {
      padding = "000";
    } else if (frac < 100) {
      padding = "00";
    } else if (frac < 1000) {
      padding = "0";
    } else {
      padding = "";
    }
    return string.concat(vm.toString(whole), ".", padding, vm.toString(frac), "%");
  }

  function _context(uint256[3] memory reserves, uint256 legIndex, uint256 depegBps) internal pure returns (string memory) {
    uint256 sum = reserves[0] + reserves[1] + reserves[2];
    return string.concat(
      "decote=", vm.toString(depegBps), " bps on the leg ", vm.toString(legIndex),
      " | ratios ", _formatRatio(reserves[0], sum),
      " / ", _formatRatio(reserves[1], sum),
      " / ", _formatRatio(reserves[2], sum),
      " | bande autorisee ]13.0000%, 53.0000%["
    );
  }

  function _describeRevert(bytes memory reason) internal pure returns (string memory) {
    if (reason.length < 4) return "revert without selector";
    bytes4 selector;
    assembly {
      selector := mload(add(reason, 32))
    }
    if (selector == Pool.CeilingTouched.selector) return "CeilingTouched(uint256)";
    if (selector == Pool.FloorTouched.selector) return "FloorTouched(uint256)";
    if (selector == Pool.ZeroOutput.selector) return "ZeroOutput()";
    if (selector == Pool.InsufficientReserve.selector) return "InsufficientReserve()";
    if (selector == Pool.ReserveOverflow.selector) return "ReserveOverflow()";
    if (selector == Pool.BadSlippage.selector) return "BadSlippage()";
    if (selector == bytes4(0x4e487b71)) return "Panic(uint256)";
    if (selector == bytes4(0x08c379a0)) return "Error(string)";
    return "erreur inconnue";
  }

  // -------------------------------------------------------------------
  // Fixture: the two verdicts
  // -------------------------------------------------------------------

  function _assertProbeAccepted(
    uint256[3] memory reserves,
    uint256 legIndex,
    uint256 depegBps,
    uint256 indexIn,
    uint256 indexOut
  ) internal {
    string memory ctx = _context(reserves, legIndex, depegBps);
    uint256 expected = _expectedAmountOut(indexIn, PROBE_AMOUNT, indexOut);
    assertGt(expected, 0, string.concat("broken fixture: the probe can output nothing, ", ctx));

    try pool.swap(indexIn, PROBE_AMOUNT, indexOut, 0) returns (uint256 amountOut) {
      assertEq(
        amountOut,
        expected,
        string.concat(
          "probe accepted but amountOut differs from the contract formula; ", ctx
        )
      );
    } catch (bytes memory reason) {
      fail(
        string.concat(
          "sonde de ", vm.toString(PROBE_AMOUNT), " satoshis (jambe ", vm.toString(indexIn),
          " -> jambe ", vm.toString(indexOut), ") REFUSED with ", _describeRevert(reason),
          " although the three ratios are within the band; ", ctx
        )
      );
    }
  }

  function _assertProbeRejectedByCeiling(
    uint256[3] memory reserves,
    uint256 legIndex,
    uint256 depegBps,
    uint256 indexIn,
    uint256 indexOut
  ) internal {
    string memory ctx = _context(reserves, legIndex, depegBps);

    try pool.swap(indexIn, PROBE_AMOUNT, indexOut, 0) returns (uint256 amountOut) {
      fail(
        string.concat(
          "sonde (jambe ", vm.toString(indexIn), " -> jambe ", vm.toString(indexOut),
          ") ACCEPTEE, amountOut=", vm.toString(amountOut),
          ", although the discounted leg is above the ceiling; ", ctx
        )
      );
      return;
    } catch (bytes memory reason) {
      // We require the exact selector AND its indexed argument: this is what
      // excludes ZeroOutput, InsufficientReserve, ReserveOverflow and an
      // arithmetic panic. A mere "it reverted" would let through a rejection
      // for a reason foreign to the bands, and the test would prove something
      // other than what it claims.
      bytes4 selector;
      if (reason.length >= 4) {
        assembly {
          selector := mload(add(reason, 32))
        }
      }
      assertEq(
        bytes32(selector),
        bytes32(Pool.CeilingTouched.selector),
        string.concat(
          "refus obtenu via ", _describeRevert(reason),
          " ; expected CeilingTouched(uint256), the only band guard that can bite here; ", ctx
        )
      );
      assertEq(
        reason.length,
        36,
        string.concat("CeilingTouched must carry its indexed argument on 32 bytes; ", ctx)
      );
      uint256 tokenIndex;
      assembly {
        tokenIndex := mload(add(reason, 36))
      }
      assertEq(
        tokenIndex,
        legIndex,
        string.concat(
          "CeilingTouched points at the wrong leg: it is the discounted leg that breaks its ceiling, ",
          "les deux autres sont a ", _formatRatio(reserves[(legIndex + 1) % 3], reserves[0] + reserves[1] + reserves[2]),
          " chacune, loin sous 53% ; ", ctx
        )
      );
    }
  }

  // -------------------------------------------------------------------
  // 1. Nominal regime: ordinary arbitrage, up to a 10 % discount
  // -------------------------------------------------------------------

  // The everyday regime. A 10 % discount on a BTC wrapper is already a
  // considerable market event, the kind that makes headlines: it is by no
  // means an edge case. And yet the arbitraged pool settles there at
  // 35.71 / 32.14 / 32.14, i.e. seventeen points of margin under the
  // ceiling of 53. In other words, the bands never hinder nominal
  // arbitrage: over this whole range, the pool stays open and the
  // arbitrageur can do their rebalancing work.
  function test_FuzzNormalArbitrageKeepsPoolSwappable(uint256 _depegBps, uint256 _leg) public {
    uint256 depegBps = bound(_depegBps, 0, NOMINAL_MAX_DEPEG_BPS);
    uint256 legIndex = bound(_leg, 0, 2);

    uint256[3] memory reserves = _forgeArbitragedState(legIndex, depegBps);
    (uint256 indexIn, uint256 indexOut) = _healthyPair(legIndex);

    _assertProbeAccepted(reserves, legIndex, depegBps, indexIn, indexOut);
  }

  // -------------------------------------------------------------------
  // 2. Real discount, below the boundary: the pool stays open
  // -------------------------------------------------------------------

  // Same property as above, pushed to a 55 % discount, i.e. to a wrapper
  // that lost more than half its value. The pool is distorted there
  // (52.63 / 23.68 / 23.68 at 5500 bps) but still tradable: the bands
  // tolerate almost the whole discount domain a market can produce
  // short of the wrapper being purely and simply dead.
  // simplement mort.
  function test_FuzzRealDepegBelowFrontierKeepsPoolSwappable(uint256 _depegBps, uint256 _leg) public {
    uint256 depegBps = bound(_depegBps, 0, IN_BAND_MAX_DEPEG_BPS);
    uint256 legIndex = bound(_leg, 0, 2);

    uint256[3] memory reserves = _forgeArbitragedState(legIndex, depegBps);
    (uint256 indexIn, uint256 indexOut) = _healthyPair(legIndex);

    _assertProbeAccepted(reserves, legIndex, depegBps, indexIn, indexOut);
  }

  // -------------------------------------------------------------------
  // 3. Real discount, beyond the boundary: the pool closes
  // -------------------------------------------------------------------

  // Beyond the boundary, the discounted leg exceeds 53 % of the sum and the
  // Pool.sol loop (151-154) rejects any arrival state. The rejection must
  // come from the bands and nothing else: `_assertProbeRejectedByCeiling`
  // requires CeilingTouched(legIndex), selector and argument, which excludes
  // ZeroOutput, InsufficientReserve, ReserveOverflow and a panic.
  //
  // The loop sweeps indices 0, 1, 2 in order: the two healthy legs are
  // between 14.29 % and 23.40 % over this whole domain, hence inside
  // their band, and it is indeed the discounted leg's index that
  // interrupts the call.
  function test_FuzzDepegBeyondFrontierRejectsProbeWithCeilingError(uint256 _depegBps, uint256 _leg) public {
    uint256 depegBps = bound(_depegBps, OUT_OF_BAND_MIN_DEPEG_BPS, OUT_OF_BAND_MAX_DEPEG_BPS);
    uint256 legIndex = bound(_leg, 0, 2);

    uint256[3] memory reserves = _forgeArbitragedState(legIndex, depegBps);
    (uint256 indexIn, uint256 indexOut) = _healthyPair(legIndex);

    _assertProbeRejectedByCeiling(reserves, legIndex, depegBps, indexIn, indexOut);
  }

  // The trap, made executable. An out-of-band pool rejects EVERY swap,
  // including the one that would repair it. Here the probe goes from a
  // healthy leg TO the discounted leg: exactly the direction of the
  // corrective arbitrage, the one that brings the discounted leg back under
  // its ceiling. It is rejected like the others, because the guard only
  // judges the arrival state and does not care whether that state is BETTER
  // than the previous one: at 53.01 %, a 0.01 % probe does not bring the
  // leg back under 53 %, so the arrival state is still out of band, so the
  // call reverts. The pool is closed, and its only way out is a liquidity
  // deposit or withdrawal, which do not carry the band loop (see
  // test/Pool.forgedState.t.sol:test_AddAndRemoveLiquidityStayUnguardedWhilePoolIsForgedOutOfBand)
  // but which, being proportional, do not fix the ratio either.
  function test_FuzzDepegBeyondFrontierRejectsEvenTheRepairingSwap(uint256 _depegBps, uint256 _leg) public {
    uint256 depegBps = bound(_depegBps, OUT_OF_BAND_MIN_DEPEG_BPS, OUT_OF_BAND_MAX_DEPEG_BPS);
    uint256 legIndex = bound(_leg, 0, 2);

    uint256[3] memory reserves = _forgeArbitragedState(legIndex, depegBps);
    uint256 indexIn = (legIndex + 1) % 3; // healthy leg as input
    uint256 indexOut = legIndex;          // withdraw from the discounted leg: the corrective direction

    _assertProbeRejectedByCeiling(reserves, legIndex, depegBps, indexIn, indexOut);
  }

  // -------------------------------------------------------------------
  // 4. The exact boundary
  // -------------------------------------------------------------------

  // The only non-fuzzed test in the file, and its role is to be fragile.
  //
  // The boundary is solved by hand: the discounted leg is worth x = 1/(1-d) when
  // the other two are worth 1, so its ratio is x / (x + 2). Setting it equal to
  // the ceiling gives 0.47 x = 1.06, i.e. x = 106/47 = 2.25532, i.e.
  // 10000 - depegBps = 10000 * 47 / 106 = 4433.96, i.e. depegBps = 5566.04.
  // The last INTEGER discount in band is therefore 5566 (ratio 52.9998 %, the
  // strict inequality of Pool.sol:152 still holds) and the first out of band
  // is 5567 (ratio 53.0054 %).
  //
  // This number is a function of the bands, the fees and the arbitrage model
  // itself: if any of the three changes, this test must fail, and that is
  // precisely why it exists. The three fixture assertions that open the
  // test name what moved, so that the failure says what to recompute
  // rather than leaving an orphaned magic number.
  function test_BandFrontierSitsExactlyBetween5566And5567Bps() public {
    assertEq(pool.ceiling(), 53, "the 5566/5567 boundary is computed for ceiling = 53; recompute");
    assertEq(pool.floor(), 13, "the boundary assumes the ceiling bites first, not the floor; recompute");
    assertEq(pool.feeNum(), 5, "la sonde suppose feeNum = 5 ; recalculer sa taille et l'amountOut attendu");

    uint256 legIndex = 1; // cbBTC; the fuzz above already showed the leg changes nothing

    uint256[3] memory inBand = _forgeArbitragedState(legIndex, LAST_IN_BAND_DEPEG_BPS);
    (uint256 indexIn, uint256 indexOut) = _healthyPair(legIndex);
    _assertProbeAccepted(inBand, legIndex, LAST_IN_BAND_DEPEG_BPS, indexIn, indexOut);

    uint256[3] memory outOfBand = _forgeArbitragedState(legIndex, FIRST_OUT_OF_BAND_DEPEG_BPS);
    _assertProbeRejectedByCeiling(outOfBand, legIndex, FIRST_OUT_OF_BAND_DEPEG_BPS, indexIn, indexOut);
  }
}
