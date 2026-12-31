// @test-kind contract: owned fixtures remove their directories and restore state in order, and report every drain failure they retain.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import readline from 'node:readline';
import {
  ownedFixture,
  ownedClose,
  releaseOwnedFixture,
  removeFixtureDirectory,
  makeTemporaryDirectory,
} from '../testing/owned-fixture.mjs';
import { assertListenerClosed } from './support/closed-listener.mjs';

// hang guard only: a blocked synchronous child cannot be ended by the test runner
const CLI_HANG_GUARD_MS = 170_000;

test('drained fixture removal retains errors after its bounded asynchronous retry policy', async (t) => {
  const failure = Object.assign(new Error('Invented persistent cleanup failure'), { code: 'EACCES' });
  const calls = [];
  t.mock.method(fs, 'rm', async (...args) => {
    calls.push(args);
    throw failure;
  });
  await assert.rejects(removeFixtureDirectory('invented-owned-directory'), (error) => error === failure);
  // One whole removal that does not retry by itself: a refusal that is not a held file ends it at once.
  assert.deepEqual(calls, [['invented-owned-directory', { recursive: true, force: true }]]);
});

// A removal that names `held` as refused while `state.held`, counted; a real removal once it is released.
function heldRemoval(held, state, code = 'EPERM') {
  return async (directory, options) => {
    state.calls.push([directory, options]);
    if (!state.held) return fs.rm(directory, options);
    throw Object.assign(new Error(`${code}: operation not permitted, unlink '${held}'`), {
      code,
      syscall: 'unlink',
      path: held,
    });
  };
}

test('a file that stays held costs the same attempts at every depth and the failure names it', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'owned-fixture-held-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const attempts = [];
  for (const depth of [1, 2, 3]) {
    const directory = path.join(root, `depth-${depth}`);
    const folder = path.join(directory, ...Array.from({ length: depth - 1 }, (_, level) => `level-${level + 1}`));
    await fs.mkdir(folder, { recursive: true });
    const held = path.join(folder, 'held.bin');
    await fs.writeFile(held, 'invented bytes');
    const state = { held: true, calls: [] },
      waits = [];
    await assert.rejects(
      removeFixtureDirectory(directory, {
        retries: 4,
        retryDelay: 20,
        rm: heldRemoval(held, state),
        wait: async (milliseconds) => void waits.push(milliseconds),
      }),
      (error) => {
        assert.equal(error.code, 'EPERM');
        assert.equal(error.path, held);
        assert.equal(error.cause.syscall, 'unlink');
        assert.ok(error.message.includes(held), error.message);
        assert.ok(error.message.includes(directory), error.message);
        return true;
      },
    );
    // No attempt retries by itself, so nothing multiplies with the folder levels above the held file.
    for (const call of state.calls) assert.deepEqual(call, [directory, { recursive: true, force: true }]);
    assert.deepEqual(waits, [20, 40, 60, 80]);
    attempts.push(state.calls.length);
  }
  assert.deepEqual(attempts, [5, 5, 5]);
});

test('a removal succeeds when the held file is released between two attempts', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'owned-fixture-released-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const directory = path.join(root, 'fixture'),
    folder = path.join(directory, 'level-1', 'level-2'),
    held = path.join(folder, 'held.bin');
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(held, 'invented bytes');
  for (const code of ['EBUSY', 'EPERM', 'ENOTEMPTY']) {
    const state = { held: true, calls: [] },
      waits = [];
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(held, 'invented bytes');
    await removeFixtureDirectory(directory, {
      rm: heldRemoval(held, state, code),
      wait: async (milliseconds) => {
        waits.push(milliseconds);
        if (waits.length === 2) state.held = false;
      },
    });
    assert.equal(state.calls.length, 3, code);
    assert.deepEqual(waits, [100, 200], code);
    await assert.rejects(fs.stat(directory), { code: 'ENOENT' });
  }
});

