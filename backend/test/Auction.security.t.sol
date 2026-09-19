// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.36;

import {Test} from "forge-std/Test.sol";
import {Pool} from "../contracts/Pool.sol";
import {MRN} from "../contracts/MRN.sol";
import {MockWrappedBTC} from "../contracts/MockWrappedBTC.sol";
import {Auction} from "../contracts/Auction.sol";

// Non-regression suite for the three audit findings carried by
// Auction.sol: F1 (permanent auction brick), F2 (settle names the
// wrong winner), F3 (mandate capture at the floor price by early
// settlement).
//
// Why Solidity and not TypeScript, here. The three findings are
// stated in TIME and INTERNAL STATE, not in user journeys. F1
// requires running two full epochs (8 hours of chain time) between
// two bids to expire a `pendingEpoch`; F3 requires landing on the
// exact SECOND, on either side of `startOfEpoch(sellingEpoch
// - 1) + auctionWindow`; F2 is only observable on a state where
// `pendingBidder` and `highBidder` DIFFER, a state no nominal journey
// produces. `vm.warp` is the right tool for all three, and forge-std
// adds assertion by selector with encoded arguments
// (`WindowStillOpen(uint256)`), which a string match could not
// replace. The network journey of the auctions (approve MRN,
// transferFrom, event reads) stays covered by
// test/Auction.test.ts, per the split described in
// test/README.md.
//
// Each test has two parts: the comment describes the attack AS IT
// SUCCEEDED before the fix, and the assertion pins what the contract
// does now.
//
// The fixture is duplicated from contracts/Auction.t.sol rather than
// shared by inheritance: this file must be free to move without
// moving the functional suite, and the project convention prefers
// duplicating a short fixture to coupling test files together
// (see test/README.md).

abstract contract AuctionSecurityTestBase is Test {

  MockWrappedBTC internal wbtc;
  MockWrappedBTC internal cbbtc;
  MockWrappedBTC internal lbtc;
  Pool internal pool;
  MRN internal mrn;
  Auction internal auction;

  uint256 internal constant EPOCH_DURATION = 14400; // 4 h
  uint256 internal constant AUCTION_WINDOW = 900;   // 15 min
  uint256 internal constant MAX_EXTENSION = 0;      // A1 roadmap
  uint256 internal constant BID_SILENCE = 60;
  uint256 internal constant MIN_OPENING_BID = 10e18;

  // First bid, above MIN_OPENING_BID and below the +10 % raise (11 MRN),
  // same convention as contracts/Auction.t.sol.
  uint256 internal constant FIRST_BID = 10.5e18;

  // Seed the pool per leg. `_settle` calls `pool.notifyRent`, which only
  // enters its nominal branch if `totalSupply() > MINIMUM_LIQUIDITY`:
  // without seeding, the nominal settlement path would not be the
  // production one.
  uint256 internal constant SEED_PER_LEG = 1000e8;

  address internal constant BIDDER_A = address(uint160(0xA11CE));
  address internal constant BIDDER_B = address(uint160(0xB0B));
  address internal constant TREASURY = address(0xBEEF);

  function setUp() public virtual {
    wbtc = new MockWrappedBTC("Wrapped BTC", "wBTC");
    cbbtc = new MockWrappedBTC("Coinbase BTC", "cbBTC");
    lbtc = new MockWrappedBTC("Lombard BTC", "lBTC");

    address[3] memory tokens = [address(wbtc), address(cbbtc), address(lbtc)];
    mrn = new MRN();
    pool = new Pool(tokens, EPOCH_DURATION, 12, 1, 5, TREASURY, address(mrn), address(this));
    auction = new Auction(
      address(pool),
      address(mrn),
      AUCTION_WINDOW,
      MAX_EXTENSION,
      BID_SILENCE,
      MIN_OPENING_BID
    );
    pool.setAuction(address(auction));

    wbtc.mint(address(this), SEED_PER_LEG);
    cbbtc.mint(address(this), SEED_PER_LEG);
    lbtc.mint(address(this), SEED_PER_LEG);
    wbtc.approve(address(pool), type(uint256).max);
    cbbtc.approve(address(pool), type(uint256).max);
    lbtc.approve(address(pool), type(uint256).max);
    pool.addLiquidity(0, SEED_PER_LEG, 0);

    uint256 funding = 1_000_000e18;
    mrn.transfer(BIDDER_A, funding);
    mrn.transfer(BIDDER_B, funding);

    vm.prank(BIDDER_A);
    mrn.approve(address(auction), type(uint256).max);
    vm.prank(BIDDER_B);
    mrn.approve(address(auction), type(uint256).max);
  }

  function _bidAs(address bidder, uint256 amount) internal {
    vm.prank(bidder);
    auction.placeBid(amount);
  }

  // First instant of epoch `epoch`.
  function _warpToEpoch(uint256 epoch) internal {
    vm.warp(pool.GENESIS() + epoch * EPOCH_DURATION);
  }

  // EXACT instant the bidding window of mandate `sellingEpoch`
  // closes, i.e. the first second where `settle()` is accepted and
  // `placeBid` is not. Both guards read the SAME expression, one
  // with `<`, the other with `>=`: the two phases are disjoint and
  // gapless.
  function _closesAt(uint256 sellingEpoch) internal view returns (uint256) {
    return pool.GENESIS() + (sellingEpoch - 1) * EPOCH_DURATION + AUCTION_WINDOW;
  }
}

