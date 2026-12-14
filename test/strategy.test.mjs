import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, keeperDecide, DEFAULTS } from '../agent/strategy.mjs';

const base = {
  poolPrice: 0.08, marketPrice: 0.08, navMusd: 1000, musdBal: 500, whskBal: 6250,
  now: 10 * 60 * 1000, lastTradeAt: 0,
};

test('inside band -> HOLD', () => {
  const d = decide({ ...base, poolPrice: 0.0808 });
  assert.equal(d.action, 'HOLD');
});

test('pool 3% above market -> SELL 5% of NAV worth of WHSK', () => {
  const d = decide({ ...base, poolPrice: 0.0824 });
  assert.equal(d.action, 'SELL');
  // 5% of 1000 = 50 mUSD worth -> 50 / 0.0824 WHSK
  assert.ok(Math.abs(d.amountIn - 50 / 0.0824) < 1e-9);
});

test('pool 3% below market -> BUY with 5% of NAV in mUSD', () => {
  const d = decide({ ...base, poolPrice: 0.0776 });
  assert.equal(d.action, 'BUY');
  assert.equal(d.amountIn, 50);
});

test('cooldown blocks trades', () => {
  const d = decide({ ...base, poolPrice: 0.09, now: 1000, lastTradeAt: 999 });
  assert.equal(d.action, 'HOLD');
  assert.equal(d.reason, 'cooldown');
});

test('SELL capped by WHSK balance', () => {
  const d = decide({ ...base, poolPrice: 0.16, whskBal: 10 });
  assert.equal(d.action, 'SELL');
  assert.equal(d.amountIn, 10);
});

test('BUY capped by mUSD balance', () => {
  const d = decide({ ...base, poolPrice: 0.04, musdBal: 5 });
  assert.equal(d.action, 'BUY');
  assert.equal(d.amountIn, 5);
});

test('missing price -> HOLD', () => {
  assert.equal(decide({ ...base, marketPrice: 0 }).action, 'HOLD');
});

test('keeper only acts beyond 5% band', () => {
  assert.equal(keeperDecide({ poolPrice: 0.083, marketPrice: 0.08 }).action, 'HOLD');
  assert.equal(keeperDecide({ poolPrice: 0.085, marketPrice: 0.08 }).action, 'SELL');
  assert.equal(keeperDecide({ poolPrice: 0.075, marketPrice: 0.08 }).action, 'BUY');
});

test('defaults match the design doc', () => {
  assert.equal(DEFAULTS.threshold, 0.02);
  assert.equal(DEFAULTS.sizeFraction, 0.05);
});

test('NaN NAV/balance -> HOLD, never NaN amount trade', () => {
  for (const bad of [{navMusd:NaN},{musdBal:NaN},{whskBal:Infinity},{now:NaN},{navMusd:-5}]) {
    const d = decide({ ...base, poolPrice: 0.04, ...bad });
    assert.equal(d.action, 'HOLD'); assert.equal(d.amountIn, 0);
  }
  assert.equal(keeperDecide({ poolPrice: NaN, marketPrice: 0.08 }).action, 'HOLD');
});
