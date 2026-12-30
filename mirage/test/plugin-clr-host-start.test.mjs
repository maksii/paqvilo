// @test-kind contract: a CLR step's time starts when its host reports that it is ready to serve; the host's start is bounded by its own hang guard
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import syncFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { pathToFileURL } from 'node:url';
import workerThreads from 'node:worker_threads';
import { clrToolchain } from '../lib/clr-toolchain.mjs';
import { executeClrPlugin, closeClrHostPool, clrHostPoolStatus } from '../lib/plugin-clr.mjs';
import { CLR_SKIP, compileClr, toolchainPaths } from './fixtures/clr-sdk.mjs';

// The forced schedule: every CLR worker starts its host this long after it was created, past the step's
// 100 ms timeout plus the main thread's 1 s margin.
const START_DELAY_MS = 1_500;

// The line a host writes once it can serve: an invented host writes it first.
const READY = String.raw`System.Console.WriteLine("{\"kind\":\"ready\"}");`;

// Every CLR worker the code under test creates runs `entry` first, which then imports the CLR worker it wraps; `exits`
// receives each wrapped worker's exit.
function wrapClrWorkers(entry, workerData = {}, exits = []) {
  const { Worker } = workerThreads;
  const wrapper = new URL(entry, import.meta.url);
  workerThreads.Worker = class extends Worker {
    constructor(url, options) {
      super(wrapper, { ...options, workerData: { ...options.workerData, workerUrl: String(url), ...workerData } });
      // Not events.once: a worker that ends by throwing emits 'error' before 'exit'.
      exits.push(new Promise((resolve) => this.once('exit', resolve)));
    }
  };
  syncBuiltinESMExports();
  return () => {
    workerThreads.Worker = Worker;
    syncBuiltinESMExports();
  };
}

// Stops the clock of the main thread, so no deadline of a step or a host start can end its wait: only a report can.
function stopClock(t) {
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
}

// No toolchain required. The worker or launcher fails before it can read the executable.
for (const persistentHost of [false, true])
  for (const awaitIo of [false, true])
    test(`a broken ${persistentHost ? 'pooled' : 'fresh'} CLR worker ends its step by its failure, not by a deadline (${awaitIo ? 'awaitIo' : 'sync'})`, async (t) => {
      t.after(() => closeClrHostPool());
      stopClock(t);
      const runtime = await silentHostRuntime(t, { persistentHost }, null);
      const root = path.dirname(runtime.directory);
      runtime.launcher = path.join(root, 'missing-launcher.exe');
      const entry = path.join(root, 'broken-worker.mjs');
      const failures = [
        {
          entry,
          source: 'throw new Error("invented startup failure");',
          message: /invented startup failure/,
          stack: /broken-worker\.mjs:1/,
        },
        {
          entry,
          source: 'import "./missing-worker-host.mjs";',
          message: /missing-worker-host\.mjs/,
          stack: /ERR_MODULE_NOT_FOUND|Cannot find module/,
        },
        { entry, source: 'process.exit(7);', message: /exit code 7/ },
        { entry, source: 'process.exit(0);', message: /exit code 0/ },
        {
          entry: path.join(root, 'missing-worker.mjs'),
          message: /missing-worker\.mjs/,
          stack: /ERR_MODULE_NOT_FOUND|Cannot find module/,
        },
        { message: /^spawn ENOENT: the system did not start missing-launcher\.exe\.$/, stack: /child_process/ },
      ];
      // With the message port closed, only the parent's worker events can wake an asynchronous caller.
      if (awaitIo) {
        const close = "import { workerData } from 'node:worker_threads'; workerData.port.close(); ";
        failures.push(
          {
            entry,
            source: close + 'throw new Error("worker event failure");',
            message: /worker event failure/,
            stack: /broken-worker\.mjs:1/,
          },
          { entry, source: close + 'process.exit(8);', message: /exit code 8/ },
        );
      }
      for (const { entry: file, source, message, stack } of failures) {
        if (source) await fs.writeFile(file, source);
        const workers = [];
        const restore = file ? wrapClrWorkers(pathToFileURL(file), {}, workers) : null;
        try {
          await assert.rejects(
            async () => executeClrPlugin(runtime, {}, { store: {}, awaitIo }),
            (error) => {
              assert.equal(error.status, 503);
              assert.equal(error.code, 'LocalPluginHostUnavailable');
              assert.match(error.message, message);
              assert.match(error.stack, stack ?? message);
              return true;
            },
          );
        } finally {
          restore?.();
        }
        await Promise.all(workers);
        assert.deepEqual(clrHostPoolStatus(), []);
        assert.deepEqual(
          (await fs.readdir(root)).filter((name) => name.startsWith('clr-')),
          [],
        );
      }
    });

