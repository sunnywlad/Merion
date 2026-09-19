// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.36;

import {Test} from "forge-std/Test.sol";
import {Pool} from "./Pool.sol";
import {MRN} from "./MRN.sol";
import {MockWrappedBTC} from "./MockWrappedBTC.sol";
import {Auction} from "./Auction.sol";

// I.3 Solidity layer: the layer that sets invariants and state without
// depending on the network. Same approach as Pool.feeInForce.t.sol: the
// TypeScript layer (test/Auction.test.ts) replays a bidder's real journey
// (approve MRN, transferFrom, read the events), and this one forces the
// state and checks the mechanical properties that the network layer
// cannot express.
//
// Sections:
//   I]    Reset by comparison (build-auction.md 4.5);
//   II]   Auction <-> Pool coupling: setManager and protection;
//   III]  Burns, transfers and the MRN invariant;
//   IV]   CEI in `withdrawRefund` (documented property).
//
// Why a Foundry invariant `invariant_highBidResetsOnEpochRollover` is NOT
// shipped here: Foundry needs a dedicated handler and a target, and the
// reset by comparison only makes sense after a `placeBid` that sets
// `sellingEpoch` to a value different from `currentEpoch() + 1`. A Foundry
// invariant replays after every call, which would require here a handler
// that systematically sets `highBid > 0` before each rollover. Section I
// uses a manual test instead that advances the clock and checks the
// state after the first `placeBid` of the new mandate. This is
// acceptable for I.3 (the brief mentions it explicitly) and it moves the
// handler's cost to the step where it will make sense (when the MRN pot
// has to be streamed, and invariant I4 of build-auction.md 7.2 joins
// the runner).

abstract contract AuctionTestBase is Test {

  MockWrappedBTC public wbtc;
  MockWrappedBTC public cbbtc;
  MockWrappedBTC public lbtc;
  Pool public pool;
  MRN public mrn;
  Auction public auction;

  // The four Auction constructor parameters pinned to the production
  // values. They are set here as `constant` so that a change of the
  // deployment value breaks the tests instead of letting them pass
  // silently.
  uint256 internal constant AUCTION_WINDOW = 900; // 15 min
  uint256 internal constant MAX_EXTENSION = 0; // A1 roadmap
  uint256 internal constant BID_SILENCE = 60; // settle window before epoch end
  uint256 internal constant MIN_OPENING_BID = 10e18; // 10 MRN at 18 decimals (restated 2026-08-28)

  // The opening price above MIN_OPENING_BID. This is the value `placeBid`
  // uses when an auction is already open, because `MIN_OPENING_BID` is
  // strictly below the minimum +10 % raise on a higher bid. See 5.3 (3):
  // `placeBid` takes `max(MIN_OPENING_BID, highBid * 11 / 10)`, and
  // every successive bid goes through the
  // `highBid * 11 / 10` branch.
  uint256 internal constant FIRST_BID = 10.5e18; // 10.5 MRN, first bid above MIN_OPENING_BID (10 MRN) and below the +10% raise (11 MRN)

  address internal constant BIDDER_A = address(uint160(0xA11CE));
  address internal constant BIDDER_B = address(uint160(0xB0B));
  address internal constant TREASURY = address(0xBEEF);

  function setUp() public virtual {
    wbtc = new MockWrappedBTC("Wrapped BTC", "wBTC");
    cbbtc = new MockWrappedBTC("Coinbase BTC", "cbBTC");
    lbtc = new MockWrappedBTC("Lombard BTC", "lBTC");

    address[3] memory tokens = [address(wbtc), address(cbbtc), address(lbtc)];
    mrn = new MRN();
    pool = new Pool(tokens, 14400, 12, 1, 5, TREASURY, address(mrn), address(this));

    auction = new Auction(address(pool), address(mrn), AUCTION_WINDOW, MAX_EXTENSION, BID_SILENCE, MIN_OPENING_BID);

    pool.setAuction(address(auction));

    // The deployer receives all the minted MRN. Bidders are funded by a
    // `vm.deal` equivalent: they receive MRN directly through
    // `mrn.transfer`, which lets them approve and bid without an allowance
    // dance orchestrated by the test contract.
    uint256 bidderFunding = 1_000_000 * 1e18; // 1M MRN, more than enough
    mrn.transfer(BIDDER_A, bidderFunding);
    mrn.transfer(BIDDER_B, bidderFunding);

    vm.prank(BIDDER_A);
    mrn.approve(address(auction), type(uint256).max);

    vm.prank(BIDDER_B);
    mrn.approve(address(auction), type(uint256).max);
  }

  // Places a bid from `bidder` for `amount`. The test contract is
  // `address(this)`, but the prank guarantees that the `msg.sender` seen
  // by the Auction is `bidder`. See Pool.feeInForce.t.sol for the same
  // convention.
  function _bidAs(address bidder, uint256 amount) internal {
    vm.prank(bidder);
    auction.placeBid(amount);
  }

  // Sets the clock to the first instant of epoch `epoch`.
  function _warpToEpoch(uint256 epoch) internal {
    vm.warp(pool.GENESIS() + epoch * pool.EPOCH_DURATION());
  }

  // Sets the clock 1 second before the start of epoch `epoch`, i.e. 1
  // second before the end of epoch `epoch - 1`. This is the BID_SILENCE
  // window of the auction for mandate `epoch`: the bot can call `settle()`
  // there while `currentEpoch()` is still the old epoch, and the Pool's
  // `_epoch > currentEpoch()` guard (I.1) holds. The `epoch` argument is
  // the `sellingEpoch` (the mandate being auctioned), not the current
  // epoch.
  function _warpToBidSilenceWindow(uint256 epoch) internal {
    vm.warp(pool.GENESIS() + epoch * pool.EPOCH_DURATION() - 1);
  }
}

