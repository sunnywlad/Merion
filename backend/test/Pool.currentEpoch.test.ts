// Functional TypeScript suite for Pool.currentEpoch().
//
// Why a separate file: currentEpoch() belongs to none of the functions
// already covered. It is neither an entry point that moves value, nor a
// value frozen at deployment: it is a CLOCK, and a clock is tested by the
// passing of time, not by amounts. The whole existing suite is written at
// frozen time (a single exception, the setFee of Pool.pause.test.ts);
// grafting jumps of several hours onto it would make its fixtures
// dependent on a temporal state they have no reason to
// carry.
//
// What the function says exactly (Pool.sol:92-94):
//
//   (block.timestamp - GENESIS) / EPOCH_DURATION
//
// Three consequences that this file pins down. First, the counter is
// NEVER stored: it is derived at each read from two immutables and the
// block clock. This is a design choice, not a gap: no
// transaction needs to be sent to advance the auction, so
// no epoch can be "skipped" for lack of a caller. Next, integer
// division makes the boundary the only place where the function can be
// wrong, hence section II, which is the heart of the file. Finally, nothing in
// this formula looks at the pool state: neither the reserves, nor the fee, nor
// Pausable. Section III.B draws the protocol's accepted risk from it.
//
// Why TypeScript/viem rather than Solidity here: the question is that
// of an EXTERNAL READER. The front end, and later the auction bot, will call
// currentEpoch() by eth_call through the generated ABI, without sending a
// transaction, to know which mandate is running. What this suite checks is
// therefore that this read returns the right number at every instant of
// simulated time, exactly as networkHelpers advances it. A Solidity test would do it
// by vm.warp from inside the EVM, which answers a different
// question: that of the formula, not that of the read.
//
// See test/README.md for the full approach, the list of edge cases
// grouped by function, and why the fixtures below are duplicated
// from the five other files rather than shared.

import { network } from "hardhat";
import { describe, it } from "node:test";
import assert from "node:assert/strict";

const { viem, networkHelpers } = await network.create();

// ---------------------------------------------------------------------------
// Contract constants (hard-coded duplicates here: Pool.sol is frozen for this
// task, these values are not read from the contract).
// ---------------------------------------------------------------------------

const DEFAULT_FEE_NUM = 5n; // _nominalFeeNum
const MIN_FEE_NUM = 1n; // _minFeeNum, cf. PoolTestBase.sol
const EPOCH_DURATION = 14400n; // 4h, cf. build-auction.md 5.0 bis
const PRIORITY_WINDOW = 12n; // cf. build-auction.md 5.0 bis

// Seeding of the fixture used by section III.B (paused pool) and
// III.C (no side effect): 100 units at 8 decimals on each leg,
// exactly the seeding of Pool.pause.test.ts.
const SEED_AMOUNT = 100n * 10n ** 8n; // 1e10

// The arbitrary epoch of section II.C. Chosen far from the first
// rollover to show that the integer division does not hold only on the
// first turn of the counter.
const FAR_EPOCH = 7n;

// ---------------------------------------------------------------------------
// Fixtures and helpers
//
// Duplicated from Pool.pause.test.ts, deliberately. This file opens its own
// network connection via network.create(): sharing it with the other
// files would mean sharing the blockchain state and the loadFixture cache
// between suites that must be able to run, fail and
// evolve separately (see test/README.md).
// ---------------------------------------------------------------------------