test('the default allowance of a held fixture is 25 further attempts over about 32 s', async () => {
  const state = { held: true, calls: [] },
    waits = [];
  await assert.rejects(
    removeFixtureDirectory('invented-held-directory', {
      rm: heldRemoval('invented-held-directory', state, 'EBUSY'),
      wait: async (milliseconds) => void waits.push(milliseconds),
    }),
    { code: 'EBUSY', attempts: 26 },
  );
  assert.equal(state.calls.length, 26);
  assert.equal(
    waits.reduce((total, milliseconds) => total + milliseconds, 0),
    32_500,
  );
});

test(
  'a Windows file held three folders down fails the removal within its allowance and is named',
  { skip: process.platform !== 'win32' && 'Windows exclusive file handles prevent deletion' },
  async (t) => {
    const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'owned-fixture-deep-'));
    const folder = path.join(directory, 'level-1', 'level-2'),
      held = path.join(folder, 'held.log');
    await fs.mkdir(folder, { recursive: true });
    const child = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '$stream = [System.IO.File]::Open($env:PAQVILO_FIXTURE_LOG, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None); try { [Console]::WriteLine("holding-log"); [Console]::In.ReadLine() | Out-Null } finally { $stream.Dispose() }',
      ],
      { env: { ...process.env, PAQVILO_FIXTURE_LOG: held }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    );
    const { lines } = watchHeldFixture(t, child, directory);
    assert.equal((await once(lines, 'line', { signal: t.signal }))[0], 'holding-log');
    let attempts = 0;
    await assert.rejects(
      removeFixtureDirectory(directory, {
        retries: 3,
        retryDelay: 10,
        rm: (...args) => {
          attempts += 1;
          return fs.rm(...args);
        },
      }),
      (error) => {
        assert.ok(['EBUSY', 'EPERM'].includes(error.code), error.code);
        assert.equal(error.path, held);
        assert.ok(error.message.includes(held), error.message);
        return true;
      },
    );
    assert.equal(attempts, 4);
    await fs.stat(held);
  },
);

test('a resource registered after cleanup ran is released in order and the registration fails', async (t) => {
  const hooks = [],
    events = [],
    controller = new AbortController();
  const owner = ownedFixture({ after: (hook) => hooks.push(hook), signal: controller.signal });
  owner.remove(() => events.push('remove-on-time'));
  controller.abort();
  await hooks[0]();
  const warnings = [];
  t.mock.method(process, 'emitWarning', (warning) => warnings.push(warning));
  const failure = new Error('Invented late close failure');
  assert.throws(
    () =>
      owner.add(async () => {
        events.push('close-late');
        throw failure;
      }),
    /cleanup has already started/,
  );
  assert.throws(() => owner.remove(() => events.push('remove-late')), /cleanup has already started/);
  assert.deepEqual(events, ['remove-on-time']);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ['remove-on-time', 'close-late', 'remove-late']);
  assert.deepEqual(warnings, [failure]);
});

test('a late resource waits for the cleanup that is still running', async () => {
  const hooks = [],
    events = [];
  const owner = ownedFixture({ after: (hook) => hooks.push(hook) });
  let release;
  owner.add(async () => {
    await new Promise((resolve) => {
      release = resolve;
    });
    events.push('close-on-time');
  });
  const cleanup = hooks[0]();
  assert.throws(() => owner.add(() => events.push('close-late')), /cleanup has already started/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, []);
  release();
  await cleanup;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ['close-on-time', 'close-late']);
});

test('a resource registered after the test ended but before its hook ran is released by the hook', async () => {
  const hooks = [],
    events = [],
    controller = new AbortController();
  const owner = ownedFixture({ after: (hook) => hooks.push(hook), signal: controller.signal });
  controller.abort();
  assert.throws(() => owner.add(() => events.push('close')), /test has ended/);
  assert.deepEqual(events, []);
  await hooks[0]();
  assert.deepEqual(events, ['close']);
});

test('an owner first requested after its test ended releases what it is given at once', async () => {
  const events = [],
    controller = new AbortController();
  controller.abort();
  const owner = ownedFixture({ after: () => {}, signal: controller.signal });
  assert.throws(() => owner.add(() => events.push('close')), /cleanup has already started/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ['close']);
});

