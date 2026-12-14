// Entrypoint for the Pump.fun 6H Paper Sprint bot.
//
// The harness speaks agent-fun/replay/v2: one hello line, then one batch per
// slot carrying that slot's events, marks and fills. For every batch this
// process replies with the orders the strategy decided on that slot; orders
// fill two slots later under the replay's latency rule. The vendored shim
// owns the wire format and validation, strategy.ts owns every decision.

import { runBot } from './vendor/makefun-bot.ts';
import { MomentumBot } from './strategy.ts';

const bot = new MomentumBot();

await runBot({
  onBatch(state, batch) {
    return bot.onBatch(state, batch);
  },
});
