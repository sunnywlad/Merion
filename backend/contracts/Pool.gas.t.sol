// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.36;

import {Pool} from "./Pool.sol";
import {MockWrappedBTC} from "./MockWrappedBTC.sol";
import {MRN} from "./MRN.sol";
import {Test} from "forge-std/Test.sol";

/// GAS BENCH: THIS IS NOT A TEST SUITE.
///
/// Correctness of the contract is checked elsewhere: `test/Pool.addLiquidity.test.ts`
/// for behaviour, fuzz and invariants (to come) for safety. This
/// file measures a cost, in a frozen scenario, so that it is comparable
/// from one contract version to the next. See GAS.md.
///
/// MEASUREMENT PRINCIPLE: one number = one call, never a call plus its setup.
/// All preparation therefore lives in `setUp()`, which the snapshot
/// excludes, and each test function body contains only the measured
/// call. Hence the three contracts below: one pool state per
/// contract, not a `_seed()` atop a test that would inflate the count.
///
/// The assertion checks the return value, already in memory: it guarantees
/// the scenario really ran at a negligible and constant cost.
/// No external read in a measured body, a `totalSupply()`
/// would add ~2,500 gas to every reading.
///
/// GOLDEN RULE: the amounts below are NEVER modified. Changing them
/// breaks no test, but makes all earlier measurements incomparable, and
/// that break is silent. Adding a scenario, on the other hand, is
/// harmless, an entry missing from the reference does not fail the check.

abstract contract PoolGasBase is Test {

  MockWrappedBTC public wbtc;
  MockWrappedBTC public cbbtc;
  MockWrappedBTC public lbtc;
  MRN public mrn;
  Pool public pool;

  // Frozen bench amounts. DO NOT MODIFY.
  uint256 constant SEED = 1000 * 10 ** 8;      // pool seeding
  uint256 constant DEPOSIT = 100 * 10 ** 8;    // reference deposit
  uint256 constant SWAP_IN = 50 * 10 ** 8;     // reference swap (recalibrated milestone 3)
  uint256 constant FEE_NUM = 5;                // 0.5 %

  function setUp() public virtual {
    wbtc = new MockWrappedBTC("Wrapped BTC", "wBTC");
    cbbtc = new MockWrappedBTC("Coinbase BTC", "cbBTC");
    lbtc = new MockWrappedBTC("Lombard BTC", "lBTC");

    address[3] memory tokens = [address(wbtc), address(cbbtc), address(lbtc)];
    mrn = new MRN();
    pool = new Pool(tokens, 14400, 12, 1, FEE_NUM, address(0xBEEF), address(mrn), address(this));

    // Wide margin: no missing approve must skew a measurement.
    uint256 funding = SEED * 100;
    wbtc.mint(address(this), funding);
    cbbtc.mint(address(this), funding);
    lbtc.mint(address(this), funding);

    wbtc.approve(address(pool), funding);
    cbbtc.approve(address(pool), funding);
    lbtc.approve(address(pool), funding);
  }
}

/// Blank pool. The first deposit moves the three reserve slots
/// from zero to a non-zero value: a full-price write, paid only
/// once in the life of the pool.
contract PoolGasEmptyPool is PoolGasBase {

  function test_gas_AddLiquidity() public {
    uint256 minted = pool.addLiquidity(0, SEED, 0);
    assertGt(minted, 0);
  }
}

/// Seeded and balanced pool. This is the protocol's nominal state, hence the
/// series of figures that represents real usage.
contract PoolGasSeededPool is PoolGasBase {

  uint256 internal halfShares;
  uint256 internal allShares;

  function setUp() public virtual override {
    super.setUp();
    pool.addLiquidity(0, SEED, 0);
    allShares = pool.balanceOf(address(this));
    halfShares = allShares / 2;
    // setFee is now the lever of the current mandate's manager, within
    // its priority window: the setup therefore consists in getting
    // designated manager of epoch 1, then positioning on its first
    // second. The offset in the epoch is then 0, strictly below
    // PRIORITY_WINDOW.
    pool.setManager(1, address(this));
    vm.warp(pool.GENESIS() + pool.EPOCH_DURATION());
  }

  function test_gas_AddLiquidity() public {
    uint256 minted = pool.addLiquidity(0, DEPOSIT, 0);
    assertGt(minted, 0);
  }

  /// Partial withdrawal: the three reserves stay non-zero afterwards.
  function test_gas_RemoveLiquidity_Partial() public {
    uint256[3] memory out = pool.removeLiquidity(halfShares, [uint256(0), 0, 0]);
    assertGt(out[0], 0);
  }

  /// Withdrawal of the depositor's entire share balance. Reserves fall to the
  /// residue matching the shares burned to the dead address, never
  /// reaching zero: no zero-reset refund is triggered.
  function test_gas_RemoveLiquidity_Full() public {
    uint256[3] memory out = pool.removeLiquidity(allShares, [uint256(0), 0, 0]);
    assertGt(out[0], 0);
  }

  function test_gas_Swap() public {
    uint256 out = pool.swap(0, SWAP_IN, 2, 0);
    assertGt(out, 0);
  }

  /// Only admin function. No assertion: it reverts if it
  /// fails, the test fails with it.
  function test_gas_SetFee() public {
    pool.setFee(3);
  }
}

/// Same pool, unbalanced by a prior swap: the three reserves
/// differ, addLiquidity's rescaling loop works on
/// non-trivial ratios.
///
/// Only the two functions listed here were suspected of having their cost
/// changed by the imbalance. Verified: it does not, gas depends
/// on the operations performed, not on the values handled, and storage
/// slots are already non-zero in both states. The other scenarios were
/// removed from here after giving figures identical to the balanced
/// pool: two entries that always move together are noise in
/// a diff review.
contract PoolGasImbalancedPool is PoolGasBase {

  function setUp() public override {
    super.setUp();
    pool.addLiquidity(0, SEED, 0);
    pool.swap(0, SWAP_IN, 2, 0);
  }

  function test_gas_AddLiquidity() public {
    uint256 minted = pool.addLiquidity(0, DEPOSIT, 0);
    assertGt(minted, 0);
  }

  function test_gas_Swap() public {
    uint256 out = pool.swap(0, SWAP_IN, 2, 0);
    assertGt(out, 0);
  }
}
