# Security review: Pool.sol / Auction.sol / MRN.sol

Internal review, line-by-line reading of the three production contracts
(`backend/contracts/`, Solidity 0.8.36, OpenZeppelin ^5.6.1, `viaIR`).
The mocks (`MockReentrantBTC`, `MockMisbehavingBTC`) and `MrnFaucet` are out of
scope of the analysis, but the suites that use them are referenced in
§6.

Contents: §1 overview · §2-4 per-contract analysis · §5 findings ·
**§6 tested invariants (Foundry)** · **§7 attack scripts**.

Legend: ✅ covered · ⚠️ covered but residual risk accepted · ➖ not applicable.

## 1. Overview

| Vulnerability | Pool | Auction | MRN |
|---|---|---|---|
| Reentrancy | ✅ | ⚠️ | ➖ |
| Oracle manipulation | ➖ | ➖ | ➖ |
| Front-running | ⚠️ | ⚠️ | ➖ |
| Timestamp dependence | ⚠️ | ⚠️ | ➖ |
| Rounding | ✅ | ✅ | ➖ |
| DoS / griefing | ✅ | ✅ | ➖ |
| Force feeding | ✅ | ✅ | ➖ |
| Donation attack | ✅ | ✅ | ➖ |
| send / transfer / call | ✅ | ✅ | ➖ |
| tx.origin | ✅ | ✅ | ✅ |

None of the three contracts is upgradeable, none has a proxy, none
exposes `selfdestruct`, `delegatecall`, `assembly`, `block.number`,
`blockhash` or a source of randomness. Verified by exhaustive search over the
three files: **zero occurrences** of `tx.origin`, `.transfer(`, `.send(`,
`.call(`, `.call{`, `delegatecall`, `selfdestruct`, `block.number`.

## 2. Pool.sol

### Reentrancy: ✅
- `ReentrancyGuard` (OZ) + `nonReentrant` on the three entry points that
  move funds: `addLiquidity` (line 630), `removeLiquidity` (line 701),
  `swap` (line 740). This is fix **F4**: the three functions write
  the reserves before their transfers, so a basket token equipped with a hook
  could have re-entered on a "credited but not yet funded" state.
  The lock is shared, so it also covers cross-function reentrancy
  (e.g. `swap` → `removeLiquidity`).
- The three withdrawal functions (`claimManagerFees` line 795,
  `claimProtocolFees` line 808, `claimRent` line 954) do not have the modifier and
  do not need it: they are **pull-only, strict CEI** withdrawals, the
  ledger is zeroed before the transfer. A reentrancy into
  `claimRent` rereads `rentDebt`, already recalibrated (line 962), and `rentPending` at zero,
  hence `owed == 0` → `ZeroRentOwed`.
- `notifyRent` (line 930) is not locked but is restricted to the Auction
  (line 931) and writes all of its state before the final `safeTransferFrom` (line 946).
- The ERC20 `_update` hook (line 879) calls `_updateRent()`: during an
  `addLiquidity`/`removeLiquidity`, a reentrancy from this hook falls
  back on the lock already taken.

### Oracle: ➖
No external price read. The price comes from the internal reserves
(`_getAmountOut`, line 536) and the value of an LP share is computed on the internal
reserves + `totalSupply()`, never on `balanceOf`. There is therefore
nothing to manipulate from the outside (cf. § donation).

### Front-running: ⚠️
- `swap`: `_minOut` (line 774) + 13%/53% bands (lines 767-772) + fees capped
  at 0.5%. A sandwich remains possible, which is inherent to any AMM, but the
  bands bound the impact of a swap far more strictly than a bare `x·y=k`.
- `addLiquidity`: `_minShares` guard (lines 651/662).
- `removeLiquidity`: per-leg `_minOut[3]` guard (line 708).
- `setFee`: restricted to the manager of the epoch, once only, within a
  240 s window: no exploitable front-running attack surface.

### Timestamp: ⚠️
`currentEpoch()` (line 433), the priority window (line 572) and the rent stream
(line 942) derive from `block.timestamp`. On Base, the sequencer sets
the timestamp with a few seconds of latitude: at worst, a mandate is
lost (and refunded, cf. Auction) or a `setFee` is pushed back by one epoch.
No theft possible, no dependence on a source that is cheap to manipulate.

