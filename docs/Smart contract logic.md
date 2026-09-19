# Contract logic: Merion v1

General architecture and the reasons behind the design choices, derived from the
comments of the five contracts and from the project notebook.
**Distinct** from [Auction principles](<Auction principles.md>) (auction
mechanism only) and from [Determination of constants](<Determining the constants.md>)
(figures and schedules). Here: the WHY of the choices, not the HOW of the figures.

---

## 1. General architecture

Five Solidity contracts, deployed on Base Sepolia, coupled by two mechanisms:
the Auction calls the Pool via `setManager`/`notifyRent` (wired), and MRN is
pulled in PULL mode against the approval set in the constructor.

**`Pool.sol`**: constant-product AMM over three assets, fee base adjustable per
epoch, ceiling on the reserves, LP rent streamed in MRN. Core of the
protocol.

**`Auction.sol`**: open ascending auction in MRN for nominating the next
mandate's manager. Sole entry point of `setManager` and of
`notifyRent` once deployed.

**`MRN.sol`**: native ERC-20, 100 M minted in the constructor, `ERC20Burnable`
since I.3 (without `burn`, no destruction of the 30% auction share).
No mint after construction: this is the best C4 defense to "who can
create MRN".

**`MockWrappedBTC.sol` × 3**: WBTC, cbBTC, LBTC, 8 decimals each, capped
at 21 M (one cap per mock, not shared, each wrapper being a claim on
the same Bitcoin). The cap closes the LP donation/inflation breach.

**`MrnFaucet.sol`**: reservoir pre-funded with 1 M MRN by `scripts/seed-faucet.ts`, `drip()` of 5,000 MRN, rate of 8 h per address. Demo and consultants, not production.

**Rationale:** Merion is a multi-wrapper BTC DEX on Base. The
differentiator is a single pairing, LBTC plus the auction, never the auction
alone, because an auction over three non-yield-bearing wrappers has nothing to
sell (no drift, no arbitrage right). The auction recaptures the LVR
that a flat curve would let leak, and it is the combination that creates
an economic object.

---

## 2. Architecture per contract

### 2.1 Pool

**Role:** constant-product AMM, n=3, homogeneous baskets. LPs mint ERC-20
shares by depositing the three assets proportionally; swap against fees;
burn shares to withdraw proportionally. LP rent arrives in MRN from
the Auction.

**Structuring choices:**

- **Constant product, not StableSwap.** The C1 to C8 criterion holds without
  StableSwap; the auction comes first (~5 d versus ~12 d). The roadmap
  target is `1:1:coefficient`, never `1:1:1`: a flat curve
  permanently misprices a yield-bearing asset.

- **EQUAL 1/1/1 targets since 22 Aug.** An asymmetry such as 45/45/10 was
  undone in a single transaction at 12.5% of TVL. The seed is not a
  parameter, it is an equilibrium point that the market imposes.

- **8 decimals hard-coded, asserted at deployment.** The three wrappers
  carry 8 on Base, the mocks too, and the contract requires equality
  (`InvalidTokenDecimals`). The latent defect was closed for free by
  the basket change of 23 Aug (tBTC excluded, its 18 decimals
  contradicted the hard-coding).

- **Single band `floor = 13`, `ceiling = 53`.** No six bounds per leg
  (ruled out at the SEVENTH PASS of 25 Aug). The non-vacuity criterion is
  verified by construction: `3 × 13 = 39 < 100 < 159 = 3 × 53`. The
  bounds are `constant`, not modifiable: corridor + setter is roadmap.

- **Fees: nominal 5 bp, cap 50 bp, directional surcharge ×2 outside the
  band.** The 5 bp is NOT a fallback, it is the protocol's actual price
  most of the time (mandates without a buyer). Sequence reversed on
  23 Aug: 4 bp → 2 bp → 5 bp, after finding that the 5 bp pool turns over 5×
  faster than the 2 bp one at 2.5× the price.

- **`setFee` not pausable.** The pause serves to prepare the restart;
  blocking the schedule would force `unpause → setFee → restart` and leave
  a window at the crisis rate. The current mandate's manager writes
  `feeNum` within the 240-second (4 min) priority window, once only.

