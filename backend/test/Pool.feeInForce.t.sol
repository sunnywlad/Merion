// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.36;

import {Test} from "forge-std/Test.sol";
import {PoolTestBase} from "./PoolTestBase.sol";
import {Pool} from "../contracts/Pool.sol";

// Solidity layer of feeInForce(), and THE layer that carries the proof.
//
// The problem, stated frankly. Through the ABI alone, today,
// feeInForce() (Pool.sol:134-136) is INDISTINGUISHABLE from a
// `return NOMINAL_FEE_NUM`:
//
//   - the only function that writes lastSetFeeEpoch AFTER deployment is
//     setFee, which no test in this file calls;
//   - AUDIT F7: the constructor now sets the sentinel
//     type(uint32).max, an epoch the clock will never reach, so
//     the ternary's comparison is false at ALL epochs as long as
//     setFee has not spoken. Before F7, lastSetFeeEpoch was 0 and the
//     comparison was true during epoch 0, without distinguishing anything
//     for all that, feeNum being exactly NOMINAL_FEE_NUM there, set by
//     the constructor.
//
// In other words, the ternary's "current mandate" branch is never taken
// with a value that distinguishes it from the other branch. A suite that
// only called the ABI would pass identically on a contract whose
// feeInForce() were a hardwired constant: it would prove nothing. This is
// exactly what the header of test/Pool.feeInForce.test.ts says, and it points
// here.
//
// The chosen route is forcing state with vm.store, as in
// test/Pool.forgedState.t.sol, and for the same underlying reason: a real state
// of the contract, but one that no legitimate call sequence produces yet.
// The alternative route, going through setFee to move feeNum, was
// deliberately rejected: the onlyOwner setFee of that time was doomed, and any
// test built on it would have died with it. It is dead today, and this file
// survived without a line to change. vm.store depends on no doomed
// function, and that independence remains true of the manager's setFee.
//
// The slot-search technique is duplicated from
// test/Pool.forgedState.t.sol rather than shared (project convention, see
// test/README.md), but it is inverted: forgedState RECOMPOSES the
// expected value from the getters then sweeps looking for that word, which
// assumes the value is distinctive. Here it would not be: at deployment the
// word is 5, an integer another slot could carry by chance. So we
// sweep by WRITING a distinctive word into each candidate slot,
// checking whether BOTH getters flip together, then restoring. That
// sweep is already, in itself, the proof of the packing: if the
// compiler ever split the two fields, no write to a single slot could
// flip both at once, and _findFeeSlot() would exit
// with a revert instead of letting the regression pass silently.

abstract contract FeeInForceTestBase is Test, PoolTestBase {

  //   The distinctive word of the sweep. Probe feeNum deliberately OUTSIDE the
  // legitimate band (37 > MAX_FEE_NUM / UNBALANCE_FACTOR) and different from the
  // nominal, probe epoch far beyond anything the other slots
  // can carry: the conjunction of the two makes an accidental collision with
  // another slot impossible in practice.
  uint16 internal constant PROBE_FEE_NUM = 37;
  uint32 internal constant PROBE_EPOCH = 123_456;

  //   The encoding announced by the comment at Pool.sol:23-28: feeNum on the
  // low 16 bits, lastSetFeeEpoch on the next 32 bits. This is the ONLY
  // line of this file that asserts anything about the layout; everything else
  // follows from it, and it is what the tests of the contract
  // FeeInForcePackingTest put to the test. We do not trust the comment
  // of Pool.sol: it is precisely what we verify.
  function _pack(uint16 rawFeeNum, uint32 epoch) internal pure returns (bytes32) {
    return bytes32(uint256(rawFeeNum) | (uint256(epoch) << 16));
  }

  //   Sweeps the first twenty slots, writing the probe word into each one,
  // and retains the one, if any, for which feeNum() AND
  // lastSetFeeEpoch() BOTH flip to the probe values. Each
  // visited slot is restored before moving on, including the right one:
  // this function leaves no trace in the pool's state.
  function _findFeeSlot() internal returns (bytes32) {
    bytes32 probe = _pack(PROBE_FEE_NUM, PROBE_EPOCH);

    for (uint256 i = 0; i < 20; i++) {
      bytes32 slot = bytes32(i);
      bytes32 original = vm.load(address(pool), slot);

      vm.store(address(pool), slot, probe);
      bool bothMoved = pool.feeNum() == PROBE_FEE_NUM && pool.lastSetFeeEpoch() == PROBE_EPOCH;
      vm.store(address(pool), slot, original);

      if (bothMoved) {
        // AUDIT F7: at deployment, `lastSetFeeEpoch` is no longer 0
        // but the sentinel `type(uint32).max` ("no mandate fee
        // ever set"). The default zero was a REAL epoch number, which coincided
        // with epoch 0 and closed `setFee` to its
        // manager.
        require(
          pool.feeNum() == uint16(pool.NOMINAL_FEE_NUM()) && pool.lastSetFeeEpoch() == type(uint32).max,
          "probe: state was not restored after the sweep"
        );
        return slot;
      }
    }
    revert("shared slot feeNum/lastSetFeeEpoch not found in slots 0..19");
  }

  //   Writes the (feeNum, lastSetFeeEpoch) pair as a single word, then checks through
  // the getters that the write landed. The requires are setup guards,
  // not test assertions: they cleanly fail a layout
  // shift instead of leaving a green test on a state that
  // is not the one it thinks it set.
  function _forgeFee(bytes32 slot, uint16 rawFeeNum, uint32 epoch) internal {
    vm.store(address(pool), slot, _pack(rawFeeNum, epoch));
    require(pool.feeNum() == rawFeeNum, "forge: feeNum non ecrit");
    require(pool.lastSetFeeEpoch() == epoch, "forge: lastSetFeeEpoch non ecrit");
  }

  //   Sets block.timestamp to the first instant of the requested epoch.
  function _warpToEpoch(uint256 epoch) internal {
    vm.warp(pool.GENESIS() + epoch * pool.EPOCH_DURATION());
  }
}

