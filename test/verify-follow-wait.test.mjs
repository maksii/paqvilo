// @test-kind contract: verify waits for the browser to follow an edit while the source watcher still works on it, and gives up only after its timeout of silence
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { until } from '../lense/commands/verify.mjs';

test('a check that waits on watcher work keeps waiting while the work progresses, past its timeout', async () => {
  // The watcher is busy (Infinity) until the page shows the edit; the answer arrives only on the third poll. A 1 ms
  // timeout counted from the call would end the wait after the first poll.
  let polls = 0;
  const shown = () => ++polls >= 3;
  const progress = () => (polls >= 3 ? Date.now() : Infinity);
  assert.equal(await until(shown, 1, undefined, progress), true);
  assert.equal(polls, 3);
});

test('a positive timeout permits the initial check even across a clock tick', async (t) => {
  let now = 100;
  t.mock.method(Date, 'now', () => now++);
  let polls = 0;
  const ready = () => ++polls;
  assert.equal(await until(ready, 0), null);
  assert.equal(polls, 0);
  assert.equal(await until(ready, 1), 1);
  assert.equal(polls, 1);
});

test('a check without watcher work, or once the watcher is silent, ends after its timeout', async () => {
  let polls = 0;
  assert.equal(await until(() => (++polls, false), 1), null, 'no progress reported: the timeout counts from the call');
  assert.ok(polls >= 1);
  polls = 0;
  const silentSince = Date.now() - 60_000;
  assert.equal(
    await until(
      () => (++polls, false),
      1,
      undefined,
      () => silentSince,
    ),
    null,
  );
  assert.ok(polls >= 1, 'a watcher silent for longer than the timeout does not extend the wait');
});
