#!/usr/bin/env node
/**
 * `npm run start`: run `next start` with NEXT_MANUAL_SIG_HANDLE set, on every platform
 * (Windows' cmd.exe has no `VAR=value command`). Next.js runs in this same process, so a stop
 * signal reaches the app's shutdown handler (src/shared/setup/graceful-shutdown.ts) directly.
 * Arguments are passed on: `npm run start -- -p 3100`. The Docker image runs `next start`
 * with node itself and sets the variable in the Dockerfile.
 */

const path = require('path');

process.env.NEXT_MANUAL_SIG_HANDLE ??= 'true';
const nextBin = path.join(__dirname, '..', 'node_modules', 'next', 'dist', 'bin', 'next');
process.argv = [process.argv[0], nextBin, 'start', ...process.argv.slice(2)];
require(nextBin);
