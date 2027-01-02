// @test-kind security: a reset deletes only what a start of the site makes at the state location: no link is followed, no foreign file goes, and a path without a state is refused (mirage/docs/state-storage.md, "Reset a state")
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { smallPortal } from '../../test/helpers/small-portal.mjs';
import { resetState } from '../api.mjs';
import { claimRecordDirectory } from '../lib/record-file-lease.mjs';

const HASH = 'a'.repeat(64);
const PAGE = '55555555-5555-4555-8555-555555555555.pages';
const FOLDER = '.paqvilo/simulator/contoso';
const STATE = `${FOLDER}/state.json`;

/** A folder with a state, `linked(name, target)` for links in it and `list()` for every file below the site. */
function stateSite(t) {
  const site = smallPortal(t);
  site.write(STATE, { tables: { x_item: [{ x_itemid: '1' }] }, simulator: {} });
  const linked = (name, target) => {
    fs.mkdirSync(path.dirname(site.file(name)), { recursive: true });
    // A junction needs no privilege on Windows; other systems ignore the type.
    fs.symlinkSync(site.file(target), site.file(name), 'junction');
  };
  const list = () =>
    fs
      .readdirSync(site.directory, { recursive: true })
      .filter((name) => fs.lstatSync(site.file(name)).isFile())
      .toSorted((left, right) => left.localeCompare(right, 'en'));
  return { ...site, linked, list };
}

/** Resets as the dry run says and answers its report; what it did not name is still there. */
async function resetAsPlanned(site, options = {}) {
  const stateFile = site.file(STATE);
  const before = site.list();
  const planned = await resetState({ stateFile, dryRun: true, ...options });
  assert.deepEqual(site.list(), before, 'a dry run changes nothing');
  const done = await resetState({ stateFile, ...options });
  assert.deepEqual({ ...done, dryRun: true }, planned);
  const cleared = done.cleared.map(({ file }) => file);
  const after = site.list();
  for (const name of before) {
    const file = site.file(name);
    const named = cleared.some((entry) => file === entry || file.startsWith(entry + path.sep));
    assert.equal(after.includes(name), !named, `${name}: ${named ? 'named' : 'not named'} in the report`);
  }
  return done;
}

const relative = (site, entries) =>
  entries.map(({ file }) => path.relative(site.file(FOLDER), file).replaceAll('\\', '/'));

test('storages behind a link stay, whether the root or a folder in it is the link', async (t) => {
  const site = stateSite(t);
  site.write(`shared/objects/${HASH}`, 'x');
  site.write(`service/objects/${HASH}`, 'x');
  site.linked(`${FOLDER}/files`, 'shared');
  site.linked(`${FOLDER}/blobs`, 'shared');
  site.linked(`${FOLDER}/azure-endpoints`, 'service');
  site.linked(`${FOLDER}/nested/objects`, 'shared/objects');
  const { cleared, kept } = await resetAsPlanned(site, { storageRoots: ['files', 'nested'] });
  assert.deepEqual(relative(site, cleared), ['state.json']);
  for (const name of ['blobs', 'files']) assert.ok(relative(site, kept).includes(name), `${name} is reported`);
  assert.ok(fs.existsSync(site.file(`shared/objects/${HASH}`)));
  assert.ok(fs.existsSync(site.file(`service/objects/${HASH}`)));
});

test('foreign files in a storage folder stay beside the file contents that go', async (t) => {
  const site = stateSite(t);
  site.write(`${FOLDER}/blobs/objects/${HASH}`, 'x');
  site.write(`${FOLDER}/blobs/mine.txt`, 'my own file');
  site.write(`${FOLDER}/blobs/objects/notes.txt`, 'my own file');
  const { kept } = await resetAsPlanned(site);
  assert.deepEqual(relative(site, kept).toSorted(), ['blobs/mine.txt', 'blobs/objects/notes.txt']);
  assert.equal(fs.existsSync(site.file(`${FOLDER}/blobs/objects/${HASH}`)), false);
});

test('foreign files in the records folder stay, and the next start owns the folder again', async (t) => {
  const site = stateSite(t);
  const records = `${STATE}.records`;
  site.write(`${records}/.record-owner.json`, {});
  site.write(`${records}/${PAGE}`, 'x');
  site.write(`${records}/notes.txt`, 'my own file');
  site.write(`${records}/mine/${PAGE}`, 'my own file');
  const { cleared, kept } = await resetAsPlanned(site);
  assert.deepEqual(relative(site, cleared).toSorted(), [
    'state.json',
    'state.json.records/.record-owner.json',
    `state.json.records/${PAGE}`,
  ]);
  assert.deepEqual(relative(site, kept).toSorted(), ['state.json.records/mine', 'state.json.records/notes.txt']);
  assert.equal(claimRecordDirectory(site.file(records)).owned, true);
});

