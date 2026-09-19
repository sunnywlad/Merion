# Merion: Post-Phase 2 Roadmap

**Status**: Merion v1 documentation, frozen at 2026-08-30. Roadmap consolidated from the project notebook and the end-of-phase review. The items listed here are **out of MVP scope** and **out of scope for the certification defense** (2026-09-02): none is built before the defense. Each deferral carries its reason, which makes it the oral defense; without that reason, the roadmap would read as a list of oversights, which it is not.

---

## 1. Scope

**Phase 1 closed on 2026-08-16**: constant-product DEX shipped, working TypeScript suite, Foundry tests green, `Merion-demo` showcase online, Base Sepolia deployment verified. **Phase 2 closed on 2026-08-30**: composition bands, pause, 1/1/1 basket on cbBTC/LBTC/WBTC (tBTC dropped 2026-08-23), nominal pricing at 5 bp, fuzz layer and 8 Foundry invariants, R5 perf workstream and R6 RPC workstream shipped (R6 RPC committed 2026-08-30 ~01:00, commit `9a26342` RPC Etape 5).

**This document covers what remains after phase 2**: mechanism (StableSwap, asymptotic fee, indexed bounds), integration (v4 hook, aggregators), governance (multisig → timelock → token), token (airdrop, Aerodrome pool, staking), business (B2B, audits C1/C2/C4/C6). Each item says what it unblocks and why it waits.

---

## 2. Mechanism

### 2.1 StableSwap Newton (R3): blocked by R2

**What**: Newton invariant with `A` as a dial, 1:1:coefficient pricing (the third leg is productive LBTC, it does not revert to 1).

**Why not earlier**: blocked on the source of the LBTC coefficient (R2). Three candidates (oracle, hard-coded rate, the auction itself) each fail in a distinct direction:
- **Oracle**: breaks the "oracle-free" positioning.
- **Hard-coded rate**: honest but guessed, wrong in the wrong direction if Babylon weakens. Lombard publishes a trailing 14-day figure between 0.5% and 1%/year; a complete Babylon halt for 6 months would shift LBTC by 0.25% to 0.5%, bounded by the LBTC composition band.
- **Auction as source**: the worst of the three, the pool would consume a price it manufactured itself, and the epoch manager could trade against their own rate from a second address.

**What it unblocks**: depth at parity (positioning), and a less visible effect: a high `A` brings Merion closer to the turnover regime of concentrated pools rather than spread pools. Decimalization (R1) is the only unblocked half; closed on 2026-08-23 by the switch to WBTC (all three legs carry 8 decimals on Base).

**Open question**: behavior if the Newton iteration has not converged within its bound: revert or fall back on the last estimate. Separate question: a high `A` no longer resists imbalance, so the bands become **more** necessary after R3, not less (Balancer ships breakers on its stable pools, not on its volatile ones).

### 2.2 Off-parity asymptotic fee (R3 bis): blocks the removal of the bands

**What**: a fee that grows continuously with the distance from parity and diverges at the bound, replacing the binary `×2` surcharge beyond the 2% deadband.

**Why not earlier**: blocked by R3, which is blocked by R2. StableSwap provides the measure for free (`D` already computed, deviation readable as `x_i / (D/n)`).

**Precedent**: TriBitcoin applies a smooth `×10` up to 50 bp: smooth, not asymptotic. Nobody ships a truly asymptotic fee on a stable curve, so there is no production precedent to cite.

**What it unblocks**: the **removal of the bands**. A fee capped at `MAX_FEE_NUM = 50` bp does not deter a 30% dislocation, so the bands survive the MVP surcharge and TriBitcoin's. A diverging fee IS the wall, expressed in price rather than in a revert. The band becomes a tariff, not a suppression.

**Four traps to recognize in the oral**:
1. Asymptote under a 50 bp cap: two adversaries, two levers: the cap protects against the manager, the asymptote against imbalance.
2. Manager writes 0, asymptote included: form `max(base, asymptote(state))`. `MIN_FEE_NUM = 1` closes half of the trap, the manager can still divide the tariff by five.
3. An uncapped fee always produces a revert via `ZeroOutput`: the wall changes language (continuous approach), it is not removed.
4. The wall is not at a single point: it depends on the ticket size, small corrections are refused before large ones near the bound. Honest acceptance, not a fix.

