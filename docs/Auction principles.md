# Auction mechanics: Merion v1

Open ascending auction cycle for nominating the manager of each
mandate. Derived from `ignition/modules/auction.ts`, `contracts/Auction.sol` and the
project notebook.
**Distinct** from [Determination of constants](<Determining the constants.md>)
(figures and schedules) and from [Smart contract logic](<Smart contract logic.md>)
(overall architecture). Here: the mechanics only, not the numbers or the
cross-cutting reasons.

---

## 1. Why an auction, not a static fee

The protocol sells each 4 h mandate to the highest bidder, paid upfront in MRN,
rather than fixing an administered fee. Three consequences:

- **Dynamic pricing per mandate.** The fee actually charged is
  not chosen by governance, it emerges from the value an
  active manager is willing to pay for the right to set it. Six times a day
  on target.
- **Risk transfer LP → manager.** The stochastic fee flow
  becomes a certain payment received ex ante. LPs give up the fee stream and
  receive 70% of the auction, streamed over their mandate (R6, see [Roadmap](Roadmap.md)).
- **Productive compensation.** The only pairing that justifies an auction on
  this basket (LBTC + Auction) is precisely what TriBitcoin does not replicate;
  the 30% burned makes the rent the net demand for the token.

`setFee` (the manager's repricing) lives in `Pool.sol`, not in
`Auction.sol`. The errors `OutsidePriorityWindow` and `FeeAlreadySetThisEpoch`
are pool-side. The Auction only handles the nomination and the rent; it
does not touch the effective fee after the election.

---

## 2. Mandate cycle

A Pool epoch lasts `EPOCH_DURATION = 14,400 s` (4 h, snapshot on the
Auction side in the constructor). The auction for epoch N+1 opens during
epoch N and closes before its rollover. Four phases per mandate.

| Phase | Window | Mechanism |
|---|---|---|
| **Open auction** | `startOfEpoch(N) → startOfEpoch(N) + AUCTION_WINDOW` (15 min, i.e. the **initial** 6.25%, the first 900 s, of epoch N) | `placeBid` accepts ascending bids with +10% overbid (`HIGH_BID_BPS = 11000`). |
| **Pre-settle silence** | the ~60 s before rollover (shipped value `BID_SILENCE = 60`) | `placeBid` rejects with `WindowClosed`, `settle` accepts. |
| **Settle** | the epoch boundary | `settle()` captures the last bid in the pending slot, burns 30%, deducts 0.1% of the LP share for the bot, routes the remainder (~69.93% of proceeds) to the pool as LP rent, nominates `pendingBidder`. |
| **Mandate** | the whole of epoch N+1 | The manager can call `setFee` on the Pool side during `PRIORITY_WINDOW` (240 s, 4 min), then trades at the fee they wrote or at the nominal default. |

The auction window (15 min) cannot shrink with the mandate: if it
dropped to 5 min, the bot would have to have seen the opening and landed a tx, which
is counted in minutes and not in seconds. It is an operational floor specific to the
window, not a fraction of the mandate.

`BID_SILENCE` is NOT the time guard: it is a timing hint
for the off-chain bot. The real guard is the strict `<` expression in
`placeBid` and `>=` in `settle`, identical on both sides (counter-measure F3).
Removing `BID_SILENCE` from the contract neither shrinks nor widens any window.

The actual `settle` window extends from the close of the auction
(`startOfEpoch(N) + 900 s`) to the rollover (`startOfEpoch(N) + 14400 s`):
`settle` is permissionless and can be called at **any moment**
in this interval, not only in the ~60 s preceding the rollover.
The ~60 s (`BID_SILENCE`) are only a timing tip for the bot.

---

## 3. Operations

### 3.1 `placeBid(uint256 amount)`

- **Effect**: updates `highBid` / `highBidder` / `sellingEpoch`, credits
  the previous loser in `refunds[highBidder]` (pull-only).
- **Time guard**: `block.timestamp < startOfEpoch(sellingEpoch - 1) + auctionWindow` (strict). Beyond it: revert `WindowClosed`.
- **Amount guard**: `amount >= max(minOpeningBid, highBid * 11000 / 10000)`. Otherwise revert `BidTooLow(min, provided)`. The floor bid is 10 MRN.
- **Epoch transition**: if `sellingEpoch != currentEpoch() + 1`, the slot is reopened at zero; if a previous auction was in flight, its three fields (`pendingEpoch`, `pendingAmount`, `pendingBidder`) are captured together for processing by `settle`. Counter-measure F2: without joint capture, `settle` nominated `highBidder` (the CURRENT auction) for the mandate THAT WAS COMING.
- **Strict CEI**: refund credit, `safeTransferFrom` from the caller, update of `highBid`/`highBidder`, emission of `BidPlaced`.
- **No `setFee` here.** The idea that `placeBid` would activate a priority window is wrong on the Auction side; `setFee` is a Pool concept. The elected manager inherits a priority on the Pool side, not on the Auction side.

### 3.2 `settle()`

- **First case**: no pending, but an auction in flight. Capture into the pending slot (`pendingEpoch = sellingEpoch`, `pendingAmount = highBid`, `pendingBidder = highBidder`), then purge the live auction (`highBid = 0`, `highBidder = address(0)`). Requires `block.timestamp >= closesAt`, otherwise revert `WindowStillOpen(closesAt)`. Counter-measure F3.
- **Second case**: pending already exists (captured by a reset `placeBid`). `settle` does not re-check the window: the slot must remain drainable at any time, otherwise F1 (eternal brick on `Pool.EpochAlreadyStarted`) comes back through the front door.
- **Neither**: revert `NoBidToSettle`.
- **Idempotence**: purging the live auction at capture makes a second consecutive call unproductive. Leaving the live one in place would have allowed accumulating refunds by re-capturing the same bid (counter-measure documented at lines 377-389).
- **`_settle` branch**:
  - If `pendingEpoch <= currentEpoch()` or if the pool already has a manager for this epoch: **no burn, no rent, no nomination**, full refund to `pendingBidder` (the winner captured by the previous reset `placeBid`, whose tenure no longer exists), `SettlementExpired`. This is the F1 branch + an F6 case (bootstrap owner who nominates `currentEpoch + 1` before the Auction is wired). Refund rather than re-auction: the bidder paid for a mandate that no longer exists.
  - Otherwise: `burnAmount = pendingAmount * 3000 / 10000`, `lpAmount = pendingAmount - burnAmount`, `settleReward = lpAmount * 10 / 10000` to the bot, `pool.notifyRent(lpAmount - settleReward)`, `pool.setManager(pendingEpoch, manager)`, emission of `Settled` with the three snapshot reserves, purge of the three pending + two live fields + advance of `sellingEpoch = currentEpoch() + 1`.

### 3.3 `withdrawRefund()`

- Pull-only, strict CEI: `owed = refunds[msg.sender]`, revert `NoBidToRefund` if 0, reset to 0 BEFORE the `safeTransfer`.
- Emits `RefundWithdrawn`. No batch: one withdrawal per address at a time.
- **During an idle mandate**: while a mandate is running (with no auction for N+2), a loser can withdraw their refund. The contract does not force withdrawal before the next auction; the refund stays in `refunds` indefinitely.

### 3.4 `setFee` (Pool side, not Auction)

- **Is NOT an Auction function.** Documented here so the reader
  does not go looking: `setFee` lives in `Pool.sol`, gated by
  `OutsidePriorityWindow` and `FeeAlreadySetThisEpoch`, range
  `[MIN_FEE_NUM, MAX_FEE_NUM / UNBALANCE_FACTOR]` = `[1, 25]` bp.
- The Auction supplies the `manager` (elected via `placeBid` + `settle`); the Pool
  then verifies that `setFee` is called by this `manager` within
  `PRIORITY_WINDOW` (240 s, 4 min) at the start of the mandate.
- If the manager misses the window, the mandate runs at the nominal fee (`NOMINAL_FEE_NUM = 5` bp). The bid paid upfront is not returned.

---

## 4. Guards F1/F2/F3 on state transitions

The solvency invariant holds on **every** transition:

```
IERC20(mrn).balanceOf(this) == sum(refunds[*]) + pendingAmount + highBid
```

- **F1**: a stale `pendingEpoch` made `_settle` revert forever; the winner's MRN was trapped. Fix: expired branch of `_settle` that purges the slot and credits the loser.
- **F2**: `settle` passed `highBidder` (the leader of the CURRENT auction) to `_settle`, which therefore nominated the wrong winner for `pendingEpoch`. Fix: three pending fields written together (`pendingEpoch`, `pendingAmount`, `pendingBidder`).
- **F3**: anyone could place `minOpeningBid` then `settle` in the same tx and snatch the mandate at the floor. Fix: `WindowStillOpen` guard in the capture branch of `settle`, strict expression identical to that of `placeBid` (the auction phase and the settle phase are disjoint).

---

## 5. Advantages and drawbacks

### Advantages

- **Dynamic pricing per mandate.** The effective fee is no longer administered, it emerges six times a day from a mini-market. The protocol captures the value that sophisticated actors attribute to the manager position, rather than the value a governance owner guesses.
- **Anti-spam through bonding.** Each bid is spent, not locked up. The +10% overbid forces an attacker to pay the gas + the bond, otherwise their bid is lost. No wei-by-wei gas war (Bunni counter-measure, source of the `HIGH_BID_BPS` guard).
- **Anti-squatting through the priority window.** The manager has 240 s (4 min) to reprice the fee after `settle`, without competition. A squatter who would pay to do nothing loses the entire bid; an active manager sets their price early and no one can reprice against a tx already in the mempool. Closes the D2 surface of the am-AMM paper.
- **LP compensation through the 70/30 split.** 70% of the rent streamed over the 4 h of the mandate covers LPs ex ante (the stochastic flow becomes certain). The 30% burned makes the bid the net demand for MRN.
- **Honest risk transfer.** The pool sells a VARIABLE (the fee stream, stochastic) for a CERTAIN (the upfront rent). That is the product, and it is what must be named orally.
- **Pull-only refunds.** The loser withdraws, we never push. Saves gas and blocks no address. Bunni v2 counter-measure.

### Drawbacks

- **Added complexity.** The 4 h cycle (auction → silence → settle → mandate) replaces a static fee. Six state transitions per day instead of one. Auditors must follow three slots (`sellingEpoch`/`pendingEpoch`/`currentEpoch`) and the solvency invariant.
- **Race on the priority window (240 s).** Roughly 120 Base blocks. A sequencer hiccup and the manager misses the window, runs at nominal, has paid for nothing. This risk is priced into every bid and comes back as a lower clearing price. The window was raised from 12 s to 4 min precisely to buy this arrival insurance; the price paid is a wider repricing window at the start of the mandate.
- **setFee ceiling at 50 bp effective.** The manager can write up to 25 bp as base (the `×2` surcharge reaches `MAX_FEE_NUM = 50`). Nothing is bounded today under the flat curve: a hostile manager at 25 bp for 4 h makes rebalancing arbitrage unprofitable over a wide composition band, and the pool stays broken until the end of the mandate. The `SymmetricFee` counter-measure, not shipped, is on the roadmap (see [Roadmap](Roadmap.md)).
- **No Vickrey.** Open ascending format, not commit-reveal. For a common-value good (the tenure), truthful bidding is NOT dominant (linkage principle ≠ strategy-proofness). The spent bond and the short window close the option surface, but a sealed-bid Vickrey remains on the roadmap (R7, see [Roadmap](Roadmap.md)).
- **Tiny ticket.** At the comparable ($680k TVL, 3.94%/day, 5 bp), a 4 h mandate is worth $2.23. No one writes, audits and operates a bot for a few dollars per year. The 4 h bracket is now defended on the hostage argument alone, not on economic viability. Tenure length = first roadmap item if there is no buyer.

### MRN note (28 Aug)

MRN price target revised from $0.10/MRN to $0.01/MRN (`auction.ts` comment l. 16, cf. [Determination of constants](<Determining the constants.md>) §2.2). The dollar floor stays at $0.10; only the number of MRN per dollar changes. The choice of 10 MRN as floor bid remains defensible as a choice of unit as long as MRN has no price, and its function (anti-empty-close, not anti-spam) remains intact at the new target.

---

## 6. Deferred choices (roadmap)

Detail and reasons for deferral in [Roadmap](Roadmap.md).

- **Vickrey sealed-bid (R7).** Commit-reveal deferred: removes bidder shading but introduces a free option between commit and reveal. The current short window is the stepping-stone argument that keeps the ascending format.
- **Soft-close A1.** `MAX_EXTENSION = 0` on the Auction side, ready to be activated: a last bid at the end of the window would extend it by `MAX_EXTENSION` (180 s target). Not a single Pool line touched. Awaits the certification defense.
- **Multi-fee, multi-leg, multi-manager.** Out of MVP. The pending slot already supports a capture-and-park, but multi-mandate would require a refactor of the solvency invariant.
- **`SymmetricFee`.** The only written counter-measure against the hostile manager at 25 bp under a flat curve. The directional rebate (removed at the SEVENTH PASS of 25 Aug) covered half of the hole, not all of it. To be reopened after the certification defense.
- **Mandate length.** The 4 h bracket is now explicit (hostage > viability). First candidate for lengthening if unsold mandates become measurable.
- **Uniswap v4 hook (R8).** Replacement of the constant splits with a dynamic v4 hook. Requires a refactor of `notifyRent` and the loss of Solidity simplicity.

---

## 7. Operational summary

| Question | Answer |
|---|---|
| Who places a bid? | Anyone, `placeBid(uint256)` with prior MRN approval. |
| How much must one overbid? | +10% on `highBid`, minimum 10 MRN on the first bid. |
| When does the auction close? | `startOfEpoch(N) + 900 s`, i.e. 900 s after the start of N (~3 h 45 before the end of N). |
| Who nominates the manager? | Permissionless `settle()`, the caller is paid `settleReward` (0.1% of the LP share). |
| What happens if no one settles? | `settle` stays open indefinitely; `_settle` expires the pending at rollover and refunds. |
| How much does the settle bot earn? | `lpAmount * 10 / 10000` = 0.1% of the 70% LP. At a $2.23 mandate, that does not pay for the gas. |
| What happens if the manager misses the priority window? | The mandate runs at `NOMINAL_FEE_NUM = 5` bp. The bid is NOT returned. |
| How much can the manager write as fee? | `[1, 25]` bp as base; the `×2` surcharge brings the effective fee to 50 bp max. |
| Who collects the bid? | ~69.93% streamed to LPs over 4 h (`pool.notifyRent`, i.e. 70% minus the settle reward), 30% burned (`ERC20Burnable.burn`). |
| Does the loser get their MRN back? | Yes, via `withdrawRefund()`, pull-only, after each overbid or expiry. |
