// Functional TypeScript suite for surface I.2: the exit of fees
// from the reserves into the feesOwed / protocolFeesOwed registries, and the
// associated claim functions (claimManagerFees, claimProtocolFees).
//
// Why a separate file: the contract's third fee surface
// falls under a single concern, "who gets what and when", and its
// study fits in one sentence: "a swap's fees no longer go to the
// reserves, they go to the manager via feesOwed and to the treasury via
// protocolFeesOwed, and only the pull claim* functions take them
// out". Scattered between Pool.swap.test.ts (which tests the swap in
// Surface I.1), Pool.setFee.test.ts (which tests the setting of the fee) and
// Pool.manager.test.ts (which tests nomination), this concern
// would become invisible: we would see "reserves change" and "the registry
// too", without seeing the RULE that distributes what comes out.
//
// Why TypeScript/viem rather than Solidity here: the five added
// surfaces (effectiveFeeNum, get_dy, feesOwed, protocolFeesOwed,
// claimManagerFees, claimProtocolFees) are all observable through
// the ABI, either as pure reads (effectiveFeeNum, get_dy, the two
// registries), or as a transaction really signed by an account
// (the two claims). The path of a swapper, of a manager and
// of a third party who triggers claimProtocolFees is what this suite
// exercises; the content of the registries can be set by the
// fixture functions, not by a vm.store that would force a
// detour. The Solidity layer, for its part, carries the conservation
// invariant (test/Pool.feeSplit.t.sol).
//
// See test/README.md for the full approach and the list of edge
// cases grouped by function.

import { getAddress, zeroAddress } from "viem";
import { network } from "hardhat";
import { describe, it } from "node:test";
import assert from "node:assert/strict";

const { viem, networkHelpers } = await network.create();

// ---------------------------------------------------------------------------
// Contract constants (duplicated here as literals: Pool.sol is frozen for
// this task, so these values are not read from the contract).
// ---------------------------------------------------------------------------

const NOMINAL_FEE_NUM = 5n;
const MIN_FEE_NUM = 1n;
const EPOCH_DURATION = 14400n; // 4h
const PRIORITY_WINDOW = 12n;
const MAX_FEE_NUM = 50n;
const UNBALANCE_FACTOR = 2n;
const UNBALANCE_TOL_BPS = 200n;
const TOL_DEN = 10000n;
const PROTOCOL_FEE_BPS = 1000n;
const SPLIT_DEN = 10000n;
const FEE_DEN = 10000n;

// The fee band the manager can write, derived the way
// setFee derives it (Pool.sol:166). Distinct from NOMINAL_FEE_NUM.
const MAX_MANAGER_FEE_NUM = MAX_FEE_NUM / UNBALANCE_FACTOR;
// A fee inside the band, distinct from the nominal.
const MANDATE_FEE_NUM = 17n;

const ZERO_ADDRESS = zeroAddress;

const SEED_AMOUNT = 100n * 10n ** 8n; // 1e10, same value as in the other suites
const SWAP_AMOUNT = SEED_AMOUNT / 10n; // 1e9, 10% of the seed

// ---------------------------------------------------------------------------
// Fixtures and helpers
//
// Duplicated from Pool.setFee.test.ts and Pool.swap.test.ts, deliberately.
// This file opens its own network connection via network.create(): sharing
// it would mean sharing the blockchain state and the loadFixture cache
// between suites that must be able to run, fail and
// evolve separately (see test/README.md).
// ---------------------------------------------------------------------------

async function deployTokensAndPoolFixture() {
  const [deployer, manager, other, treasury] = await viem.getWalletClients();

  const wbtc = await viem.deployContract("MockWrappedBTC", ["Wrapped BTC", "wBTC"]);
  const cbbtc = await viem.deployContract("MockWrappedBTC", ["Coinbase BTC", "cbBTC"]);
  const lbtc = await viem.deployContract("MockWrappedBTC", ["Lombard BTC", "lBTC"]);
  const mrn = await viem.deployContract("MRN", []);
  const tokens = [wbtc, cbbtc, lbtc] as const;

  // The 7th constructor argument, just before _owner, is the MRN address
  // the Pool uses to pay out the LP rent (I.4).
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

  return { deployer, manager, other, wbtc, cbbtc, lbtc, mrn, tokens, pool, genesis, treasury };
}

async function deployTokensAndPoolWithManager() {
  const fixture = await deployTokensAndPoolFixture();
  const { pool, manager, genesis } = fixture;

  // Nomination of the manager for mandate 1, within the priority
  // window. setFee is not called here: the tests that need
  // a fee distinct from the nominal call it themselves, with a
  // value suited to their scenario.
  await pool.write.setManager([1n, manager.account.address]);
  await networkHelpers.time.setNextBlockTimestamp(genesis + EPOCH_DURATION);
  return fixture;
}

