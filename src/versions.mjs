import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let msb;

/** The MSB version actually installed (it was hard-coded and went stale: 0.2.4 showed beta.5 while running beta.7). */
export function msbVersion() {
  if (msb === undefined) {
    try { msb = JSON.parse(readFileSync(require.resolve('trac-msb/package.json'), 'utf8')).version; }
    catch { msb = 'unknown'; }
  }
  return msb;
}

let challenge;

export function challengeVersion() {
  if (challenge === undefined) {
    try { challenge = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version; }
    catch { challenge = 'unknown'; }
  }
  return challenge;
}
