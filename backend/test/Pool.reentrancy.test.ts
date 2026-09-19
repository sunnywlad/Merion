// Non-regression suite for audit flaw F4: reentrancy in
// add-liquidity.
//
// What the suite probes. `Pool.addLiquidity` mints the LP shares and
// writes the three reserves BEFORE the loop of the three `safeTransferFrom`.
// Between these two moments, the pool has credited three reserves and has collected
// at most one token. A basket token endowed with a hook on the PAYER side
// allowed re-entering `removeLiquidity` at that precise instant, and
// `removeLiquidity` then carried neither `nonReentrant` nor
// `whenNotPaused`: the re-entrant party helped itself to reserves it had not
// funded. The fix places `nonReentrant` on `addLiquidity`,
// `removeLiquidity` and `swap`, WITHOUT touching the order of operations, which
// is deliberate and covered by the existing suites.
//
// Why TypeScript and not Solidity, here. The other audit flaws
// are stated in terms of time and internal state, and live in Solidity. F4 does not:
// it is stated as a MULTI-CONTRACT ORCHESTRATION. It takes a basket of
// three distinct ERC-20 of which ONLY ONE is booby-trapped, an account that approves
// the three then sends the transaction, and a re-entry that crosses
// the token -> pool boundary inside a `transferFrom`. This is
// exactly the reason why test/README.md houses `addLiquidity` in
// TypeScript: the Solidity test contract would be at once the caller, the
// share holder and the trigger, and the re-entry would have nothing left to
// cross. We therefore deploy a real mock (`MockReentrantBTC`), give it
// real LP shares, and watch the hook fire from the ABI.
//
// Each `it` is in two steps: the comment describes the attack as it
// used to succeed, the assertion pins the exact revert that the guard
// now produces. The expected revert is checked by its custom-error
// selector (`ReentrancyGuardReentrantCall`, from OpenZeppelin, exposed
// by the ABI of the Pool that inherits it), never by a string
// match.

import { network } from "hardhat";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { encodeFunctionData } from "viem";

const { viem, networkHelpers } = await network.create();

// ---------------------------------------------------------------------------
// Contract constants, hard-coded duplicates as in Pool.swap.test.ts.
// ---------------------------------------------------------------------------

const EPOCH_DURATION = 14400n; // 4 h
const PRIORITY_WINDOW = 12n;
const MIN_FEE_NUM = 1n;
const NOMINAL_FEE_NUM = 5n;

// Seed per leg: 100 units at 8 decimals. Reserves 1:1:1, at the centre
// of the bands (13 %, 53 %).
const SEED = 100n * 10n ** 8n;
// The attacker's deposit, the one during which the hook fires.
const ATTACK_AMOUNT = 10n * 10n ** 8n;
// LP shares entrusted to the booby-trapped token, so that the re-entry it attempts is
// a re-entry THAT WOULD HAVE SUCCEEDED, and not a call doomed to fail on an
// empty balance. Without them, the test would check the guard on a path that
// `_burn` would have closed anyway, and would prove nothing.
// The total supply after seeding is `3 * SEED` (3e10); 1e9 is a
// comfortable fraction that the deployer can hand over without emptying itself.
const HOOK_SHARES = 10n * 10n ** 8n;

// ---------------------------------------------------------------------------
// Fixture
//
// Three distinct `MockReentrantBTC`: the Pool constructor requires three
// non-null addresses, pairwise distinct, at 8 decimals, and distinct
// from MRN. The mock satisfies the four guards. Only one of the three will be armed;
// the other two behave as ordinary ERC-20s throughout the test,
// which is the point: the flaw hinges on ONE token of the basket, not on the whole
// basket.
//
// The armed token is the one at INDEX 0, because the transfer loop of
// `addLiquidity` starts at index 0: the hook therefore fires at the very first
// `safeTransferFrom`, when the three reserves are written and no
// token has come in yet. This is the most inconsistent moment of the
// function, and therefore the worst case.
// ---------------------------------------------------------------------------