### Rounding: ✅ (all in favour of the pool)
| Computation | Line | Direction |
|---|---|---|
| fee `Math.ceilDiv` | 746 | rounded **up** → pool |
| `amountOut = dx'·r_out/(dx'+r_in)` | 537 | rounded **down** → pool |
| deposit legs `Math.ceilDiv` | 664-666 | **up** → pool |
| `mintedShares` | 660 | **down** → pool |
| `amountsOut[i]` (withdrawal) | 707 | **down** → pool |
| `baseAmount`, `protocolCut` | 753-754 | **down**, the dust goes to the manager or stays in reserve |
| rent `dt·rentRate/supply` | 830 | truncated, the dust stays in the contract |

`rentDebt` is recalibrated unconditionally after payment (line 962): the
truncation can neither freeze a balance nor credit it twice.

Exact solvency: `contract_balance = Σreserves + ΣfeesOwed +
ΣprotocolFeesOwed`, because `amountInToReserves + managerCut + protocolCut ==
_amount` (line 757). No drift, no deficit possible.

### DoS: ✅
- No unbounded loop: every `for` is `i < 3`.
- `pause()` closes only `addLiquidity` and `swap`; exits
  (`removeLiquidity`), `claimRent` and the two fee withdrawals remain
  open: a pause cannot lock funds in.
- The reserve of the output token can never be drained: `InsufficientReserve`
  requires `r_out > amountOut` (line 750), and the 1000 shares locked at the dead
  address make `burned < supply` strictly true, so a full withdrawal always leaves
  some dust.
- `getAmountOut` cannot return 0: `ZeroOutput` guard (line 749).
- Residual risk: `pause()` is `onlyOwner` without a timelock, which is the project's
  accepted centralisation, but bounded to "freezing new flows".

### Force feeding / donation: ✅
- **No ETH**: no `receive`, no `fallback`, no read of
  `address(this).balance`. A forced `selfdestruct` has no effect.
- **Token donation**: the reserves are an internal ledger
  (`_reservesPacked`, line 50), not `balanceOf`. Sending WBTC to the pool moves
  neither the price, nor the value of a share, nor the withdrawal right. This is
  the property that neutralises both the donation attack and the
  share-price inflation of ERC4626 vaults. There is no `skim`:
  tokens sent by mistake are permanently locked (defensive).
- Seeding forces the 1:1:1 ratio (line 652): the first depositor cannot
  impose an arbitrary price. Afterwards, only swaps move the ratios,
  and they are bounded by the bands.
- The 1,000 `MINIMUM_LIQUIDITY` shares minted to the dead address (line 174)
  add two security properties beyond the mitigation against inflation:
  `totalSupply()` can never fall back to zero, so the 1:1:1 seeding branch
  is **single-use**, it is impossible to reset the rate
  after emptying the pool, and a full withdrawal always leaves
  some dust in reserve, which rules out any division by zero on the swap side.
  Note that the mitigation is redundant here: the "donation" leg of the
  classic first-depositor attack does not work in any case,
  since the reserves are internal accounting and not `balanceOf`.

### send / transfer / call: ✅
No low-level call, no ETH transfer. All movements go through
`SafeERC20.safeTransfer` / `safeTransferFrom` (OZ), which handles tokens
with no return value and requires `true` otherwise. Arithmetic is checked by
default in 0.8; the `unchecked` blocks (lines 405-427, 670-674, 759-762) only
concern the (un)packing of the reserves, each preceded by an
explicit `ReserveOverflow` / `InsufficientReserve` guard.

### tx.origin: ✅
No occurrence. All authorisation relies on `msg.sender`:
`onlyOwner`, `msg.sender == auction` (line 931), `msg.sender ==
managerOf[epoch]` (line 571), withdrawals paid to `msg.sender` or to the immutable
`treasury` (line 118).

## 3. Auction.sol

### Reentrancy: ⚠️ (safe by dependency, not by construction)
- No `ReentrancyGuard` in this file.
- `withdrawRefund` (line 337) is strict CEI: `refunds` zeroed before the
  transfer.
