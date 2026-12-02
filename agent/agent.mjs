// HSK Pilot agent - mean-reversion trader on the self-hosted MiniAMM.
//
// Loop (every LOOP_MS): fetch the real HSK/USDT market price from a CEX
// public API -> read pool reserves -> decide (strategy.mjs) -> pre-check
// risk off-chain -> execute through AgentVault (which re-checks the hard
// limits on chain) -> append a JSON decision record whose keccak hash is
// the value stored on chain, so the audit trail cannot be rewritten.
//
// Modes:
//   --dry-run   never sends transactions; decisions are only logged.
//   (default)   live: trades through the vault with the agent key.
//
// Config via env (see .env.example):
//   RPC_URL, CHAIN_ID, DEPLOYMENT_FILE (default deployments/<chainId>.json)
//   AGENT_KEY_FILE  - file containing the agent private key (0600)
//   KEEPER_KEY_FILE - optional keeper key file; empty disables the keeper
//   MARKET_API      - 'gate' (default) or 'htx'
//   LOOP_MS         - default 30000

import { readFileSync, appendFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createPublicClient, createWalletClient, http, parseUnits, formatUnits,
  keccak256, toHex, parseAbi,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { decide, keeperDecide, DEFAULTS } from './strategy.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const DRY_RUN = process.argv.includes('--dry-run');
const CHAIN_ID = Number(process.env.CHAIN_ID || 133);
const RPC_URL = process.env.RPC_URL || (CHAIN_ID === 177 ? 'https://mainnet.hsk.xyz' : 'https://testnet.hsk.xyz');
const LOOP_MS = Number(process.env.LOOP_MS || 30000);
const LOG_FILE = process.env.LOG_FILE || join(root, 'logs', 'decisions.jsonl');

const deployment = JSON.parse(
  readFileSync(process.env.DEPLOYMENT_FILE || join(root, 'deployments', `${CHAIN_ID}.json`), 'utf8'),
);
const { MockUSD, WHSK, MiniAMM, AgentVault } = deployment.contracts;

const ERC20_ABI = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function approve(address,uint256) returns (bool)',
]);
const AMM_ABI = parseAbi([
  'function getReserves() view returns (uint256,uint256)',
  'function spotPriceAInB() view returns (uint256)',
  'function swap(address,uint256) returns (uint256)',
]);
const VAULT_ABI = parseAbi([
  'function executeTrade(bool,uint256,bytes32) returns (uint256)',
  'function recordDecision(bytes32,uint256)',
  'function nav() view returns (uint256)',
  'function frozen() view returns (bool)',
]);

const chain = { id: CHAIN_ID, name: `HSK ${CHAIN_ID === 177 ? 'Mainnet' : 'Testnet'}`, nativeCurrency: { name: 'HSK', symbol: 'HSK', decimals: 18 }, rpcUrls: { default: { http: [RPC_URL] } } };
const pub = createPublicClient({ chain, transport: http(RPC_URL) });

function loadKey(envName) {
  const file = process.env[envName];
  if (!file || !existsSync(file)) return null;
  const key = readFileSync(file, 'utf8').trim();
  return privateKeyToAccount(key.startsWith('0x') ? key : '0x' + key);
}
const agentAccount = DRY_RUN ? null : loadKey('AGENT_KEY_FILE');
const keeperAccount = DRY_RUN ? null : loadKey('KEEPER_KEY_FILE');
if (!DRY_RUN && !agentAccount) {
  console.error('AGENT_KEY_FILE missing/unreadable (required unless --dry-run)');
  process.exit(1);
}
const agentWallet = agentAccount ? createWalletClient({ account: agentAccount, chain, transport: http(RPC_URL) }) : null;
const keeperWallet = keeperAccount ? createWalletClient({ account: keeperAccount, chain, transport: http(RPC_URL) }) : null;

export async function fetchMarketPrice() {
  // Optional override (used by the local smoke test): any URL returning
  // Gate-shaped JSON ([{"last": "0.08"}]).
  if (process.env.MARKET_API_URL) {
    const r = await fetch(process.env.MARKET_API_URL);
    const j = await r.json();
    const p = Number(Array.isArray(j) ? j[0]?.last : NaN);
    if (!(p > 0)) throw new Error('MARKET_API_URL price unavailable');
    return p;
  }
  const api = (process.env.MARKET_API || 'gate').toLowerCase();
  if (api === 'htx') {
    const r = await fetch('https://api.huobi.pro/market/detail/merged?symbol=hskusdt');
    const j = await r.json();
    const p = Number(j?.tick?.close);
    if (!(p > 0)) throw new Error('HTX price unavailable');
    return p;
  }
  const r = await fetch('https://api.gateio.ws/api/v4/spot/tickers?currency_pair=HSK_USDT');
  const j = await r.json();
  const p = Number(Array.isArray(j) ? j[0]?.last : NaN);
  if (!(p > 0)) throw new Error('Gate price unavailable');
  return p;
}