test('one worker failure rejects every waiting pooled invocation with its original stack', async (t) => {
  const runtime = await silentHostRuntime(t, { persistentHost: true }, null);
  runtime.launcher = null;
  const entry = path.join(path.dirname(runtime.directory), 'concurrent-worker.mjs');
  await fs.writeFile(
    entry,
    `
    import { workerData } from 'node:worker_threads';
    let calls = 0;
    workerData.port.on('message', ({ kind }) => {
      if (kind === 'invoke' && ++calls === 2) throw new Error('shared worker failure');
    });
  `,
  );
  stopClock(t);
  const workers = [];
  t.after(wrapClrWorkers(pathToFileURL(entry), {}, workers));
  t.after(() => closeClrHostPool());
  const invoke = () =>
    assert.rejects(executeClrPlugin(runtime, {}, { store: {}, awaitIo: true }), {
      code: 'LocalPluginHostUnavailable',
      message: 'shared worker failure',
      stack: /concurrent-worker\.mjs/,
    });
  await Promise.all([invoke(), invoke()]);
  assert.equal(workers.length, 1);
  await Promise.all(workers);
  assert.deepEqual(clrHostPoolStatus(), []);
});

for (const persistentHost of [false, true])
  test(
    `a ${persistentHost ? 'pooled' : 'fresh'} CLR step whose host starts late times out on its host, not before it`,
    { skip: CLR_SKIP },
    async (t) => {
      t.after(() => closeClrHostPool());
      const runtime = await silentHostRuntime(t, { persistentHost, timeoutMs: 100 });
      const restore = wrapClrWorkers('./fixtures/clr-delayed-worker.mjs', { startDelayMs: START_DELAY_MS });
      const notes = [];
      try {
        assert.throws(
          () => executeClrPlugin(runtime, {}, { store: {}, diagnostic: (note) => notes.push(note) }),
          (error) => error.code === 'LocalPluginTimeout',
        );
      } finally {
        restore();
      }
      const started = notes.filter((note) => note.code === 'PLUGIN_CLR_HOST_STARTED');
      const stopped = notes.filter((note) => note.code === 'PLUGIN_CLR_HOST_STOPPED');
      assert.equal(started.length, 1, 'the timeout is decided after the host started');
      assert.deepEqual(
        stopped.map((note) => [note.pid, note.absenceVerified]),
        [[started[0].pid, true]],
        'the timed-out host is stopped and verified absent',
      );
    },
  );

for (const persistentHost of [false, true])
  test(
    `a ${persistentHost ? 'pooled' : 'fresh'} CLR step times out on the main thread's deadline from its host's ready report when the worker's own timer never fires`,
    { skip: CLR_SKIP },
    async (t) => {
      t.after(() => closeClrHostPool());
      const timeoutMs = 100;
      // The host answers once the gate file exists; the clock below writes it only after the main thread has checked
      // its deadline once since the host was ready without ending the step.
      const gate = path.join(await fs.realpath(os.tmpdir()), 'paqvilo-clr-gate-' + process.pid + '-' + persistentHost);
      t.after(() => fs.rm(gate, { force: true }));
      const runtime = await silentHostRuntime(
        t,
        { persistentHost, timeoutMs },
        `public static class Gated{public static void Main(){${READY}System.Console.ReadLine();while(!System.IO.File.Exists(` +
          JSON.stringify(gate) +
          String.raw`))System.Threading.Thread.Sleep(10);System.Console.WriteLine("{\"kind\":\"result\"}");System.Threading.Thread.Sleep(System.Threading.Timeout.Infinite);}}`,
      );
      // The main thread's clock: once the host is ready it reads the step's timeout plus the 1 s margin later, so
      // the first deadline check after that ends the step; any later check opens the gate.
      const now = Date.now;
      let skew = 0,
        checks = -1;
      t.mock.method(Date, 'now', () => {
        if (checks >= 0 && ++checks === 2) syncFs.writeFileSync(gate, '');
        return now.call(Date) + skew;
      });
      const restore = wrapClrWorkers('./fixtures/clr-timerless-worker.mjs');
      const notes = [];
      const diagnostic = (note) => {
        notes.push(note);
        if (note.code !== 'PLUGIN_CLR_HOST_READY') return;
        skew = timeoutMs + 1001;
        checks = 0;
      };
      try {
        assert.throws(
          () => executeClrPlugin(runtime, {}, { store: {}, diagnostic }),
          (error) => error.code === 'LocalPluginTimeout',
        );
      } finally {
        restore();
        t.mock.restoreAll();
      }
      const started = notes.filter((note) => note.code === 'PLUGIN_CLR_HOST_STARTED');
      const stopped = notes.filter((note) => note.code === 'PLUGIN_CLR_HOST_STOPPED');
      assert.equal(started.length, 1, 'one host started');
      assert.deepEqual(
        stopped.map((note) => [note.pid, note.absenceVerified]),
        [[started[0].pid, true]],
        'the timed-out host is stopped and verified absent',
      );
    },
  );

