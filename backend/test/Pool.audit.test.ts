// Pool audit: findings 1, 3, 4, 5 of the brief.
//
// Five cases, same TypeScript/viem layer as the other pool suites, same
// justification: what they pin down is what the constructor and `swap`
// DECIDE when faced with calls from outside, read back through the same
// getters the front end calls. Conventions taken from
// test/Pool.constructor.test.ts and test/Pool.swap.test.ts.
//
// Target shape: five RED tests, each written against the line of Pool.sol
// it pins down, each phrased to fail today and pass after the announced
// fix. The diagnostic of each assertion states the violated invariant,
// never the returned value.
//
// Golden rule: every expected value is computed from the formula, never from
// a reading taken before the hypothetical bug.

import { artifacts, network } from "hardhat";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { decodeErrorResult, type Abi } from "viem";

const { viem, networkHelpers } = await network.create();

const POOL_ABI = (await artifacts.readArtifact("Pool")).abi as Abi;

// Pool.sol constants, hard-coded duplicates.
const MAX_FEE_NUM = 50n;
const FEE_DEN = 10000n;
const SPLIT_DEN = 10000n;
const PROTOCOL_FEE_BPS = 1000n;
const UNBALANCE_TOL_BPS = 200n;
const TOL_DEN = 10000n;

const DEFAULT_FEE_NUM = 5n;
const MIN_FEE_NUM = 1n;
const EPOCH_DURATION = 14400n;
const PRIORITY_WINDOW = 12n;

// Band floor and ceiling, read in clear from Pool.sol:20-21.
const FLOOR_NUM = 13n;
const CEILING_NUM = 53n;

// ---------------------------------------------------------------------------
// Base fixture: three tokens, one MRN, one pool deployed with the production
// values. Duplicated from Pool.constructor.test.ts (cf. README: no shared
// fixtures between files, each suite opens its own connection via
// network.create()).
// ---------------------------------------------------------------------------

async function deployTokensFixture() {
  const [deployer, depositor, other, treasury, attacker] = await viem.getWalletClients();

  const wbtc = await viem.deployContract("MockWrappedBTC", ["Wrapped BTC", "wBTC"]);
  const cbbtc = await viem.deployContract("MockWrappedBTC", ["Coinbase BTC", "cbBTC"]);
  const lbtc = await viem.deployContract("MockWrappedBTC", ["Lombard BTC", "lBTC"]);
  const mrn = await viem.deployContract("MRN", []);

  const tokenAddresses = [wbtc.address, cbbtc.address, lbtc.address] as const;

  return { deployer, depositor, other, treasury, attacker, wbtc, cbbtc, lbtc, mrn, tokenAddresses };
}

type TokensFixture = Awaited<ReturnType<typeof deployTokensFixture>>;

async function deployPoolWith(
  base: TokensFixture,
  tokens: readonly `0x${string}`[] | null = null,
  treasuryOverride: `0x${string}` | null = null,
  mrnOverride: `0x${string}` | null = null,
) {
  const addresses = (tokens ?? base.tokenAddresses) as readonly [`0x${string}`, `0x${string}`, `0x${string}`];
  return viem.deployContract("Pool", [
    [...addresses],
    EPOCH_DURATION,
    PRIORITY_WINDOW,
    MIN_FEE_NUM,
    DEFAULT_FEE_NUM,
    treasuryOverride ?? base.treasury.account.address,
    mrnOverride ?? base.mrn.address,
    base.deployer.account.address,
  ]);
}

async function bootstrapPool(
  base: TokensFixture,
  pool: Awaited<ReturnType<typeof deployPoolWith>>,
  depositor: TokensFixture["depositor"],
  seedAmount: bigint = 100_000n * 10n ** 8n,
) {
  // The depositor must keep some token0 BEYOND the seeding: the tests for
  // findings 4 (swap of 4000) and 5 (1 swap of 4000 + 2 swaps of 1999) use
  // the depositor as swapper and need its balance to transfer, not only its
  // allowance. So we mint `seedAmount + headroom`, approve the total, and
  // `addLiquidity` consumes only `seedAmount`. The remainder stays with the
  // depositor.
  const headroom = 100n * 10n ** 8n;
  const totalAmount = seedAmount + headroom;
  for (const t of [base.wbtc, base.cbbtc, base.lbtc]) {
    await t.write.mint([depositor.account.address, totalAmount]);
    await t.write.approve([pool.address, totalAmount], { account: depositor.account });
  }
  await pool.write.addLiquidity([0n, seedAmount, 0n], { account: depositor.account });
  return pool;
}

