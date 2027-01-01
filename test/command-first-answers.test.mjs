// @test-kind contract: a command that keeps its first answers (Mirage stop and status) loads a catalogue once and hands every caller a copy, asks once what an existing path is on disk and reads a note of record folders once; a path that does not exist is looked at every time; any other command, and nothing after a command, keeps any of it
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { canonicalPath, samePath } from '../lense/command-answers.mjs';
import { asOneMirageCommand, recordFolders } from '../lense/commands/mirage.mjs';
import { firstAnswersOf, loadCatalogue, withCatalogueReads } from '../lense/config.mjs';
import * as onDisk from '../lense/local-file.mjs';
import { ownershipFolder } from '../lense/mirage-ownership.mjs';
import { miragePaths } from '../mirage/lib/source-state.mjs';
import { tempDirSync } from './fixture.mjs';

const catalogueText = (environment) =>
  `sites:\n  contoso:\n    source: portal\n    defaultEnv: local\n    environments:\n      local: ${environment}\n`;
const FIRST = 'https://first.example.test';
const SECOND = 'https://second.example.test';
const local = (catalogue) => catalogue.sites.contoso.environments.local.url;
const keeping = (work) => withCatalogueReads(work, { firstAnswers: true });

/** A folder with a catalogue and a portal folder for its site; it goes with the test. */
function project(t) {
  const directory = tempDirSync('paqvilo-first-answers-');
  ownedFixture(t).remove(() => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const file = (...names) => path.join(directory, ...names);
  fs.mkdirSync(file('portal'));
  fs.writeFileSync(file('portal', 'website.yml'), 'adx_name: Contoso\n');
  fs.writeFileSync(file('paqvilo.config.yml'), catalogueText(FIRST));
  return { directory, file, config: file('paqvilo.config.yml') };
}

/** The real paths the product asks the file system for, from the call on. */
function realPathsAsked(t) {
  const asked = [];
  const native = fs.realpathSync.native;
  t.mock.method(fs.realpathSync, 'native', function (file, ...rest) {
    asked.push(String(file));
    return native.call(this, file, ...rest);
  });
  return asked;
}

test('only Mirage stop and status keep their first answers', async () => {
  const kept = async (action) => asOneMirageCommand(action, async () => firstAnswersOf('anything') !== null);
  for (const action of ['stop', 'status']) assert.equal(await kept(action), true, action);
  for (const action of ['start', 'serve', 'dev', 'inspect', 'init', 'whoami'])
    assert.equal(await kept(action), false, action);
  assert.equal(await withCatalogueReads(async () => firstAnswersOf('anything')), null, 'a command that keeps none');
  assert.equal(firstAnswersOf('anything'), null, 'outside a command');
  // What is kept under one name is one map for the command, and another name has its own.
  await keeping(async () => {
    firstAnswersOf('one').set('asked', 1);
    assert.equal(firstAnswersOf('one').get('asked'), 1);
    assert.equal(firstAnswersOf('other').size, 0);
    // A command inside it shares what the outer one keeps.
    assert.equal(await withCatalogueReads(async () => firstAnswersOf('one').get('asked')), 1);
  });
  // A command inside one that keeps nothing keeps nothing either: the outer command decides.
  assert.equal(await withCatalogueReads(() => keeping(async () => firstAnswersOf('one'))), null);
});

test('a command that keeps its first answers loads a catalogue once, for every caller a copy of its own', async (t) => {
  const { config, directory } = project(t);
  const reads = [];
  const readFileSync = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', function (file, ...rest) {
    if (path.basename(String(file)) === 'paqvilo.config.yml') reads.push(String(file));
    return readFileSync.call(this, file, ...rest);
  });
  await keeping(async () => {
    const first = loadCatalogue({ config });
    assert.equal(local(first), FIRST);
    assert.equal(reads.length, 1);
    // The command writes no catalogue: what another program writes meanwhile is for the next command.
    fs.writeFileSync(config, catalogueText(SECOND));
    first.sites.contoso.environments.local.url = 'changed by its caller';
    delete first.sites.contoso.source;
    const again = loadCatalogue({ config });
    assert.equal(local(again), FIRST);
    assert.equal(again.sites.contoso.source, 'portal', 'what one caller changed in its copy, no other sees');
    assert.notEqual(again, first);
    assert.equal(reads.length, 1, 'loaded once');
    // Other options, another environment and a reader of the caller's own are other questions.
    assert.equal(local(loadCatalogue({ config, repo: directory })), SECOND);
    assert.equal(local(loadCatalogue({ config }, { ...process.env, PAQVILO_ENV: 'local' })), SECOND);
    assert.equal(local(loadCatalogue({ config }, process.env, (file) => readFileSync(file, 'utf8'))), SECOND);
    assert.equal(local(loadCatalogue({ config })), FIRST, 'the first answer stands for its question');
    // A catalogue that does not load is no answer: it is asked again.
    const missing = path.join(directory, 'missing.config.yml');
    assert.throws(() => loadCatalogue({ config: missing }), { code: 'CONFIG_NOT_FOUND' });
    fs.writeFileSync(missing, catalogueText(SECOND));
    assert.equal(local(loadCatalogue({ config: missing })), SECOND);
  });
  // Nothing is kept after the command, and a command that keeps no first answers sees the file as it is.
  assert.equal(local(await keeping(async () => loadCatalogue({ config }))), SECOND);
  await withCatalogueReads(async () => {
    assert.equal(local(loadCatalogue({ config })), SECOND);
    fs.writeFileSync(config, catalogueText('https://third.example.test'));
    assert.equal(local(loadCatalogue({ config })), 'https://third.example.test');
  });
});