### 2.3 TVL-indexed bounds and floors (R4): reinforces the grid

**What**: bounds expressed as a fraction of the TVL rather than as fixed values.

**Why not earlier**: dropped from the MVP on 2026-08-19, mentioned in the notebook, decided later.

**Argument to carry**: between a seed pool and a mature pool, the same percentages do not describe the same risk, because the external depth available does not move with them. Successive figures: 50 M → 1-5 M → 1-3 M → 300 k-2 M → 300 k-8.3 M → 300 k-58 M, a movement tied both to the measurements and to a change in the definition of "mobilizable" (2026-08-24). The range widens over two and a half orders of magnitude, which makes TVL indexing the only form that holds over the band the project claims.

### 2.4 Update of the 81.7/18.3 pair (R5): depends on R4

**What**: recalibrate the relative scarcity key WBTC+cbBTC / LBTC when the market moves.

**Why not earlier**: depends on the **nature** of the bounds, settled at R4. The bands shipped as v1 `constant` (`floor=13`, `ceiling=53` hard-coded at deployment) imply that the corridor+limits setter is itself roadmap; R5 therefore waits for the bands to become mutable, which is precisely R4.

### 2.5 Auction proceeds paid in BTC, LBTC depositors overweighted (R6)

**What**: replace the MVP payment in MRN with a payment in BTC, with overweighting for LBTC depositors.

**Why not earlier**: requires unbalanced deposits and non-fungible LP positions (Uniswap v3 or Curve type), the only path that makes an LBTC depositor identifiable. Today `addLiquidity` pulls the three tokens at the reserve ratio and the LP token is a fungible, transferable ERC-20, so the composition of the deposit is recorded nowhere.

**What it unblocks**: the compensation tension between the three legs, resolved rather than postponed. This is the **target design**; the MVP payment in MRN is a simplification for the shipped version, and the two must never be confused in a document read by a jury.

---

## 3. Integration

### 3.1 Auction: Vickrey commit-reveal with bond (R7)

**What**: replace the open ascending auction with a sealed second-price commit-reveal with a security deposit and an objective forfeiture condition.

**Why not earlier**: the forfeiture condition is "non-revelation" (readable directly in the contract state, without an oracle and without human judgment). A "behavioral verification" cannot be coded.

**What it unblocks**: resistance to sniping and copy-bidding in the public mempool. **Do not defend Vickrey by strategy-proofness**: the truthful auction is dominant at second price under independent private values, and a tenure is a common-value good, so bidders protect themselves against the winner's curse. The arguments that hold are on-chain: a commit issued long before the reveal is a free option, plus the capital locked between the two phases.

### 3.2 Uniswap v4 hook rather than a standalone pool (R8)

**What**: redeploy Merion as a v4 hook, not as a standalone pool.

**Why not earlier**: a full integration workstream, outside the certification budget.

**What it unblocks**: v4 routing and **every aggregator that already reads v4**, without integration paperwork. This is what Bunni v2 did with its own am-AMM. **Highest-leverage item on the list.**

### 3.3 B2B aggregators (long path, if R8 stays roadmap)

Targets: 1inch, 0x, Odos, KyberSwap, OpenOcean on Base. Shared prerequisites, in order:
- Verified contract.
- On-chain quote (`get_dy`, planned at step 8e).
- Factory or registry to make pools enumerable without a hard-coded address.
- Real TVL of several hundred thousand.
- Audit for the largest ones.

Then a partner form or a GitHub issue, then someone writes the adapter.

---

## 4. Governance

Progression in three stages, in this order:
1. **3-of-5 team multisig with public signers**: the demo ships a 1-of-1 Safe, and the oral says so.
2. **24 to 48 hour timelock in front of the Safe**: what protects the user is not the number of signers, it is the timelock.
3. **Token governance**: powers transferred to the token, which finally gives MRN its governance use.

---

## 5. Token and launch

