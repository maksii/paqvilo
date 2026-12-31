// The folder and the CLR runtimes a test prepares itself (prepareClrRuntime), closed in the one order that works.
//
// A runtime a simulator or an organization prepared is closed by that host. A runtime the caller prepared and mapped stays
// the caller's (organization-host.mjs releaseHostRuntimes): nothing but the caller closes its pool, and a pooled host
// (`persistentHost: true`) runs from the runtime's folder until then. Windows refuses to remove a folder a program runs
// from, so the pool closes first and the folder goes last. An owned fixture runs every closer before any remover,
// whatever the order of registration: the pool is a closer here and the folder a remover.
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { closeClrHostPool, prepareClrRuntime } from '../../lib/plugin-clr.mjs';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../../testing/owned-fixture.mjs';

function closeHosts(runtime) {
  const { allAbsenceVerified } = closeClrHostPool({ runtime });
  // A failed closer keeps the folder (owned-fixture.mjs), so a host that may still run is never removed under.
  assert.equal(allAbsenceVerified, true, 'a pooled CLR host of ' + runtime.directory + ' is not verified stopped');
}

/**
 * Registers a prepared `runtime` with the owner of `t`: its pooled hosts stop when the test ends, after the closers
 * registered before it (the organization that runs its steps) and before any folder of the test is removed.
 */
export function ownedClrRuntime(t, runtime) {
  ownedFixture(t).add(() => closeHosts(runtime));
  return runtime;
}

/**
 * A new folder under the temporary folder, named `prefix` plus random characters, for the sources, assemblies and
 * runtime cache of the CLR runtimes of test `t`. `prepare(descriptor, options)` prepares a runtime as prepareClrRuntime
 * does, with `root` this folder and `cacheRoot` its `cache` folder unless the descriptor names them, and owns it
 * (ownedClrRuntime). The folder is removed after every closer of the test has run.
 */
export async function clrWorkspace(t, prefix) {
  const owner = ownedFixture(t);
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), prefix));
  owner.remove(() => removeFixtureDirectory(root));
  const prepare = async (descriptor, options) =>
    ownedClrRuntime(t, await prepareClrRuntime({ root, cacheRoot: path.join(root, 'cache'), ...descriptor }, options));
  return { root, prepare };
}
