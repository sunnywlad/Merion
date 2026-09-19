// Functional TypeScript suite for Pool.swap().
//
// Why TypeScript/viem rather than Solidity here: same reason as for
// addLiquidity and removeLiquidity (see test/README.md). On swap, the
// user journey is the shortest of the three: an account that already holds
// the input token approves it ONCE (no triple approve
// as for addLiquidity), then sends the call; the pool transfers it the
// output token in return, in the same transaction. It is still
// orchestration through the ABI: two different ERC-20s (input and
// output) move in the same call, with real accounts and real
// balances, not a test contract that plays the token holder itself.
//
// See test/README.md for the full approach, the list of edge cases
// grouped by function, and why the fixtures below are duplicated
// from Pool.addLiquidity.test.ts / Pool.removeLiquidity.test.ts rather than
// shared.

import { network } from "hardhat";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ContractFunctionRevertedError } from "viem";

const { viem, networkHelpers } = await network.create();

// ---------------------------------------------------------------------------
// Contract constants (duplicated here as literals: Pool.sol is frozen for this
// task, these values are not read from the contract).
// ---------------------------------------------------------------------------

const UINT72_MAX = 2n ** 72n - 1n;
const DEFAULT_FEE_NUM = 5n; // takes over the value of the original Pool.t.sol
const MIN_FEE_NUM = 1n; // _minFeeNum passed to the constructor, cf. PoolTestBase.sol
const ZERO_FEE_NUM = 0n;
const EPOCH_DURATION = 14400n; // 4h, cf. build-auction.md 5.0 bis
const PRIORITY_WINDOW = 12n; // cf. build-auction.md 5.0 bis

// Solidity panic codes used in this suite (Panic(uint256)).
const PANIC_DIVISION_BY_ZERO = 18n; // 0x12
const PANIC_ARRAY_OUT_OF_BOUNDS_ACCESS = 50n; // 0x32

// ---------------------------------------------------------------------------
// Fixtures and helpers
//
// Duplicated from Pool.removeLiquidity.test.ts, deliberately. This file
// opens its own network connection via network.create(): sharing it with
// the other test files would mean sharing the blockchain state and the
// loadFixture cache between files that run independently, which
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
// amount on each. Used here only to seed the fixtures
// (addLiquidity does require all three approves): a swap alone never
// needs more than one approved token, see mintAndApproveSingleToken.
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

