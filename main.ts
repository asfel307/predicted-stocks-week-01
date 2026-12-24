// Sandbox entrypoint for Steady Harbor Equity (predicted-stocks-week-01).
//
// The make.fun grading sandbox is offline and secret-free: all it needs from
// this program is a byte-identical copy of PREDICTED.json in the output
// directory, which binds this repository to the live predicted.gg agent.
// The trading bot itself (node/bot.mjs) runs on the entrant's own machine.

import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here: string = dirname(fileURLToPath(import.meta.url));

// In the sandbox the repository is mounted at /bot; locally it is wherever
// this file lives. An explicit environment override wins over both.
const sourceDir: string =
  process.env.MAKEFUN_BOT_DIR ??
  (existsSync('/bot/PREDICTED.json') ? '/bot' : here);
const outputDir: string =
  process.env.MAKEFUN_OUTPUT_DIR ?? process.env.OUTPUT_DIR ?? '/output';

mkdirSync(outputDir, { recursive: true });
try {
  copyFileSync(join(sourceDir, 'PREDICTED.json'), join(outputDir, 'PREDICTED.json'));
  console.log(`PREDICTED.json copied to ${join(outputDir, 'PREDICTED.json')}`);
} catch (err) {
  console.error(`could not copy PREDICTED.json from ${sourceDir}: ${(err as Error).message}`);
  process.exit(1);
}
