// The recorded parity cases are replayed by REPLAY_PARTS entry files of about the same duration, so that node:test and
// the CI shards can run them side by side. Every entry file passes replayPartOptions(import.meta.url) to
// replayParityDirectory. A case file belongs to exactly one part whatever the inventory holds, and
// mirage/test/replay-parts.test.mjs checks that against the real inventory and the entry files.
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** The number of entry files. */
export const REPLAY_PARTS = 6;

// The seed decides which part a case file belongs to, never whether it has one. This value gives parts of about the same
// duration for the case files of 2026-12-30, measured per case file.
const REPLAY_SEED = 12024;

/**
 * The entry file of a part. The first part keeps the name that documents and configuration cite.
 * @param {number} part 1 to REPLAY_PARTS
 * @returns {string} file name in mirage/test
 */
export const replayEntryFile = (part) => (part === 1 ? 'parity-replay.test.mjs' : `parity-replay-${part}.test.mjs`);

/**
 * The part that replays a case file: a hash of its surface and suite, modulo the number of parts. The unit is the case
 * file, never the case: a stateful adapter serves the cases of one file with one session, in file order.
 * @param {{ surface: string, suite: string }} caseFile names of `cases/<surface>/<suite>.json`
 * @returns {number} 1 to REPLAY_PARTS
 */
export function replayPartOf({ surface, suite }) {
  const digest = createHash('sha256').update(`${REPLAY_SEED}:${surface}/${suite}`).digest();
  return (digest.readUInt32BE(0) % REPLAY_PARTS) + 1;
}

/**
 * The replayParityDirectory options of an entry file: the directories every part shares and the case files of its own
 * part. The part follows from the file name.
 * @param {URL|string} entryUrl `import.meta.url` of the entry file
 * @returns {{ cases: URL, adapters: URL, knownGaps: URL, select: (caseFile: { surface: string, suite: string }) => boolean }}
 * @throws {Error} when the file is not named as an entry file of a part
 */
export function replayPartOptions(entryUrl) {
  const name = path.basename(fileURLToPath(entryUrl));
  let part = 1;
  while (part <= REPLAY_PARTS && replayEntryFile(part) !== name) part++;
  if (part > REPLAY_PARTS)
    throw new Error(
      `${name} is not a replay entry file: the ${REPLAY_PARTS} parts are ${replayEntryFile(1)} and ${replayEntryFile(2)} to ${replayEntryFile(REPLAY_PARTS)}`,
    );
  return {
    cases: new URL('../parity/cases/', import.meta.url),
    adapters: new URL('../parity/adapters/', import.meta.url),
    knownGaps: new URL('../parity/known-gaps/', import.meta.url),
    select: (caseFile) => replayPartOf(caseFile) === part,
  };
}