// ---------------------------------------------------------------------------
// I] The packing is real
//
// Three angles on one claim: both fields live in the SAME
// slot, feeNum on the low bits, lastSetFeeEpoch shifted by 16.
// ---------------------------------------------------------------------------

contract FeeInForcePackingTest is FeeInForceTestBase {

  function setUp() public override {
    super.setUp();
  }

  function test_OneSingleSlotWriteMovesFeeNum() public {
    // A) A single write, both fields move
    //
    // _findFeeSlot() already restored the slot: we force it again here so that
    // the assertion targets a state set by THIS test.
    bytes32 slot = _findFeeSlot();
    _forgeFee(slot, PROBE_FEE_NUM, PROBE_EPOCH);

    assertEq(
      uint256(pool.feeNum()),
      uint256(PROBE_FEE_NUM),
      "a single write of the shared slot must set feeNum"
    );
  }

  function test_OneSingleSlotWriteMovesLastSetFeeEpoch() public {
    // The twin of the previous one, and it is the PAIR that proves the sharing: the
    // same single word write moves the other field. If the compiler
    // ever separated the two variables, this write could only touch
    // one of them.
    bytes32 slot = _findFeeSlot();
    _forgeFee(slot, PROBE_FEE_NUM, PROBE_EPOCH);

    assertEq(
      uint256(pool.lastSetFeeEpoch()),
      uint256(PROBE_EPOCH),
      "the SAME word write must set lastSetFeeEpoch: that is the slot sharing"
    );
  }

  function test_BitLayoutIsFeeNumLowAndLastSetFeeEpochShiftedBySixteen() public {
    // B) The bit order
    //
    // The previous test would still prove the sharing if the order were reversed,
    // since _pack() and the getters would then misread together.
    // This test reads the RAW word at deployment, forging nothing: the
    // constructor sets feeNum = NOMINAL_FEE_NUM and lastSetFeeEpoch =
    // type(uint32).max (F7 sentinel), so the slot must equal
    // exactly `NOMINAL_FEE_NUM | (type(uint32).max << 16)`, and not
    // the reverse nor anything else. It also pins that NOTHING else
    // shares this slot: the 208 high bits are zero.
    //
    // AUDIT F7: before the fix, `lastSetFeeEpoch` stayed at its
    // default value and the word was exactly NOMINAL_FEE_NUM. The
    // sentinel now occupies the 32 bits that follow, which makes
    // this test even more discriminating on the ORDER of the two fields.
    bytes32 slot = _findFeeSlot();

    uint256 raw = uint256(vm.load(address(pool), slot));

    assertEq(
      raw,
      pool.NOMINAL_FEE_NUM() | (uint256(type(uint32).max) << 16),
      "at deployment the shared slot must hold NOMINAL_FEE_NUM in the low bits and the F7 sentinel in the next 32 bits, nothing else in the word"
    );
  }

  function test_ForgedWordReadsBackIdenticalThroughVmLoad() public {
    // C) Round trip
    //
    // What vm.store writes, vm.load reads back identically: the word is neither
    // recomposed nor truncated on the way. This is what allows section III to
    // assert that the slot content did NOT change during the rollover, by
    // comparing two raw reads.
    bytes32 slot = _findFeeSlot();
    _forgeFee(slot, PROBE_FEE_NUM, PROBE_EPOCH);

    assertEq(
      vm.load(address(pool), slot),
      _pack(PROBE_FEE_NUM, PROBE_EPOCH),
      "the word read back must be exactly the one written"
    );
  }
}