// ---------------------------------------------------------------------------
// F3: Mandate capture at the floor price by early settlement
//
// The attack as it succeeded: `settle()` had NO time guard. In the
// first second of the window, an attacker placed
// `placeBid(minOpeningBid)` then `settle()` in the SAME transaction.
// They became manager of the next mandate at the floor price, and no
// one could usefully outbid them: a second `settle` on the same
// epoch hit `Pool.ManagerAlreadySet`. The contract comment
// acknowledged the guard "A4" as an unimplemented FIXME.
// ---------------------------------------------------------------------------

contract AuctionEarlySettleTest is AuctionSecurityTestBase {

  function test_SettleAtTheFirstSecondOfTheWindowRevertsWindowStillOpen() public {
    // The snipe, played as is: floor bid in the first second, immediate
    // settlement.
    _warpToEpoch(0);
    _bidAs(BIDDER_A, MIN_OPENING_BID);

    // The error carries its argument: the caller learns WHEN they can come
    // back, which a bare revert would not say. Encode it in full rather than
    // settling for the selector, because this exact value is what separates
    // the two phases.
    vm.expectRevert(abi.encodeWithSelector(Auction.WindowStillOpen.selector, _closesAt(1)));
    auction.settle();
  }

  function test_TheSnipedMandateStaysUnassignedDuringTheWindow() public {
    // The useful consequence of the guard, seen from the Pool side: the
    // mandate stays free. Before F3, `managerOf[1]` already equalled the
    // attacker at that instant and the mandate was closed for good.
    _warpToEpoch(0);
    _bidAs(BIDDER_A, MIN_OPENING_BID);

    try auction.settle() {
      revert("the early settle should have reverted");
    } catch {}

    assertEq(
      pool.managerOf(1),
      address(0),
      "F3: during the window, no manager must be named, otherwise the overbid becomes useless"
    );
  }

  function test_AnOutbidRemainsPossibleAfterAFailedSnipe() public {
    // The heart of the flaw: what the snipe stole was the CONTESTABILITY
    // of the mandate. After the failed attempt, a second bidder must still
    // be able to get ahead.
    _warpToEpoch(0);
    _bidAs(BIDDER_A, MIN_OPENING_BID);
    try auction.settle() {
      revert("the early settle should have reverted");
    } catch {}

    _bidAs(BIDDER_B, MIN_OPENING_BID * 11 / 10);

    assertEq(
      auction.highBidder(),
      BIDDER_B,
      "F3: the overbid must still be able to go ahead after a missed snipe"
    );
  }

  function test_SettleIsAcceptedAtTheExactSecondTheWindowCloses() public {
    // The counterpart, without which the guard would be a lock and not an
    // ordering: at the EXACT closing second, settlement goes through. The
    // boundary is inclusive on the settle side (`>=`) and exclusive on the
    // placeBid side (`<`), so no gap and no overlap.
    _warpToEpoch(0);
    _bidAs(BIDDER_A, FIRST_BID);

    vm.warp(_closesAt(1));
    auction.settle();

    assertEq(
      pool.managerOf(1),
      BIDDER_A,
      "F3: at the closing second, settlement must name the auction winner"
    );
  }

  function test_PlaceBidIsRefusedAtTheExactSecondTheWindowCloses() public {
    // The other half of the boundary. If `placeBid` were still accepted
    // here, the two phases would overlap by one second and the snipe would
    // become possible again in that gap.
    _warpToEpoch(0);
    _bidAs(BIDDER_A, FIRST_BID);

    vm.warp(_closesAt(1));
    vm.expectRevert(Auction.WindowClosed.selector);
    _bidAs(BIDDER_B, FIRST_BID * 11 / 10);
  }
}

