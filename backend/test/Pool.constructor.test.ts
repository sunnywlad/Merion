// Functional TypeScript suite for the Pool constructor.
//
// Why a separate file rather than a describe grafted onto one of the
// four existing suites: the constructor belongs to none of the
// functions they test. It freezes the immutables that ALL of them then read
// (the three token addresses, the epoch window, the fee
// band, the treasury, the owner) and sets the initial mutable state (feeNum).
// Housed in Pool.addLiquidity.test.ts, as it had been until now under a
// single-case "0] Constructor", it read as a dependency
// of addLiquidity, which it is not.
//
// Why TypeScript/viem rather than Solidity here: what this suite
// questions is the DEPLOYMENT itself, that is, the transaction that
// the team will send in production and that the front will then read through its
// public getters. A Solidity test deploys the pool from a test
// contract, with its own arguments frozen in PoolTestBase.sol; a
// TypeScript test reproduces the real journey, eight arguments passed through
// the generated ABI, then read back one by one by the same getters that the front
// calls. The two constructor revert paths are, besides, only
// reachable there: once PoolTestBase.sol is deployed, they are behind
// us.
//
// Scope: we test what Pool.sol DECIDES. Ownable(_owner) reverts on
// the zero address with OwnableInvalidOwner, but it is OZ that decides that, not
// a line of Pool.sol; this case is therefore absent, as are the ERC-20
// names ("MerionLP" / "MRNLP"), hard-coded in the constructor header
// and with no argument to check.
//
// See test/README.md for the full approach, the list of edge cases
// grouped by function, and why the fixtures below are duplicated
// from the four other files rather than shared.

import { artifacts, network } from "hardhat";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { decodeErrorResult, type Abi } from "viem";

const { viem, networkHelpers } = await network.create();

// The Pool ABI, read from the compilation artifact. It serves to decode the
// revert data of a DEPLOYMENT, which viem does not decode itself (see the
// helper below): an ABI is therefore needed at hand without having to deploy
// beforehand a valid pool that would be needed only for that.
const POOL_ABI = (await artifacts.readArtifact("Pool")).abi as Abi;

// ---------------------------------------------------------------------------
// Contract constants (duplicated here by hand: Pool.sol is frozen for this
// task, so these values are not read from the contract).
// ---------------------------------------------------------------------------

const MAX_FEE_NUM = 50n; // Pool.sol:24
const UNBALANCE_FACTOR = 2n; // Pool.sol:27

// Deployment values, the ones carried by the rest of the suite.
const DEFAULT_FEE_NUM = 5n; // _nominalFeeNum
const MIN_FEE_NUM = 1n; // _minFeeNum, see PoolTestBase.sol
const EPOCH_DURATION = 14400n; // 4h, see build-auction.md 5.0 bis
const PRIORITY_WINDOW = 12n; // see build-auction.md 5.0 bis

// Boundary of the two constructor guards (Pool.sol:70-71). Both
// bound the EFFECTIVE fee, not the base fee: the imbalance
// override multiplies the base by UNBALANCE_FACTOR, so the condition
// reads `base * UNBALANCE_FACTOR <= MAX_FEE_NUM`. Hand calculation:
//   MAX_FEE_NUM / UNBALANCE_FACTOR = 50 / 2 = 25   -> last base accepted
//   26 * 2 = 52 > 50                               -> first base rejected
// The boundary is therefore the same for both arguments, _minFeeNum as
// _nominalFeeNum, the two requires being literally the same inequality.
const MAX_BASE_FEE_NUM = MAX_FEE_NUM / UNBALANCE_FACTOR; // 25
const ABOVE_MAX_BASE_FEE_NUM = MAX_BASE_FEE_NUM + 1n; // 26

const ZERO_FEE_NUM = 0n;

// Boundary of the two auction clock guards (Pool.sol:72-73).
//
//   require(_epochDuration > 0, ZeroEpochDuration());
//   require(_priorityWindow <= _epochDuration, PriorityWindowTooLong());
//
// The first is a STRICT inequality with no upper bound: zero is
// the only rejected value, 1 the smallest accepted. The second is a <=:
// the window can cover the entire epoch, it cannot exceed it.
// Hand calculation, on the production duration:
//   14400 <= 14400  -> last window accepted
//   14401 > 14400   -> first window rejected
const ZERO_EPOCH_DURATION = 0n;
const MIN_EPOCH_DURATION = 1n; // smallest duration accepted by the require > 0
const ABOVE_EPOCH_DURATION = EPOCH_DURATION + 1n; // 14401, first window rejected
const ZERO_PRIORITY_WINDOW = 0n;