// ---------------------------------------------------------------------------
// II] The "current mandate" branch does return feeNum, not the nominal
//
// THE test of the file. If there were only one, this would be it: it is the
// only one that exhibits a state where the two branches of the ternary at Pool.sol:135
// return DIFFERENT values, and it shows that the first one is
// taken. A contract whose feeInForce() were `return NOMINAL_FEE_NUM` fails
// here, and nowhere else in the suite.
// ---------------------------------------------------------------------------

contract FeeInForceCurrentMandateTest is FeeInForceTestBase {

  //   A mandate feeNum deliberately different from the nominal (5): it is this
  // gap, and it alone, that lets the assertion distinguish the two
  // branches.
  uint16 internal constant MANDATE_FEE_NUM = 21;
  uint256 internal constant MANDATE_EPOCH = 3;

  bytes32 internal feeSlot;

  function setUp() public override {
    super.setUp();
    feeSlot = _findFeeSlot();

    // A) The epoch is NON-ZERO, deliberately
    //
    // Epoch 3 is chosen so that the comparison can only be true
    // BECAUSE the slot really carries 3, and to stay
    // independent of the initial value of lastSetFeeEpoch. Before
    // AUDIT F7 this precaution was essential: lastSetFeeEpoch
    // was 0 at deployment, so at epoch 0 the comparison was true
    // without forging anything and the test would have passed on a contract where
    // lastSetFeeEpoch had never been written. Since F7 the sentinel
    // type(uint32).max closes this false positive at the source; we keep
    // epoch 3, which proves the same thing without depending on the sentinel.
    _warpToEpoch(MANDATE_EPOCH);
    _forgeFee(feeSlot, MANDATE_FEE_NUM, uint32(MANDATE_EPOCH));
  }

  function test_ForgedEpochMatchesCurrentEpoch() public view {
    // Precondition made explicit: the setup did produce the equality
    // the next test depends on. Without it, an offset in _warpToEpoch
    // would make the main test pass through the WRONG branch, in green.
    assertEq(
      uint256(pool.lastSetFeeEpoch()),
      pool.currentEpoch(),
      "the setup must set lastSetFeeEpoch equal to currentEpoch()"
    );
  }

  function test_FeeInForceReturnsTheForgedFeeNumDuringItsOwnEpoch() public view {
    assertEq(
      pool.feeInForce(),
      uint256(MANDATE_FEE_NUM),
      "feeInForce() must return the current mandate's feeNum, not the nominal"
    );
  }

  function test_FeeInForceDiffersFromNominalDuringItsOwnEpoch() public view {
    // The same fact stated negatively, and the one with proof value:
    // the view returns SOMETHING OTHER than NOMINAL_FEE_NUM. No hardwired
    // constant can satisfy both this assertion and those of
    // sections III to VI.
    assertNotEq(
      pool.feeInForce(),
      pool.NOMINAL_FEE_NUM(),
      "feeInForce() cannot be a constant: here it must differ from NOMINAL_FEE_NUM"
    );
  }
}

// ---------------------------------------------------------------------------
// III] The rollover is free
//
// From the state of section II, time advances by exactly one epoch and
// NO transaction is sent: vm.warp is a cheatcode, not a call.
// The view flips back to the nominal by itself, while the slot has not moved by a
// single bit. This is the whole point of the lazy reset: nobody has to pay
// the gas for a reset to zero at the epoch change.
// ---------------------------------------------------------------------------

