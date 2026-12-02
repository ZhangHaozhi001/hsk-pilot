// Integration tests for the HSK Pilot contracts on a local ganache chain.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ganache from 'ganache';
import {
  createPublicClient, createWalletClient, http, parseUnits, formatUnits, parseAbi, keccak256, toHex,
} from 'viem';
import { mnemonicToAccount } from 'viem/accounts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const artifact = (n) => JSON.parse(readFileSync(join(root, 'build', `${n}.json`), 'utf8'));
const MNEMONIC = 'test test test test test test test test test test test junk';
const E18 = (x) => parseUnits(String(x), 18);
const F18 = (x) => Number(formatUnits(x, 18));

const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function approve(address,uint256) returns (bool)', 'function transfer(address,uint256) returns (bool)']);
const MUSD = parseAbi(['function mint(address,uint256)']);
const WHSK = parseAbi(['function deposit() payable', 'function withdraw(uint256)']);
const AMM = parseAbi([
  'function addLiquidity(uint256,uint256) returns (uint256)',
  'function swap(address,uint256) returns (uint256)',
  'function quote(address,uint256) view returns (uint256)',
  'function spotPriceAInB() view returns (uint256)',
  'function getReserves() view returns (uint256,uint256)',
]);
const VAULT = parseAbi([
  'function deposit(address,uint256)',
  'function executeTrade(bool,uint256,bytes32) returns (uint256)',
  'function recordDecision(bytes32,uint256)',
  'function nav() view returns (uint256)',
  'function frozen() view returns (bool)',
  'function unfreeze()',
  'function decisionsCount() view returns (uint256)',
  'function decisions(uint256) view returns (bytes32,uint8,uint256,uint256,uint256)',
  'function tradesToday() view returns (uint256)',
]);

let server, pub, chain;
let deployer, agent, whale, stranger;
let musd, whsk, amm, vault;
const wallets = {};
function walletFor(account) {
  if (!wallets[account.address]) wallets[account.address] = createWalletClient({ account, chain, transport: http(chain.rpcUrls.default.http[0]) });
  return wallets[account.address];
}
async function send(account, params) {
  const hash = await walletFor(account).writeContract(params);
  const r = await pub.waitForTransactionReceipt({ hash });
  assert.equal(r.status, 'success', `tx failed: ${hash}`);
  return r;
}
async function expectRevert(promise, label) {
  try { await promise; } catch { return; }
  assert.fail(`expected revert: ${label}`);
}

