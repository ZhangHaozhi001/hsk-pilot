// Build the static HSK Pilot dashboard (submission material).
//
// Usage:  node scripts/build-dashboard.mjs
// Reads:  logs/decisions-<chainId>.jsonl  (agent decision/trade log)
//         deployments/<chainId>.json     (contract addresses)
// Writes: dashboard/index.html           (fully static, no external assets)
//
// Re-run it whenever the decision log grows; the page is regenerated from
// the files above only - no number is hardcoded here.

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CHAIN_ID = process.env.CHAIN_ID || '177';
const EXPLORER = 'https://hsk.blockscout.com';
const REPO_URL = 'https://github.com/ZhangHaozhi001/hsk-pilot';

const deployment = JSON.parse(readFileSync(join(ROOT, 'deployments', `${CHAIN_ID}.json`), 'utf8'));
const logPath = join(ROOT, 'logs', `decisions-${CHAIN_ID}.jsonl`);
if (!existsSync(logPath)) {
  console.error(`decision log not found: ${logPath}`);
  process.exit(1);
}
const records = readFileSync(logPath, 'utf8')
  .split('\n')
  .filter((l) => l.trim().length > 0)
  .map((l) => JSON.parse(l));

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtPrice = (n) => (n == null ? '—' : String(parseFloat(Number(n).toFixed(6))));
const fmtNum = (n, dp = 4) => (n == null ? '—' : String(parseFloat(Number(n).toFixed(dp))));
const fmtTime = (ts) => new Date(ts).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
const shortHash = (h) => (h ? `${h.slice(0, 8)}…${h.slice(-6)}` : '—');
const txLink = (h) => (h ? `<a href="${EXPLORER}/tx/${h}" target="_blank" rel="noopener">${shortHash(h)} ↗</a>` : '—');
const addrLink = (a) => `<a href="${EXPLORER}/address/${a}" target="_blank" rel="noopener"><code>${a}</code></a>`;

// ---------- stats ----------
const trades = records.filter((r) => r.action === 'BUY' || r.action === 'SELL');
const navSeries = records.filter((r) => r.vault && typeof r.vault.navMusd === 'number')
  .map((r) => ({ ts: r.ts, nav: r.vault.navMusd }));
const latest = records[records.length - 1];
const latestNav = navSeries.length ? navSeries[navSeries.length - 1].nav : null;
const peakNav = navSeries.length ? Math.max(...navSeries.map((p) => p.nav)) : null;
const drawdown = latestNav != null && peakNav ? Math.max(0, (peakNav - latestNav) / peakNav) : null;

// ---------- NAV chart (inline SVG) ----------
function navChart(points) {
  const W = 960, H = 260, PL = 64, PR = 16, PT = 16, PB = 28;
  if (!points.length) return '<p class="muted">No decisions recorded yet.</p>';
  const navs = points.map((p) => p.nav);
  let min = Math.min(...navs), max = Math.max(...navs);
  if (min === max) { min -= 0.5; max += 0.5; }
  const pad = (max - min) * 0.08; min -= pad; max += pad;
  const x = (i) => PL + (points.length === 1 ? (W - PL - PR) / 2 : (i / (points.length - 1)) * (W - PL - PR));
  const y = (v) => PT + (1 - (v - min) / (max - min)) * (H - PT - PB);
  const line = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(p.nav).toFixed(1)}`).join(' ');
  const dots = points.map((p, i) => `<circle cx="${x(i).toFixed(1)}" cy="${y(p.nav).toFixed(1)}" r="3.5"><title>${esc(fmtTime(p.ts))} — NAV ${fmtNum(p.nav)} mUSD</title></circle>`).join('');
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Vault NAV chart">
  <line x1="${PL}" y1="${PT}" x2="${PL}" y2="${H - PB}" class="axis"/>
  <line x1="${PL}" y1="${H - PB}" x2="${W - PR}" y2="${H - PB}" class="axis"/>
  <text x="${PL - 8}" y="${y(max) + 4}" text-anchor="end" class="tick">${fmtNum(max, 2)}</text>
  <text x="${PL - 8}" y="${y(min) + 4}" text-anchor="end" class="tick">${fmtNum(min, 2)}</text>
  <text x="${PL}" y="${H - 8}" class="tick">${esc(fmtTime(points[0].ts))}</text>
  <text x="${W - PR}" y="${H - 8}" text-anchor="end" class="tick">${esc(fmtTime(points[points.length - 1].ts))}</text>
  <path d="${line}" class="navline"/>${dots}
</svg>`;
}

