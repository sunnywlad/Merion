// Functional TypeScript suite for Pool.setFee(), the sole lever of the
// current mandate's manager.
//
// Why a separate file: setFee belongs to none of the existing suites.
// It is not an AMM function: it moves no
// token, emits neither Swapped nor AddedLiquidity, and has no business in
// Pool.swap.test.ts. Nor is it a nomination function: the
// manager suite covers WHO becomes manager, this one covers WHAT HE
// CAN DO once he is. And it is not the reading of the fee, which
// lives in Pool.feeInForce.{test.ts,t.sol}. What is said here, and nowhere
// else, fits in one sentence: "the current mandate's manager sets the
// rate of his epoch, once, at the start of his mandate, within a band twice
// as narrow as the protocol ceiling".
//
// Why TypeScript/viem rather than Solidity here: the four guards of
// setFee (Pool.sol:153-170) concern WHO calls, WHEN he calls and WITH
// WHAT, and all three can be read from the outside. The auction bot will send
// this transaction from a real account, a few seconds after the
// epoch rollover, and the front end will re-read feeInForce() by eth_call right
// after. It is that path, with its distinct accounts (the deployment
// owner, the mandate's manager, the manager of ANOTHER mandate,
// an arbitrary third party) and its clock set to the second, that this suite
// exercises. The question "for any input" belongs to the fuzz of
// test/Pool.setFee.t.sol.
//
// Scope. The suite uses feeInForce() as an OBSERVABLE: it is the
// only read that says what the protocol charges. It does not re-test it
// though: it has its own file. Nor does it test setManager,
// setAuction or manager() for themselves (Pool.manager.test.ts), nor the
// constructor, nor the pause, nor the AMM. It says nothing of the swap fee path:
// swap currently reads the RAW feeNum and not feeInForce()
// (Pool.sol:249), a known divergence whose resolution belongs to a later
// build step, and which no test in this file pins down one way
// or the other.
//
// See test/README.md for the full approach and the list of edge cases
// grouped by function.

import { getAddress, zeroAddress } from "viem";
import { network } from "hardhat";
import { describe, it } from "node:test";
import assert from "node:assert/strict";

const { viem, networkHelpers } = await network.create();

// ---------------------------------------------------------------------------
// Contract constants (duplicated here as literals: Pool.sol is frozen for this
// task, so these values are not read from the contract).
// ---------------------------------------------------------------------------

const NOMINAL_FEE_NUM = 5n; // _nominalFeeNum, see PoolTestBase.sol
const MIN_FEE_NUM = 1n; // _minFeeNum, see PoolTestBase.sol
const EPOCH_DURATION = 14400n; // 4h, see build-auction.md 5.0 bis
const PRIORITY_WINDOW = 12n; // see build-auction.md 5.0 bis
const MAX_FEE_NUM = 50n; // contract constant, Pool.sol:35
const UNBALANCE_FACTOR = 2n; // contract constant, Pool.sol:38

// The MANAGER's ceiling, derived the way setFee derives it (Pool.sol:166).
// It is 25, half of MAX_FEE_NUM: nobody ever pays more than
// 0.50%, and the manager writes a base between 0.01% and 0.25%. The manager's
// band is therefore [1, 25], and MAX_FEE_NUM itself is EXCLUDED from it.
const MAX_MANAGER_FEE_NUM = MAX_FEE_NUM / UNBALANCE_FACTOR;

// The fee set by the nominal tests. Chosen inside the band, different from
// NOMINAL_FEE_NUM and different from both bounds: without this gap from the nominal,
// feeInForce() would return the same value through both branches of its ternary
// and would establish nothing.
const MANDATE_FEE_NUM = 20n;

// The second fee, for scenarios with two successive mandates. Also
// inside the band, and distinct from the previous one as from the nominal.
const SECOND_MANDATE_FEE_NUM = 7n;

// The zero address, the value returned by manager() when no manager is
// named for the current epoch.
const ZERO_ADDRESS = zeroAddress;

// ---------------------------------------------------------------------------
// Fixtures and helpers
//
// Duplicated from Pool.manager.test.ts and Pool.pause.test.ts, deliberately.
// This file opens its own network connection via network.create(): sharing
// it would mean sharing the blockchain state and the loadFixture cache
// between suites that must be able to run, fail and
// evolve separately (see test/README.md).
// ---------------------------------------------------------------------------

