// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.36;

import {Test} from "forge-std/Test.sol";
import {PoolTestBase} from "./PoolTestBase.sol";
import {Pool} from "../contracts/Pool.sol";

// Solidity layer of setFee, and the only one that answers "for ANY
// input".
//
// setFee (Pool.sol:152-175) is a function with four guards and three
// implicit parameters: WHO calls, WHEN they call, and WITH WHAT. The
// TypeScript layer (test/Pool.setFee.test.ts) pins chosen points on each of
// these three axes (the nominal manager, the exact second of the boundary,
// the two ends of the band) because it queries the real journey. It cannot
// sweep a domain: each draw there would cost a transaction and an RPC
// round trip.
//
// This file sweeps. Five axes, one per contract, and each states an
// EQUIVALENCE rather than an example:
//
//   I]   the band accepts everything inside it, exactly;
//   II]  it rejects everything outside it, on both sides;
//   III] the access guard rejects every address that is not the manager
//        of the current mandate;
//   IV]  the window lets a call through if and only if the offset in the epoch is
//        strictly below PRIORITY_WINDOW;
//   V]   the whole mechanism depends on no particular epoch.
//
// The empty-domain trap is handled explicitly throughout: a fuzz whose
// `bound` produces an empty interval goes green without exercising anything. Below
// MIN_FEE_NUM there is only one value (zero, MIN_FEE_NUM being 1 on
// this fixture), so that case is written WITHOUT fuzz, hardcoded: see section
// II.
//
// See test/README.md for the full approach and the list of edge cases
// grouped by function.

abstract contract SetFeeTestBase is Test, PoolTestBase {

  //   The manager of the mandates in this file. A fixed address, distinct
  // from address(this): the test contract is the pool's owner, and mixing the
  // two roles would make the access guard pass for the wrong reason.
  address internal constant MANAGER = address(uint160(0xA11CE));

  //   The first epoch a manager can receive. setManager requires
  // `_epoch > currentEpoch()` (Pool.sol:129) and currentEpoch() is 0 out of
  // setUp: 1 is therefore the smallest assignable mandate, and epoch 0 will
  // never have one.
  uint256 internal constant FIRST_MANDATE = 1;

  //   Sets block.timestamp to `offset` seconds after the start of `epoch`. This is the
  // only way to target the priority window without drift: it is twelve
  // seconds long, and a relative jump would accumulate the seconds consumed
  // by the previous calls.
  function _warpTo(uint256 epoch, uint256 offset) internal {
    vm.warp(pool.GENESIS() + epoch * pool.EPOCH_DURATION() + offset);
  }

  //   The manager's cap, derived as the contract derives it
  // (Pool.sol:166): MAX_FEE_NUM / UNBALANCE_FACTOR, i.e. 25 on this
  // fixture. Never MAX_FEE_NUM, which is the cap on what a TAKER can
  // pay, not on what a manager can write.
  function _maxManagerFeeNum() internal view returns (uint256) {
    return pool.MAX_FEE_NUM() / pool.UNBALANCE_FACTOR();
  }

  //   The band error, with its two arguments, as the contract builds it.
  // Recomposed here from the getters rather than hardcoded: what is checked
  // is that setFee announces ITS bounds, not that 1 and 25 are the right
  // values: that is the constructor's subject.
  function _feeOutOfBand() internal view returns (bytes memory) {
    return abi.encodeWithSelector(
      Pool.FeeOutOfBand.selector,
      pool.MIN_FEE_NUM(),
      _maxManagerFeeNum()
    );
  }
}

// ---------------------------------------------------------------------------
// I] Every value INSIDE the band is accepted, and stored as is
//
// The assertion targets feeNum() read back, never the mere absence of a revert:
// a function with an empty body would pass without the read-back.
// ---------------------------------------------------------------------------