async function deployReentrantFixture() {
  const [deployer, attacker, treasury] = await viem.getWalletClients();

  const t0 = await viem.deployContract("MockReentrantBTC", ["Hooked BTC", "hBTC"]);
  const t1 = await viem.deployContract("MockReentrantBTC", ["Plain BTC 1", "pBTC1"]);
  const t2 = await viem.deployContract("MockReentrantBTC", ["Plain BTC 2", "pBTC2"]);
  const mrn = await viem.deployContract("MRN", []);

  const pool = await viem.deployContract("Pool", [
    [t0.address, t1.address, t2.address],
    EPOCH_DURATION,
    PRIORITY_WINDOW,
    MIN_FEE_NUM,
    NOMINAL_FEE_NUM,
    treasury.account.address,
    mrn.address,
    deployer.account.address,
  ]);

  const tokens = [t0, t1, t2];

  // Seeding by the deployer, hooks at rest (`armed` is false at
  // construction, so `transferFrom` behaves as a standard ERC-20).
  for (const token of tokens) {
    await token.write.mint([deployer.account.address, SEED]);
    await token.write.approve([pool.address, SEED]);
  }
  await pool.write.addLiquidity([0n, SEED, 0n]);

  // The attacker funds itself and approves the three legs.
  for (const token of tokens) {
    await token.write.mint([attacker.account.address, ATTACK_AMOUNT * 2n]);
    await token.write.approve([pool.address, ATTACK_AMOUNT * 2n], {
      account: attacker.account,
    });
  }

  // The booby-trapped token receives real LP shares: the re-entry it attempts
  // is then a perfectly legitimate exit, which only the reentrancy
  // guard refuses.
  await pool.write.transfer([t0.address, HOOK_SHARES]);

  return { deployer, attacker, t0, t1, t2, tokens, mrn, pool };
}

// Calldata of the exit that the hook attempts: the booby-trapped token burns its
// own shares and collects its share of the three reserves. `_minOut` at
// zero on the three legs: we above all do not want a slippage safeguard
// to mask the revert that the test is looking for.
// `poolAbi` is deliberately typed `any`: the handle returned by
// `viem.deployContract` carries the ABI generated by Hardhat, whose exact type
// cannot be named here without duplicating the generated code. This is the same
// convention as scripts/attack/_harness.ts on contract handles.
// The former `as never` did not compile: it collapsed the ABI to `never`, so
// `functionName` had no valid literal left to satisfy.
function removeLiquidityCalldata(poolAbi: any, shares: bigint) {
  return encodeFunctionData({
    abi: poolAbi,
    functionName: "removeLiquidity",
    args: [shares, [0n, 0n, 0n]],
  });
}

