// Read-only mainnet (chain 177) state snapshot for HSK Pilot.
// Usage: node scripts/state-177.mjs
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, http, formatUnits, parseAbi } from 'viem';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const deployment = JSON.parse(readFileSync(join(root, 'deployments', '177.json'), 'utf8'));
const { MockUSD, WHSK, MiniAMM, AgentVault } = deployment.contracts;
const DEPLOYER = '0x28f93e6df4c16e0be103a6be8c66d0a7e343fcf8';
const AGENT = '0x276c0F7920cCD0312a396033FC5935D67264314b';
const KEEPER = '0x800df771ca265264F88E0d1963b7227F214f72dE';

const chain = { id: 177, name: 'HSK Mainnet', nativeCurrency: { name: 'HSK', symbol: 'HSK', decimals: 18 }, rpcUrls: { default: { http: ['https://mainnet.hsk.xyz'] } } };
const pub = createPublicClient({ chain, transport: http('https://mainnet.hsk.xyz') });

const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)']);
const AMM = parseAbi(['function getReserves() view returns (uint256,uint256)', 'function spotPriceAInB() view returns (uint256)']);
const VAULT = parseAbi([
  'function nav() view returns (uint256)',
  'function frozen() view returns (bool)',
  'function tradesToday() view returns (uint256)',
  'function currentDay() view returns (uint256)',
  'function peakNav() view returns (uint256)',
  'function decisionsCount() view returns (uint256)',
]);

const f = (x) => Number(formatUnits(x, 18));
const [agentGas, deployerGas, keeperGas, reserves, spot, nav, frozen, tradesToday, currentDay, peakNav, dCount, vMusd, vWhsk] = await Promise.all([
  pub.getBalance({ address: AGENT }),
  pub.getBalance({ address: DEPLOYER }),
  pub.getBalance({ address: KEEPER }),
  pub.readContract({ address: MiniAMM, abi: AMM, functionName: 'getReserves' }),
  pub.readContract({ address: MiniAMM, abi: AMM, functionName: 'spotPriceAInB' }),
  pub.readContract({ address: AgentVault, abi: VAULT, functionName: 'nav' }),
  pub.readContract({ address: AgentVault, abi: VAULT, functionName: 'frozen' }),
  pub.readContract({ address: AgentVault, abi: VAULT, functionName: 'tradesToday' }),
  pub.readContract({ address: AgentVault, abi: VAULT, functionName: 'currentDay' }),
  pub.readContract({ address: AgentVault, abi: VAULT, functionName: 'peakNav' }),
  pub.readContract({ address: AgentVault, abi: VAULT, functionName: 'decisionsCount' }),
  pub.readContract({ address: MockUSD, abi: ERC20, functionName: 'balanceOf', args: [AgentVault] }),
  pub.readContract({ address: WHSK, abi: ERC20, functionName: 'balanceOf', args: [AgentVault] }),
]);

console.log(JSON.stringify({
  agentGasHSK: f(agentGas), deployerGasHSK: f(deployerGas), keeperGasHSK: f(keeperGas),
  pool: { reserveWHSK: f(reserves[0]), reserveMUSD: f(reserves[1]), spotPrice: f(spot) },
  vault: { navMusd: f(nav), musdBal: f(vMusd), whskBal: f(vWhsk), frozen, tradesToday: Number(tradesToday), currentDay: Number(currentDay), peakNavMusd: f(peakNav), decisionsCount: Number(dCount) },
}, null, 2));