async function deployTokensAndPoolFixture() {
  const [deployer, depositor, other, treasury] = await viem.getWalletClients();

  const wbtc = await viem.deployContract("MockWrappedBTC", ["Wrapped BTC", "wBTC"]);
  const cbbtc = await viem.deployContract("MockWrappedBTC", ["Coinbase BTC", "cbBTC"]);
  const lbtc = await viem.deployContract("MockWrappedBTC", ["Lombard BTC", "lBTC"]);
  const mrn = await viem.deployContract("MRN", []);
  const tokens = [wbtc, cbbtc, lbtc] as const;

  // The 7th constructor argument, just before _owner, is the MRN address
  // that the Pool uses to pay the LP rent (I.4).
  const pool = await viem.deployContract("Pool", [
    [wbtc.address, cbbtc.address, lbtc.address],
    EPOCH_DURATION,
    PRIORITY_WINDOW,
    MIN_FEE_NUM,
    DEFAULT_FEE_NUM,
    treasury.account.address,
    mrn.address,
    deployer.account.address,
  ]);

  // GENESIS is read ON CHAIN, never recomputed from the test clock:
  // it is the anchor of all the expected values of this file, and
  // recomputing it would amount to reimplementing the line under test.
  const genesis = await pool.read.GENESIS();

  return { deployer, depositor, other, tokens, wbtc, cbbtc, lbtc, mrn, pool, genesis };
}

type PoolFixture = Awaited<ReturnType<typeof deployTokensAndPoolFixture>>;