contract SetFeeInBandFuzzTest is SetFeeTestBase {

  function setUp() public override {
    super.setUp();
    pool.setManager(FIRST_MANDATE, MANAGER);
    _warpTo(FIRST_MANDATE, 0);
  }

  function test_FuzzAnyFeeInsideTheBandIsWrittenVerbatim(uint256 rawFeeNum) public {
    // The domain is [MIN_FEE_NUM, MAX_FEE_NUM / UNBALANCE_FACTOR] = [1, 25],
    // twenty-five values: non-empty, and bounded on BOTH sides by what the
    // contract computes, not by copied constants.
    uint256 feeNum = bound(rawFeeNum, pool.MIN_FEE_NUM(), _maxManagerFeeNum());

    vm.prank(MANAGER);
    pool.setFee(feeNum);

    assertEq(
      uint256(pool.feeNum()),
      feeNum,
      "every value in the band must be written as is by setFee"
    );
  }

  function test_FuzzAnyFeeInsideTheBandStampsTheCurrentEpoch(uint256 rawFeeNum) public {
    // The twin of the previous one on the other half of the shared slot. Without it, a
    // setFee that wrote feeNum but forgot lastSetFeeEpoch would pass the
    // test above, and the stored fee would be invisible to feeInForce().
    uint256 feeNum = bound(rawFeeNum, pool.MIN_FEE_NUM(), _maxManagerFeeNum());

    vm.prank(MANAGER);
    pool.setFee(feeNum);

    assertEq(
      uint256(pool.lastSetFeeEpoch()),
      pool.currentEpoch(),
      "setFee must stamp the current epoch, whatever the value set"
    );
  }
}

// ---------------------------------------------------------------------------
// II] Every value OUTSIDE the band is rejected, on both sides
//
// The two sides are not treated the same way, and that is this contract's
// methodological point. Above the cap the domain is huge
// (26 .. type(uint256).max) and calls for fuzz. Below MIN_FEE_NUM it
// contains only ONE value, zero, MIN_FEE_NUM being 1 on this fixture:
// a `bound(x, 0, MIN_FEE_NUM - 1)` there would be a facade fuzz that would
// always draw the same number, and a `bound` on a fixture where MIN_FEE_NUM
// were 0 would produce an EMPTY interval, hence a green test that exercises
// nothing. The case is therefore hardcoded.
// ---------------------------------------------------------------------------

contract SetFeeOutOfBandFuzzTest is SetFeeTestBase {

  function setUp() public override {
    super.setUp();
    pool.setManager(FIRST_MANDATE, MANAGER);
    _warpTo(FIRST_MANDATE, 0);
  }

  function test_FuzzAnyFeeAboveTheManagerCeilingReverts(uint256 rawFeeNum) public {
    // Wide and deliberately absurd upper bound: the type's ceiling. The
    // guard at Pool.sol:167 compares without intermediate arithmetic, so nothing
    // overflows before it, and a draw at type(uint256).max must exit
    // through the same door as a draw at 26.
    uint256 feeNum = bound(rawFeeNum, _maxManagerFeeNum() + 1, type(uint256).max);

    vm.expectRevert(_feeOutOfBand());
    vm.prank(MANAGER);
    pool.setFee(feeNum);
  }

  function test_MaxFeeNumItselfIsAboveTheManagerCeilingAndReverts() public {
    // THE case of this contract. MAX_FEE_NUM (50) is the cap on what a
    // taker can pay, and it is DOUBLE the cap a manager
    // can write. A setFee that bounded on MAX_FEE_NUM instead of
    // MAX_FEE_NUM / UNBALANCE_FACTOR would pass every other test in this
    // file: the fuzz above would catch it, but only on some
    // of the draws. Here the value is set explicitly, and it is the one a careless
    // reading of the contract would let through.
    //
    // The getter is read BEFORE arming expectRevert: the cheatcode applies to the
    // NEXT call, and a `pool.setFee(pool.MAX_FEE_NUM())` would make it apply
    // to the getter's staticcall, which does not revert. The test would then fail
    // without ever having called setFee.
    uint256 takerCeiling = pool.MAX_FEE_NUM();

    vm.expectRevert(_feeOutOfBand());
    vm.prank(MANAGER);
    pool.setFee(takerCeiling);
  }

  function test_ZeroIsBelowTheMinimumAndReverts() public {
    // The only member of the "below MIN_FEE_NUM" domain on this fixture, hence
    // the absence of fuzz (see the contract header). It closes the lower bound of
    // the band: a zero-fee pool is a CONSTRUCTOR choice
    // (Pool.constructor.test.ts IV.A), never a manager decision.
    // Setup guard, not a test assertion: if the
    // fixture ever set MIN_FEE_NUM to 0, this test would become a test of the
    // valid LOWER band, and it is better that it fails outright here.
    require(pool.MIN_FEE_NUM() == 1, "fixture: MIN_FEE_NUM must equal 1");

    vm.expectRevert(_feeOutOfBand());
    vm.prank(MANAGER);
    pool.setFee(0);
  }

  function test_FuzzAnOutOfBandCallLeavesFeeNumUntouched(uint256 rawFeeNum) public {
    // The revert says nothing about the state: the read-back does. It
    // matters above all for the shared slot, where a partial write before the
    // guard would be invisible otherwise.
    uint256 feeNum = bound(rawFeeNum, _maxManagerFeeNum() + 1, type(uint256).max);

    vm.expectRevert(_feeOutOfBand());
    vm.prank(MANAGER);
    pool.setFee(feeNum);

    assertEq(
      uint256(pool.feeNum()),
      pool.NOMINAL_FEE_NUM(),
      "an out-of-band setFee must write nothing: feeNum stays the constructor's"
    );
  }
}

