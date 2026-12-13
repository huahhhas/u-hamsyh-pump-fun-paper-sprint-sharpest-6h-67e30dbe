// Crossing: pump.fun paper-trading bot for the make.fun replay sprint.
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and the wire
// protocol in the vendored kit SDK shim (vendor/makefun-bot.ts, byte-identical to the
// kit's sdk/ts/makefun-bot.ts). Paper money only: every fill is simulated by the house.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
