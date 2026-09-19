// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.36;

import {CommonBase} from "forge-std/Base.sol";
import {StdUtils} from "forge-std/StdUtils.sol";
import {StdAssertions} from "forge-std/StdAssertions.sol";
import {Test} from "forge-std/Test.sol";
import {console} from "forge-std/console.sol";
import {Pool} from "../contracts/Pool.sol";
import {MRN} from "../contracts/MRN.sol";
import {MockWrappedBTC} from "../contracts/MockWrappedBTC.sol";
import {Auction} from "../contracts/Auction.sol";

// ---------------------------------------------------------------------------
// I.6 / I4: Foundry invariant: the MRN held by the Auction covers its
// three liabilities at all times.
//
//   mrn.balanceOf(address(auction)) == sumRefunds + pendingAmount + highBid
//                                      + deadMrn   (handler counter)
//
// The Auction's liability reads as three items, all on-chain:
//   - `sumRefunds`     : the sum of the `refunds[a]` credited and not yet
//                        pulled, recomputed at each check over the FIXED set
//                        of handler actors (no ghost accumulator);
//   - `pendingAmount`  : the amount of a won mandate not yet settled,
//                        captured by the compare-based reset in
//                        `placeBid` or by `settle()`;
//   - `highBid`        : the leading bid of the current auction.
//
// The assertion is an EXACT EQUALITY: `held == owed + deadMrn`. The Auction's
// MRN balance exceeds its on-chain liability by a single measurable item.
// AUDIT F1: a mandate captured by a `placeBid` reset whose
// epoch has already rolled over is now SETTLEABLE: `_settle` detects the
// stale epoch, credits `refunds[pendingBidder]` in full and purges the slot,
// where it used to revert `EpochAlreadyStarted` forever. That MRN is
// no longer dead: it sits in `pendingAmount` before settlement and in
// `refunds` after, the on-chain liability covers it on both sides. The
// residual item is elsewhere: when a SECOND reset overwrites
// `pendingAmount` with the next auction's bid without paying out the old one
// (`Auction.sol` placeBid (1): the capture `pendingEpoch = sellingEpoch;
// pendingAmount = highBid;` is unconditional as soon as `highBidder !=
// address(0)` at reset), the old pending's MRN stays locked
// in the Auction with no matching obligation. The handler ACCUMULATES exactly these
// overwritten amounts in `deadMrn`, one by one, at the moment
// the reset makes them untraceable (the capture also overwrites
// `pendingBidder`, so nobody can claim the old amount any more:
// this is what the F1 fix does NOT repair, and what this counter measures).
// `owed + deadMrn` then covers the whole balance to the wei,
// and the equality becomes discriminating: a
// liability-side mutation (removing a `refunds[x] +=`, a `pendingAmount =`)
// breaks `held == owed + deadMrn` where a `>=` with a growing margin would have
// absorbed it. `deadMrn` counts ONLY MRN really frozen: the 30/70 split of
// the old pending was never extracted (a `_settle` on a
// stale epoch burns nothing and pays no rent) and its beneficiary was
// erased from the slot by the next capture. No MRN still settleable or
// refundable enters it.
//
// RECORDED DEVIATION (see brief I.6 and sheet I.6-fuzzing-invariants):
// the sheet houses all of Half B in `Pool.invariant.t.sol`. I4 has its own
// handler (`placeBid` / `settle` / `withdrawRefund` / `warp`) and its own
// target (`address(auction)` as the subject of the invariant, `address(handler)`
// as `targetContract`); a separate `Auction.invariant.t.sol` file is
// cleaner than a file named `Pool` carrying both.
//
// failOnRevert = true, NON-NEGOTIABLE. New file: each wrapper `bound()`s
// its arguments into a domain where the call succeeds, or wraps the LEGITIMATE
// revert in a `try/catch` that swallows ONLY NAMED and documented selectors
// (never a bare `catch`, never `Panic`, never
// `ERC20InsufficientAllowance`: the max `approve` is set in the handler's
// constructor). The config is set in a local `forge-config:` comment
// on the invariant, the project having no `foundry.toml`.
//
// SWALLOWED SELECTORS (expected revert, not a masked bug):
//   placeBidWrapper     : Auction.WindowClosed        : the bid window
//     (900 s after the start of the sold epoch) is closed. DEAD CODE IN
//     CAMPAIGN: the window realignment at the top of `placeBidWrapper` (see the
//     DEVIATION documented there) ALWAYS precedes the threshold computation and
//     the `placeBid` call, and it advances time to the next
//     opening as soon as the current window is closed. No handler path
//     closes the window again between this realignment and the call: the fuzzer
//     therefore cannot reach `WindowClosed`, and `windowClosedCatches`
//     stays structurally 0 (verified over repeated runs). The `catch`
//     is kept ONLY as a defensive guard: if a future change
//     removed or moved the realignment, an out-of-window bid would become
//     possible again and this legitimate revert must not break the campaign.
//     `WindowClosed` stays positively covered by `Auction.test.ts` I] C).
//   settleWrapper       : Auction.NoBidToSettle       : no mandate
//     pending and no current auction to capture (empty slot, R7
//     degradation); this is the documented idempotence of `settle`.
//   settleWrapper       : Auction.WindowStillOpen     : AUDIT F3. The
//     capture of a LIVE auction now requires the bid window
//     of the sold mandate to be closed (`block.timestamp >=
//     startOfEpoch(sellingEpoch - 1) + auctionWindow`). The fuzzer calls
//     `settle` at arbitrary instants, many of which fall inside the
//     window: this is a LEGITIMATE revert, the expected degradation of a
//     bot that settles too early. The settlement path of an already
//     captured `pendingEpoch` is NOT subject to this guard.
//   settleWrapper       : Pool.EpochAlreadyStarted    : DEAD CODE since
//     AUDIT F1. `_settle` itself intercepts `pendingEpoch <=
//     currentEpoch()` and refunds instead of calling `setManager`; and on
//     the nominal path `pendingEpoch == sellingEpoch == currentEpoch() +
//     1`, strictly future. The `catch` is kept as a defensive
//     guard: if a future change removed the stale branch of
//     `_settle`, this revert would become reachable again and must not
//     break the campaign.
//   settleWrapper       : Pool.ManagerAlreadySet      : DEAD CODE, for
//     TWO distinct reasons to hold together. (1) AUDIT F3:
//     a double nomination required a second `settle` on the SAME
//     `sellingEpoch` after new bids; but `settle` is only accepted
//     once the window is closed, and `placeBid` is refused from that same
//     instant (`WindowClosed`), so no bid can land any more on
//     an already settled epoch, the two phases are disjoint. (2) F3 is not
//     enough ON ITS OWN: a strictly future epoch may have been
//     filled by the owner's seeding route, which F6 bounds to
//     `currentEpoch() + 1` without forbidding it. It is `_settle` that
//     closes this second path, treating an already filled `pendingEpoch`
//     as a stale mandate: refund and purge, never a call to
//     `setManager`. Defensive `catch`, same reason as above; the
//     Pool guard stays positively covered by
//     test/Pool.manager.test.ts, which reaches it via the owner route by
//     calling `setManager` twice on the same epoch; and the
//     refund that makes it unreachable from the auction is
//     pinned by AuctionAlreadyNominatedMandateTest
//     (test/Auction.security.t.sol) and by AuctionManagerCouplingTest
//     (contracts/Auction.t.sol), which no longer expect a revert.
//   withdrawRefundWrapper : Auction.NoBidToRefund     : the actor has no
//     refund credited. Nominal case of a pull-only on an empty registry.
//
// `warpWrapper`: `vm.warp` is no actor's transaction, but
// time is not a fabricated state, it is a dimension. It is the only way
// to roll the epochs and exercise the compare-based reset
// (close -> open) and the `pendingEpoch` / `pendingAmount` capture
// which is the heart of the double-counting risk. Allowed and documented for an
// invariant handler.
// ---------------------------------------------------------------------------