// ---------------------------------------------------------------------------
// III] Only the address of the current mandate's manager passes
//
// The access guard (Pool.sol:153) compares against manager(), i.e. against
// managerOf[currentEpoch()], and not a role stored once and for all.
// The fuzz therefore sweeps the address space, the pool's owner and the test
// contract included: neither has any privilege here, and that is the most
// counter-intuitive fact about the function.
// ---------------------------------------------------------------------------

contract SetFeeCallerFuzzTest is SetFeeTestBase {

  function setUp() public override {
    super.setUp();
    pool.setManager(FIRST_MANDATE, MANAGER);
    _warpTo(FIRST_MANDATE, 0);
  }

  function test_FuzzAnyCallerOtherThanTheCurrentManagerReverts(address caller) public {
    // Two exclusions, and only two. The manager, because it is
    // precisely the one that must pass. The cheatcode address, because
    // vm.prank refuses it and the test would fail for a reason unrelated
    // to the contract.
    vm.assume(caller != MANAGER);
    vm.assume(caller != address(vm));

    vm.expectRevert(Pool.NotManager.selector);
    vm.prank(caller);
    pool.setFee(10);
  }

  function test_FuzzAManagerOfAnotherMandateIsRefusedDuringThisOne(address otherManager) public {
    // The case that distinguishes "manager" from "manager OF THE CURRENT
    // MANDATE". The drawn address receives a real mandate, for the next epoch,
    // and calls during this one: it is indeed registered in managerOf,
    // but not at the index manager() reads. A guard that swept the
    // mapping instead of reading the current epoch would pass the previous test and
    // fail here.
    vm.assume(otherManager != MANAGER);
    vm.assume(otherManager != address(0));
    vm.assume(otherManager != address(vm));

    pool.setManager(FIRST_MANDATE + 1, otherManager);

    vm.expectRevert(Pool.NotManager.selector);
    vm.prank(otherManager);
    pool.setFee(10);
  }
}

// ---------------------------------------------------------------------------
// IV] The window lets a call through if and ONLY if the offset is below
//     PRIORITY_WINDOW
//
// The central test is an EQUIVALENCE, and that is deliberate. Two
// one-sided tests ("below the window it passes", "above it reverts") would be
// both satisfied by a window placed elsewhere, as long as no draw
// falls between the two bounds. Here the SAME draw decides the expected
// branch, so any shift of the window, in either direction,
// makes one half fail.
//
// The domain of this central test is deliberately NARROW, [0,
// 2 * PRIORITY_WINDOW], and that is the contract's methodological point. Fuzzing
// the whole epoch would give twelve favourable draws out of fourteen thousand: the
// "call passes" branch would almost never execute, and the test
// would say "it reverts everywhere" while believing itself an equivalence. A fuzz whose
// branch is reached only with negligible probability is no more
// convincing than a fuzz with an empty domain. The rest of the epoch is swept
// separately, by a one-sided test that has nothing to prove about the boundary.
// ---------------------------------------------------------------------------