- **Pull-only everywhere.** `claimManagerFees`, `claimProtocolFees`,
  `claimRent`: the protocol never pushes. The treasury is
  immutable, money never follows ownership.

- **Critical packings.** Reserves in one 32-byte slot (3 × 72 bits):
  -14,200 gas on the swap path. `feeNum + lastSetFeeEpoch` in one slot:
  1 SSTORE at the epoch change instead of 2. Fee read via
  lazy reset, no epoch write.

**Discarded alternatives:**

- StableSwap NG (sorted by default, deferred to phase 2): blocks the
  sequencing, unblocks no criterion.
- Two-sided dynamic pricing (surcharge + rebate, ruling 24 Aug): the
  SEVENTH PASS of 25 Aug removed the rebate; the surcharge that
  protects LPs remains. Rebate → roadmap R3 bis.
- Pause on `removeLiquidity`: discarded to preserve the exit during
  a bank run (proportional by construction, ratio-neutral).
- Bands modifiable by the owner: discarded because "a mutability that does
  not exist in the contract cannot be questioned".

### 2.2 Auction

**Role:** open ascending auction in MRN for nominating the next mandate's
manager. 4 h period, 15 min auction window (≤ 7% of the mandate). The winner
becomes manager: they set the swap schedule for their epoch and collect the manager
share (90% of the base).

**Structuring choices:**

- **`placeBid` updates the tracking, `setManager` is called in
  `_settle()`.** The office is taken by the passage of time; the
  nomination is fixed by the LAST bidder. The earlier design
  nominated the first: a hostile actor placed the minimum bid and blocked
  the auction. The header comment (point 3) holds the full
  justification.

- **Refunds credited, never pushed (R2).** A contract bidder
  that reverts on receipt would freeze every higher bid: this is
  the cheapest attack on the mechanism. Pull-only via
  `withdrawRefund`, strict CEI.

- **Reset by comparison with `currentEpoch() + 1`.** Captures
  the previous winner in `pendingEpoch` / `pendingAmount` /
  `pendingBidder` BEFORE resetting to zero. Refunds, for their part, persist
  (a former bidder can always pull).

- **MRN pull to the Pool (M2).** The Auction pre-approves the Pool in the
  constructor; the Pool pulls in `notifyRent`. Without approval,
  `safeTransferFrom` reverts and the whole transaction is rolled back. This is
  the loud failure, preferable to a silent over-declaration.

- **`HIGH_BID_BPS = 11000`** (not `1100` as in the I.3 brief, which
  was a typo). `11000 / 10000 = 1.10 = 110%`, i.e. a +10% increase.
  Test 19 pins this value exactly.

- **SPLIT: 69.93 / 30 / 0.07.** `SettleRewardBps = 10` debits 0.1%
  of the LP share to the caller of `settle()`. No treasury share on the
  auction proceeds (R6 explicit): `BURN_BPS = 3000` over `SPLIT_DEN
  = 10000`.

**Discarded alternatives:**

- Soft close A1: `maxExtension = 0` at I.3, reserved field unused (no
  soft-close logic implemented in `placeBid`). A1 = substitution, not rewrite.
- Gate A4 (silence on `bidSilence`): `bidSilence` remains a scheduling
  signal for the bot, not an on-chain guard. The auction window
  is not closed at `closesAt() - bidSilence` at I.3.
- Vickrey commit-reveal: roadmap target. MVP = open ascending to
  meet the deadline.

### 2.3 MRN

**Role:** mandatory native token (final project spec). Currency of bids,
of the auction, and of LP rent payment. Burn-only after construction.

**Structuring choices:**

- **100 M minted in the constructor.** No mint after deployment:
  this is the simplest C4 answer to "who can create MRN".
  Issuance is a release schedule from the pre-minted reserve, not
  inflation.
- **`ERC20Burnable` since I.3.** Without `burn`, no destruction of
  the 30% share: a transfer to 0x...dEaD does not reduce
  `totalSupply`. Migration accepted: new deterministic
  addresses, the Ignition module `mrn.ts` remains functional.