test('a resource registered after its test ended is closed and stops the abandoned body', async () => {
  const hooks = [],
    controller = new AbortController(),
    closed = { first: 0, second: 0 };
  const context = { after: (hook) => hooks.push(hook), signal: controller.signal };
  ownedClose(context, { close: async () => void closed.first++ });
  controller.abort();
  await Promise.all(hooks.map((hook) => hook()));
  const { promise, resolve } = Promise.withResolvers();
  const second = { close: async () => resolve(void closed.second++) };
  assert.throws(() => ownedClose(context, second), /already started/);
  await promise;
  assert.deepEqual(closed, { first: 1, second: 1 });
});

/** Runs the test file `fixture` in a test process of its own; resolves to its exit code and all it wrote. */
async function fixtureRun(t, fixture) {
  const child = spawn(process.execPath, ['--test', fixture], {
    windowsHide: true,
    signal: t.signal,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'NODE_TEST_CONTEXT')),
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  const [code] = await once(child, 'close');
  return { code, output };
}

test('a listener started by a body that outlived its timeout is closed and the test process ends', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'owned-fixture-late-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const fixture = path.join(root, 'late.test.mjs');
  const helperUrl = new URL('../testing/owned-fixture.mjs', import.meta.url).href;
  // The body waits until the owner's after hook has run, so it registers its listener after cleanup in every run.
  await fs.writeFile(
    fixture,
    `
    import test from 'node:test';
    import http from 'node:http';
    import { ownedFixture } from ${JSON.stringify(helperUrl)};
    test('late listener', { timeout: 1 }, async t => {
      const owner = ownedFixture(t);
      const cleanupRan = new Promise(resolve => t.after(resolve));
      await cleanupRan;
      const server = http.createServer();
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      console.log('late-listener-started');
      owner.add(() => new Promise(resolve => server.close(() => { console.log('late-listener-closed'); resolve(); })));
      console.log('UNEXPECTED_BODY_CONTINUED');
    });
  `,
  );
  const { code, output } = await fixtureRun(t, fixture);
  assert.equal(code, 1, output);
  assert.match(output, /test timed out after 1ms/);
  assert.match(output, /late-listener-started/);
  assert.match(output, /late-listener-closed/);
  assert.doesNotMatch(output, /UNEXPECTED_BODY_CONTINUED/);
});

test('a failed test whose after hook the runner skipped is released when its signal aborts', async (t) => {
  const hooks = [],
    events = [],
    controller = new AbortController(),
    failure = new Error('Invented close failure');
  // As node:test gives it: `error` is null until the test fails, and the signal aborts when the test is over.
  const context = { after: (hook) => hooks.push(hook), signal: controller.signal, error: null };
  const owner = ownedFixture(context);
  owner.add(() => {
    events.push('close-first');
    throw failure;
  });
  owner.add(async () => events.push('close-second'));
  owner.remove(() => events.push('remove'));
  const warnings = [];
  t.mock.method(process, 'emitWarning', (warning) => warnings.push(warning));
  // A hook registered before the owner's failed: the runner fails the test and ends it without the hooks after that one.
  context.error = new Error('Invented failure of an earlier after hook');
  controller.abort();
  await new Promise((resolve) => setImmediate(resolve));
  // Every closer ran; the directory of a failed close is kept, and nobody but the process is left to tell.
  assert.deepEqual(events, ['close-first', 'close-second']);
  assert.deepEqual(warnings, [failure]);
  assert.throws(() => owner.add(() => events.push('close-late')), /cleanup has already started/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ['close-first', 'close-second', 'close-late']);
  // The hook of a cancelled test still runs after its signal aborted: it reports the same cleanup and closes nothing twice.
  await assert.rejects(hooks[0](), (error) => error === failure);
  assert.deepEqual(events, ['close-first', 'close-second', 'close-late']);
});

test('a test that has not failed is released by its after hook and not by its signal', async () => {
  const hooks = [],
    events = [],
    controller = new AbortController();
  const owner = ownedFixture({ after: (hook) => hooks.push(hook), signal: controller.signal, error: null });
  owner.add(() => events.push('close'));
  controller.abort();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, []);
  await hooks[0]();
  assert.deepEqual(events, ['close']);
});