- `placeBid` (line 294) credits the refund (line 321), **then** pulls the MRN
  (line 325), **and only then** writes `highBid`/`highBidder` (line 327).
- `_settle` (line 444) makes three external calls: `burn` (line 461),
  `safeTransfer` of the reward (line 463), `pool.notifyRent` (line 464), and only
  purges the `pending*` slot **at the end** (lines 480-485).
- Both are harmless **only because MRN is an immutable ERC20 with no hook**
  (neither ERC-777 nor ERC-1363): `safeTransferFrom` does not hand control back to the caller.
  Additional safety net: even with an MRN equipped with a hook, a reentrant double
  settlement would be stopped by `Pool.setManager`, which is "write-once"
  (`ManagerAlreadySet`).
- **Recommendation** (defence in depth): add `nonReentrant` to
  `placeBid` and `settle`, or move the state writes before the external
  calls. No exploitability with the deployed MRN.

### Oracle: ➖
No external price. The clock itself is frozen at deployment: `genesis`
and `epochDuration` are copied from the Pool (lines 227-228) so that the two
contracts cannot drift apart. `pool.reserves(...)` is only read for the
`Settled` event (lines 474-476), no on-chain decision depends on it.

### Front-running: ⚠️
- Open ascending auction: sniping in the last block is possible.
  `maxExtension = 0` (line 233, Ignition module) so the A1 soft close is
  **not** active; `bidSilence` (60 s) is only a hint for the bot,
  deliberately not a guard (lines 54-63). The loser is fully
  refunded: the cost of sniping is zero for them, only the rent expected
  by the LPs changes hands.
- **F3** closes the real vulnerability: `settle()` now requires the window to be closed
  (lines 395-396) with the **same** strict expression as the refusal of
  `placeBid` (lines 310-314). Auction and settlement phases are disjoint,
  so it is impossible to place `minOpeningBid` and to confer the mandate in the same
  transaction.
- `settle()` is permissionless and pays 0.1% of the LP share to the caller
  (line 462). Being front-run only steals this keeper reward: the
  mandate always goes to `pendingBidder` (line 466), never to the caller.

### Timestamp: ⚠️
`currentEpoch()` (line 245), `startOfEpoch` (line 279), `closesAt` (line 271) and the
F1 expiry branch (line 448) rely on `block.timestamp`. A sequencer drift
of a few seconds can make an epoch roll over a little early:
the consequence is a lost mandate, and the F1 branch **refunds** instead of
bricking (cf. DoS). No loss of funds.

### Rounding: ✅
`min = highBid·11000/10000` (line 316) truncated: the required increment
is marginally smaller (≤ 1 wei). `burnAmount` truncated (line 459), so the burned
share is ≤ 30% and the dust goes to the LPs (`lpAmount = pendingAmount -
burnAmount`, no double truncation). `settleReward` truncated (line 462).
Solvency invariant respected:
`MRN.balanceOf(auction) == Σrefunds + pendingAmount + highBid`, the
settlement spending exactly `burnAmount + settleReward + (lpAmount -
settleReward) = pendingAmount`.

### DoS: ✅
- **F1** removes the permanent brick: an expired or already-filled `pendingEpoch`
  is refunded and purged (lines 448-457) instead of reverting with
  `EpochAlreadyStarted`/`ManagerAlreadySet` before the purge. The winner's MRN
  is never captive again.
- **F2**: `pendingBidder` is captured at the same time as `pendingEpoch` and
  `pendingAmount` (lines 301-303, 397-399), so the right winner is named.
- Capture by `settle()` **moves** the live bid (lines 400-401): without
  this reset, a stale `sellingEpoch` would be re-captured on every
  call and would credit `refunds` in a loop.
- No loop, no unbounded iteration.
- `closesAt()` reverts by underflow as long as
  `sellingEpoch == 0`, a state that is unreachable once a `highBidder`
  exists. To be documented for off-chain callers.

### Force feeding / donation: ✅
No ETH, no `receive`/`fallback`, no read of
`address(this).balance`. The amounts that matter (`highBid`,
`pendingAmount`, `refunds`) are all internal accounting: sending
MRN to the contract changes no clearing price, no bid, no
right. No sweep function, so MRN sent by mistake remains
locked (defensive).

