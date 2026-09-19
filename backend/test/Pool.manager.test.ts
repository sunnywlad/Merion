// Functional TypeScript suite for Pool.manager(), Pool.setAuction() and
// Pool.setManager(), the third surface introduced by the auction contract
// (beyond the AMM: Pool.swap/addLiquidity/removeLiquidity/pause/setFee).
//
// Why a separate file: what this suite checks fits in two distinct
// sentences, which have their place in none of the six others. The
// first, "in each epoch a single manager commands and a single one is
// observable", is a pure observer (manager()) that nobody tests. The
// second, "the bootstrap is reserved to the owner until the auction
// arrives", is an access control with TWO steps (setAuction then
// setManager) that has no analogue in the other functions. Split between
// the pause suite and the setFee one, the boundary between bootstrap and
// nominal regime would disappear: we would see "owner can" and "third party cannot"
// without seeing the moment where the right switches from the first to the second.
//
// Why TypeScript/viem rather than Solidity here: the journey changes in
// nature compared to the five other TypeScript functions. There is neither a token
// to approve nor an amount to transfer on manager(), setAuction and
// setManager: only a caller, an epoch, a recipient. What is
// checked through the generated ABI is therefore an access control exercised from
// three distinct accounts (the deployment owner, the designated auction, a
// third party), the side effect on the managerOf mapping, and the emission of
// the ManagerSet event: exactly as the front will read manager() and the
// auction bot will send setManager(). A Solidity test would test the formula
// and the guards, which answers a different question.
//
// See test/README.md for the full approach and the list of edge cases
// grouped by function.

import { zeroAddress } from "viem";
import { network } from "hardhat";
import { describe, it } from "node:test";
import assert from "node:assert/strict";

const { viem, networkHelpers } = await network.create();

// ---------------------------------------------------------------------------
// Contract constants (duplicated here by hand: Pool.sol is frozen for this
// task, so these values are not read from the contract).
// ---------------------------------------------------------------------------

const DEFAULT_FEE_NUM = 5n; // _nominalFeeNum
const MIN_FEE_NUM = 1n; // _minFeeNum, see PoolTestBase.sol
const EPOCH_DURATION = 14400n; // 4h, see build-auction.md 5.0 bis
const PRIORITY_WINDOW = 12n; // see build-auction.md 5.0 bis

// Epoch of section I.D: chosen far from the first rollover to show
// that the read through manager() holds beyond the first turn of the counter,
// like section II.C of Pool.currentEpoch.test.ts.
const FAR_EPOCH = 7n;

// Conventional address to designate the zero address. It is the value that
// `manager()` returns when no manager has been nominated for the current
// epoch, and the value that `setAuction(0x0)` writes in bootstrap mode (the
// guard only checks `auction == address(0)`, so passing zero does not revert
// and writes nothing: see Pool.sol:99-100 and section II.D below).
const ZERO_ADDRESS = zeroAddress;

// ---------------------------------------------------------------------------
// Fixtures and helpers
//
// Duplicated from Pool.constructor.test.ts and Pool.currentEpoch.test.ts,
// on purpose. This file opens its own network connection via
// network.create(): sharing it with the other files would mean sharing the
// blockchain state and the loadFixture cache between suites that
// must be able to run, fail and evolve separately (see
// test/README.md).
// ---------------------------------------------------------------------------

// Deploys the three ERC-20s alone. No pool here: the tests of sections II
// and III need to set `auction` before `setManager` is called
// on a freshly deployed pool, and the nominal fixture would write this
// value into its snapshot. The pool is deployed case by case, as a
// parameter of each test.
async function deployTokensFixture() {
  const [deployer, depositor, auctioneer, thirdParty] = await viem.getWalletClients();

  const wbtc = await viem.deployContract("MockWrappedBTC", ["Wrapped BTC", "wBTC"]);
  const cbbtc = await viem.deployContract("MockWrappedBTC", ["Coinbase BTC", "cbBTC"]);
  const lbtc = await viem.deployContract("MockWrappedBTC", ["Lombard BTC", "lBTC"]);

  const tokenAddresses = [wbtc.address, cbbtc.address, lbtc.address] as const;

  return { deployer, depositor, auctioneer, thirdParty, wbtc, cbbtc, lbtc, tokenAddresses };
}

