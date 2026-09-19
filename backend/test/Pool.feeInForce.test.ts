// Functional TypeScript suite for Pool.feeInForce().
//
// WARNING, to be read before the rest of the file: THIS LAYER CANNOT
// DISTINGUISH feeInForce() FROM A CONSTANT.
//
// The reason comes down to two facts, and it holds for THIS FILE, which never calls
// setFee. First, lastSetFeeEpoch is written only by setFee, which
// nothing here triggers: it therefore stays at 0 throughout. Second,
// during epoch 0, the only one where the ternary comparison could then be
// true, feeNum is exactly NOMINAL_FEE_NUM, set by the constructor.
// The "current mandate" branch of the ternary is therefore never taken here with a
// value that distinguishes it from the other branch. A contract whose feeInForce()
// were written `return NOMINAL_FEE_NUM` would pass this file identically, from
// the first to the last `it`.
//
// Since setFee has been handed to the manager of the current mandate, a legitimate
// ABI route exists to write lastSetFeeEpoch (setManager, then setFee within the
// priority window of the mandate); it belongs to the setFee suite, not to
// this one, whose scope remains the READ by a third party.
//
// The proof therefore lives elsewhere, in test/Pool.feeInForce.t.sol: it is
// obtained there by forging the shared slot with vm.store, the only way to exhibit a
// state where the two branches return different values. A reader who
// saw only the present file would conclude there is coverage in
// appearance only, and they would be right: this is why the warning
// opens the file rather than hiding further down.
//
// What this layer covers, and which has its own value: the READ by
// a third party. The front end, and later the auction bot, will call feeInForce()
// by eth_call through the generated ABI, without sending a transaction, to
// display or anticipate the fee in force. Same justification as for
// test/Pool.currentEpoch.test.ts, whose form this file takes over. What is
// checked here is therefore: that the function is indeed exposed and readable without a
// transaction, that it returns the deployment value of the POOL QUERIED and not
// a number engraved in the ABI (hence two pools with different nominals, section
// I.A), that the epoch change requires no call, and that the read
// moves nothing, even when paused.
//
// Out of scope, explicitly: setFee in all its forms (the legacy
// onlyOwner one was removed, the manager setFee is covered elsewhere), and
// the fee path of swap(), which today reads the RAW feeNum and not
// feeInForce() (Pool.sol:218). This divergence is known and its resolution
// belongs to a later step: no test in this file pins it down,
// in either direction.
//
// See test/README.md for the full approach, the list of edge cases
// grouped by function, and why the fixtures below are duplicated
// from the seven other files rather than shared.

import { network } from "hardhat";
import { describe, it } from "node:test";
import assert from "node:assert/strict";

const { viem, networkHelpers } = await network.create();

// ---------------------------------------------------------------------------
// Contract constants (hard-coded duplicates here: Pool.sol is frozen for this
// task, these values are not read from the contract).
// ---------------------------------------------------------------------------

const DEFAULT_FEE_NUM = 5n; // _nominalFeeNum of the reference deployment
const MIN_FEE_NUM = 1n; // _minFeeNum, cf. PoolTestBase.sol
const EPOCH_DURATION = 14400n; // 4h, cf. build-auction.md 5.0 bis
const PRIORITY_WINDOW = 12n; // cf. build-auction.md 5.0 bis

// The second nominal of section I.A. Chosen very far from DEFAULT_FEE_NUM, and
// under the constructor bound: the FeeTooHigh guard requires
// _nominalFeeNum * UNBALANCE_FACTOR <= MAX_FEE_NUM, i.e. 20 * 2 = 40 <= 50.
const ALTERNATE_FEE_NUM = 20n;

// Seeding of the fixture of sections III.A and III.B: 100 units at 8
// decimals on each leg, exactly the seeding of Pool.pause.test.ts and
// of Pool.currentEpoch.test.ts.
const SEED_AMOUNT = 100n * 10n ** 8n; // 1e10

// The far epoch of section II.B. Chosen far from the first rollover
// to show that the fallback to the nominal does not hold only on the first turn of the
// counter.
const FAR_EPOCH = 42n;

// ---------------------------------------------------------------------------
// Fixtures and helpers
//
// Duplicated from Pool.currentEpoch.test.ts and Pool.constructor.test.ts,
// deliberately. This file opens its own network connection via
// network.create(): sharing it with the other files would mean
// sharing the blockchain state and the loadFixture cache between suites that
// must be able to run, fail and evolve separately (see
// test/README.md). Nothing is imported from another test file, including
// the deployPoolWith of Pool.constructor.test.ts, whose approach is
// taken over but rewritten locally.
// ---------------------------------------------------------------------------

