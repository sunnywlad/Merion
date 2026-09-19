// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.36;

import {Test} from "forge-std/Test.sol";
import {Pool} from "../contracts/Pool.sol";
import {MockWrappedBTC} from "../contracts/MockWrappedBTC.sol";
import {MockMisbehavingBTC} from "../contracts/MockMisbehavingBTC.sol";
import {MRN} from "../contracts/MRN.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

// Covers G1: Pool uses `SafeERC20` (using SafeERC20 for IERC20, Pool.sol:7)
// at its four call sites (safeTransferFrom in addLiquidity, safeTransfer
// in removeLiquidity, safeTransferFrom then safeTransfer in swap). The
// promise of SafeERC20, as read in the installed SafeERC20.sol
// (node_modules/@openzeppelin/contracts, v5.6): a token whose call succeeds
// but explicitly returns `false` must revert (SafeERC20FailedOperation),
// whereas a token whose call succeeds but returns NO data (the USDT case)
// must be accepted as a success. This is NOT "both revert":
// it is this precise distinction that SafeERC20 exists to settle, and that
// these tests establish on both sides, at each of the four sites.
//
// `misbehaving` plays the role of token0 (in place of wBTC): the other three
// legs remain ordinary MockWrappedBTC, to isolate SafeERC20's behaviour
// at a single site at a time rather than diluting it across the three
// legs at once.
contract PoolSafeERC20Test is Test {

  MockMisbehavingBTC public misbehaving;
  MockWrappedBTC public cbbtc;
  MockWrappedBTC public lbtc;
  MRN public mrn;
  Pool public pool;

  uint256 constant SEED = 1000e8;
  uint256 constant MINT_HEADROOM = 21_000_000e8;

  function setUp() public {
    misbehaving = new MockMisbehavingBTC("Misbehaving BTC", "mBTC");
    cbbtc = new MockWrappedBTC("Coinbase BTC", "cbBTC");
    lbtc = new MockWrappedBTC("Lombard BTC", "lBTC");

    address[3] memory tokens = [address(misbehaving), address(cbbtc), address(lbtc)];
    mrn = new MRN();
    pool = new Pool(tokens, 14400, 12, 1, 5, address(0xBEEF), address(mrn), address(this));

    misbehaving.mint(address(this), MINT_HEADROOM);
    cbbtc.mint(address(this), MINT_HEADROOM);
    lbtc.mint(address(this), MINT_HEADROOM);

    misbehaving.approve(address(pool), MINT_HEADROOM);
    cbbtc.approve(address(pool), MINT_HEADROOM);
    lbtc.approve(address(pool), MINT_HEADROOM);
  }

  function expectSafeERC20Revert() internal {
    vm.expectRevert(abi.encodeWithSelector(SafeERC20.SafeERC20FailedOperation.selector, address(misbehaving)));
  }

  // ---------------------------------------------------------------------
  // I) addLiquidity: safeTransferFrom (Pool.sol:114-116, token0 leg)
  // ---------------------------------------------------------------------

  function test_AddLiquidity_TransferFromReturningFalse_Reverts() public {
    misbehaving.setTransferFromMode(MockMisbehavingBTC.ReturnMode.False);

    expectSafeERC20Revert();
    pool.addLiquidity(0, SEED, 0);
  }

  function test_AddLiquidity_TransferFromReturningNothing_Succeeds() public {
    misbehaving.setTransferFromMode(MockMisbehavingBTC.ReturnMode.Nothing);

    uint256 mintedShares = pool.addLiquidity(0, SEED, 0);

    // Seeding at equal amounts (Pool.sol:93): mintedShares = 3 * SEED -
    // MINIMUM_LIQUIDITY, exactly as a compliant token would have given.
    // The absence of a return value on transferFrom changed nothing in the
    // result: SafeERC20 treated it as a success.
    assertEq(mintedShares, 3 * SEED - pool.MINIMUM_LIQUIDITY());
    assertEq(pool.reserves(0), SEED);
    assertEq(misbehaving.balanceOf(address(pool)), SEED);
  }

  // ---------------------------------------------------------------------
  // II) removeLiquidity: safeTransfer (Pool.sol:130-132, token0 leg)
  // ---------------------------------------------------------------------

  function test_RemoveLiquidity_TransferReturningFalse_Reverts() public {
    pool.addLiquidity(0, SEED, 0);
    misbehaving.setTransferMode(MockMisbehavingBTC.ReturnMode.False);
    // burnedShares is read BEFORE arming expectRevert: vm.expectRevert applies
    // to the very NEXT external call, and pool.balanceOf(...) is one
    // (even if it is a read on `pool` itself). Evaluating it as an
    // argument of removeLiquidity, after expectSafeERC20Revert(), would make
    // THAT call the "next call" expected to fail, while it always
    // succeeds: the following line would then fail by surprise.
    uint256 burnedShares = pool.balanceOf(address(this));

    expectSafeERC20Revert();
    uint256[3] memory minOut;
    pool.removeLiquidity(burnedShares, minOut);
  }

  function test_RemoveLiquidity_TransferReturningNothing_Succeeds() public {
    pool.addLiquidity(0, SEED, 0);
    misbehaving.setTransferMode(MockMisbehavingBTC.ReturnMode.Nothing);
    uint256 burnedShares = pool.balanceOf(address(this));
    // The entire "free" balance of the depositor (excluding MINIMUM_LIQUIDITY,
    // held by the dead address): amountsOut[0] = reserves[0] * burnedShares
    // / totalSupply().
    uint256 expectedOut = uint256(pool.reserves(0)) * burnedShares / pool.totalSupply();

    uint256[3] memory minOut;
    uint256[3] memory amountsOut = pool.removeLiquidity(burnedShares, minOut);

    assertEq(amountsOut[0], expectedOut);
    assertEq(misbehaving.balanceOf(address(this)), MINT_HEADROOM - SEED + expectedOut);
  }

  // ---------------------------------------------------------------------
  // III) swap, incoming leg: safeTransferFrom (Pool.sol:161)
  // ---------------------------------------------------------------------

  function test_Swap_IndexInTransferFromReturningFalse_Reverts() public {
    pool.addLiquidity(0, SEED, 0);
    misbehaving.setTransferFromMode(MockMisbehavingBTC.ReturnMode.False);

    expectSafeERC20Revert();
    pool.swap(0, 100e8, 1, 0);
  }

  function test_Swap_IndexInTransferFromReturningNothing_Succeeds() public {
    pool.addLiquidity(0, SEED, 0);
    misbehaving.setTransferFromMode(MockMisbehavingBTC.ReturnMode.Nothing);
    uint256 amount = 100e8;
    // I.2: the swap uses effectiveFeeNum, not feeNum, to read the
    // effective fee. On a balanced pool (reserves[_indexIn] ==
    // reserves[_indexOut]), the UNBALANCE_TOL_BPS rule places the direction
    // "in band" and effective = feeInForce() = feeNum = 5. But the quotient
    // formula is no longer amount * (FEE_DEN - feeNum) / FEE_DEN, it is
    // amount - amount * effective / FEE_DEN, with a different truncation
    // (the order of operations changes by one unit at worst).
    uint256 effective = pool.effectiveFeeNum(0, 1);
    uint256 amountAfterFee = amount - amount * effective / pool.FEE_DEN();
    uint256 expectedOut = amountAfterFee * pool.reserves(1) / (amountAfterFee + pool.reserves(0));

    uint256 amountOut = pool.swap(0, amount, 1, 0);

    assertEq(amountOut, expectedOut);
    // I.2: the incoming token's reserve no longer receives the whole _amount:
    // it absorbs _amount - protocolCut - managerCut. On this fixture
    // (no manager, feeNum = 5, FEE_DEN = 10000, PROTOCOL_FEE_BPS =
    // 1000, SPLIT_DEN = 10000): baseAmount = 100e8 * 5 / 10000 = 5e6;
    // protocolCut = 5e6 * 1000 / 10000 = 5e5 = 500_000. The new
    // reserve is therefore SEED + amount - 500_000.
    uint256 baseAmount = amount * pool.feeInForce() / pool.FEE_DEN();
    uint256 protocolCut = baseAmount * pool.PROTOCOL_FEE_BPS() / pool.SPLIT_DEN();
    uint256 managerCut = pool.manager() == address(0) ? 0 : baseAmount - protocolCut;
    assertEq(pool.reserves(0), SEED + amount - protocolCut - managerCut);
  }

  // ---------------------------------------------------------------------
  // IV) swap, outgoing leg: safeTransfer (Pool.sol:162)
  // ---------------------------------------------------------------------

  function test_Swap_IndexOutTransferReturningFalse_Reverts() public {
    pool.addLiquidity(0, SEED, 0);
    misbehaving.setTransferMode(MockMisbehavingBTC.ReturnMode.False);

    expectSafeERC20Revert();
    pool.swap(1, 100e8, 0, 0);
  }

  function test_Swap_IndexOutTransferReturningNothing_Succeeds() public {
    pool.addLiquidity(0, SEED, 0);
    misbehaving.setTransferMode(MockMisbehavingBTC.ReturnMode.Nothing);
    uint256 amount = 100e8;
    uint256 amountAfterFee = amount * (pool.FEE_DEN() - pool.feeNum()) / pool.FEE_DEN();
    uint256 expectedOut = amountAfterFee * pool.reserves(0) / (amountAfterFee + pool.reserves(1));

    uint256 amountOut = pool.swap(1, amount, 0, 0);

    assertEq(amountOut, expectedOut);
    assertEq(misbehaving.balanceOf(address(this)), MINT_HEADROOM - SEED + expectedOut);
  }
}