// ---------- trades / decisions table ----------
function amountCell(r) {
  if (r.action === 'SELL') return `${fmtNum(r.amountIn)} WHSK`;
  if (r.action === 'BUY') return `${fmtNum(r.amountIn)} mUSD`;
  return '—';
}
const rows = [...records].reverse().map((r, i) => `<tr>
  <td>${records.length - i}</td>
  <td>${esc(fmtTime(r.ts))}</td>
  <td><span class="badge ${esc(r.action)}">${esc(r.action)}</span>${r.dryRun ? ' <span class="muted">(dry run)</span>' : ''}</td>
  <td>${amountCell(r)}</td>
  <td>${fmtPrice(r.poolPrice)}</td>
  <td>${fmtPrice(r.marketPrice)}</td>
  <td>${r.deviation == null ? '—' : (r.deviation >= 0 ? '+' : '') + (r.deviation * 100).toFixed(2) + '%'}</td>
  <td>${esc(r.reason || '')}</td>
  <td>${txLink(r.txHash)}</td>
</tr>`).join('\n');

const contractRows = Object.entries(deployment.contracts)
  .map(([name, addr]) => `<tr><td>${esc(name)}</td><td>${addrLink(addr)}</td></tr>`).join('\n');

const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>HSK Pilot — live dashboard</title>
<style>
  body { font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; margin: 0; background: #0b0e14; color: #e6e9ef; }
  main { max-width: 1024px; margin: 0 auto; padding: 32px 20px 64px; }
  h1 { font-size: 28px; margin: 0 0 8px; } h2 { font-size: 19px; margin: 36px 0 12px; }
  p.lede { color: #aab2c0; line-height: 1.55; }
  .cards { display: flex; flex-wrap: wrap; gap: 12px; margin: 20px 0 4px; }
  .card { background: #141926; border: 1px solid #232a3d; border-radius: 10px; padding: 14px 18px; min-width: 150px; }
  .card .k { color: #8b94a7; font-size: 12px; text-transform: uppercase; letter-spacing: .06em; }
  .card .v { font-size: 22px; margin-top: 4px; }
  svg { width: 100%; height: auto; background: #10141f; border: 1px solid #232a3d; border-radius: 10px; }
  svg .axis { stroke: #2c3549; } svg .tick { fill: #8b94a7; font-size: 11px; }
  svg .navline { fill: none; stroke: #4da3ff; stroke-width: 2; } svg circle { fill: #4da3ff; }
  table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #232a3d; vertical-align: top; }
  th { color: #8b94a7; font-weight: 600; }
  a { color: #4da3ff; text-decoration: none; } a:hover { text-decoration: underline; }
  code { font-size: 12.5px; }
  .badge { padding: 2px 8px; border-radius: 20px; font-size: 12px; font-weight: 600; }
  .badge.SELL { background: #3d1f24; color: #ff8f9d; } .badge.BUY { background: #17351f; color: #7de79a; } .badge.HOLD { background: #262d40; color: #aab2c0; }
  .muted { color: #8b94a7; } footer { margin-top: 44px; color: #8b94a7; font-size: 13px; line-height: 1.6; }
  .frozen { color: #ff8f9d; font-weight: 700; }
  @media (max-width: 640px) { main { padding: 20px 12px 40px; } h1 { font-size: 22px; } .card { min-width: 42%; flex: 1; } table { display: block; overflow-x: auto; } th, td { padding: 6px; } }
</style>
</head>
<body>
<main>
  <h1>HSK Pilot — live dashboard</h1>
  <p class="lede">HSK Pilot is an autonomous mean-reversion trading agent, live on HSK Chain
  mainnet (chain ${deployment.chainId}). It watches the real HSK/USDT market price, trades a
  self-hosted AMM pool when the pool price deviates by &plusmn;2% or more, enforces hard risk
  limits in the vault contract, and stores the hash of every decision on chain — every row
  below links to the block explorer so anyone can verify it.</p>

  <div class="cards">
    <div class="card"><div class="k">Vault NAV (mUSD)</div><div class="v">${latestNav == null ? '—' : fmtNum(latestNav)}</div></div>
    <div class="card"><div class="k">Peak NAV</div><div class="v">${peakNav == null ? '—' : fmtNum(peakNav)}</div></div>
    <div class="card"><div class="k">Drawdown from peak</div><div class="v">${drawdown == null ? '—' : (drawdown * 100).toFixed(2) + '%'}</div></div>
    <div class="card"><div class="k">Trades executed</div><div class="v">${trades.length}</div></div>
    <div class="card"><div class="k">Decisions logged</div><div class="v">${records.length}</div></div>
    <div class="card"><div class="k">Vault status</div><div class="v">${latest && latest.vault && latest.vault.frozen ? '<span class="frozen">FROZEN</span>' : 'Active'}</div></div>
  </div>

  <h2>Vault NAV over time</h2>
  ${navChart(navSeries)}
  <p class="muted">NAV is the AgentVault balance (WHSK + mUSD) valued at the pool spot price,
  snapshotted at each decision before that decision executes. mUSD is a team-issued test
  stablecoin — see the README's honest-disclosure section.</p>

  <h2>Decisions &amp; trades</h2>
  <table>
    <thead><tr><th>#</th><th>Time</th><th>Action</th><th>Amount in</th><th>Pool price</th><th>Market price</th><th>Deviation</th><th>Reason</th><th>Transaction</th></tr></thead>
    <tbody>
${rows}
    </tbody>
  </table>
  <p class="muted">Amount in: WHSK for sells, mUSD for buys (the vault's input token).
  HOLD rows record the decision hash on chain without trading. Prices in mUSD per WHSK.</p>

  <h2>Contracts (HSK mainnet, chain ${deployment.chainId})</h2>
  <table>
    <thead><tr><th>Contract</th><th>Address (Blockscout)</th></tr></thead>
    <tbody>
${contractRows}
      <tr><td>Deployer / owner</td><td>${addrLink(deployment.deployer)}</td></tr>
      <tr><td>Agent wallet</td><td>${addrLink(deployment.agent)}</td></tr>
    </tbody>
  </table>

  <footer>
    Data source: <code>logs/decisions-${CHAIN_ID}.jsonl</code> (${records.length} record${records.length === 1 ? '' : 's'})
    and <code>deployments/${CHAIN_ID}.json</code>, read verbatim by <code>scripts/build-dashboard.mjs</code>.
    Regenerate with <code>node scripts/build-dashboard.mjs</code>.<br>
    Code &amp; README: <a href="${REPO_URL}">${REPO_URL}</a> · Explorer: <a href="${EXPLORER}">${EXPLORER}</a><br>
    Generated ${new Date().toISOString().replace('T', ' ').slice(0, 19)} UTC.
  </footer>
</main>
</body>
</html>
`;

const outDir = join(ROOT, 'dashboard');
mkdirSync(outDir, { recursive: true });
const outPath = join(outDir, 'index.html');
writeFileSync(outPath, html);
console.log(`dashboard written: ${outPath} (${records.length} records, ${trades.length} trades, latest NAV ${latestNav})`);