// Pool seeded with equal amounts (1e10 on each reserve), then paused
// by its owner. Serves the two sections that examine the independence of
// the clock from the pool state.
async function deploySeededPausedPoolFixture() {
  const base = await deployTokensAndPoolFixture();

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
// boundary of section II is played out to the second, and a relative delta
// would drift by the second consumed by each preceding transaction. Here
// the target is absolute, so the assertion bears on the exact value that the
// comment announces.
//
// The eth_call that follows does read that block: under Hardhat, a read without
// a specified block runs on `latest`, hence on the block that this function
// has just mined.
async function warpTo(timestamp: bigint) {
  await networkHelpers.time.setNextBlockTimestamp(timestamp);
  await networkHelpers.mine();
}

// Reads reserves / feeNum / lastSetFeeEpoch / totalSupply, that is to say all
// the pool state that a clandestine write in currentEpoch() could
// move. Serves section III.C.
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

describe("Pool.currentEpoch", async function () {

  // ---------------------------------------------------------------------------
  // I] The starting epoch
  // ---------------------------------------------------------------------------

  describe("I] The starting epoch", function () {
    describe("A) At deployment", function () {
      it("currentEpoch() is 0 on the deployment block", async function () {
        // Worked by hand: block.timestamp == GENESIS, so
        //   (GENESIS - GENESIS) / 14400 = 0 / 14400 = 0.
        // Epoch 0 is the deployment one, numbering does not start
        // at 1. Everything else in the file depends on it: each expected
        // value below is a count of rollovers SINCE this
        // origin.
        const { pool } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        const epoch = await pool.read.currentEpoch();
        assert.equal(
          epoch,
          0n,
          `currentEpoch() is ${epoch} at deployment, expected 0`,
        );
      });

      it("currentEpoch() is still 0 one second after deployment", async function () {
        // The counter does not move at the first elapsed second: without this
        // case, a contract that returned `block.timestamp - GENESIS` without
        // dividing would pass the previous test (0 - 0 = 0) and fail
        // only much further on.
        // Worked by hand: (GENESIS + 1 - GENESIS) / 14400 = 1 / 14400 = 0.
        const { pool, genesis } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await warpTo(genesis + 1n);

        const epoch = await pool.read.currentEpoch();
        assert.equal(
          epoch,
          0n,
          `currentEpoch() is ${epoch} at GENESIS + 1, expected 0`,
        );
      });
    });
  });

  // ---------------------------------------------------------------------------
  // II] The boundary of the first rollover
  //
  // The heart of the file. The function is an integer division: everywhere
  // else in an epoch, it can be wrong only if it is
  // grossly wrong, and the first test to come along would see it. It is at the
  // SECOND of the rollover that an off-by-one error (a < instead of a <=, a
  // GENESIS shifted by one unit) becomes visible, and nowhere else.
  //
  // The two `it` of section A are therefore read together: each alone
  // proves one value, the pair locates the boundary.
  // ---------------------------------------------------------------------------

  describe("II] The boundary of the first rollover", function () {
    describe("A) The last second of epoch 0 and the first of epoch 1", function () {
      it("at GENESIS + EPOCH_DURATION - 1, currentEpoch() is still 0", async function () {
        // Worked by hand: (GENESIS + 14399 - GENESIS) / 14400
        //                  = 14399 / 14400 = 0 (integer division).
        // This is the very last second of the first mandate.
        const { pool, genesis } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await warpTo(genesis + EPOCH_DURATION - 1n);

        const epoch = await pool.read.currentEpoch();
        assert.equal(
          epoch,
          0n,
          `currentEpoch() is ${epoch} at GENESIS + EPOCH_DURATION - 1, expected 0 (last second of epoch 0)`,
        );
      });

      it("at GENESIS + EPOCH_DURATION, currentEpoch() is 1", async function () {
        // Worked by hand: (GENESIS + 14400 - GENESIS) / 14400
        //                  = 14400 / 14400 = 1.
        // One second later than the previous case, and the mandate has changed
        // hands. The bound is therefore INCLUSIVE on the next-epoch side: an
        // epoch lasts EPOCH_DURATION full seconds, from its first
        // instant included to the first instant of the next excluded.
        const { pool, genesis } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await warpTo(genesis + EPOCH_DURATION);

        const epoch = await pool.read.currentEpoch();
        assert.equal(
          epoch,
          1n,
          `currentEpoch() is ${epoch} at GENESIS + EPOCH_DURATION, expected 1 (first second of epoch 1)`,
        );
      });
    });

    describe("B) The following boundaries are spaced exactly EPOCH_DURATION apart", function () {
      it("at GENESIS + 2 * EPOCH_DURATION - 1, currentEpoch() is still 1", async function () {
        // Worked by hand: (28800 - 1) / 14400 = 28799 / 14400 = 1.
        // The second rollover behaves like the first: GENESIS is not
        // a special case, the formula is
        // uniform.
        const { pool, genesis } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await warpTo(genesis + 2n * EPOCH_DURATION - 1n);

        const epoch = await pool.read.currentEpoch();
        assert.equal(
          epoch,
          1n,
          `currentEpoch() is ${epoch} at GENESIS + 2 * EPOCH_DURATION - 1, expected 1`,
        );
      });

      it("at GENESIS + 2 * EPOCH_DURATION, currentEpoch() is 2", async function () {
        // Worked by hand: 28800 / 14400 = 2.
        const { pool, genesis } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await warpTo(genesis + 2n * EPOCH_DURATION);

        const epoch = await pool.read.currentEpoch();
        assert.equal(
          epoch,
          2n,
          `currentEpoch() is ${epoch} at GENESIS + 2 * EPOCH_DURATION, expected 2`,
        );
      });
    });

    describe("C) An arbitrary epoch, far from the first rollover", function () {
      it("in the middle of epoch 7, currentEpoch() is 7", async function () {
        // A point TAKEN IN THE MIDDLE, not on a boundary: what this case
        // adds to the four previous ones is that the division still holds
        // after several turns of the counter, and not only around
        // the origin.
        // Worked by hand: GENESIS + 7 * 14400 + 7200 = GENESIS + 108000,
        //   108000 / 14400 = 7.5 -> 7 in integer division.
        const { pool, genesis } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await warpTo(genesis + FAR_EPOCH * EPOCH_DURATION + EPOCH_DURATION / 2n);

        const epoch = await pool.read.currentEpoch();
        assert.equal(
          epoch,
          FAR_EPOCH,
          `currentEpoch() is ${epoch} in the middle of epoch ${FAR_EPOCH}, expected ${FAR_EPOCH}`,
        );
      });

      it("at the last second of epoch 7, currentEpoch() is still 7", async function () {
        // Worked by hand: GENESIS + 8 * 14400 - 1 = GENESIS + 115199,
        //   115199 / 14400 = 7 (integer division).
        // Same boundary as section A, but eight epochs further on:
        // the gap between two rollovers does not drift.
        const { pool, genesis } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await warpTo(genesis + (FAR_EPOCH + 1n) * EPOCH_DURATION - 1n);

        const epoch = await pool.read.currentEpoch();
        assert.equal(
          epoch,
          FAR_EPOCH,
          `currentEpoch() is ${epoch} at the last second of epoch ${FAR_EPOCH}, expected ${FAR_EPOCH}`,
        );
      });
    });
  });

  // ---------------------------------------------------------------------------
  // III] Properties of the clock
  //
  // This section no longer tests a value but what the formula guarantees
  // whatever the date: monotonicity, independence from the
  // pool state, and the absence of side effects.
  // ---------------------------------------------------------------------------

  describe("III] Properties of the clock", function () {
    describe("A) The read is monotonic", function () {
      it("four reads separated by time jumps never decrease", async function () {
        // block.timestamp never goes backwards and GENESIS is immutable: the
        // numerator is therefore increasing, and integer division by a
        // strictly positive constant preserves that order. This is what
        // will allow the auction bot to compare two reads without ever
        // having to wonder whether the second is "before" the first.
        // Jumps chosen unequal (a half-epoch, one second, three
        // epochs) so that the property does not hold thanks to the step chosen.
        // Worked by hand, successive expected values:
        //   GENESIS                      -> 0
        //   + 7200                       -> 0   (7200 / 14400)
        //   + 7201                       -> 0   (7201 / 14400)
        //   + 7201 + 43200 = 50401       -> 3   (50401 / 14400 = 3.5)
        const { pool, genesis } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        const offsets = [0n, EPOCH_DURATION / 2n, EPOCH_DURATION / 2n + 1n, EPOCH_DURATION / 2n + 1n + 3n * EPOCH_DURATION];

        const readings: bigint[] = [];
        for (const offset of offsets) {
          if (offset > 0n) {
            await warpTo(genesis + offset);
          }
          readings.push(await pool.read.currentEpoch());
        }

        const decreasing = readings.findIndex(
          (value, index) => index > 0 && value < readings[index - 1]!,
        );
        assert.equal(
          decreasing,
          -1,
          `successive reads=[${readings}]: the read at index ${decreasing} decreases relative to the previous one`,
        );
      });

      it("two reads in the SAME block return the same value", async function () {
        // Corollary of monotonicity, and a property in its own right: without a
        // transaction between the two, block.timestamp is identical, so the
        // value is too. This is what allows a front end to read
        // currentEpoch() several times to compose a display without
        // risking mixing two mandates.
        const { pool, genesis } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await warpTo(genesis + 3n * EPOCH_DURATION);

        const first = await pool.read.currentEpoch();
        const second = await pool.read.currentEpoch();
        assert.equal(
          second,
          first,
          `two reads of the same block return ${first} then ${second}, expected the same value twice`,
        );
      });
    });

    describe("B) The clock does not stop when the pool is paused", function () {
      it("the counter advances during the pause, exactly as without it", async function () {
        // ACCEPTED AND DOCUMENTED RISK OF THE PROTOCOL, not a defect.
        //
        // currentEpoch() reads only block.timestamp, GENESIS and
        // EPOCH_DURATION (Pool.sol:92-94). None of these three knows
        // Pausable: the division into mandates therefore keeps rolling during
        // a pause. Consequence to know: a manager who won
        // the auction sees their mandate run out without being able to act if the owner
        // pauses the pool, and does not recover the lost time.
        //
        // The opposite choice (freezing the counter during the pause) would cost
        // far more than it brings: the cumulative paused time would
        // have to be stored, hence a write at each rollover, and
        // currentEpoch() would cease to be derivable off chain by a simple
        // computation on GENESIS. This test therefore locks in the intended behaviour, it does not
        // flag a bug to fix.
        //
        // Worked by hand: the pause is set well before the first
        // boundary, then time jumps to GENESIS + 3 * 14400 = +43200,
        //   43200 / 14400 = 3.
        const { pool, genesis } = await networkHelpers.loadFixture(deploySeededPausedPoolFixture);

        const pausedBefore = await pool.read.paused();
        assert.equal(pausedBefore, true, `the fixture should start paused, paused() is ${pausedBefore}`);

        await warpTo(genesis + 3n * EPOCH_DURATION);

        const epoch = await pool.read.currentEpoch();
        assert.equal(
          epoch,
          3n,
          `currentEpoch() is ${epoch} after three epochs passed WHILE PAUSED, expected 3: the clock does not freeze`,
        );
      });

      it("the pause does not shift the boundary either: at GENESIS + EPOCH_DURATION - 1 the counter is still 0", async function () {
        // Second angle on the same risk. The previous test shows that the
        // counter advances; this one shows that it advances AT THE SAME
        // INSTANTS. A contract that had tried to compensate for the pause,
        // even partially, would shift that boundary, and the sole
        // assertion "the counter moved" would not see it.
        // Worked by hand: 14399 / 14400 = 0, identical to the non-paused case
        // of section II.A.
        const { pool, genesis } = await networkHelpers.loadFixture(deploySeededPausedPoolFixture);

        await warpTo(genesis + EPOCH_DURATION - 1n);

        const epoch = await pool.read.currentEpoch();
        assert.equal(
          epoch,
          0n,
          `currentEpoch() is ${epoch} at GENESIS + EPOCH_DURATION - 1 while paused, expected 0 (same boundary as unpaused)`,
        );
      });
    });

    describe("C) The read has no side effect", function () {
      it("calling currentEpoch() moves no readable value of the contract", async function () {
        // currentEpoch() is declared `view` (Pool.sol:92), so the
        // compiler already forbids writing. What this test adds is
        // the observation from outside, the only one the front end can
        // make: on a seeded pool, hence with a non-trivial state to
        // move, the four mutable values of the contract are identical
        // before and after several reads.
        //
        // The read also goes through no transaction: viem
        // sends it as an eth_call, which is precisely the point. A
        // function that had lost its `view` would require a transaction and
        // would consume gas at each consultation of the current mandate, and the
        // auction bot would pay to read the time.
        const { pool, genesis } = await networkHelpers.loadFixture(deploySeededPausedPoolFixture);

        const before = await readMutableState(pool);

        await pool.read.currentEpoch();
        await warpTo(genesis + 5n * EPOCH_DURATION);
        await pool.read.currentEpoch();

        const after = await readMutableState(pool);
        assert.deepEqual(
          after,
          before,
          `state after reads=${JSON.stringify(after, (_key, value) => typeof value === "bigint" ? value.toString() : value)}, expected identical to before=${JSON.stringify(before, (_key, value) => typeof value === "bigint" ? value.toString() : value)}`,
        );
      });

      it("the counter is not stored: it is derived from GENESIS and EPOCH_DURATION, both unchanged", async function () {
        // The counterpart of the previous test, seen from the inputs of the formula
        // rather than from the mutable state. If the epoch were stored
        // somewhere, advancing by five epochs should move
        // something; here the only two terms that are not block.timestamp
        // are immutable and stay so, and that is what makes the counter
        // recomputable off chain without ever querying the contract.
        const { pool, genesis } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await warpTo(genesis + 5n * EPOCH_DURATION);
        await pool.read.currentEpoch();

        const genesisAfter = await pool.read.GENESIS();
        const epochDurationAfter = await pool.read.EPOCH_DURATION();
        assert.deepEqual(
          [genesisAfter, epochDurationAfter],
          [genesis, EPOCH_DURATION],
          `[GENESIS, EPOCH_DURATION] are [${genesisAfter}, ${epochDurationAfter}] five epochs later, expected [${genesis}, ${EPOCH_DURATION}]`,
        );
      });
    });
  });
});