// Four roles, and all four matter:
//   deployer     : owner of the pool, the one who nominates as long as `auction` is null,
//                  and who has NO power over the fee;
//   manager      : the epoch 1 manager in most scenarios;
//   otherManager : the manager of ANOTHER mandate, to show that the
//                  guard reads managerOf[currentEpoch()] and not the mapping;
//   thirdParty   : an arbitrary third party, never named anywhere.
async function deployTokensAndPoolFixture() {
  const [deployer, manager, otherManager, thirdParty, treasury] = await viem.getWalletClients();

  const wbtc = await viem.deployContract("MockWrappedBTC", ["Wrapped BTC", "wBTC"]);
  const cbbtc = await viem.deployContract("MockWrappedBTC", ["Coinbase BTC", "cbBTC"]);
  const lbtc = await viem.deployContract("MockWrappedBTC", ["Lombard BTC", "lBTC"]);
  const mrn = await viem.deployContract("MRN", []);

  // The last constructor argument is _owner (Ownable(_owner)):
  // `deployer` is therefore the owner throughout this suite. The 7th argument, just
  // before _owner, is the MRN address the Pool uses to pay out the LP
  // rent (I.4).
  const pool = await viem.deployContract("Pool", [
    [wbtc.address, cbbtc.address, lbtc.address],
    EPOCH_DURATION,
    PRIORITY_WINDOW,
    MIN_FEE_NUM,
    NOMINAL_FEE_NUM,
    treasury.account.address,
    mrn.address,
    deployer.account.address,
  ]);

  const publicClient = await viem.getPublicClient();
  const deploymentBlock = await publicClient.getBlock();
  const genesis = deploymentBlock.timestamp;

  return { deployer, manager, otherManager, thirdParty, wbtc, cbbtc, lbtc, mrn, pool, genesis };
}

// The first instant of epoch `epoch`, in absolute seconds. GENESIS is the
// timestamp of the deployment block, and currentEpoch() equals
// (block.timestamp - GENESIS) / EPOCH_DURATION.
function epochStart(genesis: bigint, epoch: bigint) {
  return genesis + epoch * EPOCH_DURATION;
}

// Places the NEXT transaction at instant `timestamp`, without mining a block.
//
// setNextBlockTimestamp and not time.increase: the priority window is
// TWELVE seconds, and a relative delta would drift by the second consumed by
// each previous transaction of the test (the setManager, notably). This is the
// number one trap of this suite: an `increase(EPOCH_DURATION)` places the
// transaction at offset 1 or 2 of the next epoch, which still passes
// today, and would stop passing at the slightest additional call
// upstream.
async function callAt(timestamp: bigint) {
  await networkHelpers.time.setNextBlockTimestamp(timestamp);
}

// Advances the clock to `timestamp` by mining an EMPTY block. Used for
// pure reads: nobody paid a transaction to change epoch.
async function warpTo(timestamp: bigint) {
  await networkHelpers.time.setNextBlockTimestamp(timestamp);
  await networkHelpers.mine();
}

type PoolFixture = Awaited<ReturnType<typeof deployTokensAndPoolFixture>>;

// The nominal scenario, built once and reused by the whole section I:
// the owner nominates `manager` for epoch 1, then the clock is set to the
// first second of that mandate (offset 0, strictly under PRIORITY_WINDOW)
// and the manager writes his fee.
async function runNominalMandate(fixture: PoolFixture, feeNum: bigint = MANDATE_FEE_NUM) {
  const { pool, manager, genesis } = fixture;

  await pool.write.setManager([1n, manager.account.address]);
  await callAt(epochStart(genesis, 1n));
  await pool.write.setFee([feeNum], { account: manager.account });
}

