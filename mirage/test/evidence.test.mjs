// @test-kind contract: Mirage startup tolerates generated SDK files locked by another process
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { removeAtMetadataStat } from './support/metadata-worker-gate.mjs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { settledClockEnv } from './support/file-times.mjs';
import {
  stateFingerprint,
  observedEvidence,
  sourceFingerprint,
  cachedSourceFingerprint,
  implementationSourceFingerprint,
  cachedImplementationSourceFingerprint,
  implementationEvidence,
} from '../lib/evidence.mjs';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../testing/owned-fixture.mjs';

// The rule the repository owner set: the digest covers what the published package ships of the mirage folder (the root
// package.json `files`), so an installed package and a checkout of one release have the same digest.
test('implementation hashes cover the shipped files: a change in an unshipped test folder or an SDK build product changes nothing', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'sim-shipped-fingerprint-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const root = path.join(directory, 'mirage');
  // Authored and mapped assemblies, and a folder named as a test folder below the root, are files like any other.
  const shipped = [
    'server.mjs',
    'lib/handler.mjs',
    'lib/test/fixture.mjs',
    'admin/app.mjs',
    'plugins/bin/Plugin.dll',
    'obj/runtime.mjs',
  ];
  const unshipped = [
    'test/runtime.test.mjs',
    'test/parity/cases/case.json',
    'test-browser/page.test.mjs',
    'test-sdk/Gate/Program.cs',
    'test-sdk/Gate/obj/apphost.exe',
    'test-sdk/Gate/bin/Gate.dll',
    'test-support/helper.mjs',
    'test-volume/state-storage.mjs',
  ];
  const write = async (base, file, content) => {
    await fs.mkdir(path.dirname(path.join(base, file)), { recursive: true });
    await fs.writeFile(path.join(base, file), content);
  };
  for (const file of [...shipped, ...unshipped]) await write(root, file, 'first');
  let implementation = await implementationSourceFingerprint(root);
  let source = await sourceFingerprint(root);
  assert.notEqual(implementation, source, 'the generic export hash retains every file');
  assert.equal(await cachedImplementationSourceFingerprint(root), implementation);
  assert.equal(await cachedSourceFingerprint(root), source);

  // What an installed package holds: the shipped files alone. Its digest, which covered every file before the rule too,
  // is the digest of the checkout.
  const installed = path.join(directory, 'installed', 'mirage');
  for (const file of shipped) await write(installed, file, 'first');
  assert.equal(await implementationSourceFingerprint(installed), implementation);
  assert.equal(await sourceFingerprint(installed), implementation);

  for (const file of [...shipped, ...unshipped]) {
    await write(root, file, 'second');
    const next = await cachedImplementationSourceFingerprint(root);
    assert.equal(next, await implementationSourceFingerprint(root));
    if (unshipped.includes(file)) assert.equal(next, implementation, file);
    else assert.notEqual(next, implementation, file);
    const nextSource = await cachedSourceFingerprint(root);
    assert.notEqual(nextSource, source, `generic export hash must retain ${file}`);
    assert.equal(nextSource, await sourceFingerprint(root));
    implementation = next;
    source = nextSource;
  }
  await fs.rm(path.join(root, 'test-sdk/Gate/obj'), { recursive: true });
  await fs.rm(path.join(root, 'test-browser'), { recursive: true });
  await write(root, 'test-sdk/Gate/New.cs', 'authored');
  await write(root, 'test/new.test.mjs', 'added');
  assert.equal(
    await cachedImplementationSourceFingerprint(root),
    implementation,
    'files added to and removed from the unshipped folders are irrelevant',
  );
  await write(root, 'lib/new.mjs', 'authored');
  assert.notEqual(
    await cachedImplementationSourceFingerprint(root),
    implementation,
    'a new shipped file invalidates evidence',
  );
});