contract FeeInForceRolloverTest is FeeInForceTestBase {

  uint16 internal constant MANDATE_FEE_NUM = 21;
  uint256 internal constant MANDATE_EPOCH = 3;

  bytes32 internal feeSlot;

  function setUp() public override {
    super.setUp();
    feeSlot = _findFeeSlot();
    _warpToEpoch(MANDATE_EPOCH);
    _forgeFee(feeSlot, MANDATE_FEE_NUM, uint32(MANDATE_EPOCH));

    // One full epoch later, without a single call in between.
    vm.warp(block.timestamp + pool.EPOCH_DURATION());
  }

  function test_FeeInForceFallsBackToNominalAfterTheRollover() public view {
    assertEq(
      pool.feeInForce(),
      pool.NOMINAL_FEE_NUM(),
      "one epoch later, with no transaction, feeInForce() must return NOMINAL_FEE_NUM"
    );
  }

  function test_RawFeeNumIsUnchangedByTheRollover() public view {
    assertEq(
      uint256(pool.feeNum()),
      uint256(MANDATE_FEE_NUM),
      "the RAW feeNum does not move at the epoch change: nothing rewrote it"
    );
  }

  function test_LastSetFeeEpochIsUnchangedByTheRollover() public view {
    assertEq(
      uint256(pool.lastSetFeeEpoch()),
      MANDATE_EPOCH,
      "lastSetFeeEpoch stays on the stale epoch: the comparison flips, not the storage"
    );
  }

  function test_TheWholeSlotIsUntouchedByTheRollover() public view {
    // The two previous tests, stated in a single 32-byte word. It adds
    // this: it is not only the two fields that are intact, it is the whole
    // SLOT, so no clandestine write took place there. This is
    // the exact formulation of "the rollover is free": zero SSTORE.
    assertEq(
      vm.load(address(pool), feeSlot),
      _pack(MANDATE_FEE_NUM, uint32(MANDATE_EPOCH)),
      "the shared slot must be bit for bit identical after the epoch change"
    );
  }
}

// ---------------------------------------------------------------------------
// IV] The boundary to the second
//
// Same logic as section II of test/Pool.currentEpoch.test.ts, but on
// the view rather than on the clock: the fee mandate expires at the SECOND when
// currentEpoch() changes, neither before nor after. The mandate is forged on epoch 3,
// and the boundary observed is the one that opens epoch 4.
// ---------------------------------------------------------------------------

contract FeeInForceBoundaryTest is FeeInForceTestBase {

  uint16 internal constant MANDATE_FEE_NUM = 21;
  uint256 internal constant MANDATE_EPOCH = 3;

  bytes32 internal feeSlot;

  function setUp() public override {
    super.setUp();
    feeSlot = _findFeeSlot();
    _warpToEpoch(MANDATE_EPOCH);
    _forgeFee(feeSlot, MANDATE_FEE_NUM, uint32(MANDATE_EPOCH));
  }

  function test_FeeInForceStillReturnsFeeNumOnTheLastSecondOfItsEpoch() public {
    // GENESIS + 4 * EPOCH_DURATION - 1: the very last second of the mandate.
    // currentEpoch() is still 3 there (integer division, (4 * 14400 - 1) /
    // 14400 = 3), so the comparison still holds.
    vm.warp(pool.GENESIS() + (MANDATE_EPOCH + 1) * pool.EPOCH_DURATION() - 1);

    assertEq(
      pool.feeInForce(),
      uint256(MANDATE_FEE_NUM),
      "at the last second of its epoch, the fee mandate is still in force"
    );
  }

  function test_FeeInForceReturnsNominalOnTheFirstSecondOfTheNextEpoch() public {
    // One second later, and nothing else has changed. The bound is therefore
    // inclusive on the next-epoch side, exactly like that of currentEpoch().
    vm.warp(pool.GENESIS() + (MANDATE_EPOCH + 1) * pool.EPOCH_DURATION());

    assertEq(
      pool.feeInForce(),
      pool.NOMINAL_FEE_NUM(),
      "at the first second of the next epoch, the mandate is stale and the view returns the nominal"
    );
  }
}

// ---------------------------------------------------------------------------
// V] Fuzz
//
// The previous sections pin chosen points; this one sweeps the
// domain. Two halves, written separately because they answer two
// questions: outside its epoch a mandate does not exist, whatever its
// content; inside its epoch it prevails, whatever its content.
// ---------------------------------------------------------------------------

