// @test-kind contract+security: trusted scenes expose bounded progress, cancel only their own work and keep failures private.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { DataError } from '../lib/data-error.mjs';
import { createSceneActor } from '../lib/scene-actor.mjs';
import { createScenes } from '../lib/scenes.mjs';

const metadata = { id: 'walk', packId: 'example', name: 'Walk', description: 'An invented scene.' };
const fixture = (run, actor) => createScenes({ scenes: new Map([['walk', { ...metadata, run }]]), actor });
const current = (app) => app.list().scenes[0].run;
const error = (status) => (cause) => cause instanceof DataError && cause.status === status;

test('start publishes a snapshot before the scene runs, and retains just the latest run', async () => {
  const release = Promise.withResolvers();
  let actions;
  const app = fixture(async (context) => {
    actions = context;
    context.progress(1, 2, 'First');
    await release.promise;
    context.progress(2, 2, 'Last');
  });
  assert.deepEqual(app.list(), { scenes: [{ ...metadata, run: null }] });
  const { scene } = app.start('walk');
  assert.equal(actions, undefined);
  assert.equal(scene.run.status, 'running');
  assert.equal(scene.run.startedAt, new Date(scene.run.startedAt).toISOString());
  assert.equal(scene.run.finishedAt, null);
  await nextTurn();
  const progress = current(app);
  assert.equal(progress.completed, 1);
  assert.equal(progress.total, 2);
  assert.equal(progress.message, 'First');
  assert.equal(scene.run.completed, 0);
  progress.message = 'Changed outside';
  assert.equal(current(app).message, 'First');
  release.resolve();
  await nextTurn();
  const last = current(app);
  assert.deepEqual(last, {
    ...scene.run,
    status: 'completed',
    completed: 2,
    total: 2,
    message: 'Last',
    finishedAt: new Date(last.finishedAt).toISOString(),
  });
  assert.throws(() => actions.actor('late'), { name: 'AbortError' });
  await assert.rejects(actions.wait(1), { name: 'AbortError' });
  actions.progress(0, 1);
  assert.deepEqual(current(app), last);
  assert.throws(() => app.stop('walk', last.runId), error(409));
  const next = app.start('walk').scene.run;
  assert.notEqual(next.runId, last.runId);
  assert.throws(() => app.stop('walk', last.runId), error(409));
  assert.deepEqual(
    app.list().scenes.map((item) => item.run),
    [next],
  );
  await app.close();
});

test('returning synchronously cancels outstanding waits and fences a queued actor call', async () => {
  let pending;
  const app = fixture(
    ({ actor, wait }) => {
      pending = Promise.allSettled([wait(60_000), Promise.resolve().then(() => actor('late'))]);
    },
    (id) => id,
  );
  app.start('walk');
  await nextTurn();
  assert.equal(current(app).status, 'completed');
  for (const result of await pending) {
    assert.equal(result.status, 'rejected');
    assert.equal(result.reason.name, 'AbortError');
  }
});

test('actor requests stay within the data API and preserve the selected session', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 204 }));
  const user = createSceneActor({
    origin: 'http://127.0.0.1',
    prefix: '/_api/',
    headers: { cookie: 'session=local' },
    signal: new AbortController().signal,
  });
  for (const path of [
    'https://example.invalid/',
    '//example.invalid/',
    '/_sim/api/status',
    '/_api/%2e%2e/_sim/api/status',
  ])
    await assert.rejects(user.fetch(path), error(400));
  for (const header of ['cookie', 'authorization', 'x-sim-csrf', 'x-paqvilo-local-only'])
    await assert.rejects(user.fetch('/_api/items', { headers: { [header]: 'changed' } }), error(400));
  assert.equal(fetch.mock.callCount(), 0);
  await user.fetch('/_api/items(1)', { method: 'DELETE', headers: { 'If-Match': '*' } });
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url.href, 'http://127.0.0.1/_api/items(1)');
  assert.equal(options.redirect, 'error');
  assert.deepEqual(options.headers, { 'if-match': '*', cookie: 'session=local', 'x-paqvilo-local-only': 'true' });
});

