// No event reports a change that the source watcher leaves out, and a quiet window proves nothing on a slow host. A
// sentinel does: an edit of a watched source that is written after the change under test, through the same watch (on
// Windows one recursive handle for each source root, elsewhere the notices of one process in the order of the writes).
// The watcher reports what it sees in that order, give or take the look at each file, so a reload that the change under
// test started wrongly has run by the time the sentinel's reload has, or reads both files in one pass.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Writes `text` to the watched source `file` and waits for its reload. `at` is the answer of sim.sourcesSettled() before
 * the change under test. Fails unless exactly one reload pass has ended since then and it read the sentinel alone;
 * answers the new sim.sourcesSettled() for the next round.
 *
 * A notice that the watcher still held back while the sentinel's pass began (its look at the file lasted longer) starts
 * a pass of its own after it. A second round with a new `text` counts that pass: a claim holds after two rounds.
 * `text` differs in length from round to round, so no reader takes a rewrite within one file-time tick for the same file.
 */
export async function onlySentinelReloads(sim, at, file, text, message) {
  await fs.writeFile(file, text);
  const next = await sim.sourcesSettled({ after: at.reloads });
  assert.deepEqual(
    { passes: next.reloads - at.reloads, read: next.changed.map((name) => path.basename(name)) },
    { passes: 1, read: [path.basename(file)] },
    message,
  );
  return next;
}