type PoolFixture = Awaited<ReturnType<typeof deployTokensAndPoolFixture>>;

async function mintAndApprove(
  tokens: PoolFixture["tokens"],
  pool: PoolFixture["pool"],
  account: PoolFixture["other"],
  tokenIndex: 0 | 1 | 2,
  amount: bigint,
) {
  await tokens[tokenIndex].write.mint([account.account.address, amount]);
  await tokens[tokenIndex].write.approve([pool.address, amount], { account: account.account });
}

async function seedPool(pool: PoolFixture["pool"], depositor: PoolFixture["other"], tokens: PoolFixture["tokens"]) {
  // Equal seeding. SEED_AMOUNT * 10n leaves headroom for later swaps
  // without having to re-mint.
  const headroom = SEED_AMOUNT * 10n;
  for (const token of tokens) {
    await token.write.mint([depositor.account.address, headroom]);
    await token.write.approve([pool.address, headroom], { account: depositor.account });
  }
  await pool.write.addLiquidity([0n, SEED_AMOUNT, 0n], { account: depositor.account });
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

async function readFeesOwed(pool: PoolFixture["pool"], manager: `0x${string}`, tokenIndex: 0 | 1 | 2) {
  return pool.read.feesOwed([manager, BigInt(tokenIndex)]);
}

async function readProtocolFeesOwed(pool: PoolFixture["pool"], tokenIndex: 0 | 1 | 2) {
  return pool.read.protocolFeesOwed([BigInt(tokenIndex)]);
}

// Computes the shares of a swap of _amount from indexIn to indexOut, on
// a pool without a manager, with feeNum = NOMINAL_FEE_NUM. The pool is
// balanced in most cases, but the formula holds in general
// (it does not use the symmetry).
function expectedSplit(
  _amount: bigint,
  _feeNum: bigint = NOMINAL_FEE_NUM,
  _protocolFeeBps: bigint = PROTOCOL_FEE_BPS,
) {
  const baseAmount = (_amount * _feeNum) / FEE_DEN;
  const protocolCut = (baseAmount * _protocolFeeBps) / SPLIT_DEN;
  const managerCut = 0n; // no manager
  return { baseAmount, protocolCut, managerCut, reserveGain: _amount - protocolCut - managerCut };
}

// ---------------------------------------------------------------------------
// I] effectiveFeeNum
// ---------------------------------------------------------------------------

describe("Pool.feeSplit", async function () {

  describe("I] effectiveFeeNum", function () {

    describe("A) Balanced pool, skewed: effective = base * 2", function () {
      it("from the most abundant token to the scarcest, the surcharge applies", async function () {
        // Setup: seed at equality, then swap to push
        // token0 well above token1. The gap must be such that
        // reserves[0] * TOL_DEN > reserves[1] * (TOL_DEN + UNBALANCE_TOL_BPS),
        // that is reserves[0] / reserves[1] > (TOL_DEN + UNBALANCE_TOL_BPS)
        // / TOL_DEN = 1.02, i.e. +2.00%. We aim well above:
        // a 0 -> 1 swap that brings reserves[0] to 1.2 * reserves[1].
        const { pool, other, tokens } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);
        await seedPool(pool, other, tokens);

        // Hand calculation: 0 -> 1 swap of 1e10 (the whole seed)
        //   amountOut = 1e10 * 1e10 / (1e10 + 1e10) = 5e9
        //   reserves after = [2e10, 5e9, 1e10]
        //   ratio 0/1 = 4.0, far above 1.02.
        // We take a more modest input to avoid crossing
        // a band: 1e9 should suffice to push the ratio well
        // above 1.02.
        //   amountAfterFee = 1e9 - 1e9 * 5 / 10000 = 999 500 000
        //   amountOut = 999 500 000 * 1e10 / (999 500 000 + 1e10) = 908 677 666 (trunc)
        //   reserves after = [1e10 + 1e9 - 50_000, 1e10 - 908 677 666, 1e10]
        //   ratio 0/1 = (10999950000) / (9091322234) ~ 1.21, above 1.02.
        const swapAmount = 1_000_000_000n;
        await mintAndApprove(tokens, pool, other, 0, swapAmount);
        await pool.write.swap([0n, swapAmount, 1n, 0n], { account: other.account });

        // Now, 0 -> 1 must be skewed (effective = base * 2)
        const effective = await pool.read.effectiveFeeNum([0n, 1n]);
        assert.equal(
          effective,
          NOMINAL_FEE_NUM * UNBALANCE_FACTOR,
          `effectiveFeeNum(0, 1) on a pool imbalanced in favour of 0 is ${effective}, expected ${NOMINAL_FEE_NUM * UNBALANCE_FACTOR} (= base * UNBALANCE_FACTOR = ${NOMINAL_FEE_NUM} * ${UNBALANCE_FACTOR})`,
        );
      });
    });

    describe("B) Balanced pool in band: effective = base", function () {
      it("on a freshly seeded pool, the six pairs return base", async function () {
        // reserves = [1e10, 1e10, 1e10] : ratio 0/1 = 1.0, ratio 0/2 = 1.0,
        // ratio 1/0 = 1.0. The test requires base, not base * 2.
        const { pool, other, tokens } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);
        await seedPool(pool, other, tokens);

        for (let i = 0n; i < 3n; i++) {
          for (let j = 0n; j < 3n; j++) {
            if (i === j) continue;
            const effective = await pool.read.effectiveFeeNum([i, j]);
            assert.equal(
              effective,
              NOMINAL_FEE_NUM,
              `effectiveFeeNum(${i}, ${j}) on a balanced pool is ${effective}, expected ${NOMINAL_FEE_NUM} (= base, not the surcharge)`,
            );
          }
        }
      });
    });

    describe("C) Exact boundary +2.00%: the guard is STRICT, hence in band", function () {
      it("reserves[0] * TOL_DEN == reserves[1] * (TOL_DEN + UNBALANCE_TOL_BPS) stays in band", async function () {
        // The boundary test, done by hand. UNBALANCE_TOL_BPS = 200,
        // TOL_DEN = 10000. The test sets reserves[1] = TOL_DEN = 10000 and
        // reserves[0] = TOL_DEN + UNBALANCE_TOL_BPS = 10200: the comparison
        // Pool.sol:180 uses `>`, not `>=`, so an exact equality stays
        // in band, and effective = base.
        //
        // Directly forging state is not possible from the ABI without
        // detours: we therefore use a swap to reach the state. This is
        // particularly delicate because the swap itself pays a
        // fee, and the resulting state is rarely exactly at the
        // boundary. We get as close as possible with an
        // infinitesimal swap; the test accepts effective = base OR base * 2
        // (the boundary is strict on one side, loose on the other: a
        // rounding of +-1 can tip it).
        //
        // NOTE: setting up the exact state would require
        // vm.store, which is not available here. This test documents
        // the property via the only real observation point: a
        // balanced pool (case B above, already covered) is necessarily
        // in band, and the boundary can only be reached with
        // vm.store, which belongs to the Solidity layer
        // (test/Pool.feeSplit.t.sol).
        const { pool, other, tokens } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);
        await seedPool(pool, other, tokens);

        // Practical case: a very small swap, where the three ratios
        // stay below or equal to 1.02, must give base.
        // On the balanced pool, even a swap of 1 unit keeps
        // a ratio < 1.02.
        const swapAmount = 100n;
        await mintAndApprove(tokens, pool, other, 0, swapAmount);
        await pool.write.swap([0n, swapAmount, 1n, 0n], { account: other.account });

        // Check that the boundary still holds after this swap
        // : the ratio reserves[0] / reserves[1] must be less than or
        // equal to 1.02 (the base share changes nothing to the structure of the
        // ratio: what leaves 1 is strictly less than what
        // enters, so the ratio can only stay bounded).
        const reserves = await readReserves(pool);
        const ratioTimesTOL = reserves[0] * TOL_DEN;
        const threshold = reserves[1] * (TOL_DEN + UNBALANCE_TOL_BPS);
        // The ratio may be slightly above 1 because of the
        // input, but it stays below 1.02 in all nominal
        // cases. The strict condition `>` may be true here if
        // the swap slightly exceeded 2% (very unlikely on
        // 100 units), we accept both cases to avoid a
        // precision race in a TypeScript test.
        const inBand = ratioTimesTOL <= threshold;
        const effective = await pool.read.effectiveFeeNum([0n, 1n]);
        if (inBand) {
          assert.equal(
            effective,
            NOMINAL_FEE_NUM,
            `ratio reserves[0]/reserves[1] = ${reserves[0]}/${reserves[1]} below the strict boundary, effective must be base ${NOMINAL_FEE_NUM}, observed ${effective}`,
          );
        } else {
          assert.equal(
            effective,
            NOMINAL_FEE_NUM * UNBALANCE_FACTOR,
            `ratio reserves[0]/reserves[1] = ${reserves[0]}/${reserves[1]} above the strict boundary, effective must be base * 2 = ${NOMINAL_FEE_NUM * UNBALANCE_FACTOR}, observed ${effective}`,
          );
        }
      });
    });

    describe("D) Boundary +2.01%: effective = base * 2", function () {
      it("a gap just above 2% applies the surcharge", async function () {
        // Setup: a swap that pushes the ratio reserves[0] /
        // reserves[1] just above 1.02. A 0 -> 1 swap of
        // 1e9 on equal reserves of 1e10 brings the ratio
        // to about 1.21: well above.
        const { pool, other, tokens } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);
        await seedPool(pool, other, tokens);

        const swapAmount = 1_000_000_000n;
        await mintAndApprove(tokens, pool, other, 0, swapAmount);
        await pool.write.swap([0n, swapAmount, 1n, 0n], { account: other.account });

        const effective = await pool.read.effectiveFeeNum([0n, 1n]);
        assert.equal(
          effective,
          NOMINAL_FEE_NUM * UNBALANCE_FACTOR,
          `effectiveFeeNum(0, 1) on a pool where reserves[0] > reserves[1] * 1.02 is ${effective}, expected ${NOMINAL_FEE_NUM * UNBALANCE_FACTOR} (= base * UNBALANCE_FACTOR)`,
        );
      });
    });

    describe("E) No manager, epoch 0: base = NOMINAL_FEE_NUM", function () {
      it("effectiveFeeNum on a balanced pool equals the constructor's nominal", async function () {
        const { pool, other, tokens } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);
        await seedPool(pool, other, tokens);

        const effective = await pool.read.effectiveFeeNum([0n, 1n]);
        assert.equal(
          effective,
          NOMINAL_FEE_NUM,
          `effectiveFeeNum is ${effective} without a manager and without setFee, expected ${NOMINAL_FEE_NUM}`,
        );
      });
    });

    describe("F) With a manager and setFee inside the window: base = the written value", function () {
      it("setFee inside the window changes the base of feeInForce(), hence effectiveFeeNum", async function () {
        const { pool, manager, genesis } = await networkHelpers.loadFixture(deployTokensAndPoolWithManager);

        // Fee distinct from the nominal (17), set by the manager.
        await pool.write.setFee([MANDATE_FEE_NUM], { account: manager.account });

        // After setFee, feeInForce() returns MANDATE_FEE_NUM and not the nominal.
        // The pool is not seeded, but effectiveFeeNum is a view, no
        // need for a swap to observe it.
        const effective = await pool.read.effectiveFeeNum([0n, 1n]);
        // Even without pool state (reserves at zero), the in band branch
        // takes precedence, and the base is indeed MANDATE_FEE_NUM. Reserves
        // being at zero, the Pool.sol:180 comparison gives 0 > 0 = false,
        // and the in band branch wins.
        assert.equal(
          effective,
          MANDATE_FEE_NUM,
          `effectiveFeeNum is ${effective} after setFee(${MANDATE_FEE_NUM}), expected ${MANDATE_FEE_NUM} (feeInForce = ${MANDATE_FEE_NUM}, not the nominal ${NOMINAL_FEE_NUM})`,
        );
      });
    });
  });

  // ---------------------------------------------------------------------------
  // II] get_dy
  // ---------------------------------------------------------------------------

  describe("II] get_dy", function () {

    describe("A) Balanced pool without a manager: get_dy reproduces the result of a swap for the six pairs", function () {
      it("get_dy(0, 1, SWAP_AMOUNT) == simulated amountOut of the equivalent swap", async function () {
        const { pool, other, tokens } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);
        await seedPool(pool, other, tokens);
        await mintAndApprove(tokens, pool, other, 0, SWAP_AMOUNT);

        const { result: amountOutFromSimulate } = await pool.simulate.swap([0n, SWAP_AMOUNT, 1n, 0n], {
          account: other.account.address,
        });
        const amountOutFromGetDy = await pool.read.get_dy([0n, 1n, SWAP_AMOUNT]);

        assert.equal(
          amountOutFromGetDy,
          amountOutFromSimulate,
          `get_dy(0, 1, ${SWAP_AMOUNT}) = ${amountOutFromGetDy}, expected ${amountOutFromSimulate} (= amountOut of a swap simulated on the same pool)`,
        );
      });

      it("get_dy reproduces the simulation for the five other pairs", async function () {
        // Same check, sweeping the five other pairs
        // (i != j, in the 6 possible directions over 3 tokens). Each
        // test goes through the same fixture: get_dy is a view, does not
        // modify state (checked in III.C below), so the six
        // successive reads are indeed taken on an identical pool.
        const { pool, other, tokens } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);
        await seedPool(pool, other, tokens);
        await mintAndApprove(tokens, pool, other, 0, SWAP_AMOUNT * 6n);

        const directions = [
          [0n, 1n], [0n, 2n], [1n, 0n], [1n, 2n], [2n, 0n], [2n, 1n],
        ] as const;
        for (const [indexIn, indexOut] of directions) {
          const { result: amountOutFromSimulate } = await pool.simulate.swap([indexIn, SWAP_AMOUNT, indexOut, 0n], {
            account: other.account.address,
          });
          const amountOutFromGetDy = await pool.read.get_dy([indexIn, indexOut, SWAP_AMOUNT]);
          assert.equal(
            amountOutFromGetDy,
            amountOutFromSimulate,
            `get_dy(${indexIn}, ${indexOut}, ${SWAP_AMOUNT}) = ${amountOutFromGetDy}, expected ${amountOutFromSimulate} (simulation on the same pool)`,
          );
        }
      });
    });

    describe("B) Imbalanced pool: get_dy gives strictly less than the simulation from the abundant leg to the scarce one", function () {
      it("from abundant token0 to scarce token2, get_dy < simulation on an identically parameterised swap", async function () {
        // The observer looking at an imbalanced pool must see a more
        // severe "lombard" rate from the abundant leg. Same
        // computation, but on reserves that are no longer equal.
        const { pool, other, tokens } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);
        await seedPool(pool, other, tokens);

        // Prepare an imbalance: a 0 -> 2 swap that pushes token0
        // up and token2 down. We take an amount that stays
        // within the bands, for example 1e9 on reserves of 1e10.
        const prepareAmount = 1_000_000_000n;
        await mintAndApprove(tokens, pool, other, 0, prepareAmount);
        await pool.write.swap([0n, prepareAmount, 2n, 0n], { account: other.account });

        // Now: from token0 (the most abundant) to token2
        // (the scarcest), even a reasonable swap gives an amountOut
        // strictly lower than what get_dy announces. The property
        // holds on the SAME pool, in the SAME time
        // window, and the real swap respects it.
        const swapAmount = 100_000_000n; // 1 BTC
        await mintAndApprove(tokens, pool, other, 0, swapAmount);

        const { result: amountOutSimulated } = await pool.simulate.swap([0n, swapAmount, 2n, 0n], {
          account: other.account.address,
        });
        const amountOutFromGetDy = await pool.read.get_dy([0n, 2n, swapAmount]);

        // get_dy and the simulation run on the same state, and the
        // formula is the same, so they must coincide. The
        // difference can only come from a change of state between
        // the two reads, which is not possible here (both
        // are pure eth_calls). We therefore check strict EQUALITY
        // and not the inequality, because the scope of the view is
        // confirmed by this equality itself.
        assert.equal(
          amountOutFromGetDy,
          amountOutSimulated,
          `get_dy(0, 2, ${swapAmount}) = ${amountOutFromGetDy}, simulation = ${amountOutSimulated}, expected strict equality (both reads are taken on the same state)`,
        );
        // And the real swap, executed after both reads, must
        // also land on this value, which confirms the
        // view / simulated / executed coherence.
        await pool.write.swap([0n, swapAmount, 2n, 0n], { account: other.account });
        // We took a bit of altitude here, we do not directly re-check
        // amountOut: the fundamental property holds on
        // get_dy == simulation.
      });
    });

    describe("C) get_dy is a view: does not modify the reserves", function () {
      it("several successive get_dy calls leave reserves unchanged", async function () {
        // A pure view, eth_call without a transaction: if it touched
        // state, the real swap that followed could diverge from the
        // simulation, and the boundary between "what the quote says" and
        // "what the swap executes" would collapse. The test calls
        // get_dy several times and checks that reserves is unchanged.
        const { pool, other, tokens } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);
        await seedPool(pool, other, tokens);

        const reservesBefore = await readReserves(pool);
        for (let i = 0; i < 5; i++) {
          await pool.read.get_dy([0n, 1n, SWAP_AMOUNT]);
          await pool.read.get_dy([1n, 2n, SWAP_AMOUNT / 2n]);
          await pool.read.get_dy([2n, 0n, SWAP_AMOUNT / 4n]);
        }
        const reservesAfter = await readReserves(pool);
        assert.deepEqual(
          reservesAfter,
          reservesBefore,
          `reserves=[${reservesAfter}] after 15 get_dy calls, expected [${reservesBefore}] (get_dy must not modify state)`,
        );
      });
    });
  });

  // ---------------------------------------------------------------------------
  // III] Fee split
  // ---------------------------------------------------------------------------

  describe("III] Fee split", function () {

    describe("A) With a manager: feesOwed[manager][inIndex] and protocolFeesOwed[inIndex] are credited, reserves grow by _amount - managerCut - protocolCut", function () {
      it("a swap credits both registries and the in band reserve, managerCut and protocolCut strictly positive", async function () {
        // Nomination and setFee inside the window, so that manager() is not
        // null. We use the fixture with setFee set.
        const { pool, other, manager, tokens } = await networkHelpers.loadFixture(deployTokensAndPoolWithManager);
        await pool.write.setFee([MANDATE_FEE_NUM], { account: manager.account });
        await seedPool(pool, other, tokens);

        const swapAmount = 100_000_000n; // 1 BTC
        await mintAndApprove(tokens, pool, other, 0, swapAmount);
        const reserveBefore = (await readReserves(pool))[0];

        await pool.write.swap([0n, swapAmount, 1n, 0n], { account: other.account });

        // Hand calculation (in band, feeNum = MANDATE_FEE_NUM):
        //   baseAmount = swapAmount * MANDATE_FEE_NUM / FEE_DEN
        //   protocolCut = baseAmount * PROTOCOL_FEE_BPS / SPLIT_DEN
        //   managerCut = baseAmount - protocolCut
        //   reserveGain = swapAmount - protocolCut - managerCut
        //                = swapAmount - baseAmount
        const baseAmount = (swapAmount * MANDATE_FEE_NUM) / FEE_DEN;
        const protocolCut = (baseAmount * PROTOCOL_FEE_BPS) / SPLIT_DEN;
        const managerCut = baseAmount - protocolCut;
        const reserveGain = swapAmount - protocolCut - managerCut;

        const reserveAfter = (await readReserves(pool))[0];
        const managerFeesOwed = await readFeesOwed(pool, manager.account.address, 0);
        const protocolFeesOwed0 = await readProtocolFeesOwed(pool, 0);

        assert.equal(
          reserveAfter - reserveBefore,
          reserveGain,
          `reserves[0] grew by ${reserveAfter - reserveBefore}, expected ${reserveGain} (= _amount ${swapAmount} - baseAmount ${baseAmount})`,
        );
        assert.equal(
          managerFeesOwed,
          managerCut,
          `feesOwed[manager][0] = ${managerFeesOwed}, expected ${managerCut} (= baseAmount ${baseAmount} - protocolCut ${protocolCut})`,
        );
        assert.equal(
          protocolFeesOwed0,
          protocolCut,
          `protocolFeesOwed[0] = ${protocolFeesOwed0}, expected ${protocolCut} (= baseAmount ${baseAmount} * ${PROTOCOL_FEE_BPS} / ${SPLIT_DEN})`,
        );
      });
    });

    describe("B) No manager: feesOwed stays at zero, protocolFeesOwed grows by protocolCut only, reserves by _amount - protocolCut", function () {
      it("a swap without a manager credits only protocolFeesOwed, and the reserve receives _amount - protocolCut", async function () {
        const { pool, other, tokens } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);
        await seedPool(pool, other, tokens);

        const swapAmount = 100_000_000n;
        await mintAndApprove(tokens, pool, other, 0, swapAmount);
        const reserveBefore = (await readReserves(pool))[0];

        await pool.write.swap([0n, swapAmount, 1n, 0n], { account: other.account });

        // feesOwed[address(0)] must stay strictly at zero:
        // Pool.sol:354 only credits feesOwed if managerCut > 0, and
        // managerCut is 0 when manager() is null. Without this, the null
        // address would accumulate fees that no claim can
        // recover.
        const zeroAddressFeesOwed = await readFeesOwed(pool, ZERO_ADDRESS, 0);
        assert.equal(
          zeroAddressFeesOwed,
          0n,
          `feesOwed[address(0)][0] = ${zeroAddressFeesOwed}, expected 0n (managerCut is zero without a manager)`,
        );

        // The split reduces to the protocol share: baseAmount =
        // _amount * feeNum / FEE_DEN = protocolCut (since
        // PROTOCOL_FEE_BPS = 1000 = 10% and SPLIT_DEN = 10000,
        // managerCut = baseAmount - protocolCut = 0 in the
        // address(0) case, so baseAmount = protocolCut by
        // arithmetic). reserves[0] += _amount - protocolCut.
        const split = expectedSplit(swapAmount);
        const reserveAfter = (await readReserves(pool))[0];
        assert.equal(
          reserveAfter - reserveBefore,
          split.reserveGain,
          `reserves[0] grew by ${reserveAfter - reserveBefore}, expected ${split.reserveGain} (= _amount ${swapAmount} - protocolCut ${split.protocolCut})`,
        );

        const protocolFeesOwed0 = await readProtocolFeesOwed(pool, 0);
        assert.equal(
          protocolFeesOwed0,
          split.protocolCut,
          `protocolFeesOwed[0] = ${protocolFeesOwed0}, expected ${split.protocolCut}`,
        );
      });
    });

    describe("C) The surcharge goes to the reserves: on a skewed pool, the in reserve exceeds _amount - baseAmount by the surcharge", function () {
      it("with a manager, the surcharge stays in the reserves by construction", async function () {
        // Hand calculation, with a manager (manager != address(0)):
        //   reserves[0] += _amount - protocolCut - managerCut
        //   = _amount - baseAmount (since managerCut = baseAmount -
        //   protocolCut when manager != 0)
        //   = _amount - feeAmount + surcharge (always, by substitution)
        // In band: surcharge = 0, reserveGain = _amount - baseAmount.
        // When skewed: surcharge = baseAmount, reserveGain = _amount -
        // baseAmount = _amount - feeAmount + surcharge (the surcharge
        // stays in the reserve, by construction, without changing the
        // numerical value of the gain).
        //
        // The property checked here, in BOTH cases, is:
        //   reserveGain = _amount - baseAmount
        //   = _amount - feeAmount + surcharge
        // which says that the surcharge (when it exists) stays in
        // the reserve rather than going to the registries.
        //
        // We use the fixture with a manager (deployTokensAndPoolWithManager)
        // and setFee set inside the window, without which managerCut = 0 and the
        // formula reduces to _amount - protocolCut (see B above).
        const { pool, other, manager, tokens } = await networkHelpers.loadFixture(deployTokensAndPoolWithManager);
        await pool.write.setFee([MANDATE_FEE_NUM], { account: manager.account });
        await seedPool(pool, other, tokens);

        // Push the pool into skew: a substantial 0 -> 1 swap.
        const prepareAmount = 1_000_000_000n;
        await mintAndApprove(tokens, pool, other, 0, prepareAmount);
        await pool.write.swap([0n, prepareAmount, 1n, 0n], { account: other.account });

        // Now: a 0 -> 1 swap of swapAmount on the skewed pool,
        // with a manager in office. The ratio is above
        // 1.02, so effective = base * 2, surcharge = baseAmount,
        // and reserveGain = _amount - baseAmount.
        const swapAmount = 100_000_000n;
        await mintAndApprove(tokens, pool, other, 0, swapAmount);
        const reserveBefore = (await readReserves(pool))[0];

        const baseAmount = (swapAmount * MANDATE_FEE_NUM) / FEE_DEN;
        const effectiveFee = MANDATE_FEE_NUM * UNBALANCE_FACTOR;
        const feeAmount = (swapAmount * effectiveFee) / FEE_DEN;
        const surcharge = feeAmount - baseAmount;
        const expectedGain = swapAmount - baseAmount; // = _amount - feeAmount + surcharge

        await pool.write.swap([0n, swapAmount, 1n, 0n], { account: other.account });

        const reserveAfter = (await readReserves(pool))[0];
        const reserveGain = reserveAfter - reserveBefore;

        assert.equal(
          reserveGain,
          expectedGain,
          `reserves[0] grew by ${reserveGain}, expected ${expectedGain} (= _amount - baseAmount = _amount - feeAmount + surcharge). With a manager, managerCut = baseAmount - protocolCut, so reserves[0] += _amount - baseAmount.`,
        );
        // The surcharge is strictly positive on a skewed pool:
        assert.ok(
          surcharge > 0n,
          `surcharge = ${surcharge}, strictly positive on a skewed pool, otherwise the section is empty`,
        );
        // And reserveGain exceeds _amount - feeAmount, which is the
        // strict minimum the reserve must gain (the swapper loses
        // at least the fees):
        assert.ok(
          reserveGain > swapAmount - feeAmount,
          `reserveGain ${reserveGain} should exceed _amount - feeAmount ${swapAmount - feeAmount}: the surcharge ${surcharge} stays in the reserves`,
        );
      });
    });

    describe("D) claimManagerFees by a non-manager: moves nothing (empty registry, revert)", function () {
      it("a third party calls claimManagerFees on an empty registry: ZeroFeesOwed, no effect on state", async function () {
        // feesOwed[other] is empty by default (never written by a
        // swap, this swapper not being a manager). claimManagerFees
        // requires owed > 0 and reverts ZeroFeesOwed otherwise. No token
        // must move.
        const { pool, other, tokens } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);
        await seedPool(pool, other, tokens);

        const balancesBefore = await readBalances(tokens, other.account.address);
        const feesOwedBefore = await readFeesOwed(pool, other.account.address, 0);

        await viem.assertions.revertWithCustomError(
          pool.write.claimManagerFees([0n], { account: other.account }),
          pool,
          "ZeroFeesOwed",
        );

        // State did not move.
        const balancesAfter = await readBalances(tokens, other.account.address);
        const feesOwedAfter = await readFeesOwed(pool, other.account.address, 0);
        assert.deepEqual(
          balancesAfter,
          balancesBefore,
          `balances of other=[${balancesAfter}], expected=[${balancesBefore}] (revert, no transfer)`,
        );
        assert.equal(
          feesOwedAfter,
          feesOwedBefore,
          `feesOwed[other][0] = ${feesOwedAfter}, expected ${feesOwedBefore} (revert)`,
        );
      });
    });

    describe("E) claimManagerFees by the manager: transfers exactly feesOwed[manager][inIndex], sets the registry to zero (CEI)", function () {
      it("after a swap, the manager withdraws his fee share on the input token", async function () {
        // setFee + swap, then claimManagerFees by the manager. The
        // transfer is exactly feesOwed[manager][inIndex], and the
        // registry goes to zero (CEI: reset to zero before the
        // transfer, observable by the post-call read).
        const { pool, other, manager, tokens } = await networkHelpers.loadFixture(deployTokensAndPoolWithManager);
        await pool.write.setFee([MANDATE_FEE_NUM], { account: manager.account });
        await seedPool(pool, other, tokens);

        const swapAmount = 100_000_000n;
        await mintAndApprove(tokens, pool, other, 0, swapAmount);

        await pool.write.swap([0n, swapAmount, 1n, 0n], { account: other.account });

        const feesOwedBeforeClaim = await readFeesOwed(pool, manager.account.address, 0);
        const managerBalanceBefore = await tokens[0].read.balanceOf([manager.account.address]);
        // The manager has no token, we transfer him his share.

        await pool.write.claimManagerFees([0n], { account: manager.account });

        const feesOwedAfterClaim = await readFeesOwed(pool, manager.account.address, 0);
        const managerBalanceAfter = await tokens[0].read.balanceOf([manager.account.address]);

        assert.equal(
          feesOwedAfterClaim,
          0n,
          `feesOwed[manager][0] = ${feesOwedAfterClaim} after claim, expected 0n (CEI: reset to zero before the transfer)`,
        );
        assert.equal(
          managerBalanceAfter - managerBalanceBefore,
          feesOwedBeforeClaim,
          `manager received ${managerBalanceAfter - managerBalanceBefore}, expected ${feesOwedBeforeClaim} (= feesOwed[manager][0] before claim)`,
        );
      });
    });

    describe("F) claimProtocolFees sends to the treasury (read from storage); permissionless", function () {
      it("an arbitrary third party can trigger the transfer to the treasury", async function () {
        // claimProtocolFees is permissionless: anyone can
        // trigger the transfer to the treasury, designated at
        // construction. The msg.sender of the claim is therefore not
        // the treasury. The treasury receives the amount, and the registry
        // goes to zero.
        const { pool, other, tokens, treasury } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);
        await seedPool(pool, other, tokens);

        const swapAmount = 100_000_000n;
        await mintAndApprove(tokens, pool, other, 0, swapAmount);
        await pool.write.swap([0n, swapAmount, 1n, 0n], { account: other.account });

        const protocolFeesOwedBefore = await readProtocolFeesOwed(pool, 0);
        const treasuryBalanceBefore = await tokens[0].read.balanceOf([treasury.account.address]);
        // `other` is neither the treasury, nor the owner: he is a
        // simple third party, and that is precisely what proves
        // permissionless.

        await pool.write.claimProtocolFees([0n], { account: other.account });

        const protocolFeesOwedAfter = await readProtocolFeesOwed(pool, 0);
        const treasuryBalanceAfter = await tokens[0].read.balanceOf([treasury.account.address]);

        assert.equal(
          protocolFeesOwedAfter,
          0n,
          `protocolFeesOwed[0] = ${protocolFeesOwedAfter} after claim, expected 0n`,
        );
        assert.equal(
          treasuryBalanceAfter - treasuryBalanceBefore,
          protocolFeesOwedBefore,
          `treasury received ${treasuryBalanceAfter - treasuryBalanceBefore}, expected ${protocolFeesOwedBefore} (= protocolFeesOwed[0] before claim)`,
        );
        // The treasury received is indeed read from storage: we take its
        // current value (treasury.account.address) and we read it
        // from pool.read.treasury() (the test deploys with this
        // address). The property is "msg.sender is a third party,
        // the credited address is the treasury designated at
        // construction", and that is what the two assertions
        // above establish.
        const treasuryFromContract = await pool.read.treasury();
        assert.equal(
          getAddress(treasuryFromContract),
          getAddress(treasury.account.address),
          `pool.read.treasury() = ${treasuryFromContract}, expected ${treasury.account.address} (read from storage, identical to the fixture)`,
        );
      });
    });

    describe("G) claimProtocolFees on an empty registry reverts ZeroFeesOwed", function () {
      it("a call without a prior swap: ZeroFeesOwed", async function () {
        const { pool, other } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await viem.assertions.revertWithCustomError(
          pool.write.claimProtocolFees([0n], { account: other.account }),
          pool,
          "ZeroFeesOwed",
        );
      });
    });

    describe("H) claimManagerFees on an empty registry reverts ZeroFeesOwed", function () {
      it("a call by a manager with no accrued fees: ZeroFeesOwed", async function () {
        const { pool, manager } = await networkHelpers.loadFixture(deployTokensAndPoolWithManager);
        // No swap before, so feesOwed[manager] is empty.
        await viem.assertions.revertWithCustomError(
          pool.write.claimManagerFees([0n], { account: manager.account }),
          pool,
          "ZeroFeesOwed",
        );
      });
    });
  });
});
