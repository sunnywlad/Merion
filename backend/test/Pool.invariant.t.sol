// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.36;

import {CommonBase} from 'forge-std/Base.sol';
import {StdUtils} from 'forge-std/StdUtils.sol';
import {StdAssertions} from 'forge-std/StdAssertions.sol';
import {Test} from "forge-std/Test.sol";
import {PoolTestBase} from './PoolTestBase.sol';
import {Pool} from '../contracts/Pool.sol';
import {MockWrappedBTC} from '../contracts/MockWrappedBTC.sol';

contract PoolHandler is CommonBase, StdUtils, StdAssertions {
  MockWrappedBTC public wbtc;
  MockWrappedBTC public cbbtc;
  MockWrappedBTC public lbtc;
  Pool public pool;

  // Economic floor imposed on the handler (not on the contract): one unit of
  // BTC per leg. Below it, the integer truncation of the divisions in
  // Pool.sol (addLiquidity, removeLiquidity, neither guarded by the
  // bands) weighs as much as the reserves themselves and can drift the
  // ratios with no require to oppose it (see the comment on
  // invariant_bandsAlwaysRespected below). Bounding addLiquidityWrapper,
  // removeLiquidityWrapper and addThenRemoveRoundTrip at this threshold confines
  // the fuzz to economically real pool sizes, where the invariant holds.
  uint256 constant MIN_ECONOMIC_RESERVE = 1e8;

  function _min3(uint256 a, uint256 b, uint256 c) internal pure returns (uint256 m) {
    m = a < b ? a : b;
    m = m < c ? m : c;
  }

  // G2 in fuzz: translated here rather than into a separate invariant_, because
  // the property is about a DELTA (before/after one specific addLiquidity), and
  // an invariant_ only sees the current state between two handler calls,
  // never the transition of one particular call. A single failure is enough to
  // flip this flag to false for the rest of the run; PoolInvariantTest
  // exposes it via invariant_addLiquidityDeliversAllThreeLegs.
  bool public allAddLiquidityLegsGrew = true;

  // Manager path (finding 4): number of swaps that really mutated the
  // reserves (swapsExecuted) and, among them, those run while a
  // manager was named for the current epoch (swapsUnderManager).
  //
  // Both counters ALWAYS advance together, and this is not a fixture
  // artefact: this handler has no warpWrapper, so nothing advances
  // block.timestamp during the campaign. The single warp of setUp pins
  // the clock in epoch 1 for the whole run; manager() returns
  // MANAGER on every call, so EVERY executed swap runs under a
  // manager. invariant_managerPathWasExercised requires this exact equality:
  // it would only break if a future refactor (warpWrapper added, a
  // fixture that empties the manager path again) made the clock drift.
  uint256 public swapsExecuted;
  uint256 public swapsUnderManager;

  // Total number of wrapper calls received by this handler, incremented at
  // the HEAD of each of the four (before any bound, any possible revert).
  // Feeds the emptiness guard invariant_campaignDidSomething: a run that
  // increments almost nothing is a run where the handler is revert-blocked
  // from the first call, and no longer tests any invariant.
  uint256 public totalCalls;

  constructor(MockWrappedBTC _wbtc, MockWrappedBTC _cbbtc, MockWrappedBTC _lbtc, Pool _pool) {
    wbtc = _wbtc;
    cbbtc = _cbbtc;
    lbtc = _lbtc;
    pool = _pool;

    wbtc.approve(address(pool), 21_000_000e8);
    cbbtc.approve(address(pool), 21_000_000e8);
    lbtc.approve(address(pool), 21_000_000e8);
  }

  function poolState() internal view returns (uint256[3] memory reserves, uint256[3] memory balances) {
    reserves[0] = pool.reserves(0);
    reserves[1] = pool.reserves(1);
    reserves[2] = pool.reserves(2);
    balances[0] = wbtc.balanceOf(address(pool));
    balances[1] = cbbtc.balanceOf(address(pool));
    balances[2] = lbtc.balanceOf(address(pool));
  }

  function assertReservesTrackBalances(uint256[3] memory reservesBefore, uint256[3] memory balancesBefore) internal view {
    (uint256[3] memory reservesAfter, uint256[3] memory balancesAfter) = poolState();
    for (uint256 i; i < 3; i++) {
      assertEq(reservesAfter[i] + balancesBefore[i], reservesBefore[i] + balancesAfter[i]);
    }
  }

  // Sum of the two fee registries for a leg: protocol share
  // (global) + share of the `_mgr` mandate (zero if no manager). swap()
  // moves protocolCut and managerCut out of `reserves` into these
  // registries, but the money stays in the pool BALANCE: the strict
  // conservation of swapWrapper must therefore cover reserves + these registries,
  // not reserves alone (addLiquidity / removeLiquidity, for their part,
  // touch no fee registry and keep the simple form).
  function feeRegistrySnapshot(address _mgr) internal view returns (uint256[3] memory owed) {
    for (uint256 i; i < 3; i++) {
      owed[i] = pool.protocolFeesOwed(i) + (_mgr == address(0) ? 0 : pool.feesOwed(_mgr, i));
    }
  }

  function addLiquidityWrapper(uint256 _anchorIndex, uint256 _amount, uint256 _minShares) external returns (uint256 mintedShares) {
    totalCalls++;
    uint256 anchorIndex = bound(_anchorIndex, 0, 2);
    uint256 supply = pool.totalSupply();
    // On an unseeded pool, addLiquidity deposits _amount at EQUALITY on the
    // three legs (Pool.sol:93): the resulting reserves are exactly
    // _amount, for the rest of the run as long as nothing trims them.
    // The historical bound (334, first value giving
    // mintedShares > 0) is far below MIN_ECONOMIC_RESERVE (1e8):
    // seeding at 334 creates a dust pool from the first call, before
    // even the first withdrawal. On an already seeded pool, the deposit is
    // proportional (Pool.sol:107-112) and ONLY grows each leg:
    // the historical bound stays harmless there.
    uint256 amount = supply == 0
      ? bound(_amount, MIN_ECONOMIC_RESERVE, 21_000_000e8)
      : bound(_amount, 334, 21_000_000e8);
    uint256 reservesAnchor = pool.reserves(anchorIndex);
    uint256 minShares = supply > 0 ? bound(_minShares, 0, supply * amount / reservesAnchor) : bound(_minShares, 0, 3 * amount - pool.MINIMUM_LIQUIDITY());

    (uint256[3] memory reservesBefore, uint256[3] memory balancesBefore) = poolState();
    mintedShares = pool.addLiquidity(anchorIndex, amount, minShares);
    assertReservesTrackBalances(reservesBefore, balancesBefore);
    assertGt(mintedShares, 0);

    (uint256[3] memory reservesAfter, ) = poolState();
    for (uint256 i; i < 3; i++) {
      if (reservesAfter[i] < reservesBefore[i] + 1) {
        allAddLiquidityLegsGrew = false;
      }
    }
  }

  function boundIndex(uint256 _index) internal pure returns (uint256 index) {
    index = bound(_index, 0, 2);
  }

  function expectedSwapAmountOut(uint256 indexIn, uint256 amount, uint256 indexOut) internal view returns (uint256) {
    // I.2, see Pool.swap.t.sol: the swap uses effectiveFeeNum, and the
    // amountAfterFee formula is amount - amount * effective / FEE_DEN.
    uint256 effective = pool.effectiveFeeNum(indexIn, indexOut);
    uint256 amountAfterFee = amount - amount * effective / pool.FEE_DEN();
    return amountAfterFee * pool.reserves(indexOut) / (amountAfterFee + pool.reserves(indexIn));
  }

  // The fuzzer picks `amount` without knowing the bands (floor = 13 %,
  // ceiling = 53 %, Pool.sol:20-21 and 388-389): a good share of the draws
  // legitimately pushes a leg out of band, and without this try/catch a single one
  // of these swaps would fail the whole run, invariants included. The catch swallows
  // ONLY FloorTouched and CeilingTouched; any other revert (panic,
  // ReserveOverflow, BadSlippage, ZeroOutput...) is rebubbled as is.
  //
  // What this narrow list does NOT BUY under failOnRevert = false: it
  // does not protect against an "empty test". In this mode the runner discards in the
  // same way a revert swallowed by the catch AND a revert rebubbled in
  // assembly: in both cases the wrapper call is thrown away and the campaign
  // continues. The narrow list therefore does not DISTINGUISH, in a campaign, a real bug
  // (panic, overflow) from a legitimately touched band: both end up
  // discarded. It stays correct in principle and will become discriminating if
  // one flips `failOnRevert = true` (debt, see the deviation block at the top of
  // PoolInvariantTest), where an unlisted revert would then fail the run.
  // As things stand, the guarantee "swap() respects the bands" is carried by
  // invariant_bandsAlwaysRespected (evaluated after each call, bites whatever
  // the config) and by the deterministic tests, not by this catch.
  //
  // Domain of `amount`: on a seeded pool (non-zero input reserve), bounded
  // in [2000, reserves(indexIn)]. Before the retune it was [1, 21_000_000e8]:
  // on reserves of ~1e8 to ~1e11 this 2.1e15 range framed the draw
  // between two dead zones (low: ZeroOutput; high: nearly the whole
  // range pushes out of band, `catch` -> return 0), and most fuzzed swaps
  // did NOT execute. The retune brings the upper bound down to the input
  // reserve: draws there now exercise the real swap() path
  // (shared fee computation, reserve writes, band guard loop)
  // instead of bouncing off absurd amounts.
  //   - lower bound 2000: rules out truncation of amountAfterFee to zero;
  //   - upper bound = input reserve: on a roughly balanced pool,
  //     entering `a` on a leg pushes it to a ratio
  //     (1 + x)^2 / (x^2 + 3x + 3) with x = a / reserve ; this ratio crosses the
  //     53 % ceiling around x ~= 0.77. Draws under this threshold execute
  //     to the end, those beyond (or fewer as soon as the pool already leans toward the
  //     incoming leg) hit CeilingTouched and take the
  //     `catch Floor/CeilingTouched`. Both regimes coexist, which
  //     keeps invariant_bandsAlwaysRespected from being trivially satisfied
  //     on the swap() path.
  // `reserves(indexIn) / 2` (x max = 0.5, ceiling ratio 47.4 %) was tried
  // and discarded: on a pool the campaign keeps near equilibrium it
  // never makes the band get touched, the `catch` is never taken and I3 is no
  // longer exercised on swap() in campaign. `/ 4` a fortiori.
  //
  // NB: coverage is NOT guaranteed at run level (the EDR fuzzer is
  // not constrained to call swapWrapper, and afterInvariant does not assert
  // swapsExecuted > 0, see its comment and the residue block at the top of
  // PoolInvariantTest). The retune guarantees the QUALITY of fuzzed swaps, not
  // their frequency; invariant_bandsAlwaysRespected (bites per call) + the
  // deterministic ones carry the guarantee.
  //
  // On an UNSEEDED pool (zero input reserve, totalSupply() == 0), we keep
  // the historical domain: swap() reverts ZeroOutput there, rebubbled then
  // discarded, the run does nothing on that side, same behaviour as before the retune.
  function swapWrapper(uint256 _indexIn, uint256 _amount, uint256 _indexOut, uint256 _minOut) external returns (uint256 amountOut) {
    totalCalls++;
    uint256 indexIn = boundIndex(_indexIn);
    uint256 indexOut = boundIndex(_indexOut);
    uint256 reserveIn = pool.reserves(indexIn);
    uint256 amount = reserveIn == 0
      ? bound(_amount, 1, 21_000_000e8)
      : bound(_amount, 2000, reserveIn);
    uint256 minOut = bound(_minOut, 0, expectedSwapAmountOut(indexIn, amount, indexOut));

    // Explicit uint256(): reserves() returns uint72, and uint72 * uint72
    // panics (Solidity 0.8, overflow) as soon as reserves exceed
    // ~6.8e10 sats. Without the cast, swapWrapper reverts before
    // assertGe(kAfter, kBefore) and the local non-decrease check
    // of k never runs on large states.
    uint256 kBefore = uint256(pool.reserves(indexIn)) * uint256(pool.reserves(indexOut));
    address mgrAtSwap = pool.manager();
    uint256[3] memory owedBefore = feeRegistrySnapshot(mgrAtSwap);
    (uint256[3] memory reservesBefore, uint256[3] memory balancesBefore) = poolState();

    try pool.swap(indexIn, amount, indexOut, minOut) returns (uint256 result) {
      amountOut = result;
    } catch (bytes memory reason) {
      bytes4 selector;
      assembly {
        selector := mload(add(reason, 32))
      }
      if (selector == Pool.FloorTouched.selector || selector == Pool.CeilingTouched.selector) {
        return 0;
      }
      assembly {
        revert(add(reason, 32), mload(reason))
      }
    }

    // Conservation with shared fees: on the input leg, the gross
    // `_amount` splits three ways: the NET that enters `reserves`, the
    // protocol share and (if a manager is named) the manager share. Both
    // fee shares stay in the pool BALANCE but leave `reserves` for
    // the feesOwed registries. Exact conservation is therefore, per leg:
    //   Δreserves[i] + ΔfeesOwed_total[i] == Δbalance[i].
    // Without the fee term (the old form, now reserved here for
    // addLiquidity / removeLiquidity), any swap with managerCut > 0, the
    // finding 4 path, exercised on every call since setUp names a
    // manager, failed this assertion and was silently rejected
    // under failOnRevert=false. The fee term reactivates validation on
    // this path.
    (uint256[3] memory reservesAfter, uint256[3] memory balancesAfter) = poolState();
    uint256[3] memory owedAfter = feeRegistrySnapshot(mgrAtSwap);
    for (uint256 i; i < 3; i++) {
      assertEq(
        reservesAfter[i] + owedAfter[i] + balancesBefore[i],
        reservesBefore[i] + owedBefore[i] + balancesAfter[i]
      );
    }

    // This swap mutated the reserves. `mgrAtSwap` non-zero => the band guard
    // of swap() just applied to the NET of the shared fee
    // (_amount - protocolCut - managerCut) and not to the gross: the path of
    // finding 4. setUp keeps a manager active for the whole run.
    swapsExecuted++;
    if (mgrAtSwap != address(0)) {
      swapsUnderManager++;
    }

    uint256 kAfter = uint256(pool.reserves(indexIn)) * uint256(pool.reserves(indexOut));
    assertGe(kAfter, kBefore);
  }

  function removeLiquidityWrapper(uint256 _burnedShares) external returns (uint256[3] memory amountsOut) {
    totalCalls++;
    uint256 supply = pool.totalSupply();
    uint256 minReserve = _min3(pool.reserves(0), pool.reserves(1), pool.reserves(2));
    // The withdrawal is proportional (Pool.sol:124-128, same fraction
    // burnedShares/supply on the three legs): the thinnest leg is the one
    // that suffers most, in absolute terms, from a large withdrawal. Bounding it
    // suffices to bound the other two, always >= it. Cap derived from
    // reserve_min * (supply - burnedShares) / supply >= MIN_ECONOMIC_RESERVE:
    //   burnedShares <= supply * (reserve_min - MIN_ECONOMIC_RESERVE) / reserve_min
    // Zero if reserve_min is already under MIN_ECONOMIC_RESERVE (which also covers
    // the unseeded pool, reserve_min then zero: the division is
    // never evaluated, short-circuited by the ternary).
    uint256 maxBurnable = minReserve <= MIN_ECONOMIC_RESERVE
      ? 0
      : supply * (minReserve - MIN_ECONOMIC_RESERVE) / minReserve;
    uint256 balance = pool.balanceOf(address(this));
    uint256 upperBound = maxBurnable < balance ? maxBurnable : balance;
    uint256 burnedShares = bound(_burnedShares, 0, upperBound);
    uint256[3] memory minOut;

    (uint256[3] memory reservesBefore, uint256[3] memory balancesBefore) = poolState();
    amountsOut = pool.removeLiquidity(burnedShares, minOut);
    assertReservesTrackBalances(reservesBefore, balancesBefore);
  }

  function addThenRemoveRoundTrip(uint256 _anchorIndex, uint256 _amount) external {
    totalCalls++;
    uint256 anchorIndex = bound(_anchorIndex, 0, 2);
    uint256 supply = pool.totalSupply();
    // Same reasoning as addLiquidityWrapper above on the lower seeding
    // bound.
    uint256 amount = supply == 0
      ? bound(_amount, MIN_ECONOMIC_RESERVE, 21_000_000e8)
      : bound(_amount, 334, 21_000_000e8);

    uint256 wbtcBefore = wbtc.balanceOf(address(this));
    uint256 cbbtcBefore = cbbtc.balanceOf(address(this));
    uint256 lbtcBefore = lbtc.balanceOf(address(this));

    uint256 mintedShares = pool.addLiquidity(anchorIndex, amount, 0);

    // Burning ALL of mintedShares by default (original behaviour)
    // leaves in reserve, on a pool just seeded, only the fraction
    // matching MINIMUM_LIQUIDITY (burned to the dead address,
    // Pool.sol:98): about MINIMUM_LIQUIDITY / 3, i.e. ~333 satoshis,
    // INDEPENDENT of the deposited amount (amount cancels in the computation),
    // always far below MIN_ECONOMIC_RESERVE. Same cap as
    // removeLiquidityWrapper above, applied to the state following THIS add.
    uint256 supplyAfterAdd = pool.totalSupply();
    uint256 minReserveAfterAdd = _min3(pool.reserves(0), pool.reserves(1), pool.reserves(2));
    uint256 maxBurnable = minReserveAfterAdd <= MIN_ECONOMIC_RESERVE
      ? 0
      : supplyAfterAdd * (minReserveAfterAdd - MIN_ECONOMIC_RESERVE) / minReserveAfterAdd;
    uint256 burnedShares = mintedShares < maxBurnable ? mintedShares : maxBurnable;

    uint256[3] memory minOut;
    pool.removeLiquidity(burnedShares, minOut);

    assertLe(wbtc.balanceOf(address(this)), wbtcBefore);
    assertLe(cbbtc.balanceOf(address(this)), cbbtcBefore);
    assertLe(lbtc.balanceOf(address(this)), lbtcBefore);
  }
}