async function deployTokensFixture() {
  const [deployer, depositor, other, treasury] = await viem.getWalletClients();

  const wbtc = await viem.deployContract("MockWrappedBTC", ["Wrapped BTC", "wBTC"]);
  const cbbtc = await viem.deployContract("MockWrappedBTC", ["Coinbase BTC", "cbBTC"]);
  const lbtc = await viem.deployContract("MockWrappedBTC", ["Lombard BTC", "lBTC"]);

  const tokens = [wbtc, cbbtc, lbtc] as const;
  const tokenAddresses = [wbtc.address, cbbtc.address, lbtc.address] as const;

  return { deployer, depositor, other, treasury, tokens, wbtc, cbbtc, lbtc, tokenAddresses };
}

type TokensFixture = Awaited<ReturnType<typeof deployTokensFixture>>;

// Deploys a pool on already-existing tokens, letting the caller choose
// the nominal. This parameter is the subject of section I.A: a
// read that returned the same number for two distinct nominals would be a
// constant, not a state read.
async function deployPoolWith(base: TokensFixture, nominalFeeNum: bigint) {
  const mrn = await viem.deployContract("MRN", []);
  return viem.deployContract("Pool", [
    [...base.tokenAddresses],
    EPOCH_DURATION,
    PRIORITY_WINDOW,
    MIN_FEE_NUM,
    nominalFeeNum,
    base.treasury.account.address,
    mrn.address,
    base.deployer.account.address,
  ]);
}

// The reference deployment, the one carried by the rest of the suite.
async function deployPoolFixture() {
  const base = await deployTokensFixture();
  const pool = await deployPoolWith(base, DEFAULT_FEE_NUM);

  // GENESIS is read ON CHAIN, never recomputed from the test clock:
  // it is the anchor of all the dates of this file.
  const genesis = await pool.read.GENESIS();

  return { ...base, pool, genesis };
}

type PoolFixture = Awaited<ReturnType<typeof deployPoolFixture>>;

// Pool seeded with equal amounts (1e10 on each reserve), then paused
// by its owner. Serves the two sections that examine the independence of the
// view from the pool state.
async function deploySeededPausedPoolFixture() {
  const base = await deployPoolFixture();

  for (const token of base.tokens) {
    await token.write.mint([base.depositor.account.address, SEED_AMOUNT]);
    await token.write.approve([base.pool.address, SEED_AMOUNT], {
      account: base.depositor.account,
    });
  }
  await base.pool.write.addLiquidity([0n, SEED_AMOUNT, 0n], {
    account: base.depositor.account,
  });

  await base.pool.write.pause({ account: base.deployer.account });

  return base;
}

// Places the next block EXACTLY on `timestamp`, then mines it.
//
// Why setNextBlockTimestamp + mine rather than time.increase(delta): the
// target is absolute, so the assertion bears on the date that the comment
// announces, without drifting by the second consumed by each preceding
// transaction. Mining an EMPTY block is not sending a transaction: this is
// precisely what section II wants to show, the fallback to the nominal
// costs nobody a call.
async function warpTo(timestamp: bigint) {
  await networkHelpers.time.setNextBlockTimestamp(timestamp);
  await networkHelpers.mine();
}

// Reads all the pool state that a clandestine write in feeInForce()
// could move. Serves section III.A.
async function readMutableState(pool: PoolFixture["pool"]) {
  return {
    reserves: [
      await pool.read.reserves([0n]),
      await pool.read.reserves([1n]),
      await pool.read.reserves([2n]),
    ],
    feeNum: await pool.read.feeNum(),
    lastSetFeeEpoch: await pool.read.lastSetFeeEpoch(),
    totalSupply: await pool.read.totalSupply(),
  };
}

const bigintReplacer = (_key: string, value: unknown) =>
  typeof value === "bigint" ? value.toString() : value;