- **18 decimals (ERC-20 standard).** Consistent with the auction
  parameters (`MIN_OPENING_BID = 10e18`, etc.).

### 2.4 MockWrappedBTC (× 3)

**Role:** WBTC, cbBTC, LBTC in the test environment. 8 decimals,
`ERC20Capped` at 21 M per mock. Standard `mint`, `transfer`,
`transferFrom` (no `burn`).

**Structuring choices:**

- **Cap at 21 M per mock, not shared.** A registry across three
  independent contracts would be extra coupling for no
  gain. Each wrapper is a claim on the same Bitcoin, and a
  shared cap would require off-chain coordination.
- **The cap closes the donation attack.** Without a cap, a freely
  minting mock contradicts what every jury knows about Bitcoin; with the cap,
  the invariant "three mocks at 21 M = 2.1e15 ≪ uint72.max = 4.7e21"
  turns the `ReserveOverflow` guards from a live path into a proven
  invariant.

### 2.5 MrnFaucet

**Role:** pre-funded reservoir for the certification defense demo and for
consultants. No mint, no inflation.

**Structuring choices:**

- **Pre-allocated at deployment, not `mint()`.** The owner transfers 1 M
  MRN from their balance via `scripts/seed-faucet.ts`. The supply remains that
  credited to the MRN deployer. Rationale: the early-blockchain BTC faucets:
  a pre-funded reservoir, not a creation of money.
- **No `dripTo()`.** No whitelist of jurors. The per-address rate limit
  prevents a single actor from draining the faucet.
- **Calibrated for the demo.** Not for production.

---

## 3. Cross-cutting choices

### 3.1 Decimals

8 decimals hard-coded, asserted at deployment. The latent defect (tBTC
at 18) was closed for free by the exclusion of tBTC. The mocks
match, the suite cannot catch a silent divergence.

### 3.2 Fees

- **Nominal 5 bp**: 3.94% turnover/day on the TriBitcoin comparable
  (StableSwap, 5 bp, $680k), a reference measured twice
  (19 Aug, 23 Aug).
- **Cap 50 bp**: maximum taker fee. Manager base = `MAX_FEE_NUM /
  UNBALANCE_FACTOR = 25`.
- **Floor 1 bp**: set on 23 Aug, not 0. Argument: a manager at 0
  removes their own safeguard (they price 0 on their own arbitrage). The
  bound is on the manager's downward range, not a free
  anti-routing measure.
- **Surcharge ×2** outside the band in the aggravating direction. Goes into the
  reserves, never to the manager (otherwise they profit from the imbalance
  they price).
- **10% protocol** in both regimes (named manager OR none). Closes
  the hole that a 100% manager split would open (the treasury would be
  funded only in the epochs where the mechanism fails). Grid: Aave v3
  10-35%, Curve 50%, Balancer v2 50%, Uniswap 16.7%.

### 3.3 Bands (reserves)

- **Single pair `floor = 13`, `ceiling = 53`.** Strict ratio: `r * 100
  < ceiling * sum` and `r * 100 > floor * sum`. Loop unrolled over 3
  indices × 2 directions (6 `require`), fixed pattern with no drift risk.
- **Not modifiable.** Bands ship as `constant`. Corridor + setter
  ruled roadmap at the SEVENTH PASS of 25 Aug.
- **Justification by construction:** `3 × 13 = 39 < 100` (non-empty
  set), `3 × 53 = 159 > 100` (target reachable). No runtime
  check.

### 3.4 Mandate

- **4 h tenure**: a compromise between "how long a hostile actor holds
  the schedule" (ceiling) and "auction window ≤ 7% of the mandate" (operational
  floor at 15 min). Neither 2 h nor 8 h holds on both sides.
- **15 min auction window.** The argument is two-sided: from the
  top, it bounds the tenure; from the bottom, it has its own operational floor
  and does not shrink with the tenure.
- **240 s (4 min) priority window** for `setFee`. Exclusive to `setFee`,
  no swap exclusivity.

### 3.5 Auction proceeds

- **30% burned, 70% LP** (`BURN_BPS = 3000`), i.e. 69.93% net once
  the settle reward is deducted. No treasury share on the proceeds
  (R6 explicit).
