// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./ERC20.sol";

/// @notice MockUSD (mUSD) - a test stablecoin issued by the team for the
/// HSK Pilot demo market. It is NOT a real dollar asset; it exists so the
/// self-hosted AMM has a quote asset on a chain whose native DEX has no
/// usable liquidity. Disclosed prominently in the project README.
contract MockUSD is ERC20 {
    address public immutable owner;

    constructor() ERC20("Mock USD (HSK Pilot test token)", "mUSD", 18) {
        owner = msg.sender;
    }

    function mint(address to, uint256 amount) external {
        require(msg.sender == owner, "MockUSD: only owner");
        _mint(to, amount);
    }
}
