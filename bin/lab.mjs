#!/usr/bin/env node
process.stderr.write('The lab command is deprecated. Use challenge instead.\n');
await import('./challenge.mjs');