- **Settle reward 0.1%** (`SETTLE_REWARD_BPS = 10`) to the caller of
  `settle()`, deducted from the LP share (0.07% of total proceeds). Closes
  the weak incentive without which the mandate could remain pending.

### 3.6 LP rent

- **The LP share (69.93% of proceeds, 70% minus the settle reward)**
  arrives at the Pool via `notifyRent`. The Pool streams it linearly over
  `EPOCH_DURATION` from each notify, via `accPerShare` (scale
  1e18, per-address debt, lazy update).
- **Case `supply == MINIMUM_LIQUIDITY`** (first mandate, dead shares
  only): the rent accumulates in `rentLeftOver`, distributed to the
  first live LP. Never recoverable by an admin. Deferred value,
  not lost.

### 3.7 AMM protects LPs

Central rule: LPs are NEVER docked to pay for an
am-AMM mechanism. The directional surcharge goes to the reserves, the
manager does not touch the surcharge, the rebate (ruling 24 Aug) was
removed at the SEVENTH PASS. The bands are circuit breakers (fee = tax,
not limit), deliberately: a fee capped at 50 bp cannot deter
a 30% dislocation, so the bands remain what they are.

---

## 4. Invariants and security

**Eight Foundry invariants: seven on the Pool, one on the Auction, including two
vacuity guards. Proven by handler + targeted tests + mutation tests.**

### 4.1 The eight invariants

Numbering and names aligned with [Tests](Tests.md).

1. **`reservesNeverExceedBalances`**: the pool's ERC-20 balance always covers the declared reserve.
2. **`reservesTrackBalancesExactly`**: strong form, `reserves[i] + protocolFeesOwed[i] + Σ feesOwed[m][i] == balanceOf(pool, i)`.
3. **`shareValueNeverDecreases`**: the unit value of an LP share never falls.
4. **`addLiquidityDeliversAllThreeLegs`**: each reserve grows by at least one unit on every deposit (`Math.ceilDiv`).
5. **`bandsAlwaysRespected`**: for every leg, `floor × sum < reserve_i × 100 < ceiling × sum`, i.e. a ratio strictly between 13% and 53%.
6. **`campaignDidSomething`**: per-call vacuity guard (100 calls → pool seeded).
7. **`managerPathWasExercised`**: per-path vacuity guard (at least one swap under a manager).
8. **`mrnCoversObligations`** (Auction): `mrn.balanceOf(auction) == Σ refunds + pendingAmount + highBid + deadMrn` at all times. Handler on `placeBid` / `settle` / `withdrawRefund` / `warp`, six targeted tests, backed by a mutation test (guard removed → the invariant fails, and it alone).

### 4.2 Complementary guarantees (outside the invariant campaign)

Proven by constructor guards, targeted tests and fuzz, not by the handler:

- **Fee conservation**: `Σ feesOwed + Σ protocolFeesOwed` holds equality against the `Σ amountIn` taken per swap; each withdrawal resets to zero BEFORE the transfer (strict CEI). Verified in `Pool.feeSplit.t.sol`.
- **Token decimals**: `decimals(token) == 8`, guard at the END of the constructor (3 × `require InvalidTokenDecimals`), after the zero-address guards (`InvalidTokenAddress`), duplicate guards (`DuplicateToken`) and MRN guards (`InvalidMrn`).
- **`feeNum` bounded**: `MIN_FEE_NUM <= feeNum <= MAX_FEE_NUM / UNBALANCE_FACTOR`, `FeeOutOfBand` guard at `setFee`, constructor guards `FeeTooHigh` / `EmptyFeeBand`.
- **No reserve overflow**: `reserves[i] <= uint72.max` on every write; the mocks' cap (2.1e15 ≪ uint72.max 4.7e21) makes the runtime guard unreachable in the current basket.
- **Pull-only**: no unsolicited outgoing `transfer`, strict CEI on all withdrawals; the `claimable` view returns to the wei what `claimRent` transfers.

### 4.3 C4 defense surface