test("a hook the runner starts before the owner's gets the owned resources released first, and only once", async () => {
  const hooks = [],
    events = [],
    failure = new Error('Invented removal failure');
  const context = { after: (hook) => hooks.push(hook) },
    owner = ownedFixture(context);
  owner.add(async () => events.push('close'));
  owner.remove(() => {
    events.push('remove');
    throw failure;
  });
  // It resolves although the cleanup failed: the owner's own hook reports that.
  assert.equal(await releaseOwnedFixture(context), undefined);
  assert.deepEqual(events, ['close', 'remove']);
  assert.throws(() => owner.add(() => events.push('close-late')), /cleanup has already started/);
  await assert.rejects(hooks[0](), (error) => error === failure);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ['close', 'remove', 'close-late']);
  // A context without an owner has nothing to release and gets no owner by the question.
  const unowned = { after: () => assert.fail('no owner is made for a context that has none') };
  assert.equal(await releaseOwnedFixture(unowned), undefined);
});

test("an after hook that fails before the owner's leaves no listener open and the test process ends", async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'owned-fixture-skipped-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const fixture = path.join(root, 'skipped.test.mjs');
  const helperUrl = new URL('../testing/owned-fixture.mjs', import.meta.url).href;
  // In each test a hook registered before the owner's fails, so the runner never starts the owner's hook: after a test
  // that passed, after one that failed, and after one that was cancelled. An open listener keeps its process running.
  await fs.writeFile(
    fixture,
    `
    import test from 'node:test';
    import http from 'node:http';
    import { ownedFixture } from ${JSON.stringify(helperUrl)};
    async function listener(t, name) {
      t.after(() => { throw new Error('INVENTED_HOOK_FAILURE ' + name); });
      const server = http.createServer();
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      const owner = ownedFixture(t);
      owner.remove(() => console.log(name + '-removed'));
      owner.add(() => new Promise(resolve => server.close(() => { console.log(name + '-closed'); resolve(); })));
    }
    test('passes', async t => { await listener(t, 'passed'); });
    test('fails', async t => { await listener(t, 'failed'); throw new Error('INVENTED_BODY_FAILURE'); });
    test('is cancelled', { timeout: 200 }, async t => { await listener(t, 'cancelled'); await new Promise(() => {}); });
  `,
  );
  const { code, output } = await fixtureRun(t, fixture);
  assert.equal(code, 1, output);
  assert.match(output, /INVENTED_HOOK_FAILURE passed/);
  assert.match(output, /INVENTED_BODY_FAILURE/);
  assert.match(output, /test timed out after 200ms/);
  for (const name of ['passed', 'failed', 'cancelled']) {
    assert.match(output, new RegExp(`${name}-closed`));
    assert.match(output, new RegExp(`${name}-removed`));
  }
});

function watchHeldFixture(t, child, directory) {
  const closed = once(child, 'close');
  const lines = readline.createInterface({ input: child.stdout });
  ownedFixture(t).add(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
    lines.close();
    await removeFixtureDirectory(directory);
  });
  return { closed, lines };
}

test(
  'fixture removal permits a scheduled Windows exclusive log-handle release',
  {
    skip: process.platform !== 'win32' && 'Windows exclusive file handles prevent deletion',
  },
  async (t) => {
    const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'owned-fixture-log-'));
    const child = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '$stream = [System.IO.File]::Open($env:PAQVILO_FIXTURE_LOG, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None); try { [Console]::WriteLine("holding-log"); [Console]::In.ReadLine() | Out-Null } finally { $stream.Dispose() }',
      ],
      {
        env: { ...process.env, PAQVILO_FIXTURE_LOG: path.join(directory, 'chrome_debug.log') },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    const { closed, lines } = watchHeldFixture(t, child, directory);
    assert.equal((await once(lines, 'line', { signal: t.signal }))[0], 'holding-log');
    await assert.rejects(fs.rm(directory, { recursive: true, force: true }), (error) =>
      ['EBUSY', 'EPERM'].includes(error.code),
    );
    let released = false;
    setImmediate(() => {
      released = true;
      child.stdin.end('release\n');
    });
    await removeFixtureDirectory(directory);
    assert.equal(released, true);
    assert.deepEqual(await closed, [0, null]);
    await assert.rejects(fs.stat(directory), { code: 'ENOENT' });
  },
);

