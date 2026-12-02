// Fund the agent + keeper wallets with native HSK gas money from the deployer.
// Usage: DEPLOYER_KEY_FILE=... AGENT_KEY_FILE=... KEEPER_KEY_FILE=... CHAIN_ID=177 node scripts/fund-wallets.mjs
// Amounts: AGENT_GAS (default 2 HSK), KEEPER_GAS (default 1 HSK). Skips a wallet that already has >= target.
import { readFileSync } from 'node:fs';
import { createPublicClient, createWalletClient, http, parseEther, formatEther } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const CHAIN_ID = Number(process.env.CHAIN_ID || 177);
const RPC_URL = process.env.RPC_URL || (CHAIN_ID === 177 ? 'https://mainnet.hsk.xyz' : 'https://testnet.hsk.xyz');
const load = (f) => { const k = readFileSync(f, 'utf8').trim(); return privateKeyToAccount(k.startsWith('0x') ? k : '0x' + k); };
const deployer = load(process.env.DEPLOYER_KEY_FILE);
const agent = load(process.env.AGENT_KEY_FILE);
const keeper = load(process.env.KEEPER_KEY_FILE);

const chain = { id: CHAIN_ID, name: `HSK ${CHAIN_ID}`, nativeCurrency: { name: 'HSK', symbol: 'HSK', decimals: 18 }, rpcUrls: { default: { http: [RPC_URL] } } };
const pub = createPublicClient({ chain, transport: http(RPC_URL) });
const wallet = createWalletClient({ account: deployer, chain, transport: http(RPC_URL) });

const bal = async (a) => Number(formatEther(await pub.getBalance({ address: a })));
console.log(`deployer ${deployer.address} balance: ${await bal(deployer.address)} HSK`);
for (const [name, acct, target] of [['agent', agent, Number(process.env.AGENT_GAS || 2)], ['keeper', keeper, Number(process.env.KEEPER_GAS || 1)]]) {
  const b = await bal(acct.address);
  console.log(`${name} ${acct.address} balance: ${b} HSK (target ${target})`);
  if (b >= target) { console.log(`${name}: already funded, skip`); continue; }
  const hash = await wallet.sendTransaction({ to: acct.address, value: parseEther(String(target - b)) });
  const rc = await pub.waitForTransactionReceipt({ hash });
  console.log(`${name}: funded ${target - b} HSK, tx ${hash}, status ${rc.status}`);
}
console.log(`deployer balance after: ${await bal(deployer.address)} HSK`);