test('a records folder with files of a start only goes as a whole', async (t) => {
  const site = stateSite(t);
  site.write(`${STATE}.records/${PAGE}`, 'x');
  assert.deepEqual(relative(site, (await resetAsPlanned(site)).cleared), ['state.json', 'state.json.records']);
  assert.equal(fs.existsSync(site.file(`${STATE}.records`)), false);
});

test('a mistyped state path is refused with what would have gone, by the command too', async (t) => {
  const site = stateSite(t);
  site.write(`blobs/objects/${HASH}`, 'x');
  site.write(`typo.json.records/${PAGE}`, 'x');
  const before = site.list();
  for (const dryRun of [true, false])
    await assert.rejects(resetState({ stateFile: site.file('typo.json'), dryRun }), (error) => {
      assert.equal(error.code, 'StateFileNotFound');
      assert.deepEqual(error.wouldClear, [site.file('typo.json.records'), site.file('blobs')]);
      assert.ok(error.message.includes(site.file('blobs')));
      return true;
    });
  const command = await site.hosted('mirage', 'reset', '--site', 'contoso', '--state', site.file('typo.json'));
  assert.equal(command.status, 1, command.stdout);
  assert.match(command.stderr + command.stdout, /would have deleted/);
  assert.deepEqual(site.list(), before);
});

test('another JSON file is no state to reset', async (t) => {
  const site = stateSite(t);
  site.write('settings.json', { name: 'mine' });
  await assert.rejects(resetState({ stateFile: site.file('settings.json') }), { code: 'StateFileNotFound' });
  assert.ok(fs.existsSync(site.file('settings.json')));
});

// A link to a file needs a privilege on Windows.
test('a state file that is a link is not reset', { skip: process.platform === 'win32' }, async (t) => {
  const site = stateSite(t);
  fs.symlinkSync(site.file(STATE), site.file('linked.json'));
  await assert.rejects(resetState({ stateFile: site.file('linked.json') }), { code: 'StateFileNotFound' });
  assert.ok(fs.existsSync(site.file(STATE)));
});

/** A site with file contents and a second file beside its state; answers what a reset would clear and why the rest stays. */
async function besideState(t, name, text) {
  const site = stateSite(t);
  site.write(`${FOLDER}/blobs/objects/${HASH}`, 'x');
  if (Buffer.isBuffer(text)) fs.writeFileSync(site.file(`${FOLDER}/${name}`), text);
  else site.write(`${FOLDER}/${name}`, text);
  const { cleared, kept } = await resetAsPlanned(site);
  return {
    site,
    cleared: relative(site, cleared),
    kept: relative(site, kept),
    reasons: kept.map(({ reason }) => reason),
  };
}
const SECOND = { tables: { x_item: [] }, simulator: {} };

for (const name of ['second.json', 'second.state', 'second', 'state.json.copy'])
  test(`file contents stay while another state uses them, here ${name}`, async (t) => {
    const { cleared, kept, reasons } = await besideState(t, name, SECOND);
    assert.deepEqual([cleared, kept], [['state.json'], ['blobs']]);
    assert.deepEqual(reasons, ['another state file of the folder uses it too']);
  });

test('a journal that this release cannot read counts as another state', async (t) => {
  const header = '{"$paqvilo":"mirage-state-journal-v99"}\n';
  const { cleared, kept } = await besideState(t, 'newer.state', header);
  assert.deepEqual([cleared, kept], [['state.json'], ['blobs']]);
});

test('files that are no state do not keep the file contents', async (t) => {
  const others = { 'notes.txt': 'my own file', 'settings.conf': '{"name":"mine"}', empty: '' };
  for (const [name, text] of Object.entries(others)) {
    const { cleared } = await besideState(t, name, text);
    assert.deepEqual(cleared, ['state.json', 'blobs'], name);
  }
});

test('a damaged file beside the state keeps the file contents', async (t) => {
  for (const name of ['damaged.json', 'damaged.state']) {
    const { cleared, reasons } = await besideState(t, name, '{"tables":{"x_item":[');
    assert.deepEqual(cleared, ['state.json']);
    assert.ok(reasons[0].startsWith(`${name} beside the state cannot be read`));
  }
});

test('what an interrupted save of the state left is no other state', async (t) => {
  const { cleared } = await besideState(t, 'state.json.paqvilo-0123abcd.bak', SECOND);
  assert.deepEqual(cleared, ['state.json', 'blobs']);
});