// Mint `amount` of ONE SINGLE token (the one at index `tokenIndex`) to `account`
// and approve the pool for the same amount on that single token. This is the
// real journey of a swapper: swap() does only one incoming transferFrom,
// on the token at index _indexIn, so there is never any reason
// to approve the other two.
async function mintAndApproveSingleToken(
  tokens: PoolFixture["tokens"],
  pool: PoolFixture["pool"],
  account: PoolFixture["other"],
  tokenIndex: 0 | 1 | 2,
  amount: bigint,
) {
  await tokens[tokenIndex].write.mint([account.account.address, amount]);
  await tokens[tokenIndex].write.approve([pool.address, amount], { account: account.account });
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

// Same seeding as deploySeededPoolFixture, but feeNum = 0: needed by the
// test that compares, for the same input, the amount returned by a zero-fee pool
// with that of a feeNum = 5 pool (II.D), which a single pool cannot
// show on its own.
async function deployZeroFeeSeededPoolFixture() {
  const base = await deployZeroFeeTokensAndPoolFixture();
  const { depositor, tokens, pool } = base;

  const headroom = SEED_AMOUNT * 10n;
  await mintAndApprove(tokens, pool, depositor, headroom);

  await pool.write.addLiquidity([0n, SEED_AMOUNT, 0n], { account: depositor.account });

  return { ...base, seedAmount: SEED_AMOUNT };
}

// _amount of the nominal case (II.A): 10% of SEED_AMOUNT, chosen as in
// removeLiquidity for its clean calculation.
const NOMINAL_SWAP_AMOUNT_IN = SEED_AMOUNT / 10n; // 1 000 000 000

// I.2: fees migrate out of the reserves: the "base" share of the swap
// (protocolCut + managerCut) stays in the pool but no longer goes into
// reserves[_indexIn]. The reserve therefore receives _amount minus the base share,
// and the following constants serve the tests that verify it.
const FEE_NUM = 5n; // _nominalFeeNum on the fixture
const FEE_DEN = 10_000n;
const PROTOCOL_FEE_BPS = 1_000n;
const SPLIT_DEN = 10_000n;
// baseAmount = _amount * FEE_NUM / FEE_DEN = 1e9 * 5 / 10000 = 500_000
// protocolCut = baseAmount * PROTOCOL_FEE_BPS / SPLIT_DEN = 500_000 * 1000 / 10000 = 50_000
// managerCut = 0 (no manager on this fixture)
// reserves[0] += 1e9 - 50_000 = 999_950_000
// I.2: end of the migration.
const PROTOCOL_CUT_NOMINAL = (NOMINAL_SWAP_AMOUNT_IN * FEE_NUM / FEE_DEN) * PROTOCOL_FEE_BPS / SPLIT_DEN;
const MANAGER_CUT_NOMINAL = 0n; // no manager on this suite
const RESERVE_IN_GAIN_NOMINAL = NOMINAL_SWAP_AMOUNT_IN - PROTOCOL_CUT_NOMINAL - MANAGER_CUT_NOMINAL;

// Equal-amount seeding (Pool.sol:93): reserves = [1e10, 1e10, 1e10].
// Hand calculation (feeNum = 5, FEE_DEN = 10000, any pair,
// since the three reserves are identical):
//   feeAmount = 1e9 * 5 / 10000 = 500 000
//   amountAfterFee = 1e9 - 500 000 = 999 500 000
//   amountOut = 999 500 000 * 1e10 / (999 500 000 + 1e10)
//             = 9 995 000 000 000 000 000 / 10 999 500 000
//             = 908 677 667 (rounded down)
// Unlike the earlier weighted seeding, this value now holds
// for all SIX pairs alike: the three starting reserves are
// identical, so reserveIn == reserveOut for any pair.
const NOMINAL_SWAP_AMOUNT_OUT = 908_677_667n;

// Fixture dedicated to the imbalanced pool (section II.E and II.F). feeNum = 0, by
// deliberate choice, as in the two other files of the suite: the
// amounts hard-coded in II.E/II.F assume exact reserves, which a
// non-zero feeNum would not guarantee.
//
// Hand calculation: equal seeding, _amount = 1000e8 => reserves =
// [1000e8, 1000e8, 1000e8]. Swap of 250e8, token0 -> token2, feeNum = 0:
//   amountOut = 250e8 * 1000e8 / (250e8 + 1000e8) = 200e8 (exact division)
// Reserves after the swap: [1250e8, 1000e8, 800e8]. token0 becomes the most
// ABUNDANT asset (it received the swap), token2 the SCARCEST (it came out of it),
// token1 remains the intermediate, unchanged by the swap.
// Bands checked by hand (floor = 13, ceiling = 53, all three pass):
// sum = 3050e8, token0 = 40.98 %, token1 = 32.79 %, token2 = 26.23 %.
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

// Performs a swap of NOMINAL_SWAP_AMOUNT_IN between the two given indices,
// on a freshly loaded seeded pool, and checks in a single assertion
// that the triplet of the swapper's balance deltas matches the
// direction of the swap exactly: -_amount on indexIn, +expectedOut on indexOut, 0 on the
// third token. Factored out to be called from the six `it` of
// section II.B: each pair is a distinct ABI transaction (_indexIn and
// _indexOut differ each time), hence a behavior to verify
// separately, with its own fresh fixture and its own assertion.
async function assertSwapYieldsExpectedDeltas(indexIn: 0 | 1 | 2, indexOut: 0 | 1 | 2) {
  const { pool, tokens, other } = await networkHelpers.loadFixture(deploySeededPoolFixture);
  await mintAndApproveSingleToken(tokens, pool, other, indexIn, NOMINAL_SWAP_AMOUNT_IN);
  const balancesBefore = await readBalances(tokens, other.account.address);

  await pool.write.swap([BigInt(indexIn), NOMINAL_SWAP_AMOUNT_IN, BigInt(indexOut), 0n], {
    account: other.account,
  });

  const balancesAfter = await readBalances(tokens, other.account.address);
  const delta = balancesBefore.map((before, i) => balancesAfter[i] - before) as [bigint, bigint, bigint];
  const expected: [bigint, bigint, bigint] = [0n, 0n, 0n];
  expected[indexIn] = -NOMINAL_SWAP_AMOUNT_IN;
  expected[indexOut] = NOMINAL_SWAP_AMOUNT_OUT;
  assert.deepEqual(
    delta,
    expected,
    `pair (${indexIn} -> ${indexOut}): balance deltas=[${delta}], expected=[${expected}]`,
  );
}

describe("Pool.swap", async function () {

  // ---------------------------------------------------------------------------
  // I] Structural guards
  // ---------------------------------------------------------------------------

  describe("I] Structural guards", function () {
    describe("A) Blank pool (no addLiquidity, all three reserves at zero)", function () {
      it("_amount > 0 on a blank pool: ZeroOutput, for lack of an output reserve", async function () {
        // The three reserves are 0: amountAfterFee is strictly
        // positive (95% of _amount, feeNum = 5), but amountOut =
        // amountAfterFee * 0 / (amountAfterFee + 0) = 0 whatever
        // amountAfterFee is, since cachedReserves[_indexOut] = 0.
        // This guard prevents what used to happen before it was added: the
        // incoming transferFrom (Pool.sol:161) still executed, and the
        // swapper paid _amount to receive nothing in return.
        const { pool, tokens, other } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);
        const amount = 1_000_000_000n;
        await mintAndApproveSingleToken(tokens, pool, other, 0, amount);

        await viem.assertions.revertWithCustomError(
          pool.write.swap([0n, amount, 2n, 0n], { account: other.account }),
          pool,
          "ZeroOutput",
        );
      });

      it("_amount == 0 on a blank pool: panic 0x12 (division by zero)", async function () {
        // The denominator of the division that computes amountOut (Pool.sol:140)
        // is amountAfterFee + cachedReserves[_indexIn] = 0 + 0: this
        // division precedes all the function's requires, so this
        // branch remains reachable on a freshly deployed contract, before
        // ZeroOutput has any chance to execute.
        const { pool, other } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await assertPanic(
          pool.write.swap([0n, 0n, 2n, 0n], { account: other.account }),
          PANIC_DIVISION_BY_ZERO,
        );
      });
    });

    // B) InsufficientReserve: guard not reachable through the ABI, hence no test here.
    // The guard `cachedReserves[_indexOut] > amountOut` (Pool.sol:143) can
    // only trigger if the INPUT reserve is zero: as soon as
    // cachedReserves[_indexIn] > 0, amountOut = amountAfterFee *
    // reserveOut / (amountAfterFee + reserveIn) is strictly less
    // than reserveOut by construction of the formula (the denominator always exceeds
    // the numerator by at least reserveIn > 0). Now, once
    // ZeroOutput is in place (I.A above), the state "input reserve zero,
    // output reserve filled" is no longer reachable through the ABI:
    // addLiquidity fills all three reserves together at seeding,
    // removeLiquidity always leaves a residue (the dead MINIMUM_LIQUIDITY
    // shares are never burned), and swap itself can no
    // longer drain a reserve down to zero (which is precisely what
    // this guard prevents). The only way to exercise it today is
    // to forge the state directly (vm.store on the reserves slot) in
    // a Solidity test: see test/Pool.invariant.t.sol,
    // test_InsufficientReserveReachedViaForgedState.
  });

  // ---------------------------------------------------------------------------
  // II] swap on a seeded pool, feeNum = 5
  // ---------------------------------------------------------------------------

  describe("II] swap on a seeded pool, feeNum = 5", function () {
    describe("A) Nominal case", function () {
      it("the swapper receives exactly 904,956,798 of the output token", async function () {
        // Hand calculation: see the comment on NOMINAL_SWAP_AMOUNT_OUT.
        const { pool, tokens, other } = await networkHelpers.loadFixture(deploySeededPoolFixture);
        await mintAndApproveSingleToken(tokens, pool, other, 0, NOMINAL_SWAP_AMOUNT_IN);
        const balanceBefore = (await readBalances(tokens, other.account.address))[2];

        await pool.write.swap([0n, NOMINAL_SWAP_AMOUNT_IN, 2n, 0n], { account: other.account });

        const balanceAfter = (await readBalances(tokens, other.account.address))[2];
        const received = balanceAfter - balanceBefore;
        assert.equal(
          received,
          NOMINAL_SWAP_AMOUNT_OUT,
          `received=${received}, expected ${NOMINAL_SWAP_AMOUNT_OUT} (hand calculation in comment)`,
        );
      });

      it("the swapper's input token balance drops by exactly _amount", async function () {
        const { pool, tokens, other } = await networkHelpers.loadFixture(deploySeededPoolFixture);
        await mintAndApproveSingleToken(tokens, pool, other, 0, NOMINAL_SWAP_AMOUNT_IN);
        const balanceBefore = (await readBalances(tokens, other.account.address))[0];

        await pool.write.swap([0n, NOMINAL_SWAP_AMOUNT_IN, 2n, 0n], { account: other.account });

        const balanceAfter = (await readBalances(tokens, other.account.address))[0];
        const spent = balanceBefore - balanceAfter;
        assert.equal(
          spent,
          NOMINAL_SWAP_AMOUNT_IN,
          `spent=${spent} (before=${balanceBefore}, after=${balanceAfter}), expected exactly _amount=${NOMINAL_SWAP_AMOUNT_IN}`,
        );
      });

      it("reserves[0] increases by _amount minus the protocol share, fees outside the reserve", async function () {
        // I.2: the base share of the swap (protocolCut + managerCut) stays in
        // the pool but no longer goes into reserves[_indexIn]. The reserve of the
        // input token therefore gains
        // _amount - baseAmount (the override, feeAmount - baseAmount,
        // stays in the reserves by construction). On this fixture,
        // managerCut is 0 (no manager named), so
        // reserves[0] += _amount - protocolCut, and the difference with
        // _amount is exactly protocolCut, which ends up in
        // protocolFeesOwed[0]. See also the next test (ERC-20 balances)
        // for the consequence on the pool's balance.
        const { pool, tokens, other } = await networkHelpers.loadFixture(deploySeededPoolFixture);
        await mintAndApproveSingleToken(tokens, pool, other, 0, NOMINAL_SWAP_AMOUNT_IN);
        const reserveBefore = (await readReserves(pool))[0];

        await pool.write.swap([0n, NOMINAL_SWAP_AMOUNT_IN, 2n, 0n], { account: other.account });

        const reserveAfter = (await readReserves(pool))[0];
        const gain = reserveAfter - reserveBefore;
        assert.equal(
          gain,
          RESERVE_IN_GAIN_NOMINAL,
          `reserves[0] increased by ${gain}, expected _amount - protocolCut - managerCut=${RESERVE_IN_GAIN_NOMINAL} (= _amount=${NOMINAL_SWAP_AMOUNT_IN} - protocolCut=${PROTOCOL_CUT_NOMINAL} - managerCut=${MANAGER_CUT_NOMINAL}). The base share stays in the pool but leaves the reserves for feesOwed/protocolFeesOwed.`,
        );

        // Check of the counterpart: the base share leaving the
        // reserve ends up in protocolFeesOwed[0] (and feesOwed if a
        // manager were named). On this fixture, the manager's
        // ledger stays at zero and protocolFeesOwed[0] equals
        // exactly protocolCut.
        const protocolFeesOwed0 = await pool.read.protocolFeesOwed([0n]);
        assert.equal(
          protocolFeesOwed0,
          PROTOCOL_CUT_NOMINAL,
          `protocolFeesOwed[0] is ${protocolFeesOwed0} after the swap, expected ${PROTOCOL_CUT_NOMINAL} (= baseAmount=${NOMINAL_SWAP_AMOUNT_IN * FEE_NUM / FEE_DEN} * ${PROTOCOL_FEE_BPS} / ${SPLIT_DEN})`,
        );
      });

      it("reserves[2] (the output token) drops by exactly what the swapper received", async function () {
        // Conservation: we compare two on-chain reads (the delta of the
        // output reserve and what the swapper actually received) without
        // reimplementing the internal formula (Pool.sol:140) in TS.
        const { pool, tokens, other } = await networkHelpers.loadFixture(deploySeededPoolFixture);
        await mintAndApproveSingleToken(tokens, pool, other, 0, NOMINAL_SWAP_AMOUNT_IN);
        const reserveBefore = (await readReserves(pool))[2];
        const balanceBefore = (await readBalances(tokens, other.account.address))[2];

        await pool.write.swap([0n, NOMINAL_SWAP_AMOUNT_IN, 2n, 0n], { account: other.account });

        const reserveAfter = (await readReserves(pool))[2];
        const balanceAfter = (await readBalances(tokens, other.account.address))[2];
        const reserveDrop = reserveBefore - reserveAfter;
        const received = balanceAfter - balanceBefore;
        assert.equal(
          reserveDrop,
          received,
          `drop in reserves[2]=${reserveDrop}, received by the swapper=${received}: these two on-chain reads should be identical`,
        );
      });

      it("reserves[1], the token not involved in the swap, stays unchanged", async function () {
        const { pool, tokens, other } = await networkHelpers.loadFixture(deploySeededPoolFixture);
        await mintAndApproveSingleToken(tokens, pool, other, 0, NOMINAL_SWAP_AMOUNT_IN);
        const reserveBefore = (await readReserves(pool))[1];

        await pool.write.swap([0n, NOMINAL_SWAP_AMOUNT_IN, 2n, 0n], { account: other.account });

        const reserveAfter = (await readReserves(pool))[1];
        assert.equal(
          reserveAfter,
          reserveBefore,
          `reserves[1] moved: before=${reserveBefore}, after=${reserveAfter}, expected unchanged`,
        );
      });

      it("the pool's ERC-20 balances on token 2 follow the reserve delta, and on token 0 the delta exceeds it by the protocol share", async function () {
        // I.2: the base share of the swap (protocolCut + managerCut) stays in
        // the pool but no longer goes into reserves[_indexIn]. The input
        // token's reserve therefore no longer absorbs the whole _amount, whereas the
        // pool's ERC-20 balance on that token does increase by _amount
        // (the incoming transferFrom carries the whole amount, and the base share is
        // not extracted from the pool). The gap between the two deltas is
        // exactly protocolCut + managerCut: this is the base share, which
        // stays in the pool and waits to be drawn by
        // claimProtocolFees / claimManagerFees. On the outgoing leg, by
        // contrast, the gap stays zero: only amountOut leaves, and amountOut
        // is also exactly the drop in the reserve.
        const { pool, tokens, other } = await networkHelpers.loadFixture(deploySeededPoolFixture);
        await mintAndApproveSingleToken(tokens, pool, other, 0, NOMINAL_SWAP_AMOUNT_IN);
        const reservesBefore = await readReserves(pool);
        const poolBalancesBefore = await readBalances(tokens, pool.address);

        await pool.write.swap([0n, NOMINAL_SWAP_AMOUNT_IN, 2n, 0n], { account: other.account });

        const reservesAfter = await readReserves(pool);
        const poolBalancesAfter = await readBalances(tokens, pool.address);
        const reserveDeltas: [bigint, bigint] = [
          reservesAfter[0] - reservesBefore[0],
          reservesAfter[2] - reservesBefore[2],
        ];
        const balanceDeltas: [bigint, bigint] = [
          poolBalancesAfter[0] - poolBalancesBefore[0],
          poolBalancesAfter[2] - poolBalancesBefore[2],
        ];
        // The outgoing leg: reserve and balance move by the same amount
        // (the outgoing safeTransfer and the reserve drop carry the
        // same amountOut). The difference must be zero.
        assert.equal(
          balanceDeltas[1] - reserveDeltas[1],
          0n,
          `token 2 (outgoing): balance deltas - reserve deltas = ${balanceDeltas[1] - reserveDeltas[1]}, expected 0n (amountOut leaves both the reserve and the pool's balance)`,
        );
        // The incoming leg: the pool's balance absorbs the entire _amount, the
        // reserve absorbs only _amount - protocolCut - managerCut. The
        // difference is exactly protocolCut + managerCut.
        const diffIn = balanceDeltas[0] - reserveDeltas[0];
        assert.equal(
          diffIn,
          PROTOCOL_CUT_NOMINAL + MANAGER_CUT_NOMINAL,
          `token 0 (incoming): balance deltas - reserve deltas = ${diffIn}, expected ${PROTOCOL_CUT_NOMINAL + MANAGER_CUT_NOMINAL} (the base share stays in the pool, leaves the reserves for protocolFeesOwed / feesOwed)`,
        );
      });

      it("the amountOut return value is 904,956,798", async function () {
        // Chosen route: pool.simulate.swap(...) runs a call
        // (eth_call) without sending a transaction, and returns { result,
        // request }; result is the ABI-decoded return value of the
        // function, exactly what the corresponding `write` would produce
        // (see Pool.removeLiquidity.test.ts for the detailed
        // justification of account: other.account.address rather than
        // other.account, specific to `simulate`).
        const { pool, tokens, other } = await networkHelpers.loadFixture(deploySeededPoolFixture);
        await mintAndApproveSingleToken(tokens, pool, other, 0, NOMINAL_SWAP_AMOUNT_IN);

        const { result: amountOut } = await pool.simulate.swap([0n, NOMINAL_SWAP_AMOUNT_IN, 2n, 0n], {
          account: other.account.address,
        });

        assert.equal(
          amountOut,
          NOMINAL_SWAP_AMOUNT_OUT,
          `simulated amountOut=${amountOut}, expected=${NOMINAL_SWAP_AMOUNT_OUT} (hand calculation in comment)`,
        );
      });

      it("the Swapped event is emitted with its five arguments", async function () {
        const { pool, tokens, other } = await networkHelpers.loadFixture(deploySeededPoolFixture);
        await mintAndApproveSingleToken(tokens, pool, other, 0, NOMINAL_SWAP_AMOUNT_IN);

        await viem.assertions.emitWithArgs(
          pool.write.swap([0n, NOMINAL_SWAP_AMOUNT_IN, 2n, 0n], { account: other.account }),
          pool,
          "Swapped",
          [other.account.address, 0n, NOMINAL_SWAP_AMOUNT_IN, 2n, NOMINAL_SWAP_AMOUNT_OUT],
        );
      });

      it("totalSupply() of the LP token stays unchanged: a swap mints and burns no share", async function () {
        const { pool, tokens, other } = await networkHelpers.loadFixture(deploySeededPoolFixture);
        await mintAndApproveSingleToken(tokens, pool, other, 0, NOMINAL_SWAP_AMOUNT_IN);
        const supplyBefore = await pool.read.totalSupply();

        await pool.write.swap([0n, NOMINAL_SWAP_AMOUNT_IN, 2n, 0n], { account: other.account });

        const supplyAfter = await pool.read.totalSupply();
        assert.equal(
          supplyAfter,
          supplyBefore,
          `totalSupply moved: before=${supplyBefore}, after=${supplyAfter}, expected unchanged`,
        );
      });
    });

    describe("B) Sweep of the six distinct (indexIn, indexOut) pairs", function () {
      // On this pool seeded with equal amounts, the six pairs now
      // ALL return the same amountOut for the same input: the three
      // starting reserves are identical (unlike the earlier
      // weighted seeding, where only the cbBTC/lBTC symmetry survived). They are
      // still tested one by one, and not through a single loop wrapped
      // in one `it`: each pair is a distinct ABI transaction
      // (_indexIn and _indexOut differ on each call), hence a
      // behavior to verify separately, with its own fresh fixture
      // and its own assertion.
      it("0 -> 1", async function () {
        await assertSwapYieldsExpectedDeltas(0, 1);
      });

      it("0 -> 2", async function () {
        await assertSwapYieldsExpectedDeltas(0, 2);
      });

      it("1 -> 0", async function () {
        await assertSwapYieldsExpectedDeltas(1, 0);
      });

      it("1 -> 2", async function () {
        await assertSwapYieldsExpectedDeltas(1, 2);
      });

      it("2 -> 0", async function () {
        await assertSwapYieldsExpectedDeltas(2, 0);
      });

      it("2 -> 1", async function () {
        await assertSwapYieldsExpectedDeltas(2, 1);
      });
    });

    describe("C) Reverts", function () {
      it("_minOut strictly greater than amountOut: BadSlippage", async function () {
        const { pool, tokens, other } = await networkHelpers.loadFixture(deploySeededPoolFixture);
        await mintAndApproveSingleToken(tokens, pool, other, 0, NOMINAL_SWAP_AMOUNT_IN);

        await viem.assertions.revertWithCustomError(
          pool.write.swap([0n, NOMINAL_SWAP_AMOUNT_IN, 2n, NOMINAL_SWAP_AMOUNT_OUT + 1n], { account: other.account }),
          pool,
          "BadSlippage",
        );
      });

      it("_amount == 0 on a seeded pool: ZeroOutput", async function () {
        // This is the end of the phantom event: before this guard, a call
        // with a zero amount still ran swap() all the way through (transfers
        // of 0 tokens do nothing visible, but the emit did
        // happen), and emitted a Swapped that the front end could read
        // as a data source (trade history, volume calculation).
        const { pool, other } = await networkHelpers.loadFixture(deploySeededPoolFixture);

        await viem.assertions.revertWithCustomError(
          pool.write.swap([0n, 0n, 2n, 0n], { account: other.account }),
          pool,
          "ZeroOutput",
        );
      });

      it("_amount = 1 with feeNum = 5: ZeroOutput, the unit is lost in the fee truncation", async function () {
        // Hand calculation: amountAfterFee = 1 * (10000 - 5) / 10000 = 0
        // (integer division), hence amountOut = 0. Before the guard, the
        // swapper simply lost their unit: the incoming
        // transferFrom executed (Pool.sol:161), the input reserve
        // took in the unit (Pool.sol:158), and nothing left
        // in exchange.
        const { pool, tokens, other } = await networkHelpers.loadFixture(deploySeededPoolFixture);
        await mintAndApproveSingleToken(tokens, pool, other, 0, 1n);

        await viem.assertions.revertWithCustomError(
          pool.write.swap([0n, 1n, 2n, 0n], { account: other.account }),
          pool,
          "ZeroOutput",
        );
      });

      it("insufficient allowance on the input token: ERC20InsufficientAllowance", async function () {
        // The error is raised by the input TOKEN, not by the pool: it is
        // therefore its ABI that we give to decode, as in the equivalent test of
        // Pool.addLiquidity.test.ts. Passing `pool` would work here
        // by accident (Pool inherits ERC20, so it carries the same error in its
        // ABI), and would hide where the revert really comes from.
        const { pool, tokens, other } = await networkHelpers.loadFixture(deploySeededPoolFixture);
        await tokens[0].write.mint([other.account.address, NOMINAL_SWAP_AMOUNT_IN]);
        // No approve: the pool's allowance on this token stays at 0.

        await viem.assertions.revertWithCustomError(
          pool.write.swap([0n, NOMINAL_SWAP_AMOUNT_IN, 2n, 0n], { account: other.account }),
          tokens[0],
          "ERC20InsufficientAllowance",
        );
      });

      it("insufficient balance on the input token while the allowance suffices: ERC20InsufficientBalance", async function () {
        const { pool, tokens, other } = await networkHelpers.loadFixture(deploySeededPoolFixture);
        // Sufficient allowance, but `other` never received a mint: its
        // balance on this token stays at 0.
        await tokens[0].write.approve([pool.address, NOMINAL_SWAP_AMOUNT_IN], { account: other.account });

        await viem.assertions.revertWithCustomError(
          pool.write.swap([0n, NOMINAL_SWAP_AMOUNT_IN, 2n, 0n], { account: other.account }),
          tokens[0],
          "ERC20InsufficientBalance",
        );
      });

      it("_indexIn out of bounds (value 3): panic 0x32", async function () {
        // No mint/approve needed: cachedReserves[_indexIn] is
        // indexed from Pool.sol:139-140, before any transferFrom (Pool.sol:161).
        // The call reverts through an out-of-bounds access on a MEMORY array
        // (cachedReserves, the local copy of `reserves`), not storage.
        const { pool, other } = await networkHelpers.loadFixture(deploySeededPoolFixture);

        await assertPanic(
          pool.write.swap([3n, NOMINAL_SWAP_AMOUNT_IN, 0n, 0n], { account: other.account }),
          PANIC_ARRAY_OUT_OF_BOUNDS_ACCESS,
        );
      });

      it("_indexOut out of bounds (value 3): panic 0x32", async function () {
        const { pool, other } = await networkHelpers.loadFixture(deploySeededPoolFixture);

        await assertPanic(
          pool.write.swap([0n, NOMINAL_SWAP_AMOUNT_IN, 3n, 0n], { account: other.account }),
          PANIC_ARRAY_OUT_OF_BOUNDS_ACCESS,
        );
      });

      it("reserves[_indexIn] + _amount exceeds uint72.max: ReserveOverflow", async function () {
        // UINT72_MAX alone already far exceeds reserves[0] (1e10) once
        // added: reserves[0] + UINT72_MAX > UINT72_MAX is true
        // for any non-zero reserve, no need to compute the exact
        // threshold. The ZeroOutput and InsufficientReserve guards pass
        // before reaching this one: with an amount this large,
        // amountAfterFee vastly outweighs reserves[_indexIn] in the denominator,
        // so amountOut tends toward reserves[_indexOut] without ever reaching it.
        const { pool, other } = await networkHelpers.loadFixture(deploySeededPoolFixture);

        await viem.assertions.revertWithCustomError(
          pool.write.swap([0n, UINT72_MAX, 2n, 0n], { account: other.account }),
          pool,
          "ReserveOverflow",
        );
      });

      it("dust amount with an unreachable _minOut: ZeroOutput, never BadSlippage", async function () {
        // Order of the guards in Pool.sol: ZeroOutput, InsufficientReserve,
        // ReserveOverflow, the band loop, then BadSlippage last.
        // _amount = 1 gives amountOut = 0 (see the neighboring test above):
        // even with a huge _minOut that is itself unsatisfiable,
        // ZeroOutput must interrupt the call first, the
        // BadSlippage require never being reached.
        const { pool, tokens, other } = await networkHelpers.loadFixture(deploySeededPoolFixture);
        await mintAndApproveSingleToken(tokens, pool, other, 0, 1n);

        await viem.assertions.revertWithCustomError(
          pool.write.swap([0n, 1n, 2n, SEED_AMOUNT], { account: other.account }),
          pool,
          "ZeroOutput",
        );
      });

      it("amount that overflows uint72 with an unreachable _minOut: ReserveOverflow, never BadSlippage", async function () {
        // Same guard-ordering logic as the neighboring test, on the
        // next guard: _amount = UINT72_MAX passes ZeroOutput and
        // InsufficientReserve (see the ReserveOverflow test above), then
        // fails with ReserveOverflow. An unsatisfiable _minOut (UINT72_MAX,
        // greater than any reserve of the pool) must never be
        // reached: ReserveOverflow is checked before BadSlippage.
        const { pool, other } = await networkHelpers.loadFixture(deploySeededPoolFixture);

        await viem.assertions.revertWithCustomError(
          pool.write.swap([0n, UINT72_MAX, 2n, UINT72_MAX], { account: other.account }),
          pool,
          "ReserveOverflow",
        );
      });
    });

    describe("D) Edge cases", function () {
      it("_minOut exactly equal to amountOut is accepted", async function () {
        const { pool, tokens, other } = await networkHelpers.loadFixture(deploySeededPoolFixture);
        await mintAndApproveSingleToken(tokens, pool, other, 0, NOMINAL_SWAP_AMOUNT_IN);

        await assert.doesNotReject(
          pool.write.swap([0n, NOMINAL_SWAP_AMOUNT_IN, 2n, NOMINAL_SWAP_AMOUNT_OUT], { account: other.account }),
          "a _minOut equal to amountOut should not revert",
        );
      });

      it("indexIn == indexOut: the swapper's net balance drops by _amount minus amountOut", async function () {
        // _indexIn == _indexOut is ACCEPTED by the contract, deliberately not
        // guarded: no line of swap() compares the two indices. The
        // swapper pays _amount and gets back amountOut of the same token, so they
        // lose both the fee and the slippage of the formula, without
        // the pool ever losing anything: the caller alone
        // penalizes themselves, which this test and the next one each verify through an
        // on-chain read (no formula recomputation).
        const { pool, tokens, other } = await networkHelpers.loadFixture(deploySeededPoolFixture);
        await mintAndApproveSingleToken(tokens, pool, other, 0, NOMINAL_SWAP_AMOUNT_IN);
        const balanceBefore = (await readBalances(tokens, other.account.address))[0];

        const { result: amountOut } = await pool.simulate.swap([0n, NOMINAL_SWAP_AMOUNT_IN, 0n, 0n], {
          account: other.account.address,
        });
        await pool.write.swap([0n, NOMINAL_SWAP_AMOUNT_IN, 0n, 0n], { account: other.account });

        const balanceAfter = (await readBalances(tokens, other.account.address))[0];
        const netLoss = balanceBefore - balanceAfter;
        assert.equal(
          netLoss,
          NOMINAL_SWAP_AMOUNT_IN - amountOut,
          `net loss=${netLoss}, expected _amount - amountOut=${NOMINAL_SWAP_AMOUNT_IN - amountOut} (_amount=${NOMINAL_SWAP_AMOUNT_IN}, simulated amountOut=${amountOut})`,
        );
      });

      it("indexIn == indexOut: the reserve concerned rises by the net loss minus the protocol share", async function () {
        // I.2: the i==j swap levies a fee (unlike Phase
        // 1, where it was a pure donation): the reserve therefore does not receive
        // the swapper's net loss in full, it receives the net
        // loss MINUS the base share (protocolCut + managerCut, which migrates
        // to the feesOwed / protocolFeesOwed ledgers). The swapper
        // still loses _amount - amountOut: that is where, and only where,
        // they keep penalizing themselves. The oral defense becomes: "the
        // i==j swap is a legitimate call that pays the fee like any other
        // swap, and the manager does not profit from it any more than from the
        // others" (the override does not go into feesOwed[manager], see
        // Pool.sol:343-358).
        const { pool, tokens, other } = await networkHelpers.loadFixture(deploySeededPoolFixture);
        await mintAndApproveSingleToken(tokens, pool, other, 0, NOMINAL_SWAP_AMOUNT_IN);
        const reserveBefore = (await readReserves(pool))[0];
        const balanceBefore = (await readBalances(tokens, other.account.address))[0];

        const { result: amountOut } = await pool.simulate.swap([0n, NOMINAL_SWAP_AMOUNT_IN, 0n, 0n], {
          account: other.account.address,
        });
        await pool.write.swap([0n, NOMINAL_SWAP_AMOUNT_IN, 0n, 0n], { account: other.account });

        const reserveAfter = (await readReserves(pool))[0];
        const balanceAfter = (await readBalances(tokens, other.account.address))[0];
        const reserveGain = reserveAfter - reserveBefore;
        const netLoss = balanceBefore - balanceAfter;
        const expectedGain = netLoss - (PROTOCOL_CUT_NOMINAL + MANAGER_CUT_NOMINAL);
        assert.equal(
          reserveGain,
          expectedGain,
          `reserves[0] gain=${reserveGain}, expected net loss (${netLoss}) minus the base share (${PROTOCOL_CUT_NOMINAL + MANAGER_CUT_NOMINAL}) = ${expectedGain}. The difference goes to protocolFeesOwed / feesOwed; the swapper's net loss stays _amount - amountOut=${NOMINAL_SWAP_AMOUNT_IN - amountOut}.`,
        );
      });

      it("for the same input, a feeNum = 0 pool returns strictly more than a feeNum = 5 pool", async function () {
        // The only test in the suite that needs TWO live pools at the same
        // time: the property compared is feeNum, which is fixed at
        // construction and cannot be changed on the fly here (setFee is
        // onlyOwner and imposes a 1-day delay).
        //
        // Both loadFixture calls therefore happen BEFORE any writing call, and this
        // order is not cosmetic: loadFixture restores a snapshot of
        // the chain, which destroys everything deployed AFTER that snapshot was
        // taken. Loading the second fixture after minting on
        // the first would erase that mint, and loading the older of the two
        // second would outright erase the other's contracts.
        const seeded = await networkHelpers.loadFixture(deploySeededPoolFixture);
        const zeroFee = await networkHelpers.loadFixture(deployZeroFeeSeededPoolFixture);

        await mintAndApproveSingleToken(seeded.tokens, seeded.pool, seeded.other, 0, NOMINAL_SWAP_AMOUNT_IN);
        const { result: amountOutWithFee } = await seeded.pool.simulate.swap([0n, NOMINAL_SWAP_AMOUNT_IN, 2n, 0n], {
          account: seeded.other.account.address,
        });

        await mintAndApproveSingleToken(zeroFee.tokens, zeroFee.pool, zeroFee.other, 0, NOMINAL_SWAP_AMOUNT_IN);
        const { result: amountOutNoFee } = await zeroFee.pool.simulate.swap([0n, NOMINAL_SWAP_AMOUNT_IN, 2n, 0n], {
          account: zeroFee.other.account.address,
        });

        assert.ok(
          amountOutNoFee > amountOutWithFee,
          `feeNum=0 should return more: no fee=${amountOutNoFee}, with fee (feeNum=5)=${amountOutWithFee}`,
        );
      });

      it("an input far above the reserves fails with CeilingTouched, not with an amountOut close to the output reserve", async function () {
        // The property "amountOut stays strictly below reserves[_indexOut]"
        // still follows from the constant-product formula alone
        // (Pool.sol:139-140 structurally cannot return amountOut >=
        // reserveOut), but it is no longer reachable through the ABI: the
        // band loop (Pool.sol:151-154) now blocks well before.
        // _amount = 2 * SEED_AMOUNT (2e10), on reserves = [1e10, 1e10, 1e10],
        // feeNum = 5, FEE_DEN = 10000. Hand calculation:
        //   amountAfterFee = 2e10 * 9995 / 10000 = 19 990 000 000
        //   amountOut = 19 990 000 000 * 1e10 / (19 990 000 000 + 1e10)
        //             = 6 665 555 185 (truncated)
        //   afterSwapReserves = [3e10, 1e10, 3 334 444 815], sum = 43 334 444 815
        //   token0 (the incoming one): 30e9 * 100 / 43 334 444 815 = 69.23 %,
        //   above its ceiling (53 %): first index of the loop
        //   (i = 0), the require reverts there before token2 (7.69 % after
        //   the fact) is itself examined.
        const { pool, tokens, other } = await networkHelpers.loadFixture(deploySeededPoolFixture);
        const hugeAmount = 2n * SEED_AMOUNT;
        await mintAndApproveSingleToken(tokens, pool, other, 0, hugeAmount);

        await viem.assertions.revertWithCustomErrorWithArgs(
          pool.write.swap([0n, hugeAmount, 2n, 0n], { account: other.account }),
          pool,
          "CeilingTouched",
          [0n],
        );
      });

      it("two identical swaps in a row: the second returns strictly less than the first", async function () {
        // Price impact: the first swap already consumes part of the
        // output reserve and grows the input reserve, so the second identical
        // swap executes on a less favorable pool. Comparison
        // of two on-chain deltas, without recomputing the formula.
        const { pool, tokens, other } = await networkHelpers.loadFixture(deploySeededPoolFixture);
        await mintAndApproveSingleToken(tokens, pool, other, 0, NOMINAL_SWAP_AMOUNT_IN * 2n);

        const balanceBeforeFirst = (await readBalances(tokens, other.account.address))[2];
        await pool.write.swap([0n, NOMINAL_SWAP_AMOUNT_IN, 2n, 0n], { account: other.account });
        const balanceAfterFirst = (await readBalances(tokens, other.account.address))[2];
        const receivedFirst = balanceAfterFirst - balanceBeforeFirst;

        await pool.write.swap([0n, NOMINAL_SWAP_AMOUNT_IN, 2n, 0n], { account: other.account });
        const balanceAfterSecond = (await readBalances(tokens, other.account.address))[2];
        const receivedSecond = balanceAfterSecond - balanceAfterFirst;

        assert.ok(
          receivedSecond < receivedFirst,
          `1st swap=${receivedFirst}, 2nd swap=${receivedSecond}: the second should return strictly less (price impact)`,
        );
      });
    });

    describe("E) Imbalanced pool", function () {
      // reserves = [1250e8, 1000e8, 800e8]: from token0 (the most
      // abundant leg), the two possible destinations are token1
      // (the intermediate) and token2 (the scarcest of the three), token0
      // itself obviously not being a valid destination of its own
      // swap. Hand calculation (feeNum = 0, _amount = 10 000 000 000 from
      // token0):
      //   toward token1 (the intermediate): 1e10 * 1000e8 / (1e10 + 1250e8) = 7 407 407 407 (truncated)
      //   toward token2 (the scarcest)    : 1e10 *  800e8 / (1e10 + 1250e8) = 5 925 925 925 (truncated)
      const IMBALANCED_SWAP_AMOUNT_IN = 10_000_000_000n;
      const AMOUNT_OUT_TOWARD_INTERMEDIATE = 7_407_407_407n;
      const AMOUNT_OUT_TOWARD_RARE = 5_925_925_925n;

      it("from token0, buying the intermediate token (index 1) returns exactly 7,407,407,407", async function () {
        const { pool, tokens, other } = await networkHelpers.loadFixture(deployImbalancedPoolFixture);
        await mintAndApproveSingleToken(tokens, pool, other, 0, IMBALANCED_SWAP_AMOUNT_IN);

        const { result: amountOut } = await pool.simulate.swap([0n, IMBALANCED_SWAP_AMOUNT_IN, 1n, 0n], {
          account: other.account.address,
        });

        assert.equal(
          amountOut,
          AMOUNT_OUT_TOWARD_INTERMEDIATE,
          `amountOut=${amountOut}, expected=${AMOUNT_OUT_TOWARD_INTERMEDIATE} (hand calculation in comment)`,
        );
      });

      it("from token0, buying the scarcest token (index 2) returns exactly 5,925,925,925", async function () {
        const { pool, tokens, other } = await networkHelpers.loadFixture(deployImbalancedPoolFixture);
        await mintAndApproveSingleToken(tokens, pool, other, 0, IMBALANCED_SWAP_AMOUNT_IN);

        const { result: amountOut } = await pool.simulate.swap([0n, IMBALANCED_SWAP_AMOUNT_IN, 2n, 0n], {
          account: other.account.address,
        });

        assert.equal(
          amountOut,
          AMOUNT_OUT_TOWARD_RARE,
          `amountOut=${amountOut}, expected=${AMOUNT_OUT_TOWARD_RARE} (hand calculation in comment)`,
        );
      });

      // A third `it` rather than letting the two hard-coded values
      // above carry the comparison alone: the qualitative property
      // ("the scarcest asset costs more") is what we want to guarantee
      // over time, independently of the two exact amounts.
      //
      // A SINGLE fixture load, and two `simulate` calls on the same pool:
      // simulate writes nothing (it is an eth_call), so both measurements are
      // taken on identical reserves.
      it("for the same input, buying the scarcest token returns strictly less than buying the intermediate", async function () {
        const { pool, tokens, other } = await networkHelpers.loadFixture(deployImbalancedPoolFixture);
        await mintAndApproveSingleToken(tokens, pool, other, 0, IMBALANCED_SWAP_AMOUNT_IN);

        const { result: amountOutRare } = await pool.simulate.swap([0n, IMBALANCED_SWAP_AMOUNT_IN, 2n, 0n], {
          account: other.account.address,
        });
        const { result: amountOutIntermediate } = await pool.simulate.swap([0n, IMBALANCED_SWAP_AMOUNT_IN, 1n, 0n], {
          account: other.account.address,
        });

        assert.ok(
          amountOutRare < amountOutIntermediate,
          `toward the scarcest=${amountOutRare}, toward the intermediate=${amountOutIntermediate}: the scarcest should return strictly less`,
        );
      });

      it("the Swapped event carries the right amounts on unequal reserves", async function () {
        const { pool, tokens, other } = await networkHelpers.loadFixture(deployImbalancedPoolFixture);
        await mintAndApproveSingleToken(tokens, pool, other, 0, IMBALANCED_SWAP_AMOUNT_IN);

        await viem.assertions.emitWithArgs(
          pool.write.swap([0n, IMBALANCED_SWAP_AMOUNT_IN, 2n, 0n], { account: other.account }),
          pool,
          "Swapped",
          [other.account.address, 0n, IMBALANCED_SWAP_AMOUNT_IN, 2n, AMOUNT_OUT_TOWARD_RARE],
        );
      });
    });

    describe("F) Per-asset bands (floor/ceiling, subtask C)", function () {
      // floor = 13, ceiling = 53 (Pool.sol:20-21), checked as RATIOS (never
      // as an absolute reserve value) over the sum of the three: for each
      // index i, the loop requires afterSwapReserves[i] * 100 strictly
      // between floor * sum and ceiling * sum (Pool.sol:151-154), AFTER having
      // computed amountOut and applied the swap, but BEFORE the
      // slippage require. The first three cases below use
      // deployImbalancedPoolFixture (reserves = [1250e8, 1000e8, 800e8],
      // feeNum = 0).
      it("a swap that pushes the incoming leg above its ceiling: CeilingTouched(0)", async function () {
        // 0 -> 2, _amount = 800e8. Hand calculation (feeNum = 0):
        //   amountOut = 800e8 * 800e8 / (800e8 + 1250e8) = 31 219 512 195
        //   afterSwapReserves = [2050e8, 1000e8, 48 780 487 805], sum = 353 780 487 805
        //   token0 (the incoming one): 205e9 * 100 / 353 780 487 805 = 57.94 %,
        //   above its ceiling (53 %). It is the first index of the
        // loop (i = 0): the require reverts there before token1 (28.27 %,
        // compliant) or token2 (13.79 %, also compliant, just barely) are
        // even examined.
        const { pool, tokens, other } = await networkHelpers.loadFixture(deployImbalancedPoolFixture);
        const amount = 800n * 10n ** 8n;
        await mintAndApproveSingleToken(tokens, pool, other, 0, amount);

        await viem.assertions.revertWithCustomErrorWithArgs(
          pool.write.swap([0n, amount, 2n, 0n], { account: other.account }),
          pool,
          "CeilingTouched",
          [0n],
        );
      });

      it("a swap that pushes the outgoing leg below its floor: FloorTouched(2)", async function () {
        // 1 -> 2, _amount = 800e8. Hand calculation (feeNum = 0):
        //   amountOut = 800e8 * 800e8 / (800e8 + 1000e8) = 35 555 555 555
        //   afterSwapReserves = [1250e8, 1800e8, 44 444 444 445], sum = 349 444 444 445
        //   token0: 35.77 % (compliant), token1 (the incoming one): 51.51 %
        //   (compliant, under its ceiling), token2 (the outgoing one): 12.71 %,
        //   below its floor (13 %). Indices 0 and 1 pass both their
        //   checks before the loop reaches index 2 in breach.
        const { pool, tokens, other } = await networkHelpers.loadFixture(deployImbalancedPoolFixture);
        const amount = 800n * 10n ** 8n;
        await mintAndApproveSingleToken(tokens, pool, other, 1, amount);

        await viem.assertions.revertWithCustomErrorWithArgs(
          pool.write.swap([1n, amount, 2n, 0n], { account: other.account }),
          pool,
          "FloorTouched",
          [2n],
        );
      });

      it("a nominal swap leaves all three legs within their bands", async function () {
        // 0 -> 2, _amount = 100e8. Hand calculation (feeNum = 0):
        //   amountOut = 100e8 * 800e8 / (100e8 + 1250e8) = 5 925 925 925
        //   afterSwapReserves = [1350e8, 1000e8, 74 074 074 075], sum = 309 074 074 075
        //   token0 = 43.68 % (13-53 OK), token1 = 32.35 % (OK),
        //   token2 = 23.96 % (OK): all three pass.
        const { pool, tokens, other } = await networkHelpers.loadFixture(deployImbalancedPoolFixture);
        const amount = 100n * 10n ** 8n;
        await mintAndApproveSingleToken(tokens, pool, other, 0, amount);

        await pool.write.swap([0n, amount, 2n, 0n], { account: other.account });

        const reserves = await readReserves(pool);
        assert.deepEqual(
          reserves,
          [135_000_000_000n, 100_000_000_000n, 74_074_074_075n],
          `the swap passed the bands but leaves unexpected reserves: ${reserves}`,
        );
      });

      it("a swap that takes ONLY the uninvolved leg out of band: FloorTouched(0)", async function () {
        // THE case that justifies why the loop in Pool.sol goes over all THREE
        // indices and not only _indexIn and _indexOut. Pool at
        // feeNum = 0, equal seeding, starting reserves [100e8, 100e8,
        // 100e8] (deployZeroFeeSeededPoolFixture). The two preparations
        // touch token0 to park it just above its floor;
        // it is the THIRD swap, the 1 -> 2, that carries the demonstration:
        // token0 is not involved in it, its reserve does not move by a satoshi,
        // and yet it is the DENOMINATOR (the sum of the three) that pushed it
        // out of its band, as the other two legs
        // trade with each other.
        //
        // Preparation 1, swap 1 -> 0 of 50e8:
        //   amountOut = 50e8 * 100e8 / (50e8 + 100e8) = 3 333 333 333
        //   reserves = [6 666 666 667, 15 000 000 000, 10 000 000 000]
        //   sum = 31 666 666 667
        //   shares: token0 21.05 %, token1 47.37 %, token2 31.58 %: pass
        // Preparation 2, swap 2 -> 0 of 47e8:
        //   amountOut = 47e8 * 6 666 666 667 / (47e8 + 6 666 666 667) = 2 131 519 274
        //   reserves = [4 535 147 393, 15 000 000 000, 14 700 000 000]
        //   sum = 34 235 147 393
        //   shares: token0 13.247 % (note: already close to the floor,
        //   but still above), token1 43.815 %, token2 42.938 % (both
        //   OK): passes.
        // Final swap, 1 -> 2 of 35e8:
        //   amountOut = 35e8 * 14 700 000 000 / (35e8 + 15 000 000 000) = 2 781 081 081
        //   reserves = [4 535 147 393, 18 500 000 000, 11 918 918 919]
        //   sum = 34 954 066 312
        //   token1 52.93 % (compliant, under its ceiling) and token2 34.10 %
        //   (compliant): both legs of the swap each stay within their
        //   band. token0, untouched, falls to 12.97 % < 13 %: checked in
        //   integers, 453 514 739 300 <= 13 * 34 954 066 312 (454 402 862 056).
        const { pool, tokens, other } = await networkHelpers.loadFixture(deployZeroFeeSeededPoolFixture);
        const prepare1 = 50n * 10n ** 8n;
        const prepare2 = 47n * 10n ** 8n;
        const dilute = 35n * 10n ** 8n;
        await mintAndApproveSingleToken(tokens, pool, other, 1, prepare1 + dilute);
        await mintAndApproveSingleToken(tokens, pool, other, 2, prepare2);

        await pool.write.swap([1n, prepare1, 0n, 0n], { account: other.account });
        await pool.write.swap([2n, prepare2, 0n, 0n], { account: other.account });

        await viem.assertions.revertWithCustomErrorWithArgs(
          pool.write.swap([1n, dilute, 2n, 0n], { account: other.account }),
          pool,
          "FloorTouched",
          [0n],
        );
      });
    });
  });

  // ---------------------------------------------------------------------------
  // III] Conservation properties
  // ---------------------------------------------------------------------------

  describe("III] Conservation properties", function () {
    describe("A) No value created ex nihilo", function () {
      it("round trip 0 -> 1 then 1 -> 0 (feeNum = 5): the swapper gets back strictly less than they put in", async function () {
        // Two passes through the fee formula (Pool.sol:139-140): the
        // swapper pays the feeNum levy twice, plus the slippage of
        // each leg (the reserve moves between the two calls). No value
        // is created ex nihilo, which is verified here by comparing the final
        // balance to the initial balance, without recomputing the formula.
        const { pool, tokens, other } = await networkHelpers.loadFixture(deploySeededPoolFixture);
        await mintAndApproveSingleToken(tokens, pool, other, 0, NOMINAL_SWAP_AMOUNT_IN);
        const balanceBefore = (await readBalances(tokens, other.account.address))[0];

        const { result: amountOutLeg1 } = await pool.simulate.swap([0n, NOMINAL_SWAP_AMOUNT_IN, 1n, 0n], {
          account: other.account.address,
        });
        await pool.write.swap([0n, NOMINAL_SWAP_AMOUNT_IN, 1n, 0n], { account: other.account });
        await tokens[1].write.approve([pool.address, amountOutLeg1], { account: other.account });
        await pool.write.swap([1n, amountOutLeg1, 0n, 0n], { account: other.account });

        const balanceAfter = (await readBalances(tokens, other.account.address))[0];
        assert.ok(
          balanceAfter < balanceBefore,
          `token0 balance after the round trip=${balanceAfter}, should be strictly below the balance before=${balanceBefore}`,
        );
      });

      it("same round trip at feeNum = 0: the swapper never gets back more than their input", async function () {
        // Without fees, only integer truncation still plays a role (each division
        // in swap() rounds down), which already suffices to prevent any
        // value creation but does not guarantee a strict loss: on an
        // ideal round trip, the loss can be limited to a handful of units,
        // or even (depending on the reserves) be zero. The assertion therefore stays a <=
        // and not a <, it is the general property (never return more
        // than was put in) that is targeted here, not the magnitude of the loss.
        const { pool, tokens, other } = await networkHelpers.loadFixture(deployZeroFeeSeededPoolFixture);
        await mintAndApproveSingleToken(tokens, pool, other, 0, NOMINAL_SWAP_AMOUNT_IN);
        const balanceBefore = (await readBalances(tokens, other.account.address))[0];

        const { result: amountOutLeg1 } = await pool.simulate.swap([0n, NOMINAL_SWAP_AMOUNT_IN, 1n, 0n], {
          account: other.account.address,
        });
        await pool.write.swap([0n, NOMINAL_SWAP_AMOUNT_IN, 1n, 0n], { account: other.account });
        await tokens[1].write.approve([pool.address, amountOutLeg1], { account: other.account });
        await pool.write.swap([1n, amountOutLeg1, 0n, 0n], { account: other.account });

        const balanceAfter = (await readBalances(tokens, other.account.address))[0];
        assert.ok(
          balanceAfter <= balanceBefore,
          `token0 balance after the round trip=${balanceAfter}, should never exceed the balance before=${balanceBefore}`,
        );
      });

      it("the product reserves[_indexIn] * reserves[_indexOut] never decreases after a swap", async function () {
        // The constant-product invariant "k", restricted to the pair of
        // reserves concerned by the swap: it grows from the fees levied
        // (amountAfterFee < _amount, but the whole _amount enters the
        // reserve) and from the rounding down of amountOut. Comparison of
        // two on-chain reads, without recomputing the formula.
        const { pool, tokens, other } = await networkHelpers.loadFixture(deploySeededPoolFixture);
        await mintAndApproveSingleToken(tokens, pool, other, 0, NOMINAL_SWAP_AMOUNT_IN);
        const reservesBefore = await readReserves(pool);
        const productBefore = reservesBefore[0] * reservesBefore[2];

        await pool.write.swap([0n, NOMINAL_SWAP_AMOUNT_IN, 2n, 0n], { account: other.account });

        const reservesAfter = await readReserves(pool);
        const productAfter = reservesAfter[0] * reservesAfter[2];
        assert.ok(
          productAfter >= productBefore,
          `product before=${productBefore}, after=${productAfter}: should never decrease`,
        );
      });
    });

    describe("B) LP accounting intact", function () {
      it("the swapper's LP balance stays zero after a swap", async function () {
        // the swapper is not a liquidity provider: swap() never touches
        // the LP token at any point (Pool inherits ERC20, but neither _mint nor _burn
        // appears in swap()).
        const { pool, tokens, other } = await networkHelpers.loadFixture(deploySeededPoolFixture);
        await mintAndApproveSingleToken(tokens, pool, other, 0, NOMINAL_SWAP_AMOUNT_IN);

        await pool.write.swap([0n, NOMINAL_SWAP_AMOUNT_IN, 2n, 0n], { account: other.account });

        const lpBalance = await pool.read.balanceOf([other.account.address]);
        assert.equal(
          lpBalance,
          0n,
          `swapper's LP balance after swap=${lpBalance}, expected 0 (a swap never mints or transfers any LP share)`,
        );
      });
    });
  });
});
