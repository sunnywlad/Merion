// Functional TypeScript suite for Pool.addLiquidity().
//
// Why TypeScript/viem rather than Solidity here: these tests call the
// contract exactly as the front end does, through the generated ABI, and
// orchestrate three ERC-20s (mint + approve) before each deposit. This is
// multi-contract integration, the natural ground of the TS layer. The
// Solidity layer (fuzz + invariants, plus the cases that require forging
// the state via vm.store) is handled separately (see test/Pool.invariant.t.sol and
// test/Pool.forgedState.t.sol).
//
// See test/README.md for the full approach and the list of edge cases
// grouped by function.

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
const UINT72_MAX = 2n ** 72n - 1n;
const DEFAULT_FEE_NUM = 5n; // takes over the value of the original Pool.t.sol
const MIN_FEE_NUM = 1n; // _minFeeNum passed to the constructor, cf. PoolTestBase.sol
const ZERO_FEE_NUM = 0n;
const EPOCH_DURATION = 14400n; // 4h, cf. build-auction.md 5.0 bis
const PRIORITY_WINDOW = 12n; // cf. build-auction.md 5.0 bis

// Solidity panic codes used in this suite (Panic(uint256)).
const PANIC_ARITHMETIC_OVERFLOW = 17n; // 0x11
const PANIC_ARRAY_OUT_OF_BOUNDS = 50n; // 0x32

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

// Core shared by all the fixtures: deploys the 3 ERC-20s then the pool with
// the given `feeNum`. Not usable as is with loadFixture (which requires named
// functions with no arguments for its cache): the two fixtures
// below are simple named wrappers that pin it to one value.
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
// amount on each. Suffices for any deposit anchored on a pool whose three
// reserves are EQUAL (seeding always is, Pool.sol:93: amounts[0]
// = amounts[1] = amounts[2] = _amount): each leg then pulls exactly
// the same amount, whichever anchor is chosen.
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

// Mint and approve, leg by leg, exactly what a deposit anchored on
// `anchor` will actually pull on each of the three tokens: amounts[i] =
// ceilDiv(_amount * reservesBefore[i], reservesBefore[anchor]) (Pool.sol:108),
// the same formula as the contract on the supply != 0 branch. Necessary as soon
// as the pool is no longer evenly split between the three reserves (after a
// swap, for example): a single-amount `mintAndApprove` then undersizes
// the legs that weigh more than the anchor. The +1n margin absorbs
// the round-up of ceilDiv, so as never to leave the allowance one
// unit short of what the contract will actually request.
function ceilDiv(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator - 1n) / denominator;
}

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

// Rejects with the Solidity panic `expectedCode` (17n = 0x11, 50n = 0x32), and
// checks that it is indeed that one.
//
// Chosen route, and why: a Solidity panic is a standard ABI error,
// Panic(uint256). viem decodes it and files it in a
// `ContractFunctionRevertedError` (its `.data` field carries `errorName` and
// `args` already decoded), somewhere in the `cause` chain of the error thrown
// by `write`. We therefore walk up this chain until we find it, then
// check the ABI name and the numeric argument.
//
// Deliberately set aside: searching for "0x11" by regular expression in the error
// message, as a first version of this helper suggested.
// This hexadecimal pattern can appear anywhere else in the same
// message (an address, a hash, another amount): a test written that way
// can pass for the wrong reason, verifying nothing of the real
// structure of the error.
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
// Equal-amount seeding (Pool.sol:93): approving a flat SEED_AMOUNT on
// the three tokens suffices for any anchor, the three legs pulling
// exactly the same amount.
const EXPECTED_BOOTSTRAP_MINTED_SHARES = 3n * SEED_AMOUNT - MINIMUM_LIQUIDITY; // 29 999 999 000
const EXPECTED_BOOTSTRAP_TOTAL_SUPPLY = 3n * SEED_AMOUNT; // 30 000 000 000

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