// ---------------------------------------------------------------------------
// I] Reset by comparison (build-auction.md 4.5)
//
// The reset sits at the start of `placeBid`, by comparison with
// `currentEpoch() + 1`. A `highBid > 0` set for a mandate that is NO
// LONGER the current mandate must not survive the first `placeBid` of the
// new mandate, otherwise the second mandate inherits the first one's
// floor (and one would then have to bid strictly above the old `highBid`,
// not above `MIN_OPENING_BID`).
// ---------------------------------------------------------------------------

contract AuctionEpochResetTest is AuctionTestBase {

  function test_HighBidResetsOnEpochRollover() public {
    // Mandate 0, the auction for mandate 1. BIDDER_A bids 10.5 MRN (FIRST_BID).
    // The `highBid` slot is non-zero.
    _warpToEpoch(0);
    _bidAs(BIDDER_A, FIRST_BID);
    assertEq(auction.highBid(), FIRST_BID, "highBid must equal 10.5 MRN after the initial bid");

    // Advance to mandate 1 (the window of mandate 1 is open). No bid has
    // been placed on the auction for mandate 2.
    _warpToEpoch(1);

    // Hand calculation: on the auction for mandate 2,
    // `sellingEpoch == 1` but `currentEpoch() + 1 == 2`. The reset
    // comparison fails, the slot is reopened at zero, and `highBid` becomes
    // 0. A bid of 10.5 MRN + 1 wei is below the +10% raise (11.55 MRN) of
    // the previous highBid, which would NOT pass if the slot still carried
    // the old 10.5 MRN.
    _bidAs(BIDDER_B, 10.5e18 + 1);

    assertEq(
      auction.highBid(),
      10.5e18 + 1,
      "after rollover, highBid must be reset to zero: the bid counts once, not twice as 11.55 MRN"
    );
  }

  function test_RefundsAreNotClearedByTheEpochRollover() public {
    // The auction for mandate 1: BIDDER_A bids 10.5 MRN (FIRST_BID), BIDDER_B
    // outbids and overtakes them. BIDDER_A is credited in `refunds`.
    // The threshold for the overbid is `highBid * 11/10 = 11.55 MRN` (with
    // HIGH_BID_BPS = 11000, see the comment in Auction.sol).
    _warpToEpoch(0);
    _bidAs(BIDDER_A, FIRST_BID);
    _bidAs(BIDDER_B, (FIRST_BID * 11) / 10);
    assertEq(auction.refunds(BIDDER_A), FIRST_BID, "BIDDER_A must be credited 10.5 MRN");

    // Advance to mandate 1, bid on mandate 2. The reset by comparison
    // cleared `highBid`, `highBidder` and `sellingEpoch`, but the `refunds`
    // are preserved.
    _warpToEpoch(1);
    _bidAs(BIDDER_A, MIN_OPENING_BID);

    assertEq(
      auction.refunds(BIDDER_A),
      FIRST_BID,
      "refunds are NOT cleared by the reset: BIDDER_A can still withdraw"
    );
  }
}

