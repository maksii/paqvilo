// Which snapshot folders of persona runtimes (persona-contexts.mjs) a killed parent left behind.
import fs from 'node:fs/promises';
import path from 'node:path';
import { stateFileHolder } from './state-file-claim.mjs';

// A persona runtime claims its folder only when it starts, after its state was copied. Until then nothing tells the
// folder of another runtime of the same project from one that a killed parent left, except how recently it changed.
const SETTLED_MS = 10 * 60_000;

/** Milliseconds since `folder` or one of its entries last changed. */
async function unchangedFor(folder) {
  const names = await fs.readdir(folder);
  const times = await Promise.all(
    [folder, ...names.map((name) => path.join(folder, name))].map(async (entry) => (await fs.stat(entry)).mtimeMs),
  );
  return Date.now() - Math.max(...times);
}

/**
 * Whether no running runtime uses the snapshot folder `folder`: it has not changed for a while, and nobody holds its
 * `state.json`, which a persona runtime does while it runs (state-file-claim.mjs). The holder is asked, not displaced:
 * a claim of our own could meet that runtime's start.
 */
export async function abandonedSnapshot(folder) {
  try {
    return (await unchangedFor(folder)) >= SETTLED_MS && !(await stateFileHolder(path.join(folder, 'state.json')));
  } catch {
    // A folder that changes or goes away while it is read is in use.
    return false;
  }
}
