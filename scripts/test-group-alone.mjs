/**
 * Loaded (`--import`) into the test processes of the second run of scripts/test-groups.mjs, where each file that
 * failed in its group, or was not reached there, has a process of its own. `node --test` waits for such a process for
 * ever when the file left something open after its tests; here the process says so after the time one test may take,
 * names its file and ends, as a group process does (test-group-entry.mjs).
 */
import path from 'node:path';
import { after } from 'node:test';
import { endWhenLeftOpen, testTimeout } from './test-group-entry.mjs';

const limit = testTimeout();
// `node --test` itself loads this too: it runs no test file of its own.
if (limit !== null && !process.execArgv.includes('--test') && process.argv[1]) {
  const file = path.relative(process.cwd(), process.argv[1]).replaceAll('\\', '/');
  // The first hook of the file's process: it runs when the tests of the file have ended.
  after(() => endWhenLeftOpen(limit, `the tests of ${file} ended`, `${file} left something open.`));
}