async function readState() {
  const [reserves, spot, musdBal, whskBal, nav, frozen] = await Promise.all([
    pub.readContract({ address: MiniAMM, abi: AMM_ABI, functionName: 'getReserves' }),
    pub.readContract({ address: MiniAMM, abi: AMM_ABI, functionName: 'spotPriceAInB' }),
    pub.readContract({ address: MockUSD, abi: ERC20_ABI, functionName: 'balanceOf', args: [AgentVault] }),
    pub.readContract({ address: WHSK, abi: ERC20_ABI, functionName: 'balanceOf', args: [AgentVault] }),
    pub.readContract({ address: AgentVault, abi: VAULT_ABI, functionName: 'nav' }),
    pub.readContract({ address: AgentVault, abi: VAULT_ABI, functionName: 'frozen' }),
  ]);
  return {
    reserveA: Number(formatUnits(reserves[0], 18)),
    reserveB: Number(formatUnits(reserves[1], 18)),
    poolPrice: Number(formatUnits(spot, 18)),
    musdBal: Number(formatUnits(musdBal, 18)),
    whskBal: Number(formatUnits(whskBal, 18)),
    navMusd: Number(formatUnits(nav, 18)),
    frozen,
  };
}

function logRecord(rec) {
  appendFileSync(LOG_FILE, JSON.stringify(rec) + '\n');
  console.log(JSON.stringify(rec));
}

let lastTradeAt = 0;

export async function tick(now = Date.now()) {
  const marketPrice = await fetchMarketPrice();
  const s = await readState();
  const d = decide(
    { poolPrice: s.poolPrice, marketPrice, navMusd: s.navMusd, musdBal: s.musdBal, whskBal: s.whskBal, now, lastTradeAt },
    DEFAULTS,
  );
  const record = {
    ts: new Date(now).toISOString(),
    chainId: CHAIN_ID,
    marketPrice,
    poolPrice: s.poolPrice,
    deviation: d.deviation,
    action: d.action,
    amountIn: d.amountIn,
    reason: d.reason,
    vault: { navMusd: s.navMusd, musdBal: s.musdBal, whskBal: s.whskBal, frozen: s.frozen },
    txHash: null,
    dryRun: DRY_RUN,
  };
  // Canonical hash of the decision inputs - this exact hash goes on chain.
  record.hash = keccak256(toHex(JSON.stringify({ ...record, hash: undefined, txHash: undefined })));

  if (s.frozen) {
    record.reason = 'vault frozen (drawdown) - no trade';
    logRecord(record);
    return record;
  }
  if (d.action === 'HOLD') {
    if (!DRY_RUN) {
      const hash = await agentWallet.writeContract({
        address: AgentVault, abi: VAULT_ABI, functionName: 'recordDecision',
        args: [record.hash, 0n],
      });
      record.txHash = hash;
    }
    logRecord(record);
    return record;
  }
  if (DRY_RUN) {
    logRecord(record);
    return record;
  }
  const amountInWei = parseUnits(d.amountIn.toFixed(18), 18);
  const hash = await agentWallet.writeContract({
    address: AgentVault, abi: VAULT_ABI, functionName: 'executeTrade',
    args: [d.action === 'BUY', amountInWei, record.hash],
  });
  record.txHash = hash;
  await pub.waitForTransactionReceipt({ hash });
  lastTradeAt = now;
  logRecord(record);

  // Keeper: only when the agent did not trade and drift is beyond the band.
  if (keeperWallet) {
    const k = keeperDecide({ poolPrice: s.poolPrice, marketPrice });
    if (k.action !== 'HOLD') await keeperTrade(k, s, marketPrice);
  }
  return record;
}

async function keeperTrade(k, s, marketPrice) {
  // Small fixed keeper size: 1% of pool reserve of the input token.
  try {
    if (k.action === 'SELL') {
      const amt = parseUnits((s.reserveA * 0.01).toFixed(18), 18);
      await keeperWallet.writeContract({ address: WHSK, abi: ERC20_ABI, functionName: 'approve', args: [MiniAMM, amt] });
      await keeperWallet.writeContract({ address: MiniAMM, abi: AMM_ABI, functionName: 'swap', args: [WHSK, amt] });
    } else {
      const amt = parseUnits((s.reserveB * 0.01).toFixed(18), 18);
      await keeperWallet.writeContract({ address: MockUSD, abi: ERC20_ABI, functionName: 'approve', args: [MiniAMM, amt] });
      await keeperWallet.writeContract({ address: MiniAMM, abi: AMM_ABI, functionName: 'swap', args: [MockUSD, amt] });
    }
    console.log(`keeper ${k.action} deviation=${(k.deviation * 100).toFixed(2)}% market=${marketPrice}`);
  } catch (e) {
    console.error('keeper trade failed:', e.message);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  console.log(`HSK Pilot agent starting (chain ${CHAIN_ID}, ${DRY_RUN ? 'DRY RUN' : 'LIVE'}, loop ${LOOP_MS}ms)`);
  const run = async () => {
    try { await tick(); } catch (e) { console.error('tick failed:', e.message); }
  };
  await run();
  setInterval(run, LOOP_MS);
}