contract AuctionHandler is CommonBase, StdUtils, StdAssertions {
  Auction public immutable auction;
  MRN public immutable mrn;
  uint256 public immutable epochDuration;
  uint256 public immutable genesis;

  // FIXED and BOUNDED set of actors. EOAs without code, distinct from the
  // deployed contracts (high addresses). Funded by the test right after
  // construction (the deployer's pre-minted MRN cannot be pushed into
  // an address not yet deployed); their max `approve` to the Auction is
  // set here, in the constructor.
  address[4] public actors;

  // Bid cap imposed on the handler (not on the contract). Without a warp between two
  // calls, a burst of `placeBid` grows `highBid` by +10 % each
  // time (HIGH_BID_BPS): geometric, it would blow up the actors'
  // funding and make `safeTransferFrom` revert with
  // `ERC20InsufficientBalance`, outside the list of swallowed selectors.
  // Beyond this cap the wrapper skips its turn; the window ends up
  // closing and the reset brings `highBid` back to zero. The funding per
  // actor (ACTOR_FUNDING) is chosen far above the geometric sum
  // possible up to this cap.
  uint256 internal constant MAX_BID = 1e22;
  uint256 internal constant BID_SPREAD = 100e18;

  // Coverage counters, exposed to the runner via afterInvariant() and
  // asserted by the deterministic tests at the end of the file.
  uint256 public placeBidsOk;
  uint256 public windowClosedCatches;
  uint256 public settlesOk;
  uint256 public noBidToSettleCatches;
  uint256 public epochAlreadyStartedCatches;
  uint256 public managerAlreadySetCatches;
  // AUDIT F3: new legitimate revert on `settle` (bid window
  // still open). See the list of swallowed selectors in the header.
  uint256 public windowStillOpenCatches;
  uint256 public withdrawsOk;
  uint256 public noBidToRefundCatches;
  uint256 public warps;
  uint256 public resetsObserved;
  uint256 public bidsSkippedHighFloor;
  uint256 public bidsSkippedFunding;

  // Dead MRN: the sum of the non-zero `pendingAmount`s that a `placeBid`
  // reset overwrote without taking them out of the balance (see file header).
  // Each overwritten amount was already unsettleable (epoch <= currentEpoch()) and
  // its 30/70 split never moved. `held == sumRefunds + pendingAmount +
  // highBid + deadMrn` to the wei over the whole campaign.
  uint256 public deadMrn;

  constructor(Auction _auction, MRN _mrn) {
    auction = _auction;
    mrn = _mrn;
    epochDuration = _auction.pool().EPOCH_DURATION();
    genesis = _auction.pool().GENESIS();

    actors[0] = address(0xA11CE);
    actors[1] = address(0xB0B);
    actors[2] = address(0xC0FFEE);
    actors[3] = address(0xDECAF);

    for (uint256 i; i < 4; i++) {
      vm.prank(actors[i]);
      _mrn.approve(address(_auction), type(uint256).max);
    }
  }

  // Re-read sum of the "refunds" liability over the FIXED set of actors. `view`, no
  // accumulator: the state is re-read at each check.
  function sumRefunds() external view returns (uint256 total) {
    for (uint256 i; i < 4; i++) {
      total += auction.refunds(actors[i]);
    }
  }

  function _selector(bytes memory reason) private pure returns (bytes4 sel) {
    if (reason.length < 4) return bytes4(0);
    assembly {
      sel := mload(add(reason, 32))
    }
  }

  function _bubble(bytes memory reason) private pure {
    assembly {
      revert(add(reason, 32), mload(reason))
    }
  }

  // -------------------------------------------------------------------------
  // placeBidWrapper
  // -------------------------------------------------------------------------
  function placeBidWrapper(uint256 actorSeed, uint256 amountSeed) external {
    address actor = actors[bound(actorSeed, 0, 3)];

    // ASSUMED DEVIATION (outside the brief's five hardenings, required for
    // the emptiness guard of `afterInvariant()` to be sound). The bid window
    // only covers `auctionWindow` seconds out of `epochDuration`
    // (900 out of 14400, 6.25 %). `warpWrapper` roams time freely; at
    // `depth: 250` an entire run may never land in a window again, and
    // all its bids would revert `WindowClosed` (caught). `afterInvariant()`
    // running PER RUN with counters reset between runs (verified),
    // this empty run would wrongly fail `assertGt(placeBidsOk, 0)`. Without this
    // realignment, briefs §1 (emptiness assert) and §4 (`runs:64/depth:250`)
    // are incompatible. So we advance to the next window opening
    // when the current window is closed; `warpWrapper` keeps all
    // its role (random epoch rotation, `EpochAlreadyStarted` /
    // stale-slot paths). This realignment ALWAYS precedes the threshold computation and the
    // `placeBid` call, and no handler path closes the window again between the
    // two: the `catch WindowClosed` below is therefore DEAD CODE in
    // campaign, `windowClosedCatches` stays structurally 0. It is only
    // kept as a defensive guard if a future change removed or
    // moved this realignment (see file header). `WindowClosed` is
    // positively covered by `Auction.test.ts` I] C).
    // The upper window bound is `startOfEpoch(currentEpoch()) +
    // auctionWindow`, whether `sellingEpoch` is current or stale (in both
    // cases `sellingEpoch - 1 == currentEpoch()` after reset).
    uint256 windowCloses =
      genesis + auction.currentEpoch() * epochDuration + auction.auctionWindow();
    if (block.timestamp >= windowCloses) {
      vm.warp(genesis + (auction.currentEpoch() + 1) * epochDuration);
    }

    // Pending state BEFORE the call: feeds `deadMrn` if this bid
    // triggers a reset that overwrites a non-zero pending (see below
    // and the file header).
    uint256 pendingBefore = auction.pendingAmount();

    // Reproduces the order of `placeBid`: step (1) compare-based reset
    // THEN step (3) threshold. If the auction is going to reset at the
    // start of the next `placeBid` (`sellingEpoch != currentEpoch() + 1`),
    // the inherited `highBid` is zeroed before the threshold computation, so the
    // effective threshold falls back to `minOpeningBid` whatever the old
    // `highBid`. We compute the EXACT threshold this way: `amount >= min` by
    // construction, never `BidTooLow`.
    bool willReset = auction.sellingEpoch() != auction.currentEpoch() + 1;
    uint256 effHighBid = willReset ? 0 : auction.highBid();
    uint256 floorBid = (effHighBid * auction.HIGH_BID_BPS()) / auction.BPS_DEN();
    uint256 minBid = floorBid < auction.minOpeningBid() ? auction.minOpeningBid() : floorBid;

    if (minBid > MAX_BID) {
      bidsSkippedHighFloor++;
      return;
    }

    uint256 amount = bound(amountSeed, minBid, minBid + BID_SPREAD);

    // Balance bound. The actors' funding is strictly non-
    // increasing (the winning bid is burned at 30 % and streamed at 70 %, it
    // never comes back), a long burst exhausts it and `safeTransferFrom`
    // would revert `ERC20InsufficientBalance`, outside the list of swallowed
    // selectors. We skip the bid UPSTREAM: no revert is absorbed, no
    // new selector is added to the `catch`.
    if (mrn.balanceOf(actor) < amount) {
      bidsSkippedFunding++;
      return;
    }

    // This bid, if it goes through, will trigger a close -> open
    // reset that CAPTURES a non-zero `highBid` into `pendingAmount`.
    bool resetCarrying = willReset && auction.highBidder() != address(0);

    vm.prank(actor);
    try auction.placeBid(amount) {
      placeBidsOk++;
      if (resetCarrying) resetsObserved++;
      // `Auction.sol` placeBid (1): the reset just overwrote
      // `pendingAmount` with `highBid` (UNCONDITIONAL capture as long as
      // `highBidder != address(0)`, which `resetCarrying` reproduces). If the
      // old `pendingAmount` was non-zero, it was NOT taken out of the balance
      // and its epoch had already rolled over (never settleable): it is dead MRN.
      // A successful `settle()` before this point would have reset `pendingBefore` to 0,
      // so the `pendingBefore != 0` guard suffices to count only frozen MRN.
      if (resetCarrying && pendingBefore != 0) deadMrn += pendingBefore;
    } catch (bytes memory reason) {
      if (_selector(reason) == Auction.WindowClosed.selector) {
        windowClosedCatches++;
        return;
      }
      _bubble(reason);
    }
  }

  // -------------------------------------------------------------------------
  // settleWrapper
  // -------------------------------------------------------------------------
  function settleWrapper() external {
    try auction.settle() {
      settlesOk++;
    } catch (bytes memory reason) {
      bytes4 sel = _selector(reason);
      if (sel == Auction.NoBidToSettle.selector) {
        noBidToSettleCatches++;
        return;
      }
      if (sel == Auction.WindowStillOpen.selector) {
        windowStillOpenCatches++;
        return;
      }
      if (sel == Pool.EpochAlreadyStarted.selector) {
        epochAlreadyStartedCatches++;
        return;
      }
      if (sel == Pool.ManagerAlreadySet.selector) {
        managerAlreadySetCatches++;
        return;
      }
      _bubble(reason);
    }
  }

  // -------------------------------------------------------------------------
  // withdrawRefundWrapper
  // -------------------------------------------------------------------------
  function withdrawRefundWrapper(uint256 actorSeed) external {
    address actor = actors[bound(actorSeed, 0, 3)];
    vm.prank(actor);
    try auction.withdrawRefund() {
      withdrawsOk++;
    } catch (bytes memory reason) {
      if (_selector(reason) == Auction.NoBidToRefund.selector) {
        noBidToRefundCatches++;
        return;
      }
      _bubble(reason);
    }
  }

  // -------------------------------------------------------------------------
  // warpWrapper: rolls the epochs (see file header)
  // -------------------------------------------------------------------------
  function warpWrapper(uint256 dtSeed) external {
    uint256 dt = bound(dtSeed, 1, 2 * epochDuration);
    vm.warp(block.timestamp + dt);
    warps++;
  }
}

