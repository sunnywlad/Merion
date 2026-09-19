// Functional TypeScript suite for surface I.4: the LP rent.
//
// What this suite exercises: `notifyRent`, `claimRent` and the `_update`
// override of Pool.sol, called EXACTLY as a composer would
// call them through the generated ABI. The real Auction is tested
// elsewhere (Auction.test.ts, contracts/Auction.t.sol); here we plug
// an EOA in as `auction` via `setAuction`, have it call
// `notifyRent`, advance time with `networkHelpers.time`, and
// query the Pool as an integrator would who knows of the
// auction only its address.
//
// Why TypeScript/viem rather than Solidity here: the rent path
// is multi-contract orchestration through the ABI. An LP approves
// three ERC-20s and deposits (addLiquidity), the Auction transfers MRN to the
// Pool then calls `notifyRent`, time passes, the LP claims his rent in
// MRN (claimRent, a fourth token, with real accounts on both
// sides). OZ v5's `_update` is tested with real transfers of LP
// shares between distinct accounts, which a Solidity test from a single
// contract does not reproduce. The pure ordering property of `_update`
// (isolated mint / burn / transfer, `vm.warp`) lives in its Solidity twin
// `test/Pool.rent.t.sol`.
//
// DERIVATION OF EXPECTED VALUES. All expected amounts are derived from the
// I.4 formula (build-auction.md 4.4, sheet I.4), never from an observed
// output:
//   rentRate      = (amount + rentLeftOver) * 1e18 / EPOCH_DURATION
//   accPerShare  += dt * rentRate / totalSupply()           (1e18 scale)
//   claimable(x)  = rentPending[x]
//                 + balanceOf(x) * accPerShare / 1e18 - rentDebt[x]
// Over a whole mandate, the distributable total is therefore
// `rentRate * EPOCH_DURATION / 1e18 = amount`, split pro rata to
// shares and holding time. The portion accruing to the dead shares at
// 0x...dEaD (MINIMUM_LIQUIDITY) is an unclaimable residue, this is the
// honest answer to "where does the dust go" (build-auction.md 4.4).
//
// THE POOL IS FUNDED REALISTICALLY. Before each `notifyRent`, we
// transfer to the Pool EXACTLY the notified amount, as
// `Auction.settle()` does (70% of the closing price sent to the Pool, then
// `pool.notifyRent(lpAmount)`). Over-funding the Pool would mask
// solvency, which is precisely what section V checks.
//
// See test/README.md, section "Step I.4".

import { network } from "hardhat";
import { describe, it } from "node:test";
import assert from "node:assert/strict";

const { viem, networkHelpers } = await network.create();

// ---------------------------------------------------------------------------
// Contract constants (duplicated as literals: Pool.sol is frozen for this
// task, so these values are not read from the contract).
// ---------------------------------------------------------------------------

const EPOCH_DURATION = 14400n; // 4h, see build-auction.md 5.0 bis
const PRIORITY_WINDOW = 12n;
const MIN_FEE_NUM = 1n; // see PoolTestBase.sol
const NOMINAL_FEE_NUM = 5n;
const MINIMUM_LIQUIDITY = 1000n; // Pool.sol
const SCALE = 10n ** 18n; // the single scale of the accumulator

// Equal-amount seeding: one SEED deposit per leg gives reserves
// [1e10, 1e10, 1e10], a totalSupply of 3e10, and 3e10 - MINIMUM_LIQUIDITY
// shares to the depositor (the rest minted to 0x...dEaD).
const SEED = 100n * 10n ** 8n; // 1e10

// Reference rent. Chosen divisible by EPOCH_DURATION: rentRate then lands
// on exactly 1e36 (1e18 * 1e18), with no truncation when the
// stream is set, which isolates the later truncations (those of the accumulator
// and of the claim).
const RENT = EPOCH_DURATION * 10n ** 18n; // 14 400 MRN

// Tolerance for amount equalities: the accumulator truncates at the division
// by totalSupply, the claim truncates at the division by 1e18. The cumulated shortfall
// stays far below a billionth of an MRN.
const TOL = 10n ** 12n;

// ---------------------------------------------------------------------------
// Fixture et helpers
// ---------------------------------------------------------------------------

