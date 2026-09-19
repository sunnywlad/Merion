# Merion: Constants and Their Arguments

**Status**: Merion v1 documentation, frozen at 2026-08-30. All figures are those of the shipped code. The sources of truth are, in order of precedence: the contracts `Pool.sol` and `Auction.sol`, the Ignition modules `pool.ts` and `auction.ts`, then the project notebook. The code decides; the notebook argues.

---

## 1. Context

The Pool and the Auction share a handful of time and MRN parameters that determine the allocation of the mandate, the fee repricing window, and the auction floor. All are set in the constructor and declared `immutable` on the contract side (or captured on read at deployment for `GENESIS` and `EPOCH_DURATION`), hence impossible to change without a full redeployment. The economic justification comes from the tokenomics section of the project notebook; the security justification, in particular for the windows, from the audits F1, F2, F3, F7. This file brings the two angles together and pins them against the code.

Only three numbers are arbitrary in the strong sense: `EPOCH_DURATION`, `MIN_OPENING_BID` and the burned share `BURN_BPS = 3000`. All the others follow from them by consistency (parity of the bid window, fee floor, etc.) or are ratios (`HIGH_BID_BPS = 11000` = +10%, `LP_BPS = 7000` = 70%).

---

## 2. Main constants

### 2.1 `EPOCH_DURATION = 14400` (4 hours)

**Source code**

`ignition/modules/pool.ts` line 7:

```ts
const EPOCH_DURATION = 14400;
```

Passed to the `Pool` constructor at line 23, stored as `immutable` in `Pool.sol` line 110:

```solidity
uint256 public immutable EPOCH_DURATION;
```

Used by `currentEpoch()` (l. 433-435), `(block.timestamp - GENESIS) / EPOCH_DURATION`, and by `Auction`, which snapshots the value in its constructor (l. 226-228) to share the clock with the Pool without any possible drift.

**Notebook argument**

On the epoch duration: lengthening amortizes the fixed cost per auction over more hours; between 4 h and one week, the measured gain is $45 to $75 per year on a product capped at $10,544, i.e. 0.6%. Shortening multiplies the number of auctions, hence the LP rent when the auction closes at the floor: 15,330 MRN/year at 4 h against 2,555 at 24 h.

The F6 audit and the pause analysis recall that `currentEpoch()` is a pure read on `block.timestamp` and that the clock keeps running during a pause, a direct consequence of immutability.

**Argument**