for (const persistentHost of [false, true])
  test(
    `a ${persistentHost ? 'pooled' : 'fresh'} CLR worker whose host start is refused at once reports it at once`,
    { skip: CLR_SKIP },
    async (t) => {
      t.after(() => closeClrHostPool());
      const runtime = await silentHostRuntime(t, { persistentHost });
      const program = path.basename(clrToolchain().launcher ?? runtime.executable);
      const workers = [];
      const restore = wrapClrWorkers('./fixtures/clr-spawn-refused-worker.mjs', {}, workers);
      const notes = [];
      try {
        assert.throws(
          () => executeClrPlugin(runtime, {}, { store: {}, diagnostic: (note) => notes.push(note) }),
          (error) =>
            error.status === 503 &&
            error.code === 'LocalPluginHostUnavailable' &&
            error.message === `spawn EINVAL: the system did not start ${program}.` &&
            error.stack.includes('clr-spawn-refused-worker.mjs'),
        );
      } finally {
        restore();
      }
      assert.equal(workers.length, 1, 'one worker was created');
      await Promise.all(workers);
      assert.deepEqual(
        notes.map((note) => note.code),
        ['PLUGIN_CLR_HOST_REFUSED'],
        'no host process existed to start or stop',
      );
      assert.deepEqual(clrHostPoolStatus(), [], 'no pooled host remains');
      assert.deepEqual(
        (await fs.readdir(path.dirname(runtime.directory))).filter((name) => name.startsWith('clr-')),
        [],
        'no execution snapshot remains',
      );
    },
  );

// @test-kind contract+security: distinguish unavailable host files from altered execution bytes and keep local paths out of API errors
for (const failure of ['missing runtime', 'missing copy', 'read denied', 'copy denied', 'changed bytes'])
  test(`a pooled CLR host reports ${failure} before the step runs`, async (t) => {
    const runtime = await silentHostRuntime(t, { persistentHost: true }, null);
    const root = path.dirname(runtime.directory);
    const { writeFileSync, openSync } = syncFs;
    let host = runtime.executable;
    if (failure === 'missing runtime') await fs.unlink(host);
    t.mock.method(syncFs, 'writeFileSync', (file, bytes, options) => {
      if (path.basename(file) !== 'Silent.exe') return writeFileSync(file, bytes, options);
      host = file;
      if (failure === 'copy denied') throw Object.assign(new Error(file), { code: 'EPERM' });
      writeFileSync(file, failure === 'changed bytes' ? 'different bytes' : bytes, options);
      if (failure === 'missing copy') syncFs.unlinkSync(file);
    });
    t.mock.method(syncFs, 'openSync', (file, ...args) => {
      if (failure === 'read denied' && args[0] === 'r' && file === host && host !== runtime.executable)
        throw Object.assign(new Error(file), { code: 'EACCES' });
      return openSync(file, ...args);
    });
    // A worker cannot launch the invented executable while the parent checks the snapshot.
    const workers = [],
      notes = [];
    const restore = wrapClrWorkers('./fixtures/clr-spawn-refused-worker.mjs', {}, workers);
    try {
      const invoke = () => executeClrPlugin(runtime, {}, { store: {}, diagnostic: (note) => notes.push(note) });
      if (failure === 'changed bytes') {
        assert.throws(invoke, { status: 409, code: 'LocalPluginSourceChanged' });
        assert.deepEqual(notes, []);
      } else {
        assert.throws(invoke, (error) => {
          assert.equal(error.status, 503);
          assert.equal(error.code, 'LocalPluginHostUnavailable');
          assert.match(error.message, /Silent\.exe.*antivirus/);
          assert.ok(!error.message.includes(root));
          return true;
        });
        assert.deepEqual(
          notes.map((note) => note.code),
          ['PLUGIN_CLR_HOST_REFUSED'],
        );
        assert.ok(notes[0].message.includes(host));
        const reason = { 'read denied': 'EACCES', 'copy denied': 'EPERM' }[failure] ?? 'ENOENT';
        assert.ok(notes[0].message.includes(reason));
      }
    } finally {
      restore();
      await Promise.all(workers);
    }
    assert.deepEqual(clrHostPoolStatus(), []);
    assert.deepEqual(await fs.readdir(root), ['runtime']);
  });