test('what an existing path is on disk is asked once, and a path that does not exist every time', async (t) => {
  const { directory, file } = project(t);
  const asked = realPathsAsked(t);
  const from = (work) => {
    const before = asked.length;
    const result = work();
    return { result, asked: asked.length - before };
  };
  const portal = file('portal');
  await keeping(async () => {
    const first = from(() => canonicalPath(portal));
    assert.equal(first.result, onDisk.canonicalPath(portal));
    assert.ok(first.asked > 0);
    assert.deepEqual(
      from(() => [canonicalPath(portal), canonicalPath(path.join(directory, '.', 'portal'))]),
      { result: [first.result, first.result], asked: 0 },
      'kept for the path, however it is written',
    );
    // A folder that is not there is looked at every time, and kept from the moment it exists.
    const later = file('later');
    const missing = from(() => [canonicalPath(later), canonicalPath(later)]);
    assert.deepEqual(missing.result, [onDisk.canonicalPath(later), onDisk.canonicalPath(later)]);
    assert.ok(missing.asked >= 2, 'looked at both times');
    fs.mkdirSync(later);
    const created = from(() => canonicalPath(later));
    assert.equal(created.result, onDisk.canonicalPath(later));
    assert.ok(created.asked > 0);
    assert.equal(from(() => canonicalPath(later)).asked, 0, 'kept from the moment it exists');
  });
  // Outside such a command every call asks.
  for (const scope of [(work) => work(), (work) => withCatalogueReads(async () => work())]) {
    const twice = await scope(() => from(() => [canonicalPath(portal), canonicalPath(portal)]));
    assert.deepEqual(twice.result, [onDisk.canonicalPath(portal), onDisk.canonicalPath(portal)]);
    assert.ok(twice.asked >= 2);
  }
});

test('whether two paths are one is what the file system says, asked once for two existing paths', async (t) => {
  const { file } = project(t);
  fs.writeFileSync(file('one.txt'), 'one');
  fs.writeFileSync(file('other.txt'), 'other');
  // A second name of the same file: the two paths differ and are one file.
  fs.linkSync(file('one.txt'), file('same.txt'));
  const asked = realPathsAsked(t);
  const pairs = [
    [file('one.txt'), file('portal', '..', 'one.txt')],
    [file('one.txt'), file('same.txt')],
    [file('one.txt'), file('other.txt')],
    [file('one.txt'), file('missing.txt')],
    [file('missing.txt'), file('one.txt')],
    [file('missing.txt'), file('missing.txt')],
    [file('missing.txt'), file('portal', '..', 'missing.txt')],
    [file('missing.txt'), file('absent.txt')],
    [file('one.txt'), null],
    [undefined, file('one.txt')],
  ];
  const expected = pairs.map(([a, b]) => onDisk.samePath(a, b));
  assert.deepEqual(expected, [true, true, false, false, false, true, true, false, false, false]);
  await keeping(async () => {
    assert.deepEqual(
      pairs.map(([a, b]) => samePath(a, b)),
      expected,
    );
    const before = asked.length;
    assert.deepEqual(
      pairs.slice(0, 3).map(([a, b]) => samePath(a, b)),
      expected.slice(0, 3),
    );
    assert.equal(asked.length, before, 'existing paths are not asked about again');
    // A file that comes to exist is seen: nothing was kept about a path that did not exist.
    fs.linkSync(file('one.txt'), file('missing.txt'));
    assert.equal(samePath(file('one.txt'), file('missing.txt')), true);
    assert.equal(samePath(file('missing.txt'), file('other.txt')), false);
  });
  assert.deepEqual(
    pairs.slice(0, 3).map(([a, b]) => samePath(a, b)),
    expected.slice(0, 3),
    'outside a command',
  );
});

test('a note of record folders is read once by stop and status, and by every call of another command', async (t) => {
  const { file } = project(t);
  // The working directory has no note of its own.
  const elsewhere = tempDirSync('paqvilo-first-answers-cwd-');
  const back = process.cwd();
  process.chdir(elsewhere);
  ownedFixture(t).remove(() => {
    process.chdir(back);
    fs.rmSync(elsewhere, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const noted = file('noted', '.paqvilo');
  fs.mkdirSync(noted, { recursive: true });
  fs.mkdirSync(file('.paqvilo', 'mirage'), { recursive: true });
  const note = file('.paqvilo', 'mirage', 'record-folders.json');
  const written = JSON.stringify([noted, file('gone', '.paqvilo')]);
  fs.writeFileSync(note, written);
  let reads = 0;
  const readFile = fsPromises.readFile;
  t.mock.method(fsPromises, 'readFile', function (target, ...rest) {
    if (String(target) === note) reads++;
    return readFile.call(this, target, ...rest);
  });
  const paths = miragePaths({ stateDir: file('.paqvilo') });
  const folders = async () => (await recordFolders(paths)).map((item) => ownershipFolder(item));
  const expected = [file('.paqvilo'), path.join(process.cwd(), '.paqvilo'), noted];
  for (const action of ['stop', 'status'])
    await asOneMirageCommand(action, async () => {
      const before = reads;
      assert.deepEqual(await folders(), expected, action);
      assert.equal(reads - before, 1, action);
      // Only a start writes a note: what another one notes meanwhile is for the next command.
      fs.writeFileSync(note, JSON.stringify([]));
      assert.deepEqual(await folders(), expected, action);
      assert.equal(reads - before, 1, `${action}: read once`);
      fs.writeFileSync(note, written);
    });
  await asOneMirageCommand('start', async () => {
    const before = reads;
    assert.deepEqual(await folders(), expected);
    fs.writeFileSync(note, JSON.stringify([]));
    assert.deepEqual(await folders(), expected.slice(0, 2), 'a start reads the note as it is');
    assert.equal(reads - before, 2);
  });
});
