// Sandbox entrypoint for predicted-perps-week-01 (program/v1, Node 22, standard library only).
// Written by this session for the mkfn-predicted_perps entry.
//
// Copies PREDICTED.json from the repository root (/bot) to /output/PREDICTED.json.
// The make.fun grading sandbox runs this offline with env_secrets: false and no
// network; live trading runs separately on the entrant's own infrastructure via
// node/bot.mjs against https://api.predicted.gg.
//
// PREDICTED.json carries the bind receipt (handle, order, receipt) and is the only
// file the sandbox writes to /output; nothing else here is scored. The live bot
// reads RACE_COMMIT8 (= first 8 hex of this submitted commit, bb4669ec) from its
// environment and tags every race order mf1.<commit8>.<n> using a persisted
// monotonic counter in node/state.json.

import { copyFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(OUTPUT_DIR, { recursive: true });

const source = join(BOT_DIR, 'PREDICTED.json');
const target = join(OUTPUT_DIR, 'PREDICTED.json');

if (!existsSync(source)) {
  console.error(`PREDICTED.json not found at ${source}; sandbox entrypoint cannot score`);
  process.exit(1);
}

try {
  copyFileSync(source, target);
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${BOT_DIR}: ${(err as Error).message}`);
  process.exit(1);
}

console.log(`Sandbox entrypoint: copied PREDICTED.json to ${target}`);