- **Allocation of the 100 M MRN**: open, deferred to the notebook writing. Nothing is written anywhere today, and several launch proposals below cannot be quantified without it. Blocks no code, so it waits, but the notebook cannot be finished without it.
- **Scheduled emission from the pre-minted reserve**: vesting on one side, cold-start incentives on the other. Vocabulary: the supply is fixed at 100 M and the token has **no mint function**, so this is a release schedule, never a mint. This absence is also the best possible answer to C4 on "who can create MRN".
- **Launch airdrop**: to LBTC holders, active Curve LPs, the Babylon community. Frame: it seeds **distribution and community**, not auction demand, these populations being holders and not arbitrage bots.
- **MRN/cbBTC pool on Aerodrome with incentives**: the real answer to "where does a bidder get MRN", and one that retires the faucet, which has no place beyond the testnet. Requires seed liquidity, hence the allocation question.
- **Staking with LP boost, 1.1× to 1.5× on organic LP revenue**: kept out of the MVP for two reasons held together: ~2 weeks of work for a non-critical benefit, and a real risk of legal requalification of the token. Its place is R2-R3, as a relay when mining emissions decline.
- **Burn-to-bid or lock-to-bid, and a buyback floor**.

---

## 6. Audits and post-defense certification

**Three post-defense certification workstreams = C6, C8, C1**: out-of-defense deliverables to consolidate in a dedicated pass. (1) **C6** fuzz layer + 8 Solidity Foundry invariants, shipped at the end of August. (2) **C8** verification of the contracts on Basescan (Base Sepolia), out of CI on principle. (3) **C1** specification README (requirements document + table of known attacks): the attack grid exists in substance in the guards already shipped, but was not assembled into a readable table, identified as missing **after** the close of phase 1. The material had existed for a long time, the deliverable had not. **A method error, not a scope error.**

**Three premises of the plan fell when measured**: lesson for future items: verify the premise of an item before working on it. A plan written two days ago is not a source of truth about today's code.

---

## 7. Deferred items (with reason)

| Item | Reason for deferral |
|---|---|
| Vickrey commit-reveal + bond (R7) | Forfeiture condition to be designed outside the MVP. |
| Uniswap v4 hook (R8) | Full integration workstream, outside the certification budget. |
| First-block exclusion (`priorityBlock`) | Dropped at SEVENTH PASS 2026-08-25, oral answer alone retained. |
| Directional rebate (rebate tiers 3) | Dropped at SEVENTH PASS 2026-08-25, rationale = ordinary composition drift, never the depeg. |
| Post-defense monitoring | Outside phase 2, to be scheduled after 2026-09-02. |
| Multi-chain redesign | Follow-up (exit 2 of the economic model), not a rival to the single-chain thesis. |
| 100 M MRN reallocations | Written nowhere, awaiting notebook-writing time. |

---

## 8. Locked decisions (do not relitigate)