The duration is pulled downward by a single mechanism: the upper bound is binding, the lower bound is not. On the upper bound side, a hostile manager who prices at `MAX_FEE_NUM / UNBALANCE_FACTOR = 25 bp` (the epoch manager's cap) captures no flow, since aggregators route to TriBitcoin at 5 bp; the pool goes dark for the whole of their tenure, and reinstating an aggregator adapter that fails its quotes is negotiated by hand, a nonlinear, asymmetric cost. On the lower bound side, the auction for epoch N+1 is held while N trades normally: the window/mandate ratio imposes no service stoppage. The marginal gain from lengthening (0.6% of the capped product) is therefore strictly below the upper-bound risk, which pushes toward the short end without a firm optimum.

Consistency with the other windows, all in seconds:

| Parameter | Value | Share of the epoch |
|---|---|---|
| `EPOCH_DURATION` | 14,400 s (4 h) | 100% |
| `AUCTION_WINDOW` | 900 s (15 min) | 6.25% |
| `PRIORITY_WINDOW` | 240 s (4 min) | 1.67% |
| `BID_SILENCE` | 60 s (1 min) | 0.42% |

`PRIORITY_WINDOW = 240 s` (4 min) is 60 times shorter than the epoch: it opens a comfortable window for the elected manager to set their override despite sequencer variance, after which the fee is frozen for the remaining 14,160 s. This is a deliberate compromise: the window is wide enough for a legitimate `setFee` to land without a race, short enough for the repricing to stay bounded to the start of the mandate. `BID_SILENCE = 60 s` is the target delay for the off-chain bot's call to `settle()`; it is NOT the guard itself: `placeBid` rejects any bid past `startOfEpoch(sellingEpoch - 1) + auctionWindow` and `settle` requires `block.timestamp >= closesAt` on the same expression, so bidding and settlement are disjoint (F3 countermeasure).

**Consequence on the front end**

`useFeeRouting` (front end `hooks/useFeeRouting.ts`) uses a `scopeKey` keyed on the epoch plus `staleTime: Infinity` to re-read `feeNum`, `lastSetFeeEpoch` and `manager()` only once per mandate, and not on every tick. At the AuctionBar's 15 s polling, 4 h = 960 reads/mandate at most in the worst case of a misconfigured front end, against a 240 s pricing window on the contract side. The margin is sufficient to absorb an RPC round-trip if needed without ever racing against `PRIORITY_WINDOW`.

**Verdict**: 4 h is the low end of an interval of which only one extremity is binding. It is not an optimum, it is the extremity dictated by the upper-bound risk.

---

### 2.2 `MIN_OPENING_BID = 10 MRN` (10 × 10^18 units)

**Source code**

`ignition/modules/auction.ts` line 16:

```ts
const MIN_OPENING_BID = 10_000_000_000_000_000_000n; // 10 MRN a 18 decimales
```

Passed to the `Auction.sol` constructor at line 224, stored as `immutable` at line 65:

```solidity
uint256 public immutable minOpeningBid;
```

Used by `placeBid` (l. 316-318):

```solidity
uint256 min = highBid * HIGH_BID_BPS / BPS_DEN;
if (min < minOpeningBid) min = minOpeningBid;
require(amount >= min, BidTooLow(min, amount));
```

**Notebook argument**

On the minimum opening bid: lowering it (1 MRN) would raise the MRN price beyond which nobody bids from $0.43 to $4.33, and would ease the first bid; but it would divide the LP rent by ten when the auction closes at the floor, which is the nominal case at the measured volume. Raising it (100 MRN) would multiply that rent by ten but would lower the price ceiling to $0.043.

The comment at line 16 of the auction module notes `restated 2026-08-28, MRN target moved from $0.10 to $0.01`: the MRN price target was revised downward on 28/08. With `MIN_OPENING_BID` fixed at 10 MRN, the dollar floor of the bid is 10 MRN × $0.01/MRN = $0.10.

**Argument**

Three roles for the floor, to be distinguished:

1. **Anti-spam? No.** The bid is SPENT (70/30 split, 30% burned), not locked up like the rent of a Bunni hook. A spammer's bid loses its MRN, it does not lock it up. The function of the floor lies elsewhere.
2. **Anti-empty-close.** So that an epoch never goes for nothing when there is only one bidder (notebook argument). If the floor is 0, a single bidder can place `highBid = 0` and win the mandate for 0 MRN, burning 0, streaming 0 to the LPs. The LP rent collapses without any fault having occurred.
3. **Consistency with the economic ceiling.** The annual product of the auction is capped at $10,544/year (snapshot of 22/08, BTC⇄BTC volume measured on Base × Merion share at 5 bp × 90% to the manager). $4.33 per 4 h mandate. If MRN targets $0.01, 10 MRN = $0.10, i.e. 2.3% of the ceiling per mandate. Low enough for a rational bidder to bid, high enough that an empty epoch is not lost.

Three relative numbers to compare:

| Quantity | Value | Note |
|---|---|---|
| `MIN_OPENING_BID` | 10 MRN = 10^19 | opening floor |
| `NOMINAL_FEE_NUM` | 5 bp | default base fee |
| `MAX_FEE_NUM` | 50 bp | absolute cap (override included) |
| `BURN_BPS` / `LP_BPS` | 3,000 / 7,000 | 30% burned / 70% LP split (of which 0.07% to the settle bot, i.e. 69.93% net) |

Ratio `MIN_OPENING_BID` × 11 / 10 = 11 MRN for the minimum overbid (`HIGH_BID_BPS = 11000`). Ratio `MIN_OPENING_BID` × 70% ≈ 7 MRN streamed to the LPs per floor mandate (69.93% net of `SETTLE_REWARD_BPS`). At 2,190 epochs/year, that is on the order of 15,330 MRN/year of minimum rent at the floor, against 2,555 MRN/year if moving to 24 h.

**MRN target revised 28/08**

The MRN target moved from $0.10/MRN to $0.01/MRN on 28/08 (see comment in `auction.ts` l. 16). With `MIN_OPENING_BID` fixed at 10 MRN, the dollar floor of the bid is $0.10 (10 MRN × $0.01/MRN). The module does not say why the target was revised, but the notebook does: the initially ambitious MRN price target ($0.10) was not defensible given the v1 TVL ($300k at launch, first tier at $20M), and bringing it down to $0.01 aligns the target with the real capacity of the market.

**Verdict**: 10 MRN is a choice of unit as long as MRN has no price, not an economic trade-off. Its function is to prevent a close at zero, not to set a market rate.

---

### 2.3 Derived parameters (reminder)

| Constant | Value | Source code | Notebook justification |
|---|---|---|---|
| `PRIORITY_WINDOW` | 240 s (4 min) | `pool.ts` l. 8 | specification, §auction |
| `NOMINAL_FEE_NUM` | 5 bp | `pool.ts` l. 10 | tokenomics, §split |
| `MIN_FEE_NUM` | 1 bp | `pool.ts` l. 9 | security, §manager band |
| `TREASURY` | `0xE280AD145C1ab859A05D7a4b1Ba2E6AC208A1a85` | `pool.ts` l. 11 | not argued in the notebook |
| `PROTOCOL_FEE_BPS` | 1,000 (10%) | `Pool.sol` l. 95 | tokenomics, §split |
| `AUCTION_WINDOW` | 900 s (15 min) | `auction.ts` l. 13 | specification, §auction |
| `MAX_EXTENSION` | 0 | `auction.ts` l. 14 | security, §A1 not shipped |
| `BID_SILENCE` | 60 s (1 min) | `auction.ts` l. 15 | security, §F3 countermeasure |
| `HIGH_BID_BPS` | 11,000 (110%) | `Auction.sol` l. 82 | specification, §+10% |
| `BURN_BPS` / `LP_BPS` | 3,000 / 7,000 | `Auction.sol` l. 93 (LP_BPS) / 96 (BURN_BPS) | tokenomics, §burned share |
| `SETTLE_REWARD_BPS` | 10 (0.1%) | `Auction.sol` l. 101 | security, §bot reward |

---

## 3. Summary table

| Constant | Value | Unit | Solidity type | Key argument |
|---|---|---|---|---|
| `EPOCH_DURATION` | 14,400 | seconds (4 h) | `immutable` | Binding upper bound, marginal gain +0.6% from lengthening |
| `PRIORITY_WINDOW` | 240 | seconds (4 min) | `immutable` | 1.67% of the epoch, repricing window of the elected manager |
| `GENESIS` | `block.timestamp` at deployment | unix | `immutable` | Read by `currentEpoch()`, also snapshotted on the Auction side |
| `MIN_FEE_NUM` | 1 | bp | `immutable` | Lower bound of the manager band |
| `NOMINAL_FEE_NUM` | 5 | bp | `immutable` | Default base fee, lazy reset each epoch |
| `MAX_FEE_NUM` | 50 | bp | `constant` | Absolute cap, override included |
| `PROTOCOL_FEE_BPS` | 1,000 | bp | `constant` | 10% to the treasury (uniform managed/unmanaged) |
| `AUCTION_WINDOW` | 900 | seconds (15 min) | `immutable` | 6.25% of the epoch, disjoint from the settle phase |
| `BID_SILENCE` | 60 | seconds | `immutable` | Target delay for the bot, NOT the guard (see F3) |
| `MAX_EXTENSION` | 0 | seconds | `immutable` | A1 soft close not shipped at I.3 |
| `MIN_OPENING_BID` | 10 × 10^18 | MRN wei (10 MRN) | `immutable` | Anti-empty-close, not anti-spam |
| `HIGH_BID_BPS` | 11,000 | bp / 10,000 | `constant` | Overbid +10% |
| `BURN_BPS` | 3,000 | bp / 10,000 | `constant` | 30% burned from proceeds |
| `LP_BPS` | 7,000 | bp / 10,000 | `constant` | 70% to the LPs, 69.93% net of the settle reward |
| `SETTLE_REWARD_BPS` | 10 | bp / 10,000 | `constant` | 0.1% of `lpAmount` to the settle bot (0.07% of proceeds) |
| `MINIMUM_LIQUIDITY` | 1,000 | shares | `constant` | First-depositor inflation protection, dead at `0x…dEaD` |

---

## 4. Recent changes and work in progress

**MRN target revised 2026-08-28**: moved from $0.10/MRN to $0.01/MRN, documented in a comment at `auction.ts` line 16. With `MIN_OPENING_BID` fixed at 10 MRN, the dollar floor of the opening bid is 10 MRN × $0.01/MRN = $0.10. The tokenomics section of the notebook has not yet been recalibrated to this new target; the thresholds at 1, 10 and 100 MRN remain defensible as a choice of unit as long as MRN has no price.

**Vickrey commit-reveal** (R7, see `Roadmap.md`): `Auction` is open ascending in the MVP. The move to Vickrey is post-certification defense, retained as the durable countermeasure to mempool frontrunning. No constant change is to be expected in the MVP.

**A1 soft close** (`MAX_EXTENSION`): set to 0 at I.3, never activated. The F3 countermeasure (`WindowStillOpen`) covers the integrity of settlement without needing an extension.

**RPC Step 5** (`useFeeRouting`): `scopeKey` keyed on the epoch + `staleTime: Infinity` to go from one read per minute to one read per mandate. 960 reads/mandate max at the AuctionBar's 15 s polling, against 240 s of `PRIORITY_WINDOW` on the contract side. The margin suffices to absorb an additional RPC round-trip in the worst case without ever racing against the repricing window.

**SafeERC20 + Math.ceilDiv** (G1, G2, 2026-08-26): no impact on the constants, but eight transfer call sites and two divisions of `addLiquidity` were refactored. The constant values remain those declared in the constructor.

**21M cap on the mocks**: keeps `ReserveOverflow` out of reach of the current basket, but it is NOT an invariant of the Pool, it is a property of today's basket: the `F8` guard was restored on the seeding branch precisely to close the implicit dependency on the mock's cap (audit F8).

**F7 audit** (low): `lastSetFeeEpoch` seeded to `type(uint32).max` in the constructor so as not to collide with epoch 0 (a sentinel outside the domain it guards).

**F6** (medium): the `setManager` seeding path is bounded to `currentEpoch() + 1` (`OwnerEpochTooFar(maxEpoch)`). Did not touch the constants.

---

## 5. Sentence to hold in the oral

> The 4 h epoch duration is the low end of an interval of which only one extremity is binding: the upper bound, because a manager at 25 bp captures zero flow and the pool goes dark during their tenure. The lower bound costs nothing, because auction N+1 is held while N trades. The minimum opening bid of 10 MRN is not an optimum either, it is a choice of unit as long as MRN has no price, whose function is to prevent an empty close when there is only one bidder. Both numbers are set by argument, not optimized by calculation.

---

## 6. Sources

- `contracts/Pool.sol`: declarations `EPOCH_DURATION`, `PRIORITY_WINDOW`, `NOMINAL_FEE_NUM`, `MIN_FEE_NUM`, `MAX_FEE_NUM`, `MINIMUM_LIQUIDITY`, and the constant `lastSetFeeEpoch` (F7 sentinel)
- `contracts/Auction.sol`: declarations `minOpeningBid`, `auctionWindow`, `bidSilence`, `HIGH_BID_BPS`, `BURN_BPS`, `LP_BPS`, `SETTLE_REWARD_BPS`, and the guards F1, F2, F3
- `ignition/modules/pool.ts`: `EPOCH_DURATION`, `PRIORITY_WINDOW`, `MIN_FEE_NUM`, `NOMINAL_FEE_NUM`, `TREASURY`
- `ignition/modules/auction.ts`: `AUCTION_WINDOW`, `MAX_EXTENSION`, `BID_SILENCE`, `MIN_OPENING_BID` (with comment `restated 2026-08-28`)
- Merion project notebook (RS6515): tokenomics arguments, auction specification, security audits F1 to F8
- `frontend/src/hooks/useFeeRouting.ts`: `scopeKey` epoch + `staleTime: Infinity`