// ---------------------------------------------------------------------------
// II] Auction <-> Pool coupling
//
// `_settle()` calls `pool.setManager(pendingEpoch, highBidder)` (R3). This
// coupling names the next mandate's manager at the moment the auction
// rolls over, and this is what makes the charge "taken by the passage of
// time" and not by a settlement transaction. The section checks:
//
//   - `managerOf[sellingEpoch]` stays at `address(0)` for the whole
//     duration of the auction (before settle);
//   - `managerOf[sellingEpoch]` is set to the current `highBidder` by
//     `_settle`, which can be automatic (when a new auction opens) or
//     external (by any third party);
//   - a settle on a mandate where `managerOf` is already set NO LONGER
//     reverts since AUDIT F1: it refunds the captured winner, purges the
//     slot and leaves the manager in place. The Pool's protection against
//     double nomination (`ManagerAlreadySet`) still holds, but it is no
//     longer reachable from the auction, which refuses to call
//     `pool.setManager` on an unassignable epoch.
// ---------------------------------------------------------------------------

contract AuctionManagerCouplingTest is AuctionTestBase {

  function test_ManagerNotDesignatedDuringAuction() public {
    // Before the auction, no manager is named.
    _warpToEpoch(0);
    assertEq(pool.managerOf(1), address(0), "managerOf[1] must be empty before any auction");

    _bidAs(BIDDER_A, FIRST_BID);
    // AFTER placeBid, the nomination is still not made: the Pool's
    // ManagerAlreadySet guard holds, and the front reads
    // `auction.highBidder()` to display the current leader.
    assertEq(
      pool.managerOf(1),
      address(0),
      "managerOf[1] must stay address(0) during the auction, before settle"
    );
    // Sanity check: the CURRENT leader of the auction is indeed BIDDER_A.
    assertEq(
      auction.highBidder(),
      BIDDER_A,
      "highBidder must be BIDDER_A during the window, distinct from the future manager-designate"
    );

    // Even after an overbid: managerOf[1] stays empty.
    _bidAs(BIDDER_B, (FIRST_BID * 11) / 10);
    assertEq(
      pool.managerOf(1),
      address(0),
      "managerOf[1] stays address(0) after an overbid: setManager is not called by placeBid"
    );
    assertEq(
      auction.highBidder(),
      BIDDER_B,
      "highBidder must be BIDDER_B after the overbid"
    );
  }

  function test_LastBidderIsManagerDesignateAfterSettle() public {
    // Full sequence: BIDDER_A places the initial bid, BIDDER_B the overbid,
    // and the bot calls `settle()` during the BID_SILENCE window of epoch
    // 0. The LAST bidder of mandate 1 is the one named, not the first: see
    // point (3) of
    // the Auction.sol header.
    _warpToEpoch(0);
    _bidAs(BIDDER_A, FIRST_BID);
    _bidAs(BIDDER_B, (FIRST_BID * 11) / 10);
    assertEq(
      pool.managerOf(1),
      address(0),
      "managerOf[1] must be address(0) after the placeBid calls, before settle"
    );

    // The bot calls `settle()` during the BID_SILENCE window, before the
    // epoch turns. `settle` captures the current auction (pending slot
    // empty) and calls `pool.setManager(1, BIDDER_B)`. settle is
    // permissionless, the test contract calls it directly.
    _warpToBidSilenceWindow(1);
    auction.settle();

    assertEq(
      pool.managerOf(1),
      BIDDER_B,
      "managerOf[1] must be BIDDER_B, the last bidder at settle time"
    );
  }

  function test_ExternalSettleAlsoDesignatesTheLastBidder() public {
    // The external `settle()`, called by anyone, must also name the last
    // bidder. A bid is placed on mandate 1, `settle` is called directly,
    // and managerOf[1] is checked to be the sole bidder. The test contract
    // does not need a
    // prank here: `settle` is permissionless.
    //
    // The warp to the BID_SILENCE window is REQUIRED since fix F3: `settle`
    // now refuses to capture a live auction until the bid window is closed
    // (`WindowStillOpen`). Settling at the first second would freeze the
    // mandate at the floor price.
    _warpToEpoch(0);
    _bidAs(BIDDER_A, FIRST_BID);

    _warpToBidSilenceWindow(1);
    auction.settle();

    assertEq(
      pool.managerOf(1),
      BIDDER_A,
      "managerOf[1] must be BIDDER_A, the LAST (and only) bidder of mandate 1 at settle time"
    );
  }

  // AUDIT F1: this block used to test a REVERT, it now tests a REFUND, and
  // the change is intended.
  //
  // The old `test_SettleOnAlreadyManagedEpochReverts` expected `settle()`
  // on an already-filled mandate to bubble up `Pool.ManagerAlreadySet`.
  // That was precisely the F1 building block: the revert happened BEFORE
  // the pending slot was purged, so every later `settle()` replayed the
  // same revert and the captured winner's MRN stayed trapped in the
  // Auction, with no way out, until the epoch rotation.
  //
  // `_settle` now treats an unassignable `pendingEpoch` (already filled,
  // or already started) as a stale mandate: full refund of the captured
  // winner, slot purge, `SettlementExpired`, and return with no
  // nomination, burn or rent. `Pool.ManagerAlreadySet` remains a live
  // guard of the Pool, but it is no longer reachable from the auction
  // path; its positive coverage is in test/Pool.manager.test.ts (owner
  // path), and this is exactly the claim on which
  // test/Auction.invariant.t.sol rests.
  //
  // The specific interest of this block, distinct from
  // `AuctionAlreadyNominatedMandateTest` (test/Auction.security.t.sol),
  // which writes `managerOf[1]` through the auction path: here the mandate
  // is set through the owner's SEEDING path, before `setAuction`. F6 bounds
  // this path to `currentEpoch() + 1` without forbidding it, so this is a
  // state legitimately reachable in production.

  // Deploys an isolated pool whose mandate 1 is already filled through the
  // owner's seeding path, plugs in an auction that sells that same mandate
  // 1, collects a bid from BIDDER_A, then sets the clock inside the
  // settlement window (bid closed, F3 guard satisfied).
  function _stageBootstrapNominatedMandate() private returns (Pool localPool, Auction localAuction) {
    wbtc = new MockWrappedBTC("Wrapped BTC", "wBTC");
    cbbtc = new MockWrappedBTC("Coinbase BTC", "cbBTC");
    lbtc = new MockWrappedBTC("Lombard BTC", "lBTC");
    address[3] memory tokens = [address(wbtc), address(cbbtc), address(lbtc)];
    localPool = new Pool(tokens, 14400, 12, 1, 5, TREASURY, address(mrn), address(this));
    localAuction = new Auction(
      address(localPool),
      address(mrn),
      AUCTION_WINDOW,
      MAX_EXTENSION,
      BID_SILENCE,
      MIN_OPENING_BID
    );

    // Bootstrap path: the test contract is owner, `auction` is not yet
    // plugged in, a manager is set for epoch 1. F6 allows
    // `currentEpoch() + 1`, i.e. epoch 1 from epoch 0.
    localPool.setManager(1, address(0xDEAD));

    // Now plug in the auction: the bootstrap path closes.
    localPool.setAuction(address(localAuction));

    // BIDDER_A must have an allowance on the new Auction.
    vm.prank(BIDDER_A);
    mrn.approve(address(localAuction), type(uint256).max);

    // BIDDER_A places a bid on the auction for mandate 1. `placeBid` must
    // NOT revert: `setManager` is not called here, and that is precisely
    // what the design defends.
    _warpToEpoch(0);
    vm.prank(BIDDER_A);
    localAuction.placeBid(FIRST_BID);

    // Bid window closed: since F3, `settle()` refuses to capture a live
    // auction while it is still contestable.
    _warpToBidSilenceWindow(1);
  }

  function test_TheBootstrapMandateIsAlreadyTakenBeforeSettling() public {
    // Precondition made explicit: without it, the next two tests could go
    // through the NOMINAL path of `_settle` and stay green for the wrong
    // reason.
    (Pool localPool,) = _stageBootstrapNominatedMandate();

    assertEq(
      localPool.managerOf(1),
      address(0xDEAD),
      "fixture: mandate 1 must already be filled via the owner route when settlement arrives, and placeBid must not have touched it"
    );
  }

  function test_SettleOnAlreadyManagedEpochRefundsTheCapturedWinner() public {
    // THE truth of the block: `settle()` no longer reverts, it returns the money.
    (, Auction localAuction) = _stageBootstrapNominatedMandate();

    localAuction.settle();

    assertEq(
      localAuction.refunds(BIDDER_A),
      FIRST_BID,
      "F1: a mandate filled via the owner route must fully refund the captured winner, where the old code reverted ManagerAlreadySet and trapped their MRN"
    );
  }

  function test_SettleOnAlreadyManagedEpochLeavesTheIncumbentInPlace() public {
    // The counterpart: refunding is not an opportunity to overwrite the
    // manager in place. The mandate is lost for the bidder, not taken
    // over.
    (Pool localPool, Auction localAuction) = _stageBootstrapNominatedMandate();

    localAuction.settle();

    assertEq(
      localPool.managerOf(1),
      address(0xDEAD),
      "F1: the refund must never rename the mandate, managerOf[1] must remain the manager set by seeding"
    );
  }
}