test('cached fingerprints tolerate files and directories removed at their read gates without hiding other errors', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'sim-fingerprint-removal-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const originalReaddir = fs.readdir;
  t.after(() => {
    fs.readdir = originalReaddir;
  });
  for (const fingerprint of [cachedSourceFingerprint, cachedImplementationSourceFingerprint]) {
    const file = path.join(root, 'gone.mjs');
    await fs.writeFile(file, 'owned source');
    const restoreStat = removeAtMetadataStat(t, file);
    assert.equal(
      await fingerprint(root),
      await sourceFingerprint(root),
      'a file removed after directory discovery is absent from both hashes',
    );
    restoreStat();
    const directory = path.join(root, 'gone');
    await fs.mkdir(directory);
    await fs.writeFile(path.join(directory, 'source.mjs'), 'owned source');
    fs.readdir = async function (name, ...args) {
      if (name === directory) {
        await fs.rm(directory, { recursive: true });
        fs.readdir = originalReaddir;
      }
      return Reflect.apply(originalReaddir, this, [name, ...args]);
    };
    assert.equal(
      await fingerprint(root),
      await sourceFingerprint(root),
      'a directory removed before traversal is absent from both hashes',
    );
  }
  fs.readdir = async function (name, ...args) {
    if (name === root) throw Object.assign(Error('Access denied'), { code: 'EACCES' });
    return Reflect.apply(originalReaddir, this, [name, ...args]);
  };
  await assert.rejects(cachedSourceFingerprint(root), { code: 'EACCES' });
});

/**
 * A runtime in a temporary directory: its top-level files are copies and its folders link to the toolkit's, except the
 * `ownFolders`, which are created empty. Fingerprints never follow links, so the copy's implementation hash covers only
 * what the test owns.
 */
async function copiedRuntime(t, prefix, { ownFolders = [] } = {}) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), prefix));
  ownedFixture(t).remove(() => removeFixtureDirectory(directory));
  const toolkit = fileURLToPath(new URL('../../', import.meta.url));
  const runtime = path.join(directory, 'mirage');
  await fs.mkdir(runtime);
  const target = path.join(runtime, 'server.mjs');
  await fs.copyFile(path.join(toolkit, 'mirage/server.mjs'), target);
  await fs.copyFile(path.join(toolkit, 'package.json'), path.join(directory, 'package.json'));
  for (const entry of await fs.readdir(path.join(toolkit, 'mirage'), { withFileTypes: true })) {
    if (entry.name === 'server.mjs' || entry.name === '.paqvilo') continue;
    if (entry.isDirectory() && ownFolders.includes(entry.name)) await fs.mkdir(path.join(runtime, entry.name));
    else if (entry.isDirectory())
      await fs.symlink(
        path.join(toolkit, 'mirage', entry.name),
        path.join(runtime, entry.name),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
    else if (entry.isFile())
      await fs.copyFile(path.join(toolkit, 'mirage', entry.name), path.join(runtime, entry.name));
  }
  for (const [link, actual] of [
    [path.join(directory, 'lense'), path.join(toolkit, 'lense')],
    [path.join(directory, 'node_modules'), path.join(toolkit, 'node_modules')],
  ])
    await fs.symlink(actual, link, process.platform === 'win32' ? 'junction' : 'dir');
  return { directory, runtime, target };
}

/**
 * Runs `program` as a module in a process of its own, in `directory`, with `variables` over this process's environment
 * and a settled clock. Resolves to the JSON of the last line it printed; another exit code than 0 fails with what it
 * wrote as errors. A process that still runs when the test ends is stopped with it.
 */
async function programResult(t, program, directory, variables) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', program], {
    cwd: directory,
    env: settledClockEnv({ ...process.env, ...variables }),
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '',
    errors = '';
  child.stdout.on('data', (chunk) => {
    output += chunk;
  });
  child.stderr.on('data', (chunk) => {
    errors += chunk;
  });
  ownedFixture(t).add(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close');
      child.kill();
      await closed;
    }
  });
  const [code] = await once(child, 'close');
  assert.equal(code, 0, errors);
  return JSON.parse(output.trim().split('\n').at(-1));
}