// ---------------------------------------------------------------------------
// F1: Permanent auction brick
//
// The attack as it succeeded: `sellingEpoch` is only ever written
// with `currentEpoch() + 1`. A `pendingEpoch` captured by the reset
// in `placeBid` is therefore ALWAYS <= `currentEpoch()`. `_settle`
// called `pool.setManager(pendingEpoch, ...)`, the Pool requires
// `_epoch > currentEpoch()`, and the `EpochAlreadyStarted` revert
// came BEFORE the slot was zeroed at the end of the function. The
// slot was never purged: every later `settle()` replayed the same
// revert. The result was not a nuisance, it was the death of the
// mechanism: no mandate named, no rent paid to LPs, and the captured
// winner's MRN frozen with no exit path, `refunds` never having
// been credited for them.
//
// The fixture shared by the tests of this section: A wins the auction
// for mandate 1, nobody settles, two epochs pass, B opens the auction
// for mandate 3 and captures A in the pending slot.
// ---------------------------------------------------------------------------

abstract contract ExpiredMandateFixture is AuctionSecurityTestBase {

  uint256 internal constant B_BID = MIN_OPENING_BID;

  function _stageExpiredPending() internal {
    _warpToEpoch(0);
    _bidAs(BIDDER_A, FIRST_BID); // auction of mandate 1, A leads

    _warpToEpoch(2); // mandate 1 started AND ended without settlement
    _bidAs(BIDDER_B, B_BID); // reset: A captured in the pending
  }
}

contract AuctionExpiredSettlementTest is ExpiredMandateFixture {

  function test_TheCaptureRecordsTheExpiredMandate() public {
    // Explicit precondition: without it, the following tests would pass on
    // a state other than the one they believe they set up.
    _stageExpiredPending();

    assertEq(
      auction.pendingEpoch(),
      1,
      "fixture: the pending slot must carry mandate 1, stale for two epochs"
    );
  }

  function test_ExpiredSettlementRefundsTheCapturedBidder() public {
    // THE truth of F1. Before, this MRN was trapped forever: neither
    // settleable, nor refundable, nor overwritable without being lost.
    _stageExpiredPending();

    auction.settle();

    assertEq(
      auction.refunds(BIDDER_A),
      FIRST_BID,
      "F1: the winner of a stale mandate must recover their whole bid, the mandate is lost, not the money"
    );
  }

  function test_ExpiredSettlementCreditsNothingToTheLiveHighBidder() public {
    // THE truth of F2, observed on the only state that distinguishes it:
    // the pending belongs to A, the live auction is led by B. Before,
    // `settle()` passed `highBidder` to `_settle`, so B became manager of
    // A's mandate. Fixing F1 without F2 would have turned the brick into
    // mandate theft.
    _stageExpiredPending();

    auction.settle();

    assertEq(
      auction.refunds(BIDDER_B),
      0,
      "F2: the leader of the CURRENT auction has nothing to do with the stale mandate, they must receive nothing"
    );
  }

  function test_ExpiredSettlementPurgesThePendingSlot() public {
    // The second half of F1: the purge. Without it, the slot would stay
    // occupied and the next settlement would replay the same path.
    _stageExpiredPending();

    auction.settle();

    assertEq(
      auction.pendingEpoch(),
      0,
      "F1: the pending slot must be purged, otherwise the brick reforms at the next settlement"
    );
  }

  function test_ExpiredSettlementLeavesTheLiveAuctionUntouched() public {
    // The ongoing auction is NOT collaterally cancelled: mandate 3 stays
    // contested. This is what distinguishes "a lost mandate" from "the dead
    // mechanism".
    _stageExpiredPending();

    auction.settle();

    assertEq(
      auction.highBidder(),
      BIDDER_B,
      "F1: settling a stale mandate must not touch the live auction"
    );
  }

  function test_ExpiredSettlementNominatesNobody() public {
    // The expired mandate runs without a manager, at the nominal rate. This
    // is the accepted degradation, and it is bounded to ONE epoch.
    _stageExpiredPending();

    auction.settle();

    assertEq(
      pool.managerOf(1),
      address(0),
      "F1: a stale mandate names nobody, it runs at the nominal fee"
    );
  }

  function test_ExpiredSettlementBurnsNothing() public {
    // Nothing is burned: the money returns in full to its owner, with
    // no 30 % levy. A partial burn would make the refund
    // misleading.
    _stageExpiredPending();
    uint256 supplyBefore = mrn.totalSupply();

    auction.settle();

    assertEq(
      mrn.totalSupply(),
      supplyBefore,
      "F1: no MRN must be burned on a stale mandate, the bid is refunded in full"
    );
  }

  function test_ExpiredSettlementPaysNoRent() public {
    // No rent either: LPs are not paid for a mandate that never existed,
    // and the pool does not receive MRN that it would then have to stream
    // with no counterpart.
    _stageExpiredPending();
    uint256 poolBefore = mrn.balanceOf(address(pool));

    auction.settle();

    assertEq(
      mrn.balanceOf(address(pool)),
      poolBefore,
      "F1: no rent must go to the pool on a stale mandate"
    );
  }

  function test_ExpiredSettlementEmitsSettlementExpired() public {
    // The dedicated event: an indexer must be able to tell "mandate lost,
    // bid returned" from an ordinary `Settled`. Without it, the difference
    // would only be readable from the absence of an event.
    _stageExpiredPending();

    vm.expectEmit(true, true, false, true, address(auction));
    emit Auction.SettlementExpired(1, BIDDER_A, FIRST_BID);
    auction.settle();
  }

  function test_TheRefundedBidderCanActuallyWithdraw() public {
    // The credit is only worth something if it can be pulled: this is the
    // end of the exit path that F1 had removed.
    _stageExpiredPending();
    auction.settle();

    uint256 before = mrn.balanceOf(BIDDER_A);
    vm.prank(BIDDER_A);
    auction.withdrawRefund();

    assertEq(
      mrn.balanceOf(BIDDER_A) - before,
      FIRST_BID,
      "F1: the refund must be actually withdrawable via withdrawRefund"
    );
  }

  function test_TheAuctionSurvivesTheExpiredMandate() public {
    // The proof of life: after the lost mandate, the next mandate
    // settles normally. Before, this settlement was impossible for
    // good.
    _stageExpiredPending();
    auction.settle();

    vm.warp(_closesAt(3)); // close of the mandate 3 window
    auction.settle();

    assertEq(
      pool.managerOf(3),
      BIDDER_B,
      "F1: after a lost mandate, the auction must keep naming the following mandates"
    );
  }
}