async function deployTokensAndSeededPoolFixture() {
  const base = await deployTokensFixture();
  const pool = await deployPoolWith(base);
  await bootstrapPool(base, pool, base.depositor);
  return { ...base, pool };
}

// Seeded pool + a manager named for epoch 1, base fee set to 5 inside the
// priority window. Shared by the describes III] and IV]: both need a manager
// so that the split (protocolCut, managerCut) is non-trivial. Pattern:
// setAuction -> setManager -> jump into the window -> setFee(5).
// deployTokensFixture is called directly (not via loadFixture), like
// deployTokensAndSeededPoolFixture, to stay composable under loadFixture.
async function deploySeededPoolWithManagerFixture() {
  const base = await deployTokensFixture();
  const pool = await deployPoolWith(base);
  await bootstrapPool(base, pool, base.depositor);

  await pool.write.setAuction([base.attacker.account.address], {
    account: base.deployer.account,
  });
  const managerAddr = base.other.account.address;
  await pool.write.setManager([1n, managerAddr], {
    account: base.attacker.account,
  });

  const genesis = BigInt(await pool.read.GENESIS());
  const windowOpen = genesis + EPOCH_DURATION + 1n;
  await networkHelpers.time.setNextBlockTimestamp(windowOpen);
  await networkHelpers.mine();

  await pool.write.setFee([5n], { account: base.other.account });

  const effectiveAtSwap = BigInt(await pool.read.feeInForce());

  await base.wbtc.write.approve([pool.address, 21_000_000n * 10n ** 8n], {
    account: base.depositor.account,
  });

  return { ...base, pool, managerAddr, effectiveAtSwap };
}

// ---------------------------------------------------------------------------
// Helper: captures the revert data of a DEPLOYMENT and compares the name of
// the decoded error with the expected one. Taken from Pool.constructor.test.ts:
// viem.assertions.revertWithCustomError does not work on a DEPLOYMENT (cf. the
// long note in that file), so we must walk up the `cause` chain to the raw
// hexadecimal data.
// ---------------------------------------------------------------------------

async function assertDeployRevertsWithCustomError(
  promise: Promise<unknown>,
  expectedErrorName: string,
) {
  try {
    await promise;
  } catch (error) {
    let current: unknown = error;
    while (current !== undefined && current !== null) {
      const data = (current as { data?: unknown }).data;
      if (typeof data === "string" && data.startsWith("0x")) {
        const decoded = decodeErrorResult({ abi: POOL_ABI, data: data as `0x${string}` });
        assert.equal(
          decoded.errorName,
          expectedErrorName,
          `the deployment reverted with ${decoded.errorName}, expected ${expectedErrorName}`,
        );
        return;
      }
      current = (current as { cause?: unknown }).cause;
    }
    assert.fail(
      `no revert data found in the error chain; received error: ${String(error)}`,
    );
    return;
  }
  assert.fail(
    `the deployment should have reverted with ${expectedErrorName}, but it succeeded`,
  );
}

