// Run exactly one agent tick (live) and exit. Used for the first mainnet trade.
// Env: CHAIN_ID=177 AGENT_KEY_FILE=... KEEPER_KEY_FILE=... LOG_FILE=... node scripts/run-once.mjs
import { tick } from '../agent/agent.mjs';

const rec = await tick();
console.log('TICK RESULT:', JSON.stringify(rec, null, 2));
process.exit(0);