contract FeeInForceFuzzTest is FeeInForceTestBase {

  //   Upper bound of the fuzzed time jumps: a thousand epochs, about 166
  // days at 4 h per epoch. Wide enough for currentEpoch() to take many
  // distinct values, narrow enough for the uint32 bound of
  // lastSetFeeEpoch to stay out of reach, which is the subject of section VI
  // and not of this one.
  uint256 internal constant MAX_FUZZED_EPOCHS = 1000;

  bytes32 internal feeSlot;

  function setUp() public override {
    super.setUp();
    feeSlot = _findFeeSlot();
  }

  function test_FuzzFeeInForceIsNominalWheneverTheForgedEpochHasPassed(
    uint256 rawFeeNum,
    uint256 forgedEpoch,
    uint256 elapsedEpochs
  ) public {
    rawFeeNum = bound(rawFeeNum, 0, pool.MAX_FEE_NUM());
    // The forged mandate must SAY something: if it already carried the nominal,
    // the assertion would be true through both branches at once and would
    // distinguish nothing.
    vm.assume(rawFeeNum != pool.NOMINAL_FEE_NUM());

    elapsedEpochs = bound(elapsedEpochs, 0, MAX_FUZZED_EPOCHS);
    _warpToEpoch(elapsedEpochs);

    forgedEpoch = bound(forgedEpoch, 0, type(uint32).max);
    vm.assume(forgedEpoch != pool.currentEpoch());

    _forgeFee(feeSlot, uint16(rawFeeNum), uint32(forgedEpoch));

    assertEq(
      pool.feeInForce(),
      pool.NOMINAL_FEE_NUM(),
      "outside its epoch, a fee mandate is worth nothing: the view returns the nominal"
    );
  }

  function test_FuzzFeeInForceIsTheForgedFeeNumWheneverTheEpochMatches(
    uint256 rawFeeNum,
    uint256 elapsedEpochs
  ) public {
    rawFeeNum = bound(rawFeeNum, 0, pool.MAX_FEE_NUM());
    vm.assume(rawFeeNum != pool.NOMINAL_FEE_NUM());

    elapsedEpochs = bound(elapsedEpochs, 0, MAX_FUZZED_EPOCHS);
    _warpToEpoch(elapsedEpochs);
    _forgeFee(feeSlot, uint16(rawFeeNum), uint32(elapsedEpochs));

    assertEq(
      pool.feeInForce(),
      rawFeeNum,
      "within its epoch, the mandate applies whatever its content"
    );
  }
}

// ---------------------------------------------------------------------------
// VI] The type bounds
//
// lastSetFeeEpoch is a uint32 (Pool.sol:33). Two distinct questions
// arise at its ceiling, and only one is testable.
//
// Tested here: forge to type(uint32).max, the view stays coherent on both
// sides. It returns the nominal as long as currentEpoch() is below, and does
// return feeNum when the two coincide, this last case being reachable by
// vm.warp since GENESIS + 4 294 967 295 * 14 400 fits comfortably in
// a uint256.
//
// NOT tested, deliberately: the case where currentEpoch() EXCEEDS type(uint32).max.
// It would require a block.timestamp beyond 6.18e13 seconds since GENESIS,
// i.e. about 1.96 million years; no reasonable vm.warp reaches it,
// and above all it would change nothing. The comparison at Pool.sol:135 promotes the
// uint32 to uint256 before comparing: beyond the ceiling, lastSetFeeEpoch
// can simply never equal currentEpoch() again, the view freezes on
// NOMINAL_FEE_NUM and there is neither wraparound nor epoch collision. No test
// therefore exists here, this comment holds its place.
// ---------------------------------------------------------------------------

contract FeeInForceUint32BoundTest is FeeInForceTestBase {

  uint16 internal constant MANDATE_FEE_NUM = 21;

  bytes32 internal feeSlot;

  function setUp() public override {
    super.setUp();
    feeSlot = _findFeeSlot();
    _forgeFee(feeSlot, MANDATE_FEE_NUM, type(uint32).max);
  }

  function test_FeeInForceIsNominalWhileCurrentEpochIsBelowTheUint32Ceiling() public {
    // Second epoch, hence very far below the ceiling: the forged mandate is
    // in an unreachable future, the view ignores it.
    _warpToEpoch(2);

    assertEq(
      pool.feeInForce(),
      pool.NOMINAL_FEE_NUM(),
      "a mandate forged at the uint32 ceiling has no effect until currentEpoch() reaches it"
    );
  }

  function test_FeeInForceReturnsFeeNumWhenCurrentEpochReachesTheUint32Ceiling() public {
    // currentEpoch() brought exactly to type(uint32).max. Nothing breaks at
    // the type's ceiling: the comparison becomes true again and the mandate branch
    // is taken as everywhere else.
    _warpToEpoch(uint256(type(uint32).max));

    assertEq(
      pool.feeInForce(),
      uint256(MANDATE_FEE_NUM),
      "at the uint32 ceiling, the view returns the mandate's feeNum as at any other epoch"
    );
  }
}