### send / transfer / call: ✅
No low-level call, no ETH. `SafeERC20` everywhere. A single
direct call to an immutable trusted contract: `ERC20Burnable(mrn).burn(...)`
(line 461), a hard dependency on MRN implementing `burn` (an MRN without burn
would brick all settlements).
The Pool's infinite approval at deployment (line 239) is harmless because
both contracts are immutable and `Pool.notifyRent` is restricted to the
Auction; to be noted as a trust assumption.

### tx.origin: ✅
No occurrence. `settle`, `withdrawRefund` and `placeBid` are
permissionless by design, but always pay either `msg.sender`, or the captured
`pendingBidder`, or a `refunds[msg.sender]` credit: no
`tx.origin` phishing surface.

## 4. MRN.sol

ERC20 + `ERC20Burnable`, 25 lines, with no owner and no access control.
- **Reentrancy** ➖: no external call in a state change; no hook
  (`_update` not overridden), hence no callback on `transfer`.
- **Oracle / timestamp / front-running** ➖: the contract reads no price, no
  time, no external state.
- **Rounding** ➖: `100000000·10**18` is exact; `burn`/`burnFrom` are OZ's own,
  with allowance check.
- **DoS** ➖: no blacklist, no pause, no unbounded loop.
- **Force feeding / donation** ➖: pure balance, no logic depends on it.
- **send / transfer / call** ➖: no ETH, no low-level call.
- **tx.origin** ✅: no occurrence.
- To be noted (beyond technical vulnerabilities): 100% of the supply to the deployer, no
  vesting, no `permit` (EIP-2612), and `burnFrom` lets an approved _spender_
  burn, which is standard `ERC20Burnable` behaviour.

## 5. Points of attention (new, outside the F1-F8 scope)

| # | Severity | Contract | Finding |
|---|---|---|---|
| A | Low | `Auction` | The constructor validates nothing: no check that `auctionWindow < epochDuration`, nor `minOpeningBid > 0`, nor `_pool != 0`. `Pool` does validate its own window (`PriorityWindowTooLong`, line 353), but it is the Auction's window that carries the F3 guard. With `auctionWindow >= epochDuration`, every settlement falls into the expired branch → refund, no manager elected, dead auction without loss of funds. Deployed values are sound (900 s ≪ 14,400 s). |
| B | Info | `Pool` | Seeding: `3·_amount - MINIMUM_LIQUIDITY` (line 650) underflows into panic 0x11 for `_amount <= 333` instead of a business error (`BadSlippage`/`ZeroOutput`). Threshold = 334 units, i.e. 3.34e-6 BTC. |
| C | Low (latent) | `Auction` | Order of writes in `placeBid` (transfer before `highBid`/`highBidder`) and late purge of the slot in `_settle`. Safe only because MRN is immutable and has no hook; safety net: `Pool.setManager` write-once. See §3. |
| D | Info | `Auction` | `approve(pool, type(uint256).max)` (line 239): trust assumption "immutable Pool". To be revisited if the Pool ever becomes upgradeable. |
| E | Design | `Pool` | `get_dy` applies neither the pause nor the bands: it can quote a swap that will revert. Documented (lines 543-547), to be treated as a Curve quote, not as a promise of execution. The quote is otherwise bit-for-bit identical to execution when the latter is legal (same `ceilDiv`, same `_getAmountOut`). |
| E' | Info | `Pool` | `indexToAddress` returns `address(0)` for an index > 2 instead of reverting. Harmless: the subsequent access to `feesOwed[_][_tokenIndex]` (fixed-size `uint256[3]` array) is bounds-checked by Solidity and reverts with panic 0x32 BEFORE any transfer. |
| F | Design | `Auction` | No soft close (`maxExtension = 0`): the auction will remain snipable until A1 is activated. |
| G | Low | `Auction` | **MRN frozen by a second carrying reset.** Three cumulative conditions: (1) the mandate of epoch E+1 is not settled during epoch E (bot absent in the `auctionWindow → epochDuration` window); (2) no `settle()` either during epoch E+1, since the expired branch of F1 would have refunded it; (3) at least one bid was placed during E+1 **and** a `placeBid` arrives after the roll-over into E+2. This **second carrying reset** then captures `pendingAmount` UNCONDITIONALLY (`highBidder != 0`) and OVERWRITES the old one: the previous winner's MRN enters neither `refunds` nor the new `pendingAmount`, and its beneficiary (`pendingBidder`) is erased, unrecoverable forever, and there is no `skim` to recover it. **It is not time that freezes the funds, it is the arrival of a new bid**: without a new `placeBid`, the stale slot remains refundable indefinitely. Useful corollary: a capture made by `placeBid` ALWAYS produces a `pendingEpoch <= currentEpoch()`, since `sellingEpoch` is only ever written with `currentEpoch()+1`, and `currentEpoch()` does not decrease, so a reset can never award a mandate, only create a refundable amount; the mandate is only awarded by the capture branch of `settle()`. Amount at stake: the winning bid of the missed epoch. **One-line fix**: in the reset branch of `placeBid`, credit `refunds[pendingBidder] += pendingAmount` before overwriting, exactly as the expired branch of `_settle` does, so `deadMrn` would become structurally zero. The Foundry test MEASURES this item instead of fixing it (`deadMrn`, cf. §6): the invariant remains an exact equality to the wei, but this term is a pure loss. |
| H | Info | `Pool` | `addLiquidity` and `removeLiquidity` do NOT carry the 13%/53% band loop (only `swap` carries it). They are proportional in theory, but on a dust pool the integer truncation of a deposit or a withdrawal can drift the ratios without any `require` opposing it. The fuzz excludes it from the domain (`MIN_ECONOMIC_RESERVE = 1e8`, i.e. ≥ 1 BTC per leg), the contract does not exclude it. No market consequence: below this threshold the indivisible unit weighs as much as the reserve. |