// ---------------------------------------------------------------------------
// Fixtures and helpers
//
// Duplicated from Pool.addLiquidity.test.ts, on purpose. This file opens
// its own network connection via network.create(): sharing it with the
// other files would mean sharing the blockchain state and the
// loadFixture cache between suites that must be able to run, fail and
// evolve separately (see test/README.md).
// ---------------------------------------------------------------------------

// Deploys the three ERC-20s alone. The guard tests then deploy their
// pool by hand, with the fee arguments they want to exercise: it is
// the constructor itself that is under test, so it cannot be cached
// in the fixture.
async function deployTokensFixture() {
  const [deployer, depositor, other, treasury] = await viem.getWalletClients();

  const wbtc = await viem.deployContract("MockWrappedBTC", ["Wrapped BTC", "wBTC"]);
  const cbbtc = await viem.deployContract("MockWrappedBTC", ["Coinbase BTC", "cbBTC"]);
  const lbtc = await viem.deployContract("MockWrappedBTC", ["Lombard BTC", "lBTC"]);
  // The native MRN token, seventh constructor argument: the Pool keeps it
  // as an immutable to pay out the LP rent through claimRent (I.4).
  const mrn = await viem.deployContract("MRN", []);

  const tokenAddresses = [wbtc.address, cbbtc.address, lbtc.address] as const;

  return { deployer, depositor, other, treasury, wbtc, cbbtc, lbtc, mrn, tokenAddresses };
}

type TokensFixture = Awaited<ReturnType<typeof deployTokensFixture>>;

// Deploys a pool on tokens already in place, letting each test
// choose _minFeeNum and _nominalFeeNum, and, for section III, the epoch
// duration and the priority window. The last two parameters carry
// the values of the real deployment by default: the fee band tests
// thus have nothing to change, and only those that exercise the clock
// name them explicitly.
function deployPoolWith(
  base: TokensFixture,
  minFeeNum: bigint,
  nominalFeeNum: bigint,
  epochDuration: bigint = EPOCH_DURATION,
  priorityWindow: bigint = PRIORITY_WINDOW,
) {
  return viem.deployContract("Pool", [
    [...base.tokenAddresses],
    epochDuration,
    priorityWindow,
    minFeeNum,
    nominalFeeNum,
    base.treasury.account.address,
    base.mrn.address,
    base.deployer.account.address,
  ]);
}

// Nominal fixture: the three tokens plus a pool deployed with the
// production values, and the timestamp of the block that carried it. Under automine, a
// transaction makes a block: the `latest` block read right after the deployment
// is therefore exactly the deployment one, which gives the expected value
// of GENESIS without ever recomputing it from the test clock.
async function deployTokensAndPoolFixture() {
  const base = await deployTokensFixture();
  const pool = await deployPoolWith(base, MIN_FEE_NUM, DEFAULT_FEE_NUM);

  const publicClient = await viem.getPublicClient();
  const deploymentBlock = await publicClient.getBlock();

  return { ...base, pool, deploymentTimestamp: deploymentBlock.timestamp };
}

// Catches the revert of a DEPLOYMENT and compares the name of the decoded error to
// the expected one.
//
// Two reasons not to go through viem.assertions.revertWithCustomError.
// The first is technical and decides on its own: this matcher reads a
// ContractFunctionRevertedError, which viem only builds for a function CALL.
// A deployment that reverts comes back as a TransactionExecutionError,
// and the revert data is never decoded there; the raw selector lives further
// down the `cause` chain, on the error that the Hardhat simulator grafts onto it.
// The second joins what test/README.md says about panics: rather than
// searching for the error name in the message TEXT, this helper decodes the
// four bytes against the contract's real ABI, then compares two names in
// a single assertion. This is what lets section II.C state
// "FeeTooHigh AND NOT EmptyFeeBand" by naming, on failure, the error
// that actually came out.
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
      `no revert data found in the error chain; error received: ${String(error)}`,
    );
    return;
  }
  assert.fail(
    `the deployment should have reverted with ${expectedErrorName}, but it succeeded`,
  );
}

