# Déploiement

## Adresses sur Base Sepolia (chainId 84532)

Déployé le 2026-08-30. Les mêmes adresses sont dans
[`deployed_addresses.json`](../backend/ignition/deployments/chain-84532/deployed_addresses.json) et
[`addresses.ts`](../frontend/src/constants/addresses.ts).

| Contrat | Adresse |
|---|---|
| Pool | `0xd281B06b09589C12b70F9a52fcFa1aC71B2E953B` |
| Auction | `0xa8BaF80093AA00EBB5416E10c908450124F8109f` |
| MRN | `0x28670e3EEb7801B053f4E9Ea808D45567698Ef03` |
| MrnFaucet | `0xd8C7aa392d43C045dCfd9E561111969495EACf31` |
| WBTC (test, index 0) | `0x7A03f5560d04743194bBfD303D8345f8dAad4c72` |
| cbBTC (test, index 1) | `0xA913a98e22b05d335b3DAa441CCDbb582F5af265` |
| LBTC (test, index 2) | `0xdb87ACd86d4b06D637a206E1924818b1154420A3` |

## Déployer sa propre copie

À lancer depuis `backend/`. La première commande déploie tous les contrats dans le
bon ordre, puis relie l'enchère au pool. La seconde approvisionne le faucet.

```bash
npx hardhat ignition deploy ignition/modules/merion.ts --network baseSepolia
npx hardhat run scripts/seed-faucet.ts --network baseSepolia
```

Elles demandent trois variables de configuration Hardhat : `BASE_SEPOLIA_RPC_URL`,
`BASE_SEPOLIA_PRIVATE_KEY` et `ETHERSCAN_API_KEY`.

Le front lit la chaîne connectée (Hardhat local ou Base Sepolia) et choisit les
adresses correspondantes. Sur toute autre chaîne, il affiche Base Sepolia en lecture
seule.
