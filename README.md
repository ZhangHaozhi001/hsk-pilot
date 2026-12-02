# HSK Pilot — an autonomous AI trading agent, live on HSK Chain mainnet

HSK Pilot is a small, fully verifiable autonomous trading agent. It watches
the real HSK/USDT market price, trades against a self-hosted AMM pool on
HSK Chain when the pool price deviates from the market, and records the
hash of every decision on chain — so anyone can audit *why* it traded,
trade by trade, in the block explorer.

## 1. Why a self-hosted market? (honest disclosure)

HSK Chain today has no usable on-chain trading venue: the only DEX indexed
by DefiLlama (HyperInDex) holds roughly **$683 of TVL**, and there is no
Chainlink price feed on the chain. Any project claiming to "trade on the
existing DEX" here cannot be doing real volume.

So HSK Pilot deploys its own minimal constant-product AMM (`MiniAMM`),
seeded with **real HSK** from the team, and is explicit about it:

- The **signal is real**: HSK/USDT market price from public CEX APIs
  (Gate / HTX, no keys).
- The **execution is real**: every trade is an on-chain swap that moves
  the pool price and realizes real slippage and P&L.
- `mUSD` is a **test stablecoin issued by the team** solely as the pool's
  quote asset. It is not a dollar asset.
- A keeper (separate wallet, disclosed) plays the role of an outside
  arbitrageur, pulling the pool price back toward the market when drift
  exceeds 5%.

## 2. How it works

```
CEX public API (HSK/USDT) ──► signal: pool price vs market price deviation
                                    │  >= +2% sell · <= -2% buy · else hold
                                    ▼
                        AgentVault.executeTrade()
                        on-chain hard risk limits:
                        · single trade <= 10% of vault NAV
                        · <= 20 trades / day
                        · NAV drawdown >= 15% from peak -> auto-freeze
                        · every decision hash stored on chain
                                    ▼
                        MiniAMM swap (WHSK / mUSD, 0.3% fee)
```

Contracts (all deployed and verifiable in the explorer):

| Contract | Role |
|---|---|
| `MockUSD` | Team-issued test stablecoin (quote asset). |
| `WHSK` | WETH9-style wrapper for native HSK. |
| `MiniAMM` | Constant-product pool; the execution venue. |
| `AgentVault` | Holds the agent's funds, enforces the risk limits above, and stores decision hashes. |

## 3. Live proof

**Live dashboard:** https://zhanghaozhi001.github.io/hsk-pilot/dashboard/
(vault NAV, every decision and trade, each linked to the explorer;
regenerate it any time with `node scripts/build-dashboard.mjs`).

Mainnet contracts (HSK Chain, chain 177 — also in `deployments/177.json`):

| Contract | Address |
|---|---|
| `MockUSD` | [`0x0ea3025055b63253fdd6b9320830807a2c1d075f`](https://hsk.blockscout.com/address/0x0ea3025055b63253fdd6b9320830807a2c1d075f) |
| `WHSK` | [`0xc96dcae44183ca410a958826ceb4469c12df78eb`](https://hsk.blockscout.com/address/0xc96dcae44183ca410a958826ceb4469c12df78eb) |
| `MiniAMM` | [`0x0eb7ef93ecedc92bf38e22d53e0aff1b41485e10`](https://hsk.blockscout.com/address/0x0eb7ef93ecedc92bf38e22d53e0aff1b41485e10) |
| `AgentVault` | [`0x9459f2781848e8e012af16ec135fc62ac33463ee`](https://hsk.blockscout.com/address/0x9459f2781848e8e012af16ec135fc62ac33463ee) |

- Decision log: `logs/decisions-177.jsonl` — each record's keccak hash
  matches the hash stored in `AgentVault` for that decision.
- First live trade (2026-12-01): pool price 0.0826 vs market 0.08021
  (+2.98% deviation) → SELL 3 WHSK through the vault,
  [tx `0xafaf4b5f…df1cd`](https://hsk.blockscout.com/tx/0xafaf4b5fde88b7f01d5cb5971ee0048f93399e9c609947aa153c0ee63b2df1cd).

## 4. Run it yourself (testnet, zero cost)

```bash
npm install
npm run compile        # solc-js -> build/
npm test               # strategy unit tests + full contract suite on a local chain

# deploy to HSK testnet (chain 133) - get tHSK from the thirdweb faucet first
DEPLOYER_KEY_FILE=/path/to/key CHAIN_ID=133 node scripts/deploy.mjs

# run the agent against the testnet deployment
AGENT_KEY_FILE=/path/to/agent.key CHAIN_ID=133 node agent/agent.mjs --dry-run
```

## 5. Risk design

- The vault's limits live **in the contract**, not just in the agent: a
  buggy or compromised agent cannot exceed them.
- The agent key can only call `executeTrade` / `recordDecision` on the
  vault; withdrawals are owner-only.
- Keys are stored in 0600 files, never in the repo.

## 6. Limitations

- MockUSD is a test token; pool liquidity is team-seeded and small by
  design (this is a proof of a complete, honest loop, not a market).
- NAV uses the pool's spot price; with a pool this small that price is
  movable, which is exactly why the vault also caps trade size and count.
- Not investment advice. HSK token itself is not endorsed by this project.
