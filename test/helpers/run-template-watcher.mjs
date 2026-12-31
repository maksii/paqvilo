// Removes the fixture repository of a test run once the process that owns it has ended. test/fixture.mjs
// (templateRepository) starts this detached when it puts the repository in place, so that an interrupted run, which
// runs no exit handler, leaves no folder either.
// usage: node run-template-watcher.mjs <owner's process ID> <folder>
import fs from 'node:fs';
import path from 'node:path';

const owner = Number(process.argv[2]);
const folder = process.argv[3] ?? '';
// Whatever this is started with, it removes nothing but the repository of that owner.
const named = /^paqvilo-test-run-template-(\d+)-[0-9a-f]{12}$/.exec(path.basename(folder));
if (!Number.isInteger(owner) || owner <= 0 || Number(named?.[1]) !== owner) process.exit(2);

function running(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

// The owner is no child of this process, so nothing reports its end: it is asked for. A folder that is gone was
// removed by a later run.
const ASK_EVERY_MS = 250;
while (running(owner) && fs.existsSync(folder)) await new Promise((resolve) => setTimeout(resolve, ASK_EVERY_MS));
try {
  fs.rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
} catch {
  /* a file of it is held just now: a later run removes it */
}