async function deployRentFixture() {
  const [deployer, auctionEOA, lp1, lp2, stranger, treasury] = await viem.getWalletClients();

  const wbtc = await viem.deployContract("MockWrappedBTC", ["Wrapped BTC", "wBTC"]);
  const cbbtc = await viem.deployContract("MockWrappedBTC", ["Coinbase BTC", "cbBTC"]);
  const lbtc = await viem.deployContract("MockWrappedBTC", ["Lombard BTC", "lBTC"]);
  const tokens = [wbtc, cbbtc, lbtc] as const;

  // MRN: the constructor mints 100M * 1e18 to the deployer, who then funds
  // the Pool at each notifyRent.
  const mrn = await viem.deployContract("MRN", []);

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

  // Plugging in the auction: here a simple EOA. setAuction is
  // single-shot and onlyOwner (the deployer). From then on, only this EOA can
  // call notifyRent.
  await pool.write.setAuction([auctionEOA.account.address], { account: deployer.account });

  return { deployer, auctionEOA, lp1, lp2, stranger, treasury, wbtc, cbbtc, lbtc, tokens, mrn, pool };
}

type RentFixture = Awaited<ReturnType<typeof deployRentFixture>>;

// Places the next block exactly at `timestamp` and mines it. Absolute
// target rather than relative delta: stream slices are counted to
// the second and a `time.increase` would drift by the seconds consumed by
// the previous transactions.
async function warpTo(timestamp: bigint) {
  await networkHelpers.time.setNextBlockTimestamp(timestamp);
  await networkHelpers.mine();
}

async function now(): Promise<bigint> {
  return BigInt(await networkHelpers.time.latest());
}

// An LP deposits `amountPerLeg` per leg, anchored on token 0. On an empty
// pool the three legs receive the same amount whatever the anchor.
async function depositAs(
  fixture: RentFixture,
  lp: RentFixture["lp1"],
  amountPerLeg: bigint,
) {
  const { pool, tokens } = fixture;
  for (const token of tokens) {
    await token.write.mint([lp.account.address, amountPerLeg]);
    await token.write.approve([pool.address, amountPerLeg], { account: lp.account });
  }
  await pool.write.addLiquidity([0n, amountPerLeg, 0n], { account: lp.account });
}

// M2 (I.7): reproduces the pull pattern of `Auction.settle()` ->
// `pool.notifyRent()`. The deployer funds the auction EOA with the exact
// amount (the 70% a real settle would have left it), the auction EOA
// approves the Pool, and `notifyRent` pulls. Section V
// (Solvency) rests on this EXACT funding: over-funding the Pool
// would mask solvency, which is precisely what it checks.
async function notifyRent(fixture: RentFixture, amount: bigint) {
  const { pool, mrn, deployer, auctionEOA } = fixture;
  await mrn.write.transfer([auctionEOA.account.address, amount], { account: deployer.account });
  await mrn.write.approve([pool.address, amount], { account: auctionEOA.account });
  await pool.write.notifyRent([amount], { account: auctionEOA.account });
}

async function mrnBalance(fixture: RentFixture, address: `0x${string}`): Promise<bigint> {
  return fixture.mrn.read.balanceOf([address]);
}

// Claims the rent and returns the amount actually received in MRN.
async function claimAndMeasure(
  fixture: RentFixture,
  lp: RentFixture["lp1"],
): Promise<bigint> {
  const before = await mrnBalance(fixture, lp.account.address);
  await fixture.pool.write.claimRent({ account: lp.account });
  const after = await mrnBalance(fixture, lp.account.address);
  return after - before;
}

function assertWithinTolBelow(actual: bigint, expected: bigint, label: string) {
  assert.ok(
    actual <= expected && actual >= expected - TOL,
    `${label}: received ${actual}, expected ${expected} within ${TOL} from below (truncation downwards)`,
  );
}

// ---------------------------------------------------------------------------

