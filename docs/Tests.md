# Merion Tests: final state

## Strategy

Two layers, two distinct questions:

- **Solidity (`*.t.sol`, forge-std)**: the SPECIFICATION. Does an isolated function meet its spec for every input? The natural territory of fuzzing and invariants.
- **TypeScript (`*.test.ts`, Hardhat + viem)**: the USER JOURNEY. Does the contract behave correctly when called *exactly as the front end calls it*, through the generated ABI, with real accounts and real transfers?

A Solidity test can call `addLiquidity` from the test contract (itself `msg.sender` and token holder). A TypeScript test reproduces the real journey: an account owns the tokens, approves them, sends the transaction. On `addLiquidity`, this is multi-contract orchestration (three ERC-20s, three `approve`, three `transferFrom`). On `currentEpoch` or `feeInForce`, it is an `eth_call` read through the ABI.

The rule: TypeScript for the journey, Solidity for the formula and the forgeable state. A TypeScript file claiming to prove the formula would prove nothing (it would reimplement the code it tests). A Solidity file claiming to prove the multi-account journey would prove nothing either (the test contract would be at once caller, holder and trigger).

Detailed file: backend/test/README.md

## Counters

| Metric | Value |
|---|---|
| Passing tests | **492** |
| TypeScript | **303** |
| Solidity | **189** |
| Foundry invariants | **8** (7 Pool including 2 vacuity guards + 1 Auction) |
| Skipped tests (deliberate) | 3 |
| Attack scripts (`scripts/attack/`) | 16 files (15 scripts + `_harness.ts`); 9 armed files, 24 `expectRevert(...)` calls outside `_harness.ts`: `attack_bands.ts` (4), `attack_owner_power.ts` (3), `attack_pause_asymmetric.ts` (3), `attack_safe_erc20.ts` (4), `attack_auction_snipe.ts` (2), `attack_bad_slippage_frontrun.ts` (2), `attack_ceil_div.ts` (2), `attack_owner_squat.ts` (2), `attack_zero_output.ts` (2). 6 observation scripts without `expectRevert`: `attack_rent_burn.ts`, `attack_swap_same_token.ts`, `attack_first_depositor.ts`, `attack_donation.ts`, `attack_insufficient_reserve.ts`, `attack_auction_brick.ts`. |

The 3 skipped: `FEE_DEN` migration in `Pool.feeSplit.t.sol` (constant that cannot be modified without touching `Pool.sol`, out of scope I.2); `BID_SILENCE` in `Auction.test.ts` (`bidSilence` is not an on-chain guard, AUDIT F3 made it explicit as an ordering instruction for the bot, roadmap gate A4; the fixture deploys `BID_SILENCE = 60`, like the Ignition module).

The attack scripts replay the audit flaws against a local node, on contracts deployed by Ignition. They query a DEPLOYMENT, not a specification: they count in neither of the two totals above, and this is intended.

## Coverage by layer

### Foundry (Solidity, 189 tests + 8 invariants)

```
test/Pool.addLiquidity.t.sol      fuzz des deux branches (pool vide, pool amorce)
test/Pool.removeLiquidity.t.sol   fuzz du pool vierge et du pool amorce
test/Pool.swap.t.sol              fuzz, domain shared through MAX_IN_BAND_AMOUNT
test/Pool.safeERC20.t.sol         the 4 SafeERC20 sites carrying the basket
test/Pool.forgedState.t.sol       properties reached by forged state (vm.store)
test/Pool.feeInForce.t.sol        packing du slot + lecture paresseuse, par vm.store
test/Pool.setFee.t.sol            fuzz des cinq axes de setFee (bande, appelant, instant, epoch)
test/Pool.depeg.t.sol             the bands against a real depeg of one wrapper
test/Pool.invariant.t.sol         handler (including the manager path) + 7 invariants + afterInvariant vacuity guard + 2 targeted tests unitaires (test_managerPathIsActiveAndConserves, test_InsufficientReserveReachedViaForgedState)
test/Pool.feeSplit.t.sol          crossed bounds + invariant I1 of fee conservation (I.2)
test/Pool.rent.t.sol              formule de l'accumulateur + ordre de _update (I.4)
test/Pool.security.t.sol          audit non-regression F5/F6/F7/F8 (vm.warp, vm.store, pool outside the basket)
test/Auction.security.t.sol       audit non-regression F1/F2/F3 (vm.warp to the second, over two epochs)
test/Auction.invariant.t.sol      handler placeBid/settle/withdrawRefund/warp + invariant I4 + six tests cibles
contracts/Auction.t.sol           Auction, couche Solidity I.3 (4 contrats de test)
contracts/Pool.t.sol              decimals()
contracts/Pool.gas.t.sol          gas measurements (report in GAS.md)
contracts/MockWrappedBTC.t.sol    the basket's ERC20Capped mock
contracts/MRN.t.sol               the native MRN token
contracts/MrnFaucet.t.sol         unit MrnFaucet (constructor, drip, intervalle, events)
```

### Hardhat (TypeScript, 303 tests)

