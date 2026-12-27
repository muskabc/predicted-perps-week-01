// Sandbox entrypoint for predicted-perps-week-01 (Node 22, standard library
// only, no network, no secrets). The live bot runs on the entrant's own
// machine (node/bot.mjs); this program only hands the bind receipt to the
// scorer by copying PREDICTED.json from the repository mount to the output
// directory, byte for byte, readable by the grader.

import { copyFileSync, mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(outputDir, { recursive: true });
const destination = join(outputDir, 'PREDICTED.json');
copyFileSync(join(botDir, 'PREDICTED.json'), destination);
try {
  chmodSync(destination, 0o644);
} catch {
  // Best effort only: the copy above is the deliverable, and the output
  // directory may belong to the grader rather than to this process.
}
console.log('PREDICTED.json copied to output');