describe("Pool.setFee", async function () {

  // ---------------------------------------------------------------------------
  // I] The nominal path
  //
  // A single path, split into four independent observables: the raw
  // field, the epoch stamp, the view the front end will read, and the event
  // the indexer will read. The first three are three distinct reads of the same
  // effect, and none replaces the other two: a setFee that wrote
  // feeNum without stamping lastSetFeeEpoch would pass the first and fail
  // the second, and the fee set would be invisible to feeInForce().
  // ---------------------------------------------------------------------------

  describe("I] The nominal path", function () {

    describe("A) The fee set by the current mandate's manager", function () {

      it("feeNum takes the value written by the manager", async function () {
        const fixture = await networkHelpers.loadFixture(deployTokensAndPoolFixture);
        await runNominalMandate(fixture);

        const feeNum = BigInt(await fixture.pool.read.feeNum());
        assert.equal(
          feeNum,
          MANDATE_FEE_NUM,
          `feeNum is ${feeNum} after setFee(${MANDATE_FEE_NUM}) at epoch 1, expected ${MANDATE_FEE_NUM}`,
        );
      });

      it("lastSetFeeEpoch takes the mandate's epoch", async function () {
        // The stamp is what makes the fee VISIBLE: feeInForce()
        // (Pool.sol:137) returns feeNum only if lastSetFeeEpoch equals the current
        // epoch. Without it, writing the raw field would serve no purpose.
        const fixture = await networkHelpers.loadFixture(deployTokensAndPoolFixture);
        await runNominalMandate(fixture);

        const lastSetFeeEpoch = BigInt(await fixture.pool.read.lastSetFeeEpoch());
        assert.equal(
          lastSetFeeEpoch,
          1n,
          `lastSetFeeEpoch is ${lastSetFeeEpoch} after a setFee at epoch 1, expected 1`,
        );
      });

      it("feeInForce() returns the new base during the mandate", async function () {
        // The read the front end and the bot will make. MANDATE_FEE_NUM is
        // different from NOMINAL_FEE_NUM, so this assertion really distinguishes
        // the two branches of the feeInForce() ternary.
        const fixture = await networkHelpers.loadFixture(deployTokensAndPoolFixture);
        await runNominalMandate(fixture);

        const feeInForce = await fixture.pool.read.feeInForce();
        assert.equal(
          feeInForce,
          MANDATE_FEE_NUM,
          `feeInForce() is ${feeInForce} during the epoch 1 mandate, expected ${MANDATE_FEE_NUM} (and not the nominal ${NOMINAL_FEE_NUM})`,
        );
      });
    });

    describe("B) The FeeSet event", function () {

      it("FeeSet carries (epoch, manager, old feeNum, new feeNum)", async function () {
        // The first two arguments are INDEXED (Pool.sol:76), hence
        // present in the receipt topics; the two amounts are in the
        // data. emitWithArgs decodes both from the ABI and
        // checks that exactly one FeeSet is emitted, in the order of the
        // signature.
        //
        // The third argument is the OLD feeNum, read just before
        // the write. On this first mandate it is NOMINAL_FEE_NUM, set by
        // the constructor (Pool.sol:103): it is indeed the observed value, not
        // an assumption: the next test shows it is not always
        // the nominal.
        const fixture = await networkHelpers.loadFixture(deployTokensAndPoolFixture);
        const { pool, manager, genesis } = fixture;

        await pool.write.setManager([1n, manager.account.address]);
        await callAt(epochStart(genesis, 1n));

        await viem.assertions.emitWithArgs(
          pool.write.setFee([MANDATE_FEE_NUM], { account: manager.account }),
          pool,
          "FeeSet",
          [1n, getAddress(manager.account.address), NOMINAL_FEE_NUM, MANDATE_FEE_NUM],
        );
      });

      it("the old feeNum of FeeSet is the RAW, stale field, not the fee in force", async function () {
        // TO KNOW, and that is why this test exists. At the second mandate,
        // the pool charges NOMINAL_FEE_NUM (5): the epoch 1 fee is
        // stale, feeInForce() has already dropped it. But the RAW field feeNum
        // still holds 20, no write having reset it to zero at the
        // epoch change: this is the lazy reset.
        //
        // FeeSet emits this raw field (Pool.sol:172). Its third argument
        // is therefore 20, and NOT 5: the event announces "the old fee was
        // 20" while the protocol was charging 5 a second earlier. An
        // indexer rebuilding the fee history from this
        // argument would be wrong. The test pins the real behaviour rather than
        // the desirable behaviour; the gap is reported, not fixed.
        const fixture = await networkHelpers.loadFixture(deployTokensAndPoolFixture);
        const { pool, manager, genesis } = fixture;

        await pool.write.setManager([1n, manager.account.address]);

        await callAt(epochStart(genesis, 1n));
        await pool.write.setFee([MANDATE_FEE_NUM], { account: manager.account });
        // AUDIT F6: the owner's seeding path is bounded to
        // `currentEpoch() + 1`. The nomination of mandate 2 is therefore made
        // from epoch 1, and no longer in advance from epoch 0.
        await pool.write.setManager([2n, manager.account.address]);

        await callAt(epochStart(genesis, 2n));

        await viem.assertions.emitWithArgs(
          pool.write.setFee([SECOND_MANDATE_FEE_NUM], { account: manager.account }),
          pool,
          "FeeSet",
          [2n, getAddress(manager.account.address), MANDATE_FEE_NUM, SECOND_MANDATE_FEE_NUM],
        );
      });
    });
  });

  // ---------------------------------------------------------------------------
  // II] The four guards, one by one
  //
  // The four guards of Pool.sol:153-170, in the order they are written.
  // Each subsection exercises ONE guard while leaving the other three
  // satisfied: this is what makes each test able to fail for the
  // right reason if the targeted guard disappeared. The RELATIVE order of the guards,
  // for its part, is the subject of section III.
  // ---------------------------------------------------------------------------

  describe("II] The four guards", function () {

    describe("A) NotManager: the caller is not the current mandate's manager", function () {

      it("the pool owner is rejected", async function () {
        // The most counter-intuitive fact of the function, and the one that
        // changed with this commit: setFee is NO LONGER an owner power.
        // The one who deploys, who pauses and who nominates the managers
        // has no right over the fee, unless he is himself the manager
        // of the current mandate.
        const { pool, deployer, manager, genesis } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await pool.write.setManager([1n, manager.account.address]);
        await callAt(epochStart(genesis, 1n));

        await viem.assertions.revertWithCustomError(
          pool.write.setFee([MANDATE_FEE_NUM], { account: deployer.account }),
          pool,
          "NotManager",
        );
      });

      it("an arbitrary third party is rejected", async function () {
        const { pool, manager, thirdParty, genesis } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await pool.write.setManager([1n, manager.account.address]);
        await callAt(epochStart(genesis, 1n));

        await viem.assertions.revertWithCustomError(
          pool.write.setFee([MANDATE_FEE_NUM], { account: thirdParty.account }),
          pool,
          "NotManager",
        );
      });

      it("the manager of ANOTHER mandate is rejected during this one", async function () {
        // The case that distinguishes "manager" from "manager OF THE CURRENT
        // MANDATE". otherManager is really registered in managerOf, for
        // epoch 2; he calls during epoch 1. The guard compares to
        // manager(), that is managerOf[currentEpoch()] (Pool.sol:119),
        // not to "appears somewhere in the mapping". A wrongly written guard
        // would pass the two previous tests and fail here.
        const { pool, manager, otherManager, genesis } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await pool.write.setManager([1n, manager.account.address]);
        // AUDIT F6: the owner's seeding path is bounded to
        // `currentEpoch() + 1`. Mandate 2 is therefore nominated ONCE
        // epoch 1 has begun. The subject of the test is unchanged:
        // otherManager does appear in managerOf, but not at the index
        // that manager() reads.
        await callAt(epochStart(genesis, 1n));
        await pool.write.setManager([2n, otherManager.account.address]);

        await viem.assertions.revertWithCustomError(
          pool.write.setFee([MANDATE_FEE_NUM], { account: otherManager.account }),
          pool,
          "NotManager",
        );
      });
    });

    describe("B) OutsidePriorityWindow: the window is closed", function () {

      it("at offset PRIORITY_WINDOW - 1 the call succeeds", async function () {
        // The LAST open second. With the PRIORITY_WINDOW offset of the next
        // test, this is the pair that pins the boundary: a `<=` in place
        // of the `<` of Pool.sol:154 would pass this one and fail the
        // other, and a window one second shorter would do the opposite.
        //
        // The assertion is on the re-read feeNum, not on the mere absence of a
        // revert.
        const { pool, manager, genesis } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await pool.write.setManager([1n, manager.account.address]);
        await callAt(epochStart(genesis, 1n) + PRIORITY_WINDOW - 1n);
        await pool.write.setFee([MANDATE_FEE_NUM], { account: manager.account });

        const feeNum = BigInt(await pool.read.feeNum());
        assert.equal(
          feeNum,
          MANDATE_FEE_NUM,
          `feeNum is ${feeNum} after a setFee at offset ${PRIORITY_WINDOW - 1n} of epoch 1, expected ${MANDATE_FEE_NUM} (last open second)`,
        );
      });

      it("at offset PRIORITY_WINDOW the call reverts", async function () {
        // One second later, and nothing else has changed. The bound is
        // exclusive: twelve open seconds, from offset 0 to offset 11.
        const { pool, manager, genesis } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await pool.write.setManager([1n, manager.account.address]);
        await callAt(epochStart(genesis, 1n) + PRIORITY_WINDOW);

        await viem.assertions.revertWithCustomError(
          pool.write.setFee([MANDATE_FEE_NUM], { account: manager.account }),
          pool,
          "OutsidePriorityWindow",
        );
      });

      it("in the middle of the epoch the call reverts", async function () {
        // The coarse case, far from the boundary: past this slot, the
        // epoch's fee is frozen for everyone, manager included.
        const { pool, manager, genesis } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await pool.write.setManager([1n, manager.account.address]);
        await callAt(epochStart(genesis, 1n) + EPOCH_DURATION / 2n);

        await viem.assertions.revertWithCustomError(
          pool.write.setFee([MANDATE_FEE_NUM], { account: manager.account }),
          pool,
          "OutsidePriorityWindow",
        );
      });
    });

    describe("C) FeeAlreadySetThisEpoch: a single write per mandate", function () {

      it("a second setFee in the same window reverts", async function () {
        // The right is CONSUMABLE: once set, the epoch's fee can no longer
        // be corrected, even if seconds of window remain. Both
        // calls are placed explicitly, offsets 0 and 1, both
        // strictly under PRIORITY_WINDOW: otherwise the second would revert
        // on OutsidePriorityWindow and the test would pass for the wrong
        // reason.
        const { pool, manager, genesis } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await pool.write.setManager([1n, manager.account.address]);
        await callAt(epochStart(genesis, 1n));
        await pool.write.setFee([MANDATE_FEE_NUM], { account: manager.account });

        await callAt(epochStart(genesis, 1n) + 1n);

        await viem.assertions.revertWithCustomError(
          pool.write.setFee([SECOND_MANDATE_FEE_NUM], { account: manager.account }),
          pool,
          "FeeAlreadySetThisEpoch",
        );
      });

      it("the first fee holds after the revert of the second", async function () {
        // The counterpart of the previous one: the guard does not merely
        // exit, it protects the value already set. Without this re-read, a
        // setFee that wrote BEFORE exiting would pass the test above.
        const { pool, manager, genesis } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await pool.write.setManager([1n, manager.account.address]);
        await callAt(epochStart(genesis, 1n));
        await pool.write.setFee([MANDATE_FEE_NUM], { account: manager.account });

        await callAt(epochStart(genesis, 1n) + 1n);
        await viem.assertions.revertWithCustomError(
          pool.write.setFee([SECOND_MANDATE_FEE_NUM], { account: manager.account }),
          pool,
          "FeeAlreadySetThisEpoch",
        );

        const feeNum = BigInt(await pool.read.feeNum());
        assert.equal(
          feeNum,
          MANDATE_FEE_NUM,
          `feeNum is ${feeNum} after the revert of the second setFee, expected ${MANDATE_FEE_NUM} (the first fee holds)`,
        );
      });

      it("the same manager, re-elected, can call setFee again at the next mandate", async function () {
        // The guard bounds the right to ONE MANDATE, not to an address nor to the life
        // of the contract: lastSetFeeEpoch != currentEpoch() (Pool.sol:162)
        // becomes true again as soon as the epoch turns. The same account, re-elected
        // for epoch 2, writes a second fee in the window of this new
        // mandate.
        const { pool, manager, genesis } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await pool.write.setManager([1n, manager.account.address]);

        await callAt(epochStart(genesis, 1n));
        await pool.write.setFee([MANDATE_FEE_NUM], { account: manager.account });
        // AUDIT F6: the owner's seeding path is bounded to
        // `currentEpoch() + 1`. The nomination of mandate 2 is therefore made
        // from epoch 1, and no longer in advance from epoch 0.
        await pool.write.setManager([2n, manager.account.address]);

        await callAt(epochStart(genesis, 2n));
        await pool.write.setFee([SECOND_MANDATE_FEE_NUM], { account: manager.account });

        const feeInForce = await pool.read.feeInForce();
        assert.equal(
          feeInForce,
          SECOND_MANDATE_FEE_NUM,
          `feeInForce() is ${feeInForce} after the second mandate, expected ${SECOND_MANDATE_FEE_NUM} (the right reopens at each epoch)`,
        );
      });
    });

    describe("D) FeeOutOfBand: the manager's band is [MIN_FEE_NUM, MAX_FEE_NUM / UNBALANCE_FACTOR]", function () {

      it("MIN_FEE_NUM - 1, that is 0, reverts with the two announced bounds", async function () {
        // The lower bound. A zero-fee pool is a CONSTRUCTOR choice
        // (Pool.constructor.test.ts IV.A), never a manager
        // decision. BOTH arguments of the error are checked: it is
        // the only setFee error to carry any, precisely because
        // the caller cannot derive the band without reading two constants.
        const { pool, manager, genesis } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await pool.write.setManager([1n, manager.account.address]);
        await callAt(epochStart(genesis, 1n));

        await viem.assertions.revertWithCustomErrorWithArgs(
          pool.write.setFee([MIN_FEE_NUM - 1n], { account: manager.account }),
          pool,
          "FeeOutOfBand",
          [MIN_FEE_NUM, MAX_MANAGER_FEE_NUM],
        );
      });

      it("MAX_FEE_NUM / UNBALANCE_FACTOR + 1, that is 26, reverts with the two announced bounds", async function () {
        const { pool, manager, genesis } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await pool.write.setManager([1n, manager.account.address]);
        await callAt(epochStart(genesis, 1n));

        await viem.assertions.revertWithCustomErrorWithArgs(
          pool.write.setFee([MAX_MANAGER_FEE_NUM + 1n], { account: manager.account }),
          pool,
          "FeeOutOfBand",
          [MIN_FEE_NUM, MAX_MANAGER_FEE_NUM],
        );
      });

      it("MAX_FEE_NUM itself, that is 50, reverts: the manager's ceiling is the DIVIDED ceiling", async function () {
        // THE test of this subsection, and the defence point. Two
        // ceilings coexist in the contract and do not say the same thing:
        // MAX_FEE_NUM (50) bounds what a TAKER can pay, and the
        // constructor uses it to validate _nominalFeeNum and _minFeeNum
        // (Pool.sol:94-95); MAX_FEE_NUM / UNBALANCE_FACTOR (25) bounds
        // what a MANAGER can write. A setFee bounded on the
        // first would pass all the other tests of this file and let
        // the manager double the protocol's maximum fee.
        const { pool, manager, genesis } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await pool.write.setManager([1n, manager.account.address]);
        await callAt(epochStart(genesis, 1n));

        await viem.assertions.revertWithCustomErrorWithArgs(
          pool.write.setFee([MAX_FEE_NUM], { account: manager.account }),
          pool,
          "FeeOutOfBand",
          [MIN_FEE_NUM, MAX_MANAGER_FEE_NUM],
        );
      });

      it("the lower bound MIN_FEE_NUM passes", async function () {
        // INCLUSIVE bounds on both sides (Pool.sol:168, two
        // non-strict comparisons). With the MIN_FEE_NUM - 1 test above, the pair pins
        // the lower boundary to the exact unit.
        const { pool, manager, genesis } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await pool.write.setManager([1n, manager.account.address]);
        await callAt(epochStart(genesis, 1n));
        await pool.write.setFee([MIN_FEE_NUM], { account: manager.account });

        const feeNum = BigInt(await pool.read.feeNum());
        assert.equal(
          feeNum,
          MIN_FEE_NUM,
          `feeNum is ${feeNum} after setFee(${MIN_FEE_NUM}), expected ${MIN_FEE_NUM} (lower bound included)`,
        );
      });

      it("the upper bound MAX_FEE_NUM / UNBALANCE_FACTOR passes", async function () {
        const { pool, manager, genesis } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await pool.write.setManager([1n, manager.account.address]);
        await callAt(epochStart(genesis, 1n));
        await pool.write.setFee([MAX_MANAGER_FEE_NUM], { account: manager.account });

        const feeNum = BigInt(await pool.read.feeNum());
        assert.equal(
          feeNum,
          MAX_MANAGER_FEE_NUM,
          `feeNum is ${feeNum} after setFee(${MAX_MANAGER_FEE_NUM}), expected ${MAX_MANAGER_FEE_NUM} (upper bound included)`,
        );
      });
    });
  });

  // ---------------------------------------------------------------------------
  // III] Guard order is the order written
  //
  // The four guards are evaluated in sequence, and the order is not a
  // drafting convenience: it is what makes the uniqueness guard correct at
  // mandate 0 (see section IV and the comment of Pool.sol:155-161). Three
  // cases, each built to violate TWO guards at once, and each
  // asking which error speaks. The matcher names the expected error: a
  // contract that swapped two guards would fail here, and nowhere else
  // in the file.
  // ---------------------------------------------------------------------------

  describe("III] Guard order", function () {

    describe("A) Access comes before the window", function () {

      it("the owner calls outside the window: NotManager, not OutsidePriorityWindow", async function () {
        // The defence case. Two guards are violated: the caller is not
        // the manager, AND the window is closed. The first one
        // speaks.
        //
        // What this establishes goes further than the order: it is the access
        // guard that closes the seeding, not a coincidence of values on
        // the uniqueness guard. AUDIT F7: before the fix, at mandate 0,
        // lastSetFeeEpoch was 0 and currentEpoch() was 0, so that
        // the uniqueness guard turned against the legitimate manager
        // of the first epoch. The constructor now sets the sentinel
        // type(uint32).max; the uniqueness guard is therefore TRUE at mandate 0,
        // and this test still shows that the access guard speaks before
        // it, which depends on neither of the two values.
        const { pool, deployer, manager, genesis } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await pool.write.setManager([1n, manager.account.address]);
        await callAt(epochStart(genesis, 1n) + EPOCH_DURATION / 2n);

        await viem.assertions.revertWithCustomError(
          pool.write.setFee([MANDATE_FEE_NUM], { account: deployer.account }),
          pool,
          "NotManager",
        );
      });
    });

    describe("B) The window comes before uniqueness", function () {

      it("the manager calls setFee again outside the window: OutsidePriorityWindow, not FeeAlreadySetThisEpoch", async function () {
        // The manager already set his fee at offset 0, so the uniqueness
        // guard is violated; he calls again in the middle of the epoch, so the
        // window is too. The window speaks, because it is
        // evaluated first (Pool.sol:154 then 162).
        const { pool, manager, genesis } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await pool.write.setManager([1n, manager.account.address]);
        await callAt(epochStart(genesis, 1n));
        await pool.write.setFee([MANDATE_FEE_NUM], { account: manager.account });

        await callAt(epochStart(genesis, 1n) + EPOCH_DURATION / 2n);

        await viem.assertions.revertWithCustomError(
          pool.write.setFee([SECOND_MANDATE_FEE_NUM], { account: manager.account }),
          pool,
          "OutsidePriorityWindow",
        );
      });
    });

    describe("C) Uniqueness comes before the band", function () {

      it("the manager calls setFee again inside the window with an out-of-band value: FeeAlreadySetThisEpoch, not FeeOutOfBand", async function () {
        // Two guards violated, the third and the fourth. The one that speaks
        // is the third: the right is already consumed, and the contract does
        // not even have to look at the argument.
        const { pool, manager, genesis } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await pool.write.setManager([1n, manager.account.address]);
        await callAt(epochStart(genesis, 1n));
        await pool.write.setFee([MANDATE_FEE_NUM], { account: manager.account });

        await callAt(epochStart(genesis, 1n) + 1n);

        await viem.assertions.revertWithCustomError(
          pool.write.setFee([MAX_FEE_NUM], { account: manager.account }),
          pool,
          "FeeAlreadySetThisEpoch",
        );
      });
    });
  });

  // ---------------------------------------------------------------------------
  // IV] Mandate 0 has no fee, and cannot have one
  //
  // A STRUCTURAL consequence of setManager, not of a setFee guard: the
  // nomination requires `_epoch > currentEpoch()` (Pool.sol:129), a strict one, and
  // currentEpoch() is already 0 at the deployment block. No transaction, at
  // no instant, can therefore set managerOf[0]. The pool goes through its
  // first epoch at the constructor's nominal fee, and this cannot be made up
  // by design.
  //
  // The three tests below establish the chain by facts, link
  // by link, rather than deducing it from the code: the nomination is refused,
  // so manager() returns the zero address, so setFee is closed to
  // everyone. The third link is tested from two accounts, the owner and a
  // third party, because "whoever the caller" is only worth something if at least
  // the most privileged account of the contract is among them.
  // ---------------------------------------------------------------------------

  describe("IV] Mandate 0", function () {

    describe("A) Nomination is impossible there", function () {

      it("setManager(0, X) reverts: EpochAlreadyStarted", async function () {
        const { pool, manager } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await viem.assertions.revertWithCustomError(
          pool.write.setManager([0n, manager.account.address]),
          pool,
          "EpochAlreadyStarted",
        );
      });

      it("manager() returns the zero address during epoch 0", async function () {
        // The intermediate link. The pool is left in its deployment
        // state, where currentEpoch() is 0, and managerOf[0] could never
        // have been written.
        const { pool } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        const currentManager = await pool.read.manager();
        assert.equal(
          currentManager,
          ZERO_ADDRESS,
          `manager() is ${currentManager} during epoch 0, expected ${ZERO_ADDRESS} (managerOf[0] unreachable)`,
        );
      });
    });

    describe("B) The fee is therefore closed to everyone there", function () {

      it("the owner calls setFee during epoch 0: NotManager", async function () {
        // The offset within the epoch is only 1 or 2 seconds: the window
        // is therefore WIDE OPEN, and the uniqueness guard would be false (0 ==
        // 0). Only the access guard closes the way, and that is exactly
        // what this test shows.
        const { pool, deployer } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await viem.assertions.revertWithCustomError(
          pool.write.setFee([MANDATE_FEE_NUM], { account: deployer.account }),
          pool,
          "NotManager",
        );
      });

      it("a third party calls setFee during epoch 0: NotManager", async function () {
        const { pool, thirdParty } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await viem.assertions.revertWithCustomError(
          pool.write.setFee([MANDATE_FEE_NUM], { account: thirdParty.account }),
          pool,
          "NotManager",
        );
      });
    });
  });

  // ---------------------------------------------------------------------------
  // V] A fee never carries over to the next mandate
  //
  // Rule E1 of the design: each epoch restarts from the nominal, and the manager
  // who wants another fee must ask for it again in his window. Re-election
  // changes nothing to this: this is the point that surprises, and section B pins it.
  //
  // The return to the nominal costs NO transaction: time advances by an empty
  // block, and it is the feeInForce() comparison that flips, not the
  // storage. Both faces are tested separately, because it is their
  // conjunction that describes the lazy reset: the view falls back, the raw field
  // stays.
  // ---------------------------------------------------------------------------

  describe("V] The next mandate falls back to the nominal", function () {

    describe("A) Without re-election", function () {

      it("feeInForce() returns the nominal at the next epoch, with no transaction", async function () {
        const fixture = await networkHelpers.loadFixture(deployTokensAndPoolFixture);
        await runNominalMandate(fixture);

        // An EMPTY block: nobody sends anything, nobody pays for the reset
        // to zero.
        await warpTo(epochStart(fixture.genesis, 2n));

        const feeInForce = await fixture.pool.read.feeInForce();
        assert.equal(
          feeInForce,
          NOMINAL_FEE_NUM,
          `feeInForce() is ${feeInForce} at epoch 2 after a mandate at ${MANDATE_FEE_NUM} on epoch 1, expected ${NOMINAL_FEE_NUM}`,
        );
      });

      it("raw feeNum still carries the stale fee at the next epoch", async function () {
        // The other face of the lazy reset, and the reason why the previous
        // test is not enough: nothing was erased. A contract that
        // really reset feeNum to the nominal would pass the first test and
        // fail this one, and it would make someone pay for an SSTORE.
        const fixture = await networkHelpers.loadFixture(deployTokensAndPoolFixture);
        await runNominalMandate(fixture);

        await warpTo(epochStart(fixture.genesis, 2n));

        const feeNum = BigInt(await fixture.pool.read.feeNum());
        assert.equal(
          feeNum,
          MANDATE_FEE_NUM,
          `raw feeNum is ${feeNum} at epoch 2, expected ${MANDATE_FEE_NUM}: no write reset it to the nominal`,
        );
      });
    });

    describe("B) With re-election", function () {

      it("the re-elected manager finds the pool at the nominal as long as he has not called setFee again", async function () {
        // Re-election does NOT carry the fee over. The same account is
        // manager of epochs 1 and 2; he set 20 on the first; on the
        // second, before any call from him, the pool charges the nominal.
        // This is what the auction bot must know: winning two consecutive
        // mandates does not avoid sending two transactions.
        const { pool, manager, genesis } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await pool.write.setManager([1n, manager.account.address]);

        await callAt(epochStart(genesis, 1n));
        await pool.write.setFee([MANDATE_FEE_NUM], { account: manager.account });
        // AUDIT F6: the owner's seeding path is bounded to
        // `currentEpoch() + 1`. The nomination of mandate 2 is therefore made
        // from epoch 1, and no longer in advance from epoch 0.
        await pool.write.setManager([2n, manager.account.address]);

        await warpTo(epochStart(genesis, 2n));

        const feeInForce = await pool.read.feeInForce();
        assert.equal(
          feeInForce,
          NOMINAL_FEE_NUM,
          `feeInForce() is ${feeInForce} at the start of the SAME manager's second mandate, expected ${NOMINAL_FEE_NUM} (a fee does not carry over)`,
        );
      });
    });
  });

  // ---------------------------------------------------------------------------
  // VI] The pause does not block setFee
  //
  // setFee does not carry whenNotPaused, deliberately (Pool.sol:150-151): the
  // pause stops what moves value between the pool's legs, and
  // setFee moves none. The promise itself, with its full argument,
  // is carried by Pool.pause.test.ts II.D and is not duplicated here. The only
  // `it` of this section checks that a pause guard has not since been added to
  // setFee, which is the only thing the setFee suite has to say
  // about it.
  // ---------------------------------------------------------------------------

  describe("VI] The pause does not block setFee", function () {

    it("the manager sets the fee of a paused pool", async function () {
      const { pool, manager, genesis } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

      await pool.write.setManager([1n, manager.account.address]);
      await pool.write.pause();
      await callAt(epochStart(genesis, 1n));
      await pool.write.setFee([MANDATE_FEE_NUM], { account: manager.account });

      const feeInForce = await pool.read.feeInForce();
      assert.equal(
        feeInForce,
        MANDATE_FEE_NUM,
        `feeInForce() is ${feeInForce} after a setFee on a paused pool, expected ${MANDATE_FEE_NUM} (no whenNotPaused on setFee)`,
      );
    });
  });
});