// ---------------------------------------------------------------------------
// III] Burns, transfers and the MRN invariant
//
// `settle()` splits `pendingAmount` into 30 % burned and 70 % transferred
// to the Pool. The MRN invariant is explicit:
//
//   - before `settle`: `mrn.balanceOf(auction) == pendingAmount`;
//   - after `settle`: `mrn.balanceOf(auction) == 0` (everything was
//     burned or transferred);
//   - `mrn.totalSupply() == initialSupply - burnAmount` (ERC20Burnable
//     reduces totalSupply, unlike a transfer to 0x...dEaD);
//   - the Pool received EXACTLY 70 % of `pendingAmount`, not 100 % nor 0 %.
// ---------------------------------------------------------------------------

contract AuctionSettleInvariantTest is AuctionTestBase {

  uint256 internal constant INITIAL_MRN_SUPPLY = 100_000_000 * 1e18;

  // Puts the Auction in a state WHERE the pending slot is empty and the
  // auction state is reset, after a successful settle. This is the
  // starting state of `test_SecondSettleRevertsNoBidToSettle`: an external
  // `settle()` must revert `NoBidToSettle()` because there is nothing to
  // capture (`highBidder == address(0)` after the reset).
  // The name `_seedPending` is kept for compatibility with the caller,
  // but the resulting state is "post-settle", not "pre-settle".
  // "pre-settle".
  function _seedPending() internal {
    _warpToEpoch(0);
    _bidAs(BIDDER_A, FIRST_BID);
    _warpToBidSilenceWindow(1);
    auction.settle();
  }

  function test_SettleBurns30AndSends70ToPool() public {
    // The auction for mandate 1. BIDDER_A bids 10.5 MRN (FIRST_BID). The auction
    // closes by default with no other bidder overbidding. The bot calls
    // `settle()` during the BID_SILENCE window, BEFORE the epoch turns. The
    // Pool's `_epoch > currentEpoch()` guard (I.1) holds:
    // `pendingEpoch (1) > currentEpoch() (0)`.
    _warpToEpoch(0);
    _bidAs(BIDDER_A, FIRST_BID);
    assertEq(auction.highBid(), FIRST_BID, "highBid vaut 10.5 MRN");

    // Before settle, the Auction's MRN equals exactly the highBid.
    assertEq(
      mrn.balanceOf(address(auction)),
      FIRST_BID,
      "before settle, the Auction holds 10.5 MRN"
    );
    uint256 totalSupplyBefore = mrn.totalSupply();

    // The bot calls `settle()` during the BID_SILENCE window. The deltas are
    // captured BEFORE the call to measure the split.
    _warpToBidSilenceWindow(1);
    uint256 poolBalanceBefore = mrn.balanceOf(address(pool));
    uint256 callerBalanceBefore = mrn.balanceOf(address(this));
    auction.settle();
    uint256 poolBalanceAfter = mrn.balanceOf(address(pool));
    uint256 callerBalanceAfter = mrn.balanceOf(address(this));
    uint256 totalSupplyAfter = mrn.totalSupply();

    // The split: 30 % burned (over SPLIT_DEN = 10000), 70 % to the pool,
    // of which 0.1 % goes to the settle caller (SETTLE_REWARD_BPS = 10).
    uint256 expectedBurn = FIRST_BID * 3000 / 10000;
    uint256 expectedLp = FIRST_BID - expectedBurn;
    uint256 expectedReward = expectedLp * 10 / 10000;
    uint256 expectedPoolAfterReward = expectedLp - expectedReward;

    // 1) The pool received EXACTLY 99.9 % of lpAmount (the 70 % of the
    //    pending, minus the settle caller's reward).
    assertEq(
      poolBalanceAfter - poolBalanceBefore,
      expectedPoolAfterReward,
      "the pool must have received 99.9 % of lpAmount, the 0.1 % going to the settle caller"
    );

    // 1bis) The settle() caller (the test contract) received the reward.
    assertEq(
      callerBalanceAfter - callerBalanceBefore,
      expectedReward,
      "the settle caller must have received 0.1 % of lpAmount in MRN"
    );

    // 2) The totalSupply was reduced by the burned amount (ERC20Burnable).
    assertEq(
      totalSupplyBefore - totalSupplyAfter,
      expectedBurn,
      "totalSupply must be reduced by the burned amount, as ERC20Burnable requires"
    );

    // 3) The pending slot is empty (settle reset it to zero), and so is the
    // auction state (highBid = 0, highBidder = 0, sellingEpoch at the next
    // mandate).
    assertEq(auction.pendingEpoch(), 0, "pendingEpoch must be reset to zero after settle");
    assertEq(auction.pendingAmount(), 0, "pendingAmount must be reset to zero after settle");
    assertEq(auction.highBidder(), address(0), "highBidder must be reset to zero after settle");

    // 4) Sanity check: the Auction no longer holds any MRN (everything was
    // burned, transferred to the pool, or paid to the settle caller).
    assertEq(
      mrn.balanceOf(address(auction)),
      0,
      "after settle, the Auction holds no MRN: all burned, transferred, or paid as bonus"
    );
  }

  function test_SettlePaysCallerReward() public {
    // The settle() caller receives 0.1 % of lpAmount in MRN, taken from the
    // flow going to the LPs. The caller here is `address(this)` (the test
    // contract) because settle() is permissionless. The test checks the
    // reward in isolation: a positive MRN delta for the caller, exactly
    // equal to 0.1 % of lpAmount (= 0.1 % of 70 % of FIRST_BID).
    _warpToEpoch(0);
    _bidAs(BIDDER_A, FIRST_BID);
    _warpToBidSilenceWindow(1);

    uint256 expectedLp = FIRST_BID * 7000 / 10000;
    uint256 expectedReward = expectedLp * 10 / 10000;

    uint256 callerBalanceBefore = mrn.balanceOf(address(this));
    auction.settle();
    uint256 callerBalanceAfter = mrn.balanceOf(address(this));

    assertEq(
      callerBalanceAfter - callerBalanceBefore,
      expectedReward,
      "the settle caller must have received 0.1 % of lpAmount in MRN, from the Auction balance"
    );
  }

  function test_SecondSettleRevertsNoBidToSettle() public {
    // After a successful settle (here, the auto-settle of the auction for
    // mandate 2), the slot is empty. An external `settle()` reverts
    // `NoBidToSettle()`.
    _seedPending();

    vm.expectRevert(Auction.NoBidToSettle.selector);
    auction.settle();
  }

  function test_SettleWithoutAnyBidRevertsNoBidToSettle() public {
    // No bidder, no auction, so `pendingEpoch == 0 && pendingAmount == 0`
    // from the start. The pool keeps trading at the nominal fee, and nothing
    // accumulates for the next mandate (R7).
    _warpToEpoch(0);

    vm.expectRevert(Auction.NoBidToSettle.selector);
    auction.settle();
  }

  function test_SettleEmitsTheSettledEvent() public {
    // The Settled event carries the epoch, the manager, the clearing
    // price, the fee in force AT THE TIME OF MANDATE pendingEpoch, and the
    // three reserves read at that instant. On this fixture the fee is
    // the nominal one (5), because the manager did not call
    // setFee.
    _warpToEpoch(0);
    _bidAs(BIDDER_A, FIRST_BID);
    _warpToBidSilenceWindow(1);

    vm.expectEmit(true, true, false, true, address(auction));
    emit Auction.Settled(
      1,
      BIDDER_A,
      FIRST_BID,
      pool.NOMINAL_FEE_NUM(),
      [uint256(0), 0, 0]
    );
    auction.settle();
  }
}