contract AuctionInvariantTest is Test {
  MockWrappedBTC internal wbtc;
  MockWrappedBTC internal cbbtc;
  MockWrappedBTC internal lbtc;
  Pool internal pool;
  MRN internal mrn;
  Auction internal auction;
  AuctionHandler internal handler;

  // Parameters frozen at the production values (see AuctionTestBase).
  uint256 internal constant AUCTION_WINDOW = 900;
  uint256 internal constant MAX_EXTENSION = 0;
  uint256 internal constant BID_SILENCE = 60;
  uint256 internal constant MIN_OPENING_BID = 1e18;

  address internal constant TREASURY = address(0xBEEF);
  uint256 internal constant SEED_PER_LEG = 1000e8;
  uint256 internal constant ACTOR_FUNDING = 1_000_000e18;

  function setUp() public {
    wbtc = new MockWrappedBTC("Wrapped BTC", "wBTC");
    cbbtc = new MockWrappedBTC("Coinbase BTC", "cbBTC");
    lbtc = new MockWrappedBTC("Lombard BTC", "lBTC");

    address[3] memory tokens = [address(wbtc), address(cbbtc), address(lbtc)];
    mrn = new MRN();
    pool = new Pool(tokens, 14400, 12, 1, 5, TREASURY, address(mrn), address(this));
    auction = new Auction(
      address(pool),
      address(mrn),
      AUCTION_WINDOW,
      MAX_EXTENSION,
      BID_SILENCE,
      MIN_OPENING_BID
    );
    pool.setAuction(address(auction));

    // Pool seeding: `_settle` calls `pool.notifyRent`, which only enters
    // its nominal path (rent stream re-base) if
    // `totalSupply() > MINIMUM_LIQUIDITY`. A single `addLiquidity` with equal
    // amounts is enough: reserves [1000e8, 1000e8, 1000e8], totalSupply 3000e8.
    wbtc.mint(address(this), SEED_PER_LEG);
    cbbtc.mint(address(this), SEED_PER_LEG);
    lbtc.mint(address(this), SEED_PER_LEG);
    wbtc.approve(address(pool), type(uint256).max);
    cbbtc.approve(address(pool), type(uint256).max);
    lbtc.approve(address(pool), type(uint256).max);
    pool.addLiquidity(0, SEED_PER_LEG, 0);

    handler = new AuctionHandler(auction, mrn);

    // Funding of the actors. Pushed by the MRN deployer AFTER the
    // handler is constructed: the pre-minted MRN cannot be transferred
    // to an address not yet deployed, so the `approve` alone (which moves
    // nothing) fits in the constructor, the `transfer` stays here.
    // No `deal` / `vm.store` on the MRN balance: we test the real
    // accounting.
    for (uint256 i; i < 4; i++) {
      mrn.transfer(handler.actors(i), ACTOR_FUNDING);
    }

    bytes4[] memory selectors = new bytes4[](4);
    selectors[0] = AuctionHandler.placeBidWrapper.selector;
    selectors[1] = AuctionHandler.settleWrapper.selector;
    selectors[2] = AuctionHandler.withdrawRefundWrapper.selector;
    selectors[3] = AuctionHandler.warpWrapper.selector;
    targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
    targetContract(address(handler));
  }

  /// forge-config: default.invariant.failOnRevert = true
  /// forge-config: default.invariant.runs = 64
  /// forge-config: default.invariant.depth = 250
  function invariant_mrnCoversObligations() public view {
    uint256 held = mrn.balanceOf(address(auction));
    uint256 owed = handler.sumRefunds() + auction.pendingAmount() + auction.highBid();
    // EXACT EQUALITY, not a `>=`: `deadMrn` captures the only item by which
    // `held` exceeds the on-chain liability (pending overwritten by a second
    // reset, see header). The margin of a `>=` grew
    // monotonically and absorbed an under-claim on `refunds`; `==` bites it.
    assertEq(held, owed + handler.deadMrn());
  }

  // Campaign emptiness guard. `afterInvariant()` runs ONCE PER RUN
  // under the Hardhat 3 EDR runner, with the handler counters reset
  // between runs (verified: the counters sum to `depth` exactly,
  // identical at `runs: 8` and `runs: 64`). Its failure fails the test;
  // the `console.log`s, for their part, are invisible under this runner.
  //
  // The hole this assert closes: if `minBid > MAX_BID` from the first
  // call (or any other structural break), no bid goes through, `held
  // == owed == 0`, and a decorative `assertGe(0, 0)` would stay green over the whole
  // campaign while proving nothing. A single sensitive path is required in
  // EACH run, threshold `> 0` (never `>= 0`):
  //   - `placeBidsOk`     : guaranteed: the first `placeBidWrapper` of a run
  //     always succeeds (funded actor, `minBid == minOpeningBid`, window
  //     forced open by the realignment). This is the assert that bites on the
  //     `minBid > MAX_BID` emptiness: in that case `placeBidsOk` stays 0 everywhere.
  //
  // I.7 #13: the two other asserts of the previous version
  // (`resetsObserved`, `withdrawsOk`) moved to deterministic. They
  // depend on the order of the fuzzer's draws, and an unlucky seed
  // leaves them at zero over 64 runs: the test then goes red
  // with no real flaw. Coverage of these two
  // paths is ensured by the deterministic tests at the end of this
  // file, which exercise them explicitly:
  //   - `test_handlerReachesResetAndExpiredSettlePaths` : `resetsObserved >= 1`
  //   - `test_handlerReachesRefundAndWithdrawPaths`  : `withdrawsOk == 1`
  // The structural assertion at run level stays on `placeBidsOk`, which
  // is the emptiness indicator, and the indicator of actual activity.
  //
  // `settlesOk` (NOMINAL settle) is NOT asserted here, and that is structural,
  // not a threshold compromise. AUDIT F3: a nominal settle now requires
  // TWO coincidences at the instant of the call: `pendingEpoch == 0` (otherwise
  // we take the captured-slot path) and a bid window already
  // closed but an epoch not yet rolled over, i.e. a target of
  // `epochDuration - auctionWindow` seconds that must be hit with an
  // empty slot. `warpWrapper` roams time freely: the fuzzer lands there
  // depending on the seed, never in every run.
  //
  // AUDIT F1: the reason invoked here previously is no longer the right one. The
  // pending slot is no longer a dead end: `_settle` can empty a
  // stale mandate by refunding its bidder, but the conclusion on
  // `settlesOk` holds, for the window reason above. Its
  // reachability is proven by
  // `test_handlerReachesResetAndExpiredSettlePaths` and
  // `test_aDoubleNominationIsStructurallyUnreachable`, which both assert
  // `settlesOk == 1`. DEVIATION vs brief §1 (which listed four),
  // recorded in the report.
  function afterInvariant() public view {
    assertGt(handler.placeBidsOk(), 0, "empty campaign: no bid went through");

    console.log("placeBidsOk           ", handler.placeBidsOk());
    console.log("windowClosedCatches   ", handler.windowClosedCatches());
    console.log("settlesOk             ", handler.settlesOk());
    console.log("noBidToSettleCatches  ", handler.noBidToSettleCatches());
    console.log("windowStillOpen       ", handler.windowStillOpenCatches());
    console.log("epochAlreadyStarted   ", handler.epochAlreadyStartedCatches());
    console.log("managerAlreadySet     ", handler.managerAlreadySetCatches());
    console.log("withdrawsOk           ", handler.withdrawsOk());
    console.log("noBidToRefundCatches  ", handler.noBidToRefundCatches());
    console.log("warps                 ", handler.warps());
    console.log("resetsObserved        ", handler.resetsObserved());
    console.log("bidsSkippedHighFloor  ", handler.bidsSkippedHighFloor());
    console.log("bidsSkippedFunding    ", handler.bidsSkippedFunding());
    console.log("deadMrn               ", handler.deadMrn());
  }

  // -------------------------------------------------------------------------
  // Deterministic coverage tests: prove that each sensitive path
  // of the handler is REACHABLE, independently of the fuzz campaign. Same
  // role as test_managerPathIsActiveAndConserves in Pool.invariant.t.sol.
  // -------------------------------------------------------------------------

  // close -> open: a closed auction leaves `highBid` in place, the first
  // `placeBid` of the next epoch captures this amount into `pendingAmount`
  // then resets `highBid` to zero.
  //
  // AUDIT F1 + F3, two changes in this test:
  //   - the `warpWrapper(901)` before the first `settleWrapper` is
  //     now REQUIRED: `settle` refuses to capture a live auction as long
  //     as the bid window is not closed (`WindowStillOpen`). 901 s
  //     is the first second after `auctionWindow` (900 s), and
  //     `bound(901, 1, 2 * epochDuration)` returns 901 as is.
  //   - `settle` on a stale pending no longer reverts
  //     `EpochAlreadyStarted`: it refunds its bidder
  //     in full and purges the slot. This is what the test pins
  //     now, and it is the property that keeps the auction from dying.
  // The invariant holds at every step.
  function test_handlerReachesResetAndExpiredSettlePaths() public {
    handler.placeBidWrapper(0, 0); // actor 0: floor bid for epoch 1
    handler.warpWrapper(901); // closes the bid window of mandate 1 (F3)
    handler.settleWrapper(); // nominal settle: managerOf[1] = actor 0
    assertEq(handler.settlesOk(), 1, "a nominal settle must go through");
    invariant_mrnCoversObligations();

    handler.placeBidWrapper(1, 0); // actor 1: bid on the next mandate
    handler.warpWrapper(type(uint256).max); // +2 epochs: actor 1's mandate goes stale
    handler.placeBidWrapper(2, 0); // reset close -> open, pending = actor 1's bid
    assertGe(handler.resetsObserved(), 1, "a close->open transition must be observed");
    invariant_mrnCoversObligations();

    uint256 pendingAmountBefore = auction.pendingAmount();
    handler.settleWrapper(); // _settle -> stale branch -> refund to actor 1

    assertEq(
      auction.refunds(handler.actors(1)),
      pendingAmountBefore,
      "F1: settling a stale mandate must refund ITS bidder in full"
    );
    invariant_mrnCoversObligations();
  }

  // AUDIT F3: the `ManagerAlreadySet` path of the handler has become
  // structurally UNREACHABLE, and this test proves it rather than
  // asserting it. A double nomination required a new bid to land
  // on an already settled `sellingEpoch`. But `settle` is only accepted from
  // `startOfEpoch(sellingEpoch - 1) + auctionWindow`, and
  // `placeBid` is refused from the SAME instant: after a settlement,
  // any bid on this epoch hits `WindowClosed`. The two phases are
  // disjoint, so there is no second `settle` left to attempt. The Pool's
  // `ManagerAlreadySet` guard stays positively covered by
  // test/Pool.manager.test.ts, via the owner route (two `setManager` on
  // the same epoch): since AUDIT F1, no auction path reaches it
  // any more, `_settle` refunds instead of nominating.
  function test_aDoubleNominationIsStructurallyUnreachable() public {
    handler.placeBidWrapper(0, 0); // actor 0: bid for epoch 1
    handler.warpWrapper(901); // closes the bid window (F3)
    handler.settleWrapper(); // nominal settle: managerOf[1] = actor 0
    assertEq(handler.settlesOk(), 1, "a nominal settle must go through");

    // The bid that would have reopened the door. No warp: `sellingEpoch`
    // still equals the epoch just settled.
    //
    // The two external reads (`actors(1)`, `minOpeningBid()`) are
    // HOISTED before the cheatcodes, and this is not cosmetic. Solidity
    // evaluates a call's arguments BEFORE the call itself: written as
    // `auction.placeBid(auction.minOpeningBid())`, the `staticcall` to
    // `minOpeningBid()` becomes the "next call" that `vm.prank` and
    // `vm.expectRevert` intercept. It does not revert, and the test fails
    // on "next call did not revert as expected" without ever having
    // reached `placeBid`.
    address bidder = handler.actors(1);
    uint256 openingBid = auction.minOpeningBid();

    vm.prank(bidder);
    vm.expectRevert(Auction.WindowClosed.selector);
    auction.placeBid(openingBid);
  }

  // An outbid bidder is CREDITED in `refunds` (never pushed), then
  // pulls their due via `withdrawRefund`. The invariant covers the refund while it
  // is credited, and the balance follows the withdrawal exactly.
  function test_handlerReachesRefundAndWithdrawPaths() public {
    handler.placeBidWrapper(0, 0); // actor 0: floor bid
    handler.placeBidWrapper(1, type(uint256).max); // actor 1: overbid -> actor 0 credited
    assertGt(handler.sumRefunds(), 0, "an outbid bidder must be credited");
    invariant_mrnCoversObligations();

    handler.withdrawRefundWrapper(0); // actor 0 pulls their refund
    assertEq(handler.withdrawsOk(), 1, "the refund withdrawal must go through");
    assertEq(handler.sumRefunds(), 0, "refund at zero after withdrawal");
    invariant_mrnCoversObligations();
  }

  // NoBidToSettle: empty slot, no current auction -> idempotent settle.
  function test_handlerReachesNoBidToSettlePath() public {
    handler.settleWrapper(); // no bid anywhere
    assertGe(handler.noBidToSettleCatches(), 1, "settle on an empty slot must revert NoBidToSettle");

    handler.withdrawRefundWrapper(2); // actor 2 with no refund credited
    assertGe(handler.noBidToRefundCatches(), 1, "withdrawRefund without credit must revert NoBidToRefund");
    invariant_mrnCoversObligations();
  }

  // The THREE liability terms non-zero SIMULTANEOUSLY, with `sumRefunds()`
  // carried by TWO distinct entries. Proves the invariant is not held
  // by a state where two terms out of three are zero. All `amountSeed`s
  // are 0: `bound(0, minBid, minBid + BID_SPREAD) == minBid`, so the amounts
  // are exactly the threshold, computable by hand.
  //
  //   minOpeningBid = 1e18 ; HIGH_BID_BPS/BPS_DEN = 11000/10000 = 1.1.
  //   floorBid(h) = h * 11000 / 10000.
  //
  //   1. actor 0, empty auction  -> threshold = minOpeningBid      = 1.00e18
  //        highBid = 1.00e18 ; held = 1.00e18
  //   2. actor 1, floor(1.00e18)= 1.10e18 -> refunds[a0] += 1.00e18
  //        highBid = 1.10e18 ; held = 2.10e18 ; sumRefunds = 1.00e18 (1 entry)
  //   3. actor 2, floor(1.10e18)= 1.21e18 -> refunds[a1] += 1.10e18
  //        highBid = 1.21e18 ; held = 3.31e18 ; sumRefunds = 2.10e18 (2 entries)
  //   4. warp +2 epochs -> currentEpoch() = 2, sellingEpoch (1) stale.
  //   5. actor 3: the close -> open reset captures actor 2's bid
  //      into pendingAmount (highBidder != 0 at reset), resets
  //      highBid to zero, then threshold = minOpeningBid = 1.00e18.
  //        pendingAmount = 1,21e18 ; highBid = 1,00e18 ; held = 4,31e18
  //        pendingBefore read = 0 (no prior pending)  -> deadMrn = 0
  //
  //   At this point: sumRefunds = 2.10e18 > 0 (2 entries) ; pendingAmount =
  //   1.21e18 > 0 ; highBid = 1.00e18 > 0.
  //   owed = 2.10e18 + 1.21e18 + 1.00e18 = 4.31e18 = held. Equality to the wei.
  function test_threeLiabilityTermsNonZeroTogether() public {
    handler.placeBidWrapper(0, 0); // 1. actor 0: floor bid, epoch 1
    handler.placeBidWrapper(1, 0); // 2. actor 1: overbid -> actor 0 credited
    handler.placeBidWrapper(2, 0); // 3. actor 2: overbid -> actor 1 credited

    assertEq(handler.sumRefunds(), 2.1e18, "two refunds credited: 1.00e18 + 1.10e18");
    assertEq(auction.refunds(address(0xA11CE)), 1e18, "refund actor 0");
    assertEq(auction.refunds(address(0xB0B)), 1.1e18, "refund actor 1");
    invariant_mrnCoversObligations();

    handler.warpWrapper(type(uint256).max); // 4. +2 epochs -> currentEpoch 2
    handler.placeBidWrapper(3, 0); // 5. actor 3: reset close->open captures actor 2

    assertGe(handler.resetsObserved(), 1, "a close->open transition must be observed");
    assertEq(handler.deadMrn(), 0, "no prior pending overwritten: deadMrn zero");

    // The three terms non-zero SIMULTANEOUSLY.
    assertEq(handler.sumRefunds(), 2.1e18, "term 1: sumRefunds, 2 entries");
    assertEq(auction.pendingAmount(), 1.21e18, "term 2: pendingAmount = actor 2's bid");
    assertEq(auction.highBid(), 1e18, "term 3: highBid = actor 3's bid");

    assertEq(
      mrn.balanceOf(address(auction)),
      4.31e18,
      "held = 1.00 + 1.10 + 1.21 + 1.00 (in e18)"
    );
    invariant_mrnCoversObligations();
  }

  // POSITIVE coverage of `deadMrn`. The test above leaves `deadMrn == 0`:
  // a single carrying reset, with no prior pending to overwrite.
  // Here we force a SECOND carrying reset, the one that overwrites a
  // non-zero, already unsettleable `pendingAmount` -> `deadMrn += pendingBefore`.
  //
  // Steps 1 to 5 identical to test_threeLiabilityTermsNonZeroTogether. All
  // `amountSeed`s are 0, so each bid is EXACTLY its threshold:
  //   minOpeningBid = 1e18 ; HIGH_BID_BPS / BPS_DEN = 11000 / 10000 = 1.1.
  //   1. actor 0, empty auction      -> 1.00e18
  //   2. actor 1, floor(1.00e18)     -> 1.10e18   (refund actor 0 += 1.00e18)
  //   3. actor 2, floor(1.10e18)     -> 1.21e18   (refund actor 1 += 1.10e18)
  //   4. warp +2 epochs (currentEpoch 0 -> 2)
  //   5. actor 3: reset close->open, captures actor 2's bid into
  //      pendingAmount (1.21e18), highBid returns to minOpeningBid = 1.00e18.
  //      pendingBefore read = 0  -> deadMrn stays 0.
  //   held = 1.00 + 1.10 + 1.21 + 1.00 = 4.31e18 (in e18).
  //
  // Steps 6 and 7, the addition:
  //   6. warp +2 epochs (currentEpoch 2 -> 4): `sellingEpoch` (3, set by the
  //      reset of step 5) goes stale, the next bid will reset.
  //   7. actor 0, `placeBidWrapper(0, 0)`: SECOND carrying reset.
  //      `highBidder` == actor 3 (non-zero) at reset -> UNCONDITIONAL capture
  //      `pendingAmount = highBid`: the old `pendingAmount` (1.21e18, from
  //      actor 2's bid, epoch 1 already rolled over, never settleable) is OVERWRITTEN
  //      by actor 3's bid (1.00e18) WITHOUT leaving the balance. The wrapper
  //      reads `pendingBefore = 1.21e18 != 0` and does `deadMrn += 1.21e18`.
  //      New bid from actor 0: threshold = minOpeningBid = 1.00e18 (highBid
  //      reset to zero by the reset).
  //
  //   <actor 2 bid> = 1.21e18  (the overwritten pending).
  //   held  = 1,00 + 1,10 + 1,21 + 1,00 + 1,00 = 5,31e18
  //           (the 5 `safeTransferFrom`s of the 5 bids; no settle, no
  //            withdraw: nothing leaves).
  //   owed  = sumRefunds + pendingAmount + highBid
  //         = 2,10e18   + 1,00e18       + 1,00e18 = 4,10e18
  //   owed + deadMrn = 4.10e18 + 1.21e18 = 5.31e18 == held. Equality to the wei.
  function test_deadMrnAccumulatesOnSecondCarryingReset() public {
    handler.placeBidWrapper(0, 0); // 1
    handler.placeBidWrapper(1, 0); // 2
    handler.placeBidWrapper(2, 0); // 3
    handler.warpWrapper(type(uint256).max); // 4. +2 epochs -> currentEpoch 2
    handler.placeBidWrapper(3, 0); // 5. 1st carrying reset

    assertEq(handler.deadMrn(), 0, "1st reset: no prior pending, deadMrn zero");
    assertEq(auction.pendingAmount(), 1.21e18, "pending = actor 2's bid");
    assertEq(mrn.balanceOf(address(auction)), 4.31e18, "held after 4 bids");

    handler.warpWrapper(type(uint256).max); // 6. +2 epochs -> currentEpoch 4
    handler.placeBidWrapper(0, 0); // 7. 2nd carrying reset: overwrites the pending

    assertGe(handler.resetsObserved(), 2, "two close->open transitions observed");
    assertEq(
      handler.deadMrn(),
      1.21e18,
      "actor 2's pending (1.21e18) overwritten without leaving: deadMrn"
    );
    assertEq(auction.pendingAmount(), 1e18, "pending overwritten by actor 3's bid (1.00e18)");
    assertEq(auction.highBid(), 1e18, "new bid from actor 0 = minOpeningBid");
    assertEq(handler.sumRefunds(), 2.1e18, "refunds unchanged: 1.00e18 + 1.10e18");
    assertEq(
      mrn.balanceOf(address(auction)),
      5.31e18,
      "held = 1.00 + 1.10 + 1.21 + 1.00 + 1.00 (in e18)"
    );

    // held == owed + deadMrn to the wei: 5.31e18 == 4.10e18 + 1.21e18.
    invariant_mrnCoversObligations();
  }
}
