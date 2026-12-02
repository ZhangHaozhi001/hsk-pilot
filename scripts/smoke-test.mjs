// End-to-end smoke test (not part of `npm test`):
// local ganache (chainId 133) -> scripts/deploy.mjs -> one live agent tick
// against a stubbed market-price feed -> assert an on-chain SELL happened.
// Run: node scripts/smoke-test.mjs
import { spawn } from 'node:child_process';
import { writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import ganache from 'ganache';
import { createPublicClient, http, parseAbi } from 'viem';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const MNEMONIC = 'test test test test test test test test test test test junk';
// Well-known private keys for accounts 0 and 1 of the test mnemonic.
const DEPLOYER_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const AGENT_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const AGENT_ADDR = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';

const server = ganache.server({ wallet: { mnemonic: MNEMONIC, totalAccounts: 4, defaultBalance: 100000 }, chain: { chainId: 133 }, logging: { quiet: true } });
await new Promise((res) => server.listen(0, res));
const rpc = `http://127.0.0.1:${server.address().port}`;
console.log('ganache at', rpc);

writeFileSync('/tmp/hsk-deployer.key', DEPLOYER_KEY);
writeFileSync('/tmp/hsk-agent.key', AGENT_KEY);

await new Promise((resolve, reject) => {
  const p = spawn('node', ['scripts/deploy.mjs'], {
    cwd: root,
    env: { ...process.env, CHAIN_ID: '133', RPC_URL: rpc, DEPLOYER_KEY_FILE: '/tmp/hsk-deployer.key', AGENT_ADDRESS: AGENT_ADDR, MARKET_PRICE: '0.08', SEED_WHSK: '200', VAULT_WHSK: '50' },
    stdio: 'inherit',
  });
  p.on('exit', (c) => (c === 0 ? resolve() : reject(new Error('deploy failed'))));
});

// Stub market price: 0.07 vs pool 0.08 -> deviation +14% -> agent must SELL.
const stub = createServer((req, res) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify([{ last: '0.07' }])); });
await new Promise((res) => stub.listen(0, res));
const stubUrl = `http://127.0.0.1:${stub.address().port}/ticker`;

process.env.CHAIN_ID = '133';
process.env.RPC_URL = rpc;
process.env.DEPLOYMENT_FILE = join(root, 'deployments', '133.json');
process.env.AGENT_KEY_FILE = '/tmp/hsk-agent.key';
process.env.MARKET_API_URL = stubUrl;
process.env.LOG_FILE = '/tmp/hsk-decisions.jsonl';
if (existsSync('/tmp/hsk-decisions.jsonl')) rmSync('/tmp/hsk-decisions.jsonl');

const { tick } = await import('../agent/agent.mjs');
const rec = await tick();
console.log('tick record:', JSON.stringify(rec));
if (rec.action !== 'SELL') throw new Error(`expected SELL, got ${rec.action}`);
if (!rec.txHash) throw new Error('expected an on-chain tx hash');

const dep = JSON.parse(readFileSync(join(root, 'deployments', '133.json'), 'utf8'));
const chain = { id: 133, name: 'ganache', nativeCurrency: { name: 'HSK', symbol: 'HSK', decimals: 18 }, rpcUrls: { default: { http: [rpc] } } };
const pub = createPublicClient({ chain, transport: http(rpc) });
const VAULT = parseAbi(['function decisionsCount() view returns (uint256)', 'function decisions(uint256) view returns (bytes32,uint8,uint256,uint256,uint256)']);
const count = await pub.readContract({ address: dep.contracts.AgentVault, abi: VAULT, functionName: 'decisionsCount' });
const d = await pub.readContract({ address: dep.contracts.AgentVault, abi: VAULT, functionName: 'decisions', args: [count - 1n] });
if (d[0] !== rec.hash) throw new Error('on-chain decision hash does not match the logged record hash');
if (d[1] !== 2) throw new Error(`expected on-chain action SELL(2), got ${d[1]}`);
console.log(`SMOKE OK: agent SELL executed on chain; decision hash verified (decisions=${count})`);

stub.close();
await server.close();