contract SetFeeWindowFuzzTest is SetFeeTestBase {

  uint256 internal constant MANDATE_FEE_NUM = 17;

  function setUp() public override {
    super.setUp();
    // No nomination here, unlike the three previous contracts: the
    // second test of this section sets its mandate on a fuzzed epoch, and a
    // mandate already set on epoch 1 would make it exit with ManagerAlreadySet
    // as soon as the draw equalled 1.
  }

  function test_FuzzTheCallPassesExactlyWhenTheOffsetIsInsideTheWindow(uint256 rawOffset) public {
    // [0, 24]: twelve open offsets, thirteen closed, and the boundary in the
    // middle. Both branches are thus sampled roughly
    // equally, and every draw next to 11 or 12 really exercises the
    // `<` of Pool.sol:154.
    uint256 offset = bound(rawOffset, 0, 2 * pool.PRIORITY_WINDOW());
    pool.setManager(FIRST_MANDATE, MANAGER);
    _warpTo(FIRST_MANDATE, offset);

    if (offset < pool.PRIORITY_WINDOW()) {
      vm.prank(MANAGER);
      pool.setFee(MANDATE_FEE_NUM);

      assertEq(
        uint256(pool.feeNum()),
        MANDATE_FEE_NUM,
        "under PRIORITY_WINDOW, the call must go through and set the fee"
      );
    } else {
      vm.expectRevert(Pool.OutsidePriorityWindow.selector);
      vm.prank(MANAGER);
      pool.setFee(MANDATE_FEE_NUM);
    }
  }

  function test_FuzzAnyOffsetBeyondTheWindowRevertsForTheWholeEpoch(uint256 rawOffset) public {
    // The wide sweep, one-sided and owned as such: all the rest of
    // the epoch, from the first closed second to the last. It says nothing about
    // the boundary (the previous test holds it), but it closes off
    // the idea that a second window could reopen elsewhere in the epoch,
    // which a badly written modulo would produce.
    uint256 offset = bound(rawOffset, pool.PRIORITY_WINDOW(), pool.EPOCH_DURATION() - 1);
    pool.setManager(FIRST_MANDATE, MANAGER);
    _warpTo(FIRST_MANDATE, offset);

    vm.expectRevert(Pool.OutsidePriorityWindow.selector);
    vm.prank(MANAGER);
    pool.setFee(MANDATE_FEE_NUM);
  }

  function test_FuzzTheWindowIsMeasuredFromTheEpochStartNotFromGenesis(uint256 rawEpoch) public {
    // Corollary of the equivalence above, and it is not free: the
    // modulo of Pool.sol:154 brings the instant back to the start of the current EPOCH, not
    // to GENESIS. A guard written without the modulo (`block.timestamp - GENESIS <
    // PRIORITY_WINDOW`) would open the window only once in the life of the
    // contract, during the first twelve seconds, and would close every later
    // mandate. This test would make it fail at any non-zero epoch.
    uint256 epoch = bound(rawEpoch, 1, 1000);
    // AUDIT F6: the owner's seeding path is now bounded to
    // `currentEpoch() + 1`. We therefore move to the previous epoch
    // BEFORE nominating, instead of nominating a distant epoch from
    // epoch 0. The subject of the test is the priority window, not the
    // nomination bound: the extra warp changes nothing about what
    // it exercises.
    _warpTo(epoch - 1, 0);
    pool.setManager(epoch, MANAGER);
    _warpTo(epoch, pool.PRIORITY_WINDOW() - 1);

    vm.prank(MANAGER);
    pool.setFee(MANDATE_FEE_NUM);

    assertEq(
      uint256(pool.feeNum()),
      MANDATE_FEE_NUM,
      "the last second of the window must pass at any epoch"
    );
  }
}

// ---------------------------------------------------------------------------
// V] The mechanism depends on no particular epoch
//
// All the rest of the file works on epoch 1, the first assignable one.
// This contract checks that it is not what makes the function work: an
// arbitrary mandate holds during its epoch, and falls back to the nominal fee by itself at
// the next one, with no transaction sent between the two.
//
// The observable is feeInForce(), which is NOT re-tested here: it is tested in
// test/Pool.feeInForce.{t.sol,test.ts}. It is used for what it is:
// the only read that says what the protocol really charges.
// ---------------------------------------------------------------------------