describe("Pool.feeInForce", async function () {

  // ---------------------------------------------------------------------------
  // I] The value returned at deployment
  // ---------------------------------------------------------------------------

  describe("I] The value returned at deployment", function () {
    describe("A) The nominal passed to the constructor, on two distinct pools", function () {
      // The two `it` of this subsection are read TOGETHER. Each alone
      // shows a number; the pair shows that this number follows the argument of the
      // constructor of the pool queried, and is therefore neither engraved in the ABI nor
      // shared between deployments. It is the only thing that this layer
      // can say against the constant hypothesis, and it is weak:
      // NOMINAL_FEE_NUM being itself an immutable set by the constructor,
      // a `return NOMINAL_FEE_NUM` would also pass these two tests.
      it("a pool deployed with _nominalFeeNum = 5 returns 5", async function () {
        const base = await networkHelpers.loadFixture(deployTokensFixture);
        const pool = await deployPoolWith(base, DEFAULT_FEE_NUM);

        const fee = await pool.read.feeInForce();
        assert.equal(
          fee,
          DEFAULT_FEE_NUM,
          `feeInForce() is ${fee} at deployment, expected ${DEFAULT_FEE_NUM} (_nominalFeeNum of the constructor)`,
        );
      });

      it("a pool deployed with _nominalFeeNum = 20 returns 20", async function () {
        const base = await networkHelpers.loadFixture(deployTokensFixture);
        const pool = await deployPoolWith(base, ALTERNATE_FEE_NUM);

        const fee = await pool.read.feeInForce();
        assert.equal(
          fee,
          ALTERNATE_FEE_NUM,
          `feeInForce() is ${fee} on a pool deployed with ${ALTERNATE_FEE_NUM}, expected ${ALTERNATE_FEE_NUM}: the view follows the constructor argument, it is not engraved in the ABI`,
        );
      });
    });

    describe("B) Agreement with the raw getter feeNum()", function () {
      it("at epoch 0, feeInForce() and feeNum() return the same value", async function () {
        // AUDIT F7: since the sentinel, lastSetFeeEpoch
        // (type(uint32).max) DIFFERS from currentEpoch() (0) from epoch 0,
        // and the ternary takes its second branch, the nominal. Since the
        // constructor set feeNum = NOMINAL_FEE_NUM, the two branches
        // coincide: this agreement therefore does NOT say which branch was taken.
        // What it locks in is that a front end reading either getter
        // during the first epoch would display the same figure.
        const { pool } = await networkHelpers.loadFixture(deployPoolFixture);

        const [fee, raw] = [await pool.read.feeInForce(), await pool.read.feeNum()];
        assert.equal(
          fee,
          BigInt(raw),
          `feeInForce() is ${fee} and feeNum() is ${raw} at epoch 0, expected the same value twice`,
        );
      });
    });

    describe("C) lastSetFeeEpoch is readable through the ABI", function () {
      it("lastSetFeeEpoch() is the sentinel type(uint32).max at deployment", async function () {
        // AUDIT F7. The constructor now sets the sentinel "no
        // mandate fee has ever been set". Before, it did not
        // write it and the field stayed at the slot default value, 0,
        // which is a REAL epoch number and coincides with epoch 0: the
        // manager of the first mandate received FeeAlreadySetThisEpoch
        // without having written anything.
        //
        // This test locks in two things at once: that the field is indeed
        // exposed as public, which the front end will need to know whether the
        // current mandate has already set its fee, and that its starting
        // value is outside the domain of reachable epochs.
        const { pool } = await networkHelpers.loadFixture(deployPoolFixture);

        const lastSetFeeEpoch = await pool.read.lastSetFeeEpoch();
        assert.equal(
          BigInt(lastSetFeeEpoch),
          2n ** 32n - 1n,
          `lastSetFeeEpoch() is ${lastSetFeeEpoch} at deployment, expected ${2n ** 32n - 1n} (sentinel type(uint32).max)`,
        );
      });
    });
  });

  // ---------------------------------------------------------------------------
  // II] The fallback to the nominal when the epoch has rolled over
  //
  // What these two `it` show FROM THE OUTSIDE: time passes, no mandate
  // fee is in force any more, and nobody sent anything. They do
  // not show that the view switched: on the current state of the contract, it
  // already returned the nominal at epoch 0. The rollover itself is proven in
  // test/Pool.feeInForce.t.sol, section III.
  // ---------------------------------------------------------------------------

  describe("II] The fallback to the nominal when the epoch has rolled over", function () {
    describe("A) Epoch 1", function () {
      it("at GENESIS + EPOCH_DURATION, feeInForce() returns NOMINAL_FEE_NUM without any transaction having been sent", async function () {
        // Worked by hand: (GENESIS + 14400 - GENESIS) / 14400 = 1, so
        // lastSetFeeEpoch differs from currentEpoch() (1) and the ternary takes
        // its second branch. AUDIT F7: lastSetFeeEpoch is the sentinel
        // type(uint32).max at deployment, no longer 0; the conclusion does not
        // change, the sentinel equals no reachable epoch. The only block mined between deployment and
        // the read is EMPTY: no caller had to pay a SSTORE
        // resetting to zero, which is the whole point of the lazy reset.
        const { pool, genesis } = await networkHelpers.loadFixture(deployPoolFixture);

        await warpTo(genesis + EPOCH_DURATION);

        const fee = await pool.read.feeInForce();
        assert.equal(
          fee,
          DEFAULT_FEE_NUM,
          `feeInForce() is ${fee} at epoch 1, expected ${DEFAULT_FEE_NUM} (NOMINAL_FEE_NUM)`,
        );
      });
    });

    describe("B) A far epoch", function () {
      it("in the middle of epoch 42, feeInForce() still returns NOMINAL_FEE_NUM", async function () {
        // Worked by hand: GENESIS + 42 * 14400 + 7200 = GENESIS + 612000,
        //   612000 / 14400 = 42.5 -> 42 in integer division.
        // Forty-two epochs without the slightest call, and the view still returns
        // a usable value: the property does not hold only on the first turn
        // of the counter, and it does not degrade with elapsed time.
        const { pool, genesis } = await networkHelpers.loadFixture(deployPoolFixture);

        await warpTo(genesis + FAR_EPOCH * EPOCH_DURATION + EPOCH_DURATION / 2n);

        const fee = await pool.read.feeInForce();
        assert.equal(
          fee,
          DEFAULT_FEE_NUM,
          `feeInForce() is ${fee} in the middle of epoch ${FAR_EPOCH}, expected ${DEFAULT_FEE_NUM} (NOMINAL_FEE_NUM)`,
        );
      });
    });
  });

  // ---------------------------------------------------------------------------
  // III] Properties of the read
  // ---------------------------------------------------------------------------

  describe("III] Properties of the read", function () {
    describe("A) The read has no side effect", function () {
      it("calling feeInForce() moves no readable value of the contract", async function () {
        // feeInForce() is declared `view` (Pool.sol:134), so the compiler
        // already forbids writing. What this test adds is the observation
        // from outside, the only one the front end can make: on a seeded
        // pool, hence with a non-trivial state to move, reserves, feeNum,
        // lastSetFeeEpoch and totalSupply are identical before and after
        // several reads separated by a jump of epochs.
        //
        // The practical point behind it: the read goes out as an eth_call, it
        // costs nothing. A view that had lost its `view` would require a
        // transaction, and the auction bot would pay gas to read the fee
        // before each decision.
        const { pool, genesis } = await networkHelpers.loadFixture(deploySeededPausedPoolFixture);

        const before = await readMutableState(pool);

        await pool.read.feeInForce();
        await warpTo(genesis + 5n * EPOCH_DURATION);
        await pool.read.feeInForce();

        const after = await readMutableState(pool);
        assert.deepEqual(
          after,
          before,
          `state after reads=${JSON.stringify(after, bigintReplacer)}, expected identical to before=${JSON.stringify(before, bigintReplacer)}`,
        );
      });
    });

    describe("B) The pause does not change the returned value", function () {
      it("on a paused pool, feeInForce() returns the same value as unpaused", async function () {
        // DESIGN CHOICE, not an oversight. feeInForce() does not carry
        // whenNotPaused, unlike addLiquidity and swap (Pool.sol:163,
        // Pool.sol:215). A view guarded by the pause would moreover be a
        // fault: the pause stops what MOVES value, it has no
        // reason to blind a front end or a bot that wants to display, or archive,
        // the fee in force during the incident. The same reasoning holds
        // for currentEpoch(), whose clock keeps rolling while paused
        // (see Pool.currentEpoch.test.ts, III.B).
        const { pool } = await networkHelpers.loadFixture(deploySeededPausedPoolFixture);

        const paused = await pool.read.paused();
        assert.equal(paused, true, `the fixture should start paused, paused() is ${paused}`);

        const fee = await pool.read.feeInForce();
        assert.equal(
          fee,
          DEFAULT_FEE_NUM,
          `feeInForce() is ${fee} on a paused pool, expected ${DEFAULT_FEE_NUM}: the view stays readable while paused`,
        );
      });
    });
  });
});
