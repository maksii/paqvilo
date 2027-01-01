// Test-only ownership: acquire a single after hook before registering resources.
// Shared fixture builders receive the same TestContext and therefore the same owner.
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const owners = new WeakMap(),
  releases = new WeakMap();
// Hang guard only, of the after hook that drains a test's resources. node:test limits a hook without its own timeout to
// --test-timeout, so on a loaded slow host the stop of an owned runtime was cut while still progressing and the
// resources leaked. The guard only catches a cleanup that would never return.
export const CLEANUP_HANG_GUARD_MS = 1_200_000;

// The refusals Node's own fs.rm retries: a file or folder another program still has open (Windows), or no free handle.
const HELD_CODES = new Set(['EBUSY', 'EMFILE', 'ENFILE', 'ENOTEMPTY', 'EPERM']);

/**
 * Remove drained fixture state while Windows retires an already-closed browser handle. A sandboxed Windows browser
 * keeps profile files open for 2-12 s after close() resolves; a removal refused with EBUSY/EPERM/ENOTEMPTY is tried again
 * after a linearly growing delay, so the defaults allow about 32 s, as test-browser/helpers/profile-cleanup.mjs does.
 *
 * Each attempt is one whole removal that does not retry by itself. Node's `maxRetries` retries at every folder level of
 * the asynchronous removal, so one held file cost the whole allowance once per level above it, multiplied: minutes at
 * depth 3. Here a file that stays held costs the allowance once at any depth, and the failure names it. Close what runs
 * from the folder first (a pooled plug-in host: closeClrHostPool, or the close of the runtime that owns it).
 *
 * `retries` and `retryDelay` are the allowance; `rm` and `wait` replace fs.rm and the delay in tests.
 */
export async function removeFixtureDirectory(
  directory,
  { retries = 25, retryDelay = 100, rm = fs.rm, wait = delay } = {},
) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await rm(directory, { recursive: true, force: true });
    } catch (error) {
      if (!HELD_CODES.has(error?.code)) throw error;
      if (attempt > retries) throw heldFixture(directory, error, attempt);
      await wait(attempt * retryDelay);
    }
  }
}

function heldFixture(directory, cause, attempts) {
  const held = cause.path ?? directory;
  return Object.assign(
    new Error(
      `Fixture directory ${directory} was not removed in ${attempts} attempts: ${held} is still in use (${cause.code}). ` +
        'Close the program that has it open before the directory is removed.',
      { cause },
    ),
    { code: cause.code, path: held, attempts },
  );
}

const fail = (errors, message) => {
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, message);
};

/** Drain a late-bound resource collection without skipping later owners after failure. */
export async function drainFixture(callbacks, { concurrent = false } = {}) {
  const errors = [];
  if (concurrent) {
    const results = await Promise.allSettled(callbacks.map(async (callback) => callback()));
    for (const result of results) if (result.status === 'rejected') errors.push(result.reason);
  } else {
    for (const callback of callbacks) {
      try {
        await callback();
      } catch (error) {
        errors.push(error);
      }
    }
  }
  fail(errors, 'Owned fixture resource collection failed to close.');
}