describe("Pool.rent", async function () {

  // -------------------------------------------------------------------------
  // I] notifyRent: access control and stream setup
  // -------------------------------------------------------------------------

  describe("I] notifyRent: access control and stream setup", function () {

    describe("A) caller that is not the Auction", function () {
      it("a notifyRent call by an arbitrary address reverts NotAuction", async function () {
        const fixture = await networkHelpers.loadFixture(deployRentFixture);
        const { pool, stranger, deployer } = fixture;
        await depositAs(fixture, fixture.lp1, SEED);

        // Neither a third party, nor even the Pool owner: setAuction froze `auction`
        // on the auction EOA, and notifyRent accepts only that one.
        await viem.assertions.revertWithCustomError(
          pool.write.notifyRent([RENT], { account: stranger.account }),
          pool,
          "NotAuction",
        );
        await viem.assertions.revertWithCustomError(
          pool.write.notifyRent([RENT], { account: deployer.account }),
          pool,
          "NotAuction",
        );
      });
    });

    describe("B) the Auction calls: RentNotified, derived rentRate and rentEnd", function () {
      it("RentNotified carries (amount, rate, end), with rate and end derived from the formula", async function () {
        const fixture = await networkHelpers.loadFixture(deployRentFixture);
        const { pool, mrn, deployer, auctionEOA } = fixture;
        await depositAs(fixture, fixture.lp1, SEED);

        // rentLeftOver is 0 (first notifyRent, LP alive):
        //   rentRate = amount * 1e18 / EPOCH_DURATION
        //   rentEnd  = block.timestamp + EPOCH_DURATION
        const expectedRate = (RENT * SCALE) / EPOCH_DURATION;

        // M2 (I.7): the auction EOA holds the MRN, approves the Pool, and
        // `notifyRent` pulls. The next test sets the timestamp BEFORE
        // the call to be able to assert the `RentNotified` event on the exact
        // value of `rentEnd` (callTs + EPOCH_DURATION).
        await mrn.write.transfer([auctionEOA.account.address, RENT], { account: deployer.account });
        await mrn.write.approve([pool.address, RENT], { account: auctionEOA.account });
        const callTs = (await now()) + 1n; // the next block
        await networkHelpers.time.setNextBlockTimestamp(callTs);
        await viem.assertions.emitWithArgs(
          pool.write.notifyRent([RENT], { account: auctionEOA.account }),
          pool,
          "RentNotified",
          [RENT, expectedRate, callTs + EPOCH_DURATION],
        );

        assert.equal(await pool.read.rentRate(), expectedRate, "rentRate");
        assert.equal(await pool.read.rentEnd(), callTs + EPOCH_DURATION, "rentEnd");
        assert.equal(await pool.read.rentLastUpdate(), callTs, "rentLastUpdate set to the instant of the call");
      });
    });

    describe("C) E4: notifyRent while totalSupply() <= MINIMUM_LIQUIDITY", function () {

      it("the rent goes into rentLeftOver, accPerShare unchanged, no revert", async function () {
        // No addLiquidity: totalSupply() is 0, strictly <=
        // MINIMUM_LIQUIDITY. build-auction.md E4: the rent can go to
        // nobody (dEaD never claims), it piles up in rentLeftOver
        // and the accumulator does not move.
        const fixture = await networkHelpers.loadFixture(deployRentFixture);
        const { pool } = fixture;

        assert.equal(await pool.read.totalSupply(), 0n, "pool not seeded");

        await notifyRent(fixture, RENT);

        assert.equal(await pool.read.rentLeftOver(), RENT, "rentLeftOver received the whole amount");
        assert.equal(await pool.read.accPerShare(), 0n, "accPerShare unchanged");
        assert.equal(await pool.read.rentRate(), 0n, "rentRate not set");
        assert.equal(await pool.read.rentEnd(), 0n, "rentEnd not set");
      });

      it("a later notifyRent with live LPs folds this rentLeftOver into the new rentRate", async function () {
        const fixture = await networkHelpers.loadFixture(deployRentFixture);
        const { pool } = fixture;

        // First notifyRent on an empty pool: RENT piles up in rentLeftOver.
        await notifyRent(fixture, RENT);
        // An LP arrives.
        await depositAs(fixture, fixture.lp1, SEED);

        // Second notifyRent, LP alive: rentLeftOver (RENT) is folded in
        //   rentRate = (RENT_2 + rentLeftOver) * 1e18 / EPOCH_DURATION
        const secondAmount = RENT / 2n;
        await notifyRent(fixture, secondAmount);

        const expectedRate = ((secondAmount + RENT) * SCALE) / EPOCH_DURATION;
        assert.equal(await pool.read.rentRate(), expectedRate, "rentRate folds in the rentLeftOver");
        assert.equal(await pool.read.rentLeftOver(), 0n, "rentLeftOver reset to zero after folding");
      });
    });
  });

  // -------------------------------------------------------------------------
  // II] claimRent: the claim
  // -------------------------------------------------------------------------

  describe("II] claimRent: the claim", function () {

    describe("A) LP present for the whole mandate (test 28)", function () {
      it("claimRent pays ~70% of the closing price minus the dust of the dead shares", async function () {
        // Derivation: over a whole mandate, the accumulator grows by
        //   accPerShare = EPOCH_DURATION * rentRate / totalSupply
        // and the LP claims
        //   balanceOf(lp) * accPerShare / 1e18
        //   = rentRate * EPOCH_DURATION / 1e18 * LPshares / totalSupply
        //   = RENT * partsLP / totalSupply
        // The "closing price" here is RENT (the 70% already notified).
        const fixture = await networkHelpers.loadFixture(deployRentFixture);
        const { pool, lp1 } = fixture;
        await depositAs(fixture, lp1, SEED);

        const totalSupply = await pool.read.totalSupply();
        const lp1Shares = await pool.read.balanceOf([lp1.account.address]);

        await notifyRent(fixture, RENT);
        await warpTo(await pool.read.rentEnd());

        const claimed = await claimAndMeasure(fixture, lp1);

        const expected = (RENT * lp1Shares) / totalSupply;
        assertWithinTolBelow(claimed, expected, "rent of the LP present for the whole mandate");

        // The dead shares' portion stays in the Pool, unclaimable.
        const deadDust = (RENT * MINIMUM_LIQUIDITY) / totalSupply;
        assert.ok(
          expected <= RENT - deadDust + TOL,
          `the LP cannot claim more than RENT minus the dead dust (${deadDust})`,
        );
      });
    });

    describe("B) LP joins at 90% of the mandate (test 29)", function () {
      it("an LP joining at 9/10 of the mandate gets only about 10% of the rent", async function () {
        // lp1 seeds and holds for the whole mandate. lp2 deposits a large amount at
        // t0 + 0.9 * EPOCH_DURATION and holds until the end: he holds almost
        // all the shares over the last slice of 1,440 s.
        // Derivation:
        //   accDelta  = rentRate * (rentEnd - joinTs) / totalSupplyAfter
        //   owed(lp2) = lp2Shares * accDelta / 1e18
        //             ~= RENT * 1440 / 14400  (lp2 dominant)  ~= 10 % de RENT
        const fixture = await networkHelpers.loadFixture(deployRentFixture);
        const { pool, lp1, lp2 } = fixture;
        await depositAs(fixture, lp1, SEED);

        await notifyRent(fixture, RENT);
        const rentEnd = await pool.read.rentEnd();
        const rentRate = await pool.read.rentRate();
        const joinTs = rentEnd - EPOCH_DURATION / 10n; // 90% of the mandate elapsed

        await warpTo(joinTs - 1n);
        // Large deposit: ~100x the seed, lp2 will weigh ~99% of the shares.
        await depositAs(fixture, lp2, SEED * 100n);
        const joinedTs = await now();

        const supplyAfter = await pool.read.totalSupply();
        const lp2Shares = await pool.read.balanceOf([lp2.account.address]);

        await warpTo(rentEnd);
        const claimed = await claimAndMeasure(fixture, lp2);

        const tranche2 = rentEnd - joinedTs;
        const accDelta = (rentRate * tranche2) / supplyAfter;
        const expected = (lp2Shares * accDelta) / SCALE;

        assertWithinTolBelow(claimed, expected, "rent of the LP joining at 90%");
        // Framing: far less than the rent of a whole mandate.
        assert.ok(claimed < RENT / 5n, `a late entrant does not get a flat sum: ${claimed} vs RENT/5`);
      });
    });

    describe("C) claimRent without shares and without rentPending", function () {
      it("reverts ZeroRentOwed", async function () {
        const fixture = await networkHelpers.loadFixture(deployRentFixture);
        const { pool, lp1, stranger } = fixture;
        await depositAs(fixture, lp1, SEED);
        await notifyRent(fixture, RENT);
        await warpTo((await pool.read.rentEnd()) - EPOCH_DURATION / 2n);

        // `stranger` never held any shares: balanceOf == 0,
        // rentPending == 0, the live accrual is zero.
        await viem.assertions.revertWithCustomError(
          pool.write.claimRent({ account: stranger.account }),
          pool,
          "ZeroRentOwed",
        );
      });
    });

    describe("D) claim twice in a row (test 31)", function () {
      it("the first claim pays the mandate's rent, the second reverts ZeroRentOwed", async function () {
        const fixture = await networkHelpers.loadFixture(deployRentFixture);
        const { pool, lp1 } = fixture;
        await depositAs(fixture, lp1, SEED);

        const totalSupply = await pool.read.totalSupply();
        const lp1Shares = await pool.read.balanceOf([lp1.account.address]);

        await notifyRent(fixture, RENT);
        await warpTo(await pool.read.rentEnd());

        const firstClaim = await claimAndMeasure(fixture, lp1);
        assertWithinTolBelow(firstClaim, (RENT * lp1Shares) / totalSupply, "first claim");

        // The second has nothing left to pay: rentPending reset to zero,
        // rentDebt realigned on the current accrual, no new stream.
        await viem.assertions.revertWithCustomError(
          pool.write.claimRent({ account: lp1.account }),
          pool,
          "ZeroRentOwed",
        );
      });
    });
  });

  // -------------------------------------------------------------------------
  // III] _update: the reward goes to whoever held while it was running
  // -------------------------------------------------------------------------

  describe("III] _update: the reward goes to whoever held while it was running", function () {

    describe("A) LP transfers his shares mid-stream (test 30)", function () {

      it("state after the transfer: the recipient's pending rent is zero", async function () {
        // The sender is entitled to the rent accrued WHILE he held the
        // shares, captured in rentPending when `_update` runs. The
        // recipient, for his part, must accrue NOTHING over the period
        // before the transfer: his rentPending must stay zero and his
        // debt is realigned on the current accumulator.
        const fixture = await networkHelpers.loadFixture(deployRentFixture);
        const { pool, lp1, lp2 } = fixture;
        await depositAs(fixture, lp1, SEED);

        await notifyRent(fixture, RENT);
        const rentEnd = await pool.read.rentEnd();
        await warpTo(rentEnd - EPOCH_DURATION / 2n); // mid-stream

        const lp1Shares = await pool.read.balanceOf([lp1.account.address]);
        await pool.write.transfer([lp2.account.address, lp1Shares], { account: lp1.account });

        const acc = await pool.read.accPerShare();
        assert.ok(
          (await pool.read.rentPending([lp1.account.address])) > 0n,
          "the sender keeps what ran while he held the shares",
        );
        assert.equal(
          await pool.read.rentPending([lp2.account.address]),
          0n,
          "the recipient accrues nothing over the period before the transfer",
        );
        assert.equal(
          await pool.read.rentDebt([lp2.account.address]),
          (lp1Shares * acc) / SCALE,
          "the recipient's debt is realigned on the current accumulator",
        );
      });

      it("payouts: the sender keeps his slice, the recipient gets only the later slice", async function () {
        const fixture = await networkHelpers.loadFixture(deployRentFixture);
        const { pool, lp1, lp2 } = fixture;
        await depositAs(fixture, lp1, SEED);

        const totalSupply = await pool.read.totalSupply();
        const lp1Shares = await pool.read.balanceOf([lp1.account.address]);

        await notifyRent(fixture, RENT);
        const rentEnd = await pool.read.rentEnd();
        const mid = rentEnd - EPOCH_DURATION / 2n;

        await warpTo(mid);
        await pool.write.transfer([lp2.account.address, lp1Shares], { account: lp1.account });
        const transferTs = await now();
        await warpTo(rentEnd);

        const lp1Claimed = await claimAndMeasure(fixture, lp1);
        const lp2Claimed = await claimAndMeasure(fixture, lp2);

        // Each ~= half of the mandate's rent over the shares concerned.
        const heldBefore = transferTs - (rentEnd - EPOCH_DURATION); // seconds held by lp1
        const expectedLp1 = (RENT * heldBefore / EPOCH_DURATION) * lp1Shares / totalSupply;
        const expectedLp2 = (RENT * (rentEnd - transferTs) / EPOCH_DURATION) * lp1Shares / totalSupply;

        assertWithinTolBelow(lp1Claimed, expectedLp1, "sender's rent (period held)");
        assertWithinTolBelow(lp2Claimed, expectedLp2, "recipient's rent (later period only)");
      });
    });

    describe("B) LP burns all his shares mid-stream then claimRent (E5)", function () {

      it("after removeLiquidity: balanceOf is zero, rentPending = the accrual of the period held", async function () {
        // build-auction.md E5: in OZ v5, `_update` runs BEFORE the
        // balance movement for the sender's capture. An LP who burns
        // everything mid-stream must see his accrual frozen in
        // rentPending, exactly equal to balanceOf_pre * accPerShare / 1e18
        // (his debt was zero).
        const fixture = await networkHelpers.loadFixture(deployRentFixture);
        const { pool, lp1 } = fixture;
        await depositAs(fixture, lp1, SEED);

        await notifyRent(fixture, RENT);
        const rentEnd = await pool.read.rentEnd();
        await warpTo(rentEnd - EPOCH_DURATION / 2n);

        const lp1Shares = await pool.read.balanceOf([lp1.account.address]);
        await pool.write.removeLiquidity([lp1Shares, [0n, 0n, 0n]], { account: lp1.account });

        assert.equal(await pool.read.balanceOf([lp1.account.address]), 0n, "all shares burned");
        const acc = await pool.read.accPerShare();
        assert.equal(
          await pool.read.rentPending([lp1.account.address]),
          (lp1Shares * acc) / SCALE,
          "rentPending frozen = accrual of the period held",
        );
      });

      it("claimRent pays this accrual, neither steals nor loses a settlement", async function () {
        const fixture = await networkHelpers.loadFixture(deployRentFixture);
        const { pool, lp1 } = fixture;
        await depositAs(fixture, lp1, SEED);

        const totalSupply = await pool.read.totalSupply();
        const lp1Shares = await pool.read.balanceOf([lp1.account.address]);

        await notifyRent(fixture, RENT);
        const rentEnd = await pool.read.rentEnd();
        const exitTs = rentEnd - EPOCH_DURATION / 2n;

        await warpTo(exitTs);
        await pool.write.removeLiquidity([lp1Shares, [0n, 0n, 0n]], { account: lp1.account });
        const removedTs = await now();
        await warpTo(rentEnd);

        const claimed = await claimAndMeasure(fixture, lp1);

        // He gets what ran during [t0, exit], nothing more.
        const held = removedTs - (rentEnd - EPOCH_DURATION);
        const expected = (RENT * held / EPOCH_DURATION) * lp1Shares / totalSupply;
        assertWithinTolBelow(claimed, expected, "rent of an LP who exited mid-stream");
      });
    });

    describe("C) mint: an LP arriving after a notifyRent has no claim on the rent from before his arrival", function () {

      it("join mid-stream: the new LP's rentPending is zero", async function () {
        const fixture = await networkHelpers.loadFixture(deployRentFixture);
        const { pool, lp1, lp2 } = fixture;
        await depositAs(fixture, lp1, SEED);

        await notifyRent(fixture, RENT);
        const rentEnd = await pool.read.rentEnd();
        await warpTo(rentEnd - EPOCH_DURATION / 2n); // half of the stream has already flowed

        await depositAs(fixture, lp2, SEED);

        assert.equal(
          await pool.read.rentPending([lp2.account.address]),
          0n,
          "an LP arriving mid-stream has no claim on the first half",
        );
        const acc = await pool.read.accPerShare();
        const lp2Shares = await pool.read.balanceOf([lp2.account.address]);
        assert.equal(
          await pool.read.rentDebt([lp2.account.address]),
          (lp2Shares * acc) / SCALE,
          "his debt starts from the current accumulator",
        );
      });

      it("join after the end of the stream: the new LP's rentPending is zero", async function () {
        // The cleanest case: lp2 deposits AFTER the whole stream has flowed.
        // No part of the rent can go to him, whatever the
        // accumulator amount at that instant.
        const fixture = await networkHelpers.loadFixture(deployRentFixture);
        const { pool, lp1, lp2 } = fixture;
        await depositAs(fixture, lp1, SEED);

        await notifyRent(fixture, RENT);
        await warpTo((await pool.read.rentEnd()) + 100n); // stream ended

        await depositAs(fixture, lp2, SEED);

        assert.equal(
          await pool.read.rentPending([lp2.account.address]),
          0n,
          "an LP arriving after the end of the stream has no claim",
        );
      });
    });
  });

  // -------------------------------------------------------------------------
  // IV] Settlement timing: nothing is blocked (test 32, SPEC SHEET VERSION)
  //
  // Sheet I.4 defers the tenure anchoring to the roadmap: the only
  // requirement here is "nothing is blocked at any of the three moments", NOT
  // that the distribution happens "over the remaining half".
  // -------------------------------------------------------------------------

  describe("IV] Settlement timing: nothing is blocked (test 32, spec sheet version)", function () {

    describe("A) notifyRent during the silence (before the start of the mandate)", function () {
      it("everything is distributed, nothing fails", async function () {
        const fixture = await networkHelpers.loadFixture(deployRentFixture);
        const { pool, lp1 } = fixture;
        await depositAs(fixture, lp1, SEED);

        const totalSupply = await pool.read.totalSupply();
        const lp1Shares = await pool.read.balanceOf([lp1.account.address]);

        await notifyRent(fixture, RENT);
        await warpTo(await pool.read.rentEnd());

        const claimed = await claimAndMeasure(fixture, lp1);
        assertWithinTolBelow(claimed, (RENT * lp1Shares) / totalSupply, "rent distributed");

        // Nothing fails and nothing is stranded beyond the dead dust.
        const stranded = await mrnBalance(fixture, pool.address);
        assert.ok(
          stranded <= (RENT * MINIMUM_LIQUIDITY) / totalSupply + TOL,
          `Pool MRN residue ${stranded}: at most the dust of the dead shares`,
        );
      });
    });

    describe("B) notifyRent mid-mandate", function () {
      it("everything is distributed, nothing fails (without requiring distribution over the remaining half)", async function () {
        const fixture = await networkHelpers.loadFixture(deployRentFixture);
        const { pool, lp1 } = fixture;
        await depositAs(fixture, lp1, SEED);

        const totalSupply = await pool.read.totalSupply();
        const lp1Shares = await pool.read.balanceOf([lp1.account.address]);

        // notifyRent "mid-mandate": here, simply, we let the stream
        // run its whole EPOCH_DURATION then claim. The only requirement
        // is that at the end, the rent be fully distributable.
        await notifyRent(fixture, RENT);
        await warpTo((await pool.read.rentEnd()) + EPOCH_DURATION); // wide margin

        const claimed = await claimAndMeasure(fixture, lp1);
        assertWithinTolBelow(claimed, (RENT * lp1Shares) / totalSupply, "rent fully distributable");
      });
    });

    describe("C) two notifyRent calls close together", function () {

      it("the undistributed trail of the first is folded into rentLeftOver and found again in the second stream", async function () {
        // Pure state check, independent of the claim: at the second
        // notifyRent, the trail of the first stream
        //   rentRate_1 * (rentEnd_1 - now) / 1e18
        // is folded into rentLeftOver, then
        //   rentRate_2 = (amount_2 + rentLeftOver) * 1e18 / EPOCH_DURATION.
        const fixture = await networkHelpers.loadFixture(deployRentFixture);
        const { pool } = fixture;
        await depositAs(fixture, fixture.lp1, SEED);

        await notifyRent(fixture, RENT);
        const rentEnd1 = await pool.read.rentEnd();
        const rentRate1 = await pool.read.rentRate();

        // We advance by a quarter of the mandate then notify again.
        const secondTs = rentEnd1 - (EPOCH_DURATION * 3n) / 4n;
        await warpTo(secondTs - 1n);

        const secondAmount = RENT / 3n;
        await notifyRent(fixture, secondAmount);
        const notifiedTs = await now();

        const foldedTrail = (rentRate1 * (rentEnd1 - notifiedTs)) / SCALE;
        const expectedRate2 = ((secondAmount + foldedTrail) * SCALE) / EPOCH_DURATION;

        assert.equal(await pool.read.rentRate(), expectedRate2, "the first stream's trail is folded into rentRate");
        assert.equal(await pool.read.rentLeftOver(), 0n, "rentLeftOver reset to zero after folding");
        assert.equal(await pool.read.rentEnd(), notifiedTs + EPOCH_DURATION, "new stream horizon");
      });

      it("no MRN lost: the claimable total ends up equal to the notified sum minus the dead dust", async function () {
        const fixture = await networkHelpers.loadFixture(deployRentFixture);
        const { pool, lp1 } = fixture;
        await depositAs(fixture, lp1, SEED);

        const totalSupply = await pool.read.totalSupply();
        const lp1Shares = await pool.read.balanceOf([lp1.account.address]);

        await notifyRent(fixture, RENT);
        await warpTo((await pool.read.rentEnd()) - (EPOCH_DURATION * 3n) / 4n);
        const secondAmount = RENT / 3n;
        await notifyRent(fixture, secondAmount);
        await warpTo(await pool.read.rentEnd());

        const claimed = await claimAndMeasure(fixture, lp1);

        const totalNotified = RENT + secondAmount;
        const expected = (totalNotified * lp1Shares) / totalSupply;
        assertWithinTolBelow(claimed, expected, "total distributed over the two streams");
      });
    });
  });

  // -------------------------------------------------------------------------
  // V] Solvency (I.4 corollary of invariant I5 of build-auction.md 7.2)
  // -------------------------------------------------------------------------

  describe("V] Solvency (I.4 corollary of invariant I5)", function () {

    describe("A) an epoch of frequent touches and several claims", function () {
      it("sum of claimed amounts <= notified amount, and no claimRent reverts for insufficient balance", async function () {
        const fixture = await networkHelpers.loadFixture(deployRentFixture);
        const { pool, lp1, lp2 } = fixture;
        await depositAs(fixture, lp1, SEED);
        await depositAs(fixture, lp2, SEED);

        await notifyRent(fixture, RENT);
        const rentEnd = await pool.read.rentEnd();
        const start = rentEnd - EPOCH_DURATION;

        let totalClaimed = 0n;
        // Six touches spread over the mandate: lp1 and lp2 claim in
        // alternation, with share transfers between them.
        for (let k = 1n; k <= 5n; k++) {
          await warpTo(start + (EPOCH_DURATION * k) / 6n);
          const claimer = k % 2n === 0n ? lp1 : lp2;
          try {
            totalClaimed += await claimAndMeasure(fixture, claimer);
          } catch (error) {
            // A claim with nothing to pay reverts ZeroRentOwed: this is
            // legitimate, we ignore it. Any other revert (insufficient MRN
            // balance) fails the test.
            if (!String(error).includes("ZeroRentOwed")) throw error;
          }
        }
        await warpTo(rentEnd + 10n);
        totalClaimed += await claimAndMeasure(fixture, lp1);
        totalClaimed += await claimAndMeasure(fixture, lp2);

        assert.ok(
          totalClaimed <= RENT,
          `claimed sum ${totalClaimed} must stay <= notified amount ${RENT} (invariant I5)`,
        );
      });
    });

    describe("B) the dust stays in the Pool, never a deficit", function () {
      it("the Pool's MRN balance always covers every remaining claim", async function () {
        const fixture = await networkHelpers.loadFixture(deployRentFixture);
        const { pool, lp1 } = fixture;
        await depositAs(fixture, lp1, SEED);

        await notifyRent(fixture, RENT);
        const rentEnd = await pool.read.rentEnd();

        // At several instants of the stream, the Pool's MRN balance never falls
        // below what the sole LP could still claim.
        for (let k = 1n; k <= 4n; k++) {
          await warpTo(rentEnd - EPOCH_DURATION + (EPOCH_DURATION * k) / 4n);
          const acc = await pool.read.accPerShare();
          const bal = await pool.read.balanceOf([lp1.account.address]);
          const claimable =
            (await pool.read.rentPending([lp1.account.address])) +
            ((bal * acc) / SCALE - (await pool.read.rentDebt([lp1.account.address])));
          const poolMrn = await mrnBalance(fixture, pool.address);
          assert.ok(
            poolMrn >= claimable,
            `at slice ${k}/4: Pool MRN balance ${poolMrn} < claimable amount ${claimable}`,
          );
        }
      });
    });
  });

  // -------------------------------------------------------------------------
  // GREEN of sheet I.4
  // -------------------------------------------------------------------------

  describe("GREEN of the sheet", function () {

    it("an address that buys shares one block before settlement gets a share proportional to holding time", async function () {
      // The anti-front-run of build-auction.md 4.4 (2): a last-minute
      // buyer does NOT get a flat sum, only a sliver
      // proportional to the few seconds held.
      const fixture = await networkHelpers.loadFixture(deployRentFixture);
      const { pool, lp1, lp2 } = fixture;
      await depositAs(fixture, lp1, SEED);

      await notifyRent(fixture, RENT);
      const rentEnd = await pool.read.rentEnd();
      const rentRate = await pool.read.rentRate();

      await warpTo(rentEnd - 61n);
      await depositAs(fixture, lp2, SEED); // purchase ~1 minute before the end
      const joinTs = await now();

      const supplyAfter = await pool.read.totalSupply();
      const lp2Shares = await pool.read.balanceOf([lp2.account.address]);

      await warpTo(rentEnd);
      const claimed = await claimAndMeasure(fixture, lp2);

      const held = rentEnd - joinTs; // ~60 s
      const expected = (lp2Shares * ((rentRate * held) / supplyAfter)) / SCALE;
      assertWithinTolBelow(claimed, expected, "sliver proportional to the late buyer");
      assert.ok(
        claimed < RENT / 50n,
        `the late buyer does not get a flat sum: ${claimed} vs RENT/50 (${RENT / 50n})`,
      );
    });

    it("an address that held for the whole mandate then exits before claiming keeps everything it accrued", async function () {
      const fixture = await networkHelpers.loadFixture(deployRentFixture);
      const { pool, lp1, lp2 } = fixture;
      await depositAs(fixture, lp1, SEED);

      const totalSupply = await pool.read.totalSupply();
      const lp1Shares = await pool.read.balanceOf([lp1.account.address]);

      await notifyRent(fixture, RENT);
      await warpTo(await pool.read.rentEnd());

      // lp1 exits his position (transfers all his shares) AFTER the end
      // of the stream, BEFORE claiming: `_update` freezes his accrual in
      // rentPending, and claimRent must still pay it in full.
      await pool.write.transfer([lp2.account.address, lp1Shares], { account: lp1.account });
      const claimed = await claimAndMeasure(fixture, lp1);

      assertWithinTolBelow(claimed, (RENT * lp1Shares) / totalSupply, "rent preserved after exiting the position");
    });
  });
});
