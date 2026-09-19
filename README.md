# Merion

Oracle-free Bitcoin DEX on Base, backed by a mandate auction.

Merion swaps three BTC wrappers at equal targets, WBTC, cbBTC and LBTC, on a
constant-product curve. The pool never reads an external price: it prices
from its reserves. When the pool is balanced, the protocol sells the fee flow: every
4 hours, the right to set the swap fee for the next mandate is sold to the
highest bidder, paid upfront in the native MRN token. When the pool is unbalanced, the
protocol sells the arbitrage right instead.
30% of the auction proceeds are burned, and 70% is paid out to LPs as
rent streamed over the mandate.

The auction mechanism is the **am-AMM** (Adams & Moallemi, 2024, arXiv 2403.03367),
already shipped in production by Bunni v2; the founding paper presents it as a
liquidity lever for the pool. Merion's differentiator is not the choice
of LBTC in itself, but the infrastructure that allows it to be integrated: existing
three-wrapper BTC pools (Curve) only carry static wrappers such as
tBTC, whereas Merion hosts a yield-bearing BTC in the same pool.

Certification project **RS6515** (Alyra, blockchain developer). Version 1,
deployed on Base Sepolia, unaudited, not intended for production.

---

## Repository layout

Monorepo with two independent npm packages, plus the reference documentation.

| Folder | Contents |
|---|---|
| `backend/` | Solidity contracts, two-layer test suite (Hardhat + Foundry), Ignition deployment modules, attack scripts. |
| `frontend/` | Next.js 16 / React 19 / wagmi 3 dApp, wired to local Hardhat (31337) and Base Sepolia (84532). |
| `docs/` | v1 reference documentation (architecture, constants, auction mechanics, tests, roadmap). Entry point: `docs/README.md`. |
| `.github/workflows/` | CI: tests + coverage + gas regression check on the backend, `build` + `tsc` on the frontend. |

---

## The five contracts

Solidity `0.8.36`, `viaIR`, OpenZeppelin `^5.6.1`. Sources in `backend/contracts/`.

| Contract | Role |
|---|---|
| `Pool.sol` | Constant-product AMM over three assets. ERC-20 LP shares, fees adjustable per epoch, composition bands, LP rent streamed in MRN. Core of the protocol. |
| `Auction.sol` | Open ascending auction in MRN for nominating the next mandate's manager. Only caller of `setManager` and `notifyRent` once wired. |
| `MRN.sol` | Native ERC-20, 100 M minted in the constructor, `ERC20Burnable`. **No mint function** after deployment. |
| `MockWrappedBTC.sol` | WBTC, cbBTC, LBTC for testing and the testnet. 8 decimals, `ERC20Capped` at 21 M per instance. Permissionless `mint` (mock only). |
| `MrnFaucet.sol` | Pre-funded reservoir of 1 M MRN (`scripts/seed-faucet.ts`), `drip()` of 5,000 MRN, once every 8 h per address. For demo and jury use, not production. |

Coupling: the Auction calls the Pool (`setAuction` wiring, one-shot); the
Pool pulls the rent MRN in PULL mode against the approval set in the Auction's
constructor.

### Shipped parameters

Source of truth: `backend/ignition/modules/pool.ts` and `auction.ts`, then the
contracts. Details and rationale in `docs/Determining the constants.md`.

| Constant | Value | Note |
|---|---|---|
| `EPOCH_DURATION` | 14,400 s (4 h) | Mandate duration. |
| `AUCTION_WINDOW` | 900 s (15 min) | Auction window, at the start of the current epoch, which sells the next mandate. |
| `PRIORITY_WINDOW` | 240 s (4 min) | Exclusive window for the elected manager to set their override via `setFee`. |
| `BID_SILENCE` | 60 s | Timing hint for the `settle` bot, not an on-chain guard. |
| `MAX_EXTENSION` | 0 | Soft close, roadmap item A1, not shipped in v1. |
| `NOMINAL_FEE_NUM` | 5 bp | Base fee, nominal case (mandate without a buyer). |
| `MIN_FEE_NUM` / `MAX_FEE_NUM` | 1 bp / 50 bp | Bounds; effective manager cap = 25 bp (`MAX_FEE_NUM / UNBALANCE_FACTOR`). |
| `PROTOCOL_FEE_BPS` | 1,000 (10%) | Treasury share, in both regimes. |
| composition bands | `floor = 13`, `ceiling = 53` (`constant`) | Each reserve stays strictly between 13% and 53% of the sum. |
| `MIN_OPENING_BID` | 10 MRN (10 × 10¹⁸) | Guards against a mandate closing for nothing (zero-price win), not an anti-spam measure. |
| `HIGH_BID_BPS` | 11,000 | A new bid must reach at least 110% of the standing bid. |
| `BURN_BPS` / `LP_BPS` | 3,000 / 7,000 | 30% burned, 70% to LP rent, out of which `SETTLE_REWARD_BPS` pays the `settle` caller 0.1% of that share (0.07% of the total). |
| `MINIMUM_LIQUIDITY` | 1,000 shares | First-depositor inflation protection, sent to `0x…dEaD`. |

