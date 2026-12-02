// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./ERC20.sol";

interface IERC20Mini {
    function transferFrom(address from, address to, uint256 value) external returns (bool);
    function transfer(address to, uint256 value) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

/// @notice MiniAMM - a minimal constant-product (x*y=k) AMM for one pair:
/// tokenA (WHSK) / tokenB (mUSD). 0.3% swap fee stays in the pool.
/// The contract itself is the LP token (ERC20 "HSKLP").
/// Deliberately small and auditable: this pool is the execution venue for
/// the HSK Pilot agent because the chain's native DEX has ~no liquidity.
contract MiniAMM is ERC20 {
    IERC20Mini public immutable tokenA; // WHSK
    IERC20Mini public immutable tokenB; // mUSD

    uint256 public reserveA;
    uint256 public reserveB;

    uint256 private _locked = 1;
    modifier nonReentrant() {
        require(_locked == 1, "MiniAMM: reentrant");
        _locked = 2;
        _;
        _locked = 1;
    }

    event LiquidityAdded(address indexed provider, uint256 amountA, uint256 amountB, uint256 shares);
    event LiquidityRemoved(address indexed provider, uint256 amountA, uint256 amountB, uint256 shares);
    event Swap(address indexed trader, address indexed tokenIn, uint256 amountIn, uint256 amountOut);

    constructor(address _tokenA, address _tokenB) ERC20("HSK Pilot LP", "HSKLP", 18) {
        require(_tokenA != address(0) && _tokenB != address(0) && _tokenA != _tokenB, "MiniAMM: bad tokens");
        tokenA = IERC20Mini(_tokenA);
        tokenB = IERC20Mini(_tokenB);
    }

    function addLiquidity(uint256 amountA, uint256 amountB) external nonReentrant returns (uint256 shares) {
        require(amountA > 0 && amountB > 0, "MiniAMM: zero amount");
        require(tokenA.transferFrom(msg.sender, address(this), amountA), "MiniAMM: transfer A failed");
        require(tokenB.transferFrom(msg.sender, address(this), amountB), "MiniAMM: transfer B failed");
        if (totalSupply == 0) {
            shares = _sqrt(amountA * amountB);
        } else {
            uint256 shareA = (amountA * totalSupply) / reserveA;
            uint256 shareB = (amountB * totalSupply) / reserveB;
            shares = shareA < shareB ? shareA : shareB;
        }
        require(shares > 0, "MiniAMM: zero shares");
        reserveA += amountA;
        reserveB += amountB;
        _mint(msg.sender, shares);
        emit LiquidityAdded(msg.sender, amountA, amountB, shares);
    }

    function removeLiquidity(uint256 shares) external nonReentrant returns (uint256 amountA, uint256 amountB) {
        require(shares > 0 && balanceOf[msg.sender] >= shares, "MiniAMM: bad shares");
        amountA = (shares * reserveA) / totalSupply;
        amountB = (shares * reserveB) / totalSupply;
        _burn(msg.sender, shares);
        reserveA -= amountA;
        reserveB -= amountB;
        require(tokenA.transfer(msg.sender, amountA), "MiniAMM: transfer A failed");
        require(tokenB.transfer(msg.sender, amountB), "MiniAMM: transfer B failed");
        emit LiquidityRemoved(msg.sender, amountA, amountB, shares);
    }

    /// @notice Swap an exact amount of one pool token for the other.
    /// @param tokenIn must be tokenA or tokenB.
    function swap(address tokenIn, uint256 amountIn) external nonReentrant returns (uint256 amountOut) {
        require(amountIn > 0, "MiniAMM: zero in");
        bool isA = tokenIn == address(tokenA);
        require(isA || tokenIn == address(tokenB), "MiniAMM: token not in pair");
        (IERC20Mini inToken, IERC20Mini outToken) = isA ? (tokenA, tokenB) : (tokenB, tokenA);
        (uint256 reserveIn, uint256 reserveOut) = isA ? (reserveA, reserveB) : (reserveB, reserveA);
        require(reserveIn > 0 && reserveOut > 0, "MiniAMM: no liquidity");

        require(inToken.transferFrom(msg.sender, address(this), amountIn), "MiniAMM: transfer in failed");
        // 0.3% fee: effective input is 99.7%
        uint256 amountInAfterFee = (amountIn * 997) / 1000;
        amountOut = (amountInAfterFee * reserveOut) / (reserveIn + amountInAfterFee);
        require(amountOut > 0 && amountOut < reserveOut, "MiniAMM: bad output");
        if (isA) {
            reserveA += amountIn;
            reserveB -= amountOut;
        } else {
            reserveB += amountIn;
            reserveA -= amountOut;
        }
        require(outToken.transfer(msg.sender, amountOut), "MiniAMM: transfer out failed");
        emit Swap(msg.sender, tokenIn, amountIn, amountOut);
    }

    /// @notice Quote for a swap without executing (same math as swap()).
    function quote(address tokenIn, uint256 amountIn) external view returns (uint256 amountOut) {
        bool isA = tokenIn == address(tokenA);
        require(isA || tokenIn == address(tokenB), "MiniAMM: token not in pair");
        (uint256 reserveIn, uint256 reserveOut) = isA ? (reserveA, reserveB) : (reserveB, reserveA);
        if (reserveIn == 0 || reserveOut == 0 || amountIn == 0) return 0;
        uint256 amountInAfterFee = (amountIn * 997) / 1000;
        amountOut = (amountInAfterFee * reserveOut) / (reserveIn + amountInAfterFee);
    }

    /// @notice Spot price of tokenA (WHSK) denominated in tokenB (mUSD), 1e18-scaled.
    function spotPriceAInB() external view returns (uint256) {
        require(reserveA > 0, "MiniAMM: no liquidity");
        return (reserveB * 1e18) / reserveA;
    }

    function getReserves() external view returns (uint256, uint256) {
        return (reserveA, reserveB);
    }

    function _sqrt(uint256 y) internal pure returns (uint256 z) {
        if (y > 3) {
            z = y;
            uint256 x = y / 2 + 1;
            while (x < z) {
                z = x;
                x = (y / x + x) / 2;
            }
        } else if (y != 0) {
            z = 1;
        }
    }
}
