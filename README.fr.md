# Merion

Une place d'échange décentralisée pour bitcoins enveloppés (WBTC, cbBTC, LBTC), qui met aux enchères le droit de fixer ses frais. Pour les développeurs DeFi et les fournisseurs de liquidité qui veulent voir cette enchère fonctionner de bout en bout.

**[Essayer la démo](https://meriondefi.vercel.app/swap)** sur le réseau de test Base Sepolia · [English version](README.md)

## Pourquoi

Sur la plupart des places d'échange, des robots d'arbitrage prennent une part de la valeur que les échanges créent, et les fournisseurs de liquidité la paient. Merion vend cette valeur :

- Toutes les 4 heures, une enchère vend le droit de fixer les frais de la période suivante. Le gagnant paie d'avance en MRN, le jeton du protocole.
- 70 % du prix va aux fournisseurs de liquidité, sous forme de loyer. 30 % est brûlé.
- Le pool ne lit aucun prix externe. Il fixe ses prix par ses réserves : il n'y a pas d'oracle à attaquer.

Ce modèle s'appelle un **am-AMM** ([Adams et al., 2024](https://arxiv.org/abs/2403.03367)), et Bunni v2 a inspiré la mise en œuvre. Merion l'applique à trois bitcoins dans un même pool, dont le LBTC, qui porte un rendement.

Pour mesurer la part de l'arbitrage, environ 31 000 échanges on-chain, tirés de onze pools existants de Base et d'Ethereum, ont été analysés en Python.

## Essayer

**En ligne.** Ouvrir la [démo](https://meriondefi.vercel.app/swap) avec un portefeuille sur Base Sepolia. La page Tools donne des jetons de test.

**Sur sa machine.** Il faut Node.js et npm.

```bash
git clone https://github.com/sunnywlad/Merion.git
cd Merion/backend
npm ci
npx hardhat test             # suite complète, Solidity et TypeScript
npx hardhat test solidity    # Solidity seul : fuzzing et invariants
```

```bash
cd ../frontend
npm ci
cp .env.example .env.local   # y mettre un identifiant de projet Reown et une adresse RPC Base Sepolia
npm run dev
```

Les commandes de déploiement et les adresses de test sont dans [docs/Deploiement.fr.md](docs/Deploiement.fr.md).

## Comment c'est fait

| Contrat | Rôle |
|---|---|
| [`Pool.sol`](backend/contracts/Pool.sol) | La place d'échange : trois jetons sur une courbe à produit constant, les frais, le loyer versé aux fournisseurs de liquidité |
| [`Auction.sol`](backend/contracts/Auction.sol) | L'enchère qui désigne le prochain gestionnaire des frais |
| [`MRN.sol`](backend/contracts/MRN.sol) | Le jeton du protocole, en quantité fixe |
| [`MockWrappedBTC.sol`](backend/contracts/MockWrappedBTC.sol) | Versions de test de WBTC, cbBTC et LBTC |
| [`MrnFaucet.sol`](backend/contracts/MrnFaucet.sol) | Distribue des MRN sur le réseau de test |

Les contrats emploient Solidity, OpenZeppelin, Hardhat 3 et des tests à la Foundry. Le front emploie Next.js, React, wagmi et Reown.

La [documentation](docs/README.fr.md) explique les [contrats](<docs/Logique des smart contracts.fr.md>), l'[enchère](<docs/Principes de l'enchère.fr.md>), [chaque constante](<docs/Détermination des constantes.fr.md>), la [sécurité](docs/Securite.fr.md) et la [suite prévue](docs/Roadmap.fr.md).

## État

- **492 tests passent** : 189 en Solidity, 303 en TypeScript, dont 8 invariants ([détail](docs/Tests.fr.md)).
- **15 scripts d'attaque** rejouent les constats de l'audit interne contre un déploiement local ([scripts](backend/scripts/attack)).
- **Réseau de test seulement.** Merion tourne sur Base Sepolia avec des jetons de test. Il n'a pas d'audit externe et n'est pas prévu pour des fonds réels.

## Crédits et licence

Construit par sunnywlad, seul développeur, en collaboration avec un consultant en DeFi, comme projet de certification du parcours développeur blockchain d'Alyra (RS6515).

MIT, comme l'indique l'en-tête de chaque contrat.