---

## Base Sepolia deployment (chainId 84532)

Redeployed on 2026-08-30. Addresses in
`backend/ignition/deployments/chain-84532/deployed_addresses.json` and
`frontend/src/constants/addresses.ts`.

| Contract | Address |
|---|---|
| Pool | `0xd281B06b09589C12b70F9a52fcFa1aC71B2E953B` |
| Auction | `0xa8BaF80093AA00EBB5416E10c908450124F8109f` |
| MRN | `0x28670e3EEb7801B053f4E9Ea808D45567698Ef03` |
| MrnFaucet | `0xd8C7aa392d43C045dCfd9E561111969495EACf31` |
| WBTC (mock, index 0) | `0x7A03f5560d04743194bBfD303D8345f8dAad4c72` |
| cbBTC (mock, index 1) | `0xA913a98e22b05d335b3DAa441CCDbb582F5af265` |
| LBTC (mock, index 2) | `0xdb87ACd86d4b06D637a206E1924818b1154420A3` |

---

## Getting started

### Backend

```bash
cd backend
npm ci
npx hardhat test                 # full suite (TypeScript + Solidity)
npx hardhat test solidity        # Foundry only (fuzz + invariants)
npx hardhat test --coverage      # coverage
```

Deploy locally (Hardhat node) or to Base Sepolia through the orchestrator module
`merion.ts`, which enforces the order: three mocks, MRN, faucet, Pool, Auction, then
`pool.setAuction(auction)`.

```bash
npx hardhat ignition deploy ignition/modules/merion.ts --network baseSepolia
npx hardhat run scripts/seed-faucet.ts --network baseSepolia   # funds the faucet
```

Expected variables (see `hardhat.config.ts`, resolved by `configVariable`):
`BASE_SEPOLIA_RPC_URL`, `BASE_SEPOLIA_PRIVATE_KEY`, `ETHERSCAN_API_KEY`.

### Frontend

```bash
cd frontend
npm ci
cp .env.example .env.local       # set NEXT_PUBLIC_PROJECT_ID (Reown)
npm run dev
```

The front end resolves its addresses dynamically from the connected chain
(31337 or 84532); any other chain falls back to Base Sepolia in read-only mode.

---

## Tests

Two layers, two questions. Details in `docs/Tests.md` and `backend/test/README.md`.

- **Solidity (`*.t.sol`, forge-std)**: the specification. Does an isolated
  function meet its spec across the whole input domain? The territory of fuzzing and
  invariants.
- **TypeScript (`*.test.ts`, Hardhat + viem)**: the user journey. Does the contract
  behave correctly when called exactly as the front end calls it, through the
  ABI, with real accounts and real transfers?

| Metric | Value |
|---|---|
| Passing tests | 492 (303 TypeScript, 189 Solidity) |
| Foundry invariants | 8 (7 Pool, 1 Auction) |
| Coverage | Pool 98.73% lines / 98.46% statements; Auction 97.78% / 97.85% |
| Attack scripts (`scripts/attack/`) | 15 scripts plus `_harness.ts`, replaying the audit findings F1-F8 against a local deployment |

CI (`.github/workflows/ci.yml`), on every push to `master` and every PR:
`npm ci`, full suite with coverage and gas stats, strict gas
regression check (PRs only), `next build` then `tsc --noEmit` on the
frontend.

---

## Documentation

`docs/` holds the v1 reference documentation, frozen at 2026-08-30. Every document
exists in two versions: English under an English name, and the French original under
its own name suffixed `.fr`. Entry point: `docs/README.md`.

- **`Smart contract logic.md`**: architecture of the five contracts and
  the reasons behind the choices. The why.
- **`Determining the constants.md`**: every shipped number, its argument, its
  source in the code.
- **`Auction principles.md`**: mandate cycle, `placeBid` / `settle` /
  `withdrawRefund`, guards F1/F2/F3.
- **`Security.md`**: threat model, findings F1 to F8 and their mitigations, rounding
  directions, trust assumptions, owner powers.
- **`Tests.md`**: two-layer strategy, eight invariants, counters.
- **`Roadmap.md`**: work planned after the Alyra certification defense, out of MVP scope. Each item carries its
  reason for deferral: StableSwap Newton, asymptotic fee, auction proceeds
  paid in BTC, Uniswap v4 hook, Vickrey commit-reveal auction, band corridor,
  three-stage governance.

`backend/GAS.md` records the gas work separately: the five optimisation milestones,
what each one bought, and the baseline that CI enforces.

---

## License

MIT (`SPDX-License-Identifier: MIT` on every contract).
