# Merion

A decentralised exchange for wrapped bitcoin (WBTC, cbBTC, LBTC) that auctions the right to set its swap fees. For DeFi developers and liquidity providers who want to see this auction working end to end.

**[Try the demo](https://meriondefi.vercel.app/swap)** on the Base Sepolia test network · [Version française](README.fr.md)

## Why

On most exchanges, arbitrage bots take part of the value that trading creates, and liquidity providers pay for it. Merion sells that value instead:

- Every 4 hours, an auction sells the right to set the swap fee for the next period. The winner pays upfront in MRN, the protocol's token.
- 70% of the price goes to liquidity providers as rent, 30% is burned.
- The pool reads no external price. It prices from its own reserves, so there is no oracle to attack.

This design is called an **am-AMM** ([Adams et al., 2024](https://arxiv.org/abs/2403.03367)) and Bunni v2 inspired the implementation. Merion applies it to three bitcoin tokens in one pool, including LBTC, which earns yield.

To measure the share of arbitrage, about 31,000 on-chain swaps from eleven existing pools on Base and Ethereum were analysed in Python.

## Try it

**Online.** Open the [demo](https://meriondefi.vercel.app/swap) with a wallet on Base Sepolia. The Tools page gives out test tokens.

**On your machine.** You need Node.js and npm.

```bash
git clone https://github.com/sunnywlad/Merion.git
cd Merion/backend
npm ci
npx hardhat test             # full suite, Solidity and TypeScript
npx hardhat test solidity    # Solidity only: fuzzing and invariants
```

```bash
cd ../frontend
npm ci
cp .env.example .env.local   # add a Reown project id and a Base Sepolia RPC URL
npm run dev
```

Deployment commands and testnet addresses are in [docs/Deployment.md](docs/Deployment.md).

## How it works

| Contract | Role |
|---|---|
| [`Pool.sol`](backend/contracts/Pool.sol) | The exchange: three tokens on a constant-product curve, swap fees, rent paid to liquidity providers |
| [`Auction.sol`](backend/contracts/Auction.sol) | The auction that names the next fee manager |
| [`MRN.sol`](backend/contracts/MRN.sol) | The protocol's token, with a fixed supply |
| [`MockWrappedBTC.sol`](backend/contracts/MockWrappedBTC.sol) | Test versions of WBTC, cbBTC and LBTC |
| [`MrnFaucet.sol`](backend/contracts/MrnFaucet.sol) | Gives out MRN on the test network |

The contracts use Solidity, OpenZeppelin, Hardhat 3 and Foundry-style tests. The front end uses Next.js, React, wagmi and Reown.

The [documentation](docs/README.md) explains the [contracts](<docs/Smart contract logic.md>), the [auction](<docs/Auction principles.md>), [every constant](<docs/Determining the constants.md>), the [security model](docs/Security.md) and the [roadmap](docs/Roadmap.md).

## Status

- **492 tests pass**: 189 in Solidity, 303 in TypeScript, including 8 invariants ([details](docs/Tests.md)).
- **15 attack scripts** replay the findings of the internal audit against a local deployment ([scripts](backend/scripts/attack)).
- **Test network only.** Merion runs on Base Sepolia with test tokens. It has no external audit and is not meant for real funds.

## Credits and licence

Built by sunnywlad, sole developer, in collaboration with a DeFi consultant, as the certification project of the Alyra blockchain developer course (RS6515).

MIT, as stated in the header of each contract.