test('a failed scene aborts outstanding actor requests without losing progress or ending the runtime', async (t) => {
  // Leave both calls in flight until the handler fails, before it can await them.
  const fetch = t.mock.method(
    globalThis,
    'fetch',
    (_url, { signal }) =>
      new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
  );
  let requests;
  const app = fixture(
    ({ actor, progress }) => {
      const visitor = actor('visitor');
      progress(1, 3, 'One task');
      requests = [visitor.fetch('/_api/items'), visitor.get('/_api/items')];
      throw new Error('private failure');
    },
    (_, signal) => createSceneActor({ origin: 'http://127.0.0.1', prefix: '/_api/', signal }),
  );
  app.start('walk');
  // An abandoned rejection would already have reached node:test by the next turn.
  await nextTurn();
  assert.equal(fetch.mock.callCount(), 2);
  const { status, completed, total, message } = current(app);
  assert.deepEqual([status, completed, total, message], ['failed', 1, 3, 'Scene failed.']);
  for (const request of requests) await assert.rejects(request, { name: 'AbortError' });
});

test('stop aborts actors and waits, and the scene stays busy until its handler exits', async () => {
  const release = Promise.withResolvers();
  let actions, contact, actorSignal, waitError;
  const app = fixture(
    async (context) => {
      actions = context;
      context.actor('visitor');
      try {
        await context.wait(60_000);
      } catch (cause) {
        waitError = cause;
        await release.promise;
      }
    },
    (id, signal) => {
      contact = id;
      actorSignal = signal;
    },
  );
  const { runId } = app.start('walk').scene.run;
  assert.throws(() => app.start('walk'), error(409));
  await nextTurn();
  assert.equal(contact, 'visitor');
  assert.equal(actorSignal, actions.signal);
  assert.equal(actorSignal.aborted, false);
  assert.equal(app.stop('walk', runId).scene.run.status, 'stopping');
  assert.equal(actorSignal.aborted, true);
  assert.throws(() => actions.actor('late'), { name: 'AbortError' });
  await nextTurn();
  assert.equal(waitError.name, 'AbortError');
  assert.equal(app.stop('walk', runId).scene.run.status, 'stopping');
  assert.throws(() => app.start('walk'), error(409));
  release.resolve();
  await nextTurn();
  assert.equal(current(app).status, 'stopped');
});

test('an immediate stop prevents entry and a stale or malformed request cannot cancel another scene', async () => {
  let calls = 0;
  const scenes = new Map(
    ['one', 'two'].map((id) => [
      id,
      {
        ...metadata,
        id,
        run({ wait }) {
          calls++;
          return wait(60_000);
        },
      },
    ]),
  );
  const app = createScenes({ scenes });
  assert.throws(() => app.start(null), error(400));
  assert.throws(() => app.start('unknown'), error(404));
  const first = app.start('one').scene.run;
  const second = app.start('two').scene.run;
  assert.throws(() => app.stop('unknown', first.runId), error(404));
  assert.throws(() => app.stop('one', ''), error(400));
  assert.throws(() => app.stop('two', first.runId), error(409));
  app.stop('one', first.runId);
  await nextTurn();
  assert.equal(calls, 1);
  assert.deepEqual(app.list().scenes[1].run, second);
  await app.close();
  assert.deepEqual(
    app.list().scenes.map(({ run }) => run.status),
    ['stopped', 'stopped'],
  );
});

test('bad progress, invalid waits and handler errors fail privately and release the scene', async () => {
  for (const run of [
    ({ progress }) => progress(-1, 1),
    ({ progress }) => progress(2, 1),
    ({ progress }) => progress(0.5, 1),
    ({ progress }) => progress(0, Number.MAX_SAFE_INTEGER + 1),
    ({ progress }) => progress(0, 1, 'a'.repeat(501)),
    ({ progress }) => progress(0, 1, { private: 'secret' }),
    ({ wait }) => wait(-1),
    ({ wait }) => wait(2 ** 31),
    () => {
      throw new Error('private data');
    },
    async () => {
      throw new DataError('private data');
    },
  ]) {
    const app = fixture(run);
    const { runId } = app.start('walk').scene.run;
    await nextTurn();
    assert.equal(current(app).status, 'failed');
    assert.equal(current(app).message, 'Scene failed.');
    assert.doesNotMatch(JSON.stringify(app.list()), /private|secret|stack/);
    assert.notEqual(app.start('walk').scene.run.runId, runId);
    await app.close();
  }
});

test('close bounds a handler that ignores cancellation and handles a later rejection', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = Promise.withResolvers();
  const app = fixture(() => pending.promise);
  app.start('walk');
  await nextTurn();
  const closing = app.close();
  assert.equal(current(app).status, 'stopping');
  t.mock.timers.tick(1000);
  await closing;
  assert.throws(() => app.start('walk'), error(409));
  pending.reject(new Error('late private failure'));
  await nextTurn();
  assert.equal(current(app).status, 'stopped');
  assert.doesNotMatch(JSON.stringify(app.list()), /private/);
});