// @test-kind contract+security: every prepared file is checked before launch and a missing file reveals its path only locally
for (const persistentHost of [false, true])
  test(`a ${persistentHost ? 'pooled' : 'fresh'} CLR host reports a missing prepared dependency`, async (t) => {
    const runtime = await silentHostRuntime(t, { persistentHost }, null);
    const manifest = path.join(runtime.directory, 'Silent.runtimeconfig.json');
    runtime.files.push({ path: manifest, sha256: 'absent', toolchain: true });
    runtime.allowedFiles.push(path.basename(manifest));
    const notes = [];
    const invoke = () => executeClrPlugin(runtime, {}, { store: {}, diagnostic: (note) => notes.push(note) });
    assert.throws(invoke, (error) => {
      assert.equal(error.status, 503);
      assert.equal(error.code, 'LocalPluginHostUnavailable');
      assert.match(error.message, /Silent\.runtimeconfig\.json \(ENOENT\)/);
      assert.ok(!error.message.includes(runtime.directory));
      return true;
    });
    assert.equal(notes.length, 1);
    assert.equal(notes[0].code, 'PLUGIN_CLR_HOST_REFUSED');
    assert.ok(notes[0].message.includes(manifest));
    assert.deepEqual(clrHostPoolStatus(), []);
  });

// @test-kind contract: a prepared host's failure takes precedence over the invocation size limit
test('a missing prepared host is reported even when the input is oversized', async (t) => {
  const input = { name: 'oversized' };
  const context = JSON.stringify(input);
  const { byteLength } = Buffer;
  t.mock.method(Buffer, 'byteLength', (value, encoding) =>
    value === context ? 128 * 1024 * 1024 : byteLength(value, encoding),
  );
  for (const persistentHost of [false, true]) {
    const runtime = await silentHostRuntime(t, { persistentHost }, null);
    const invoke = () => executeClrPlugin(runtime, input, { store: {} });
    assert.throws(invoke, { code: 'LocalPluginInputLimit' });
    await fs.unlink(runtime.executable);
    assert.throws(invoke, { code: 'LocalPluginHostUnavailable', status: 503 });
  }
});

// @test-kind contract+security: writing a fresh execution copy can fail before the host runs
test('a denied fresh assembly copy reports the file without its path', async (t) => {
  const runtime = await silentHostRuntime(t, { persistentHost: false }, null);
  const { writeFileSync } = syncFs;
  const notes = [];
  t.mock.method(syncFs, 'writeFileSync', (file, ...args) => {
    if (path.basename(file) === 'Original.dll') throw Object.assign(new Error(file), { code: 'EPERM' });
    return writeFileSync(file, ...args);
  });
  assert.throws(() => executeClrPlugin(runtime, {}, { store: {}, diagnostic: (note) => notes.push(note) }), {
    status: 503,
    code: 'LocalPluginHostUnavailable',
    message: /^Cannot access CLR host file Original\.dll \(EPERM\)/,
  });
  assert.equal(notes[0].code, 'PLUGIN_CLR_HOST_REFUSED');
  assert.deepEqual(await fs.readdir(path.dirname(runtime.directory)), ['runtime']);
});

// @test-kind contract+security: inaccessible CLR directories fail with a redacted 503 before any plug-in executes
for (const [method, code] of [
  ['lstatSync', 'EACCES'],
  ['readdirSync', 'EPERM'],
  ['mkdtempSync', 'EACCES'],
])
  test(`a denied CLR directory operation (${method}) keeps local paths out of the response`, async (t) => {
    const runtime = await silentHostRuntime(t, { persistentHost: true }, null);
    const root = path.dirname(runtime.directory);
    const notes = [];
    const original = syncFs[method];
    t.mock.method(syncFs, method, (file, ...args) => {
      if (file === runtime.directory || String(file).startsWith(path.join(root, 'clr-pool-')))
        throw Object.assign(new Error(file), { code, path: file });
      return original(file, ...args);
    });
    assert.throws(
      () => executeClrPlugin(runtime, {}, { store: {}, diagnostic: (note) => notes.push(note) }),
      (error) => {
        assert.equal(error.status, 503);
        assert.equal(error.code, 'LocalPluginHostUnavailable');
        assert.match(error.message, /directory.*antivirus/);
        assert.ok(error.message.includes(code));
        assert.ok(!error.message.includes(root));
        return true;
      },
    );
    assert.deepEqual(
      notes.map((note) => note.code),
      ['PLUGIN_CLR_HOST_REFUSED'],
    );
    assert.ok(notes[0].message.includes(root));
    assert.deepEqual(clrHostPoolStatus(), []);
  });

