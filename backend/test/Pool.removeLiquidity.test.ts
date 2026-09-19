// Functional TypeScript suite for Pool.removeLiquidity().
//
// Why TypeScript/viem rather than Solidity here: same reason as for
// addLiquidity (see Pool.addLiquidity.test.ts), with a shorter user journey.
// Removing liquidity requires no prior `approve`:
// the pool transfers TO the user (no incoming transferFrom to
// authorize), and the LP share holder burns their own shares (the LP ERC-20
// is Pool itself, `_burn` only checks a balance, not an allowance).
// It is still multi-contract orchestration through the ABI: three
// outgoing ERC-20s in the same transaction, plus the LP token.
//
// See test/README.md for the full approach, the list of edge cases
// grouped by function, and why the fixtures below are duplicated
// from Pool.addLiquidity.test.ts rather than shared.

import { network } from "hardhat";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ContractFunctionRevertedError } from "viem";

const { viem, networkHelpers } = await network.create();

// ---------------------------------------------------------------------------
// Contract constants (duplicated here as literals: Pool.sol is frozen for this
// task, these values are not read from the contract).
// ---------------------------------------------------------------------------

const DEAD_ADDRESS = "0x000000000000000000000000000000000000dEaD" as const;
const MINIMUM_LIQUIDITY = 1000n;
// On this suite's fixtures, the reserves are at most 1.25e11: no
// amountsOut can therefore ever reach UINT72_MAX, which makes it an
// unsatisfiable _minOut by construction.
const UINT72_MAX = 2n ** 72n - 1n;
const DEFAULT_FEE_NUM = 5n; // takes over the value of the original Pool.t.sol
const MIN_FEE_NUM = 1n; // _minFeeNum passed to the constructor, cf. PoolTestBase.sol
const ZERO_FEE_NUM = 0n;
const EPOCH_DURATION = 14400n; // 4h, cf. build-auction.md 5.0 bis
const PRIORITY_WINDOW = 12n; // cf. build-auction.md 5.0 bis

// Solidity panic codes used in this suite (Panic(uint256)).
const PANIC_ARITHMETIC_OVERFLOW = 17n; // 0x11 (covers an overflow as well as an underflow)

// ---------------------------------------------------------------------------
// Fixtures and helpers
//
// Duplicated from Pool.addLiquidity.test.ts, deliberately. This file opens
// its own network connection via network.create(): sharing it
// with the other test file would mean sharing the blockchain state and the
// loadFixture cache between two files that run independently, which
// is fragile (see test/README.md for the full discussion).
// ---------------------------------------------------------------------------

async function deployTokensAndPool(feeNum: bigint) {
  const [deployer, depositor, other, treasury] = await viem.getWalletClients();

  const wbtc = await viem.deployContract("MockWrappedBTC", ["Wrapped BTC", "wBTC"]);
  const cbbtc = await viem.deployContract("MockWrappedBTC", ["Coinbase BTC", "cbBTC"]);
  const lbtc = await viem.deployContract("MockWrappedBTC", ["Lombard BTC", "lBTC"]);
  const mrn = await viem.deployContract("MRN", []);
  const tokens = [wbtc, cbbtc, lbtc] as const;

  // The 7th constructor argument, just before _owner, is the MRN address
  // that the Pool uses to pay out the LP rent (I.4).
  const pool = await viem.deployContract("Pool", [
    [wbtc.address, cbbtc.address, lbtc.address],
    EPOCH_DURATION,
    PRIORITY_WINDOW,
    MIN_FEE_NUM,
    feeNum,
    treasury.account.address,
    mrn.address,
    deployer.account.address,
  ]);

  return { deployer, depositor, other, wbtc, cbbtc, lbtc, mrn, tokens, pool };
}

async function deployTokensAndPoolFixture() {
  return deployTokensAndPool(DEFAULT_FEE_NUM);
}

async function deployZeroFeeTokensAndPoolFixture() {
  return deployTokensAndPool(ZERO_FEE_NUM);
}

type PoolFixture = Awaited<ReturnType<typeof deployTokensAndPoolFixture>>;

// Mint `amount` of the 3 tokens to `account` and approve the pool for the same
// amount on each. Used here only to seed the fixtures and
// for the deposit of III.A (an addLiquidity + removeLiquidity round trip):
// removeLiquidity alone needs no approve, see the header comment.
async function mintAndApprove(
  tokens: PoolFixture["tokens"],
  pool: PoolFixture["pool"],
  account: PoolFixture["depositor"],
  amount: bigint,
) {
  for (const token of tokens) {
    await token.write.mint([account.account.address, amount]);
    await token.write.approve([pool.address, amount], { account: account.account });
  }
}

function ceilDiv(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator - 1n) / denominator;
}

// Mint and approve, leg by leg, exactly what a deposit anchored on
// `anchor` will actually pull on each of the three tokens: amounts[i] =
// ceilDiv(_amount * reservesBefore[i], reservesBefore[anchor]) (Pool.sol:108).
async function mintAndApproveForAnchoredDeposit(
  tokens: PoolFixture["tokens"],
  pool: PoolFixture["pool"],
  account: PoolFixture["depositor"],
  anchor: 0n | 1n | 2n,
  amount: bigint,
  reservesBefore: [bigint, bigint, bigint],
) {
  for (let i = 0; i < 3; i++) {
    const legAmount = ceilDiv(amount * reservesBefore[i], reservesBefore[Number(anchor)]);
    await tokens[i].write.mint([account.account.address, legAmount]);
    await tokens[i].write.approve([pool.address, legAmount], { account: account.account });
  }
}

