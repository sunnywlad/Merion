// Functional TypeScript suite for Pool.pause() / Pool.unpause() and for
// the effect of the paused state on the pool's entry points.
//
// Why a separate file rather than sections added to the other three: what this suite
// checks is not a formula but a sentence,
// "when paused nobody enters any more and everybody can still exit". Scattered across
// addLiquidity, removeLiquidity and swap, this promise becomes invisible:
// each file would show only a third of it, and the fact that removeLiquidity
// stays open when the other two close would be read nowhere.
//
// Why TypeScript/viem rather than Solidity here: the journey changes
// nature compared with the other three functions. There is neither a token to
// approve nor an amount to transfer on pause() and unpause(), only a
// caller and a right. What is checked through the ABI is therefore an
// access control exercised from two distinct accounts (the owner of the
// deployment and a third party), then the effect of the paused state on the
// entry functions called exactly as the front end calls them.
//
// Scope: we test what Pool.sol DECIDES, never what OpenZeppelin
// EXECUTES. Deliberately absent from this file are therefore: pausing a
// pool that is already paused (EnforcedPause), unpausing a pool that is not
// (ExpectedPause), and the emission of the Paused / Unpaused events. These three
// behaviours come from the modifier and the internal functions of OZ, not
// from a line of Pool.sol. On the other hand "the owner calls pause(), then
// paused() is true" is indeed tested (section I.B): it is the only
// assertion that distinguishes an external function truly wired to
// _pause() from a function with an empty body, which would pass the whole
// suite without it. Same reason for onlyOwner on the two levers, and same reason
// for the whole of section II, which does not check how the
// modifier works but the CHOICE of functions on which it is placed.
//
// See test/README.md for the full approach, the list of edge cases
// grouped by function, and why the fixtures below are duplicated
// from Pool.addLiquidity.test.ts / Pool.removeLiquidity.test.ts /
// Pool.swap.test.ts rather than shared.

import { network } from "hardhat";
import { describe, it } from "node:test";
import assert from "node:assert/strict";

const { viem, networkHelpers } = await network.create();

// ---------------------------------------------------------------------------
// Contract constants (hard-coded duplicates here: Pool.sol is frozen for this
// task, these values are not read from the contract).
// ---------------------------------------------------------------------------

const DEFAULT_FEE_NUM = 5n; // takes over the value of the original Pool.t.sol
const MIN_FEE_NUM = 1n; // _minFeeNum passed to the constructor, cf. PoolTestBase.sol
const EPOCH_DURATION = 14400n; // 4h, cf. build-auction.md 5.0 bis
const PRIORITY_WINDOW = 12n; // cf. build-auction.md 5.0 bis
// On this suite's fixtures, the reserves are at most 1e10: no
// amountOut can therefore ever reach UINT72_MAX, which makes it an
// unsatisfiable _minOut by construction. This is what makes the guard-order
// test (section II.B) conclusive: without the pause, the same call
// would fail on BadSlippage.
const UINT72_MAX = 2n ** 72n - 1n;

// ---------------------------------------------------------------------------
// Fixtures and helpers
//
// Duplicated from Pool.swap.test.ts, deliberately. This file opens its own
// network connection via network.create(): sharing it with the other test
// files would mean sharing the blockchain state and the loadFixture cache
// between files that run independently, which is
// fragile (see test/README.md for the full discussion).
// ---------------------------------------------------------------------------