test('fresh startup seeds the complete implementation fingerprint cache and state reads still detect source edits', async (t) => {
  const { directory, target } = await copiedRuntime(t, 'sim-fingerprint-startup-');
  const source = path.join(directory, 'portal');
  await fs.mkdir(source);
  await fs.writeFile(path.join(source, 'website.yml'), 'adx_websiteid: fixture\nadx_name: Fingerprint fixture');
  const program = `
    import fs from 'node:fs/promises';
    import path from 'node:path';
    import {pathToFileURL} from 'node:url';
    const target=process.env.PAQ_TEST_SERVER_FILE;
    const read=fs.readFile; let reads=0;
    fs.readFile=async function(file,...args){if(typeof file==='string'&&path.resolve(file)===target)reads++;return Reflect.apply(read,this,[file,...args]);};
    const {createSimulator}=await import(pathToFileURL(target));
    const simulator=await createSimulator({sourceDir:process.env.PAQ_TEST_PORTAL,stateFile:process.env.PAQ_TEST_STATE,port:0,watch:false,dataverse:{enabled:false}});
    const atStart=reads;
    try {
      const state=async()=>{const response=await fetch(simulator.url+'/__sim/api/state?summary=1');if(!response.ok)throw Error('State '+response.status);return response.json();};
      const first=await state(),afterFirst=reads;
      const second=await state(),afterSecond=reads;
      await fs.appendFile(target,'\\n// owned source change\\n');
      const changed=await state();
      console.log(JSON.stringify({atStart,afterFirst,afterSecond,afterChange:reads,first:first.status,second:second.status,changed:changed.status}));
    } finally {await simulator.close();}
  `;
  // The runtime was copied moments ago: a shifted clock lets its fingerprint be cached, as for settled files.
  const result = await programResult(t, program, directory, {
    PAQ_TEST_SERVER_FILE: target,
    PAQ_TEST_PORTAL: source,
    PAQ_TEST_STATE: path.join(directory, 'state.json'),
  });
  // Startup, not import, waits for the loaded implementation's fingerprint.
  assert.ok(result.atStart >= 1, 'startup hashes the loaded implementation');
  assert.equal(
    result.afterFirst,
    result.atStart,
    'the first state read must not hash unchanged implementation bytes again',
  );
  assert.equal(result.afterSecond, result.atStart, 'warm state reads retain the same complete fingerprint');
  assert.equal(result.afterChange, result.atStart + 1, 'an authored source edit invalidates the cached bytes');
  assert.equal(result.first.implementationChanged, false);
  assert.equal(result.second.implementationChanged, false);
  assert.equal(result.changed.implementationChanged, true);
  assert.equal(result.changed.loadedImplementationFingerprint, result.first.loadedImplementationFingerprint);
  assert.notEqual(result.changed.implementationFingerprint, result.first.implementationFingerprint);
});