describe("Pool: F4 reentrancy in add-liquidity", async function () {

  // ---------------------------------------------------------------------------
  // I] The mock does what it is asked
  //
  // Two set-up `it`s, before the attack. Without them, a mute mock
  // would make the main test green for the wrong reason: a guard
  // that was never exercised proves nothing.
  // ---------------------------------------------------------------------------

  describe("I] The hook of the booby-trapped token really fires", function () {

    it("a hook armed on a harmless call fires and lets addLiquidity through", async function () {
      // Control. The hook targets `totalSupply()`, a read that re-enters
      // nothing. If `addLiquidity` passes here and fails in the
      // attack test, the difference comes from the TARGET of the hook, hence from
      // the reentrancy guard, and not from the mock mechanism.
      const { pool, t0, attacker } = await networkHelpers.loadFixture(deployReentrantFixture);

      const benign = encodeFunctionData({
        abi: pool.abi as any,
        functionName: "totalSupply",
        args: [],
      });
      await t0.write.armReentrancy([pool.address, benign]);

      await pool.write.addLiquidity([0n, ATTACK_AMOUNT, 0n], { account: attacker.account });

      assert.equal(
        await t0.read.armed(),
        false,
        "the hook must have fired during addLiquidity: `armed` is a one-shot latch, it drops back to false when it fires",
      );
    });

    it("the booby-trapped token does hold the LP shares that would make its exit legitimate", async function () {
      // Precondition made explicit. If the token had no shares, the
      // re-entry of the next test would fail on `_burn` even without a guard,
      // and the assertion on `ReentrancyGuardReentrantCall` would say nothing
      // about the guard.
      const { pool, t0 } = await networkHelpers.loadFixture(deployReentrantFixture);

      const shares = await pool.read.balanceOf([t0.address]);
      assert.equal(
        shares,
        HOOK_SHARES,
        `the booby-trapped token holds ${shares} LP shares, expected ${HOOK_SHARES}: without them, the re-entry would fail for a reason unrelated to the guard`,
      );
    });
  });

  // ---------------------------------------------------------------------------
  // II] The F4 attack
  // ---------------------------------------------------------------------------

  describe("II] The re-entry on removeLiquidity from addLiquidity", function () {

    it("the re-entry reverts with ReentrancyGuardReentrantCall", async function () {
      // The attack, played out as is. The attacker deposits; at the first
      // `safeTransferFrom`, the booby-trapped token calls back `removeLiquidity`
      // while the pool has already credited its three reserves and has
      // collected no token. Before the fix, this exit
      // succeeded and the token left with a share of
      // reserves inflated by a deposit not yet paid. The mock's hook
      // bubbles the revert data up as is, so it is
      // indeed the guard's selector that reaches the outer
      // transaction.
      const { pool, t0, attacker } = await networkHelpers.loadFixture(deployReentrantFixture);

      await t0.write.armReentrancy([
        pool.address,
        removeLiquidityCalldata(pool.abi, HOOK_SHARES),
      ]);

      await viem.assertions.revertWithCustomError(
        pool.write.addLiquidity([0n, ATTACK_AMOUNT, 0n], { account: attacker.account }),
        pool,
        "ReentrancyGuardReentrantCall",
      );
    });

    it("the whole deposit is cancelled: the booby-trapped token keeps no additional share", async function () {
      // The accounting consequence of the guard. The revert bubbles up to
      // the outer transaction, so NOTHING is committed: neither the shares
      // minted to the attacker, nor the reserves written, nor the exit of the
      // booby-trapped token. This is what atomicity must guarantee, and this is
      // what the flaw broke.
      const { pool, t0, attacker } = await networkHelpers.loadFixture(deployReentrantFixture);

      await t0.write.armReentrancy([
        pool.address,
        removeLiquidityCalldata(pool.abi, HOOK_SHARES),
      ]);
      await assert.rejects(
        pool.write.addLiquidity([0n, ATTACK_AMOUNT, 0n], { account: attacker.account }),
      );

      const shares = await pool.read.balanceOf([t0.address]);
      assert.equal(
        shares,
        HOOK_SHARES,
        `the booby-trapped token holds ${shares} shares after the cancelled attack, expected ${HOOK_SHARES} unchanged: the revert must have undone everything`,
      );
    });

    it("an ordinary exit, outside any re-entry, remains possible", async function () {
      // The indispensable counterpart: `nonReentrant` on
      // `removeLiquidity` must not close the exit door, which
      // stays open even when paused. The lock bites only during
      // the call of ANOTHER entry point of the pool.
      const { pool, t0, deployer } = await networkHelpers.loadFixture(deployReentrantFixture);

      const before = await t0.read.balanceOf([deployer.account.address]);
      await pool.write.removeLiquidity([HOOK_SHARES, [0n, 0n, 0n]]);
      const after = await t0.read.balanceOf([deployer.account.address]);

      assert.ok(
        after > before,
        `the leaver's balance is ${after} after removeLiquidity against ${before} before: a standalone exit must always return tokens, the guard locks only the re-entry`,
      );
    });
  });
});