### 5.1 Blast radius of finding G: who loses what

| Party | Loses |
|---|---|
| `Pool` | **Nothing.** `notifyRent` is never called for this epoch: the pool never holds this MRN, neither in reserve nor in the ledger. No balance is touched, the solvency identity of §2 is intact. |
| The LPs | A **missed rent**, not a loss of principal: the 70% that would have been streamed to them never arrives. The epoch runs without a manager, at the nominal rate `NOMINAL_FEE_NUM` (5 bp). |
| The captured bidder (`pendingBidder`) | **The entirety of their bid.** They never become manager (`pool.setManager` is only called by the nominal branch of `_settle`) and, in case G alone, are never refunded. |
| MRN holders | The 30% burn does not take place: a marginal deflationary opportunity cost. |
| The treasury | Nothing (R6: the auction pays no share to the treasury). |

Terminology: it is not "the manager" who loses, since they never
became one. The victim is the **captured winner**, `pendingBidder`, that is, the
highest bidder of an auction whose settlement was never pushed. And in the general case they are refunded: F1 covers it as soon as a
`settle()` occurs in the following epoch. G is the narrow case where the slot is
overwritten beforehand.

**Who is refunded when `settle()` is called.** Always and only
`pendingBidder`, the current holder of the slot (Auction.sol:446). Two paths:

- *slot already filled* → direct `_settle()`. The pending slot can only have been filled
  by the reset of a `placeBid`, so its `pendingEpoch` is always
  `<= currentEpoch()` (cf. finding G) → expired branch → **full refund**
  of `pendingAmount` (Auction.sol:448-457).
- *slot empty* → `settle()` first captures the live bid, closed window
  required (F3). If the sold epoch has not yet rolled over (`pendingEpoch ==
  currentEpoch() + 1`), it is the nominal branch: they become manager,
  the rent is paid, 30% is burned, **no refund**. If it has rolled over, expired branch → refund.

The refund is a **credit, not a push**: `refunds[pendingBidder] +=
amount`, which the party concerned must pull themselves via `withdrawRefund()`
(pull-only, pays `msg.sender`). Reading trap: in `_settle`, the
local variable that receives `pendingBidder` is named `manager` (Auction.sol:446),
this is a mere variable name, they were never named manager of anything
at this stage.

**Not an attack vector.** `settle()` is permissionless and rewarded (0.1%
of the LP share): anyone can call it, and calling it *refunds*
the bidder. Preventing any settlement for two epochs requires a genuine
keeper outage, not censorship, and as long as `bot.mjs` runs, the scenario
is unreachable. Real severity: an operational risk (bot availability),
not a security vulnerability exploitable by a third party.

