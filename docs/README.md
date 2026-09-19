# Merion v1 Documentation

Reference documentation of the Merion protocol, frozen at 2026-08-30.
Six substantive documents, one entry point.

Each document exists in two versions: English under an English name, and the
French original under its own name suffixed `.fr`.

## The six documents

- **[Smart contract logic](<Smart contract logic.md>)**: general architecture of the five contracts and the reasons behind the design choices. The WHY.
- **[Determining the constants](<Determining the constants.md>)**: shipped figures and schedules (`EPOCH_DURATION`, `PRIORITY_WINDOW`, `MIN_OPENING_BID`, etc.) with their arguments and their sources in the code.
- **[Auction principles](<Auction principles.md>)**: mechanics of the open ascending auction, mandate cycle, `placeBid` / `settle` / `withdrawRefund` operations. The mechanics only.
- **[Security](Security.md)**: threat model, findings F1 to F8 and their mitigations, rounding directions, trust assumptions, owner powers.
- **[Tests](Tests.md)**: final state of the tests (492 passing, 303 TypeScript / 189 Solidity), two-layer strategy, eight Foundry invariants.
- **[Roadmap](Roadmap.md)**: post-Phase 2 work, out of MVP scope and out of scope for the certification defense (2026-09-02). Each item carries its reason for deferral.

French versions: [Logique des smart contracts](<Logique des smart contracts.fr.md>),
[Détermination des constantes](<Détermination des constantes.fr.md>),
[Principes de l'enchère](<Principes de l'enchère.fr.md>),
[Securite](Securite.fr.md), [Tests](Tests.fr.md), [Roadmap](Roadmap.fr.md).

## Sources

Contracts `Pool.sol`, `Auction.sol`, `MRN.sol`, `MrnFaucet.sol`, `MockWrappedBTC.sol`;
Ignition modules `pool.ts` and `auction.ts`; Merion project notebook (RS6515) for
the tokenomics and security arguments. The code decides, the notebook argues.