describe("Pool.constructor", async function () {

  // ---------------------------------------------------------------------------
  // I] Values frozen at construction
  //
  // One assertion per value, and one `it` per value: each is a distinct
  // getter, and a test that grouped them would hide which one deviated.
  // ---------------------------------------------------------------------------

  describe("I] Values frozen at construction", function () {
    describe("A) Immutables read back through their getter", function () {
      it("EPOCH_DURATION reads _epochDuration", async function () {
        const { pool } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        const epochDuration = await pool.read.EPOCH_DURATION();
        assert.equal(
          epochDuration,
          EPOCH_DURATION,
          `EPOCH_DURATION() is ${epochDuration}, expected ${EPOCH_DURATION}`,
        );
      });

      it("PRIORITY_WINDOW reads _priorityWindow", async function () {
        // The priority window and the epoch duration are two consecutive
        // uint256 in the signature (Pool.sol:60-61): checking them
        // separately, with two deliberately very different values
        // (14400 against 12), is what proves that neither was assigned in
        // place of the other.
        const { pool } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        const priorityWindow = await pool.read.PRIORITY_WINDOW();
        assert.equal(
          priorityWindow,
          PRIORITY_WINDOW,
          `PRIORITY_WINDOW() is ${priorityWindow}, expected ${PRIORITY_WINDOW}`,
        );
      });

      it("MIN_FEE_NUM reads _minFeeNum", async function () {
        const { pool } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        const minFeeNum = await pool.read.MIN_FEE_NUM();
        assert.equal(
          minFeeNum,
          MIN_FEE_NUM,
          `MIN_FEE_NUM() is ${minFeeNum}, expected ${MIN_FEE_NUM}`,
        );
      });

      it("NOMINAL_FEE_NUM reads _nominalFeeNum", async function () {
        // Same argument as for the epoch / window pair: _minFeeNum and
        // _nominalFeeNum follow each other in the signature (Pool.sol:62-63) and
        // are here 1 and 5. Swapping them would make this test and the
        // previous one fail, not just one of the two.
        const { pool } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        const nominalFeeNum = await pool.read.NOMINAL_FEE_NUM();
        assert.equal(
          nominalFeeNum,
          DEFAULT_FEE_NUM,
          `NOMINAL_FEE_NUM() is ${nominalFeeNum}, expected ${DEFAULT_FEE_NUM}`,
        );
      });

      it("treasury reads _treasury", async function () {
        const { pool, treasury } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        const storedTreasury = await pool.read.treasury();
        assert.equal(
          storedTreasury.toLowerCase(),
          treasury.account.address.toLowerCase(),
          `treasury() is ${storedTreasury}, expected ${treasury.account.address}`,
        );
      });

      it("mrn reads _mrn, the seventh argument", async function () {
        // The 8th argument joined the constructor at I.4: `address _mrn`, in
        // SEVENTH position, just before `_owner`. The Pool freezes it as an immutable
        // and uses it as the payout token of the LP rent in claimRent
        // (Pool.sol). This test checks the wiring: that it is indeed the MRN
        // address passed that lands in `mrn()`, and not the treasury or
        // the owner that frame it in the signature.
        const { pool, mrn } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        const storedMrn = await pool.read.mrn();
        assert.equal(
          storedMrn.toLowerCase(),
          mrn.address.toLowerCase(),
          `mrn() is ${storedMrn}, expected ${mrn.address}`,
        );
      });

      it("owner() is _owner, the address passed to Ownable", async function () {
        // The owner is not stored by a line of Pool.sol but by
        // Ownable(_owner) in the constructor header (Pool.sol:66). What
        // this test checks is therefore not how Ownable works, out of
        // scope, but the wiring: that it is indeed the EIGHTH and last
        // argument that arrives there, and not msg.sender by default nor another of the
        // eight (notably not the MRN address that now precedes it).
        const { pool, deployer } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        const owner = await pool.read.owner();
        assert.equal(
          owner.toLowerCase(),
          deployer.account.address.toLowerCase(),
          `owner() is ${owner}, expected ${deployer.account.address}`,
        );
      });
    });

    describe("B) Values taken from the deployment block", function () {
      it("GENESIS is the timestamp of the deployment block", async function () {
        // GENESIS anchors the auction's split into epochs (Pool.sol:67):
        // a zero or arbitrary value there would shift all the epochs to
        // come. The expected value is read from the chain, in the block that
        // carried the deployment, and not computed from the test clock.
        const { pool, deploymentTimestamp } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        const genesis = await pool.read.GENESIS();
        assert.equal(
          genesis,
          deploymentTimestamp,
          `GENESIS() is ${genesis}, expected ${deploymentTimestamp} (deployment block timestamp)`,
        );
      });

      it("GENESIS is not zero", async function () {
        // Assertion deliberately redundant with the previous one: it alone
        // survives the hypothesis where reading the block would return zero. Without
        // it, `GENESIS == deploymentTimestamp` would also pass on a
        // constructor that assigned nothing at all.
        const { pool } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        const genesis = await pool.read.GENESIS();
        assert.ok(
          genesis > 0n,
          `GENESIS() is ${genesis}, expected a strictly positive value`,
        );
      });
    });

    describe("C) Initial mutable state", function () {
      it("feeNum is _nominalFeeNum at deployment", async function () {
        // The pool starts at the nominal rate without any dedicated argument saying
        // so: feeNum is initialised from _nominalFeeNum (Pool.sol:77).
        // It is the only one of the values in this section that is mutable
        // afterwards, through setFee; this test pins its starting point.
        const { pool } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        // feeNum is a uint16 since I.1.5: viem decodes it as a number, not as a
        // bigint (48-bit threshold). The arithmetic does not change, only the type read.
        const feeNum = BigInt(await pool.read.feeNum());
        assert.equal(
          feeNum,
          DEFAULT_FEE_NUM,
          `feeNum() is ${feeNum} at deployment, expected ${DEFAULT_FEE_NUM} (_nominalFeeNum)`,
        );
      });

      it("feeNum and NOMINAL_FEE_NUM start equal", async function () {
        // Put another way, without reference to the test's constant: whatever
        // value is passed, the current rate starts at the nominal rate.
        // It is this equality, and not the value 5, that setFee will
        // then make diverge.
        const { pool } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        const feeNum = BigInt(await pool.read.feeNum());
        const nominalFeeNum = await pool.read.NOMINAL_FEE_NUM();
        assert.equal(
          feeNum,
          nominalFeeNum,
          `feeNum()=${feeNum} and NOMINAL_FEE_NUM()=${nominalFeeNum} should start equal`,
        );
      });
    });

    describe("D) The token basket", function () {
      it("token0, token1 and token2 take over _tokens in order", async function () {
        // A single assertion, on the three addresses together: what is
        // asserted here is an ORDER (index 0 = WBTC, 1 = cbBTC, 2 = LBTC),
        // and an order cannot be broken down into three independent tests without
        // losing what it asserts. The whole suite depends on it: the indices
        // passed to swap and addLiquidity only make sense through it.
        const { pool, tokenAddresses } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        const stored = [
          await pool.read.token0(),
          await pool.read.token1(),
          await pool.read.token2(),
        ].map((address) => address.toLowerCase());
        const expected = tokenAddresses.map((address) => address.toLowerCase());
        assert.deepEqual(
          stored,
          expected,
          `basket read=[${stored}], expected=[${expected}] (index 0 = WBTC, 1 = cbBTC, 2 = LBTC)`,
        );
      });
    });
  });

  // ---------------------------------------------------------------------------
  // II] The two fee band guards
  //
  // The two requires of the constructor (Pool.sol:70-71) bound the
  // EFFECTIVE fee, never the base: `base * UNBALANCE_FACTOR <= MAX_FEE_NUM`. With
  // MAX_FEE_NUM = 50 and UNBALANCE_FACTOR = 2, the bound of BOTH arguments
  // thus lands on 25, not on 50. This is the only thing these guards
  // say, and it is what this section pins on both sides of the
  // boundary.
  // ---------------------------------------------------------------------------

  describe("II] The two fee band guards", function () {
    describe("A) FeeTooHigh, the bound of _nominalFeeNum", function () {
      it("_nominalFeeNum = 25 passes: 25 * 2 = 50, exactly MAX_FEE_NUM", async function () {
        // The require is a <=, not a <: the base that exactly touches the
        // ceiling once doubled is accepted. The test is not content
        // with the absence of a revert, it reads NOMINAL_FEE_NUM back: a constructor
        // that silently clamped the value would otherwise pass.
        const base = await networkHelpers.loadFixture(deployTokensFixture);

        const pool = await deployPoolWith(base, MIN_FEE_NUM, MAX_BASE_FEE_NUM);

        const nominalFeeNum = await pool.read.NOMINAL_FEE_NUM();
        assert.equal(
          nominalFeeNum,
          MAX_BASE_FEE_NUM,
          `NOMINAL_FEE_NUM() is ${nominalFeeNum}, expected ${MAX_BASE_FEE_NUM} (last base accepted)`,
        );
      });

      it("_nominalFeeNum = 26 reverts: 26 * 2 = 52 > MAX_FEE_NUM", async function () {
        // One satoshi of base above the previous bound. The two `it`
        // taken together locate the boundary exactly, which neither of the two
        // does alone.
        const base = await networkHelpers.loadFixture(deployTokensFixture);

        await assertDeployRevertsWithCustomError(
          deployPoolWith(base, MIN_FEE_NUM, ABOVE_MAX_BASE_FEE_NUM),
          "FeeTooHigh",
        );
      });
    });

    describe("B) EmptyFeeBand, the bound of _minFeeNum", function () {
      it("_minFeeNum = 25 passes: 25 * 2 = 50, exactly MAX_FEE_NUM", async function () {
        // _nominalFeeNum is left at the same value, the only one that also
        // satisfies the first guard at this height: the bound being common
        // to both arguments, a lower nominal _nominalFeeNum would make here
        // an inverted band (floor above the nominal), a state that the
        // constructor does not refuse but that this test has no reason to
        // fabricate.
        const base = await networkHelpers.loadFixture(deployTokensFixture);

        const pool = await deployPoolWith(base, MAX_BASE_FEE_NUM, MAX_BASE_FEE_NUM);

        const minFeeNum = await pool.read.MIN_FEE_NUM();
        assert.equal(
          minFeeNum,
          MAX_BASE_FEE_NUM,
          `MIN_FEE_NUM() is ${minFeeNum}, expected ${MAX_BASE_FEE_NUM} (last base accepted)`,
        );
      });

      it("_minFeeNum = 26 reverts: 26 * 2 = 52 > MAX_FEE_NUM", async function () {
        const base = await networkHelpers.loadFixture(deployTokensFixture);

        await assertDeployRevertsWithCustomError(
          deployPoolWith(base, ABOVE_MAX_BASE_FEE_NUM, MAX_BASE_FEE_NUM),
          "EmptyFeeBand",
        );
      });
    });

    describe("C) Each guard raises ITS error", function () {
      // The two requires are literally the same inequality on two
      // different arguments (Pool.sol:70-71). Nothing in the code therefore guarantees,
      // on reading alone, that the returned error names the right argument:
      // a swap of the two error names would compile, would pass
      // sections A and B if they only required a revert, and would send the
      // operator to fix the wrong parameter at deployment. This is
      // what these three cases close.
      it("_nominalFeeNum out of bound, _minFeeNum within bound: FeeTooHigh, never EmptyFeeBand", async function () {
        const base = await networkHelpers.loadFixture(deployTokensFixture);

        await assertDeployRevertsWithCustomError(
          deployPoolWith(base, MIN_FEE_NUM, ABOVE_MAX_BASE_FEE_NUM),
          "FeeTooHigh",
        );
      });

      it("_minFeeNum out of bound, _nominalFeeNum within bound: EmptyFeeBand, never FeeTooHigh", async function () {
        const base = await networkHelpers.loadFixture(deployTokensFixture);

        await assertDeployRevertsWithCustomError(
          deployPoolWith(base, ABOVE_MAX_BASE_FEE_NUM, DEFAULT_FEE_NUM),
          "EmptyFeeBand",
        );
      });

      it("guard order: both arguments out of bound fail with FeeTooHigh", async function () {
        // FeeTooHigh is checked first (Pool.sol:70), EmptyFeeBand
        // next (Pool.sol:71): when both arguments are faulty,
        // it is therefore the nominal that the operator sees flagged. Same kind of
        // case as the guard-order tests of the three other suites, and
        // same usefulness: it documents what the deployment will
        // actually return, rather than letting one believe that the two errors are
        // interchangeable.
        const base = await networkHelpers.loadFixture(deployTokensFixture);

        await assertDeployRevertsWithCustomError(
          deployPoolWith(base, ABOVE_MAX_BASE_FEE_NUM, ABOVE_MAX_BASE_FEE_NUM),
          "FeeTooHigh",
        );
      });
    });
  });

  // ---------------------------------------------------------------------------
  // III] The two auction clock guards
  //
  // They do not bound an economic value but the COHERENCE of the split
  // of time that currentEpoch() will then derive (Pool.sol:92-94, covered by
  // test/Pool.currentEpoch.test.ts). The two failures they close are of
  // a different nature, and that is what justifies two distinct errors.
  //
  // _epochDuration = 0 is a DEAD contract: EPOCH_DURATION being the
  // denominator of currentEpoch(), every read would revert with panic 0x12,
  // division by zero. Without this guard, the deployment would succeed and the
  // defect would only show at the first call, on an immutable that no
  // function can fix any more.
  //
  // _priorityWindow > _epochDuration is an INCOHERENT contract rather than
  // a dead one: the window during which the outgoing manager keeps control
  // would then cover more than the mandate itself, so the priority
  // would never expire and the auction would never change hands. The
  // deployment would pass, and the protocol would be frozen.
  // ---------------------------------------------------------------------------

  describe("III] The two auction clock guards", function () {
    describe("A) ZeroEpochDuration, the bound of _epochDuration", function () {
      it("_epochDuration = 0 reverts: ZeroEpochDuration", async function () {
        // The window is set to zero too, so that this case exercises
        // ONLY the first guard: with the production window (12), the
        // second guard would be faulty at the same time, and that is the
        // order case of section C, not this one.
        const base = await networkHelpers.loadFixture(deployTokensFixture);

        await assertDeployRevertsWithCustomError(
          deployPoolWith(base, MIN_FEE_NUM, DEFAULT_FEE_NUM, ZERO_EPOCH_DURATION, ZERO_PRIORITY_WINDOW),
          "ZeroEpochDuration",
        );
      });

      it("_epochDuration = 1 passes: it is a > 0, not a duration threshold", async function () {
        // The guard says nothing about the RELEVANCE of the duration, only about its
        // non-nullity: a one-second epoch is a legitimate deployment
        // from the contract's point of view. The test reads EPOCH_DURATION back rather than
        // noting the absence of a revert, a constructor that silently replaced
        // the value with a floor would otherwise pass.
        const base = await networkHelpers.loadFixture(deployTokensFixture);

        const pool = await deployPoolWith(
          base,
          MIN_FEE_NUM,
          DEFAULT_FEE_NUM,
          MIN_EPOCH_DURATION,
          MIN_EPOCH_DURATION, // 1 <= 1, the second guard passes by a hair
        );

        const epochDuration = await pool.read.EPOCH_DURATION();
        assert.equal(
          epochDuration,
          MIN_EPOCH_DURATION,
          `EPOCH_DURATION() is ${epochDuration}, expected ${MIN_EPOCH_DURATION} (smallest duration accepted)`,
        );
      });
    });

    describe("B) PriorityWindowTooLong, the bound of _priorityWindow", function () {
      it("_priorityWindow = EPOCH_DURATION passes: the require is a <=", async function () {
        // The boundary, and the only case where the two values coincide. A
        // window equal to the epoch means the outgoing manager keeps
        // priority until the last second of their mandate, which the
        // contract allows. Hand calculation: 14400 <= 14400.
        // The test reads PRIORITY_WINDOW back: the mere absence of a revert would not
        // distinguish this deployment from a silent clamp.
        const base = await networkHelpers.loadFixture(deployTokensFixture);

        const pool = await deployPoolWith(
          base,
          MIN_FEE_NUM,
          DEFAULT_FEE_NUM,
          EPOCH_DURATION,
          EPOCH_DURATION,
        );

        const priorityWindow = await pool.read.PRIORITY_WINDOW();
        assert.equal(
          priorityWindow,
          EPOCH_DURATION,
          `PRIORITY_WINDOW() is ${priorityWindow}, expected ${EPOCH_DURATION} (last window accepted)`,
        );
      });

      it("_priorityWindow = EPOCH_DURATION + 1 reverts: PriorityWindowTooLong", async function () {
        // One second above the previous bound. The two `it` taken
        // together locate the boundary exactly, which neither of the two does
        // alone. Hand calculation: 14401 > 14400.
        const base = await networkHelpers.loadFixture(deployTokensFixture);

        await assertDeployRevertsWithCustomError(
          deployPoolWith(base, MIN_FEE_NUM, DEFAULT_FEE_NUM, EPOCH_DURATION, ABOVE_EPOCH_DURATION),
          "PriorityWindowTooLong",
        );
      });

      it("_priorityWindow = 0 passes: the guard has no lower bound", async function () {
        // The counterpart of the previous case on the other side. A zero window is
        // a legitimate deployment, one where the outgoing manager has
        // no priority: the auction is then open to everyone from the
        // first second of each epoch. Hand calculation: 0 <= 14400.
        const base = await networkHelpers.loadFixture(deployTokensFixture);

        const pool = await deployPoolWith(
          base,
          MIN_FEE_NUM,
          DEFAULT_FEE_NUM,
          EPOCH_DURATION,
          ZERO_PRIORITY_WINDOW,
        );

        const priorityWindow = await pool.read.PRIORITY_WINDOW();
        assert.equal(
          priorityWindow,
          ZERO_PRIORITY_WINDOW,
          `PRIORITY_WINDOW() is ${priorityWindow}, expected ${ZERO_PRIORITY_WINDOW} (zero window, allowed)`,
        );
      });
    });

  describe("III.C) Each guard raises ITS error, several faulty arguments at once", function () {
      // Same argument as in section II.C, and same necessity. The four
      // requires of the constructor follow one another (Pool.sol:70-73) and return four
      // errors without arguments: nothing, on reading alone, guarantees that
      // the one that comes out names the right parameter. A swap would compile,
      // would pass tests that only required a revert, and would send the
      // operator to fix the wrong value at deployment, on a
      // contract whose four values are immutable.
      //
      // The cases with ONE faulty argument are already covered by sections A
      // and B: their two revert `it`s decode the error name, so they
      // do assert "ZeroEpochDuration AND NOT anything else". Taking
      // them up again here identically would add nothing. What this section
      // closes is the case where SEVERAL arguments are out of bound at the same
      // time, where the returned name depends on the order of the requires and on nothing
      // else.
      it("both faulty clock arguments fail with ZeroEpochDuration, never PriorityWindowTooLong", async function () {
        // _epochDuration = 0 with _priorityWindow = 12 makes BOTH guards
        // faulty at once: the duration is zero, and 12 > 0 also violates the
        // second. ZeroEpochDuration is checked first (Pool.sol:72
        // before 73), so it is the one the operator sees, and it is the right one,
        // fixing the window would not save a contract whose currentEpoch()
        // would divide by zero.
        const base = await networkHelpers.loadFixture(deployTokensFixture);

        await assertDeployRevertsWithCustomError(
          deployPoolWith(base, MIN_FEE_NUM, DEFAULT_FEE_NUM, ZERO_EPOCH_DURATION, PRIORITY_WINDOW),
          "ZeroEpochDuration",
        );
      });

      it("a faulty fee band AND a faulty clock fail with FeeTooHigh", async function () {
        // The two fee guards precede the two clock guards in
        // the constructor body (Pool.sol:70-71 before 72-73). This case
        // establishes the order BETWEEN the two pairs, which none of the tests of
        // section II.C nor of the three cases above do: they compare
        // two neighbouring guards, this one compares the two families.
        const base = await networkHelpers.loadFixture(deployTokensFixture);

        await assertDeployRevertsWithCustomError(
          deployPoolWith(base, MIN_FEE_NUM, ABOVE_MAX_BASE_FEE_NUM, ZERO_EPOCH_DURATION, PRIORITY_WINDOW),
          "FeeTooHigh",
        );
      });
    });
  });

  // ---------------------------------------------------------------------------
  // IV] Edge cases
  // ---------------------------------------------------------------------------

  describe("IV] Edge cases", function () {
    describe("A) Zero fees, deliberately accepted", function () {
      // Neither guard has a lower bound: 0 * 2 = 0 <= 50, both
      // pass. This is not an oversight. Part of the existing suite
      // (deployZeroFeeTokensAndPoolFixture in three of the four files)
      // deploys at zero fee to isolate the constant-product arithmetic from the
      // fee noise: without this zero, the hand-set values in those
      // tests would all have to absorb an extra truncation.
      it("_nominalFeeNum = 0 deploys, and feeNum starts at zero", async function () {
        const base = await networkHelpers.loadFixture(deployTokensFixture);

        const pool = await deployPoolWith(base, ZERO_FEE_NUM, ZERO_FEE_NUM);

        const feeNum = BigInt(await pool.read.feeNum());
        assert.equal(
          feeNum,
          ZERO_FEE_NUM,
          `feeNum() is ${feeNum} on a pool deployed with zero fee, expected ${ZERO_FEE_NUM}`,
        );
      });

      it("_minFeeNum = 0 deploys, and MIN_FEE_NUM is zero", async function () {
        // The band floor can therefore be zero while leaving a strictly
        // positive nominal: the band [0, 5] is a legitimate state
        // of the contract, and it is the one the zero-fee fixtures exercise
        // after a setFee.
        const base = await networkHelpers.loadFixture(deployTokensFixture);

        const pool = await deployPoolWith(base, ZERO_FEE_NUM, DEFAULT_FEE_NUM);

        const minFeeNum = await pool.read.MIN_FEE_NUM();
        assert.equal(
          minFeeNum,
          ZERO_FEE_NUM,
          `MIN_FEE_NUM() is ${minFeeNum} on a pool deployed with a zero floor, expected ${ZERO_FEE_NUM}`,
        );
      });
    });

    describe("B) treasury and owner are two distinct roles", function () {
      // The constructor takes the two separately (Pool.sol:64-65). Nothing
      // prevents them from being the same in production, but the fixture
      // separates them precisely so that the tests above prove
      // something: on a deployment where treasury == owner, a crossed
      // assignment between the two would go unnoticed.
      it("the fixture gives treasury and owner two different addresses", async function () {
        const { pool } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        const storedTreasury = (await pool.read.treasury()).toLowerCase();
        const owner = (await pool.read.owner()).toLowerCase();
        assert.notEqual(
          storedTreasury,
          owner,
          `treasury()=${storedTreasury} and owner()=${owner} are the same: the wiring test would prove nothing any more`,
        );
      });

      it("treasury is none of the other fixture addresses", async function () {
        // The four fixture accounts are deployer, depositor, other and
        // treasury, in that order. Checking that treasury() is none of the
        // first three closes the crossed assignments that the comparison
        // to the owner alone would let through.
        const { pool, deployer, depositor, other } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        const storedTreasury = (await pool.read.treasury()).toLowerCase();
        const forbidden = [deployer, depositor, other].map((client) =>
          client.account.address.toLowerCase(),
        );
        assert.ok(
          !forbidden.includes(storedTreasury),
          `treasury()=${storedTreasury} matches one of the three other fixture accounts [${forbidden}]`,
        );
      });
    });
  });

  // ---------------------------------------------------------------------------
  // V] I.7 #3: zero-address guard on the basket tokens
  //
  // The deployment guard `token0 != address(0) && token1 != address(0)
  // && token2 != address(0)` (Pool.sol, upstream of the duplicates guard
  // and the decimals guard) raises `InvalidTokenAddress`: without it, `decimals()`
  // would revert with panic 0x21 (call on the zero address ERC-20), and the
  // deployer would see a revert with no readable cause. The order of the three
  // zero-address guards (token0/1/2) -> duplicates -> MRN -> decimals
  // holds: a basket of zeros does not get past the duplicates guard.
  // ---------------------------------------------------------------------------

  describe("V] I.7 #3: zero-address guard on the tokens", function () {
    describe("A) One zero token among three: InvalidTokenAddress", function () {
      it("token0 = address(0) reverts: InvalidTokenAddress", async function () {
        const base = await networkHelpers.loadFixture(deployTokensFixture);
        await assertDeployRevertsWithCustomError(
          viem.deployContract("Pool", [
            ["0x0000000000000000000000000000000000000000", base.tokenAddresses[1], base.tokenAddresses[2]],
            EPOCH_DURATION,
            PRIORITY_WINDOW,
            MIN_FEE_NUM,
            DEFAULT_FEE_NUM,
            base.treasury.account.address,
            base.mrn.address,
            base.deployer.account.address,
          ]),
          "InvalidTokenAddress",
        );
      });

      it("token1 = address(0) reverts: InvalidTokenAddress", async function () {
        const base = await networkHelpers.loadFixture(deployTokensFixture);
        await assertDeployRevertsWithCustomError(
          viem.deployContract("Pool", [
            [base.tokenAddresses[0], "0x0000000000000000000000000000000000000000", base.tokenAddresses[2]],
            EPOCH_DURATION,
            PRIORITY_WINDOW,
            MIN_FEE_NUM,
            DEFAULT_FEE_NUM,
            base.treasury.account.address,
            base.mrn.address,
            base.deployer.account.address,
          ]),
          "InvalidTokenAddress",
        );
      });

      it("token2 = address(0) reverts: InvalidTokenAddress", async function () {
        const base = await networkHelpers.loadFixture(deployTokensFixture);
        await assertDeployRevertsWithCustomError(
          viem.deployContract("Pool", [
            [base.tokenAddresses[0], base.tokenAddresses[1], "0x0000000000000000000000000000000000000000"],
            EPOCH_DURATION,
            PRIORITY_WINDOW,
            MIN_FEE_NUM,
            DEFAULT_FEE_NUM,
            base.treasury.account.address,
            base.mrn.address,
            base.deployer.account.address,
          ]),
          "InvalidTokenAddress",
        );
      });
    });

    describe("B) Nominal basket, the deployment succeeds", function () {
      it("three non-zero tokens pass the address guard", async function () {
        // The nominal fixture deployPoolWith(deployTokensFixture, ...)
        // already covers this case, but we assert it explicitly here so
        // that section V] is self-contained: the guard is satisfied,
        // the three distinct addresses pass.
        const base = await networkHelpers.loadFixture(deployTokensFixture);

        const pool = await deployPoolWith(base, MIN_FEE_NUM, DEFAULT_FEE_NUM);

        const t0 = (await pool.read.token0()).toLowerCase();
        const t1 = (await pool.read.token1()).toLowerCase();
        const t2 = (await pool.read.token2()).toLowerCase();
        assert.notEqual(t0, "0x0000000000000000000000000000000000000000", "token0 is zero after deployment");
        assert.notEqual(t1, "0x0000000000000000000000000000000000000000", "token1 is zero after deployment");
        assert.notEqual(t2, "0x0000000000000000000000000000000000000000", "token2 is zero after deployment");
      });
    });
  });
});
