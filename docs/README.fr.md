# Documentation Merion v1

Documentation de référence du protocole Merion, arrêtée au 2026-08-30.
Six documents substantifs, un point d'entrée.

## Les six documents

- **[Logique des smart contracts.md](<Logique des smart contracts.fr.md>)** — architecture générale des cinq contrats et raisons des choix de conception. Le POURQUOI.
- **[Détermination des constantes.md](<Détermination des constantes.fr.md>)** — chiffres et barèmes livrés (`EPOCH_DURATION`, `PRIORITY_WINDOW`, `MIN_OPENING_BID`, etc.) avec leurs arguments et leurs sources dans le code.
- **[Principes de l'enchère.md](<Principes de l'enchère.fr.md>)** — mécanique de l'enchère ouverte ascendante, cycle de mandat, opérations `placeBid` / `settle` / `withdrawRefund`. La mécanique seule.
- **[Roadmap.md](Roadmap.fr.md)** — travail post-Phase 2, hors MVP et hors soutenance (2026-09-02). Chaque item porte sa raison de différé.
- **[Securite.md](Securite.fr.md)** — modèle de menace, constats F1 à F8 et leurs parades, sens des arrondis, hypothèses de confiance, pouvoirs de l'owner.
- **[Tests.md](Tests.fr.md)** — état final des tests (492 verts, 303 TypeScript / 189 Solidity), stratégie deux couches, huit invariants Foundry.

## Sources

Contrats `Pool.sol`, `Auction.sol`, `MRN.sol`, `MrnFaucet.sol`, `MockWrappedBTC.sol` ;
modules Ignition `pool.ts` et `auction.ts` ; carnet de projet Merion (RS6515) pour
les arguments tokenomics et sécurité. Le code tranche, le carnet argumente.