test(
  'fixture removal tolerates a held Windows solution directory handle',
  { skip: process.platform !== 'win32' && 'Windows directory handles prevent deletion' },
  async (t) => {
    const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'owned-fixture-directory-'));
    const solution = path.join(directory, 'solution');
    await fs.mkdir(solution);
    const child = spawn(process.execPath, ['-e', "console.log('holding-directory'); process.stdin.resume()"], {
      cwd: solution,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const { closed, lines } = watchHeldFixture(t, child, directory);
    assert.equal((await once(lines, 'line', { signal: t.signal }))[0], 'holding-directory');
    await assert.rejects(fs.rm(directory, { recursive: true, force: true }), (error) =>
      ['EBUSY', 'EPERM', 'EACCES'].includes(error.code),
    );
    const removal = removeFixtureDirectory(directory);
    child.stdin.end('release\n');
    assert.deepEqual(await closed, [0, null]);
    await removal;
    await assert.rejects(fs.stat(directory), { code: 'ENOENT' });
  },
);

test('one context shares its owner across builders and retains the declared close order', async () => {
  const hooks = [],
    context = { after: (hook) => hooks.push(hook) },
    events = [];
  const first = ownedFixture(context),
    second = ownedFixture(context);
  assert.equal(first, second);
  first.remove(() => events.push('remove-first'));
  second.add(async () => {
    await Promise.resolve();
    events.push('close-first');
  });
  first.remove(() => events.push('remove-second'));
  first.add(() => events.push('close-second'));
  assert.equal(hooks.length, 1);
  await hooks[0]();
  assert.deepEqual(events, ['close-first', 'close-second', 'remove-first', 'remove-second']);
});

test('all closers run after failure; one exact error is retained and every remover is skipped', async () => {
  const hooks = [],
    events = [],
    failure = new Error('Invented close failure');
  const context = { after: (hook) => hooks.push(hook) },
    owner = ownedFixture(context);
  owner.add(() => {
    events.push('first');
    throw failure;
  });
  owner.remove(() => events.push('remove-first'));
  owner.add(async () => events.push('second'));
  owner.remove(() => events.push('remove-second'));
  await assert.rejects(hooks[0], (error) => error === failure);
  assert.deepEqual(events, ['first', 'second']);
});

test('several close failures retain all original causes in registration order', async () => {
  const hooks = [],
    first = new Error('First owned failure'),
    second = new Error('Second owned failure');
  const owner = ownedFixture({ after: (hook) => hooks.push(hook) });
  owner.add(() => {
    throw first;
  });
  owner.add(async () => {
    throw second;
  });
  owner.remove(() => assert.fail('A failed drain must retain its directories'));
  await assert.rejects(
    hooks[0],
    (error) => error instanceof AggregateError && error.errors[0] === first && error.errors[1] === second,
  );
});