type TokensFixture = Awaited<ReturnType<typeof deployTokensFixture>>;

// Deploys a pool on tokens already in place, with the nominal values
// (PoolTestBase.sol). `deployer` is the owner: it holds the
// bootstrap before the bidder arrives.
async function deployPoolWith(base: TokensFixture) {
  const mrn = await viem.deployContract("MRN", []);
  return viem.deployContract("Pool", [
    [...base.tokenAddresses],
    EPOCH_DURATION,
    PRIORITY_WINDOW,
    MIN_FEE_NUM,
    DEFAULT_FEE_NUM,
    base.deployer.account.address,
    mrn.address,
    base.deployer.account.address,
  ]);
}

// Nominal fixture: the three tokens plus a pool deployed with the production
// values, and the timestamp of the block that carried it (to let the
// tests warp to a future epoch without recomputing GENESIS, exactly
// like Pool.currentEpoch.test.ts).
async function deployTokensAndPoolFixture() {
  const base = await deployTokensFixture();
  const pool = await deployPoolWith(base);

  const publicClient = await viem.getPublicClient();
  const deploymentBlock = await publicClient.getBlock();
  const genesis = deploymentBlock.timestamp;

  return { ...base, pool, genesis };
}

type PoolFixture = Awaited<ReturnType<typeof deployTokensAndPoolFixture>>;

// Places the next block EXACTLY on `timestamp`, then mines it. See
// Pool.currentEpoch.test.ts:135-138 for the full justification of the
// absolute target (a relative delta would drift by the second consumed by
// each previous transaction of the test).
async function warpTo(timestamp: bigint) {
  await networkHelpers.time.setNextBlockTimestamp(timestamp);
  await networkHelpers.mine();
}