test('white space before a state does not hide it, whatever its length', async (t) => {
  const state = JSON.stringify(SECOND);
  for (const length of [255, 256, 65_535, 65_536, 200_000]) {
    const { cleared, reasons } = await besideState(t, 'second.json', ' '.repeat(length) + state);
    assert.deepEqual(cleared, ['state.json'], `${length} spaces`);
    assert.deepEqual(reasons, ['another state file of the folder uses it too'], `${length} spaces`);
  }
  // Mirage does not read a file with a byte-order mark as a state, so nobody can tell whose it is.
  const marked = ['\uFEFF' + ' '.repeat(300) + state, Buffer.from('\uFEFF' + state, 'utf16le')];
  for (const text of marked) {
    const { cleared, reasons } = await besideState(t, 'second.json', text);
    assert.deepEqual(cleared, ['state.json']);
    assert.match(reasons[0], /^second\.json beside the state cannot be read/);
  }
});

test('white space before other text does not make it a state', async (t) => {
  for (const text of [' '.repeat(300) + 'my own file', ' '.repeat(300) + '{"name":"mine"}', '\n'.repeat(70_000)]) {
    const { cleared } = await besideState(t, 'notes.txt', text);
    assert.deepEqual(cleared, ['state.json', 'blobs']);
  }
});

test('file contents stay beside a file that is too large to check, and the report names it', async (t) => {
  const site = stateSite(t);
  site.write(`${FOLDER}/blobs/objects/${HASH}`, 'x');
  site.write(`${FOLDER}/second.json`, '{"version":1');
  // The rest of the file takes no room on the disk. Parsing this size ended the process without memory.
  fs.truncateSync(site.file(`${FOLDER}/second.json`), 2 ** 29);
  const { cleared, kept } = await resetState({ stateFile: site.file(STATE), dryRun: true });
  assert.deepEqual([relative(site, cleared), relative(site, kept)], [['state.json'], ['blobs']]);
  assert.match(kept[0].reason, /^second\.json beside the state is too large to check, and may be another state/);
});

const readsAll = process.platform === 'win32' || process.getuid?.() === 0;
test('file contents stay beside a file that cannot be read, and the report names it', { skip: readsAll }, async (t) => {
  const site = stateSite(t);
  site.write(`${FOLDER}/blobs/objects/${HASH}`, 'x');
  site.write(`${FOLDER}/second.state`, SECOND);
  fs.chmodSync(site.file(`${FOLDER}/second.state`), 0);
  const { cleared, kept } = await resetAsPlanned(site);
  assert.deepEqual([relative(site, cleared), relative(site, kept)], [['state.json'], ['blobs']]);
  assert.match(kept[0].reason, /^second\.state beside the state cannot be read, and may be another state/);
});

test('file contents stay beside a link that leads nowhere', { skip: process.platform === 'win32' }, async (t) => {
  const site = stateSite(t);
  site.write(`${FOLDER}/blobs/objects/${HASH}`, 'x');
  fs.symlinkSync(site.file('unmounted/state.json'), site.file(`${FOLDER}/second.json`));
  assert.deepEqual(relative(site, (await resetAsPlanned(site)).kept), ['blobs']);
});

/** The text of every file below the site, by name. */
const contents = (site) =>
  Object.fromEntries(site.list().map((name) => [name, fs.readFileSync(site.file(name), 'utf8')]));
const NOTE = `${STATE}.reset.json`;
const ROWS = { tables: { x_item: [{ x_itemid: '2', x_name: 'Of the second state' }] }, simulator: {} };
const EARLIER = { version: 1, tables: { x_item: [] }, simulator: {} };
const TEMPORARY = '11111111-1111-4111-8111-111111111111';

/** Expects that a dry run and a reset are both refused with the same message, and that every file keeps its bytes. */
async function refusedUnchanged(site, code, named) {
  const before = contents(site);
  const messages = [];
  for (const dryRun of [true, false])
    await assert.rejects(resetState({ stateFile: site.file(STATE), dryRun }), (error) => {
      assert.equal(error.code, code, error.message);
      assert.ok(error.message.includes(site.file(named)), error.message);
      messages.push(error.message);
      return true;
    });
  assert.equal(messages[0], messages[1]);
  assert.deepEqual(contents(site), before);
  return messages[0];
}

