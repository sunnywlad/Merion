// SPDX-License-Identifier: MIT

pragma solidity 0.8.36;

// Mock dedicated to SafeERC20 coverage (G1). Neither ERC20Capped nor even
// truly standard: this contract does NOT implement the IERC20 interface in
// the Solidity sense (transfer/transferFrom are not declared `override` of an
// interface), precisely so that we can choose, line by line, what the
// function returns. Two modes per function:
//   - False    : the transfer does happen (balances really move),
//                but the function explicitly returns `false`. It is a
//                token that SIGNALS a failure without being one, the case
//                SafeERC20 must reject.
//   - Nothing  : the transfer does happen, but the function returns
//                NO data at all (via a low-level `return` that
//                bypasses the usual ABI encoding), like USDT
//                on mainnet. This is the case SafeERC20 must accept.
// The default mode (Normal) returns `true` like a compliant ERC-20: tests
// that seed the pool before switching mode use it.
//
// `_move` runs before the mode is chosen in both non-compliant
// branches: it does not matter that a later revert (SafeERC20FailedOperation)
// rolls that balance movement back, what is tested is SafeERC20's choice
// on the return value, not the mock's accounting.
contract MockMisbehavingBTC {

  enum ReturnMode { Normal, False, Nothing }

  string public name;
  string public symbol;

  mapping(address => uint256) public balanceOf;
  mapping(address => mapping(address => uint256)) public allowance;

  ReturnMode public transferMode;
  ReturnMode public transferFromMode;

  constructor(string memory _name, string memory _symbol) {
    name = _name;
    symbol = _symbol;
  }

  function decimals() public pure returns (uint8) {
    return 8;
  }

  function mint(address account, uint256 amount) external {
    balanceOf[account] += amount;
  }

  function approve(address spender, uint256 amount) external returns (bool) {
    allowance[msg.sender][spender] = amount;
    return true;
  }

  function setTransferMode(ReturnMode mode) external {
    transferMode = mode;
  }

  function setTransferFromMode(ReturnMode mode) external {
    transferFromMode = mode;
  }

  function _move(address from, address to, uint256 amount) private {
    require(balanceOf[from] >= amount, "MockMisbehavingBTC: insufficient balance");
    balanceOf[from] -= amount;
    balanceOf[to] += amount;
  }

  function transfer(address to, uint256 amount) external returns (bool) {
    _move(msg.sender, to, amount);

    if (transferMode == ReturnMode.Nothing) {
      // Low level: no return data, not even a zeroed 32-byte word.
      // This is what SafeERC20._safeTransfer reads as
      // `returndatasize() == 0`, the branch it tolerates.
      assembly {
        return(0, 0)
      }
    }
    return transferMode != ReturnMode.False;
  }

  function transferFrom(address from, address to, uint256 amount) external returns (bool) {
    uint256 allowed = allowance[from][msg.sender];
    require(allowed >= amount, "MockMisbehavingBTC: insufficient allowance");
    allowance[from][msg.sender] = allowed - amount;
    _move(from, to, amount);

    if (transferFromMode == ReturnMode.Nothing) {
      assembly {
        return(0, 0)
      }
    }
    return transferFromMode != ReturnMode.False;
  }
}