test('an import takes the stats of the toolkit files and reads none, and a later process starts on the stored implementation digest', async (t) => {
  const { directory, runtime, target } = await copiedRuntime(t, 'sim-fingerprint-stored-');
  const source = path.join(directory, 'portal');
  await fs.mkdir(source);
  await fs.writeFile(path.join(source, 'website.yml'), 'adx_websiteid: fixture\nadx_name: Fingerprint fixture');
  // The store of this test only: the temporary folder and the user profile of its processes.
  const temporary = path.join(directory, 'tmp'),
    profile = path.join(directory, 'profile'),
    local = path.join(profile, 'AppData', 'Local');
  await fs.mkdir(temporary);
  await fs.mkdir(local, { recursive: true });
  const program = `
    import fs from 'node:fs/promises';
    import path from 'node:path';
    import {pathToFileURL} from 'node:url';
    import {channel} from 'node:diagnostics_channel';
    const target=process.env.PAQ_TEST_SERVER_FILE, root=path.dirname(target);
    const stats=channel('paqvilo.metadata-walk');
    const statsTaken=new Promise((resolve)=>{const seen=(event)=>{if(event.stage==='finished'){stats.unsubscribe(seen);setImmediate(resolve);}};stats.subscribe(seen);});
    const read=fs.readFile, list=fs.readdir; let reads=0, walks=0;
    fs.readFile=async function(file,...args){if(typeof file==='string'&&path.resolve(file)===target)reads++;return Reflect.apply(read,this,[file,...args]);};
    fs.readdir=function(folder,...args){if(typeof folder==='string'&&path.resolve(folder)===root)walks++;return Reflect.apply(list,this,[folder,...args]);};
    const {createSimulator}=await import(pathToFileURL(target));
    await statsTaken;
    const imported={reads,walks};
    if(process.env.PAQ_TEST_EDIT)await fs.appendFile(target,process.env.PAQ_TEST_EDIT);
    const simulator=await createSimulator({sourceDir:process.env.PAQ_TEST_PORTAL,port:0,watch:false,dataverse:{enabled:false}});
    try {
      const response=await fetch(simulator.url+'/__sim/api/state?summary=1');
      if(!response.ok)throw Error('State '+response.status);
      const {status}=await response.json();
      console.log(JSON.stringify({imported,reads,walks,loaded:status.loadedImplementationFingerprint,changed:status.implementationChanged}));
    } finally {await simulator.close();}
  `;
  const start = ({ edit = '' } = {}) =>
    programResult(t, program, directory, {
      TEMP: temporary,
      TMP: temporary,
      TMPDIR: temporary,
      USERPROFILE: profile,
      LOCALAPPDATA: local,
      PAQ_TEST_SERVER_FILE: target,
      PAQ_TEST_PORTAL: source,
      PAQ_TEST_EDIT: edit,
    });
  const first = await start();
  assert.deepEqual(first.imported, { reads: 0, walks: 1 }, 'importing the runtime lists its files and reads none');
  assert.equal(first.reads, 1, 'the first process hashes the loaded implementation');
  assert.ok(first.walks >= 1);
  assert.equal(first.changed, false);
  assert.equal(first.loaded, await implementationSourceFingerprint(runtime));
  const second = await start();
  assert.equal(second.reads, 0, 'an unchanged implementation is not hashed by the next process');
  assert.ok(second.walks >= 1, 'its file stats are compared');
  assert.equal(second.loaded, first.loaded);
  assert.equal(second.changed, false);
  await fs.appendFile(target, '\n// owned source change\n');
  const edited = await start();
  assert.equal(edited.reads, 1, 'an edited implementation is hashed again');
  assert.equal(edited.loaded, await implementationSourceFingerprint(runtime));
  assert.notEqual(edited.loaded, first.loaded);
  assert.equal(edited.changed, false);

  // A toolkit file edited between the import and the first start: the modules of this process are the earlier files,
  // which no process hashed and which can no longer be read.
  await fs.appendFile(target, '\n// owned change before the import\n');
  const asImported = await implementationSourceFingerprint(runtime);
  const late = await start({ edit: '\n// owned change after the import\n' });
  const asStarted = await implementationSourceFingerprint(runtime);
  assert.notEqual(asStarted, asImported);
  assert.equal(late.changed, true, 'the files of the first start are not the loaded ones');
  assert.notEqual(late.loaded, asStarted, 'the edited files are not reported as loaded');
  assert.notEqual(late.loaded, asImported);
  assert.match(late.loaded, /^[0-9a-f]{64}$/);
});