// Fixture dedicated to the imbalanced pool (section II.D). feeNum = 0 here, by
// deliberate choice: with non-zero fees, the swap below would produce
// reserves that do not divide cleanly, and the "10% of the pool" deposits
// used throughout section D would leave a rounding remainder that
// would pollute the ratio/proportionality assertions. Fee behavior
// is already covered by the swap tests (outside the scope of this
// file); this fixture isolates addLiquidity's arithmetic alone.
//
// Composes deployZeroFeeTokensAndPoolFixture rather than redeploying the 3
// ERC-20s and the pool twice: only the seeding + the swap are specific to
// this fixture.
//
// Hand calculation: equal seeding (Pool.sol:93), _amount = 1000e8 =>
// reserves = [1000e8, 1000e8, 1000e8]. Swap of 250e8, token0 -> token2,
// feeNum = 0:
//   amountOut = 250e8 * 1000e8 / (250e8 + 1000e8) = 250e8 * 1000e8 / 1250e8
//             = 200e8 (exact division)
// Reserves after the swap: [1250e8, 1000e8, 800e8]. token0 (wBTC) becomes
// the most ABUNDANT asset (it received the swap), token2 (lBTC) the SCARCEST
// (it came out of it), token1 (cbBTC) stays in the middle, unchanged by the swap.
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

// Checks that depositing, anchored on `anchor`, does not change the composition of the
// imbalanced pool (the ratio between the three reserves). Factored out here
// to be called from three distinct `it`, one per anchor: these are three
// independent scenarios (a deposit anchored on token0 is a different
// transaction from a deposit anchored on token1), hence three tests, each with its
// own assertion.
async function assertCompositionPreservedWhenAnchoredOn(anchor: 0n | 1n | 2n) {
  const { pool, tokens, other } = await networkHelpers.loadFixture(deployImbalancedPoolFixture);
  const reservesBefore = await readReserves(pool);
  const depositAmount = reservesBefore[Number(anchor)] / 10n; // 10% of the anchor reserve

  // Imbalanced reserves ([1250e8, 1000e8, 800e8]): a flat amount on
  // the three tokens undersizes the non-anchored legs as soon as the anchor
  // is not the largest; mintAndApproveForAnchoredDeposit computes
  // exactly what each leg will pull.
  await mintAndApproveForAnchoredDeposit(tokens, pool, other, anchor, depositAmount, reservesBefore);
  await pool.write.addLiquidity([anchor, depositAmount, 0n], { account: other.account });

  const reservesAfter = await readReserves(pool);
  // We do not recompute the internal formula (Pool.sol:108): the chosen deposit
  // is exactly 10% of the anchor reserve, and by construction (the 3
  // reserves of the fixture divide cleanly by 10) each reserve must
  // then grow by 10%, whatever the anchor. It is this uniform
  // growth, independent of the anchor, that is the property under test.
  const expectedReservesAfter = reservesBefore.map((r) => r + r / 10n) as [bigint, bigint, bigint];

  assert.deepEqual(
    reservesAfter,
    expectedReservesAfter,
    `composition changed by a deposit anchored on index ${anchor}: before=[${reservesBefore}], after=[${reservesAfter}], expected=[${expectedReservesAfter}]`,
  );
}