describe("Pool.audit", async function () {

  // -------------------------------------------------------------------------
  // Finding 1: `Pool.sol:147`: `treasury = _treasury;` is assigned without
  // a guard. The constructor validates the fee, the clock and the band, but
  // lets `treasury == address(0)` through. The consequence is in
  // `claimProtocolFees` (`Pool.sol:419`): `safeTransfer(treasury, owed)`
  // to 0x0 reverts with `ERC20InvalidReceiver` (OZ v5), and the accumulated
  // protocol fees become unreachable. The right test pins the root, not the
  // consequence: the deployment should have been refused.
  // -------------------------------------------------------------------------

  describe("I] treasury == address(0) accepted by the constructor", function () {
    it("a deployment with treasury = address(0) reverts with InvalidTreasury (built), not successfully (current)", async function () {
      const base = await networkHelpers.loadFixture(deployTokensFixture);

      // The deployment uses 0x0 as the sixth argument. No require guards
      // this assignment (Pool.sol:140-143 are the four existing guards, none
      // touches `_treasury`). The contract is deployed, and the protocol fees
      // collected later are lost in it.
      await assertDeployRevertsWithCustomError(
        deployPoolWith(base, undefined, "0x0000000000000000000000000000000000000000"),
        "InvalidTreasury",
      );
    });
  });

  // -------------------------------------------------------------------------
  // Finding 3: `Pool.sol:152-154`: the three assignments `token0 = _tokens[i]`
  // are made with no check at all. Two distinct consequences, for
  // which two tests are needed:
  //   A) the `decimals()` of the three tokens is not checked. The Pool derives
  //      `decimals() = 8` (`Pool.sol:157-159`) for itself, but does not
  //      check that its three legs are also at 8 decimals. An
  //      MRN (18 decimals) at index 1 deploys silently, and the
  //      resulting contract writes amounts in a scale where
  //      it can no longer count anything.
  //   B) `_tokens` may contain the same address two or three times. The
  //      constructor does not deduplicate. `addLiquidity` credits each
  //      reserve separately (`Pool.sol:302-304` then `317` on the seeded
  //      branch); the same underlying address therefore receives the sum
  //      of the merged legs, and `removeLiquidity` (`Pool.sol:339`)
  //      attempts a second transfer larger than the real balance. The
  //      withdrawal freezes on the first burned share that triggers the second
  //      `safeTransfer`, and the burned shares are destroyed all the same
  //      (`Pool.sol:337` precedes `339`), so the user loses
  //      shares without receiving anything.
  // The two cases call for distinct errors in the fix;
  // this test sets them apart so as not to merge what must be
  // diagnosable separately.
  // -------------------------------------------------------------------------

  describe("II] The constructor checks neither the decimals nor the uniqueness of the three addresses", function () {
    describe("A) Decimals: an 18-decimal token is accepted next to 8-decimal tokens", function () {
      it("a deployment with an 18-decimal token at index 1 reverts with InvalidTokenDecimals, not successfully", async function () {
        const base = await networkHelpers.loadFixture(deployTokensFixture);

        // MRN is deployed with 18 decimals (standard ERC20 constructor,
        // `decimals() = 18` by default). We deploy a SECOND instance to
        // hold index 1 of the basket: it does have 18 decimals, but its
        // address is distinct from `_mrn` (base.mrn), so the `_mrn` guard
        // (Pool.sol:162) passes and it is
        // `require(IERC20Metadata(token1).decimals() == 8, InvalidTokenDecimals())`
        // (Pool.sol:164) that takes over. The basket therefore mixes
        // 8 decimals (WBTC, LBTC) and 18 decimals (token18).
        const token18 = await viem.deployContract("MRN", []);
        await assertDeployRevertsWithCustomError(
          deployPoolWith(base, [base.wbtc.address, token18.address, base.lbtc.address]),
          "InvalidTokenDecimals",
        );
      });
    });

    describe("B) Uniqueness: two legs on the same address freeze withdrawals", function () {
      it("a deployment with token0 == token1 reverts with DuplicateToken, not successfully", async function () {
        const base = await networkHelpers.loadFixture(deployTokensFixture);

        // The basket duplicates WBTC at index 0 and at index 1. The
        // constructor does not deduplicate (Pool.sol:152-154 are three separate
        // assignments, none compares the addresses with one another).
        // Once deployed, `addLiquidity` would believe it was filling two distinct
        // reserves when they point at the same ERC-20
        // balance, and `removeLiquidity` would freeze on the second
        // outgoing transfer. The test pins the root: the deployment
        // should have been refused.
        await assertDeployRevertsWithCustomError(
          deployPoolWith(base, [base.wbtc.address, base.wbtc.address, base.lbtc.address]),
          "DuplicateToken",
        );
      });
    });

    describe("C) MRN: null address or collided with a leg", function () {
      // Pool.sol:162:
      // require(_mrn != address(0) && _mrn != token0 && _mrn != token1 && _mrn != token2, InvalidMrn())
      // `mrn` is immutable and serves as the basis of the protocol rent; a
      // null address or one merged with a leg would freeze this rent with no
      // recourse. Same family as InvalidTreasury (I]) and DuplicateToken (B).
      it("a deployment with _mrn = address(0) reverts with InvalidMrn, not successfully", async function () {
        const base = await networkHelpers.loadFixture(deployTokensFixture);

        await assertDeployRevertsWithCustomError(
          deployPoolWith(base, undefined, undefined, "0x0000000000000000000000000000000000000000"),
          "InvalidMrn",
        );
      });

      it("a deployment with _mrn colliding with token0 reverts with InvalidMrn, not successfully", async function () {
        const base = await networkHelpers.loadFixture(deployTokensFixture);

        await assertDeployRevertsWithCustomError(
          deployPoolWith(base, undefined, undefined, base.wbtc.address),
          "InvalidMrn",
        );
      });
    });
  });

  // -------------------------------------------------------------------------
  // Characterisation of the fee split (neighbour of finding 4, NOT its proof)
  //
  // This describe does NOT pin finding 4. The fix `cbef81a` only touched the
  // SIMULATION line of the band guard (`afterSwapReserves[_indexIn]`:
  // `_amount` -> `amountInToReserves`); the WRITE `reserves[_indexIn] +=
  // uint72(amountInToReserves)` was already on the NET before `cbef81a`. Since
  // this test observes ONLY `reserves[0]` after the swap, it would pass
  // identically on `9bd8659`: it does not discriminate the fix.
  //
  // The real band guard on the NET is pinned by
  // `test_MaxInBandAmountIsExactlyTheBoundary` (`test/Pool.swap.t.sol`): the
  // bound `MAX_IN_BAND_AMOUNT` moved from 76 624 746 076 to 76 627 560 281
  // PRECISELY because the band simulation goes from gross to net.
  //
  // What this test characterises instead: the arithmetic of the fee split
  // under a named manager. Under a manager, `managerCut =
  // baseAmount - protocolCut` is non-zero, so the slice taken from the
  // input (`protocolCut + managerCut`) is clear-cut and the equality
  // `reserves[0] after == reserves[0] before + (gross - slice)` reads
  // without being drowned by truncation. The three assertions remain true and
  // useful as a characterisation; none claims to demonstrate finding 4.
  // -------------------------------------------------------------------------

  describe("III] The fee split removes a slice from the incoming reserves", function () {
    it("under a named manager, reserves[0] after the swap equals the prior state plus the NET of the fee (gross minus protocolCut minus managerCut)", async function () {
      // Fixture WITH a manager: without one, managerCut = 0 and the
      // divergence shrinks to protocolCut, tiny and quickly crushed by
      // truncation. A named manager makes the split (protocolCut, managerCut)
      // = baseAmount, so the slice is clear-cut.
      const { pool, depositor, wbtc, effectiveAtSwap } =
        await networkHelpers.loadFixture(deploySeededPoolWithManagerFixture);

      assert.equal(
        effectiveAtSwap,
        5n,
        `feeInForce is ${effectiveAtSwap} after setFee(5), expected 5`,
      );

      const r0Before = BigInt(await pool.read.reserves([0n]));

      // baseAmount = swapAmount * 5 / 10000 must be >= 100 to survive
      // truncation, hence swapAmount >= 200_000. At 1_000_000 sats:
      //   baseAmount        = 1_000_000 * 5 / 10000 = 500
      //   protocolCut       = 500 * 1000 / 10000     = 50
      //   managerCut        = 500 - 50               = 450   (a manager is named)
      //   amountInToReserves = 1_000_000 - 50 - 450  = 999_500
      // 1_000_000 sats is negligible against the seeded reserves
      // (100_000e8 per leg), so the swap stays within the bands
      // floor 13 % / ceiling 53 %.
      const swapAmount = 1_000_000n;
      const feeInForceNum = BigInt(await pool.read.feeInForce());
      const baseAmount = (swapAmount * feeInForceNum) / FEE_DEN;
      const protocolCut = (baseAmount * PROTOCOL_FEE_BPS) / SPLIT_DEN;
      const managerCut = baseAmount - protocolCut;
      const amountInToReserves = swapAmount - protocolCut - managerCut;

      await wbtc.write.approve([pool.address, swapAmount], { account: depositor.account });
      await pool.write.swap([0n, swapAmount, 2n, 0n], { account: depositor.account });

      const r0After = BigInt(await pool.read.reserves([0n]));

      const expectedReal = r0Before + amountInToReserves;
      assert.equal(
        r0After,
        expectedReal,
        `reserves[0] after the swap is ${r0After}, expected ${expectedReal} (= ${r0Before} + ${amountInToReserves}: NET of the fee, not GROSS)`,
      );

      const simulatedGross = r0Before + swapAmount;
      const divergence = simulatedGross - r0After;
      assert.equal(
        divergence,
        protocolCut + managerCut,
        `simulated/real divergence is ${divergence}, expected ${protocolCut + managerCut} (= protocolCut + managerCut, the slice that the naive simulation r0 + swapAmount ignores)`,
      );
      assert.ok(
        divergence > 0n,
        `the split slice should be strictly positive under a named manager (divergence=${divergence}), otherwise protocolCut + managerCut was crushed by truncation`,
      );
    });
  });

  // -------------------------------------------------------------------------
  // Finding 5
  // -------------------------------------------------------------------------

  describe("IV] The pool fee does not reward splitting the swap", function () {
    // DESIGN DECISION (journal 03-III2-OUVERT.md, 11:28): the linearity
    // of the MANAGER cut is OUT of scope for finding 5. The floor on baseAmount /
    // protocolCut / managerCut is an INTERNAL split {protocol, manager} ->
    // {LP reserves}; it leaks no value to the caller and deliberately
    // stays a floor. This test therefore observes ONLY what the caller pays
    // and NO LONGER touches feesOwed[manager].
    it("the total cost of splitting a swap is greater than or equal to the cost in one shot", async function () {
      const ctx = await networkHelpers.loadFixture(deploySeededPoolWithManagerFixture);
      assert.equal(
        ctx.effectiveAtSwap,
        5n,
        `feeInForce is ${ctx.effectiveAtSwap} after setFee(5), expected 5`,
      );

      const oneShot = 4000n;
      const ticket = 1999n;

      // A single assertion, and it goes through the REAL contract via
      // `simulate.swap`. (The former 1st assertion compared
      // `2n * ceilDiv(1999n*5n, 10000n)` with `ceilDiv(4000n*5n, 10000n)` using the
      // local TS helper: `2n >= 2n` computed entirely off-chain,
      // insensitive to Pool.sol:362. Removed, cf. Pass A report point 2.)
      //
      // REAL cost paid by the caller on swaps actually executed:
      // cost = _amount - amountOut, feeAmount taken by ceilDiv at Pool.sol:362.
      //   one shot    : feeAmount = ceilDiv(4000*5, 10000) = 2, dxNet = 3998,
      //                 cost = 4000 - out(3998)
      //   split       : feeAmount = ceilDiv(1999*5, 10000) = 1 per ticket,
      //                 dxNet = 1998, cost = sum (1999 - out(1998))
      // On this pool (reserves 1e13 per leg): costOneShot = 3, costSplit = 4.
      // If L362 went back to floor: the fee of ticket 1999 would drop from
      // ceilDiv(9995,10000)=1 to floor=0 (dxNet 1999 instead of 1998), returning
      // 1 sat per ticket to the caller -> costSplit = 2, while costOneShot
      // stays 3 (4000*5 = 20000 is divisible by 10000, floor == ceil). The
      // 2nd assertion would therefore break: 2 >= 3 is false. It does discriminate
      // a return to floor at L362.
      const { result: outOneShot } = await ctx.pool.simulate.swap([0n, oneShot, 2n, 0n], {
        account: ctx.depositor.account.address,
      });
      const costOneShot = oneShot - outOneShot;

      const ctx2 = await networkHelpers.loadFixture(deploySeededPoolWithManagerFixture);
      let costSplit = 0n;
      for (let k = 0; k < 2; k++) {
        const { result: out } = await ctx2.pool.simulate.swap([0n, ticket, 2n, 0n], {
          account: ctx2.depositor.account.address,
        });
        costSplit += ticket - out;
        await ctx2.pool.write.swap([0n, ticket, 2n, 0n], { account: ctx2.depositor.account });
      }

      assert.ok(
        costSplit >= costOneShot,
        `real cost when splitting (${costSplit}) < cost in one shot (${costOneShot}): the caller would gain by splitting`,
      );
    });
  });
});