```
test/Pool.constructor.test.ts     deployment: 8 args, fee/clock guards, edge cases
test/Pool.currentEpoch.test.ts    auction clock, boundaries to the second
test/Pool.feeInForce.test.ts      pure read view (what TypeScript CAN say)
test/Pool.addLiquidity.test.ts    addLiquidity, empty + seeded + unbalanced pool
test/Pool.removeLiquidity.test.ts removeLiquidity, conservation aller-retour
test/Pool.swap.test.ts            swap, 6 paires, bandes plancher/plafond
test/Pool.pause.test.ts           pause/unpause, effect on the 3 entry points + setFee
test/Pool.manager.test.ts         manager/setAuction/setManager, voie bootstrap vs nominal
test/Pool.setFee.test.ts          setFee, 4 guards, priority window to the second
test/Pool.feeSplit.test.ts        surface I.2 (effectiveFeeNum, get_dy, partage, tirage)
test/Pool.rent.test.ts            real journey of the LP rent (I.4)
test/Pool.reentrancy.test.ts      AUDIT F4, addLiquidity reentrancy non-regression
test/Pool.audit.test.ts           other residual audit paths
test/Auction.test.ts              Auction on the journey side: placeBid, refunds, settle, withdrawRefund, views
```

Current coverage, measured on 2026-08-31: Pool 98.73% of lines and 98.46% of statements, Auction 97.78% and 97.85%. Verified on every push by `npx hardhat test --coverage`.

## Test categories

| Category | Layer | Question asked |
|---|---|---|
| Unit | Solidity | Does a function meet its spec in isolation? |
| Integration | TypeScript | Does the contract behave as expected through the ABI, with real accounts? |
| Fuzz | Solidity (forge-std) | Does the spec hold over a domain of inputs? |
| Invariant | Solidity (forge-std) | Does a state property hold across any sequence of calls? |
| Audit (non-regression) | Both | Do F1-F8 (external audit) stay gone? |
| E2E (attack scripts) | Hardhat + Ignition | Does the flaw hold against a real deployment? |

The **8 invariants** of Foundry (per call, after each handler sequence):

| # | File | Invariant |
|---|---|---|
| 1 | `Pool.invariant.t.sol` | `reservesNeverExceedBalances`: the ERC-20 balance covers the reserve |
| 2 | `Pool.invariant.t.sol` | `reservesTrackBalancesExactly`: strong form: `reserves + protocolFeesOwed + feesOwed[m][i] == balanceOf(pool, i)` |
| 3 | `Pool.invariant.t.sol` | `shareValueNeverDecreases`: the unit value of the shares never goes down |
| 4 | `Pool.invariant.t.sol` | `addLiquidityDeliversAllThreeLegs`: each reserve grows by at least one unit (Math.ceilDiv) |
| 5 | `Pool.invariant.t.sol` | `bandsAlwaysRespected`: each ratio stays strictly between 13% and 53% |
| 6 | `Pool.invariant.t.sol` | `campaignDidSomething`: vacuity guard, per call (100 calls → seeded pool) |
| 7 | `Pool.invariant.t.sol` | `managerPathWasExercised`: vacuity guard, per path (at least one swap under a manager) |
| 8 | `Auction.invariant.t.sol` | `mrnCoversObligations`: the MRN held by the Auction permanently covers `Σ refunds + pendingAmount + highBid + deadMrn` (`deadMrn` = MRN frozen by a double reset of `pendingAmount`, F1 fix not applied) |

Invariants 6 and 7 assert nothing about the contract: they assert that the campaign exercised what it claims to exercise. A coverage invariant that passes on an empty campaign is a false green.

## CI

`.github/workflows/ci.yml`: gates on every push to `master` and every PR:

**Backend**:
1. `npm ci`
2. `npx hardhat test --coverage --gas-stats --gas-stats-json gas-stats.json` (full TS + Solidity suite, coverage, gas statistics)
3. Gas regression check, **PRs only** (equality is strict, enforcing it on every push would force refreshing the reference during development): `npx hardhat test solidity contracts/Pool.gas.t.sol --snapshot-check --build-profile production`
4. Publication of the gas report in the run summary (if the JSON exists)

**Frontend**:
1. `npm ci`
2. `npm run build` (with `NEXT_PUBLIC_PROJECT_ID` from the repository variables)
3. `npx tsc --noEmit`

The build profile must be the same as when the snapshot was generated, otherwise the figures mean nothing (see `backend/GAS.md`).

## Scope and duplication rules

This suite covers `Pool.sol` and `Auction.sol` only. The OpenZeppelin dependencies (`ERC20`, `Ownable`, `Pausable`, `SafeERC20`, `Math`) are out of scope: their behavior is assumed correct, and only what `Pool.sol` does with them is tested. The deliberate exception is `SafeERC20`, whose promise itself is verified on the four call sites that carry the basket's tokens.

The basket is fixed at three BTC wrappers at EQUAL targets, one third each: WBTC at index 0, cbBTC at index 1, LBTC at index 2. There is no longer a fourth token or differentiated target weights.

The fixtures (`deployTokensAndPool`, `mintAndApprove`, `readReserves`, `deploySeededPoolFixture`, `deployImbalancedPoolFixture`...) are **duplicated** across the TypeScript files rather than imported from a shared module. This is deliberate: each file opens its own network connection through its own `network.create()`, and a shared module would have to either bind to an arbitrary connection or rebuild on every import. In both cases, a failing file can break another with no logical link.

## Out of scope (EVM atomicity)

The atomicity of the `removeLiquidity` transaction when the `_burn` fails after the reserve decrement loop has already run is **out of** scope for both layers. It is the EVM that erases the modified state on a revert, not a guard in `Pool.sol`. Answering this question would verify the EVM, not the contract.
