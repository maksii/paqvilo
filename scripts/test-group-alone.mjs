/**
 * Loaded (`--import`) into the test processes of the second run of scripts/test-groups.mjs, where each file that
 * failed in its group, or was not reached there, has a process of its own. `node --test` waits for such a process for
 * ever when the file left something open after its tests; here the process says so after the time one test may take,
 * names its file and ends, as a group process does (test-group-entry.mjs).
 *
 * Only the process of a test file takes part: the process that finds the mark of the second run in its environment
 * (test-groups.mjs sets it) and takes it out. `node --test` gives its options to a test process, which gives them to
 * every worker it starts and to every child it starts with its exec arguments, as `fork` does: each would register a
 * test hook of its own and report to its standard output. So the option that loads this leaves the exec arguments of
 * every thread that loads it, and without the mark nothing else happens: what a file starts is started as under
 * `node --test <file>`.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainThread } from 'node:worker_threads';

// The mark that test-groups.mjs sets for its second run.
const SECOND_RUN = 'PAQ_TEST_GROUPS_SECOND_RUN';
const self = fileURLToPath(import.meta.url);

/** Whether the exec argument is the `--import` of this module. */
function loadsThis(argument) {
  if (!argument.startsWith('--import=')) return false;
  const module = argument.slice('--import='.length);
  try {
    return path.resolve(module.startsWith('file:') ? fileURLToPath(module) : module) === self;
  } catch {
    return false;
  }
}

for (let index = process.execArgv.length - 1; index >= 0; index -= 1)
  if (loadsThis(process.execArgv[index])) process.execArgv.splice(index, 1);

// `node --test` itself runs no test file, should it load this.
if (isMainThread && SECOND_RUN in process.env && !process.execArgv.includes('--test') && process.argv[1]) {
  delete process.env[SECOND_RUN];
  // Loaded here only: a worker starts with the modules it would have without this.
  const { endWhenLeftOpen, testTimeout } = await import('./test-group-entry.mjs');
  const limit = testTimeout();
  if (limit !== null) {
    const { after } = await import('node:test');
    const file = path.relative(process.cwd(), process.argv[1]).replaceAll('\\', '/');
    // The first hook of the file's process: it runs when the tests of the file have ended.
    after(() => endWhenLeftOpen(limit, `the tests of ${file} ended`, `${file} left something open.`));
  }
}
