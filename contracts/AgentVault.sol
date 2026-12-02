// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IERC20V {
    function transferFrom(address from, address to, uint256 value) external returns (bool);
    function transfer(address to, uint256 value) external returns (bool);
    function approve(address spender, uint256 value) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

interface IMiniAMM {
    function swap(address tokenIn, uint256 amountIn) external returns (uint256 amountOut);
    function spotPriceAInB() external view returns (uint256);
}

/// @notice AgentVault - the strategy vault for HSK Pilot.
/// Holds the agent's trading funds (WHSK + mUSD) and enforces risk limits
/// ON CHAIN, so they cannot be bypassed by a buggy or compromised
/// off-chain agent:
///   - per-trade cap: a single trade may not exceed 10% of vault NAV
///   - daily cap: at most 20 trades per UTC day
///   - drawdown freeze: if NAV falls 15% below its recorded peak, trading
///     freezes automatically until the owner unfreezes
/// Every executed trade (and every logged HOLD decision) stores the hash
/// of the off-chain decision record, so "why did the agent trade?" is
/// auditable after the fact and cannot be rewritten.
contract AgentVault {
    uint8 public constant ACTION_HOLD = 0;
    uint8 public constant ACTION_BUY = 1; // spend mUSD, receive WHSK
    uint8 public constant ACTION_SELL = 2; // spend WHSK, receive mUSD

    uint256 public constant MAX_TRADE_BPS = 1000; // 10% of NAV
    uint256 public constant MAX_TRADES_PER_DAY = 20;
    uint256 public constant MAX_DRAWDOWN_BPS = 1500; // 15%

    address public owner;
    address public agent;
    IMiniAMM public immutable amm;
    IERC20V public immutable whsk;
    IERC20V public immutable musd;

    bool public frozen;
    uint256 public peakNav; // in mUSD terms, 1e18 = 1 mUSD
    uint256 public tradesToday;
    uint256 public currentDay;

    struct Decision {
        bytes32 hash;
        uint8 action;
        uint256 amountIn;
        uint256 amountOut;
        uint256 timestamp;
    }
    Decision[] public decisions;

    event TradeExecuted(uint256 indexed index, uint8 action, uint256 amountIn, uint256 amountOut, bytes32 decisionHash);
    event DecisionLogged(uint256 indexed index, uint8 action, bytes32 decisionHash);
    event Frozen(uint256 nav, uint256 peakNav);
    event Unfrozen(uint256 nav);
    event AgentChanged(address indexed oldAgent, address indexed newAgent);

    modifier onlyOwner() {
        require(msg.sender == owner, "AgentVault: only owner");
        _;
    }
    modifier onlyAgent() {
        require(msg.sender == agent, "AgentVault: only agent");
        _;
    }

    constructor(address _amm, address _whsk, address _musd, address _agent) {
        require(_amm != address(0) && _whsk != address(0) && _musd != address(0) && _agent != address(0), "AgentVault: zero addr");
        owner = msg.sender;
        agent = _agent;
        amm = IMiniAMM(_amm);
        whsk = IERC20V(_whsk);
        musd = IERC20V(_musd);
    }

    function setAgent(address newAgent) external onlyOwner {
        require(newAgent != address(0), "AgentVault: zero addr");
        emit AgentChanged(agent, newAgent);
        agent = newAgent;
    }

    function deposit(address token, uint256 amount) external {
        require(token == address(whsk) || token == address(musd), "AgentVault: bad token");
        require(IERC20V(token).transferFrom(msg.sender, address(this), amount), "AgentVault: deposit failed");
        _touchPeak();
    }

    function withdraw(address token, uint256 amount, address to) external onlyOwner {
        require(token == address(whsk) || token == address(musd), "AgentVault: bad token");
        require(IERC20V(token).transfer(to, amount), "AgentVault: withdraw failed");
    }

    /// @notice Vault net asset value in mUSD terms (1e18-scaled), using the
    /// AMM spot price for the WHSK leg.
    function nav() public view returns (uint256) {
        uint256 m = musd.balanceOf(address(this));
        uint256 w = whsk.balanceOf(address(this));
        if (w == 0) return m;
        uint256 price = amm.spotPriceAInB(); // mUSD per WHSK, 1e18-scaled
        return m + (w * price) / 1e18;
    }

    /// @notice Execute one trade through the AMM under the hard risk limits.
    /// @param buyWHSK true = spend mUSD to buy WHSK; false = sell WHSK for mUSD.
    /// @param amountIn amount of the input token (mUSD for buys, WHSK for sells).
    /// @param decisionHash hash of the off-chain decision record (signal inputs + rationale).
    function executeTrade(bool buyWHSK, uint256 amountIn, bytes32 decisionHash)
        external
        onlyAgent
        returns (uint256 amountOut)
    {
        require(!frozen, "AgentVault: frozen");
        require(amountIn > 0, "AgentVault: zero amount");
        _rollDay();
        require(tradesToday < MAX_TRADES_PER_DAY, "AgentVault: daily trade cap");

        uint256 navBefore = nav();
        // Drawdown breach: persist the freeze flag and skip the trade.
        // (A revert here would roll back the flag write, so the detecting
        // call must complete without executing the trade instead.)
        if (_drawdownBreached(navBefore)) {
            frozen = true;
            emit Frozen(navBefore, peakNav);
            return 0;
        }

        // Trade value in mUSD terms for the per-trade cap.
        uint256 valueInMusd;
        IERC20V tokenIn;
        if (buyWHSK) {
            tokenIn = musd;
            valueInMusd = amountIn;
        } else {
            tokenIn = whsk;
            uint256 price = amm.spotPriceAInB();
            valueInMusd = (amountIn * price) / 1e18;
        }
        require(valueInMusd * 10000 <= navBefore * MAX_TRADE_BPS, "AgentVault: trade exceeds 10% NAV cap");

        require(tokenIn.approve(address(amm), amountIn), "AgentVault: approve failed");
        amountOut = amm.swap(address(tokenIn), amountIn);

        tradesToday += 1;
        uint8 action = buyWHSK ? ACTION_BUY : ACTION_SELL;
        decisions.push(Decision(decisionHash, action, amountIn, amountOut, block.timestamp));
        emit TradeExecuted(decisions.length - 1, action, amountIn, amountOut, decisionHash);
        _touchPeak();
    }

    /// @notice Log a non-trade decision (HOLD) for a complete audit trail.
    function recordDecision(bytes32 decisionHash, uint256 amount) external onlyAgent {
        decisions.push(Decision(decisionHash, ACTION_HOLD, amount, 0, block.timestamp));
        emit DecisionLogged(decisions.length - 1, ACTION_HOLD, decisionHash);
    }

    function unfreeze() external onlyOwner {
        frozen = false;
        peakNav = nav();
        emit Unfrozen(peakNav);
    }

    function decisionsCount() external view returns (uint256) {
        return decisions.length;
    }

    function _rollDay() internal {
        uint256 today = block.timestamp / 1 days;
        if (today != currentDay) {
            currentDay = today;
            tradesToday = 0;
        }
    }

    function _touchPeak() internal {
        uint256 n = nav();
        if (n > peakNav) peakNav = n;
    }

    function _drawdownBreached(uint256 navNow) internal view returns (bool) {
        return peakNav > 0 && navNow * 10000 < peakNav * (10000 - MAX_DRAWDOWN_BPS);
    }

    /// @notice Anyone can sync the freeze flag when NAV has breached the
    /// drawdown limit (executeTrade also checks on every call).
    function checkAndFreeze() external returns (bool) {
        uint256 n = nav();
        if (_drawdownBreached(n)) {
            if (!frozen) {
                frozen = true;
                emit Frozen(n, peakNav);
            }
            return true;
        }
        return false;
    }
}