// @test-kind contract+tooling: generated SDK lock fixtures must preserve the implementation hash used by concurrent acceptance runs.
test('fresh Mirage startup tolerates an exclusively locked SDK build product', async (t) => {
  // A copied runtime with its own test-sdk folder: nothing else writes to the tree whose hash is compared.
  const { runtime: implementationRoot, target } = await copiedRuntime(t, 'sim-fingerprint-lock-', {
    ownFolders: ['test-sdk'],
  });
  const before = await implementationSourceFingerprint(implementationRoot);
  const owned = path.join(implementationRoot, 'test-sdk', 'fingerprint-lock');
  const generated = path.join(owned, 'obj', 'apphost.exe');
  const portal = path.join(owned, 'obj', 'portal');
  await fs.mkdir(portal, { recursive: true });
  await fs.writeFile(path.join(portal, 'website.yml'), 'adx_websiteid: fixture\nadx_name: Locked fixture\n');
  await fs.writeFile(generated, 'owned SDK build product');
  const stop = (child) => async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close');
      child.kill();
      await closed;
    }
  };
  if (process.platform === 'win32') {
    const locker = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '$f=[System.IO.File]::Open($env:PAQVILO_TEST_LOCK,[System.IO.FileMode]::Open,[System.IO.FileAccess]::ReadWrite,[System.IO.FileShare]::None); try { [Console]::WriteLine("LOCKED"); [Console]::In.ReadLine() | Out-Null } finally { $f.Dispose() }',
      ],
      { env: { ...process.env, PAQVILO_TEST_LOCK: generated }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    ownedFixture(t).add(stop(locker));
    const [ready] = await once(locker.stdout, 'data');
    assert.match(ready.toString(), /LOCKED/);
    await assert.rejects(sourceFingerprint(implementationRoot), { code: 'EBUSY' });
  }
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { createSimulator } from ${JSON.stringify(pathToFileURL(target).href)}; let simulator; try { simulator = await createSimulator({ sourceDir: process.env.PAQ_TEST_PORTAL, stateFile: process.env.PAQ_TEST_STATE, port: 0, watch: false, dataverse: { enabled: false } }); await simulator.close(); simulator = undefined; console.log("MIRAGE_STARTED"); } finally { await simulator?.close(); }`,
    ],
    {
      env: {
        ...process.env,
        PAQ_TEST_PORTAL: portal,
        PAQ_TEST_STATE: path.join(owned, 'obj', 'state.json'),
      },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  ownedFixture(t).add(stop(child));
  let stdout = '',
    stderr = '';
  child.stdout.on('data', (value) => {
    stdout += value;
  });
  child.stderr.on('data', (value) => {
    stderr += value;
  });
  const [code] = await once(child, 'close');
  assert.equal(code, 0, stderr);
  assert.match(stdout, /MIRAGE_STARTED/);
  assert.equal(
    await implementationSourceFingerprint(implementationRoot),
    before,
    'temporary fixture data and runtime state must not invalidate independent acceptance evidence',
  );
});

test('cached implementation fingerprints match full hashes and follow same-size edits, additions and removals', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'sim-cached-fingerprint-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'admin'));
  await fs.writeFile(path.join(root, 'admin', 'app.mjs'), 'export const version = 1;');
  await fs.mkdir(path.join(root, 'node_modules'));
  await fs.writeFile(path.join(root, 'node_modules', 'ignored.js'), 'ignored');
  const first = await cachedSourceFingerprint(root);
  assert.equal(first, await sourceFingerprint(root));
  assert.equal(await cachedSourceFingerprint(root), first, 'unchanged files reuse the digest');
  // Back-to-back same-size writes usually share one file-time tick (Linux coarse clocks): each must still be seen.
  let edited = first;
  for (const version of [2, 3, 4, 5]) {
    await fs.writeFile(path.join(root, 'admin', 'app.mjs'), `export const version = ${version};`);
    const next = await cachedSourceFingerprint(root);
    assert.notEqual(next, edited, `a same-size edit to version ${version} invalidates the cached digest`);
    assert.equal(next, await sourceFingerprint(root));
    edited = next;
  }
  await fs.writeFile(path.join(root, 'admin', 'style.css'), 'body{}');
  const added = await cachedSourceFingerprint(root);
  assert.notEqual(added, edited);
  assert.equal(added, await sourceFingerprint(root));
  await fs.rm(path.join(root, 'admin', 'style.css'));
  assert.equal(await cachedSourceFingerprint(root), edited);
  await fs.writeFile(path.join(root, 'node_modules', 'ignored.js'), 'still ignored');
  assert.equal(await cachedSourceFingerprint(root), edited, 'excluded folders stay excluded');
});

test('a file removed during the walk is left out and another read failure rejects the hash', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'sim-fingerprint-reads-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  // More files than reads run at a time, so a failure arrives while later reads are still in flight.
  for (let n = 0; n < 80; n++) await fs.writeFile(path.join(root, `file-${String(n).padStart(2, '0')}.txt`), `${n}`);
  const removed = path.join(root, 'file-07.txt');
  await fs.rm(removed);
  const withoutRemoved = await sourceFingerprint(root);
  await fs.writeFile(removed, '7');
  const read = fs.readFile;
  const failing = (files, code) =>
    t.mock.method(fs, 'readFile', (target, ...rest) =>
      files.includes(target) ? Promise.reject(Object.assign(new Error(code), { code })) : read(target, ...rest),
    );
  failing([removed], 'ENOENT');
  assert.equal(await sourceFingerprint(root), withoutRemoved, 'a file gone before its read is not hashed');
  t.mock.restoreAll();
  // The second failure is still in flight when the first rejects the hash: it must not surface as an unhandled rejection.
  failing([path.join(root, 'file-03.txt'), path.join(root, 'file-05.txt')], 'EBUSY');
  await assert.rejects(sourceFingerprint(root), { code: 'EBUSY' });
});

test('cached implementation fingerprints skip a file removed while the signature walk runs', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'sim-cached-removal-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'kept.mjs'), 'export const kept = true;');
  const removed = path.join(root, 'removed.mjs');
  await fs.writeFile(removed, 'export const removed = true;');
  // Another process (a test cleaning up its fixture) removes the file between the listing and its stat.
  const restoreStat = removeAtMetadataStat(t, removed);
  const digest = await cachedImplementationSourceFingerprint(root);
  restoreStat();
  t.mock.restoreAll();
  assert.equal(digest, await implementationSourceFingerprint(root));
});

test('an on-demand browser asset edit invalidates evidence from still-loaded modules', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'sim-implementation-evidence-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'browser.js'), 'window.localVersion = 1;');
  const loaded = await sourceFingerprint(root);
  const state = {
    config: {},
    data: {},
    status: {
      ...implementationEvidence(loaded, loaded),
      sourceFingerprint: 'portal',
      localOrigin: 'http://127.0.0.1:1',
    },
  };
  const report = {
    passed: true,
    verified: true,
    localOrigin: state.status.localOrigin,
    simulator: {
      stateSha256: stateFingerprint(state),
      sourceFingerprint: 'portal',
      implementationFingerprint: state.status.implementationFingerprint,
    },
  };
  assert.equal(observedEvidence(report, state).passed, true);
  await fs.writeFile(path.join(root, 'browser.js'), 'window.localVersion = 2;');
  Object.assign(state.status, implementationEvidence(loaded, await sourceFingerprint(root)));
  assert.equal(state.status.loadedImplementationFingerprint, loaded);
  assert.equal(state.status.implementationChanged, true);
  assert.equal(observedEvidence(report, state).passed, false);
});
test('observed parity becomes stale after identity, data, source or origin changes', () => {
  const state = {
    config: { identity: { id: 'one' } },
    data: { contact: [] },
    status: {
      sourceFingerprint: 'source',
      implementationFingerprint: 'runtime',
      localOrigin: 'http://127.0.0.1:1',
    },
  };
  const report = {
    passed: true,
    verified: true,
    localOrigin: state.status.localOrigin,
    simulator: {
      stateSha256: stateFingerprint(state),
      sourceFingerprint: 'source',
      implementationFingerprint: 'runtime',
    },
  };
  assert.equal(observedEvidence(report, state).passed, true);
  for (const mutate of [
    (s) => (s.config.identity.id = 'two'),
    (s) => s.data.contact.push({ id: 'new' }),
    (s) => (s.status.sourceFingerprint = 'changed'),
    (s) => (s.status.implementationFingerprint = 'changed'),
    (s) => delete s.status.implementationFingerprint,
    (s) => (s.status.localOrigin = 'http://127.0.0.1:2'),
  ]) {
    const changed = structuredClone(state);
    mutate(changed);
    const result = observedEvidence(report, changed);
    assert.equal(result.passed, false);
    assert.equal(result.verified, false);
    assert.equal(result.stale, true);
    assert.equal(result.originalPassed, true);
  }
});