contract SetFeeAnyEpochFuzzTest is SetFeeTestBase {

  //   A thousand epochs, about 166 days at 4 h per epoch: enough for the epoch
  // to take many distinct values, little enough to stay very far from the
  // uint32 ceiling of lastSetFeeEpoch, which is the subject of
  // test/Pool.feeInForce.t.sol VI and not of this one.
  uint256 internal constant MAX_FUZZED_EPOCH = 1000;

  //   Sets a mandate on `epoch` for MANAGER, moves there, and writes
  // `feeNum` there. The nomination happens BEFORE the warp: setManager requires an epoch
  // strictly in the future (Pool.sol:129), and setUp leaves the clock at epoch 0.
  function _runMandate(uint256 epoch, uint256 feeNum) internal {
    // AUDIT F6: the owner's seeding path is bounded to
    // `currentEpoch() + 1`. The nomination is therefore made from the
    // previous epoch, and no longer from epoch 0 for an
    // arbitrary epoch. `epoch >= FIRST_MANDATE == 1`, so `epoch - 1` does
    // not underflow.
    _warpTo(epoch - 1, 0);
    pool.setManager(epoch, MANAGER);
    _warpTo(epoch, 0);
    vm.prank(MANAGER);
    pool.setFee(feeNum);
  }

  // The draw shared by both tests: an arbitrary epoch and a band fee
  // DIFFERENT from the nominal. Without this last condition, feeInForce()
  // would return the same value through both branches of the ternary and
  // would establish nothing.
  function _boundMandate(uint256 rawEpoch, uint256 rawFeeNum)
    internal
    view
    returns (uint256 epoch, uint256 feeNum)
  {
    epoch = bound(rawEpoch, FIRST_MANDATE, MAX_FUZZED_EPOCH);
    feeNum = bound(rawFeeNum, pool.MIN_FEE_NUM(), _maxManagerFeeNum());
    vm.assume(feeNum != pool.NOMINAL_FEE_NUM());
  }

  function test_FuzzAMandateFeeIsInForceDuringItsOwnEpoch(
    uint256 rawEpoch,
    uint256 rawFeeNum
  ) public {
    (uint256 epoch, uint256 feeNum) = _boundMandate(rawEpoch, rawFeeNum);
    _runMandate(epoch, feeNum);

    assertEq(
      pool.feeInForce(),
      feeNum,
      "the fee set by the manager must be in force during its epoch, whatever that epoch"
    );
  }

  function test_FuzzAMandateFeeFallsBackToNominalAtTheNextEpoch(
    uint256 rawEpoch,
    uint256 rawFeeNum
  ) public {
    (uint256 epoch, uint256 feeNum) = _boundMandate(rawEpoch, rawFeeNum);
    _runMandate(epoch, feeNum);

    // One epoch further, and nothing else: vm.warp is a cheatcode, not a
    // transaction. Nobody pays for the reset to zero.
    _warpTo(epoch + 1, 0);

    assertEq(
      pool.feeInForce(),
      pool.NOMINAL_FEE_NUM(),
      "at the next epoch, with no transaction, the expired mandate's fee must be gone"
    );
  }

  function test_FuzzTheRawFeeNumSurvivesTheEpochChange(
    uint256 rawEpoch,
    uint256 rawFeeNum
  ) public {
    // The counterpart of the previous test, and what prevents reading it
    // the wrong way: it is not the STORAGE that is reset to zero, it is the
    // feeInForce() COMPARISON that rolls over. The raw feeNum still carries the
    // stale fee, and that is exactly what swap reads today: see the
    // divergence flagged in test/README.md.
    (uint256 epoch, uint256 feeNum) = _boundMandate(rawEpoch, rawFeeNum);
    _runMandate(epoch, feeNum);
    _warpTo(epoch + 1, 0);

    assertEq(
      uint256(pool.feeNum()),
      feeNum,
      "the raw feeNum does not move at the epoch change: no write resets it to nominal"
    );
  }
}