### 5.2 The freeze is an implicit burn

Economically, an MRN frozen by G is indistinguishable from a burn: no key
and no code path can spend it any more, and there is no
`skim`. The difference is accounting, and it matters:

| Way of destroying MRN | `totalSupply()` | Traceable |
|---|---|---|
| `MRN.burn()`, the 30% of a nominal settlement | **decreases** | yes, `Transfer` to `0x0` |
| Transfer to `0x…dEaD`, the 1,000 `MINIMUM_LIQUIDITY` shares of the Pool | unchanged | yes, balance readable at a known address |
| Orphaned MRN in the Auction, finding **G** | unchanged | **no**: mixed with the live liabilities in `balanceOf(auction)` |

In other words: a **blind burn**. The contract remains solvent (the invariant
`held == Σrefunds + pendingAmount + highBid + deadMrn` holds to the wei), but the
true float can only be read by computing
`balanceOf(auction) − Σrefunds − pendingAmount − highBid`, which is
exactly what the `deadMrn` counter of the Foundry harness does: an
accounting exercise on the test side, not on the contract side.

Practical consequence: any metric read from the `totalSupply()` of MRN, or from
the Auction's balance, overestimates the quantity actually available. Hence
the value of the one-line fix (§5, finding G), or, failing that, of exposing
the item in a public counter.

## 6. Tested invariants (Foundry)

Two fuzz campaigns (`Pool.invariant.t.sol`, `Auction.invariant.t.sol`) and
twelve deterministic suites, i.e. the fourteen `*.t.sol` files of `backend/test/`.
The campaigns run under Hardhat 3's EDR invariant runner.

### 6.1 `Pool.invariant.t.sol`, handler `PoolHandler`

Four wrappers: `addLiquidityWrapper`, `swapWrapper`,
`removeLiquidityWrapper`, `addThenRemoveRoundTrip`. `setUp` names a manager
for epoch 1, advances the clock within that epoch and sets its fee base:
**every fuzzed swap therefore goes through the `managerCut > 0` path**, the very one
where the band guard applies to the net of the shared fee.

| Invariant | Property | What it catches |
|---|---|---|
| `invariant_reservesNeverExceedBalances` | `reserves(i) ≤ balanceOf(i)` | under-accounting, withdrawal beyond the balance |
| `invariant_reservesTrackBalancesExactly` | **strong form**: `reserves(i) + protocolFeesOwed(i) + feesOwed(MANAGER,i) == balanceOf(pool)` | any fee leak or double-count, this is the solvency identity of §2, verified after every call |
| `invariant_shareValueNeverDecreases` | `Σreserves · 1e18 / supply` monotonically non-decreasing | value extraction through deposit/withdrawal; donation (if the reserves were read from `balanceOf`, a donation would make this indicator *fall* instead of rising) |
| `invariant_bandsAlwaysRespected` | `floor·sum < reserves(i)·100 < ceiling·sum` | band guard neutralised, **mutation verified**: removing the two band `require`s from `swap()` breaks this invariant, and only this one |
| `invariant_addLiquidityDeliversAllThreeLegs` (G2) | each leg grows by at least 1 unit | disappearance of the deposit legs' `ceilDiv` (shares minted against 0 delivered) |
| `invariant_managerPathWasExercised` | `swapsUnderManager == swapsExecuted` | harness alarm: if a refactoring made the clock drift, the manager path would no longer be exercised |
| `invariant_campaignDidSomething` + `afterInvariant` | `totalCalls > 100` per run ⇒ `totalSupply > 0`; high threshold at the end of the run | empty campaign (revert-blocked handler) |

Associated deterministic tests: `test_managerPathIsActiveAndConserves` (30 swaps under
a manager, conservation `Δreserves + ΔfeesOwed == Δbalance`) and
`test_InsufficientReserveReachedViaForgedState` (locates the reserves slot
by scanning, forces `reserves[0] = 0` with `vm.store`, then requires
`InsufficientReserve`, the only way to reach a guard that is otherwise
unreachable).