const TAKEN = {
  'another state': (site) => site.write(NOTE, { version: 4, ...ROWS }),
  'another state of users only': (site) => site.write(NOTE, { version: 4, tables: { systemuser: [{}] } }),
  'a folder with files': (site) => site.write(`${NOTE}/mine.txt`, 'my own file'),
  'an empty folder': (site) => fs.mkdirSync(site.file(NOTE)),
  'other JSON': (site) => site.write(NOTE, { version: 4, name: 'mine' }),
  'an empty file': (site) => site.write(NOTE, ''),
};
for (const [what, take] of Object.entries(TAKEN))
  for (const [age, state] of Object.entries({ 'this release': { version: 4, ...ROWS }, 'an earlier release': EARLIER }))
    test(`a reset of a state of ${age} is refused while ${what} lies where its note goes`, async (t) => {
      const site = stateSite(t);
      site.write(STATE, state);
      site.write(`${FOLDER}/blobs/objects/${HASH}`, 'x');
      take(site);
      assert.match(
        await refusedUnchanged(site, 'ResetNoteTaken', NOTE),
        /Move it to another name or folder, then reset/,
      );
      assert.ok(fs.existsSync(site.file(NOTE)));
    });

// A link to a file needs a privilege on Windows.
test('a link where the note goes is no note', { skip: process.platform === 'win32' }, async (t) => {
  const site = stateSite(t);
  await resetState({ stateFile: site.file(STATE) });
  fs.renameSync(site.file(NOTE), site.file('elsewhere.json'));
  fs.symlinkSync(site.file('elsewhere.json'), site.file(NOTE));
  site.write(STATE, ROWS);
  await refusedUnchanged(site, 'ResetNoteTaken', NOTE);
  assert.ok(fs.lstatSync(site.file(NOTE)).isSymbolicLink());
});

test('another state where the note goes does not prove that a state was there', async (t) => {
  const site = stateSite(t);
  fs.rmSync(site.file(STATE));
  site.write(NOTE, { version: 4, ...ROWS });
  site.write(`${FOLDER}/blobs/objects/${HASH}`, 'x');
  await refusedUnchanged(site, 'StateFileNotFound', `${FOLDER}/blobs`);
});

test('a file with only a version where the note goes does not prove that a state was there', async (t) => {
  for (const version of [1, 4]) {
    const site = stateSite(t);
    fs.rmSync(site.file(STATE));
    site.write(NOTE, { version });
    site.write(`${FOLDER}/blobs/objects/${HASH}`, 'x');
    await refusedUnchanged(site, 'StateFileNotFound', `${FOLDER}/blobs`);
  }
});

test('the note of a reset is replaced by the next one, and is no state to reset', async (t) => {
  const site = stateSite(t);
  await resetState({ stateFile: site.file(STATE) });
  site.write(STATE, { ...ROWS, simulator: { scenarios: [{ id: 'kept' }] } });
  await resetState({ stateFile: site.file(STATE) });
  assert.deepEqual(JSON.parse(fs.readFileSync(site.file(NOTE), 'utf8')).simulator, { scenarios: [{ id: 'kept' }] });
  const before = contents(site);
  await assert.rejects(resetState({ stateFile: site.file(NOTE) }), { code: 'StateFileNotFound' });
  assert.deepEqual(contents(site), before);
});

for (const [age, state] of Object.entries({ 'this release': { version: 4, ...ROWS }, 'an earlier release': EARLIER }))
  test(`files named almost as those of a storage stay when a state of ${age} is reset`, async (t) => {
    const site = stateSite(t);
    site.write(STATE, state);
    const own = [`tmp/put-${TEMPORARY}`, `tmp/index-${TEMPORARY}.json`, `objects/${HASH}`];
    const foreign = [
      'index.json',
      'tmp/index-backup.json',
      'tmp/put-notes.txt',
      `tmp/index-${TEMPORARY}.json.bak`,
      `tmp/put-${TEMPORARY}.json`,
    ];
    for (const name of own) site.write(`${FOLDER}/blobs/${name}`, 'x');
    for (const name of foreign) site.write(`${FOLDER}/blobs/${name}`, `{"version":1,"entries":["${name}"]}`);
    fs.mkdirSync(site.file(`${FOLDER}/blobs/mine`));
    const before = contents(site);
    const { kept } = await resetAsPlanned(site);
    assert.deepEqual(relative(site, kept).toSorted(), [...foreign, 'mine'].map((name) => `blobs/${name}`).toSorted());
    const after = contents(site);
    for (const name of foreign) {
      const file = path.join(FOLDER, 'blobs', name);
      assert.equal(after[file], before[file], name);
    }
    assert.ok(fs.existsSync(site.file(`${FOLDER}/blobs/mine`)));
    for (const name of own) assert.equal(fs.existsSync(site.file(`${FOLDER}/blobs/${name}`)), false, name);
  });
