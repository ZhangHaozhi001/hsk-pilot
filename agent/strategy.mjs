// Pure strategy logic for HSK Pilot (no I/O) - unit-testable.
//
// Mean reversion on the deviation between the self-hosted AMM pool price
// and the real HSK/USDT market price (CEX public API):
//   pool price >= market * (1 + threshold)  -> SELL a fixed slice of WHSK
//   pool price <= market * (1 - threshold)  -> BUY WHSK with a fixed slice of mUSD
//   otherwise                               -> HOLD
// Trade size = sizeFraction of vault NAV (per the on-chain 10% cap, the
// off-chain default is 5%). A cooldown prevents churn.

export const DEFAULTS = {
  threshold: 0.02, // 2% deviation triggers a trade
  sizeFraction: 0.05, // 5% of NAV per trade
  cooldownMs: 5 * 60 * 1000, // 5 minutes between trades
};

/**
 * @param {object} input
 * @param {number} input.poolPrice   mUSD per WHSK from the AMM (human units)
 * @param {number} input.marketPrice USD per HSK from the CEX (human units)
 * @param {number} input.navMusd     vault NAV in mUSD (human units)
 * @param {number} input.musdBal     vault mUSD balance (human units)
 * @param {number} input.whskBal     vault WHSK balance (human units)
 * @param {number} input.now         ms timestamp
 * @param {number} input.lastTradeAt ms timestamp of last trade (0 if none)
 * @param {object} [cfg]
 * @returns {{action:'BUY'|'SELL'|'HOLD', amountIn:number, deviation:number, reason:string}}
 *   amountIn is in the input token's human units (mUSD for BUY, WHSK for SELL).
 */
export function decide(input, cfg = DEFAULTS) {
  const { poolPrice, marketPrice, navMusd, musdBal, whskBal, now, lastTradeAt } = input;
  if (![poolPrice, marketPrice, navMusd, musdBal, whskBal, now, lastTradeAt].every(Number.isFinite)
      || !(poolPrice > 0) || !(marketPrice > 0) || navMusd < 0 || musdBal < 0 || whskBal < 0) {
    // NaN NAV/balance previously slipped past `amountIn <= 0` and
    // produced a BUY/SELL with amountIn=NaN.
    return { action: 'HOLD', amountIn: 0, deviation: 0, reason: 'missing/invalid input' };
  }
  const deviation = poolPrice / marketPrice - 1;
  if (now - lastTradeAt < cfg.cooldownMs) {
    return { action: 'HOLD', amountIn: 0, deviation, reason: 'cooldown' };
  }
  if (deviation >= cfg.threshold) {
    // Pool overprices WHSK vs the real market -> sell WHSK into the pool.
    const targetMusdValue = navMusd * cfg.sizeFraction;
    const amountIn = Math.min(targetMusdValue / poolPrice, whskBal);
    if (amountIn <= 0) return { action: 'HOLD', amountIn: 0, deviation, reason: 'no WHSK balance' };
    return { action: 'SELL', amountIn, deviation, reason: `pool ${(deviation * 100).toFixed(2)}% above market` };
  }
  if (deviation <= -cfg.threshold) {
    // Pool underprices WHSK -> buy WHSK with mUSD.
    const amountIn = Math.min(navMusd * cfg.sizeFraction, musdBal);
    if (amountIn <= 0) return { action: 'HOLD', amountIn: 0, deviation, reason: 'no mUSD balance' };
    return { action: 'BUY', amountIn, deviation, reason: `pool ${(deviation * 100).toFixed(2)}% below market` };
  }
  return { action: 'HOLD', amountIn: 0, deviation, reason: 'deviation inside band' };
}

/** Keeper rule: if the pool drifts > band from market and the agent is
 *  idle, the keeper (separate wallet/funds) trades against the drift to
 *  pull the pool price back toward the market, like an outside arbitrageur. */
export function keeperDecide({ poolPrice, marketPrice }, band = 0.05) {
  if (!Number.isFinite(poolPrice) || !Number.isFinite(marketPrice) || !(poolPrice > 0) || !(marketPrice > 0) || !Number.isFinite(band)) return { action: 'HOLD', deviation: 0 };
  const deviation = poolPrice / marketPrice - 1;
  if (deviation > band) return { action: 'SELL', deviation }; // sell WHSK into pool to push price down
  if (deviation < -band) return { action: 'BUY', deviation }; // buy WHSK from pool to push price up
  return { action: 'HOLD', deviation };
}