**Configuration**: `failOnRevert = false`. Accepted deviation from sheet I.6,
documented at the top of the file and justified by mutation testing. Consequence to
keep in mind: the assertions *internal* to the wrappers (conservation,
non-decreasing `k`) are decorative in a campaign: they only bite through
the deterministic test. The state properties, for their part, are promoted to top-level
`invariant_` functions and bite after every call.

### 6.2 `Auction.invariant.t.sol`, handler `AuctionHandler`

Four wrappers (`placeBid`, `settle`, `withdrawRefund`, `warp`), four fixed funded
actors, `failOnRevert = true`, `runs = 64`, `depth = 250`.

- **`invariant_mrnCoversObligations`**, the central invariant:
  `mrn.balanceOf(auction) == Σrefunds + pendingAmount + highBid + deadMrn`,
  as an **exact equality to the wei**. A `>=` with a growing margin would absorb an
  under-credit of `refunds`; the equality bites into it.
- `afterInvariant`: `placeBidsOk > 0`, a per-run vacuity guard.
- **Swallowed selectors, and only these**: `WindowClosed`,
  `NoBidToSettle`, `WindowStillOpen`, `EpochAlreadyStarted`,
  `ManagerAlreadySet`, `NoBidToRefund`. The last two are **dead code
  since F1/F3**, kept as defensive guards, which is the tested proof
  that `ManagerAlreadySet` is structurally unreachable from the
  bidding path.
- `deadMrn`: accounting item that measures the MRN frozen by a double
  carrying reset (finding **G** of §5). The invariant covers it, it does not
  recover it.
- Deterministic tests: `test_aDoubleNominationIsStructurallyUnreachable` (F3, a
  bid after settlement hits `WindowClosed`), `test_handlerReachesResetAndExpiredSettlePaths`
  (F1, full refund of the stale mandate),
  `test_handlerReachesRefundAndWithdrawPaths`, `test_handlerReachesNoBidToSettlePath`,
  `test_threeLiabilityTermsNonZeroTogether` (the three liability terms
  non-zero simultaneously, 4.31e18 to the wei), `test_deadMrnAccumulatesOnSecondCarryingReset`
  (5.31e18 = 4.10e18 + 1.21e18).

### 6.3 Deterministic Foundry suites

| File | What it pins down |
|---|---|
| `Pool.security.t.sol` | **F5** rent (`accPerShare` frozen, `rentLeftOver`, recalibration of `rentLastUpdate`, agreement between `claimable()` and the writer path, carry-over folded into the next stream) · **F6** owner bound (`OwnerEpochTooFar`, the bound follows the clock and not the caller, auction path unbounded) · **F7** `lastSetFeeEpoch` sentinel · **F8** uint72 ceiling (`ReserveOverflow`) |
| `Auction.security.t.sol` | **F1** (the stale mandate is refunded, burns nothing, pays no rent, purges the slot, leaves the live auction, no double refund) · **F2** (`pendingBidder`) · **F3** (snipe at the 1st second → `WindowStillOpen`; `settle` accepted at the exact second; `placeBid` refused at that same second) · mandate already filled → refund instead of `ManagerAlreadySet` |
| `Pool.safeERC20.t.sol` | non-standard tokens: `transfer`/`transferFrom` returning `false` → revert; returning nothing → accepted. Tested on add, remove, swap-in and swap-out |
| `Pool.forgedState.t.sol` | states forged with `vm.store`: the `ceilDiv` delivers ≥ 1 unit on a dust leg; `swap` rejects any post-swap state outside the bands **even from a state already outside the bands**; add/remove remain unguarded under a forged state (confirms finding **H**) |
| `Pool.feeSplit`, `Pool.rent`, `Pool.depeg`, `Pool.swap`, `Pool.addLiquidity`, `Pool.removeLiquidity`, `Pool.setFee`, `Pool.feeInForce` | fee split, rent stream, decorrelation, curve, fee in force |

### 6.4 What the campaigns do not cover

- Pool: `failOnRevert = false` (documented debt), and the call **frequency**
  of `swapWrapper` is not guaranteed per run: the fuzzer chooses its
  selectors freely. Retuning the domain guarantees the quality of the fuzzed swaps, not
  their number.