// ---------------------------------------------------------------------------
// F1 (continued): The refund must be ONE-SHOT
//
// Defect found on REVIEW of the F1 fix, not in the original contract:
// the correction itself opened it. The capture branch of `settle()`
// wrote the three `pending*` fields but left `highBid` / `highBidder`
// in place. On an expired `sellingEpoch` (the very scenario of F1: the
// bot did not settle and the epoch rolled over), every `settle()`
// therefore recaptured the SAME live auction, fell into the expired
// branch, and credited `refunds[A] += highBid` ONE MORE time.
// Permissionless and replayable forever: anyone could drain the
// Auction's MRN by paying gas, and the solvency invariant
// `balanceOf(auction) == sum(refunds) + pendingAmount +
// highBid` broke on the second call.
//
// The capture now MOVES the live auction into the pending slot instead
// of copying it. This is the same discipline as the reset in
// `placeBid`, which zeroes `highBid` after capturing.
// ---------------------------------------------------------------------------

contract AuctionExpiredSettlementIsOneShotTest is AuctionSecurityTestBase {

  // Auction won by A for mandate 1, nobody settles, two epochs pass. The
  // pending slot is EMPTY: this is what distinguishes this state from
  // `ExpiredMandateFixture`: here `settle()` itself captures, not a reset
  // in `placeBid`.
  function _stageStaleLiveAuction() internal {
    _warpToEpoch(0);
    _bidAs(BIDDER_A, FIRST_BID);
    _warpToEpoch(2);
  }

  function test_TheStaleAuctionIsCapturedFromAnEmptyPendingSlot() public {
    // Explicit precondition: without it, the following tests would
    // run on the `ExpiredMandateFixture` path, not on
    // this one.
    _stageStaleLiveAuction();

    assertEq(
      auction.pendingEpoch(),
      0,
      "fixture: the pending slot must be empty, it is settle() that must capture"
    );
  }

  function test_ASecondSettleCannotRefundTheSameBidTwice() public {
    // THE truth: the refund is one-shot. Before the hardening,
    // `refunds[A]` equalled 2 * FIRST_BID after this second call.
    _stageStaleLiveAuction();
    auction.settle();

    try auction.settle() {} catch {}

    assertEq(
      auction.refunds(BIDDER_A),
      FIRST_BID,
      "F1: a stale mandate must be refunded only once, otherwise settle() is an MRN pump"
    );
  }

  function test_TheSecondSettleFindsNothingLeftToSettle() public {
    // The mechanism that closes the pump, pinned directly: the capture
    // EMPTIES the live auction, so nothing is left to recapture.
    _stageStaleLiveAuction();
    auction.settle();

    vm.expectRevert(Auction.NoBidToSettle.selector);
    auction.settle();
  }

  function test_TheSolvencyInvariantHoldsAfterTheExpiredRefund() public {
    // The solvency invariant of test/Auction.invariant.t.sol, checked here
    // on the exact path the F1 fix opened:
    // `balanceOf(auction) == sum(refunds) + pendingAmount + highBid`.
    // Double counting on the liability side breaks it immediately.
    _stageStaleLiveAuction();
    auction.settle();

    uint256 owed = auction.refunds(BIDDER_A)
      + auction.refunds(BIDDER_B)
      + auction.pendingAmount()
      + auction.highBid();

    assertEq(
      mrn.balanceOf(address(auction)),
      owed,
      "F1: the Auction MRN balance must exactly cover its obligations, no more, no less"
    );
  }

  function test_TheCaptureEmptiesTheLiveAuction() public {
    // The mechanical detail on which everything above depends, stated once
    // for itself: the capture MOVES, it does not copy.
    _stageStaleLiveAuction();
    auction.settle();

    assertEq(
      auction.highBidder(),
      address(0),
      "F1: the capture must empty the live auction, otherwise the same amount is recaptured forever"
    );
  }
}

