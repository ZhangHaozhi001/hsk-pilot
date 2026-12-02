// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./ERC20.sol";

/// @notice WHSK - WETH9-style wrapper for the native HSK gas token, so the
/// native asset can be used inside the AMM / ERC20 world. Deposit native
/// HSK, get WHSK 1:1; burn WHSK, get native HSK back 1:1.
contract WHSK is ERC20 {
    constructor() ERC20("Wrapped HSK", "WHSK", 18) {}

    receive() external payable {
        deposit();
    }

    function deposit() public payable {
        _mint(msg.sender, msg.value);
    }

    function withdraw(uint256 amount) external {
        _burn(msg.sender, amount);
        (bool ok, ) = msg.sender.call{value: amount}("");
        require(ok, "WHSK: native transfer failed");
    }
}