- **LP donation / inflation**: 21 M cap per mock + band loop.
- **Reentrancy on swap/withdraw**: OZ `ReentrancyGuard`, the
  add-liquidity path is locked by AUDIT F4 (separate test
  `Pool.reentrancy.test.ts`).
- **Auction manipulation**: push to a contract that reverts closed
  by R2 (refunds credited, never pushed, since a hostile recipient
  would otherwise freeze every higher bid); single-block flash loan blocked
  by the mechanism itself (the bid is in MRN, not BTC, the flash loan has
  nothing to lend).
- **Rent distortion**: notification in PULL mode (the Auction pre-approves,
  the Pool pulls), strict CEI.
- **Real depeg cascade**: the bands and the breaker protect;
  the auction does not repair, nor does the AMM (the pool would drain toward the
  dead wrapper with no oracle to stop it).
- **Centralization**: the owner only does `pause`/`unpause`. They cannot
  move the fee, touch the reserves, move a band, or
  redirect the protocol share (immutable treasury). The auction is
  wired one-shot (`setAuction` accepts a non-zero address and refuses
  any second one); a wrong wiring degrades to the nominal fee, never
  to catastrophe.

---

## 5. Deferred choices (roadmap)

- **Newton D/y solver (StableSwap).** A flat curve permanently misprices
  LBTC; Newton brings `amountOut` back to `reserveOut` through a different
  rounding, hence the `InsufficientReserve` guards that
  are unreachable in constant product but live in StableSwap.
  Source of the coefficient: an oracle kills the positioning, a
  hardcoded rate is guessed and wrong in the dangerous direction if Babylon
  falters, the auction itself is the worst source (the pool consuming
  a price it fabricates). **The bid can NEVER be the rate**:
  bids in MRN, a measure of expected fee revenue, not of the LBTC/BTC ratio.

- **Uniswap v4 hook.** Real distribution is a hook, not a standalone
  pool: this is what Bunni v2 did. Honest oral line.

- **Vickrey commit-reveal.** Roadmap target to replace the open
  ascending format. Bond-slash condition still to be designed (objective, readable
  from the pool state, "behavioral verification" cannot be coded).

- **BTC settlement instead of MRN.** Design target: LPs paid in BTC,
  LBTC depositors overweighted. MVP payout in MRN postpones the question
  of the token's role (who pays the yield?) rather than answering it.
  Resolution principle: demand must come from forced buyers
  motivated by profit (auction side), hence burn-to-bid or
  lock-to-bid plus a buyback floor funded in BTC.

- **Bands corridor + setter.** The lever that keeps "targets follow the
  market" true past deployment. Bands remain
  `constant` until the corridor is shipped.

- **Dynamic fee rebate (R3 bis).** Removed from the MVP at the SEVENTH PASS of
  25 Aug. Reason: "rebate's motive is ordinary composition drift,
  never the depeg". The half that protected LPs (surcharge ×2
  outside the band) remains; the half that rewarded a counterparty
  (rebate) goes.

- **Soft close (A1) + silence gate (A4).** `maxExtension = 0` at I.3 (reserved
  field unused), `bidSilence = 60 s` at I.3 but with no on-chain guard
  (it is a bot scheduling signal).

- **Manager swap exclusivity.** Removed on 25 Aug (priorityBlock
  deleted). Remains the oral answer to "why not just a
  dynamic fee". Roadmap.

- **Cold start.** Four levers under the 21 M cap, all roadmap:
  per-leg weighted issuance, bounded launch allocation (number
  + end date, otherwise the bribe trap), negotiated allocation to the
  seven named LBTC holders, nothing (v1 choice). The bridge argument is
  downgraded: the real question is "can one outbid what
  the LBTC already on Base is doing", not "can we get
  anyone to bridge".

- **Peg manipulation (C4).** Defenses = partial movement toward the
  clearing price, per-round size caps, cumulative deviation cap,
  breaker on cumulative deviation. Test: manipulating must always cost
  more than what it unlocks.

- **Depeg-DOWN (Babylon fails).** Bands + breaker, never the auction.

---

*End. Sources: comments of the five contracts, Merion project notebook. See also [Auction principles](<Auction principles.md>), [Determination of constants](<Determining the constants.md>), [Tests](Tests.md).*