// @test-kind security: changes to the runtime directory identity and contents remain integrity failures
test('a changed CLR directory still fails the integrity check', async (t) => {
  const runtime = await silentHostRuntime(t, { persistentHost: true }, null);
  const notes = [];
  const invoke = () => executeClrPlugin(runtime, {}, { store: {}, diagnostic: (note) => notes.push(note) });
  await fs.writeFile(path.join(runtime.directory, 'Unexpected.dll'), 'invented file');
  assert.throws(invoke, { status: 409, code: 'LocalPluginSourceChanged' });
  await fs.unlink(path.join(runtime.directory, 'Unexpected.dll'));
  const target = runtime.directory + '-original';
  await fs.rename(runtime.directory, target);
  await fs.symlink(target, runtime.directory, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(invoke, { status: 409, code: 'LocalPluginSourceChanged' });
  assert.deepEqual(notes, []);
});

test('an inaccessible pooled host still reports the original refusal when cleanup also fails', async (t) => {
  const runtime = await silentHostRuntime(t, { persistentHost: true }, null);
  const { writeFileSync, unlinkSync } = syncFs;
  const notes = [];
  t.mock.method(syncFs, 'writeFileSync', (file, ...args) => {
    if (path.basename(file) === 'Silent.exe') throw Object.assign(new Error(file), { code: 'EPERM' });
    return writeFileSync(file, ...args);
  });
  t.mock.method(syncFs, 'unlinkSync', (file) => {
    if (path.basename(file) === 'Silent.exe') throw Object.assign(new Error(file), { code: 'EACCES' });
    return unlinkSync(file);
  });
  assert.throws(() => executeClrPlugin(runtime, {}, { store: {}, diagnostic: (note) => notes.push(note) }), {
    status: 503,
    code: 'LocalPluginHostUnavailable',
    message: /Silent\.exe.*EPERM/,
  });
  assert.deepEqual(
    notes.map((note) => note.code),
    ['PLUGIN_CLR_HOST_REFUSED', 'PLUGIN_CLR_CLEANUP'],
  );
  assert.match(notes[1].message, /EACCES/);
  assert.deepEqual(clrHostPoolStatus(), []);
});

// Windows reports a program that a policy blocks as EPERM or EACCES, or as UNKNOWN for an error Node has no name for. One
// that an antivirus removed is missing. The host of modern .NET is started by the installed dotnet, often in a home folder.
const BLOCKED =
  'the system refused to start Silent.exe. An application control policy or an antivirus may block this program.';
for (const persistentHost of [false, true])
  for (const [launcher, refusal, outcome] of [
    [null, 'EPERM', BLOCKED],
    [null, 'EACCES', BLOCKED],
    [null, 'UNKNOWN', BLOCKED],
    [null, 'ENOENT', 'the system did not start Silent.exe.'],
    ['dotnet', 'EACCES', 'the system did not start dotnet.'],
    ['dotnet', 'ENOENT', 'the system did not start dotnet.'],
  ])
    test(`a ${persistentHost ? 'pooled' : 'fresh'} CLR host the system does not start (${launcher ? launcher + ' ' : ''}${refusal}) is named without its path`, async (t) => {
      const runtime = await silentHostRuntime(t, { persistentHost }, null);
      const root = path.dirname(runtime.directory);
      runtime.launcher = launcher && path.join(root, launcher);
      const workers = [],
        notes = [];
      const restore = wrapClrWorkers('./fixtures/clr-spawn-refused-worker.mjs', { refusal }, workers);
      try {
        assert.throws(
          () => executeClrPlugin(runtime, {}, { store: {}, diagnostic: (note) => notes.push(note) }),
          (error) => {
            assert.equal(error.status, 503);
            assert.equal(error.code, 'LocalPluginHostUnavailable');
            // Callers of the API get the message: it names the file without its local path.
            assert.equal(error.message, `spawn ${refusal}: ${outcome}`);
            assert.match(error.stack, /Caused by: Error: spawn .*node:internal\/child_process/s);
            return true;
          },
        );
      } finally {
        restore();
      }
      await Promise.all(workers);
      const refused = notes.filter((note) => note.code === 'PLUGIN_CLR_HOST_REFUSED');
      assert.deepEqual(
        refused.map((note) => [note.severity, note.message.includes(root)]),
        [['error', true]],
        'the diagnostic has the whole path',
      );
      assert.deepEqual(clrHostPoolStatus(), []);
    });

for (const persistentHost of [false, true])
  test(
    `a ${persistentHost ? 'pooled' : 'fresh'} CLR step whose host is ready after the step's timeout still runs`,
    { skip: CLR_SKIP },
    async (t) => {
      t.after(() => closeClrHostPool());
      // The host takes longer to start than the step's timeout and the main thread's margin, then reports that it is
      // ready and answers in one write.
      const runtime = await silentHostRuntime(
        t,
        { persistentHost, timeoutMs: 100 },
        `public static class Slow{public static void Main(){System.Threading.Thread.Sleep(${START_DELAY_MS});System.Console.Write(` +
          String.raw`"{\"kind\":\"ready\"}\n{\"kind\":\"result\",\"target\":\"invented\"}\n");System.Console.ReadLine();System.Threading.Thread.Sleep(System.Threading.Timeout.Infinite);}}`,
      );
      const notes = [];
      const result = executeClrPlugin(runtime, {}, { store: {}, diagnostic: (note) => notes.push(note) });
      assert.equal(result.target, 'invented');
      assert.deepEqual(notes.map((note) => note.code).slice(0, 2), [
        'PLUGIN_CLR_HOST_STARTED',
        'PLUGIN_CLR_HOST_READY',
      ]);
    },
  );

for (const persistentHost of [false, true])
  test(
    `a ${persistentHost ? 'pooled' : 'fresh'} CLR host that ends before it is ready is reported as a host that could not start, with its reason`,
    { skip: CLR_SKIP },
    async (t) => {
      t.after(() => closeClrHostPool());
      const runtime = await silentHostRuntime(
        t,
        { persistentHost },
        'public static class Failing{public static int Main(){System.Console.Error.WriteLine("Invented: no ICU package.");return 5;}}',
      );
      // An input larger than a pipe holds is still being written when the host ends. The slow one is sent after its end.
      const slow = {
        get text() {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
          return 'late';
        },
      };
      for (const input of [{}, { text: 'x'.repeat(3_000_000) }, slow])
        assert.throws(
          () => executeClrPlugin(runtime, input, { store: {}, diagnostic: () => {} }),
          (error) =>
            error.status === 503 &&
            error.code === 'LocalPluginHostUnavailable' &&
            error.message ===
              'The CLR host ended (exit code 5) before it could run a plug-in: Invented: no ICU package.',
        );
    },
  );

// A host compiled from an invented source in a fresh folder; by default it reads its invocation and never answers it.
async function silentHostRuntime(
  t,
  descriptor,
  code = `public static class Silent{public static void Main(){${READY}System.Console.ReadLine();System.Threading.Thread.Sleep(System.Threading.Timeout.Infinite);}}`,
) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'paqvilo-clr-host-start-')));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const directory = path.join(root, 'runtime');
  await fs.mkdir(directory);
  const source = path.join(root, 'Silent.cs'),
    executable = path.join(directory, 'Silent.exe'),
    assembly = path.join(directory, 'Original.dll');
  if (code === null) await fs.writeFile(executable, 'invented executable bytes');
  else {
    await fs.writeFile(source, code);
    compileClr(source, executable, { target: 'exe' });
  }
  await fs.writeFile(assembly, 'invented assembly bytes');
  const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
  const files = await Promise.all(
    [assembly, ...(code === null ? [] : toolchainPaths(executable)), executable].map(async (file) => ({
      path: file,
      sha256: hash(await fs.readFile(file)),
    })),
  );
  return {
    directory,
    assembly,
    executable,
    files,
    allowedFiles: files.map((file) => path.basename(file.path)),
    descriptor: { typeName: 'Invented.Original', ...descriptor },
    provenance: { hostSourceSha256: hash(await fs.readFile(new URL('../lib/plugin-clr-host.cs', import.meta.url))) },
  };
}
