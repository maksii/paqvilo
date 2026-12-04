// @test-kind contract: a CLR step's time starts when its host reports that it is ready to serve; the host's start is bounded by its own hang guard
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import syncFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import workerThreads from 'node:worker_threads';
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
      const workers = [];
      const restore = wrapClrWorkers('./fixtures/clr-spawn-refused-worker.mjs', {}, workers);
      const notes = [];
      try {
        assert.throws(
          () => executeClrPlugin(runtime, {}, { store: {}, diagnostic: (note) => notes.push(note) }),
          (error) =>
            error.status === 503 &&
            error.code === 'LocalPluginHostUnavailable' &&
            error.message ===
              (persistentHost ? 'Owned pooled CLR host could not start.' : 'spawn EINVAL (invented refusal)'),
        );
      } finally {
        restore();
      }
      assert.equal(workers.length, 1, 'one worker was created');
      await Promise.all(workers);
      assert.deepEqual(
        notes.filter((note) => /^PLUGIN_CLR_HOST_/.test(note.code)),
        [],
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
      // An input larger than a pipe holds is still being written when the host ends.
      for (const input of [{}, { text: 'x'.repeat(3_000_000) }])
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
  await fs.writeFile(source, code);
  compileClr(source, executable, { target: 'exe' });
  await fs.writeFile(assembly, 'invented assembly bytes');
  const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
  const files = await Promise.all(
    [assembly, ...toolchainPaths(executable), executable].map(async (file) => ({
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
