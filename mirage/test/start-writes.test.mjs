// @test-kind contract: a start notes each file it writes and puts all of them back unless it succeeds (mirage/lib/start-writes.mjs)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterStart, isStarting, keepLength, keepOriginal, recordStart, startsBeside } from '../lib/start-writes.mjs';
import { ownedFixture, removeFixtureDirectory } from '../testing/owned-fixture.mjs';

async function folder(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paqvilo-start-writes-'));
  ownedFixture(t).remove(() => removeFixtureDirectory(root));
  return root;
}
async function replace(file, text) {
  await fs.writeFile(file + '.tmp', text);
  await fs.rename(file + '.tmp', file);
}

test('a file that grew, was replaced and grew again gets its bytes back, a torn end included', async (t) => {
  const root = await folder(t);
  const file = path.join(root, 'state.json');
  await fs.writeFile(file, 'committed torn');
  const start = recordStart();
  await start.run(async () => {
    await startsBeside(file);
    await keepLength(file, 10);
    await fs.truncate(file, 10);
    await fs.appendFile(file, 'more');
    await keepOriginal(file);
    await replace(file, 'checkpoint');
    await keepLength(file, 10);
    await fs.appendFile(file, ' and more');
  });
  await start.undo();
  assert.equal(await fs.readFile(file, 'utf8'), 'committed torn');
  assert.deepEqual(await fs.readdir(root), ['state.json']);
});

test('removed files and folders come back, new ones go, and a file of somebody else stays', async (t) => {
  const root = await folder(t);
  await fs.mkdir(path.join(root, 'staged'));
  await fs.writeFile(path.join(root, 'staged', 'one'), '1');
  await fs.writeFile(path.join(root, 'edited'), 'before');
  const start = recordStart();
  let ran = false;
  await start.run(async () => {
    await startsBeside(path.join(root, 'state.json'));
    await keepOriginal(path.join(root, 'staged'));
    await fs.rm(path.join(root, 'staged'), { recursive: true });
    for (const name of ['new', 'shared']) {
      await keepOriginal(path.join(root, name, 'deep', 'file'));
      await fs.mkdir(path.join(root, name, 'deep'), { recursive: true });
      await fs.writeFile(path.join(root, name, 'deep', 'file'), 'x');
    }
    await fs.writeFile(path.join(root, 'shared', 'other'), 'of another program');
    await keepOriginal(path.join(root, 'edited'), { ours: () => false });
    await replace(path.join(root, 'edited'), 'by an editor');
    await afterStart(() => (ran = true));
    assert.ok(isStarting());
  });
  await start.undo();
  assert.equal(ran, false, 'what waits for the success of the start never runs');
  assert.deepEqual((await fs.readdir(root, { recursive: true })).sort(), [
    'edited',
    'shared',
    path.join('shared', 'other'),
    'staged',
    path.join('staged', 'one'),
  ]);
  assert.equal(await fs.readFile(path.join(root, 'edited'), 'utf8'), 'by an editor');
});

test('a start that succeeds keeps what it wrote, and later writes are not recorded', async (t) => {
  const root = await folder(t);
  const file = path.join(root, 'state.json');
  await fs.writeFile(file, 'before');
  const killed = recordStart();
  await killed.run(async () => {
    await startsBeside(file);
    await keepOriginal(file);
  });
  assert.deepEqual((await fs.readdir(root)).sort(), ['state.json', 'state.json.before-start']);

  // The next start drops what a killed one left.
  const start = recordStart();
  let ran = 0;
  await start.run(async () => {
    await startsBeside(file);
    await keepOriginal(file);
    await replace(file, 'after');
    await afterStart(() => ran++);
    await start.keep();
    assert.equal(ran, 1);
    await afterStart(() => ran++);
    await keepOriginal(file);
    assert.equal(isStarting(), false);
  });
  await start.undo();
  assert.equal(ran, 2);
  assert.equal(await fs.readFile(file, 'utf8'), 'after');
  assert.deepEqual(await fs.readdir(root), ['state.json']);
});

test('a file whose original cannot be kept is left alone when the start fails', async (t) => {
  const root = await folder(t);
  const replaced = path.join(root, 'state.json');
  const grown = path.join(root, 'journal.json');
  for (const file of [replaced, grown]) await fs.writeFile(file, 'committed');
  const full = Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
  const start = recordStart();
  await start.run(async () => {
    await startsBeside(replaced);
    await keepLength(grown);
    await fs.appendFile(grown, ' and more');
    t.mock.method(fs, 'link', () => Promise.reject(full));
    await assert.rejects(keepOriginal(replaced), { code: 'ENOSPC' });
    await assert.rejects(keepOriginal(grown), { code: 'ENOSPC' });
    t.mock.method(fs, 'open', () => Promise.reject(full), { times: 1 });
    await assert.rejects(keepLength(replaced), { code: 'ENOSPC' });
  });
  await start.undo();
  for (const file of [replaced, grown]) assert.equal(await fs.readFile(file, 'utf8'), 'committed');
  assert.deepEqual((await fs.readdir(root)).sort(), ['journal.json', 'state.json']);
});

test('an original that cannot be put back stays, and the error names it', async (t) => {
  const root = await folder(t);
  const file = path.join(root, 'state.json');
  await fs.writeFile(file, 'before');
  const start = recordStart();
  await start.run(async () => {
    await startsBeside(file);
    await keepOriginal(file);
    await replace(file, 'after');
  });
  t.mock.method(fs, 'rename', () => Promise.reject(Object.assign(new Error('held'), { code: 'EIO' })), { times: 1 });
  const original = path.join(root, 'state.json.before-start', '0');
  await assert.rejects(start.undo(), (error) => {
    assert.ok(error.message.includes(original), error.message);
    assert.equal(error.cause.code, 'EIO');
    return true;
  });
  assert.equal(await fs.readFile(file, 'utf8'), 'after');
  assert.equal(await fs.readFile(original, 'utf8'), 'before');
});

test('two starts without a claimed state file keep the original of the same file apart', async (t) => {
  const root = await folder(t);
  const file = path.join(root, 'cache.json');
  await fs.writeFile(file, 'first');
  const [one, other] = [recordStart(), recordStart()];
  await one.run(() => keepOriginal(file));
  await other.run(() => keepOriginal(file));
  await replace(file, 'second');
  await one.keep();
  await other.undo();
  assert.equal(await fs.readFile(file, 'utf8'), 'first');
  assert.deepEqual(await fs.readdir(root), ['cache.json']);
});