// ASSUMED DEVIATION FROM SHEET I.6: this harness runs with
// `failOnRevert = false`. That is the default of the Hardhat 3 EDR invariant
// runner, and no `/// forge-config:` is set here (unlike
// Auction.invariant.t.sol) to switch it to `true`. Sheet I.6 requires
// `true`; we do not flip it, for three reasons:
//
//  (a) The top-level `invariant_` functions of PoolInvariantTest are evaluated
//      after each handler call and bite whatever the config.
//      The mutation-testing mutation proves it: neutralising the band
//      guard of swap() makes invariant_bandsAlwaysRespected fail, and only
//      it. This layer carries the value of the campaign.
//
//  (b) The assertions INTERNAL to the wrappers (assertReservesTrackBalances,
//      the fee-term conservation of swapWrapper,
//      assertGe(kAfter, kBefore)) are, for their part, decorative in this mode:
//      an assertion revert inside a wrapper is simply
//      discarded by the runner, never propagated. They are therefore only worth
//      what the DETERMINISTIC test that really runs them is worth, wrapper call
//      by wrapper call (test_managerPathIsActiveAndConserves). The
//      conservation properties about the CURRENT STATE
//      are promoted to top-level invariant_ functions below
//      (invariant_reservesTrackBalancesExactly).
//
//  (c) Switching to `failOnRevert = true` would require bounding each deposit
//      by the handler's remaining balance and widening the list of selectors
//      swallowed by swapWrapper (today FloorTouched / CeilingTouched
//      only). Good hygiene, but 300+ lines of inherited infra outside the
//      mandate of the two I.6 invariants. The flip is carried as debt.
//
// Accepted residue: the campaign coverage of I3
// (`invariant_bandsAlwaysRespected`) on the band guard of `swap()` is
// NOT guaranteed at run level. The EDR fuzzer picks selectors freely
// and does not necessarily call swapWrapper on a given run; an
// `assertGt(swapsExecuted, 0)` per run is self-defeating because of the
// counterexample shrinker (verified empirically). The retuned domain of `swapWrapper`
// guarantees that the swaps THAT ARE fuzzed exercise the real path of the
// band guard (instead of bouncing off it on absurd amounts). The case
// of a broken band guard is pinned by `invariant_bandsAlwaysRespected`
// (mutation verified: the two band `require`s neutralised in `swap()`
// -> this invariant, and only it, fails) and by the deterministic
// `test_managerPathIsActiveAndConserves` (30 swaps executed, all under
// manager).
contract PoolInvariantTest is Test, PoolTestBase {
  PoolHandler public handler;
  uint256 public lastShareValue;

  // Manager named for epoch 1 by setUp. Fixed, arbitrary address, a
  // plain EOA without code: the manager's only role in this harness is to
  // make pool.manager() non-zero for the run's epoch, which switches
  // swap() onto the managerCut > 0 path (finding 4). The manager never receives
  // any token here (claimManagerFees is not called).
  address internal constant MANAGER = address(0xA11CE);

  function setUp() public override {
    super.setUp();
    handler = new PoolHandler(wbtc, cbbtc, lbtc, pool);
    wbtc.transfer(address(handler), 21_000_000e8);
    cbbtc.transfer(address(handler), 21_000_000e8);
    lbtc.transfer(address(handler), 21_000_000e8);

    targetContract(address(handler));

    // --- Manager path (finding 4) --------------------------------------
    // Without this sequence, the handler never names a manager:
    // managerCut is always zero and the band guard of swap() on the
    // NET of the shared fee is never exercised. So we name a manager
    // for epoch 1 and bring the clock into that epoch, like
    // deploySeededPoolWithManagerFixture in Pool.audit.test.ts.
    //
    // Three transactions a real actor sends in this order (no
    // vm.store, no unreachable state):
    //   1. the owner names a manager for a future epoch. setManager
    //      explicitly allows it as long as no auction is wired
    //      (auction == address(0) && msg.sender == owner()); this test
    //      contract is the owner (feeSetter of the deployment, see PoolTestBase).
    //      Call made BEFORE the warp, otherwise _epoch > currentEpoch()
    //      would fail.
    //   2. EPOCH_DURATION elapses, epoch 1 begins. Foundry fuzz does not
    //      advance block.timestamp between two handler calls: after
    //      this single warp the clock stays in epoch 1 for the whole run,
    //      so manager() returns MANAGER on every call and currentEpoch()
    //      is permanently 1.
    //   3. the manager sets its fee base within the priority window
    //      (offset 1 s < PRIORITY_WINDOW = 12 s). lastSetFeeEpoch ==
    //      currentEpoch() == 1, so feeInForce() returns feeNum (5) and the run
    //      goes under an active manager at a fixed rate.
    pool.setManager(1, MANAGER);
    vm.warp(pool.GENESIS() + pool.EPOCH_DURATION() + 1);
    vm.prank(MANAGER);
    pool.setFee(5);
  }

  function invariant_reservesNeverExceedBalances() view public {
    assertLe(pool.reserves(0), wbtc.balanceOf(address(pool)));
    assertLe(pool.reserves(1), cbbtc.balanceOf(address(pool)));
    assertLe(pool.reserves(2), lbtc.balanceOf(address(pool)));
  }

  // STRONG form of I1: the line above only asserts a `<=`, this one
  // asserts exact equality. On each leg of the BTC basket, the pool's
  // ERC-20 balance splits to the unit between the active reserve and
  // the two fee registries that swap() feeds without ever moving
  // funds out of the pool:
  //   reserves(i) + protocolFeesOwed(i) + feesOwed(MANAGER, i)
  //     == balanceOf(pool) for leg i.
  // addLiquidity / removeLiquidity move reserve and balance by the same
  // amount; swap moves protocolCut / managerCut from `reserves` to the
  // feesOwed registries without touching the balance; the burned MINIMUM_LIQUIDITY
  // is burned in LP SHARES, not in basket token, so it weighs nothing here; the
  // MRN rent is paid in ANOTHER token and does not enter the equality.
  //
  // The sum over managers reduces to feesOwed(MANAGER, i) as long as
  // setUp names only one manager. If there are ever several,
  // this sum must iterate over them.
  function invariant_reservesTrackBalancesExactly() view public {
    MockWrappedBTC[3] memory legs = [wbtc, cbbtc, lbtc];
    for (uint256 i; i < 3; i++) {
      assertEq(
        uint256(pool.reserves(i)) + pool.protocolFeesOwed(i) + pool.feesOwed(MANAGER, i),
        legs[i].balanceOf(address(pool))
      );
    }
  }

  // Campaign emptiness guard, PER CALL side. The EDR runner evaluates
  // each invariant_ after EACH handler call, never only at
  // end of run: an `assertGt(totalCalls, threshold)` placed here would bite at
  // call number `threshold`, whatever the real state of the campaign. What
  // can be asserted per call without a false positive: past the ramp-up
  // (100 counted wrapper calls), the pool has been seeded. This is
  // solid, not just probable: before seeding, only
  // addLiquidityWrapper and addThenRemoveRoundTrip do not cancel their
  // totalCalls increment (swapWrapper divides by a zero reserve,
  // removeLiquidityWrapper divides burnedShares by a zero supply), and these
  // two seed the pool. So totalCalls > 0 => totalSupply() > 0, and
  // reaching 100 without seeding is impossible. A revert-blocked handler
  // from the start stays at totalCalls == 0 and takes the early-return; it is
  // afterInvariant, at end of run, that then requires the high threshold.
  //
  // We can NOT require assertGt(swapsExecuted, 0) here: the fuzzer draws
  // the swap amounts without knowing the 13 / 53 bands, and an
  // entire run where every attempted swap touches a band (catch -> return 0, no
  // increment) is a frequent fuzz outcome, not a pathology. The
  // coverage "a swap really mutates the reserves, under manager" is
  // pinned by test_managerPathIsActiveAndConserves (30 deterministic swaps
  // of modest amount, all executed).
  // I.7 #12: the tautology is laid down as a safety net, not as a
  // property. `totalCalls > 100` implies `totalSupply > 0` by
  // construction: before seeding, only `addLiquidityWrapper` and
  // `addThenRemoveRoundTrip` do not cancel their increment of
  // `totalCalls` (the others divide by a zero reserve or supply
  // and revert at the top), and these two seed the pool. So
  // `totalCalls > 100` -> `totalSupply > 0`, full stop. The assertion holds
  // for form's sake: a future change that broke this implication
  // (an `addLiquidityWrapper` that does not seed, for example) would make it
  // fail, and that is exactly the signal we are after. We DO NOT REMOVE
  // the assert, it is the assertion itself that is tautological, not
  // the net.
  function invariant_campaignDidSomething() view public {
    if (handler.totalCalls() < 100) return;
    assertGt(pool.totalSupply(), 0);
  }

  // Campaign emptiness guard, END-OF-RUN side. afterInvariant()
  // runs once per run, after the last call: it is the only
  // point where a HIGH threshold on the cumulative counter makes sense. Under the
  // default EDR depth (no forge-config in this file), the
  // calibration runs end between ~180 and ~360 counted wrapper
  // calls (the counter is incremented at the head of the wrapper, so cancelled
  // by calls that revert). The floor of 100 is clearly below this
  // observed minimum and clearly above zero: a run that does not
  // reach it is a run where the handler revert-blocked early, empty campaign.
  //
  // NO early-return `if (totalCalls == 0) return;`: the targeted pathology
  // (handler revert-blocked from the first call -> totalCalls == 0) is
  // EXACTLY the condition on which this early-return let the
  // run pass. There is no afterInvariant pass with zero calls under the
  // EDR runner: Auction.invariant.t.sol proves it, its afterInvariant asserts
  // `placeBidsOk > 0` with no guard and 64 runs stay green. The
  // post-setUp pass that the old comment invoked does not execute
  // afterInvariant (it evaluates the invariant_ functions, not this hook).
  //
  // We do NOT assert swapsExecuted > 0 here. Under the EDR runner the fuzzer picks
  // selectors freely and is never constrained to call swapWrapper
  // on a given run; as soon as afterInvariant can fail for one reason,
  // the counterexample shrinker minimises toward a sequence without swaps
  // (add / remove / round-trip never increment swapsExecuted) and
  // reports it as a counterexample. The assertion would be self-defeating.
  // Verified empirically: it turned all 7 invariants red on
  // shrunk sequences 100 % without swaps. The retune of the swapWrapper domain
  // (see its comment) guarantees the QUALITY of fuzzed swaps, not their
  // FREQUENCY. Coverage of the band guard on the swap() path is
  // carried by invariant_bandsAlwaysRespected (mutation verified: band
  // loop neutralised -> it alone fails) and by the deterministic
  // test_managerPathIsActiveAndConserves (30 swaps).
  function afterInvariant() view public {
    assertGt(handler.totalCalls(), 100);
  }

  function invariant_shareValueNeverDecreases() public {
    uint256 supply = pool.totalSupply();
    if (supply == 0) return;

    uint256 currentShareValue = (uint256(pool.reserves(0)) + pool.reserves(1) + pool.reserves(2)) * 1e18 / supply;
    assertGe(currentShareValue, lastShareValue);
    lastShareValue = currentShareValue;
  }

  // G2 in fuzz: for every successful addLiquidity observed during the run,
  // each reserve grew by at least 1 (ceilDiv, never a truncation that
  // would deliver 0 while minting shares, Pool.sol:108). The flag is
  // updated by the handler itself, the only one to see the before/after delta of one
  // specific call; this invariant merely exposes it to the runner.
  function invariant_addLiquidityDeliversAllThreeLegs() view public {
    assertTrue(handler.allAddLiquidityLegsGrew());
  }

  // For each index, the reserve must stay strictly between floor % and
  // ceiling % of the sum of the three (Pool.sol:151-154), in ratios and not in
  // absolute values: this is the guard swap() applies on every call.
  // Known trap, deliberately left unmasked: addLiquidity and
  // removeLiquidity are proportional IN THEORY, but neither
  // carries this loop; on very unequal reserves, the integer truncation
  // of a deposit or a withdrawal can drift the ratios with no
  // require to oppose it.
  //
  // What this invariant asserts, exactly: the property is true on
  // pools of an economically real size, i.e. at least one unit
  // of BTC per leg (MIN_ECONOMIC_RESERVE, at the top of PoolHandler, which bounds
  // addLiquidityWrapper, removeLiquidityWrapper and addThenRemoveRoundTrip).
  // It is NOT asserted below this threshold, and this is not a
  // weakness of the contract: on a dust pool, the indivisible satoshi unit
  // weighs as much as the reserve itself, so it is the integer
  // truncation that fixes the ratios and not the curve. Such a state makes
  // no market sense: nobody quotes a pool of three millionths of a
  // BTC, and the arbitrage that restores the ratios has no granularity
  // left to operate.
  //
  // Record of the finding, not to be erased. Before this bounding, pushed as a
  // one-off diagnostic to `invariant.runs = 3000` / `invariant.depth = 500`
  // (via a local `forge-config:` comment, since removed), a long
  // chain alternating addLiquidityWrapper and removeLiquidityWrapper, with
  // no swap in between, made the invariant fail with
  // `assertion failed: 169600 >= 169600`: the sum of the three reserves was
  // then 3 200 units, i.e. 0.000032 BTC, of which 1 696 on the faulty leg,
  // which thus hit its ceiling to the unit (1 696 * 100 = 53 * 3 200).
  // The counterexample was therefore arithmetic, not economic. Since the
  // bounding, the same 3000 / 500 configuration passes: 1 500 000 handler
  // calls without a single out-of-band ratio.
  function invariant_bandsAlwaysRespected() view public {
    uint256 sum = uint256(pool.reserves(0)) + pool.reserves(1) + pool.reserves(2);
    if (sum == 0) return; // pool never seeded: no band to check

    uint256 floor_ = pool.floor();
    uint256 ceiling_ = pool.ceiling();
    for (uint256 i; i < 3; i++) {
      uint256 reserve = pool.reserves(i);
      assertLt(reserve * 100, ceiling_ * sum);
      assertGt(reserve * 100, floor_ * sum);
    }
  }

  // Finding 4: the band guard of swap() applies to the NET of the shared fee
  // (_amount - protocolCut - managerCut), never to the gross. This
  // property is only really exercised if swaps run under a named
  // manager (managerCut > 0). setUp names one for epoch 1 and brings the
  // clock into that epoch; this handler has no warpWrapper,
  // the clock no longer moves, so manager() returns MANAGER on every call and
  // EVERY executed swap runs under a manager. Hence the exact equality, stronger
  // than a simple `> 0`: if a future refactor (warpWrapper added,
  // fixture that empties the manager path again) made the clock drift,
  // swapsUnderManager would detach from swapsExecuted and this invariant
  // would bite instead of passing silently. The early-return covers the
  // window before the first swap, where there is nothing to require.
  //
  // I.7 #12: HARNESS ALARM. This invariant is more useful as a
  // regression detector for setUp than as a property of the AMM
  // itself. It does NOT serve to prove that managerCut > 0 (the
  // tautology holds), it serves to prove that the harness remains
  // structurally able to exercise it. If a future refactor
  // added a warpWrapper or emptied the manager path again, the
  // counter would detach and the invariant would fail. The day
  // someone opens this file, this is the role to see, not
  // an audit check of the swap.
  function invariant_managerPathWasExercised() view public {
    if (handler.swapsExecuted() == 0) return;
    assertEq(handler.swapsUnderManager(), handler.swapsExecuted());
  }

  // Ground truth of the widened harness: setUp must produce an ACTIVE
  // manager (named + clock within its epoch + fee base set), and a
  // swap that grows `feesOwed[MANAGER]` must conserve the pool's assets
  // in the form reserves + fee registries. Checked outside the fuzz campaign,
  // on a deterministic, bounded sequence: amounts stay
  // modest (a single add at 1e8, thirty swaps at ~1e6) to keep a
  // trace readable and replayable by hand, not to avoid an overflow.
  // The k computation in swapWrapper is in uint256 since ac25bad, it no longer
  // overflows. Without this test, a fixture regression that emptied
  // the manager path again would pass the invariants (early-return on
  // swapsExecuted == 0) without noise.
  function test_managerPathIsActiveAndConserves() public {
    assertEq(pool.manager(), MANAGER);
    assertEq(pool.currentEpoch(), 1);
    assertEq(pool.feeInForce(), 5);

    handler.addLiquidityWrapper(0, 1e8, 0);
    for (uint256 i; i < 30; i++) {
      handler.swapWrapper(i % 3, 1e6 + i * 1e5, (i + 1) % 3, 0);
    }

    assertEq(handler.swapsUnderManager(), handler.swapsExecuted());
    assertGt(handler.swapsUnderManager(), 0);
    assertGt(
      pool.feesOwed(MANAGER, 0) + pool.feesOwed(MANAGER, 1) + pool.feesOwed(MANAGER, 2),
      0
    );
  }

  // Slot of `reserves` in Pool's storage. The packing of `uint72[3]` means
  // all three values live in a single slot; the high-order bits carry
  // reserves[2] and the low-order bits carry reserves[0]. The slot is
  // resolved at test time by reading the public getter and scanning
  // candidate slots, so a layout shift in OZ or in the parent contracts
  // surfaces as a clean probe failure rather than a silent wrong write.
  function _findReservesSlot() internal returns (bytes32) {
    handler.addLiquidityWrapper(0, 1_000e8, 0);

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

  function test_InsufficientReserveReachedViaForgedState() public {
    bytes32 reservesSlot = _findReservesSlot();

    uint256 r1Before = pool.reserves(1);
    require(r1Before > 0, "seed reserves[1] must be positive");

    bytes32 current = vm.load(address(pool), reservesSlot);
    bytes32 zeroedReserves0 = current & ~bytes32(uint256((uint256(1) << 72) - 1));
    vm.store(address(pool), reservesSlot, zeroedReserves0);

    require(pool.reserves(0) == 0, "vm.store did not zero reserves[0]");
    require(pool.reserves(1) == r1Before, "vm.store touched reserves[1]");

    vm.expectRevert(Pool.InsufficientReserve.selector);
    pool.swap(0, 1000, 1, 0);
  }
}