test('a directory failure occurs after listener shutdown and cannot retain its process handle', async () => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'owned-fixture-listener-'));
  // A body of its own: after the close, an answer from another listener on the freed port is told apart.
  const marker = randomUUID();
  const server = http.createServer((request, response) => response.end(marker));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + server.address().port,
    hooks = [],
    failure = new Error('Invented removal failure');
  const owner = ownedFixture({ after: (hook) => hooks.push(hook) });
  owner.remove(() => {
    assert.equal(server.listening, false);
    throw failure;
  });
  owner.add(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  try {
    await assert.rejects(hooks[0], (error) => error === failure);
    await assertListenerClosed(url, () =>
      fetch(url).then(
        async (response) => (await response.text()) === marker,
        () => false,
      ),
    );
    assert.ok((await fs.stat(root)).isDirectory());
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('cleanup awaits accepted asynchronous work before removing its state directory', async () => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'owned-fixture-write-'));
  const hooks = [],
    owner = ownedFixture({ after: (hook) => hooks.push(hook) });
  let release,
    removed = false;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const write = (async () => {
    await gate;
    await fs.writeFile(path.join(root, 'committed.json'), 'invented bytes');
  })();
  owner.remove(async () => {
    removed = true;
    assert.equal(await fs.readFile(path.join(root, 'committed.json'), 'utf8'), 'invented bytes');
    await fs.rm(root, { recursive: true, force: true });
  });
  owner.add(() => write);
  const cleanup = hooks[0]();
  try {
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(removed, false);
    release();
    await cleanup;
    await assert.rejects(fs.stat(root), { code: 'ENOENT' });
  } finally {
    release();
    await write;
    await cleanup.catch(() => {});
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a drained owner lets go of the resources it closed and the directories it removed', () => {
  const helperUrl = new URL('../testing/owned-fixture.mjs', import.meta.url).href;
  // The context keeps its hook, as the test runner does until the process ends. A collection is asked for after the
  // job that last used an object has ended; the number of rounds only bounds a failure.
  const source = `
    import { ownedFixture } from ${JSON.stringify(helperUrl)};
    const hooks = [], events = [];
    const context = { after: (hook) => hooks.push(hook) };
    const owner = ownedFixture(context);
    const held = (register, name) => {
      const resource = { name, bytes: new Array(1000).fill(name) };
      register(() => events.push(resource.name));
      return new WeakRef(resource);
    };
    const kept = [held(owner.add, 'closed'), held(owner.remove, 'removed')];
    const collected = async () => {
      for (let round = 0; round < 20 && kept.some((ref) => ref.deref()); round++) {
        await new Promise((resolve) => setImmediate(resolve));
        globalThis.gc();
      }
      return kept.map((ref) => ref.deref() === undefined);
    };
    const before = await collected();
    await hooks[0]();
    const after = await collected();
    let late;
    try { owner.add(() => events.push('late')); } catch (error) { late = error.message; }
    await new Promise((resolve) => setImmediate(resolve));
    console.log(JSON.stringify({ before, after, events, late, hooks: hooks.length }));
  `;
  const result = spawnSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', source], {
    encoding: 'utf8',
    timeout: CLI_HANG_GUARD_MS,
    windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    before: [false, false],
    after: [true, true],
    events: ['closed', 'removed', 'late'],
    late: 'Fixture cleanup has already started; the late resource is being released.',
    hooks: 1,
  });
});

test('independent contexts remain isolated when one context cannot drain', async () => {
  const firstHooks = [],
    secondHooks = [],
    first = ownedFixture({ after: (hook) => firstHooks.push(hook) });
  const second = ownedFixture({ after: (hook) => secondHooks.push(hook) }),
    failure = new Error('One context failed');
  let removed = false;
  first.add(() => {
    throw failure;
  });
  second.remove(() => {
    removed = true;
  });
  await assert.rejects(firstHooks[0], (error) => error === failure);
  await secondHooks[0]();
  assert.equal(removed, true);
});

test('the original test failure remains visible while later cleanup still runs', () => {
  const helperUrl = new URL('../testing/owned-fixture.mjs', import.meta.url).href;
  const source = `
    import test from 'node:test';
    import { ownedFixture } from ${JSON.stringify(helperUrl)};
    test('owned primary failure', context => {
      const owner = ownedFixture(context);
      owner.remove(() => console.log('UNEXPECTED_REMOVER'));
      owner.add(() => { throw new Error('INVENTED_DRAIN_FAILURE'); });
      owner.add(() => console.log('LATER_RESTORATION_RAN'));
      throw new Error('INVENTED_PRIMARY_FAILURE');
    });
  `;
  const result = spawnSync(process.execPath, [...process.execArgv, '--input-type=module', '-e', source], {
    encoding: 'utf8',
    timeout: CLI_HANG_GUARD_MS,
    windowsHide: true,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.status, 1);
  assert.match(result.stdout + result.stderr, /INVENTED_PRIMARY_FAILURE/);
  assert.match(result.stdout + result.stderr, /LATER_RESTORATION_RAN/);
  assert.doesNotMatch(result.stdout + result.stderr, /UNEXPECTED_REMOVER/);
});
