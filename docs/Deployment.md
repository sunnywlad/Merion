# Deployment

## Base Sepolia addresses (chainId 84532)

Deployed on 2026-08-30. The same addresses are in
[`deployed_addresses.json`](../backend/ignition/deployments/chain-84532/deployed_addresses.json) and
[`addresses.ts`](../frontend/src/constants/addresses.ts).

| Contract | Address |
|---|---|
| Pool | `0xd281B06b09589C12b70F9a52fcFa1aC71B2E953B` |
| Auction | `0xa8BaF80093AA00EBB5416E10c908450124F8109f` |
| MRN | `0x28670e3EEb7801B053f4E9Ea808D45567698Ef03` |
| MrnFaucet | `0xd8C7aa392d43C045dCfd9E561111969495EACf31` |
| WBTC (mock, index 0) | `0x7A03f5560d04743194bBfD303D8345f8dAad4c72` |
| cbBTC (mock, index 1) | `0xA913a98e22b05d335b3DAa441CCDbb582F5af265` |
| LBTC (mock, index 2) | `0xdb87ACd86d4b06D637a206E1924818b1154420A3` |

## Deploy your own copy

Run these from `backend/`. The first command deploys every contract in the right
order, then connects the auction to the pool. The second one funds the faucet.

```bash
npx hardhat ignition deploy ignition/modules/merion.ts --network baseSepolia
npx hardhat run scripts/seed-faucet.ts --network baseSepolia
```

They need three Hardhat configuration variables: `BASE_SEPOLIA_RPC_URL`,
`BASE_SEPOLIA_PRIVATE_KEY` and `ETHERSCAN_API_KEY`.

The front end reads the connected chain (local Hardhat or Base Sepolia) and picks
the matching addresses. On any other chain it shows Base Sepolia in read-only mode.
