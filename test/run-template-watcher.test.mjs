// @test-kind tooling: the watcher that removes the fixture repository of a test run waits for the process that owned it, known by PID and start identity, and removes only the repository named for that owner
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tempDirSync } from './fixture.mjs';
import { ownerEnded, watched } from './helpers/run-template-watcher.mjs';

const WATCHER = fileURLToPath(new URL('./helpers/run-template-watcher.mjs', import.meta.url));
function repositoryOf(t, pid) {
  const parent = tempDirSync('paqvilo-watcher-');
  t.after(() => fs.rmSync(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const folder = path.join(parent, `paqvilo-test-run-template-${pid}-0123456789ab`);
  fs.mkdirSync(path.join(folder, 'repository'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'repository', 'file.txt'), 'invented');
  return folder;
}
/** The asks of one wait: `alive` and `identities` answer in turn, the last answer of each again and again. */
function asks({ alive, identities }) {
  const next = (answers) => (answers.length > 1 ? answers.shift() : answers[0]);
  const counts = { alive: 0, identity: 0, pauses: 0 };
  return {
    counts,
    options: {
      alive: () => ((counts.alive += 1), next(alive)),
      identityOf: () => ((counts.identity += 1), next(identities)),
      pause: async () => void (counts.pauses += 1),
      identityEvery: 3,
    },
  };
}

test('the wait ends when the PID of the owner names another process, and not before', async (t) => {
  const folder = repositoryOf(t, 41);
  // The number always names a running process: first the owner, at the second later read another one.
  const reused = asks({ alive: [true], identities: ['first start', 'first start', 'second start'] });
  await ownerEnded({ pid: 41, folder }, reused.options);
  assert.deepEqual(reused.counts, { alive: 6, identity: 3, pauses: 5 });
});

test('an identity that cannot be read ends no wait: the PID decides', async (t) => {
  const folder = repositoryOf(t, 41);
  const unread = asks({ alive: [true, true, true, true, true, true, true, false], identities: ['first start', null] });
  await ownerEnded({ pid: 41, folder }, unread.options);
  assert.deepEqual(unread.counts, { alive: 8, identity: 3, pauses: 7 });
  // Not readable when the wait began: it is not read again, since there is nothing to compare it with.
  const never = asks({ alive: [true, true, true, true, false], identities: [null, 'second start'] });
  await ownerEnded({ pid: 41, folder }, never.options);
  assert.deepEqual(never.counts, { alive: 5, identity: 1, pauses: 4 });
});

test('the wait ends with the owner and with the folder', async (t) => {
  const folder = repositoryOf(t, 41);
  const ended = asks({ alive: [true, false], identities: ['first start'] });
  await ownerEnded({ pid: 41, folder }, ended.options);
  assert.deepEqual(ended.counts, { alive: 2, identity: 1, pauses: 1 });
  const removed = asks({ alive: [true], identities: ['first start'] });
  removed.options.pause = async () => fs.rmSync(folder, { recursive: true });
  await ownerEnded({ pid: 41, folder }, removed.options);
  assert.equal(removed.counts.alive, 2);
});

test('a watcher is started for a positive PID and the repository folder named for it', () => {
  const folder = path.join('anywhere', 'paqvilo-test-run-template-41-0123456789ab');
  assert.deepEqual(watched(['41', folder]), { pid: 41, folder });
  for (const refused of [['42', folder], ['0', folder], ['41'], ['41', `${folder}-AbCdEf`], ['41', 'anywhere'], []])
    assert.equal(watched(refused), null, JSON.stringify(refused));
});

test('the started watcher removes the repository when its owner is ended, and nothing for another owner', async (t) => {
  const owner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  t.after(() => owner.kill());
  await once(owner, 'spawn');
  const folder = repositoryOf(t, owner.pid);
  const start = (...args) => spawn(process.execPath, [WATCHER, ...args], { stdio: 'ignore', windowsHide: true });
  const other = start(String(process.pid), folder);
  assert.deepEqual(await once(other, 'exit'), [2, null]);
  assert.equal(fs.existsSync(path.join(folder, 'repository', 'file.txt')), true);

  const watcher = start(String(owner.pid), folder);
  t.after(() => watcher.kill());
  await once(watcher, 'spawn');
  owner.kill();
  await once(owner, 'exit');
  assert.deepEqual(await once(watcher, 'exit'), [0, null]);
  assert.equal(fs.existsSync(folder), false);
});