async function readReserves(pool: PoolFixture["pool"]): Promise<[bigint, bigint, bigint]> {
  return [
    await pool.read.reserves([0n]),
    await pool.read.reserves([1n]),
    await pool.read.reserves([2n]),
  ];
}

async function readBalances(
  tokens: PoolFixture["tokens"],
  address: `0x${string}`,
): Promise<[bigint, bigint, bigint]> {
  return [
    await tokens[0].read.balanceOf([address]),
    await tokens[1].read.balanceOf([address]),
    await tokens[2].read.balanceOf([address]),
  ];
}

// Rejects with the Solidity panic `expectedCode`, and checks that it is indeed
// that one. See Pool.addLiquidity.test.ts for the full justification of
// this route (walking up the `cause` chain to a
// ContractFunctionRevertedError, rather than searching for the hex code by regex
// in the error message, which could match anything else).
async function assertPanic(promise: Promise<unknown>, expectedCode: bigint) {
  try {
    await promise;
  } catch (error) {
    let current: unknown = error;
    while (current !== undefined && current !== null) {
      if (current instanceof ContractFunctionRevertedError) {
        assert.deepEqual(
          { errorName: current.data?.errorName, code: current.data?.args?.[0] },
          { errorName: "Panic", code: expectedCode },
          `expected a revert Panic(${expectedCode}), got ${current.data?.errorName}(${current.data?.args})`,
        );
        return;
      }
      current = (current as { cause?: unknown }).cause;
    }
    assert.fail(
      `no ContractFunctionRevertedError found in the error chain; error received: ${String(error)}`,
    );
    return;
  }
  assert.fail(`the function should have reverted with Panic(${expectedCode}), but did not revert`);
}

const SEED_AMOUNT = 100n * 10n ** 8n; // pool seeded at 100 (8 decimals) on each reserve

async function deploySeededPoolFixture() {
  const base = await deployTokensAndPoolFixture();
  const { depositor, tokens, pool } = base;

  // Generous margin for the additional deposits/swaps made in the
  // tests that reuse this fixture.
  const headroom = SEED_AMOUNT * 10n;
  await mintAndApprove(tokens, pool, depositor, headroom);

  await pool.write.addLiquidity([0n, SEED_AMOUNT, 0n], { account: depositor.account });

  return { ...base, seedAmount: SEED_AMOUNT };
}

// Equal-amount seeding (Pool.sol:93): reserves = [1e10, 1e10, 1e10],
// totalSupply = 3e10 (sum of the three legs, share burned to the dead
// address included).
//
// 10% of the seeded pool's totalSupply (3e10 / 10 = 3e9). Chosen because it
// divides the three reserves cleanly: each amountsOut[i] is then
// exactly reserves[i] / 10 = 1e9, with no truncation that would pollute the
// assertions of the nominal case (section II.A).
const BURN_AMOUNT = 3n * 10n ** 9n; // 3 000 000 000
const EXPECTED_NOMINAL_AMOUNTS_OUT: [bigint, bigint, bigint] = [
  SEED_AMOUNT / 10n,
  SEED_AMOUNT / 10n,
  SEED_AMOUNT / 10n,
];

// Fixture dedicated to the imbalanced pool (section II.D). feeNum = 0, by deliberate
// choice: see Pool.addLiquidity.test.ts for the full justification
// (the "10% of the pool" deposits/withdrawals of this section require reserves
// that divide cleanly, which a non-zero feeNum would not guarantee).
//
// Hand calculation: equal seeding, _amount = 1000e8 => reserves =
// [1000e8, 1000e8, 1000e8]. Swap of 250e8, token0 -> token2, feeNum = 0:
//   amountOut = 250e8 * 1000e8 / (250e8 + 1000e8) = 200e8 (exact division)
// Reserves after the swap: [1250e8, 1000e8, 800e8]. token0 becomes the most
// ABUNDANT asset (it received the swap), token2 the SCARCEST (it came out of it).
async function deployImbalancedPoolFixture() {
  const base = await deployZeroFeeTokensAndPoolFixture();
  const { depositor, tokens, pool } = base;

  const seedAmount = 1000n * 10n ** 8n;
  await mintAndApprove(tokens, pool, depositor, seedAmount * 10n);
  await pool.write.addLiquidity([0n, seedAmount, 0n], { account: depositor.account });

  const swapAmount = 250n * 10n ** 8n;
  await pool.write.swap([0n, swapAmount, 2n, 0n], { account: depositor.account });

  return { ...base, seedAmount };
}

// Checks that an account that deposits (anchored on token0) then immediately withdraws all the
// shares obtained never recovers more of `tokenIndex` than it
// spent on that deposit. Factored out here to be called from three
// distinct `it`, one per token: each token is an independent balance
// comparison, hence one test and one assertion each (same reasoning as
// assertCompositionPreservedWhenAnchoredOn in the addLiquidity file).
//
// On this specific pool (freshly seeded, equal reserves), the round trip
// turns out in practice to be exactly lossless: totalSupply is then
// exactly reserves[0] + reserves[1] + reserves[2], which cancels the
// integer truncation in both directions (on deposit as on withdrawal), whatever
// the amount deposited. The assertion below stays a <= and not an ==:
// it is the general property we want to guarantee (never create
// value), and the equality observed here is an accident of this
// specific configuration.
async function assertRoundTripNeverExceedsDeposit(tokenIndex: 0 | 1 | 2) {
  const { pool, tokens, other } = await networkHelpers.loadFixture(deploySeededPoolFixture);
  const reservesBefore = await readReserves(pool);
  const depositAmount = SEED_AMOUNT / 4n; // deposit anchored on token0

  await mintAndApproveForAnchoredDeposit(tokens, pool, other, 0n, depositAmount, reservesBefore);
  const mintedBalanceBeforeDeposit = await tokens[tokenIndex].read.balanceOf([other.account.address]);

  await pool.write.addLiquidity([0n, depositAmount, 0n], { account: other.account });
  const mintedShares = await pool.read.balanceOf([other.account.address]);
  await pool.write.removeLiquidity([mintedShares, [0n, 0n, 0n]], { account: other.account });

  const balanceAfterRoundTrip = await tokens[tokenIndex].read.balanceOf([other.account.address]);
  assert.ok(
    balanceAfterRoundTrip <= mintedBalanceBeforeDeposit,
    `token ${tokenIndex}: balance after round trip=${balanceAfterRoundTrip}, should never exceed the initial deposit=${mintedBalanceBeforeDeposit}`,
  );
}