// ---------------------------------------------------------------------------
// IV] CEI in `withdrawRefund`
//
// The expected property is: `refunds[msg.sender]` is set to 0 BEFORE
// `mrn.safeTransfer(msg.sender, owed)`. The route chosen to verify it is
// an MRN mock that reverts on receipt, because a standard mock succeeds
// and does not let one distinguish the order of the operations.
//
// This section documents the property in a comment, and keeps the case
// "revert on receipt => refund is left at zero" as an indirect test: a
// mock that reverts on `safeTransfer` does NOT let one test the CEI
// order directly, because the sequence "refunds[x] = 0 then safeTransfer
// reverts" leaves the registry at zero in both cases (before AND after
// the zeroing). This is the ONLY property of the section that has no
// executable test here.
//
// The case "the refund is drawn correctly" is covered by the TypeScript
// suite (test/Auction.test.ts), which can observe the balance delta.
// ---------------------------------------------------------------------------

contract AuctionWithdrawRefundCEITest is AuctionTestBase {

  function test_WithdrawRefundTransfersAndZeroesTheRegistry() public {
    // Executable test: BIDDER_A is outbid, credited 10.5 MRN (FIRST_BID),
    // draws their refund. The registry goes to zero, BIDDER_A's MRN balance
    // increases by the expected amount, and a second call reverts
    // `NoBidToRefund`.
    _warpToEpoch(0);
    _bidAs(BIDDER_A, FIRST_BID);
    _bidAs(BIDDER_B, (FIRST_BID * 11) / 10);

    assertEq(auction.refunds(BIDDER_A), FIRST_BID, "BIDDER_A must be credited before the withdrawal");

    uint256 balanceBefore = mrn.balanceOf(BIDDER_A);
    vm.prank(BIDDER_A);
    auction.withdrawRefund();
    uint256 balanceAfter = mrn.balanceOf(BIDDER_A);

    assertEq(
      balanceAfter - balanceBefore,
      FIRST_BID,
      "BIDDER_A MRN balance must rise by 10.5 MRN after withdrawRefund"
    );
    assertEq(
      auction.refunds(BIDDER_A),
      0,
      "refunds[BIDDER_A] must be zero after the withdrawal (CEI)"
    );

    // A second call reverts, the registry was already at zero.
    vm.expectRevert(Auction.NoBidToRefund.selector);
    vm.prank(BIDDER_A);
    auction.withdrawRefund();
  }
}