- Pool: the bands are only asserted above `MIN_ECONOMIC_RESERVE`
  (finding **H**).
- `MRN`: no invariant, there is nothing to state as an invariant on a hookless ERC20.

## 7. Attack scripts (`backend/scripts/attack/`)

Fifteen scripts plus a shared base `_harness.ts`. They run against the local
Hardhat node (chain 31337), reading the addresses from
`ignition/deployments/chain-31337/deployed_addresses.json`
(`buildAttackContext()`), and output a normalised verdict
"attack / expected / observed / OK-FAIL" via `recordAttack` / `finalize`,
with a summary at the end of the run. Several deploy their own
Pool/Auction when the scenario would consume a real mandate or require
restarting the node.

Execution, from `backend/`:
`hardhat run scripts/attack/attack_<nom>.ts --network localhost`
(here `npx` does not work, go through the local binary, cf. MEMORY).

| Script | Family | Attempt | Expected verdict |
|---|---|---|---|
| `attack_bands` | DoS / price | push a leg above 53% (incoming swap), then below 13% (outgoing swap) | `CeilingTouched` / `FloorTouched` |
| `attack_zero_output` | rounding | swap of one unit: `amountOut` truncated to 0 | `ZeroOutput` |
| `attack_bad_slippage_frontrun` | front-running | `minOut` computed on the current state, state moved by a concurrent tx before ours | `BadSlippage` |
| `attack_swap_same_token` | rounding | `swap(i, i)`: giving oneself the change | **success, but** `amountOut < amount`: the pool earns the fee and the price impact. A demonstration of non-profit, not a revert |
| `attack_ceil_div` | rounding | make the truncation fall on the caller's side (fee, deposit legs) | fee rounded **up** (`ceilDiv`), deposit legs **up**: no rounding goes to the caller |
| `attack_donation` | donation / force feeding | direct transfer of mock BTC to the pool, without `addLiquidity` | no revert: `reserves[i]` and `get_dy(i,j,dx)` **identical** before/after |
| `attack_safe_erc20` | send / transfer / call | `MockMisbehavingBTC`: `transfer` returning `false`, or returning nothing | `false` → revert (SafeERC20); no return value → accepted |
| `attack_first_depositor` | donation / first depositor | seed at 1 wei then inflate the share price | `balanceOf(0x…dEaD) == 1000`, value of the dead shares > 0, first depositor's share not siphonable |
| `attack_pause_asymmetric` | DoS | emergency pause by the owner, then exit attempt | `swap` / `addLiquidity` revert; **`removeLiquidity` goes through**, refuting the "bank-run" reading |
| `attack_owner_power` | centralisation | owner vs manager: who can do what | `pause` is `onlyOwner`, `setFee` requires `manager()`; the two roles are separate and not conflated |
| `attack_owner_squat` | centralisation (**F6**) | the owner pre-empts N mandates in advance | `OwnerEpochTooFar(currentEpoch()+1)` beyond; success on `currentEpoch()+1`, the bound bounds the seeding without closing it |
| `attack_rent_burn` | DoS / rent (**F5**) | all LPs exit **during** a rent stream | `accPerShare` unchanged, `rentLeftOver == dt·rentRate/1e18` to the wei, carry-over folded into the next stream |
| `attack_auction_snipe` | front-running / timestamp (**F3**) | `placeBid(minOpeningBid)` then `settle()` in the **same** transaction | `WindowStillOpen(closesAt)`; `settle` accepted at the exact closing second |
| `attack_auction_brick` | DoS (**F1** + **F2**) | let a captured mandate go stale, then try to settle it | full refund of the **captured** winner, nothing to the leader of the live auction, slot purged, auction still live |
| `attack_insufficient_reserve` | rounding / DoS | drain the output reserve | guard **proven unreachable**: it compares the computed output with the available reserve, not the input with zero; only forged states reach it (`Pool.invariant.t.sol`) |

**Coverage gaps of route A**: no attack script for
reentrancy, it is covered by `test/Pool.reentrancy.test.ts` (TS, mock
`MockReentrantBTC`, assertion on the `ReentrancyGuardReentrantCall` selector)
and by `Pool.security.t.sol`. Nothing either for oracle and `tx.origin`: these
two surfaces do not exist in the code.
