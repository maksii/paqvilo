// Removes the fixture repository of a test run once the process that owns it has ended. test/fixture.mjs
// (templateRepository) starts this detached when it puts the repository in place, so that an interrupted run, which
// runs no exit handler, leaves no folder either.
// usage: node run-template-watcher.mjs <owner's process ID> <folder>
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as pauseFor } from 'node:timers/promises';
import { isEntryPoint } from '../../lense/entry-point.mjs';
import { isAlive, processIdentity } from '../../lense/process-identity.mjs';

// The owner is no child of this process, so nothing reports its end: it is asked for.
const ASK_EVERY_MS = 250;
// A start identity is a file read on Linux and starts a program on the other systems (process-identity.mjs): there
// it is read at every 120th ask, twice a minute.
const IDENTITY_EVERY = process.platform === 'linux' ? 1 : 120;

/**
 * Resolves when the owner has ended, or when `folder` is gone: a later run removed it. The owner is the process that
 * has `pid` when this is called, known from then on by its start identity. The PID alone does not name it: the system
 * gives the number of an ended process to a new one, which would keep this wait and the folder for as long as it runs.
 * While the PID names a process, every `identityEvery`th ask reads whether it is still the owner. An identity that
 * cannot be read says nothing about the process, at the start and later: the PID then decides alone.
 */
export async function ownerEnded(
  { pid, folder },
  {
    alive = isAlive,
    identityOf = processIdentity,
    pause = () => pauseFor(ASK_EVERY_MS),
    identityEvery = IDENTITY_EVERY,
  } = {},
) {
  const started = identityOf(pid);
  for (let asked = 1; alive(pid) && fs.existsSync(folder); asked += 1) {
    if (started !== null && asked % identityEvery === 0) {
      const now = identityOf(pid);
      if (now !== null && now !== started) return;
    }
    await pause();
  }
}

/**
 * The owner a watcher is started for, or null: whatever it is started with, it removes only the repository of that
 * owner.
 */
export function watched([pid, folder = '']) {
  const owner = Number(pid);
  const named = /^paqvilo-test-run-template-(\d+)-[0-9a-f]{12}$/.exec(path.basename(folder));
  return Number.isInteger(owner) && owner > 0 && Number(named?.[1]) === owner ? { pid: owner, folder } : null;
}

if (isEntryPoint(import.meta.url)) {
  const owner = watched(process.argv.slice(2));
  if (!owner) process.exit(2);
  await ownerEnded(owner);
  try {
    fs.rmSync(owner.folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  } catch {
    /* a file of it is held just now: a later run removes it */
  }
}