before(async () => {
  server = ganache.server({ wallet: { mnemonic: MNEMONIC, totalAccounts: 6, defaultBalance: 100000 }, logging: { quiet: true } });
  await new Promise((res) => server.listen(0, res));
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}`;
  chain = { id: 1337, name: 'ganache', nativeCurrency: { name: 'HSK', symbol: 'HSK', decimals: 18 }, rpcUrls: { default: { http: [url] } } };
  pub = createPublicClient({ chain, transport: http(url) });
  deployer = mnemonicToAccount(MNEMONIC, { addressIndex: 0 });
  agent = mnemonicToAccount(MNEMONIC, { addressIndex: 1 });
  whale = mnemonicToAccount(MNEMONIC, { addressIndex: 2 });
  stranger = mnemonicToAccount(MNEMONIC, { addressIndex: 3 });

  const deploy = async (name, args = []) => {
    const { abi, bytecode } = artifact(name);
    const hash = await walletFor(deployer).deployContract({ abi, bytecode, args });
    const r = await pub.waitForTransactionReceipt({ hash });
    return r.contractAddress;
  };
  musd = await deploy('MockUSD');
  whsk = await deploy('WHSK');
  amm = await deploy('MiniAMM', [whsk, musd]);
  vault = await deploy('AgentVault', [amm, whsk, musd, agent.address]);

  // Fund: deployer gets mUSD + WHSK; seed pool 1000 WHSK / 80 mUSD (price 0.08);
  // vault gets 500 WHSK / 40 mUSD (NAV ~80 mUSD).
  await send(deployer, { address: musd, abi: MUSD, functionName: 'mint', args: [deployer.address, E18(10000)] });
  await send(deployer, { address: whsk, abi: WHSK, functionName: 'deposit', value: E18(5000) });
  await send(deployer, { address: whsk, abi: ERC20, functionName: 'approve', args: [amm, E18(1000)] });
  await send(deployer, { address: musd, abi: ERC20, functionName: 'approve', args: [amm, E18(80)] });
  await send(deployer, { address: amm, abi: AMM, functionName: 'addLiquidity', args: [E18(1000), E18(80)] });
  await send(deployer, { address: whsk, abi: ERC20, functionName: 'approve', args: [vault, E18(500)] });
  await send(deployer, { address: musd, abi: ERC20, functionName: 'approve', args: [vault, E18(40)] });
  await send(deployer, { address: vault, abi: VAULT, functionName: 'deposit', args: [whsk, E18(500)] });
  await send(deployer, { address: vault, abi: VAULT, functionName: 'deposit', args: [musd, E18(40)] });
});

after(async () => { await server.close(); });

test('WHSK wraps and unwraps 1:1', async () => {
  const beforeBal = await pub.getBalance({ address: stranger.address });
  await send(stranger, { address: whsk, abi: WHSK, functionName: 'deposit', value: E18(10) });
  assert.equal(F18(await pub.readContract({ address: whsk, abi: ERC20, functionName: 'balanceOf', args: [stranger.address] })), 10);
  await send(stranger, { address: whsk, abi: WHSK, functionName: 'withdraw', args: [E18(4)] });
  assert.equal(F18(await pub.readContract({ address: whsk, abi: ERC20, functionName: 'balanceOf', args: [stranger.address] })), 6);
  const afterBal = await pub.getBalance({ address: stranger.address });
  assert.ok(Math.abs(F18(afterBal - beforeBal) + 6) < 0.01, 'native balance should drop by ~6 (deposit 10, withdraw 4, plus gas)');
});

test('AMM spot price matches seed ratio and swap moves it', async () => {
  const price = F18(await pub.readContract({ address: amm, abi: AMM, functionName: 'spotPriceAInB' }));
  assert.ok(Math.abs(price - 0.08) < 1e-9, `price ${price}`);
  const quoted = await pub.readContract({ address: amm, abi: AMM, functionName: 'quote', args: [musd, E18(8)] });
  await send(whale, { address: musd, abi: ERC20, functionName: 'transfer', args: [whale.address, 0n] }).catch(() => {});
  // give whale mUSD from deployer
  await send(deployer, { address: musd, abi: ERC20, functionName: 'transfer', args: [whale.address, E18(100)] });
  await send(whale, { address: musd, abi: ERC20, functionName: 'approve', args: [amm, E18(8)] });
  const balBefore = F18(await pub.readContract({ address: whsk, abi: ERC20, functionName: 'balanceOf', args: [whale.address] }));
  await send(whale, { address: amm, abi: AMM, functionName: 'swap', args: [musd, E18(8)] });
  const balAfter = F18(await pub.readContract({ address: whsk, abi: ERC20, functionName: 'balanceOf', args: [whale.address] }));
  assert.ok(Math.abs(balAfter - balBefore - F18(quoted)) < 1e-9, 'swap output must equal quote');
  const price2 = F18(await pub.readContract({ address: amm, abi: AMM, functionName: 'spotPriceAInB' }));
  assert.ok(price2 > price, 'buying WHSK must push its price up');
});

test('vault NAV and a BUY trade through the vault, decision hash recorded', async () => {
  const nav = F18(await pub.readContract({ address: vault, abi: VAULT, functionName: 'nav' }));
  assert.ok(nav > 70 && nav < 95, `NAV ${nav}`);
  const hash = keccak256(toHex('decision-1'));
  const whskBefore = F18(await pub.readContract({ address: whsk, abi: ERC20, functionName: 'balanceOf', args: [vault] }));
  await send(agent, { address: vault, abi: VAULT, functionName: 'executeTrade', args: [true, E18(4), hash] });
  const whskAfter = F18(await pub.readContract({ address: whsk, abi: ERC20, functionName: 'balanceOf', args: [vault] }));
  assert.ok(whskAfter > whskBefore, 'BUY must increase vault WHSK');
  const count = await pub.readContract({ address: vault, abi: VAULT, functionName: 'decisionsCount' });
  const d = await pub.readContract({ address: vault, abi: VAULT, functionName: 'decisions', args: [count - 1n] });
  assert.equal(d[0], hash);
  assert.equal(d[1], 1, 'action BUY');
});

test('per-trade cap: trade above 10% of NAV reverts', async () => {
  const nav = F18(await pub.readContract({ address: vault, abi: VAULT, functionName: 'nav' }));
  await expectRevert(
    walletFor(agent).writeContract({ address: vault, abi: VAULT, functionName: 'executeTrade', args: [true, E18(nav * 0.11), keccak256(toHex('too-big'))] }),
    'trade >10% NAV',
  );
});

test('only the agent can trade; HOLD decisions are logged', async () => {
  await expectRevert(
    walletFor(stranger).writeContract({ address: vault, abi: VAULT, functionName: 'executeTrade', args: [true, E18(1), keccak256(toHex('x'))] }),
    'non-agent trade',
  );
  const hash = keccak256(toHex('hold-1'));
  await send(agent, { address: vault, abi: VAULT, functionName: 'recordDecision', args: [hash, 0n] });
  const count = await pub.readContract({ address: vault, abi: VAULT, functionName: 'decisionsCount' });
  const d = await pub.readContract({ address: vault, abi: VAULT, functionName: 'decisions', args: [count - 1n] });
  assert.equal(d[1], 0, 'action HOLD');
});

test('daily cap: 20 trades pass, the 21st reverts', async () => {
  const today = await pub.readContract({ address: vault, abi: VAULT, functionName: 'tradesToday' });
  const remaining = 20 - Number(today);
  for (let i = 0; i < remaining; i++) {
    await send(agent, { address: vault, abi: VAULT, functionName: 'executeTrade', args: [true, E18(0.1), keccak256(toHex(`cap-${i}`))] });
  }
  await expectRevert(
    walletFor(agent).writeContract({ address: vault, abi: VAULT, functionName: 'executeTrade', args: [true, E18(0.1), keccak256(toHex('cap-over'))] }),
    '21st trade in a day',
  );
});

test('drawdown freeze: crashing the pool price freezes trading until owner unfreezes', async () => {
  // Move to a fresh day so the daily cap does not mask the freeze check.
  await pub.request({ method: 'evm_increaseTime', params: [86401] });
  await pub.request({ method: 'evm_mine', params: [] });
  // Whale dumps WHSK into the pool to crash the spot price (and vault NAV).
  await send(deployer, { address: whsk, abi: ERC20, functionName: 'transfer', args: [whale.address, E18(3000)] });
  await send(whale, { address: whsk, abi: ERC20, functionName: 'approve', args: [amm, E18(3000)] });
  await send(whale, { address: amm, abi: AMM, functionName: 'swap', args: [whsk, E18(3000)] });
  // The detecting call completes as a no-op (a revert would roll back the
  // freeze flag), records no decision, and sets frozen=true.
  const countBefore = await pub.readContract({ address: vault, abi: VAULT, functionName: 'decisionsCount' });
  await send(agent, { address: vault, abi: VAULT, functionName: 'executeTrade', args: [true, E18(0.1), keccak256(toHex('frozen'))] });
  const countAfter = await pub.readContract({ address: vault, abi: VAULT, functionName: 'decisionsCount' });
  assert.equal(countAfter, countBefore, 'frozen trade must not execute or record a decision');
  assert.equal(await pub.readContract({ address: vault, abi: VAULT, functionName: 'frozen' }), true);
  await expectRevert(
    walletFor(agent).writeContract({ address: vault, abi: VAULT, functionName: 'executeTrade', args: [true, E18(0.1), keccak256(toHex('frozen-2'))] }),
    'trade while frozen',
  );
  await send(deployer, { address: vault, abi: VAULT, functionName: 'unfreeze' });
  assert.equal(await pub.readContract({ address: vault, abi: VAULT, functionName: 'frozen' }), false);
  await send(agent, { address: vault, abi: VAULT, functionName: 'executeTrade', args: [true, E18(0.1), keccak256(toHex('after-unfreeze'))] });
});