async function deployTokensAndPool(feeNum: bigint) {
  const [deployer, depositor, other, treasury] = await viem.getWalletClients();

  const wbtc = await viem.deployContract("MockWrappedBTC", ["Wrapped BTC", "wBTC"]);
  const cbbtc = await viem.deployContract("MockWrappedBTC", ["Coinbase BTC", "cbBTC"]);
  const lbtc = await viem.deployContract("MockWrappedBTC", ["Lombard BTC", "lBTC"]);
  const mrn = await viem.deployContract("MRN", []);
  const tokens = [wbtc, cbbtc, lbtc] as const;

  // The last constructor argument is the _owner (Ownable(_owner),
  // Pool.sol:42): throughout this suite, `deployer` is therefore the owner, and
  // `other` the unauthorised third party. The 7th argument, just before _owner, is
  // the MRN address that the Pool uses to pay the LP rent (I.4).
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

type PoolFixture = Awaited<ReturnType<typeof deployTokensAndPoolFixture>>;

// Mints `amount` of the 3 tokens to `account` and approves the pool for that same
// amount on each: this is the journey of a depositor, addLiquidity indeed requiring
// the three approvals (three incoming transferFrom, Pool.sol:114-116).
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

// Mints `amount` of A SINGLE token (the one at index `tokenIndex`) to `account`
// and approves the pool for that same amount on that token only: this is the
// real journey of a swapper, swap() making only a single incoming
// transferFrom, on the token at index _indexIn.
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

const SEED_AMOUNT = 100n * 10n ** 8n; // pool seeded at 100 (8 decimals) on each reserve
// Seeding with equal amounts (Pool.sol:93): approving SEED_AMOUNT flat on
// the three tokens suffices for any anchor.

async function deploySeededPoolFixture() {
  const base = await deployTokensAndPoolFixture();
  const { depositor, tokens, pool } = base;

  // Generous margin for the additional deposits made in the tests that
  // reuse this fixture.
  const headroom = SEED_AMOUNT * 10n;
  await mintAndApprove(tokens, pool, depositor, headroom);

  await pool.write.addLiquidity([0n, SEED_AMOUNT, 0n], { account: depositor.account });

  return { ...base, seedAmount: SEED_AMOUNT };
}

// Pool just deployed, never seeded, paused by its owner.
async function deployPausedPoolFixture() {
  const base = await deployTokensAndPoolFixture();
  await base.pool.write.pause({ account: base.deployer.account });
  return base;
}

// Pool seeded at 100 on each reserve, then paused by its owner:
// this is the starting state of the whole of section II and of section III.
async function deployPausedSeededPoolFixture() {
  const base = await deploySeededPoolFixture();
  await base.pool.write.pause({ account: base.deployer.account });
  return base;
}

// State of the seeded pool, common to all the fixtures above:
//   addLiquidity([0, 1e10, 0]) on an empty pool, equal amounts
//   (Pool.sol:93), mint amounts = [1e10, 1e10, 1e10] to the depositor (minus
//   MINIMUM_LIQUIDITY) and 1000 to the dead address, i.e. totalSupply =
//   30 000 000 000, and reserves = [1e10, 1e10, 1e10].

// Shares burned by the withdrawal-while-paused test (section II.C): 10% of the
// totalSupply of the seeded pool. Chosen because it divides cleanly.
const BURN_AMOUNT = 3n * 10n ** 9n; // 3 000 000 000
// Worked by hand (reserves = [1e10, 1e10, 1e10], totalSupply = 3e10):
//   amountsOut[i] = reserves[i] * _burnedShares / totalSupply
//                 = reserves[i] * 3e9 / 3e10 = reserves[i] / 10
// No truncation: the division comes out exact on the three tokens.
const EXPECTED_AMOUNTS_OUT_WHILE_PAUSED: [bigint, bigint, bigint] = [
  1_000_000_000n,
  1_000_000_000n,
  1_000_000_000n,
];

// _amount of the nominal swap of section III: 10% of SEED_AMOUNT.
const NOMINAL_SWAP_AMOUNT_IN = SEED_AMOUNT / 10n; // 1 000 000 000
// Worked by hand (feeNum = 5, FEE_DEN = 10000, reserves = [1e10, 1e10, 1e10],
// swap 0 -> 2):
//   amountAfterFee = 1e9 * (10000 - 5) / 10000 = 999 500 000
//   amountOut = 999 500 000 * 1e10 / (999 500 000 + 1e10)
//             = 9 995 000 000 000 000 000 / 10 999 500 000
//             = 908 677 667 (truncated downwards)
// This is exactly the value expected on a pool never paused
// (it is set identically in Pool.swap.test.ts): finding it again after
// a pause / unpause cycle is precisely what section III asserts.
const NOMINAL_SWAP_AMOUNT_OUT = 908_677_667n;

// _amount of the nominal deposit of section III: 10% of SEED_AMOUNT, anchored on
// token0.
const NOMINAL_DEPOSIT_AMOUNT = SEED_AMOUNT / 10n; // 1 000 000 000
// Worked by hand (reserves = [1e10, 1e10, 1e10], totalSupply = 3e10,
// anchor = 0):
//   mintedShares = totalSupply * _amount / reserves[0]
//                = 3e10 * 1e9 / 1e10
//                = 3 000 000 000
const NOMINAL_MINTED_SHARES = 3_000_000_000n;

// New rate set by the setFee-while-paused test (section II.D),
// different from DEFAULT_FEE_NUM so that the assertion has something to
// distinguish, and within the manager band, [MIN_FEE_NUM,
// MAX_FEE_NUM / UNBALANCE_FACTOR] = [1, 25].
const NEW_FEE_NUM = 7n;

describe("Pool.pause", async function () {

  // ---------------------------------------------------------------------------
  // I] pause and unpause
  // ---------------------------------------------------------------------------

  describe("I] pause and unpause", function () {
    describe("A) Access control", function () {
      it("a third party calls pause(): OwnableUnauthorizedAccount", async function () {
        // onlyOwner on pause() is a choice of Pool.sol (Pool.sol:64), not a
        // passively inherited behaviour: this is why it is tested.
        const { pool, other } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await viem.assertions.revertWithCustomError(
          pool.write.pause({ account: other.account }),
          pool,
          "OwnableUnauthorizedAccount",
        );
      });

      it("a third party calls unpause() on a pool paused by the owner: OwnableUnauthorizedAccount", async function () {
        // Symmetric case to the previous one, and the more important of the two from the point
        // of view of the protocol: if unpause() were not guarded, anyone
        // could reopen the pool in the middle of the incident that motivated its
        // closure.
        const { pool, other } = await networkHelpers.loadFixture(deployPausedPoolFixture);

        await viem.assertions.revertWithCustomError(
          pool.write.unpause({ account: other.account }),
          pool,
          "OwnableUnauthorizedAccount",
        );
      });
    });

    describe("B) Wiring to the OZ state", function () {
      it("the owner calls pause(): paused() is true", async function () {
        // Only assertion of the suite that distinguishes an external function
        // truly wired to _pause() from a function with an empty body:
        // without it, `function pause() external onlyOwner {}` would pass the
        // access control above, and the whole of section II would fail without
        // anyone knowing why.
        const { pool, deployer } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await pool.write.pause({ account: deployer.account });

        const paused = await pool.read.paused();
        assert.equal(paused, true, `paused() is ${paused} after pause(), expected true`);
      });

      it("the owner calls unpause() after pause(): paused() goes back to false", async function () {
        const { pool, deployer } = await networkHelpers.loadFixture(deployPausedPoolFixture);

        await pool.write.unpause({ account: deployer.account });

        const paused = await pool.read.paused();
        assert.equal(paused, false, `paused() is ${paused} after unpause(), expected false`);
      });
    });
  });

  // ---------------------------------------------------------------------------
  // II] Effect on the entry points, pool paused
  //
  // This section does not check how the whenNotPaused modifier works,
  // which belongs to OZ, but the choice of functions on which Pool.sol
  // placed it: addLiquidity and swap (Pool.sol:85 and 136) carry it,
  // removeLiquidity and setFee do not, and these two absences are deliberate.
  // ---------------------------------------------------------------------------

  describe("II] Effect on the entry points, pool paused", function () {
    describe("A) addLiquidity refuses", function () {
      it("addLiquidity on a virgin paused pool: EnforcedPause", async function () {
        // The depositor is minted and approved before the call: without the pause, this
        // deposit would seed the pool. It is indeed the pause that refuses it, not
        // a missing allowance.
        const { pool, tokens, depositor } = await networkHelpers.loadFixture(deployPausedPoolFixture);
        await mintAndApprove(tokens, pool, depositor, SEED_AMOUNT);

        await viem.assertions.revertWithCustomError(
          pool.write.addLiquidity([0n, SEED_AMOUNT, 0n], { account: depositor.account }),
          pool,
          "EnforcedPause",
        );
      });

      it("addLiquidity on a seeded paused pool: EnforcedPause", async function () {
        // The supply == 0 branch and the supply > 0 branch of addLiquidity are
        // two distinct paths (Pool.sol:90 and 100); the modifier is placed
        // on the function, hence upstream of both, and the two cases check it
        // separately. The depositor here keeps enough to deposit: the
        // seeded fixture minted and approved ten times SEED_AMOUNT for it.
        const { pool, depositor } = await networkHelpers.loadFixture(deployPausedSeededPoolFixture);

        await viem.assertions.revertWithCustomError(
          pool.write.addLiquidity([0n, NOMINAL_DEPOSIT_AMOUNT, 0n], { account: depositor.account }),
          pool,
          "EnforcedPause",
        );
      });
    });

    describe("B) swap refuses", function () {
      it("swap on a seeded paused pool: EnforcedPause", async function () {
        const { pool, tokens, other } = await networkHelpers.loadFixture(deployPausedSeededPoolFixture);
        await mintAndApproveSingleToken(tokens, pool, other, 0, NOMINAL_SWAP_AMOUNT_IN);

        await viem.assertions.revertWithCustomError(
          pool.write.swap([0n, NOMINAL_SWAP_AMOUNT_IN, 2n, 0n], { account: other.account }),
          pool,
          "EnforcedPause",
        );
      });

      it("guard order: a paused swap with an unreachable _minOut fails with EnforcedPause, never with BadSlippage", async function () {
        // A modifier is not a require placed before the function: it is a
        // body into which the compiler inlines the body of the decorated
        // function, at the location of the `_;`. Everything that precedes this `_;`
        // therefore runs first, and whenNotPaused fully preempts
        // the guards of the body: BadSlippage, ZeroOutput, the ERC-20 errors and
        // even out-of-bounds index panics. A single case suffices to establish
        // the preemption, this one: _minOut = UINT72_MAX is unsatisfiable
        // by construction on this pool (the reserves are 1e10, no
        // amountOut can exceed them), so without the pause this call
        // would fail on BadSlippage (Pool.sol:126).
        //
        // This test belongs to section B) rather than to a section of its own:
        // it is a swap, and the tree of test/README.md stops
        // section II at D).
        const { pool, tokens, other } = await networkHelpers.loadFixture(deployPausedSeededPoolFixture);
        await mintAndApproveSingleToken(tokens, pool, other, 0, NOMINAL_SWAP_AMOUNT_IN);

        await viem.assertions.revertWithCustomError(
          pool.write.swap([0n, NOMINAL_SWAP_AMOUNT_IN, 2n, UINT72_MAX], { account: other.account }),
          pool,
          "EnforcedPause",
        );
      });
    });

    describe("C) removeLiquidity accepts", function () {
      // This is the central promise of the pause: nobody enters any more, but everybody can still exit.
      // The two tests below therefore never settle for
      // noting the absence of a revert, which a function with an empty body
      // would also satisfy: they bear on the amounts actually received,
      // then on the reserves afterwards.
      it("an LP burns shares while paused: the three expected amounts do arrive on its balance", async function () {
        const { pool, tokens, depositor } = await networkHelpers.loadFixture(deployPausedSeededPoolFixture);
        const balancesBefore = await readBalances(tokens, depositor.account.address);

        await pool.write.removeLiquidity([BURN_AMOUNT, [0n, 0n, 0n]], { account: depositor.account });

        const balancesAfter = await readBalances(tokens, depositor.account.address);
        const received = balancesBefore.map((before, i) => balancesAfter[i] - before);
        assert.deepEqual(
          received,
          EXPECTED_AMOUNTS_OUT_WHILE_PAUSED,
          `received while paused=[${received}], expected=[${EXPECTED_AMOUNTS_OUT_WHILE_PAUSED}] (10% of each reserve)`,
        );
      });

      it("the same withdrawal lowers the three reserves by exactly those amounts", async function () {
        const { pool, depositor } = await networkHelpers.loadFixture(deployPausedSeededPoolFixture);
        const reservesBefore = await readReserves(pool);

        await pool.write.removeLiquidity([BURN_AMOUNT, [0n, 0n, 0n]], { account: depositor.account });

        const reservesAfter = await readReserves(pool);
        const reserveDrop = reservesBefore.map((before, i) => before - reservesAfter[i]);
        assert.deepEqual(
          reserveDrop,
          EXPECTED_AMOUNTS_OUT_WHILE_PAUSED,
          `reserve drop=[${reserveDrop}], expected=[${EXPECTED_AMOUNTS_OUT_WHILE_PAUSED}]: the internal accounting must follow the tokens actually sent out`,
        );
      });
    });

    describe("D) setFee stays callable", function () {
      it("the manager of the current mandate calls setFee while paused: the call goes through and feeNum takes the new value", async function () {
        // Deliberate choice: the pause serves to prepare the restart, and blocking
        // setFee would force unpausing first and setting the rate afterwards,
        // leaving a window where the pool reopens at the rate that the crisis made
        // unsuitable. The promise tested here is therefore unchanged: while paused, the
        // fee stays modifiable.
        //
        // What has changed is the CALLER. setFee is no longer a power of
        // the owner, it is the sole lever of the manager of the current mandate,
        // in its priority window. The set-up follows from it:
        // the owner designates a manager for epoch 1 (it can as long as
        // `auction` is null, Pool.setManager), then time is brought
        // exactly onto the first second of that mandate, where the offset within
        // the epoch is 0, strictly under PRIORITY_WINDOW.
        //
        // setNextBlockTimestamp rather than a relative increase: the window
        // is twelve seconds and a relative delta would drift by the second
        // consumed by the setManager transaction.
        const { pool, deployer, other } = await networkHelpers.loadFixture(deployPausedSeededPoolFixture);
        const genesis = await pool.read.GENESIS();

        await pool.write.setManager([1n, other.account.address], { account: deployer.account });
        await networkHelpers.time.setNextBlockTimestamp(genesis + EPOCH_DURATION);

        await pool.write.setFee([NEW_FEE_NUM], { account: other.account });

        const feeNum = BigInt(await pool.read.feeNum());
        assert.equal(
          feeNum,
          NEW_FEE_NUM,
          `feeNum is ${feeNum} after a setFee while paused, expected ${NEW_FEE_NUM}`,
        );
      });
    });
  });

  // ---------------------------------------------------------------------------
  // III] Return to the normal state after unpause
  //
  // The pause leaves no trace in the state: after unpause(), the two
  // functions it closed return exactly the amounts they
  // return on a pool never paused. The expected values are
  // set as hard-coded constants with their hand calculation above, and NOT recomputed in
  // JavaScript from the contract formula.
  // ---------------------------------------------------------------------------

  describe("III] Return to the normal state after unpause", function () {
    it("after unpause(), a nominal swap returns exactly the amount it returns on a pool never paused", async function () {
      const { pool, tokens, deployer, other } = await networkHelpers.loadFixture(deployPausedSeededPoolFixture);
      await pool.write.unpause({ account: deployer.account });
      await mintAndApproveSingleToken(tokens, pool, other, 0, NOMINAL_SWAP_AMOUNT_IN);
      const balanceBefore = await tokens[2].read.balanceOf([other.account.address]);

      await pool.write.swap([0n, NOMINAL_SWAP_AMOUNT_IN, 2n, 0n], { account: other.account });

      const balanceAfter = await tokens[2].read.balanceOf([other.account.address]);
      const received = balanceAfter - balanceBefore;
      assert.equal(
        received,
        NOMINAL_SWAP_AMOUNT_OUT,
        `swap 0 -> 2 after unpause: received=${received}, expected=${NOMINAL_SWAP_AMOUNT_OUT} (the value of a pool never paused)`,
      );
    });

    it("after unpause(), a nominal addLiquidity mints exactly the expected shares", async function () {
      const { pool, tokens, deployer, other } = await networkHelpers.loadFixture(deployPausedSeededPoolFixture);
      await pool.write.unpause({ account: deployer.account });
      // Equal reserves after the seeding (Pool.sol:93): the three legs
      // draw exactly NOMINAL_DEPOSIT_AMOUNT each, whichever
      // anchor is chosen.
      await mintAndApprove(tokens, pool, other, NOMINAL_DEPOSIT_AMOUNT);

      await pool.write.addLiquidity([0n, NOMINAL_DEPOSIT_AMOUNT, 0n], { account: other.account });

      // `other` never held any LP share before this call: its balance afterwards
      // is therefore exactly what this deposit minted.
      const mintedShares = await pool.read.balanceOf([other.account.address]);
      assert.equal(
        mintedShares,
        NOMINAL_MINTED_SHARES,
        `deposit anchored on token0 after unpause: minted shares=${mintedShares}, expected=${NOMINAL_MINTED_SHARES}`,
      );
    });
  });
});