export function ownedFixture(context) {
  const existing = owners.get(context);
  if (existing) return existing;
  if (!context || typeof context.after !== 'function') throw new TypeError('An owned fixture needs a test context.');
  const closers = [],
    removers = [];
  // An owner first requested after its test ended has no after hook that will run.
  let closing = Boolean(context.signal?.aborted),
    drained = Promise.resolve();
  const register = (list, callback) => {
    if (typeof callback !== 'function') throw new TypeError('Fixture cleanup must be a function.');
    if (closing) {
      // The test ended (a timeout, for example) while its body was still creating this resource. Release it after
      // the earlier cleanup has settled, in registration order, and stop the abandoned body. A late failure is
      // reported as a process warning because no test is left to fail.
      drained = drained
        .catch(() => {})
        .then(() => callback())
        .catch((error) => process.emitWarning(error));
      throw new Error('Fixture cleanup has already started; the late resource is being released.');
    }
    list.push(callback);
    // The test has ended but its after hook has not started yet: the hook releases the resource just registered.
    if (context.signal?.aborted) throw new Error('The test has ended; its cleanup releases the late resource.');
  };
  const owner = Object.freeze({
    add: (callback) => register(closers, callback),
    remove: (callback) => register(removers, callback),
  });
  const drain = async () => {
    const errors = [];
    // Preserve registration order and attempt every close, including after one fails.
    for (const close of closers) {
      try {
        await close();
      } catch (error) {
        errors.push(error);
      }
    }
    fail(errors, 'Owned fixture resources failed to close.');
    // State and evidence directories are retained when resource draining fails.
    for (const remove of removers) {
      try {
        await remove();
      } catch (error) {
        errors.push(error);
      }
    }
    fail(errors, 'Owned fixture directories failed to be removed.');
  };
  // The one cleanup of this owner, started by whoever asks first and the same for everyone who asks after that.
  let released,
    hookRan = false;
  const release = () => {
    closing = true;
    // The test runner keeps the hook, and with it both lists, until the process ends: a list that kept its callbacks
    // would keep every closed resource (a simulator, its store and its listeners) for that long. Nothing is added to
    // a list once cleanup has started; a late resource is released through `drained`.
    released ??= drained = drain().finally(() => {
      closers.length = 0;
      removers.length = 0;
    });
    return released;
  };
  context.after(
    () => {
      hookRan = true;
      return release();
    },
    { timeout: CLEANUP_HANG_GUARD_MS },
  );
  // node:test ends the after hooks of a test at the first one that fails, so a hook registered before the one above
  // left every resource of its test open, and a listener among them kept the process of the test file running. The
  // signal of a test aborts when the test is over, and before its hooks when it was cancelled (a timeout): a test that
  // has failed by then is released here, whatever its hooks do, and the hook that still runs gets the same cleanup. The
  // runner ignores a hook that fails after a cancelled test, so a failed cleanup is a process warning.
  context.signal?.addEventListener(
    'abort',
    () => {
      if (context.error && !hookRan) release().catch((error) => process.emitWarning(error));
    },
    { once: true },
  );
  owners.set(context, owner);
  releases.set(context, release);
  return owner;
}

/**
 * Starts the cleanup of the owner of `context` as its after hook does, and resolves once it has ended. For a hook that
 * the runner starts before that one and that looks at what the cleanup leaves. It never rejects: the owner's own hook,
 * or the end of the failed test, reports a failed cleanup. A context without an owner has nothing to release.
 */
export async function releaseOwnedFixture(context) {
  await releases
    .get(context)?.()
    .catch(() => {});
}

/** Registers resource.close() with the test's owner and returns the resource. Each instance is registered when it
 * exists, so one created after its test was stopped is closed too (and its abandoned body stops). */
export function ownedClose(context, resource) {
  ownedFixture(context).add(() => resource.close());
  return resource;
}

/**
 * Create an owned workspace at its physical path, preserving the caller's complete prefix. The parent is created too:
 * a fresh CI checkout has no ignored state folders such as .paqvilo/.
 */
export async function makeTemporaryDirectory(prefix) {
  await fs.mkdir(path.dirname(prefix), { recursive: true });
  return fs.realpath(await fs.mkdtemp(prefix));
}

/** Synchronous physical workspace creation for fixtures that initialize before test registration. */
export function makeTemporaryDirectorySync(prefix) {
  fsSync.mkdirSync(path.dirname(prefix), { recursive: true });
  return fsSync.realpathSync.native(fsSync.mkdtempSync(prefix));
}

/** Assert an owned workspace's physical containment before returning its safe deletion target. */
export async function assertTemporaryDirectory(directory, { parent = os.tmpdir(), directChild = false } = {}) {
  const [physicalParent, physicalDirectory] = await Promise.all([fs.realpath(parent), fs.realpath(directory)]);
  const relative = path.relative(physicalParent, physicalDirectory);
  assert.ok(
    relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative),
    'Fixture directory must be strictly inside its owned temporary parent.',
  );
  if (directChild)
    assert.equal(path.dirname(relative), '.', 'Fixture directory must be a direct child of its temporary parent.');
  return physicalDirectory;
}