describe("Pool.removeLiquidity", async function () {

  // ---------------------------------------------------------------------------
  // I] removeLiquidity on a blank pool
  // ---------------------------------------------------------------------------

  describe("I] removeLiquidity on a blank pool", function () {
    describe("A) Reverts", function () {
      it("totalSupply() is 0 on a never-seeded pool: NotBootstrapped, guard before the division", async function () {
        // Explicit guard on totalSupply() == 0 in removeLiquidity:
        // the only state that produces this condition is a pool that has
        // never received a deposit (MINIMUM_LIQUIDITY is burned to the
        // dead address on the first deposit, so totalSupply() can no
        // longer fall back to zero once the pool is seeded). The guard
        // replaces the division-by-zero panic 0x12 that used to trigger
        // before, to align with the other named failure paths.
        const { pool, depositor } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await viem.assertions.revertWithCustomError(
          pool.write.removeLiquidity([SEED_AMOUNT / 10n, [0n, 0n, 0n]], { account: depositor.account }),
          pool,
          "NotBootstrapped",
        );
      });
    });
  });

  // ---------------------------------------------------------------------------
  // II] removeLiquidity on a seeded pool
  // ---------------------------------------------------------------------------

  describe("II] removeLiquidity on a seeded pool", function () {
    describe("A) Nominal case", function () {
      it("the withdrawer receives 10% of each reserve on the three tokens", async function () {
        const { pool, tokens, depositor } = await networkHelpers.loadFixture(deploySeededPoolFixture);
        const balancesBefore = await readBalances(tokens, depositor.account.address);

        await pool.write.removeLiquidity([BURN_AMOUNT, [0n, 0n, 0n]], { account: depositor.account });

        const balancesAfter = await readBalances(tokens, depositor.account.address);
        const received = balancesBefore.map((before, i) => balancesAfter[i] - before);
        assert.deepEqual(
          received,
          EXPECTED_NOMINAL_AMOUNTS_OUT,
          `received=[${received}], expected=[${EXPECTED_NOMINAL_AMOUNTS_OUT}] (10% of each reserve)`,
        );
      });

      it("each reserve decreases by exactly what the withdrawer received", async function () {
        // Conservation: we compare two on-chain reads (the delta of the
        // reserves and the delta of the withdrawer's balance) without reimplementing the
        // internal formula (Pool.sol:125) in TS.
        const { pool, tokens, depositor } = await networkHelpers.loadFixture(deploySeededPoolFixture);
        const reservesBefore = await readReserves(pool);
        const balancesBefore = await readBalances(tokens, depositor.account.address);

        await pool.write.removeLiquidity([BURN_AMOUNT, [0n, 0n, 0n]], { account: depositor.account });

        const reservesAfter = await readReserves(pool);
        const balancesAfter = await readBalances(tokens, depositor.account.address);
        const reserveDrop = reservesBefore.map((before, i) => before - reservesAfter[i]);
        const received = balancesBefore.map((before, i) => balancesAfter[i] - before);
        assert.deepEqual(
          reserveDrop,
          received,
          `reserve drop=[${reserveDrop}], received by the withdrawer=[${received}]: these two on-chain reads should be identical`,
        );
      });

      it("the pool's balance in each of the three tokens decreases by the same amounts", async function () {
        const { pool, tokens, depositor } = await networkHelpers.loadFixture(deploySeededPoolFixture);
        const poolBalancesBefore = await readBalances(tokens, pool.address);
        const depositorBalancesBefore = await readBalances(tokens, depositor.account.address);

        await pool.write.removeLiquidity([BURN_AMOUNT, [0n, 0n, 0n]], { account: depositor.account });

        const poolBalancesAfter = await readBalances(tokens, pool.address);
        const depositorBalancesAfter = await readBalances(tokens, depositor.account.address);
        const poolDrop = poolBalancesBefore.map((before, i) => before - poolBalancesAfter[i]);
        const received = depositorBalancesBefore.map((before, i) => depositorBalancesAfter[i] - before);
        assert.deepEqual(
          poolDrop,
          received,
          `drop in the pool's balance=[${poolDrop}], received by the withdrawer=[${received}]: these two on-chain reads should be identical`,
        );
      });

      it("the withdrawer's LP shares decrease by _burnedShares", async function () {
        const { pool, depositor } = await networkHelpers.loadFixture(deploySeededPoolFixture);
        const sharesBefore = await pool.read.balanceOf([depositor.account.address]);

        await pool.write.removeLiquidity([BURN_AMOUNT, [0n, 0n, 0n]], { account: depositor.account });

        const sharesAfter = await pool.read.balanceOf([depositor.account.address]);
        const burned = sharesBefore - sharesAfter;
        assert.equal(
          burned,
          BURN_AMOUNT,
          `shares burned=${burned} (before=${sharesBefore}, after=${sharesAfter}), expected ${BURN_AMOUNT}`,
        );
      });

      it("totalSupply() decreases by _burnedShares", async function () {
        const { pool, depositor } = await networkHelpers.loadFixture(deploySeededPoolFixture);
        const supplyBefore = await pool.read.totalSupply();

        await pool.write.removeLiquidity([BURN_AMOUNT, [0n, 0n, 0n]], { account: depositor.account });

        const supplyAfter = await pool.read.totalSupply();
        const burned = supplyBefore - supplyAfter;
        assert.equal(
          burned,
          BURN_AMOUNT,
          `totalSupply decreased by ${burned} (before=${supplyBefore}, after=${supplyAfter}), expected ${BURN_AMOUNT}`,
        );
      });

      it("the amountsOut return value equals the three amounts transferred", async function () {
        // Chosen route: pool.simulate.removeLiquidity(...) runs a call
        // (eth_call) without sending a transaction, and returns { result,
        // request }; result is the ABI-decoded return value of the
        // function, exactly what the corresponding `write` would produce.
        //
        // Hard-coded values (hand calculation): cachedReserves =
        // [1e10, 1e10, 1e10], supply = 3e10, _burnedShares = BURN_AMOUNT
        // (3e9, 10% of supply) => amountsOut[i] = reserves[i] * 3e9 / 3e10
        // = reserves[i] / 10, i.e. [1e9, 1e9, 1e9].
        const { pool, depositor } = await networkHelpers.loadFixture(deploySeededPoolFixture);

        const { result: amountsOut } = await pool.simulate.removeLiquidity([BURN_AMOUNT, [0n, 0n, 0n]], {
          account: depositor.account.address,
        });

        assert.deepEqual(
          amountsOut,
          EXPECTED_NOMINAL_AMOUNTS_OUT,
          `simulated amountsOut=[${amountsOut}], expected=[${EXPECTED_NOMINAL_AMOUNTS_OUT}] (hand calculation in comment)`,
        );
      });

      it("the RemovedLiquidity event is emitted with the right arguments", async function () {
        const { pool, depositor } = await networkHelpers.loadFixture(deploySeededPoolFixture);

        await viem.assertions.emitWithArgs(
          pool.write.removeLiquidity([BURN_AMOUNT, [0n, 0n, 0n]], { account: depositor.account }),
          pool,
          "RemovedLiquidity",
          [depositor.account.address, EXPECTED_NOMINAL_AMOUNTS_OUT, BURN_AMOUNT],
        );
      });

      it("the dead address keeps its MINIMUM_LIQUIDITY shares after a withdrawal", async function () {
        const { pool, depositor } = await networkHelpers.loadFixture(deploySeededPoolFixture);

        await pool.write.removeLiquidity([BURN_AMOUNT, [0n, 0n, 0n]], { account: depositor.account });

        const deadBalance = await pool.read.balanceOf([DEAD_ADDRESS]);
        assert.equal(
          deadBalance,
          MINIMUM_LIQUIDITY,
          `dead address LP balance=${deadBalance}, expected ${MINIMUM_LIQUIDITY} (removeLiquidity only touches the withdrawer's balance)`,
        );
      });
    });

    describe("B) Reverts", function () {
      it("_burnedShares greater than the withdrawer's LP balance: ERC20InsufficientBalance", async function () {
        // The error comes from Pool itself: Pool IS the LP token (it inherits
        // ERC20), _burn reverts with the standard ERC20 error.
        const { pool, depositor } = await networkHelpers.loadFixture(deploySeededPoolFixture);
        const balance = await pool.read.balanceOf([depositor.account.address]);

        await viem.assertions.revertWithCustomError(
          pool.write.removeLiquidity([balance + 1n, [0n, 0n, 0n]], { account: depositor.account }),
          pool,
          "ERC20InsufficientBalance",
        );
      });

      it("an account with no shares at all cannot withdraw: ERC20InsufficientBalance", async function () {
        const { pool, other } = await networkHelpers.loadFixture(deploySeededPoolFixture);

        await viem.assertions.revertWithCustomError(
          pool.write.removeLiquidity([1n, [0n, 0n, 0n]], { account: other.account }),
          pool,
          "ERC20InsufficientBalance",
        );
      });

      it("_minOut[0] strictly greater than the outgoing amount: BadSlippage", async function () {
        const { pool, depositor } = await networkHelpers.loadFixture(deploySeededPoolFixture);
        const tooHighMinOut = EXPECTED_NOMINAL_AMOUNTS_OUT[0] + 1n;

        await viem.assertions.revertWithCustomError(
          pool.write.removeLiquidity([BURN_AMOUNT, [tooHighMinOut, 0n, 0n]], { account: depositor.account }),
          pool,
          "BadSlippage",
        );
      });

      it("_minOut[1] strictly greater than the outgoing amount: BadSlippage", async function () {
        // The require lives in the loop (Pool.sol:124-127): index 1
        // is reached only after index 0 has already passed its own
        // require, so _minOut[0] must remain satisfiable here.
        const { pool, depositor } = await networkHelpers.loadFixture(deploySeededPoolFixture);
        const tooHighMinOut = EXPECTED_NOMINAL_AMOUNTS_OUT[1] + 1n;

        await viem.assertions.revertWithCustomError(
          pool.write.removeLiquidity([BURN_AMOUNT, [0n, tooHighMinOut, 0n]], { account: depositor.account }),
          pool,
          "BadSlippage",
        );
      });

      it("_minOut[2] strictly greater than the outgoing amount: BadSlippage", async function () {
        const { pool, depositor } = await networkHelpers.loadFixture(deploySeededPoolFixture);
        const tooHighMinOut = EXPECTED_NOMINAL_AMOUNTS_OUT[2] + 1n;

        await viem.assertions.revertWithCustomError(
          pool.write.removeLiquidity([BURN_AMOUNT, [0n, 0n, tooHighMinOut]], { account: depositor.account }),
          pool,
          "BadSlippage",
        );
      });

      it("withdrawal too large AND _minOut too demanding: BadSlippage before ERC20InsufficientBalance", async function () {
        // The slippage loop (Pool.sol:124-127) runs entirely
        // before the _burn (Pool.sol:129): a call that violates both guards
        // must fail with BadSlippage, never with ERC20InsufficientBalance.
        // UINT72_MAX as _minOut[0] is impossible to satisfy whatever
        // _burnedShares is, since the reserves are uint72: amountsOut[0]
        // can never reach it.
        const { pool, depositor } = await networkHelpers.loadFixture(deploySeededPoolFixture);
        const balance = await pool.read.balanceOf([depositor.account.address]);

        await viem.assertions.revertWithCustomError(
          pool.write.removeLiquidity([balance + 1n, [UINT72_MAX, 0n, 0n]], { account: depositor.account }),
          pool,
          "BadSlippage",
        );
      });

      it("_burnedShares greater than totalSupply: panic 0x11, the reserve decrement underflows before the _burn", async function () {
        // The reserve decrement loop (Pool.sol:124-127) runs
        // before the _burn (Pool.sol:129). If _burnedShares exceeds
        // totalSupply(), amountsOut[i] = reserves[i] * _burnedShares / supply
        // exceeds reserves[i] itself, and reserves[i] -= uint72(amountsOut[i])
        // underflows before _burn has any chance to raise
        // ERC20InsufficientBalance. The call therefore fails with an arithmetic
        // panic (0x11), not with the ERC-20 error one would
        // intuitively expect from an insufficient balance.
        // Hand calculation: reserves = [1e10, 1e10, 1e10], supply = 3e10,
        // burned = 2 * supply = 6e10
        //   amountsOut[0] = 1e10 * 6e10 / 3e10 = 2e10, greater than
        //   reserves[0] = 1e10: the decrement underflows from the first index.
        //
        // Why the two neighboring tests do not reach it: the test
        // "_burnedShares greater than the LP balance" (II.B, above) uses
        // `balance + 1n`, which stays strictly below totalSupply() (the
        // depositor never holds the whole supply, the dead
        // address keeps MINIMUM_LIQUIDITY of it); and burning exactly
        // totalSupply() (II.C.3, "nobody can burn...") gives
        // amountsOut[i] == reserves[i], a decrement to zero without underflow,
        // which therefore fails with ERC20InsufficientBalance at the following _burn.
        const { pool, depositor } = await networkHelpers.loadFixture(deploySeededPoolFixture);
        const totalSupply = await pool.read.totalSupply();
        const burned = 2n * totalSupply;

        await assertPanic(
          pool.write.removeLiquidity([burned, [0n, 0n, 0n]], { account: depositor.account }),
          PANIC_ARITHMETIC_OVERFLOW,
        );
      });
    });

    describe("C) Edge cases", function () {
      it("_minOut exactly equal to the outgoing amounts is accepted", async function () {
        const { pool, depositor } = await networkHelpers.loadFixture(deploySeededPoolFixture);

        await assert.doesNotReject(
          pool.write.removeLiquidity([BURN_AMOUNT, EXPECTED_NOMINAL_AMOUNTS_OUT], { account: depositor.account }),
          "a _minOut equal to the outgoing amounts should not revert",
        );
      });

      describe("1) _burnedShares == 0", function () {
        it("transfers no token (withdrawer's balances unchanged)", async function () {
          const { pool, tokens, depositor } = await networkHelpers.loadFixture(deploySeededPoolFixture);
          const balancesBefore = await readBalances(tokens, depositor.account.address);

          await pool.write.removeLiquidity([0n, [0n, 0n, 0n]], { account: depositor.account });

          const balancesAfter = await readBalances(tokens, depositor.account.address);
          assert.deepEqual(
            balancesAfter,
            balancesBefore,
            `the withdrawer's balances should not change: before=[${balancesBefore}], after=[${balancesAfter}]`,
          );
        });

        it("leaves the three reserves unchanged", async function () {
          const { pool, depositor } = await networkHelpers.loadFixture(deploySeededPoolFixture);
          const reservesBefore = await readReserves(pool);

          await pool.write.removeLiquidity([0n, [0n, 0n, 0n]], { account: depositor.account });

          const reservesAfter = await readReserves(pool);
          assert.deepEqual(
            reservesAfter,
            reservesBefore,
            `the reserves should not change: before=[${reservesBefore}], after=[${reservesAfter}]`,
          );
        });

        it("leaves totalSupply() unchanged", async function () {
          const { pool, depositor } = await networkHelpers.loadFixture(deploySeededPoolFixture);
          const supplyBefore = await pool.read.totalSupply();

          await pool.write.removeLiquidity([0n, [0n, 0n, 0n]], { account: depositor.account });

          const supplyAfter = await pool.read.totalSupply();
          assert.equal(
            supplyAfter,
            supplyBefore,
            `totalSupply should not change: before=${supplyBefore}, after=${supplyAfter}`,
          );
        });

        it("still emits RemovedLiquidity, with three zero amounts", async function () {
          const { pool, depositor } = await networkHelpers.loadFixture(deploySeededPoolFixture);

          await viem.assertions.emitWithArgs(
            pool.write.removeLiquidity([0n, [0n, 0n, 0n]], { account: depositor.account }),
            pool,
            "RemovedLiquidity",
            [depositor.account.address, [0n, 0n, 0n], 0n],
          );
        });
      });

      describe("2) Integer rounding, always in favor of the pool", function () {
        it("burning a single share returns no token", async function () {
          // This is the project's rounding rule: what the pool pays out is
          // always truncated downward (Solidity integer division), the
          // residual value stays with the other LPs rather than being
          // rounded to the withdrawer's benefit.
          // Hand calculation: reserves[i] * _burnedShares / supply, with
          // reserves = [1e10, 1e10, 1e10] and supply = 3e10:
          //   each leg: 1e10 * 1 / 3e10 = 0.333... -> 0
          // All three truncate to 0.
          const { pool, tokens, depositor } = await networkHelpers.loadFixture(deploySeededPoolFixture);
          const balancesBefore = await readBalances(tokens, depositor.account.address);

          await pool.write.removeLiquidity([1n, [0n, 0n, 0n]], { account: depositor.account });

          const balancesAfter = await readBalances(tokens, depositor.account.address);
          assert.deepEqual(
            balancesAfter,
            balancesBefore,
            `burning 1 share should return no token: before=[${balancesBefore}], after=[${balancesAfter}]`,
          );
        });

        it("the burned share still disappears from totalSupply", async function () {
          const { pool, depositor } = await networkHelpers.loadFixture(deploySeededPoolFixture);
          const supplyBefore = await pool.read.totalSupply();

          await pool.write.removeLiquidity([1n, [0n, 0n, 0n]], { account: depositor.account });

          const supplyAfter = await pool.read.totalSupply();
          const burned = supplyBefore - supplyAfter;
          assert.equal(
            burned,
            1n,
            `the withdrawer pays 1 share and receives nothing in return: totalSupply should still drop by 1 (before=${supplyBefore}, after=${supplyAfter})`,
          );
        });
      });

      describe("3) Full withdrawal and share ownership", function () {
        it("withdrawing all of one's shares leaves a non-zero residue in each reserve", async function () {
          // This is the first-depositor anti-inflation protection, observable
          // here: the pool never empties completely, even when its
          // sole holder of "free" shares (outside the dead address) withdraws
          // everything they own.
          // Hand calculation: reserves = [1e10, 1e10, 1e10], totalSupply = 3e10
          //   burned = totalSupply - MINIMUM_LIQUIDITY
          //          = 30 000 000 000 - 1000 = 29 999 999 000
          //   amountsOut[i] = reserves[i] * burned / totalSupply
          //     each leg: 1e10 * 29 999 999 000 / 3e10 = 9 999 999 666 (truncated)
          //   residue[i] = reserves[i] - amountsOut[i]
          //     each leg: 1e10 - 9 999 999 666 = 334
          const { pool, depositor } = await networkHelpers.loadFixture(deploySeededPoolFixture);
          const fullBalance = await pool.read.balanceOf([depositor.account.address]);

          await pool.write.removeLiquidity([fullBalance, [0n, 0n, 0n]], { account: depositor.account });

          const reservesAfter = await readReserves(pool);
          const expectedResidual: [bigint, bigint, bigint] = [334n, 334n, 334n];
          assert.deepEqual(
            reservesAfter,
            expectedResidual,
            `reserves after full withdrawal of the free balance=[${reservesAfter}], expected=[${expectedResidual}] (hand calculation in comment)`,
          );
        });

        it("nobody can burn the shares held by the dead address", async function () {
          // The dead address has no key: these MINIMUM_LIQUIDITY shares are
          // lost by construction. No account holds totalSupply() on its
          // own (the depositor holds at most totalSupply() -
          // MINIMUM_LIQUIDITY), so trying to burn the whole
          // supply fails with an ordinary insufficient-balance error.
          const { pool, depositor } = await networkHelpers.loadFixture(deploySeededPoolFixture);
          const totalSupply = await pool.read.totalSupply();

          await viem.assertions.revertWithCustomError(
            pool.write.removeLiquidity([totalSupply, [0n, 0n, 0n]], { account: depositor.account }),
            pool,
            "ERC20InsufficientBalance",
          );
        });

        it("a holder who received their shares by a plain ERC-20 transfer can withdraw", async function () {
          // The LP token is an ordinary transferable share: removeLiquidity
          // has no access control, it only checks the LP balance of
          // msg.sender at the time of the call, no matter how that balance
          // was obtained (mint via addLiquidity, or plain transfer).
          //
          // Assertion on what they actually receive, not merely on
          // the absence of a revert: `other` burns BURN_AMOUNT on the seeded
          // pool, hence the same amounts as in the nominal case (II.A).
          const { pool, tokens, depositor, other } = await networkHelpers.loadFixture(deploySeededPoolFixture);
          await pool.write.transfer([other.account.address, BURN_AMOUNT], { account: depositor.account });
          const balancesBefore = await readBalances(tokens, other.account.address);

          await pool.write.removeLiquidity([BURN_AMOUNT, [0n, 0n, 0n]], { account: other.account });

          const balancesAfter = await readBalances(tokens, other.account.address);
          const received = balancesBefore.map((before, i) => balancesAfter[i] - before);
          assert.deepEqual(
            received,
            EXPECTED_NOMINAL_AMOUNTS_OUT,
            `received by the transferee holder=[${received}], expected=[${EXPECTED_NOMINAL_AMOUNTS_OUT}] (same amounts as in the nominal case, same _burnedShares)`,
          );
        });
      });

      describe("4) Successive withdrawals", function () {
        it("two successive withdrawals of the same number of shares return exactly the same amounts", async function () {
          // It is the ratio reserves[i] / totalSupply that is invariant under
          // a withdrawal: both drop by the same fraction (the one
          // the burned shares represent in the total supply), so the
          // value of a share does not move. A withdrawal neither dilutes nor enriches
          // the remaining holders; two identical withdrawals must therefore
          // return exactly the same amounts.
          // Hand calculation: reserves = [1e10, 1e10, 1e10], supply = 3e10.
          //   1st withdrawal (BURN_AMOUNT = 3e9):
          //     amountsOut = [1e10 * 3e9/3e10, ...] = [1e9, 1e9, 1e9]
          //   after: reserves = [9e9, 9e9, 9e9], supply = 2.7e10
          //   2nd withdrawal: amountsOut[i] = reserves[i] * 3e9 / 2.7e10 = reserves[i] / 9
          //              = [1e9, 1e9, 1e9] (identical)
          const { pool, tokens, depositor } = await networkHelpers.loadFixture(deploySeededPoolFixture);

          const balancesBeforeFirst = await readBalances(tokens, depositor.account.address);
          await pool.write.removeLiquidity([BURN_AMOUNT, [0n, 0n, 0n]], { account: depositor.account });
          const balancesAfterFirst = await readBalances(tokens, depositor.account.address);
          const receivedFirst = balancesBeforeFirst.map((before, i) => balancesAfterFirst[i] - before);

          await pool.write.removeLiquidity([BURN_AMOUNT, [0n, 0n, 0n]], { account: depositor.account });
          const balancesAfterSecond = await readBalances(tokens, depositor.account.address);
          const receivedSecond = balancesAfterFirst.map((before, i) => balancesAfterSecond[i] - before);

          // We compare the second withdrawal to the nominal-case constant rather than
          // to the first withdrawal: comparing the two withdrawals with each other
          // would pass just as well if both returned zero, whereas the
          // constant also pins down the expected value. The message still reports
          // both triplets, since their equality is the property
          // under test.
          assert.deepEqual(
            receivedSecond,
            EXPECTED_NOMINAL_AMOUNTS_OUT,
            `2nd withdrawal=[${receivedSecond}], 1st withdrawal=[${receivedFirst}]: two withdrawals of the same number of shares should return exactly the same amounts, here [${EXPECTED_NOMINAL_AMOUNTS_OUT}]`,
          );
        });
      });
    });

    describe("D) Imbalanced pool", function () {
      describe("1) Composition and proportionality", function () {
        it("a withdrawal of 10% of totalSupply returns 10% of each reserve", async function () {
          const { pool, tokens, depositor } = await networkHelpers.loadFixture(deployImbalancedPoolFixture);
          const supplyBefore = await pool.read.totalSupply();
          const balancesBefore = await readBalances(tokens, depositor.account.address);
          const burnedShares = supplyBefore / 10n;

          await pool.write.removeLiquidity([burnedShares, [0n, 0n, 0n]], { account: depositor.account });

          const balancesAfter = await readBalances(tokens, depositor.account.address);
          const received = balancesBefore.map((before, i) => balancesAfter[i] - before);
          assert.deepEqual(
            received,
            [12_500_000_000n, 10_000_000_000n, 8_000_000_000n],
            `received=[${received}], expected 10% of the reserves [1250e8, 1000e8, 800e8]`,
          );
        });

        it("a withdrawal does not change the pool's composition", async function () {
          // AMM property independent of the internal formula: withdrawing 10%
          // of totalSupply must lower each reserve by exactly
          // 10%, hence leave the ratio between the three reserves unchanged.
          // We compare two on-chain reads (reserves before and after),
          // without reimplementing Pool.sol:125.
          const { pool, depositor } = await networkHelpers.loadFixture(deployImbalancedPoolFixture);
          const supplyBefore = await pool.read.totalSupply();
          const reservesBefore = await readReserves(pool);
          const burnedShares = supplyBefore / 10n;

          await pool.write.removeLiquidity([burnedShares, [0n, 0n, 0n]], { account: depositor.account });

          const reservesAfter = await readReserves(pool);
          const expectedReservesAfter = reservesBefore.map((r) => r - r / 10n) as [bigint, bigint, bigint];
          assert.deepEqual(
            reservesAfter,
            expectedReservesAfter,
            `composition changed by the withdrawal: before=[${reservesBefore}], after=[${reservesAfter}], expected=[${expectedReservesAfter}]`,
          );
        });

        it("a withdrawal returns strictly more of the abundant token than of the scarce one", async function () {
          const { pool, tokens, depositor } = await networkHelpers.loadFixture(deployImbalancedPoolFixture);
          const supplyBefore = await pool.read.totalSupply();
          const balancesBefore = await readBalances(tokens, depositor.account.address);
          const burnedShares = supplyBefore / 10n;

          await pool.write.removeLiquidity([burnedShares, [0n, 0n, 0n]], { account: depositor.account });

          const balancesAfter = await readBalances(tokens, depositor.account.address);
          const receivedAbundant = balancesAfter[0] - balancesBefore[0]; // token0 = abundant asset (1250e8)
          const receivedRare = balancesAfter[2] - balancesBefore[2]; // token2 = scarce asset (800e8)
          assert.ok(
            receivedAbundant > receivedRare,
            `abundant token should return more: abundant=${receivedAbundant}, scarce=${receivedRare}`,
          );
        });
      });

      describe("2) Quantified consequence of the imbalance (hand calculation)", function () {
        it("burning 7,000,000,003 shares returns three amounts truncated downward", async function () {
          // reserves = [1250e8, 1000e8, 800e8] (cf. fixture)
          // totalSupply = 300 000 000 000 (= 3 * seedAmount, fixed since
          // the seeding: the swap that imbalances the fixture mints and burns
          // no LP share)
          // amountsOut[i] = reserves[i] * 7 000 000 003 / 300 000 000 000
          //   token0 : 125 000 000 000 * 7 000 000 003 / 300 000 000 000 = 2 916 666 667 (truncated)
          //   token1 : 100 000 000 000 * 7 000 000 003 / 300 000 000 000 = 2 333 333 334 (truncated)
          //   token2 :  80 000 000 000 * 7 000 000 003 / 300 000 000 000 = 1 866 666 667 (truncated)
          const { pool, tokens, depositor } = await networkHelpers.loadFixture(deployImbalancedPoolFixture);
          const balancesBefore = await readBalances(tokens, depositor.account.address);
          const burnedShares = 7_000_000_003n;

          await pool.write.removeLiquidity([burnedShares, [0n, 0n, 0n]], { account: depositor.account });

          const balancesAfter = await readBalances(tokens, depositor.account.address);
          const received = balancesBefore.map((before, i) => balancesAfter[i] - before);
          assert.deepEqual(
            received,
            [2_916_666_667n, 2_333_333_334n, 1_866_666_667n],
            `received=[${received}], expected=[2916666667n, 2333333334n, 1866666667n] (hand calculation in comment)`,
          );
        });
      });

      describe("3) Event with distinct amounts", function () {
        it("RemovedLiquidity carries three distinct amountsOut on an imbalanced pool", async function () {
          // Same values as the hard-coded test above.
          const { pool, depositor } = await networkHelpers.loadFixture(deployImbalancedPoolFixture);
          const burnedShares = 7_000_000_003n;

          await viem.assertions.emitWithArgs(
            pool.write.removeLiquidity([burnedShares, [0n, 0n, 0n]], { account: depositor.account }),
            pool,
            "RemovedLiquidity",
            [depositor.account.address, [2_916_666_667n, 2_333_333_334n, 1_866_666_667n], burnedShares],
          );
        });
      });
    });
  });

  // ---------------------------------------------------------------------------
  // III] Conservation properties
  // ---------------------------------------------------------------------------

  describe("III] Conservation properties", function () {
    describe("A) Round trip addLiquidity then removeLiquidity", function () {
      it("token0: never recovers more than what was deposited", async function () {
        await assertRoundTripNeverExceedsDeposit(0);
      });

      it("token1: never recovers more than what was deposited", async function () {
        await assertRoundTripNeverExceedsDeposit(1);
      });

      it("token2: never recovers more than what was deposited", async function () {
        await assertRoundTripNeverExceedsDeposit(2);
      });
    });

    describe("B) Fees go back to the LPs", function () {
      it("after a round trip of swaps of one third, the depositor withdraws more than their initial deposit", async function () {
        // In v1 the three wrapped BTCs are treated 1:1 (no price conversion
        // between wBTC/cbBTC/lBTC in the contract): this is an
        // assumption the project makes, which makes the sum of the three amounts
        // comparable to a BTC total, and therefore comparable to the total deposited.
        const { pool, tokens, depositor, other } = await networkHelpers.loadFixture(deploySeededPoolFixture);

        // `other` does a round trip of swaps (token0 -> token1 then
        // token1 -> token0). feeNum = 5 (0.5%) on each swap: the unconverted
        // portion of the input amount (see Pool.sol:139-140) stays
        // in the reserves, to the LPs' benefit.
        const swapAmount = SEED_AMOUNT / 10n;
        await tokens[0].write.mint([other.account.address, swapAmount]);
        await tokens[0].write.approve([pool.address, swapAmount], { account: other.account });
        await pool.write.swap([0n, swapAmount, 1n, 0n], { account: other.account });

        const otherToken1Balance = await tokens[1].read.balanceOf([other.account.address]);
        await tokens[1].write.approve([pool.address, otherToken1Balance], { account: other.account });
        await pool.write.swap([1n, otherToken1Balance, 0n, 0n], { account: other.account });

        // `depositor` withdraws their entire free balance. They cannot recover
        // the fraction held by the dead address (MINIMUM_LIQUIDITY), so
        // the comparison is on the delta of their balance around THAT call
        // only (not their absolute balance, which still includes the
        // "headroom" margin minted by the fixture and never spent).
        const depositorShares = await pool.read.balanceOf([depositor.account.address]);
        const balancesBeforeWithdraw = await readBalances(tokens, depositor.account.address);

        await pool.write.removeLiquidity([depositorShares, [0n, 0n, 0n]], { account: depositor.account });

        const balancesAfterWithdraw = await readBalances(tokens, depositor.account.address);
        const received = balancesBeforeWithdraw.map((before, i) => balancesAfterWithdraw[i] - before);
        const totalReceived = received[0] + received[1] + received[2];
        // Sum of the three legs deposited at seeding (equal amounts):
        // 3 * SEED_AMOUNT.
        const totalDeposited = 3n * SEED_AMOUNT;
        assert.ok(
          totalReceived > totalDeposited,
          `total received=${totalReceived} (sum of the 3 tokens), should exceed the total deposited=${totalDeposited} thanks to the fees accumulated by the round trip of swaps`,
        );
      });
    });
  });
});
