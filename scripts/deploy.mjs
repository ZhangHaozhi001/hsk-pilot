// Deploy HSK Pilot contracts + seed the pool + fund the vault.
//
// Usage:
//   DEPLOYER_KEY_FILE=/path/key CHAIN_ID=133 node scripts/deploy.mjs
// Env:
//   RPC_URL            default per chain (133 testnet / 177 mainnet)
//   CHAIN_ID           133 (testnet) or 177 (mainnet) - REQUIRED, no default
//   DEPLOYER_KEY_FILE  file with the deployer private key (0600)
//   AGENT_ADDRESS      agent address for the vault (default: deployer)
//   SEED_WHSK          seed liquidity WHSK amount  (default 200)
//   SEED_MUSD          seed liquidity mUSD amount  (default: 200 * MARKET_PRICE)
//   MARKET_PRICE       HSK price in USD for seed ratio (default 0.08)
//   VAULT_WHSK         WHSK funded into the vault  (default 50)
//   VAULT_MUSD         mUSD funded into the vault  (default 50 * MARKET_PRICE * 20 = balanced by price)
// Output: deployments/<chainId>.json
//
// NOTE: mainnet (177) deployment is a deliberate, separately approved step.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createWalletClient, http, parseUnits, parseAbi } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const CHAIN_ID = Number(process.env.CHAIN_ID);
if (![133, 177].includes(CHAIN_ID)) {
  console.error('Set CHAIN_ID to 133 (testnet) or 177 (mainnet).');
  process.exit(1);
}
const RPC_URL = process.env.RPC_URL || (CHAIN_ID === 177 ? 'https://mainnet.hsk.xyz' : 'https://testnet.hsk.xyz');
const MARKET_PRICE = Number(process.env.MARKET_PRICE || 0.08);
const SEED_WHSK = process.env.SEED_WHSK || '200';
const SEED_MUSD = process.env.SEED_MUSD || String(Number(SEED_WHSK) * MARKET_PRICE);
const VAULT_WHSK = process.env.VAULT_WHSK || '50';
const VAULT_MUSD = process.env.VAULT_MUSD || String(Number(VAULT_WHSK) * MARKET_PRICE);

const keyRaw = readFileSync(process.env.DEPLOYER_KEY_FILE, 'utf8').trim();
const deployer = privateKeyToAccount(keyRaw.startsWith('0x') ? keyRaw : '0x' + keyRaw);
const agentAddress = process.env.AGENT_ADDRESS || deployer.address;

const chain = { id: CHAIN_ID, name: `HSK ${CHAIN_ID}`, nativeCurrency: { name: 'HSK', symbol: 'HSK', decimals: 18 }, rpcUrls: { default: { http: [RPC_URL] } } };
const pub = createPublicClient({ chain, transport: http(RPC_URL) });
const wallet = createWalletClient({ account: deployer, chain, transport: http(RPC_URL) });

const ERC20_ABI = parseAbi([
  'function approve(address,uint256) returns (bool)',
  'function balanceOf(address) view returns (uint256)',
]);
const artifact = (name) => JSON.parse(readFileSync(join(root, 'build', `${name}.json`), 'utf8'));

async function deploy(name, args = []) {
  const { abi, bytecode } = artifact(name);
  const hash = await wallet.deployContract({ abi, bytecode, args });
  const receipt = await pub.waitForTransactionReceipt({ hash });
  console.log(`${name}: ${receipt.contractAddress} (tx ${hash})`);
  return receipt.contractAddress;
}

const musd = await deploy('MockUSD');
const whsk = await deploy('WHSK');
const amm = await deploy('MiniAMM', [whsk, musd]);
const vault = await deploy('AgentVault', [amm, whsk, musd, agentAddress]);

// Mint mUSD to deployer, wrap native HSK, seed the pool, fund the vault.
const MUSD_ABI = parseAbi(['function mint(address,uint256)']);
const WHSK_ABI = parseAbi(['function deposit() payable']);
const AMM_ABI = parseAbi(['function addLiquidity(uint256,uint256) returns (uint256)']);
const VAULT_ABI = parseAbi(['function deposit(address,uint256)']);

const seedMusd = parseUnits(SEED_MUSD, 18);
const seedWhsk = parseUnits(SEED_WHSK, 18);
const vaultMusd = parseUnits(VAULT_MUSD, 18);
const vaultWhsk = parseUnits(VAULT_WHSK, 18);
const totalMusd = seedMusd + vaultMusd;
const totalWhsk = seedWhsk + vaultWhsk;

let hash = await wallet.writeContract({ address: musd, abi: MUSD_ABI, functionName: 'mint', args: [deployer.address, totalMusd] });
await pub.waitForTransactionReceipt({ hash });
hash = await wallet.writeContract({ address: whsk, abi: WHSK_ABI, functionName: 'deposit', value: totalWhsk });
await pub.waitForTransactionReceipt({ hash });

for (const [token, amt] of [[whsk, seedWhsk], [musd, seedMusd]]) {
  hash = await wallet.writeContract({ address: token, abi: ERC20_ABI, functionName: 'approve', args: [amm, amt] });
  await pub.waitForTransactionReceipt({ hash });
}
hash = await wallet.writeContract({ address: amm, abi: AMM_ABI, functionName: 'addLiquidity', args: [seedWhsk, seedMusd] });
await pub.waitForTransactionReceipt({ hash });
console.log(`pool seeded: ${SEED_WHSK} WHSK / ${SEED_MUSD} mUSD`);

for (const [token, amt] of [[whsk, vaultWhsk], [musd, vaultMusd]]) {
  hash = await wallet.writeContract({ address: token, abi: ERC20_ABI, functionName: 'approve', args: [vault, amt] });
  await pub.waitForTransactionReceipt({ hash });
  hash = await wallet.writeContract({ address: vault, abi: VAULT_ABI, functionName: 'deposit', args: [token, amt] });
  await pub.waitForTransactionReceipt({ hash });
}
console.log(`vault funded: ${VAULT_WHSK} WHSK / ${VAULT_MUSD} mUSD; agent=${agentAddress}`);

mkdirSync(join(root, 'deployments'), { recursive: true });
const out = {
  chainId: CHAIN_ID,
  rpc: RPC_URL,
  deployer: deployer.address,
  agent: agentAddress,
  contracts: { MockUSD: musd, WHSK: whsk, MiniAMM: amm, AgentVault: vault },
  seed: { whsk: SEED_WHSK, musd: SEED_MUSD, marketPrice: MARKET_PRICE },
  deployedAt: new Date().toISOString(),
};
writeFileSync(join(root, 'deployments', `${CHAIN_ID}.json`), JSON.stringify(out, null, 2));
console.log(`wrote deployments/${CHAIN_ID}.json`);