// ---------------------------------------------------------------------------
// F1 (continued): An ALREADY FILLED mandate is not a brick either
//
// Second defect found on review. `_settle` only intercepted
// `pendingEpoch <= currentEpoch()`. A second path to
// `pool.setManager` that reverts remained: a STRICTLY FUTURE epoch
// whose `managerOf` is already written. F6 bounds the owner to
// `currentEpoch() + 1` but does not forbid that epoch: a seeded pool
// whose owner named the next mandate BEFORE `setAuction` produces
// exactly this state, and the auction may well have sold the same
// epoch. `_settle` then reverted `ManagerAlreadySet` before the
// purge, and the winner's MRN stayed blocked until the epoch
// rolled over: the F1 brick, time-bounded but with the same mechanism.
//
// The expired branch now covers both cases: a mandate that cannot
// be assigned is refunded, whatever the reason. This is what makes
// `Pool.ManagerAlreadySet` truly unreachable from the auction path,
// the claim on which the rewrite of test/Auction.invariant.t.sol
// rests.
// ---------------------------------------------------------------------------

contract AuctionAlreadyNominatedMandateTest is AuctionSecurityTestBase {

  // A wins the auction for mandate 1, but mandate 1 already has a
  // manager. Write it through the auction path itself: the question
  // put to `_settle` is "is this epoch assignable", not "who assigned
  // it".
  function _stageAlreadyNominatedMandate() internal {
    _warpToEpoch(0);
    _bidAs(BIDDER_A, FIRST_BID);

    vm.prank(address(auction));
    pool.setManager(1, BIDDER_B);

    vm.warp(_closesAt(1));
  }

  function test_TheMandateIsAlreadyTakenBeforeSettling() public {
    // Explicit precondition.
    _stageAlreadyNominatedMandate();

    assertEq(
      pool.managerOf(1),
      BIDDER_B,
      "fixture: mandate 1 must already be filled when settlement arrives"
    );
  }

  function test_SettlingAnAlreadyTakenMandateRefundsInsteadOfReverting() public {
    // THE truth: no revert, no brick, the money comes back.
    _stageAlreadyNominatedMandate();

    auction.settle();

    assertEq(
      auction.refunds(BIDDER_A),
      FIRST_BID,
      "F1: an unassignable mandate must refund its winner, not freeze the slot on ManagerAlreadySet"
    );
  }

  function test_SettlingAnAlreadyTakenMandatePurgesThePendingSlot() public {
    // The purge, without which the blockage would replay on every call
    // until the epoch rotates.
    _stageAlreadyNominatedMandate();

    auction.settle();

    assertEq(
      auction.pendingEpoch(),
      0,
      "F1: the slot must be purged, otherwise settlement stays blocked until the epoch rotation"
    );
  }

  function test_TheIncumbentManagerIsNotOverwritten() public {
    // The counterpart: the refund must not be an occasion to overwrite the
    // manager in place. `managerOf` stays write-once.
    _stageAlreadyNominatedMandate();

    auction.settle();

    assertEq(
      pool.managerOf(1),
      BIDDER_B,
      "F1: the manager already named must stay in place, the Pool guard is not bypassed"
    );
  }
}