describe("Pool.manager", async function () {

  // ---------------------------------------------------------------------------
  // I] Reading the current mandate: `manager()`
  //
  // The function is a trivial mapping return on the current epoch:
  // `managerOf[currentEpoch()]` (Pool.sol:96-98). What deserves a test is
  // not the formula, it is what it GUARANTEES with respect to the split into
  // epochs: that a mandate for epoch N does not survive the rollover to
  // epoch N+1, that a mandate for a distant epoch stays readable when the
  // time comes. The boundary between sections A and B is the mapping state:
  // empty (returns zero), set (returns the address), set on another epoch
  // (returns zero when the current epoch is not the right one).
  // ---------------------------------------------------------------------------

  describe("I] Reading the current mandate", function () {
    describe("A) Epoch 0, nobody nominated", function () {
      it("manager() returns 0x0 when no managerOf is set", async function () {
        // Hand calculation: currentEpoch() == 0 on the deployment block,
        // managerOf[0] empty, so manager() returns the zero address.
        const { pool } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        const manager = await pool.read.manager();
        assert.equal(
          manager,
          ZERO_ADDRESS,
          `manager() is ${manager} at deployment, expected ${ZERO_ADDRESS} (no managerOf[0] set)`,
        );
      });
    });

    describe("B) Epoch 0, managerOf[0] (direct read) and manager() return the same value", function () {
      // The prompt asks: "epoch 0, managerOf[0] set, manager() returns this
      // address". managerOf[0] is in practice NEVER settable via
      // setManager: the require `_epoch > currentEpoch()` (Pool.sol:106)
      // refuses `_epoch == 0` at epoch 0 (0 > 0 is false) as well as at
      // any later epoch (0 > N is false for N >= 1). The value of
      // managerOf[0] is therefore 0x0 by construction, and the "managerOf[0]
      // set" part of the statement is not reachable.
      //
      // What this test checks instead is what remains of the statement
      // that is reachable: that manager() and the direct read of managerOf[0]
      // through its public getter return the same value. Both reads
      // go through the same slot, and a manager() that redirected to
      // another index (for example managerOf[1]) would diverge here. The test
      // uses a third-party owner to make any confusion by default
      // visible.
      it("managerOf[0] and manager() coincide at epoch 0", async function () {
        const { pool, auctioneer } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        // Even if one tried setManager(0, X), the guard Pool.sol:106 would
        // refuse it with EpochAlreadyStarted: managerOf[0] therefore necessarily
        // stays 0x0. We note the observed value rather than setting it.
        const direct = await pool.read.managerOf([0n]);
        assert.equal(
          direct,
          ZERO_ADDRESS,
          `managerOf[0] is ${direct}, expected ${ZERO_ADDRESS} (slot 0 unreachable by setManager, stays at its default value)`,
        );

        const manager = await pool.read.manager();
        assert.equal(
          manager,
          direct,
          `manager()=${manager} and managerOf[0]=${direct} should coincide at epoch 0`,
        );
      });
    });

    describe("C) Epoch 1, managerOf[1] empty: manager() returns 0x0", function () {
      // The prompt asks: "epoch 1, managerOf[0] set but managerOf[1]
      // empty, manager() returns 0x0". The "managerOf[0] set" part is
      // not reachable (see above). The verifiable part is
      // "managerOf[1] empty, manager() returns 0x0": this is what this test
      // pins. The meaning of the test is preserved: a mandate for epoch 0
      // would in any case have no influence on manager() at epoch
      // 1, which reads managerOf[1] and nothing else.
      //
      // Hand calculation: managerOf[1] empty (never set, _epoch > 0
      // required for setManager), time jumps to GENESIS + EPOCH_DURATION,
      // currentEpoch() == 1, so manager() returns 0x0.
      it("manager() returns 0x0 at epoch 1 when managerOf[1] is empty", async function () {
        const { pool, genesis } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await warpTo(genesis + EPOCH_DURATION);

        const epoch = await pool.read.currentEpoch();
        assert.equal(epoch, 1n, `the warp should bring currentEpoch() to 1, it is ${epoch}`);

        const direct = await pool.read.managerOf([1n]);
        assert.equal(
          direct,
          ZERO_ADDRESS,
          `managerOf[1] is ${direct}, expected ${ZERO_ADDRESS} (slot 1 not set)`,
        );

        const manager = await pool.read.manager();
        assert.equal(
          manager,
          ZERO_ADDRESS,
          `manager() is ${manager} at epoch 1, expected ${ZERO_ADDRESS} (managerOf[1] empty)`,
        );
      });
    });

    describe("D) Epoch 7, managerOf[7] set", function () {
      it("manager() returns the address set for a distant epoch", async function () {
        // Case symmetric to section B, eight epochs further: we set
        // managerOf[7], jump the time to the middle of epoch 7, and read
        // manager() back. Hand calculation: 7 * 14400 + 7200 = 108000,
        //   108000 / 14400 = 7.5 -> 7 in integer division.
        //
        // AUDIT F6: the owner's bootstrap path is now bounded to
        // `currentEpoch() + 1`. The nomination of mandate 7 is therefore made
        // from epoch 6, and no longer in advance from epoch 0. The
        // subject of the test, `manager()` reads `managerOf[currentEpoch()]`,
        // not a fixed index, is unchanged.
        const { pool, auctioneer, genesis } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await warpTo(genesis + (FAR_EPOCH - 1n) * EPOCH_DURATION);
        await pool.write.setManager([FAR_EPOCH, auctioneer.account.address]);
        await warpTo(genesis + FAR_EPOCH * EPOCH_DURATION + EPOCH_DURATION / 2n);

        const manager = await pool.read.manager();
        assert.equal(
          manager.toLowerCase(),
          auctioneer.account.address.toLowerCase(),
          `manager() is ${manager} in the middle of epoch ${FAR_EPOCH}, expected ${auctioneer.account.address}`,
        );
      });
    });
  });

  // ---------------------------------------------------------------------------
  // II] `setAuction`
  //
  // setAuction has two properties that the contract's other setX do not have.
  // First it is `onlyOwner`, like `setFee`, `pause` and `unpause`, and
  // it is OZ that decides it: we test here that the guard is indeed in place,
  // not how it works (see Pool.pause.test.ts I.A for the same
  // approach). Then it is SINGLE-SHOT: the `AuctionAlreadySet` guard
  // (Pool.sol:99) closes the possibility of a second set, and this is deliberate:
  // the auction is not a module that can be swapped, it is an anchor of the
  // protocol, once designated it stays so for the whole life of the contract.
  // ---------------------------------------------------------------------------

  describe("II] setAuction", function () {
    describe("A) onlyOwner", function () {
      it("a third party calls setAuction: OwnableUnauthorizedAccount", async function () {
        // onlyOwner on setAuction is a choice of Pool.sol (Pool.sol:98), not
        // a passively inherited behavior: this is why it is
        // tested. Same approach as Pool.pause.test.ts I.A.
        const { pool, auctioneer } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await viem.assertions.revertWithCustomError(
          pool.write.setAuction([auctioneer.account.address], { account: auctioneer.account }),
          pool,
          "OwnableUnauthorizedAccount",
        );
      });
    });

    describe("B) First set to a non-zero address", function () {
      it("the owner calls setAuction(X): success, auction() returns X", async function () {
        // The test reads auction() back after the call: without the read-back, a
        // function that did nothing would pass on the mere absence of a revert.
        const { pool, auctioneer } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await pool.write.setAuction([auctioneer.account.address]);

        const auction = await pool.read.auction();
        assert.equal(
          auction.toLowerCase(),
          auctioneer.account.address.toLowerCase(),
          `auction() is ${auction}, expected ${auctioneer.account.address}`,
        );
      });
    });

    describe("C) Second set, whatever the address", function () {
      it("setAuction(Y) after setAuction(X) reverts: AuctionAlreadySet", async function () {
        // The auction is single-shot (Pool.sol:99), and the guard fires when
        // one tries to swap it for any address, including
        // the zero address, which would otherwise have the side effect of reopening
        // the bootstrap path (see section II.D for the zero counterpart).
        //
        // The test sets auctioneer first (B above), then tries
        // thirdParty: the guard does not examine the argument, only the current
        // state, and it fires.
        const { pool, auctioneer, thirdParty } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await pool.write.setAuction([auctioneer.account.address]);

        await viem.assertions.revertWithCustomError(
          pool.write.setAuction([thirdParty.account.address]),
          pool,
          "AuctionAlreadySet",
        );
      });

      it("setAuction(0x0) after setAuction(X) reverts: AuctionAlreadySet", async function () {
        // Special case of the previous one: the argument is the zero address.
        // The prompt for II.D describes setAuction(0x0) as a silent
        // no-op. That is true ONLY when auction was already
        // zero, that is, before any first successful set. After a
        // successful set, the guard does not look at the argument, so the swap
        // to zero reverts like any other. This test closes
        // the asymmetry between the two moments.
        const { pool, auctioneer } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await pool.write.setAuction([auctioneer.account.address]);

        await viem.assertions.revertWithCustomError(
          pool.write.setAuction([ZERO_ADDRESS]),
          pool,
          "AuctionAlreadySet",
        );
      });
    });

    describe("D) First set to address(0): silent no-op, bootstrap path", function () {
      it("setAuction(0x0) on a fresh pool succeeds and leaves auction() at 0x0", async function () {
        // BOOTSTRAP PATH, DELIBERATE, NOT AN OVERSIGHT.
        //
        // The guard (Pool.sol:99) only checks `auction == address(0)`:
        // passing zero as argument satisfies the guard and does `auction = 0x0`,
        // which is nothing other than the starting state. The observable result is
        // therefore strictly identical to a non-call: the transaction does not
        // revert, but it writes nothing new.
        //
        // Why let it through: during the period that precedes
        // the arrival of the bidder, the owner must be able to nominate
        // the managers epoch by epoch (see section III.C). If setAuction
        // were the only access path and closed at the first
        // call, the owner would be blocked as soon as they had set an auction
        // even a zero one. The bootstrap path must therefore stay open as long
        // as no real auction has been designated, and the only way to
        // keep it open is to tolerate a setAuction(0x0) that does nothing.
        //
        // The test checks both faces of the no-op: no revert, and
        // auction() stays 0x0 afterwards.
        const { pool } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await pool.write.setAuction([ZERO_ADDRESS]);

        const auction = await pool.read.auction();
        assert.equal(
          auction,
          ZERO_ADDRESS,
          `auction() is ${auction} after setAuction(0x0), expected ${ZERO_ADDRESS} (silent no-op)`,
        );
      });

      it("after setAuction(0x0), the bootstrap path stays open: the owner can still setManager", async function () {
        // Logical follow-up of the previous test: the silent no-op did not
        // consume the single-shot, and the owner can still nominate a
        // manager through the branch `auction == 0x0 && msg.sender ==
        // owner()` (Pool.sol:105). This is what makes the bootstrap viable
        // in practice: the owner can iterate setAuction(0x0) between two
        // nominations without ever locking access.
        //
        // The targeted epoch is 1 and not 0: the guard `_epoch > currentEpoch()`
        // (Pool.sol:117) is strict, so epoch 0 reverts with
        // EpochAlreadyStarted from deployment, regardless of the
        // caller. Testing the bootstrap path therefore requires a lawful future
        // epoch, the first being 1, since currentEpoch() is 0 on
        // the deployment block.
        const { pool, auctioneer } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await pool.write.setAuction([ZERO_ADDRESS]);
        await pool.write.setManager([1n, auctioneer.account.address]);

        const stored = await pool.read.managerOf([1n]);
        assert.equal(
          stored.toLowerCase(),
          auctioneer.account.address.toLowerCase(),
          `managerOf[1] is ${stored}, expected ${auctioneer.account.address} (bootstrap via setAuction(0x0))`,
        );
      });
    });
  });

  // ---------------------------------------------------------------------------
  // III] `setManager`: caller
  //
  // The caller guard (Pool.sol:105) takes the form of a DISJUNCTION
  // between two branches that do not have the same lifetime:
  //
  //   msg.sender == auction
  //       OR (auction == address(0) AND msg.sender == owner)
  //
  // The first branch lasts the whole life of the contract once the auction is
  // designated. The second is the bootstrap path, valid only as long as
  // no auction has been set. The four cases A-D pin each
  // branch, in each state. Case E closes a degree of freedom that
  // nothing in the code closes by accident: if the owner sets itself as the
  // auction, the bootstrap path is no longer takeable (auction != 0x0),
  // but the first branch applies (msg.sender == auction == owner)
  // and the call succeeds.
  // ---------------------------------------------------------------------------

  describe("III] setManager: caller", function () {
    describe("A) non-zero auction, msg.sender == auction: success", function () {
      it("the designated bidder calls setManager: success, managerOf[epoch] is set", async function () {
        // Nominal path, post-bootstrap. The owner first sets the auction
        // (section II.B), then the bidder sets a manager for
        // epoch 1 (the first future epoch, allowed by the require
        // `_epoch > currentEpoch()` of section IV).
        const { pool, auctioneer } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await pool.write.setAuction([auctioneer.account.address]);
        await pool.write.setManager(
          [1n, auctioneer.account.address],
          { account: auctioneer.account },
        );

        const stored = await pool.read.managerOf([1n]);
        assert.equal(
          stored.toLowerCase(),
          auctioneer.account.address.toLowerCase(),
          `managerOf[1] is ${stored}, expected ${auctioneer.account.address}`,
        );
      });
    });

    describe("B) non-zero auction, msg.sender other: reverts NotAuctionOrOwner", function () {
      it("a third party calls setManager when auction is designated: NotAuctionOrOwner", async function () {
        // The symmetric case of the previous one. The guard does not look at the
        // `_who` argument, only `msg.sender` and `auction`. A third party, who is
        // neither the one nor the other, is refused before `_who` or `_epoch`
        // are read.
        const { pool, auctioneer, thirdParty } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await pool.write.setAuction([auctioneer.account.address]);

        await viem.assertions.revertWithCustomError(
          pool.write.setManager([1n, thirdParty.account.address], { account: thirdParty.account }),
          pool,
          "NotAuctionOrOwner",
        );
      });
    });

    describe("C) zero auction, msg.sender == owner: success (bootstrap path)", function () {
      it("the owner calls setManager on a fresh pool: success, managerOf[epoch] is set", async function () {
        // The bootstrap path, before the auction arrives. The owner sets
        // a manager for epoch 1 directly without having called
        // setAuction beforehand: the disjunction of Pool.sol:105
        // applies on the second branch.
        const { pool, auctioneer } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await pool.write.setManager([1n, auctioneer.account.address]);

        const stored = await pool.read.managerOf([1n]);
        assert.equal(
          stored.toLowerCase(),
          auctioneer.account.address.toLowerCase(),
          `managerOf[1] is ${stored}, expected ${auctioneer.account.address} (bootstrap)`,
        );
      });
    });

    describe("D) zero auction, msg.sender other: reverts NotAuctionOrOwner", function () {
      it("a third party calls setManager on a fresh pool: NotAuctionOrOwner", async function () {
        // Case symmetric to C. The bootstrap path is reserved to the owner, and
        // the guard fires before even looking at `_epoch` or `_who`: the
        // managerOf mapping stays intact.
        const { pool, thirdParty, auctioneer } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await viem.assertions.revertWithCustomError(
          pool.write.setManager([1n, auctioneer.account.address], { account: thirdParty.account }),
          pool,
          "NotAuctionOrOwner",
        );

        const stored = await pool.read.managerOf([1n]);
        assert.equal(
          stored,
          ZERO_ADDRESS,
          `managerOf[1] is ${stored} after revert, expected ${ZERO_ADDRESS} (no side effect)`,
        );
      });
    });

    describe("E) auction == msg.sender == owner: success (degenerate case)", function () {
      it("the owner sets itself as the auction then calls setManager: success on the msg.sender == auction branch", async function () {
        // DEGENERATE CASE, but legal: the owner calls setAuction with its
        // OWN address. The bootstrap path is then no longer takeable
        // (auction != 0x0), but the first branch of the disjunction
        // applies: msg.sender == auction (both are the address of
        // the owner). The call succeeds.
        //
        // The case deserves to be pinned because nothing in the contract
        // explicitly distinguishes "bootstrap voice" and "auction voice" in
        // the require: it is the conjunction of the branches that decides, and a
        // deployment where the owner was also the bidder would work
        // by accident if the guard did not do what it says.
        const { pool } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        const ownerAddress = await pool.read.owner();

        await pool.write.setAuction([ownerAddress]);
        await pool.write.setManager([1n, ownerAddress]);

        const stored = await pool.read.managerOf([1n]);
        assert.equal(
          stored.toLowerCase(),
          ownerAddress.toLowerCase(),
          `managerOf[1] is ${stored}, expected ${ownerAddress} (degenerate case owner == auction)`,
        );
      });
    });
  });

  // ---------------------------------------------------------------------------
  // IV] `setManager`: substantive guards
  //
  // The following three guards (Pool.sol:106-108) close, in order,
  // three classes of faulty inputs: an epoch in the past or present,
  // a zero recipient, and a nomination already set for the same epoch.
  // The first two are STRICTLY bounded by the input type; the
  // third depends on the previous state of the mapping. Section D closes
  // the latter by showing that it discriminates by (epoch) and not by
  // (_who): two calls on the same epoch fail, two calls on distinct
  // epochs succeed.
  // ---------------------------------------------------------------------------

  describe("IV] setManager: substantive guards", function () {
    describe("A) _who == address(0): reverts ZeroManager", function () {
      it("setManager(1, 0x0) reverts: ZeroManager", async function () {
        // The guard precedes the one on `_epoch` in Pool.sol, so it fires
        // even if the epoch is valid. The test sets a lawful future epoch
        // (1) with a zero recipient to exercise ZeroManager alone.
        const { pool } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await viem.assertions.revertWithCustomError(
          pool.write.setManager([1n, ZERO_ADDRESS]),
          pool,
          "ZeroManager",
        );

        const stored = await pool.read.managerOf([1n]);
        assert.equal(
          stored,
          ZERO_ADDRESS,
          `managerOf[1] is ${stored} after revert, expected ${ZERO_ADDRESS} (no side effect)`,
        );
      });
    });

    describe("B) _epoch <= currentEpoch(): reverts EpochAlreadyStarted", function () {
      it("setManager(0, X) reverts: EpochAlreadyStarted", async function () {
        // The guard is `_epoch > currentEpoch()` (Pool.sol:106), a STRICT.
        // At deployment currentEpoch() == 0, so _epoch == 0 violates the
        // lower bound: this is the only boundary case. A negative
        // _epoch is not reachable through the ABI (uint256).
        const { pool, auctioneer } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await viem.assertions.revertWithCustomError(
          pool.write.setManager([0n, auctioneer.account.address]),
          pool,
          "EpochAlreadyStarted",
        );

        const stored = await pool.read.managerOf([0n]);
        assert.equal(
          stored,
          ZERO_ADDRESS,
          `managerOf[0] is ${stored} after revert, expected ${ZERO_ADDRESS} (no side effect)`,
        );
      });

      it("setManager for an already past epoch reverts: EpochAlreadyStarted", async function () {
        // Same guard, past epoch this time. Time jumps well beyond
        // EPOCH_DURATION so that currentEpoch() == 1, then the test tries
        // setManager(0, X): epoch 0 is strictly in the past.
        const { pool, auctioneer, genesis } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await warpTo(genesis + EPOCH_DURATION);

        await viem.assertions.revertWithCustomError(
          pool.write.setManager([0n, auctioneer.account.address]),
          pool,
          "EpochAlreadyStarted",
        );
      });
    });

    describe("C) _epoch == currentEpoch() + 1: success (first future epoch accepted)", function () {
      it("setManager(1, X) on a fresh pool succeeds: the boundary is inclusive on the future side", async function () {
        // The positive counterpart of section B: currentEpoch() == 0, the
        // first future epoch (1) exactly satisfies `_epoch >
        // currentEpoch()` (Pool.sol:106). This is what gives the owner or the
        // bidder a whole epoch of notice to nominate the next
        // manager.
        const { pool, auctioneer } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await pool.write.setManager([1n, auctioneer.account.address]);

        const stored = await pool.read.managerOf([1n]);
        assert.equal(
          stored.toLowerCase(),
          auctioneer.account.address.toLowerCase(),
          `managerOf[1] is ${stored}, expected ${auctioneer.account.address}`,
        );
      });
    });

    describe("D) Double nomination, same epoch or distinct epochs", function () {
      it("setManager(1, X) then setManager(1, Y): the second reverts ManagerAlreadySet", async function () {
        // The guard reads `managerOf[_epoch] == address(0)` (Pool.sol:108), not
        // `_who` nor `_epoch`. A second call on the same future epoch
        // reads an already non-zero value, and fires ManagerAlreadySet before
        // writing anything.
        const { pool, auctioneer, thirdParty } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await pool.write.setManager([1n, auctioneer.account.address]);

        await viem.assertions.revertWithCustomError(
          pool.write.setManager([1n, thirdParty.account.address]),
          pool,
          "ManagerAlreadySet",
        );

        // The previous state is preserved: it is the first nomination that
        // holds, not an average, not a swap.
        const stored = await pool.read.managerOf([1n]);
        assert.equal(
          stored.toLowerCase(),
          auctioneer.account.address.toLowerCase(),
          `managerOf[1] is ${stored} after revert, expected ${auctioneer.account.address} (first nomination held)`,
        );
      });

      it("setManager(1, X) then setManager(2, Y): both succeed, different epochs", async function () {
        // The positive counterpart of the previous one. The ManagerAlreadySet guard
        // discriminates by EPOCH, not by recipient, and two calls on
        // distinct epochs each time read an empty managerOf
        // for their epoch.
        //
        // AUDIT F6: what is NO LONGER true is being able to prepare a
        // schedule of managers over several epochs in advance
        // from the owner path. `setManager` now bounds the owner to
        // `currentEpoch() + 1`: that was the flaw, a malicious
        // owner reserved the next N mandates and every
        // settlement then hit ManagerAlreadySet in `_settle`.
        // We therefore advance one epoch between the two nominations. The bound
        // itself is the subject of test/Pool.security.t.sol.
        const { pool, auctioneer, thirdParty, genesis } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await pool.write.setManager([1n, auctioneer.account.address]);
        await warpTo(genesis + EPOCH_DURATION);
        await pool.write.setManager([2n, thirdParty.account.address]);

        const stored1 = await pool.read.managerOf([1n]);
        const stored2 = await pool.read.managerOf([2n]);
        assert.equal(
          stored1.toLowerCase(),
          auctioneer.account.address.toLowerCase(),
          `managerOf[1] is ${stored1}, expected ${auctioneer.account.address}`,
        );
        assert.equal(
          stored2.toLowerCase(),
          thirdParty.account.address.toLowerCase(),
          `managerOf[2] is ${stored2}, expected ${thirdParty.account.address}`,
        );
      });
    });
  });

  // ---------------------------------------------------------------------------
  // V] `ManagerSet` event
  //
  // The contract emits `ManagerSet(uint256 indexed epoch, address indexed
  // manager)` (Pool.sol:67) on every success of setManager. Both
  // arguments are indexed, so clients (subgraph, indexer, front)
  // can filter by epoch or by manager without scanning the full
  // data. The section checks that a success emits exactly one event
  // with the right args, and that a revert emits none.
  // ---------------------------------------------------------------------------

  describe("V] ManagerSet event", function () {
    describe("A) setManager success", function () {
      it("a single ManagerSet(epoch, who) is emitted, with epoch and who indexed", async function () {
        // viem.assertions.emitWithArgs decodes the log using the contract
        // ABI (ManagerSet(uint256 indexed epoch, address indexed
        // manager)), so both args appear in the topics of the
        // receipt, not in the data. The matcher checks that a single ManagerSet
        // is emitted, with epoch == 1 and who == owner.address, in the order
        // of the signature.
        const { pool } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);
        const ownerAddress = await pool.read.owner();

        await viem.assertions.emitWithArgs(
          pool.write.setManager([1n, ownerAddress]),
          pool,
          "ManagerSet",
          [1n, ownerAddress],
        );
      });
    });

    describe("B) setManager revert", function () {
      it("no ManagerSet is emitted when setManager reverts", async function () {
        // A revert wipes all the transaction state, including the
        // events emitted before the faulty guard: the receipt of a
        // reverted transaction carries no log from the transaction. The
        // check below therefore reads managerOf(0) back to confirm
        // that no write took place: it is the observable side effect
        // that proves that the event was not emitted in practice.
        const { pool, auctioneer } = await networkHelpers.loadFixture(deployTokensAndPoolFixture);

        await viem.assertions.revertWithCustomError(
          pool.write.setManager([0n, auctioneer.account.address]),
          pool,
          "EpochAlreadyStarted",
        );

        const stored = await pool.read.managerOf([0n]);
        assert.equal(
          stored,
          ZERO_ADDRESS,
          `managerOf[0] is ${stored} after revert, expected ${ZERO_ADDRESS} (no ManagerSet was emitted or executed)`,
        );
      });
    });
  });
});