- **Basket**: WBTC + cbBTC (non-productive, ~1:1) + LBTC (productive, drifts), **equal 1/1/1** targets. tBTC dropped 2026-08-23 (silent decimals default, plus TVL ceiling). `Pool.sol` indices 0=WBTC, 1=cbBTC, 2=LBTC.
- **Decimals**: 8 on the three legs on Base. Constructor guard `IERC20Metadata(token).decimals() == 8` (Pool.sol:373-375).
- **Nominal fee**: 5 bp (`NOMINAL_FEE_NUM = 5` over `FEE_DEN = 10000`). Argument reversed 2026-08-23 on internal data: the 5 bp venue (TriBitcoin) turns over 3.94%/day, the 2 bp one (Aerodrome CL1) 0.74%/day, 5× faster at more than double the price. Price is not what captures flow in this segment.
- **Fee cap**: `MAX_FEE_NUM = 50` (50 bp), floor `MIN_FEE_NUM = 1` (1 bp, raised off 0 on 2026-08-23). Manager cap = 25 bp derived (`MAX_FEE_NUM / UNBALANCE_FACTOR`).
- **Mandate**: 4 h (`EPOCH_DURATION = 14400`), auction window 15 min (`AUCTION_WINDOW = 900`).
- **Priority window**: 240 s / 4 min (`PRIORITY_WINDOW = 240`), repricing window of the elected manager, 60× shorter than the epoch. Raised from 12 s to 4 min to give the manager time to set their override despite sequencer variance.
- **Bands**: `constant floor=13, ceiling=53` (Pool.sol:53, 56). Corridor + setter roadmap (R4). Bounded by construction: max sum of floors = 39 (<100), min sum of ceilings = 159 (>100), set of permitted states non-empty.
- **Bid token**: MRN, supply 100 M, **no mint function**, release schedule from a pre-minted reserve. Minimum bid 10 MRN (`MIN_OPENING_BID = 10 × 10^18`, MRN target $0.01).
- **TVL band**: $300k to $58M (five tiers, only $300k ever asserted; $1M conditional on 7 named LBTC holders, $8.3M the uncommitted LBTC, $35.6M Derive bridge-vault addition, $58M the arithmetic ceiling). **Name the qualified tier before citing a figure.**
- **Positioning**: "LBTC plus the auction, never the auction alone". Order of exposure: assets first, mechanism second. Mechanism = **am-AMM** (Adams & Moallemi 2024, arXiv 2403.03367), already shipped in **Bunni v2**. Say "recent, not widespread", never "novel".
- **Oracle-free reading**: the pool prices from its reserves and never consumes the revealed price; the auction recaptures LVR. **Never say "the auction IS the oracle".**
- **Owner's power guard**: it pauses swaps and deposits, and that is all: it cannot move the fee, touch the reserves, move a band, or redirect the protocol share (immutable treasury).
- **Pause**: `whenNotPaused` on `swap` and `addLiquidity`, **nothing on `removeLiquidity`**. Proportional withdrawals change the SIZE of the pool, never its COMPOSITION: the remaining LPs are not harmed by those who exit. This is what makes "withdrawals always open, even when paused" tenable.
- **C6 audit**: >80% measured coverage, already cleared at 98.73% lines / 98.46% statements on Pool and 97.78% / 97.85% on Auction (measured 2026-08-31).

---

## 9. Success indicators and priority criteria

**Post-defense success indicators**:
- **Cold start**: resolve the four levers (leg-weighted emission, bounded launch allocation, negotiated allocation to the 7 named holders, emit nothing); the notebook chose the last for v1. An epoch without a manager banks nothing for the next: the nominal fee lets any arbitrageur through, so the drift leaks outward for free. A series of epochs without a bidder is the protocol's costliest regime.
- **Distribution**: v4 hook live, OR effective integration of 1inch/0x/Odos/KyberSwap/OpenOcean (long path, conditional on R8).
- **Tokenomics**: MRN has a **structural buyer who loses money by not holding it**: the internal definition of the value of a utility token.
- **Governance**: named 3/5 multisig, 48 h timelock in place, with no token governance stage until MRN has sufficient distribution.
- **Economic viability**: reach the first rung of the 5-layer ladder (self-sufficiency at ~$20M TVL). v1 is below the first rung, **by design** (exit 3 of 2026-08-24).

**Priority criteria** (post-defense execution order):
1. **R2**: settle the source of the LBTC coefficient. Without R2, R3 does not ship, and neither does R3 bis.
2. **R3 + R3 bis**: StableSwap + asymptotic fee. Removes the bands, unblocks depth at parity.
3. **R6**: BTC payment + non-fungible LPs. Resolves LBTC compensation, closes the tokenomics.
4. **R8**: Uniswap v4 hook. Highest distribution leverage.
5. **R7**: Vickrey + bond. After R2-R3, when the mechanism is stable.
6. **R4 + R5**: TVL-indexed bounds + dynamic scarcity key. Reinforce the grid, depend on the measured tiers.
7. **3-stage governance**: parallelizable with everything else.
8. **Token launch**: airdrop, Aerodrome pool, staking. Depends on the 100 M allocation.

**Review criteria** for any future item:
- An economic fact deserves a test, not just an assertion (3 encounters: TOL_DEN, MIN_FEE_BPS, decimals).
- For any economic constant, look at what the 3 largest protocols do before choosing.
- A basket change must reopen every verification script, not just rerun the old ones.
- Verify the premise of an item before working on it; three premises fell when measured.
