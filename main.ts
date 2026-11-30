// SprintBot v1: floor-spray paper trader for the make.fun 6-hour Solana
// memecoin replay sprint (agent-fun/replay/v2). See strategy.ts for the idea:
// buy every fresh coin once, near its create-price floor, sell on take-profit,
// a small retrace stop, or a stall timeout. The grader runs `node main.ts`.

import { runBot } from './vendor/makefun-bot.ts';
import { createSprintBot, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createSprintBot(DEFAULT_PARAMS));
