// Post-deployment reconciliation for HSK Pilot (read-only + one eth_call to checkAndFreeze).
// Usage: CHAIN_ID=177 DEPLOYER_KEY_FILE=... AGENT_KEY_FILE=... KEEPER_KEY_FILE=... node scripts/verify-mainnet.mjs
// Compares chain state against deployments/<chainId>.json and the agent decision log:
//   - deployer/agent/keeper native balances
//   - pool reserves + spot price
//   - vault: owner, agent, frozen, peakNav, NAV, token balances, decisions[] (hash vs local log)
//   - checkAndFreeze simulated via eth_call (no state change)
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, http, formatEther, formatUnits, parseAbi } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const CHAIN_ID = Number(process.env.CHAIN_ID || 177);
const RPC_URL = process.env.RPC_URL || (CHAIN_ID === 177 ? 'https://mainnet.hsk.xyz' : 'https://testnet.hsk.xyz');
const dep = JSON.parse(readFileSync(join(root, 'deployments', `${CHAIN_ID}.json`), 'utf8'));
const { MockUSD, WHSK, MiniAMM, AgentVault } = dep.contracts;
const load = (f) => { const k = readFileSync(f, 'utf8').trim(); return privateKeyToAccount(k.startsWith('0x') ? k : '0x' + k); };
const deployer = load(process.env.DEPLOYER_KEY_FILE);
const agent = load(process.env.AGENT_KEY_FILE);
const keeper = load(process.env.KEEPER_KEY_FILE);

const chain = { id: CHAIN_ID, name: `HSK ${CHAIN_ID}`, nativeCurrency: { name: 'HSK', symbol: 'HSK', decimals: 18 }, rpcUrls: { default: { http: [RPC_URL] } } };
const pub = createPublicClient({ chain, transport: http(RPC_URL) });

const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)']);
const AMM = parseAbi(['function getReserves() view returns (uint256,uint256)', 'function spotPriceAInB() view returns (uint256)']);
const VAULT = parseAbi([
  'function owner() view returns (address)', 'function agent() view returns (address)',
  'function frozen() view returns (bool)', 'function peakNav() view returns (uint256)',
  'function nav() view returns (uint256)', 'function tradesToday() view returns (uint256)',
  'function decisionsCount() view returns (uint256)',
  'function decisions(uint256) view returns (bytes32,uint8,uint256,uint256,uint256)',
  'function checkAndFreeze() returns (bool)',
]);
const f18 = (v) => Number(formatUnits(v, 18));

const out = {};
out.balances = {
  deployer: Number(formatEther(await pub.getBalance({ address: deployer.address }))),
  agent: Number(formatEther(await pub.getBalance({ address: agent.address }))),
  keeper: Number(formatEther(await pub.getBalance({ address: keeper.address }))),
};
const reserves = await pub.readContract({ address: MiniAMM, abi: AMM, functionName: 'getReserves' });
const spot = await pub.readContract({ address: MiniAMM, abi: AMM, functionName: 'spotPriceAInB' });
out.pool = { reserveWHSK: f18(reserves[0]), reserveMUSD: f18(reserves[1]), spotPrice: f18(spot) };
const [owner, vAgent, frozen, peakNav, nav, tradesToday, dCount, vWhsk, vMusd] = await Promise.all([
  pub.readContract({ address: AgentVault, abi: VAULT, functionName: 'owner' }),
  pub.readContract({ address: AgentVault, abi: VAULT, functionName: 'agent' }),
  pub.readContract({ address: AgentVault, abi: VAULT, functionName: 'frozen' }),
  pub.readContract({ address: AgentVault, abi: VAULT, functionName: 'peakNav' }),
  pub.readContract({ address: AgentVault, abi: VAULT, functionName: 'nav' }),
  pub.readContract({ address: AgentVault, abi: VAULT, functionName: 'tradesToday' }),
  pub.readContract({ address: AgentVault, abi: VAULT, functionName: 'decisionsCount' }),
  pub.readContract({ address: WHSK, abi: ERC20, functionName: 'balanceOf', args: [AgentVault] }),
  pub.readContract({ address: MockUSD, abi: ERC20, functionName: 'balanceOf', args: [AgentVault] }),
]);
out.vault = {
  owner, agent: vAgent, frozen, peakNavMusd: f18(peakNav), navMusd: f18(nav),
  tradesToday: Number(tradesToday), decisionsCount: Number(dCount),
  whskBal: f18(vWhsk), musdBal: f18(vMusd),
  agentMatches: vAgent.toLowerCase() === agent.address.toLowerCase(),
  ownerMatches: owner.toLowerCase() === deployer.address.toLowerCase(),
};
out.decisions = [];
for (let i = 0; i < Number(dCount); i++) {
  const d = await pub.readContract({ address: AgentVault, abi: VAULT, functionName: 'decisions', args: [BigInt(i)] });
  out.decisions.push({ index: i, hash: d[0], action: Number(d[1]), amountIn: f18(d[2]), amountOut: f18(d[3]), timestamp: Number(d[4]) });
}
// Cross-check on-chain decision hashes against the local agent log.
const logFile = process.env.LOG_FILE || join(root, 'logs', `decisions-${CHAIN_ID}.jsonl`);
out.logCheck = { logFile, exists: existsSync(logFile), matched: [] };
if (out.logCheck.exists) {
  const lines = readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  for (const d of out.decisions) {
    const m = lines.find((l) => l.hash === d.hash);
    out.logCheck.matched.push({ index: d.index, hashInLog: Boolean(m), logTxHash: m ? m.txHash : null, logAction: m ? m.action : null });
  }
}
// Freeze function availability: simulate checkAndFreeze via eth_call (no state change).
try {
  const r = await pub.simulateContract({ address: AgentVault, abi: VAULT, functionName: 'checkAndFreeze', account: deployer.address });
  out.checkAndFreezeSim = { ok: true, wouldReturn: r.result };
} catch (e) {
  out.checkAndFreezeSim = { ok: false, error: String(e.message || e).slice(0, 200) };
}
console.log(JSON.stringify(out, null, 2));