describe("Pool.addLiquidity", async function () {

  // ---------------------------------------------------------------------------
  // I] addLiquidity on an empty pool
  // ---------------------------------------------------------------------------

  describe("I] addLiquidity on an empty pool", function () {
    describe("A) Nominal case", function () {
      it("mintedShares equals 3 * _amount - MINIMUM_LIQUIDITY", async function () {
        // Equal-amount seeding (Pool.sol:91-98): the three legs
        // each receive _amount, whatever the anchor (it is not even
        // read on this branch, see I.C below).
        //   mintedShares = 3 * 10 000 000 000 - 1000 = 29 999 999 000
        const { pool, tokens, depositor } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);
        await mintAndApprove(tokens, pool, depositor, SEED_AMOUNT);

        await pool.write.addLiquidity([0n, SEED_AMOUNT, 0n], { account: depositor.account });

        const mintedShares = await pool.read.balanceOf([depositor.account.address]);
        assert.equal(
          mintedShares,
          EXPECTED_BOOTSTRAP_MINTED_SHARES,
          `mintedShares=${mintedShares}, expected ${EXPECTED_BOOTSTRAP_MINTED_SHARES} (hand calculation in comment)`,
        );
      });

      it("the three reserves each equal _amount", async function () {
        const { pool, tokens, depositor } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);
        await mintAndApprove(tokens, pool, depositor, SEED_AMOUNT);

        await pool.write.addLiquidity([0n, SEED_AMOUNT, 0n], { account: depositor.account });

        const reserves = await readReserves(pool);
        const expectedReserves: [bigint, bigint, bigint] = [SEED_AMOUNT, SEED_AMOUNT, SEED_AMOUNT];
        assert.deepEqual(
          reserves,
          expectedReserves,
          `reserves=[${reserves}], expected=[${expectedReserves}] (equal-amount seeding)`,
        );
      });

      it("MINIMUM_LIQUIDITY is held by the dead address", async function () {
        const { pool, tokens, depositor } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);
        await mintAndApprove(tokens, pool, depositor, SEED_AMOUNT);

        await pool.write.addLiquidity([0n, SEED_AMOUNT, 0n], { account: depositor.account });

        const deadBalance = await pool.read.balanceOf([DEAD_ADDRESS]);
        assert.equal(
          deadBalance,
          MINIMUM_LIQUIDITY,
          `dead address LP balance=${deadBalance}, expected ${MINIMUM_LIQUIDITY}`,
        );
      });

      it("totalSupply() includes the shares burned to the dead address", async function () {
        const { pool, tokens, depositor } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);
        await mintAndApprove(tokens, pool, depositor, SEED_AMOUNT);

        await pool.write.addLiquidity([0n, SEED_AMOUNT, 0n], { account: depositor.account });

        const totalSupply = await pool.read.totalSupply();
        assert.equal(
          totalSupply,
          EXPECTED_BOOTSTRAP_TOTAL_SUPPLY,
          `totalSupply=${totalSupply}, expected ${EXPECTED_BOOTSTRAP_TOTAL_SUPPLY} (depositor's shares + burned MINIMUM_LIQUIDITY, i.e. 3 * _amount)`,
        );
      });

      it("the pool's balance in each of the three tokens increases by _amount", async function () {
        const { pool, tokens, depositor } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);
        await mintAndApprove(tokens, pool, depositor, SEED_AMOUNT);

        await pool.write.addLiquidity([0n, SEED_AMOUNT, 0n], { account: depositor.account });

        const poolBalances = await readBalances(tokens, pool.address);
        const expectedBalances: [bigint, bigint, bigint] = [SEED_AMOUNT, SEED_AMOUNT, SEED_AMOUNT];
        assert.deepEqual(
          poolBalances,
          expectedBalances,
          `pool balances=[${poolBalances}], expected=[${expectedBalances}]`,
        );
      });

      it("the depositor's balance in each of the three tokens decreases by _amount", async function () {
        const { pool, tokens, depositor } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);
        await mintAndApprove(tokens, pool, depositor, SEED_AMOUNT);
        const balancesBefore = await readBalances(tokens, depositor.account.address);

        await pool.write.addLiquidity([0n, SEED_AMOUNT, 0n], { account: depositor.account });

        const balancesAfter = await readBalances(tokens, depositor.account.address);
        const spent = balancesBefore.map((before, i) => before - balancesAfter[i]);
        const expectedSpent: [bigint, bigint, bigint] = [SEED_AMOUNT, SEED_AMOUNT, SEED_AMOUNT];
        assert.deepEqual(
          spent,
          expectedSpent,
          `spent=[${spent}] (before - after), expected=[${expectedSpent}]`,
        );
      });

      it("the AddedLiquidity event is emitted with the right arguments", async function () {
        const { pool, tokens, depositor } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);
        await mintAndApprove(tokens, pool, depositor, SEED_AMOUNT);

        await viem.assertions.emitWithArgs(
          pool.write.addLiquidity([0n, SEED_AMOUNT, 0n], { account: depositor.account }),
          pool,
          "AddedLiquidity",
          [depositor.account.address, [SEED_AMOUNT, SEED_AMOUNT, SEED_AMOUNT], EXPECTED_BOOTSTRAP_MINTED_SHARES],
        );
      });
    });

    describe("B) Reverts", function () {
      it("sum of the three legs < MINIMUM_LIQUIDITY fails with panic 0x11, not with a named error", async function () {
        // Equal seeding: the sum of the three legs is 3 * _amount.
        // 3 * 333 = 999 < MINIMUM_LIQUIDITY (1000): the subtraction
        // underflows before even reaching the BadSlippage require
        // (Pool.sol:91-92).
        const { pool, depositor } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);
        const tooSmallAmount = 333n;

        await assertPanic(
          pool.write.addLiquidity([0n, tooSmallAmount, 0n], { account: depositor.account }),
          PANIC_ARITHMETIC_OVERFLOW,
        );
      });

      it("_amount out of uint72 bounds on an empty pool: the ReserveOverflow guard reverts even before the missing allowance", async function () {
        // AUDIT F8. This test used to document exactly the opposite until the
        // fix: the seeding branch (Pool.sol, `supply == 0`) carried
        // NO ReserveOverflow-type require, unlike the
        // `supply != 0` branch and `swap()`. The `uint72(amounts[i])` cast
        // therefore silently truncated any _amount beyond 2^72 - 1, and the
        // first observable failure was the missing allowance at the
        // safeTransferFrom, several lines further on. It was not
        // exploitable with the current basket: MockWrappedBTC is capped at
        // 21 000 000e8 by ERC20Capped, far below uint72.max
        // (~4.7e21), but it was an implicit dependency on the TOKEN, not an
        // invariant of the POOL: a future basket with a higher cap would have reopened
        // the truncation.
        //
        // The require is now placed AT THE TOP of the branch, before the
        // `3 * _amount` and before any transfer. It therefore fires first,
        // without any mint or approve having been set up here: this is
        // precisely what this assertion pins down, the order as much as
        // the existence of the guard. The expected selector is that of
        // ReserveOverflow(), 0x446c8cc9.
        const { pool, depositor } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);
        const tooLargeAmount = UINT72_MAX + 1n;

        await viem.assertions.revertWithCustomError(
          pool.write.addLiquidity([0n, tooLargeAmount, 0n], { account: depositor.account }),
          pool,
          "ReserveOverflow",
        );
      });

      it("guard order on an empty pool: a too-demanding _minShares fails with BadSlippage, even before an allowance problem", async function () {
        // The BadSlippage require (Pool.sol:92) is the very first check
        // of the seeding branch, before any write or any
        // transfer: an unsatisfiable _minShares reverts there without any
        // mint or approve being needed, proof that this require
        // executes before any safeTransferFrom.
        const { pool, depositor } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);
        const impossibleMinShares = EXPECTED_BOOTSTRAP_MINTED_SHARES + 1n;

        await viem.assertions.revertWithCustomError(
          pool.write.addLiquidity([0n, SEED_AMOUNT, impossibleMinShares], { account: depositor.account }),
          pool,
          "BadSlippage",
        );
      });
    });

    describe("C) Edge cases", function () {
      it("_minShares exactly equal to the minted shares is accepted", async function () {
        const { pool, tokens, depositor } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);
        await mintAndApprove(tokens, pool, depositor, SEED_AMOUNT);

        // Must not revert: we just wait for the promise to resolve.
        await assert.doesNotReject(
          pool.write.addLiquidity([0n, SEED_AMOUNT, EXPECTED_BOOTSTRAP_MINTED_SHARES], { account: depositor.account }),
          "a _minShares equal to the minted shares should not revert",
        );
      });

      it("_anchorIndex out of bounds (99) on an empty pool is never read: the deposit succeeds normally", async function () {
        // On the supply == 0 branch (Pool.sol:90-99), _anchorIndex appears
        // in NO expression: neither `cachedReserves[_anchorIndex]` (that
        // variable does not even exist on this branch), nor anywhere else. An
        // out-of-bounds index therefore has literally nothing to hit: the deposit
        // behaves exactly as with anchor = 0.
        const { pool, tokens, depositor } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);
        await mintAndApprove(tokens, pool, depositor, SEED_AMOUNT);

        await pool.write.addLiquidity([99n, SEED_AMOUNT, 0n], { account: depositor.account });

        const mintedShares = await pool.read.balanceOf([depositor.account.address]);
        assert.equal(
          mintedShares,
          EXPECTED_BOOTSTRAP_MINTED_SHARES,
          `mintedShares=${mintedShares} with anchor=99, expected ${EXPECTED_BOOTSTRAP_MINTED_SHARES} (identical to anchor=0, the anchor is ignored on this branch)`,
        );
      });
    });
  });

  // ---------------------------------------------------------------------------
  // II] addLiquidity on a seeded pool
  // ---------------------------------------------------------------------------

  describe("II] addLiquidity on a seeded pool", function () {
    const ADD_AMOUNT = SEED_AMOUNT / 2n; // 50e8: additional deposit distinct from the initial deposit

    describe("A) Nominal case", function () {
      it("mintedShares equals supply * _amount / reserves[anchor]", async function () {
        const { pool, tokens, depositor } = await networkHelpers.loadFixture(deploySeededPoolFixture);
        const supplyBefore = await pool.read.totalSupply();
        const reservesBefore = await readReserves(pool);

        await pool.write.addLiquidity([0n, ADD_AMOUNT, 0n], { account: depositor.account });

        const mintedShares = await pool.read.balanceOf([depositor.account.address]);
        const expectedTotalShares = EXPECTED_BOOTSTRAP_MINTED_SHARES + (supplyBefore * ADD_AMOUNT) / reservesBefore[0];
        assert.equal(
          mintedShares,
          expectedTotalShares,
          `depositor's LP balance=${mintedShares}, expected ${expectedTotalShares} (supplyBefore=${supplyBefore}, anchorReserve=${reservesBefore[0]})`,
        );
      });

      it("each reserve grows by _amount * reserves[i] / reserves[anchor], rounded up to the integer ceiling (ceilDiv)", async function () {
        const { pool, tokens, depositor } = await networkHelpers.loadFixture(deploySeededPoolFixture);
        const reservesBefore = await readReserves(pool);

        await pool.write.addLiquidity([0n, ADD_AMOUNT, 0n], { account: depositor.account });

        const reservesAfter = await readReserves(pool);
        const growth = reservesAfter.map((after, i) => after - reservesBefore[i]) as [bigint, bigint, bigint];
        const expectedGrowth = reservesBefore.map(
          (r) => ceilDiv(ADD_AMOUNT * r, reservesBefore[0]),
        ) as [bigint, bigint, bigint];
        assert.deepEqual(
          growth,
          expectedGrowth,
          `reserve growth=[${growth}], expected=[${expectedGrowth}] (reservesBefore=[${reservesBefore}])`,
        );
      });

      it("on a freshly seeded pool, mintedShares is identical whatever the anchor (the three reserves are equal)", async function () {
        // Direct consequence of the equal-amount seeding: reserves[0] ==
        // reserves[1] == reserves[2] right after the first deposit, so
        // mintedShares = supply * _amount / reserves[anchor] no longer depends
        // at all on the chosen anchor. It is now a THREE-way equality
        // (and no longer merely between two anchors that share
        // the same target weight, as in the days of weighted seeding):
        // an intrinsically collective comparison, hence a single it with a
        // single assertion, the message listing the three values.
        const mintedSharesByAnchor: bigint[] = [];

        for (const anchor of [0n, 1n, 2n]) {
          const { pool, depositor } = await networkHelpers.loadFixture(deploySeededPoolFixture);
          await pool.write.addLiquidity([anchor, ADD_AMOUNT, 0n], { account: depositor.account });
          const mintedTotal = await pool.read.balanceOf([depositor.account.address]);
          mintedSharesByAnchor.push(mintedTotal);
        }

        assert.deepEqual(
          mintedSharesByAnchor,
          [mintedSharesByAnchor[0], mintedSharesByAnchor[0], mintedSharesByAnchor[0]],
          `mintedShares should be identical for the three anchors: [${mintedSharesByAnchor}]`,
        );
      });

      it("a second depositor gets shares proportional to the first", async function () {
        const { pool, tokens, other } = await networkHelpers.loadFixture(deploySeededPoolFixture);
        const supplyBefore = await pool.read.totalSupply();
        const reservesBefore = await readReserves(pool);
        await mintAndApproveForAnchoredDeposit(tokens, pool, other, 0n, ADD_AMOUNT, reservesBefore);

        await pool.write.addLiquidity([0n, ADD_AMOUNT, 0n], { account: other.account });

        const otherShares = await pool.read.balanceOf([other.account.address]);
        const expectedShares = (supplyBefore * ADD_AMOUNT) / reservesBefore[0];
        assert.equal(
          otherShares,
          expectedShares,
          `second depositor's shares=${otherShares}, expected ${expectedShares} (supplyBefore=${supplyBefore})`,
        );
      });
    });

    describe("B) Reverts", function () {
      it("an insufficient approval on just one of the three tokens reverts (ERC-20)", async function () {
        const { pool, tokens, other } = await networkHelpers.loadFixture(deploySeededPoolFixture);
        // Equal reserves after the seeding: the three legs pull
        // exactly ADD_AMOUNT each, whatever the anchor. The first
        // two tokens are approved for exactly that amount, the
        // third (lbtc, index 2) is not at all: the transferFrom
        // on lbtc must revert before the end of the loop (Pool.sol:114-116).
        await tokens[0].write.mint([other.account.address, ADD_AMOUNT]);
        await tokens[0].write.approve([pool.address, ADD_AMOUNT], { account: other.account });
        await tokens[1].write.mint([other.account.address, ADD_AMOUNT]);
        await tokens[1].write.approve([pool.address, ADD_AMOUNT], { account: other.account });
        await tokens[2].write.mint([other.account.address, ADD_AMOUNT]);
        // no approve on tokens[2]

        await viem.assertions.revertWithCustomError(
          pool.write.addLiquidity([0n, ADD_AMOUNT, 0n], { account: other.account }),
          tokens[2],
          "ERC20InsufficientAllowance",
        );
      });

      it("_amount == 0: ZeroOutput, a deposit that mints no share is refused", async function () {
        // The `mintedShares > 0` guard (Pool.sol:104) lives in the
        // `supply != 0` branch only: on the seeding branch, mintedShares =
        // 3 * _amount - MINIMUM_LIQUIDITY cannot be zero (3 *
        // _amount == 1000 has no integer solution), a `require` there would be
        // dead code. On an empty pool, _amount == 0 always underflows into
        // panic 0x11, tested in I.B.
        const { pool, depositor } = await networkHelpers.loadFixture(deploySeededPoolFixture);

        await viem.assertions.revertWithCustomError(
          pool.write.addLiquidity([0n, 0n, 0n], { account: depositor.account }),
          pool,
          "ZeroOutput",
        );
      });
    });

    describe("C) Edge cases", function () {
      it("_anchorIndex out of bounds (99) on a seeded pool fails with panic 0x32", async function () {
        const { pool, depositor } = await networkHelpers.loadFixture(deploySeededPoolFixture);
        // On the supply != 0 branch, cachedReserves[_anchorIndex] is read from
        // the computation of mintedShares: an out-of-bounds index on a memory
        // array triggers an out-of-bounds access (Pool.sol:103).

        await assertPanic(
          pool.write.addLiquidity([99n, SEED_AMOUNT, 0n], { account: depositor.account }),
          PANIC_ARRAY_OUT_OF_BOUNDS,
        );
      });
    });

    describe("D) Imbalanced pool", function () {
      describe("1) Composition and shares, independently of the internal formula", function () {
        it("a deposit anchored on token0 does not change the pool's composition", async function () {
          await assertCompositionPreservedWhenAnchoredOn(0n);
        });

        it("a deposit anchored on token1 does not change the pool's composition", async function () {
          await assertCompositionPreservedWhenAnchoredOn(1n);
        });

        it("a deposit anchored on token2 does not change the pool's composition", async function () {
          await assertCompositionPreservedWhenAnchoredOn(2n);
        });

        it("anchored on the abundant asset, a contribution of 10% of the pool mints 10% of the previous totalSupply", async function () {
          // The fixture's prior swap grew token0 (incoming) and
          // thinned token2 (outgoing), without touching token1: the most
          // abundant asset is now token0 (1250e8).
          const { pool, tokens, other } = await networkHelpers.loadFixture(deployImbalancedPoolFixture);
          const supplyBefore = await pool.read.totalSupply();
          const reservesBefore = await readReserves(pool);
          const depositAmount = reservesBefore[0] / 10n; // token0 = abundant asset (1250e8)

          await mintAndApproveForAnchoredDeposit(tokens, pool, other, 0n, depositAmount, reservesBefore);
          await pool.write.addLiquidity([0n, depositAmount, 0n], { account: other.account });

          const mintedShares = await pool.read.balanceOf([other.account.address]);
          const expectedShares = supplyBefore / 10n;
          assert.equal(
            mintedShares,
            expectedShares,
            `minted shares=${mintedShares}, expected 10% of supplyBefore (${supplyBefore}) = ${expectedShares}`,
          );
        });

        it("anchored on the scarce asset, a contribution of 10% of the pool mints 10% of the previous totalSupply", async function () {
          // The scarce asset is token2 (lBTC, 800e8), the one that went out in the
          // fixture's prior swap.
          const { pool, tokens, other } = await networkHelpers.loadFixture(deployImbalancedPoolFixture);
          const supplyBefore = await pool.read.totalSupply();
          const reservesBefore = await readReserves(pool);
          const depositAmount = reservesBefore[2] / 10n; // token2 = scarce asset (800e8)

          await mintAndApproveForAnchoredDeposit(tokens, pool, other, 2n, depositAmount, reservesBefore);
          await pool.write.addLiquidity([2n, depositAmount, 0n], { account: other.account });

          const mintedShares = await pool.read.balanceOf([other.account.address]);
          const expectedShares = supplyBefore / 10n;
          assert.equal(
            mintedShares,
            expectedShares,
            `minted shares=${mintedShares}, expected 10% of supplyBefore (${supplyBefore}) = ${expectedShares}`,
          );
        });
      });

      describe("2) Observable consequence of the anchor choice (hand calculation)", function () {
        it("for the same _amount, anchoring on the abundant asset (token0) mints 24,000,000,000 shares", async function () {
          // totalSupply = 300 000 000 000 (= 3 * seedAmount: fixed since
          // the seeding, the swap that imbalances the fixture mints and burns
          // no LP share, only the COMPOSITION of the reserves changes,
          // not their sum relative to totalSupply)
          // reserves before deposit = [1250e8, 1000e8, 800e8] (cf. fixture)
          // mintedShares = totalSupply * amount / reserves[0]
          //              = 300 000 000 000 * 10 000 000 000 / 125 000 000 000
          //              = 24 000 000 000 (exact division)
          const { pool, tokens, other } = await networkHelpers.loadFixture(deployImbalancedPoolFixture);
          const amount = 100n * 10n ** 8n;
          await mintAndApprove(tokens, pool, other, amount);

          await pool.write.addLiquidity([0n, amount, 0n], { account: other.account });

          const mintedShares = await pool.read.balanceOf([other.account.address]);
          const expectedShares = 24_000_000_000n;
          assert.equal(
            mintedShares,
            expectedShares,
            `minted shares=${mintedShares}, expected ${expectedShares} (hand calculation in comment)`,
          );
        });

        it("for the same _amount, anchoring on the scarce asset (token2) mints 37,500,000,000 shares", async function () {
          // totalSupply = 300 000 000 000 (cf. neighboring test)
          // reserves before deposit = [1250e8, 1000e8, 800e8] (cf. fixture)
          // mintedShares = totalSupply * amount / reserves[2]
          //              = 300 000 000 000 * 10 000 000 000 / 80 000 000 000
          //              = 37 500 000 000 (exact division)
          const { pool, tokens, other } = await networkHelpers.loadFixture(deployImbalancedPoolFixture);
          const amount = 100n * 10n ** 8n;
          const reservesBefore = await readReserves(pool);
          await mintAndApproveForAnchoredDeposit(tokens, pool, other, 2n, amount, reservesBefore);

          await pool.write.addLiquidity([2n, amount, 0n], { account: other.account });

          const mintedShares = await pool.read.balanceOf([other.account.address]);
          const expectedShares = 37_500_000_000n;
          assert.equal(
            mintedShares,
            expectedShares,
            `minted shares=${mintedShares}, expected ${expectedShares} (hand calculation in comment)`,
          );
        });

        it("for the same _amount, the scarce anchor pulls more on the non-anchored leg than the abundant anchor", async function () {
          // amount = 100e8, reserves = [1250e8, 1000e8, 800e8]. We compare the
          // amount pulled on TOKEN1 (never chosen as anchor in this test):
          //   anchor = token0 (abundant): amounts[1] = ceilDiv(amount * reserves[1], reserves[0])
          //                                          = ceilDiv(10e9 * 100e9, 125e9) = 8 000 000 000
          //   anchor = token2 (scarce)  : amounts[1] = ceilDiv(amount * reserves[1], reserves[2])
          //                                          = ceilDiv(10e9 * 100e9, 80e9) = 12 500 000 000
          // We read the real balances rather than reapplying the formula.
          const amount = 100n * 10n ** 8n;

          const abundant = await networkHelpers.loadFixture(deployImbalancedPoolFixture);
          await mintAndApprove(abundant.tokens, abundant.pool, abundant.other, amount);
          const token1BeforeAbundant = await abundant.tokens[1].read.balanceOf([abundant.other.account.address]);
          await abundant.pool.write.addLiquidity([0n, amount, 0n], { account: abundant.other.account });
          const token1AfterAbundant = await abundant.tokens[1].read.balanceOf([abundant.other.account.address]);
          const pulledAbundant = token1BeforeAbundant - token1AfterAbundant;

          // loadFixture restores the state to the snapshot (before the deposit above)
          const rare = await networkHelpers.loadFixture(deployImbalancedPoolFixture);
          const rareReservesBefore = await readReserves(rare.pool);
          await mintAndApproveForAnchoredDeposit(rare.tokens, rare.pool, rare.other, 2n, amount, rareReservesBefore);
          const token1BeforeRare = await rare.tokens[1].read.balanceOf([rare.other.account.address]);
          await rare.pool.write.addLiquidity([2n, amount, 0n], { account: rare.other.account });
          const token1AfterRare = await rare.tokens[1].read.balanceOf([rare.other.account.address]);
          const pulledRare = token1BeforeRare - token1AfterRare;

          assert.ok(
            pulledRare > pulledAbundant,
            `scarce anchor should pull more on token1: scarce=${pulledRare}, abundant=${pulledAbundant}`,
          );
        });
      });

      describe("3) Event with distinct amounts", function () {
        it("the AddedLiquidity event is emitted with distinct amountsIn on an imbalanced pool", async function () {
          // Anchor = token0 (abundant), amount = 100e8, reserves before =
          // [1250e8, 1000e8, 800e8], mintedShares = 24 000 000 000 (cf. the
          // hard-coded test above).
          // amounts[0] = amount                              = 10 000 000 000
          // amounts[1] = ceilDiv(amount * reserves[1], reserves[0]) =  8 000 000 000
          // amounts[2] = ceilDiv(amount * reserves[2], reserves[0]) =  6 400 000 000
          const { pool, tokens, other } = await networkHelpers.loadFixture(deployImbalancedPoolFixture);
          const amount = 100n * 10n ** 8n;
          await mintAndApprove(tokens, pool, other, amount);

          await viem.assertions.emitWithArgs(
            pool.write.addLiquidity([0n, amount, 0n], { account: other.account }),
            pool,
            "AddedLiquidity",
            [other.account.address, [10_000_000_000n, 8_000_000_000n, 6_400_000_000n], 24_000_000_000n],
          );
        });
      });

      describe("4) Rounding (ceilDiv, G2): the non-anchored leg always grows by at least the truncated value, never less", function () {
        it("an amount that does not divide exactly forces ceilDiv to round up on both non-anchored legs", async function () {
          // Anchor = token1 (1000e8), amount = 333 (chosen on purpose so as not to
          // divide exactly by either 1250e8 or 800e8). Hand calculation:
          //   amounts[0] = ceilDiv(333 * 1250e8, 1000e8)
          //              = ceilDiv(41 625 000 000 000, 100 000 000 000)
          //              = ceilDiv(416.25 ; ...) -> 417 (truncation would have given 416)
          //   amounts[2] = ceilDiv(333 * 800e8, 1000e8)
          //              = ceilDiv(26 640 000 000 000, 100 000 000 000)
          //              = ceilDiv(266.4 ; ...) -> 267 (truncation would have given 266)
          //   amounts[1] = 333 (the anchor is always exact, cf. Pool.sol:108)
          // This is the same rule documented elsewhere in the suite for
          // removeLiquidity (truncation) and swap (truncation on amountOut):
          // rounding always goes toward the pool, never toward the caller. Here,
          // the depositor PAYS the rounding (417 and 267, not 416 and 266): it is
          // the pool that benefits from it.
          const { pool, tokens, other } = await networkHelpers.loadFixture(deployImbalancedPoolFixture);
          const reservesBefore = await readReserves(pool);
          const amount = 333n;
          const headroom = 1000n; // wide margin, amply sufficient for three-digit amounts
          await mintAndApprove(tokens, pool, other, headroom);
          const balancesBefore = await readBalances(tokens, other.account.address);

          await pool.write.addLiquidity([1n, amount, 0n], { account: other.account });

          const reservesAfter = await readReserves(pool);
          const balancesAfter = await readBalances(tokens, other.account.address);
          const growth = reservesAfter.map((after, i) => after - reservesBefore[i]);
          const spent = balancesBefore.map((before, i) => before - balancesAfter[i]);
          const expected = [417n, 333n, 267n];
          assert.deepEqual(
            growth,
            expected,
            `reserve growth=[${growth}], expected=[${expected}] (hand calculation: ceilDiv rounds up)`,
          );
          assert.deepEqual(
            spent,
            expected,
            `amounts pulled from the depositor=[${spent}], expected=[${expected}]: the depositor pays the rounding, not the pool`,
          );
        });
      });
    });
  });
});
