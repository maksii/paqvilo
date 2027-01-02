// @test-kind contract: Paqvilo's own copy of a local state (docs/state-storage.md): it holds everything that belongs to the state and shares nothing with its source
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { copyState, createSimulator, readStateFile, stateFileHolder } from '../api.mjs';
import { pagedRecordsOf } from '../lib/record-tables.mjs';
import { flowVault } from '../lib/flow-vault.mjs';
import { copyLiveState, copyStateFiles } from '../lib/state-copy.mjs';
import { claimStateFile } from '../lib/state-file-claim.mjs';
import { startIsolatedMirage } from '../parity-suite.mjs';
import { lockHost } from '../../lense/process-identity.mjs';
import { simulatorAdmin } from './support/simulator-admin.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { PROCESS_SLOTS } from './process-slots.mjs';

const CHILD = fileURLToPath(new URL('support/state-copy-child.mjs', import.meta.url));
const CONTACT = '55555555-5555-4555-8555-555555555555';
const mappings = {
  contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' },
  x_item: { entitySet: 'x_items', idColumn: 'x_itemid', nameColumn: 'x_name' },
};
const personaCatalog = {
  version: 1,
  groups: [{ id: 'staff', label: 'Staff' }],
  personas: [{ key: 'ada', contactId: CONTACT, group: 'staff', context: 'review' }],
  contexts: [{ id: 'review', label: 'Review' }],
};
const items = Array.from({ length: 500 }, (_, index) => ({ x_itemid: `item-${index}`, x_name: `Item ${index}` }));

async function folder(t) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'state-copy-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, 'portal/web-pages/home'), { recursive: true });
  await fs.writeFile(
    path.join(dir, 'portal/website.yml'),
    'adx_name: Contoso\nadx_websiteid: 11111111-1111-4111-8111-111111111111\n',
  );
  await fs.writeFile(
    path.join(dir, 'portal/web-pages/home/Home.webpage.yml'),
    'adx_isroot: true\nadx_name: Home\nadx_partialurl: /\nadx_title: Home\nadx_webpageid: 44444444-4444-4444-8444-444444444444\n',
  );
  return dir;
}
/** Starts a runtime over the folder's portal; `applied` counts how often its preset was built. */
async function start(t, dir, stateFile, { paged = true, ...options } = {}) {
  const pack = {
    id: 'contoso',
    name: 'Contoso',
    description: 'Invented',
    matches: () => true,
    personaCatalog,
    presets: () => ({
      base: {
        name: 'Base',
        description: 'Base rows',
        createOwned: ({ records }) => {
          runtime.applied++;
          return {
            mappings: structuredClone(mappings),
            tables: {
              contact: [{ contactid: CONTACT, fullname: 'Ada Example', statecode: 0 }],
              x_item: paged ? records.table(items, { primaryKey: 'x_itemid' }) : structuredClone(items),
            },
          };
        },
      },
    }),
  };
  const runtime = { applied: 0 };
  const app = await createSimulator({
    sourceDir: path.join(dir, 'portal'),
    stateFile,
    packs: [pack],
    preset: 'base',
    presetMode: 'bootstrap',
    projectRoot: dir,
    port: 0,
    watch: false,
    dataverse: { enabled: false },
    ...options,
  });
  ownedFixture(t).add(() => app.close());
  return Object.assign(runtime, { app, store: app.store });
}
/** A closed state with a row the preset does not have, and the files that belong to it. */
async function prepared(t, options) {
  const dir = await folder(t);
  const stateFile = path.join(dir, 'source', 'state.json');
  const { app, store } = await start(t, dir, stateFile, options);
  await store.transact(() => store.state.tables.x_item.push({ x_itemid: 'kept', x_name: 'Kept' }));
  await app.close();
  const files = {
    'blobs/ab/file': 'Invented bytes',
    'azure-endpoints/keys.json': '{}',
    'mirage-vault.key': 'invented key',
    'assets/logo.svg': '<svg/>',
    'cache/invented.json': '{}',
  };
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(dir, 'source', name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text, { mode: 0o600 });
  }
  return { dir, stateFile, names: Object.keys(files) };
}
/** Every file below `directory` with its digest and modification time. */
async function tree(directory) {
  const files = {};
  for (const entry of await fs.readdir(directory, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    const digest = createHash('sha256')
      .update(await fs.readFile(file))
      .digest('hex');
    files[path.relative(directory, file)] = `${digest} ${(await fs.stat(file)).mtimeMs}`;
  }
  return files;
}

/** Runs Node with `args` to its end. */
const run = (args) =>
  new Promise((resolve) => {
    const child = execFile(process.execPath, args, (_error, stdout, stderr) =>
      resolve({ status: child.exitCode, signal: child.signalCode, stdout, stderr }),
    );
  });

const formats = {
  'a plain JSON state': { paged: false },
  'a journal': { paged: false, persistence: { journalThresholdBytes: 0 } },
  'a paged state': {},
};
for (const [name, options] of Object.entries(formats))
  test(`${name} is copied whole, starts without its preset and leaves the source alone`, async (t) => {
    const { dir, stateFile, names } = await prepared(t, options);
    const source = await tree(path.join(dir, 'source'));
    const target = path.join(dir, 'copy', 'other.json');
    assert.equal(await copyState(stateFile, target), undefined);
    for (const file of names)
      assert.deepEqual(
        await fs.readFile(path.join(dir, 'copy', file)),
        await fs.readFile(path.join(dir, 'source', file)),
        file,
      );
    if (process.platform !== 'win32')
      assert.equal((await fs.stat(path.join(dir, 'copy', 'mirage-vault.key'))).mode & 0o777, 0o600);
    assert.deepEqual((await readStateFile(target)).tables, (await readStateFile(stateFile)).tables);
    const copy = await start(t, dir, target, options);
    assert.equal(copy.applied, 0);
    const rows = copy.store.state.tables.x_item;
    assert.equal(Boolean(pagedRecordsOf(rows)), options.paged !== false);
    assert.deepEqual([rows.length, rows.at(-1).x_name], [501, 'Kept']);
    await copy.store.transact(() => {
      rows[0] = { x_itemid: 'item-0', x_name: 'Changed in the copy' };
      copy.store.state.tables.x_item.splice(100, 50);
    });
    await copy.store.compact();
    await copy.app.close();
    assert.equal((await readStateFile(target)).tables.x_item.length, 451);
    assert.deepEqual(await tree(path.join(dir, 'source')), source);
    // The source is not locked either.
    const original = await start(t, dir, stateFile, options);
    assert.equal(original.store.state.tables.x_item.length, 501);
  });

test('whatever a runtime leaves in its state folder is copied or named here as left out', async (t) => {
  const { dir, stateFile } = await prepared(t);
  await fs.writeFile(stateFile + '.lock', '');
  await fs.writeFile(path.join(stateFile + '.records', `${process.pid}-0.owner.tmp`), '');
  const target = path.join(dir, 'copy', 'state.json');
  await copyState(stateFile, target);
  const left = (await fs.readdir(path.join(dir, 'source'))).filter((name) => name !== 'state.json.lock');
  assert.deepEqual((await fs.readdir(path.join(dir, 'copy'))).sort(), left.sort());
  const records = await fs.readdir(target + '.records');
  assert.ok(
    records.every((name) => name === '.record-owner.json' || name.endsWith('.pages')),
    records.join(),
  );
});

test('several copies of one state may run at once', async (t) => {
  const { dir, stateFile } = await prepared(t);
  const targets = Array.from({ length: 4 }, (_, index) => path.join(dir, `copy-${index}`, 'state.json'));
  await Promise.all(targets.map((target) => copyState(stateFile, target)));
  for (const target of targets) assert.equal((await readStateFile(target)).tables.x_item.length, 501);
});

test('a state that a runtime holds is not copied, and its holder is known until it stops', async (t) => {
  const dir = await folder(t);
  const stateFile = path.join(dir, 'source', 'state.json');
  assert.equal(await stateFileHolder(stateFile), null);
  const { app } = await start(t, dir, stateFile);
  assert.deepEqual(await stateFileHolder(stateFile), { pid: process.pid, url: app.url });
  const target = path.join(dir, 'copy', 'state.json');
  await assert.rejects(copyState(stateFile, target), (error) => {
    assert.deepEqual([error.status, error.code], [409, 'StateFileInUse']);
    assert.ok(error.message.includes(app.url));
    return true;
  });
  await assert.rejects(fs.stat(target), { code: 'ENOENT' });
  await app.close();
  assert.equal(await stateFileHolder(stateFile), null);
  await copyState(stateFile, target);
});

test('a holder that says more than its address is reported by process and address only', async (t) => {
  const file = path.join(await folder(t), 'state.json');
  const claim = await claimStateFile(file);
  ownedFixture(t).add(() => claim.release());
  assert.deepEqual(await stateFileHolder(file), { pid: process.pid, url: null });
  claim.describe({ url: 'http://127.0.0.1:4100', token: 'invented' });
  assert.deepEqual(await stateFileHolder(file), { pid: process.pid, url: 'http://127.0.0.1:4100' });
});

test('a copy never replaces a state or its data, keeps the caches of the folder and names a missing source', async (t) => {
  const { dir, stateFile } = await prepared(t);
  const target = path.join(dir, 'copy', 'state.json');
  await assert.rejects(copyState(path.join(dir, 'none.json'), target), { status: 404, code: 'StateFileNotFound' });
  await assert.rejects(copyState(stateFile, stateFile), { code: 'StateFileExists' });
  for (const values of [
    ['', target],
    [stateFile, 7],
    [stateFile, target, { storageRoot: ['files'] }],
    [stateFile, target, { storageRoots: 'files' }],
    [stateFile, target, { storageRoots: ['../files'] }],
  ])
    await assert.rejects(copyState(...values), TypeError);
  await fs.mkdir(path.join(dir, 'copy/assets'), { recursive: true });
  await fs.writeFile(path.join(dir, 'copy/assets/logo.svg'), 'newer');
  await copyState(stateFile, target);
  assert.equal(await fs.readFile(path.join(dir, 'copy/assets/logo.svg'), 'utf8'), 'newer');
  const before = await tree(path.join(dir, 'copy'));
  await assert.rejects(copyState(stateFile, target), { code: 'StateFileExists' });
  assert.deepEqual(await tree(path.join(dir, 'copy')), before);
});

test('a file that is no state is neither copied, read nor started on, and nothing is made for it', async (t) => {
  const { dir, stateFile } = await prepared(t, { persistence: { journalThresholdBytes: 0 } });
  const [header, ...lines] = (await fs.readFile(stateFile, 'utf8')).split('\n');
  const folderFiles = await fs.readdir(path.join(dir, 'source'), { recursive: true, withFileTypes: true });
  const pages = folderFiles.find((entry) => entry.isFile() && entry.parentPath.includes('.records'));
  const files = {
    text: 'just text',
    empty: '',
    'JSON list': '[{"tables":{}}]',
    'JSON number': '5',
    'JSON null': 'null',
    'package.json': '{"name":"contoso","version":"1.0.0","settings":{}}',
    'discovery file': JSON.stringify({ version: 1, pid: 1, url: 'http://127.0.0.1:4100', stateFile }),
    'half a state': '{"tables":{',
    'two states': '{"version":1}{"version":1}',
    'compressed state': gzipSync('{"tables":{}}'),
    'journal without its header': lines.join('\n'),
    'journal without a transaction': header + '\n',
    'record page': await fs.readFile(path.join(pages.parentPath, pages.name)),
  };
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, 'wrong', name);
    const target = path.join(dir, 'copy', name, 'state.json');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
    const refused = (error) => {
      assert.equal(error.code, 'StateFileInvalid', `${name}: ${error.message}`);
      assert.equal(error.status, 400, name);
      assert.ok(error.message.includes(file), error.message);
      return true;
    };
    await assert.rejects(copyState(file, target), refused);
    await assert.rejects(copyLiveState(file, target), refused);
    await assert.rejects(start(t, dir, target, { seedState: file }), refused);
    if (name !== 'journal without a transaction') {
      await assert.rejects(readStateFile(file), refused);
      await assert.rejects(start(t, dir, file), refused);
    }
    assert.deepEqual(await fs.readFile(file), Buffer.from(content), `${name} is left as it is`);
  }
  // This release does not know what else belongs to a state of another version.
  for (const [name, text] of [
    ['newer journal', '{"$paqvilo":"mirage-state-journal-v9"}\n{"op":"begin"}\n'],
    ['newer state', '{"version":99,"tables":{}}'],
    ['earlier journal', '{"$paqvilo":"mirage-state-journal-v3"}\n{"op":"begin"}\n'],
    ['earlier state', '{"version":1,"tables":{}}'],
  ]) {
    const file = path.join(dir, 'wrong', name);
    await fs.writeFile(file, text);
    await assert.rejects(copyState(file, path.join(dir, 'copy', name, 'state.json')), { code: 'StateVersion' });
  }
  const folder = { code: 'StateFileInvalid', status: 400, message: /it is a folder/ };
  await assert.rejects(readStateFile(path.join(dir, 'source')), folder);
  await assert.rejects(start(t, dir, path.join(dir, 'source')), folder);
  await assert.rejects(copyState(path.join(dir, 'source'), path.join(dir, 'copy/folder/state.json')), {
    code: 'StateFileNotFound',
  });
  await assert.rejects(copyState(path.join(dir, 'none'), path.join(dir, 'copy/none/state.json')), {
    code: 'StateFileNotFound',
  });
  await assert.rejects(fs.stat(path.join(dir, 'copy')), { code: 'ENOENT' });
});

test('a section of another shape than a runtime starts on is refused by a copy, a read and a start alike', async (t) => {
  const dir = await folder(t);
  const shapes = [
    { tables: 'oops' },
    { tables: [] },
    { tables: {}, mappings: 'oops' },
    { tables: {}, simulator: 'oops' },
    { tables: {}, dataverse: 5 },
    { tables: {}, settings: 'oops' },
    { tables: {}, presets: [] },
    { tables: {}, permissions: {} },
    { tables: {}, plugins: 'oops' },
    { tables: {}, datasetPermissions: 'oops' },
    { tables: {}, provenance: 5 },
    { tables: {}, personaCatalog: null },
    { tables: { x_item: 'oops' } },
    { tables: {}, mappings: { x_item: 'oops' } },
    { tables: {}, dataverse: { applications: {} } },
  ];
  for (const [index, state] of shapes.entries()) {
    const text = JSON.stringify(state);
    const file = path.join(dir, `shape-${index}.json`);
    const target = path.join(dir, `copy-${index}`, 'state.json');
    await fs.writeFile(file, text);
    const refused = { code: 'StateFileInvalid', status: 400 };
    await assert.rejects(copyState(file, target), refused, text);
    await assert.rejects(copyLiveState(file, target), refused, text);
    await assert.rejects(readStateFile(file), refused, text);
    await assert.rejects(start(t, dir, file), refused, text);
    await assert.rejects(fs.stat(target), { code: 'ENOENT' }, text);
    assert.equal(await fs.readFile(file, 'utf8'), text);
  }
});

test('a state that lacks sections is still one: it is copied and started on', async (t) => {
  const dir = await folder(t);
  for (const [index, state] of [{}, { version: 4 }, { simulator: {} }, { settings: {} }].entries()) {
    const file = path.join(dir, `state-${index}.json`);
    const target = path.join(dir, `copy-${index}`, 'state.json');
    await fs.writeFile(file, JSON.stringify(state));
    await copyState(file, target);
    assert.deepEqual(await readStateFile(target), state);
  }
  await start(t, dir, path.join(dir, 'copy-0', 'state.json'));
});

test('a state whose sections are null is still one: they are absent', async (t) => {
  const dir = await folder(t);
  const state = Object.fromEntries(
    [
      'mappings',
      'presets',
      'settings',
      'simulator',
      'dataverse',
      'datasetPermissions',
      'provenance',
      'permissions',
      'plugins',
    ].map((key) => [key, null]),
  );
  state.tables = {};
  const file = path.join(dir, 'state.json'),
    target = path.join(dir, 'copy', 'state.json');
  await fs.writeFile(file, JSON.stringify(state));
  await copyState(file, target);
  assert.deepEqual(await readStateFile(target), state);
  await start(t, dir, target);
});

test(
  'a link in the state folder is copied as the files it names',
  { skip: process.platform === 'win32' },
  async (t) => {
    const { dir, stateFile } = await prepared(t);
    await fs.mkdir(path.join(dir, 'elsewhere'));
    await fs.writeFile(path.join(dir, 'elsewhere/file'), 'Linked bytes');
    await fs.symlink(path.join(dir, 'elsewhere'), path.join(dir, 'source/blobs/linked'));
    await copyState(stateFile, path.join(dir, 'copy/state.json'));
    assert.equal((await fs.lstat(path.join(dir, 'copy/blobs/linked'))).isSymbolicLink(), false);
    assert.equal(await fs.readFile(path.join(dir, 'copy/blobs/linked/file'), 'utf8'), 'Linked bytes');
  },
);

test('a copy killed at any step leaves no state or the whole one, and the next copy succeeds', async (t) => {
  const { dir, stateFile } = await prepared(t);
  const source = await tree(path.join(dir, 'source'));
  const expected = (await readStateFile(stateFile)).tables;
  let killed = 0,
    copied = false;
  /** One step: a copy into a folder of its own, killed at file operation `stop`; true when the copy ended first. */
  const step = async (stop) => {
    const target = path.join(dir, `copy-${stop}`, 'state.json');
    const { signal, stdout } = await run([CHILD, stateFile, target, String(stop)]);
    if (stdout !== 'copied') {
      killed++;
      if (process.platform !== 'win32') assert.equal(signal, 'SIGKILL');
    }
    const complete = await fs.stat(target).then(
      () => true,
      () => false,
    );
    // A file that is in place is whole, also in the caches, which the next copy keeps.
    const folder = path.dirname(target);
    for (const name of (await fs.readdir(folder, { recursive: true }).catch(() => [])).filter((name) =>
      /^(?:assets|cache|blobs)[\\/]/.test(name),
    ))
      if ((await fs.stat(path.join(folder, name))).isFile())
        assert.deepEqual(await fs.readFile(path.join(folder, name)), await fs.readFile(path.join(dir, 'source', name)));
    if (!complete) await copyState(stateFile, target);
    assert.deepEqual((await readStateFile(target)).tables, expected, `step ${stop}`);
    for (const name of ['blobs/ab/file', 'azure-endpoints/keys.json', 'mirage-vault.key'])
      await fs.stat(path.join(path.dirname(target), name));
    return stdout === 'copied';
  };
  // The steps share only the source, which none of them changes: as many as there are process slots run side by side,
  // up to the first whose copy needs fewer file operations than its number. Later ones only copy.
  for (let stop = 1; !copied; stop += PROCESS_SLOTS)
    copied = (await Promise.all(Array.from({ length: PROCESS_SLOTS }, (_, index) => step(stop + index)))).includes(
      true,
    );
  assert.ok(killed > 10, `${killed} steps`);
  assert.deepEqual(await tree(path.join(dir, 'source')), source);
});

/** A small state in `directory` with data that names it. */
async function plainState(directory, { data = true, name = 'state.json' } = {}) {
  const stateFile = path.join(directory, name);
  const own = path.basename(directory);
  await fs.mkdir(path.join(directory, 'blobs/ab'), { recursive: true });
  if (data) {
    await fs.writeFile(path.join(directory, 'blobs/ab', own), own);
    await fs.writeFile(path.join(directory, 'mirage-vault.key'), `key of ${own}`);
  } else await fs.rm(path.join(directory, 'blobs'), { recursive: true });
  await fs.writeFile(stateFile, JSON.stringify({ tables: {}, from: own }));
  return stateFile;
}
/** Runs `before(...parameters)` ahead of every call of one file function that the copy uses. */
const ahead = (t, name, before) => {
  const original = fs[name];
  return t.mock.method(fs, name, async (...parameters) => {
    await before(...parameters);
    return original(...parameters);
  });
};

test('of two copies into one folder at once, one succeeds and keeps all of its data', async (t) => {
  const dir = await folder(t);
  const sources = { a: await plainState(path.join(dir, 'one')), b: await plainState(path.join(dir, 'two')) };
  const round = async (index) => {
    const target = path.join(dir, `both-${index}`);
    const results = await Promise.allSettled(
      Object.entries(sources).map(([name, from]) => copyState(from, path.join(target, `${name}.json`))),
    );
    const [winner, ...others] = results.flatMap(({ status }, at) =>
      status === 'fulfilled' ? [['one', 'two'][at]] : [],
    );
    assert.ok(winner);
    assert.deepEqual(others, []);
    assert.equal(results.find(({ status }) => status === 'rejected').reason.code, 'StateFileExists');
    assert.equal(await fs.readFile(path.join(target, 'mirage-vault.key'), 'utf8'), `key of ${winner}`);
    assert.deepEqual(await fs.readdir(path.join(target, 'blobs/ab')), [winner]);
  };
  await Promise.all(Array.from({ length: 40 }, (_, index) => round(index)));
});

test(
  'a copy leaves the process free while Windows protects the key file',
  { skip: process.platform !== 'win32' && 'only Windows starts a program for it' },
  async (t) => {
    const dir = await folder(t);
    const from = await plainState(path.join(dir, 'one'));
    const programs = () => process.getActiveResourcesInfo().includes('ProcessWrap');
    const turn = () => new Promise((resolve) => setImmediate(resolve));
    // The first copy also starts the program that reads this process's start time, once; let it end.
    await copyState(from, path.join(dir, 'first', 'a.json'));
    while (programs()) await turn();
    let copying = true,
      seen = false;
    const copied = copyState(from, path.join(dir, 'copy', 'a.json')).finally(() => (copying = false));
    while (copying) {
      seen ||= programs();
      await turn();
    }
    await copied;
    assert.ok(seen, 'this process ran while the program protected the key');
    assert.equal(await fs.readFile(path.join(dir, 'copy', 'mirage-vault.key'), 'utf8'), 'key of one');
  },
);

test('the copy after a killed one leaves the data of a state that came into the folder since', async (t) => {
  const dir = await folder(t);
  const stateFile = await plainState(path.join(dir, 'one'));
  for (const joined of [false, true]) {
    const target = path.join(dir, `copy-${joined}`, 'a.json');
    await run([CHILD, stateFile, target, 'state']);
    assert.ok((await fs.readdir(path.dirname(target))).includes('blobs'), 'killed after its data was in place');
    if (!joined) {
      await copyState(stateFile, target);
      continue;
    }
    await fs.writeFile(path.join(dir, 'copy-true/b.json'), '{}');
    await fs.writeFile(path.join(dir, 'copy-true/blobs/ab/of-b'), 'b');
    await assert.rejects(copyState(stateFile, target), { code: 'StateFileExists' });
    assert.equal(await fs.readFile(path.join(dir, 'copy-true/blobs/ab/of-b'), 'utf8'), 'b');
    assert.equal(await fs.readFile(path.join(dir, 'copy-true/mirage-vault.key'), 'utf8'), 'key of one');
    await assert.rejects(fs.stat(target), { code: 'ENOENT' });
  }
});

test('a copy that fails removes what it put in place and no file that somebody else made', async (t) => {
  const dir = await folder(t);
  const stateFile = await plainState(path.join(dir, 'one'));
  for (const made of ['mirage-vault.key', 'state.json']) {
    const target = path.join(dir, `copy-${made}`, 'state.json');
    const other = path.join(path.dirname(target), made);
    const link = ahead(t, 'link', async (_from, to) => {
      if (to === other) await fs.writeFile(other, 'made meanwhile');
    });
    await assert.rejects(copyState(stateFile, target), { code: 'StateFileExists' });
    link.mock.restore();
    assert.equal(await fs.readFile(other, 'utf8'), 'made meanwhile');
    await assert.rejects(fs.stat(target + '.copying'), { code: 'ENOENT' });
  }
});

test('a copy into the folder of its source or into its data is refused', async (t) => {
  const dir = await folder(t);
  const bare = await plainState(path.join(dir, 'bare'), { data: false });
  await assert.rejects(copyState(bare, path.join(dir, 'bare/second.json')), {
    code: 'StateFileExists',
    message: /share their file bytes and keys/,
  });
  // A key that the source does not have would become the key of the copy.
  const keyed = path.join(dir, 'keyed');
  await fs.mkdir(keyed);
  await fs.writeFile(path.join(keyed, 'mirage-vault.key'), 'of another state');
  await assert.rejects(copyState(bare, path.join(keyed, 'state.json')), { code: 'StateFileExists' });
  const full = await plainState(path.join(dir, 'full'));
  for (const part of ['blobs', 'cache', 'assets']) {
    await fs.mkdir(path.join(dir, 'full', part), { recursive: true });
    await assert.rejects(copyState(full, path.join(dir, 'full', part, 'copy/state.json')), {
      code: 'StateFileExists',
      message: /a part of the state/,
    });
  }
});

test('a state with an unfinished pack data write is not copied, before or while it happens', async (t) => {
  const dir = await folder(t);
  const stateFile = await plainState(path.join(dir, 'one'));
  const journal = stateFile + '.pack-transaction.json';
  const target = path.join(dir, 'copy/state.json');
  const refused = { status: 409, code: 'PersistenceRecoveryRequired', message: /Start a Mirage on it once/ };
  await fs.writeFile(journal, '{}');
  await assert.rejects(copyState(stateFile, target), refused);
  await assert.rejects(copyLiveState(stateFile, target), refused);
  await fs.rm(journal);
  const copying = ahead(t, 'copyFile', (from) => (from === stateFile ? fs.writeFile(journal, '{}') : null));
  await assert.rejects(copyState(stateFile, target), refused);
  copying.mock.restore();
  await fs.rm(journal);
  // The journal of an earlier state at the destination would be applied to the copy.
  await fs.writeFile(target + '.pack-transaction.json', '{}');
  await assert.rejects(copyState(stateFile, target), { code: 'StateFileExists' });
  await fs.rm(target + '.pack-transaction.json');
  await copyState(stateFile, target);
});

test('a held state is copied again until one checkpoint was read whole, and the holder is named otherwise', async (t) => {
  const dir = await folder(t);
  const stateFile = await plainState(path.join(dir, 'one'));
  const claim = await claimStateFile(stateFile);
  ownedFixture(t).add(() => claim.release());
  claim.describe({ url: 'http://127.0.0.1:4100' });
  let writes = 0,
    until = 2;
  ahead(t, 'copyFile', async (from) => {
    if (from === stateFile && writes < until)
      await fs.writeFile(stateFile, JSON.stringify({ tables: {}, writes: ++writes }));
  });
  const target = path.join(dir, 'copy/state.json');
  await copyLiveState(stateFile, target);
  assert.equal(JSON.parse(await fs.readFile(target, 'utf8')).writes, 2);
  until = Infinity;
  await assert.rejects(copyLiveState(stateFile, path.join(dir, 'busy/state.json')), (error) => {
    assert.equal(error.code, 'StateFileInUse');
    assert.match(error.message, new RegExp(`pid ${process.pid}, http://127\\.0\\.0\\.1:4100.*Wait until it is idle`));
    return true;
  });
  assert.deepEqual(await fs.readdir(path.join(dir, 'busy')), []);
});

test('a file that a running Mirage removes during the copy does not stop it', async (t) => {
  const dir = await folder(t);
  const stateFile = await plainState(path.join(dir, 'one'));
  await fs.writeFile(path.join(dir, 'one/blobs/ab/temporary'), 'gone soon');
  ahead(t, 'copyFile', (from) => (from.endsWith('temporary') ? fs.rm(from) : null));
  await copyStateFiles(stateFile, path.join(dir, 'copy/state.json'));
  assert.deepEqual(await fs.readdir(path.join(dir, 'copy/blobs/ab')), ['one']);
});

test('a holder that cannot be told is unknown, not absent, and an old discovery file does not count', async (t) => {
  const dir = await folder(t);
  const stateFile = await plainState(path.join(dir, 'one'));
  // A socket that never connects, as to a busy pipe.
  const connect = t.mock.method(net, 'connect', () => new net.Socket());
  assert.deepEqual(await stateFileHolder(stateFile), { pid: null, url: null, unknown: true });
  connect.mock.restore();
  const session = path.join(dir, '.paqvilo/simulator/session-1.json');
  await fs.mkdir(path.dirname(session), { recursive: true });
  // The number of a runtime that ended belongs to another program now, here this process.
  await fs.writeFile(session, JSON.stringify({ pid: process.pid, host: lockHost(), stateFile, token: 'invented' }));
  assert.equal(await stateFileHolder(stateFile), null);
  await copyState(stateFile, path.join(dir, 'copy/state.json'));
  await fs.writeFile(session, JSON.stringify({ pid: 1, host: 'linux/other-host', stateFile, token: 'invented' }));
  assert.deepEqual(await stateFileHolder(stateFile), { pid: null, url: null, unknown: true });
  await assert.rejects(copyState(stateFile, path.join(dir, 'other/state.json')), {
    status: 409,
    code: 'StateFileInUse',
    message: /linux\/other-host/,
  });
});

const ITEM = '66666666-6666-4666-8666-666666666666';
const itemEntity =
  '<Entity><Name>x_item</Name><EntityInfo><entity Name="x_item"><EntitySetName>x_items</EntitySetName><PrimaryIdAttribute>x_itemid</PrimaryIdAttribute><PrimaryNameAttribute>x_name</PrimaryNameAttribute><attributes><attribute PhysicalName="x_itemid"><Name>x_itemid</Name><Type>primarykey</Type></attribute><attribute PhysicalName="x_name"><Name>x_name</Name><Type>nvarchar</Type></attribute><attribute PhysicalName="x_doc"><Name>x_doc</Name><Type>file</Type><MaxSizeInKB>1024</MaxSizeInKB></attribute></attributes></entity></EntityInfo></Entity>';

test('uploaded bytes under a configured storage root, sealed values and sign-ins work in the copy', async (t) => {
  const dir = await folder(t);
  const files = {
    'solution/Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>Contoso</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
    'solution/Entities/x_item/Entity.xml': itemEntity,
  };
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), text);
  }
  const root = 'files/bytes';
  const runtime = async (stateFile, options) => {
    const app = await createSimulator({
      runtime: { kind: 'dataverse-api' },
      solutionRoots: [path.join(dir, 'solution')],
      providers: { storage: { local: { kind: 'local-disk', root } } },
      dataverse: { enabled: true, tls: false, tds: { enabled: false } },
      projectRoot: dir,
      stateFile,
      port: 0,
      watch: false,
      ...options,
    });
    ownedFixture(t).add(() => app.close());
    return app;
  };
  const stateFile = path.join(dir, 'source/state.json');
  const app = await runtime(stateFile);
  const appId = '99999999-9999-4999-8999-999999999991';
  const registered = await simulatorAdmin(app)('/dataverse/applications', {
    method: 'POST',
    body: { appId, displayName: 'Invented client', roles: ['System Administrator'] },
  });
  assert.equal(registered.status, 201, JSON.stringify(registered.body));
  /** Calls the file column of the item as the registered application. */
  const call = async ({ dataverse }, suffix, options = {}) => {
    const token = await fetch(dataverse.authority + '/oauth2/v2.0/token', {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: appId,
        client_secret: registered.body.secret,
        scope: dataverse.origin + '/.default',
      }),
    });
    assert.equal(token.status, 200);
    return fetch(`${dataverse.origin}/api/data/v9.2/x_items${suffix}`, {
      ...options,
      headers: { ...options.headers, authorization: `Bearer ${(await token.json()).access_token}` },
    });
  };
  const created = await call(app, '', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ x_itemid: ITEM, x_name: 'Item' }),
  });
  assert.equal(created.status, 204, await created.text());
  const bytes = Buffer.alloc(200 * 1024, 'invented file bytes ');
  const uploaded = await call(app, `(${ITEM})/x_doc`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/octet-stream', 'x-ms-file-name': 'invented.txt' },
    body: bytes,
  });
  assert.equal(uploaded.status, 204, await uploaded.text());
  const sealed = flowVault(path.dirname(stateFile)).seal({ value: 'invented secret' });
  await app.close();
  assert.equal((await fs.readdir(path.join(dir, 'source', root, 'objects'))).length, 1);
  const copied = path.join(dir, 'copied/state.json'),
    seeded = path.join(dir, 'seeded/state.json');
  await copyState(stateFile, copied, { storageRoots: [root] });
  for (const [target, options] of [
    [copied, {}],
    [seeded, { seedState: stateFile }],
  ]) {
    const copy = await runtime(target, options);
    const answer = await call(copy, `(${ITEM})/x_doc/$value`);
    assert.equal(answer.status, 200, target);
    assert.deepEqual(Buffer.from(await answer.arrayBuffer()), bytes);
    assert.deepEqual(flowVault(path.dirname(target)).open(sealed), { value: 'invented secret' });
    await copy.close();
  }
});

test('createSimulator starts a missing state file as a copy of seedState', async (t) => {
  const { dir, stateFile: seedState } = await prepared(t);
  const stateFile = path.join(dir, 'copy', 'state.json');
  await assert.rejects(start(t, dir, undefined, { seedState }), /seedState .* needs a stateFile/);
  await assert.rejects(start(t, dir, stateFile, { seedState: path.join(dir, 'none.json') }), {
    code: 'StateFileNotFound',
  });
  assert.equal(await stateFileHolder(stateFile), null);
  const first = await start(t, dir, stateFile, { seedState });
  assert.equal(first.applied, 0);
  assert.equal(first.store.state.tables.x_item.length, 501);
  await first.store.transact(() => first.store.state.tables.x_item.push({ x_itemid: 'own', x_name: 'Own' }));
  await first.app.close();
  // The state exists now: it is kept, and the seed is not needed any more.
  await fs.rm(seedState);
  const second = await start(t, dir, stateFile, { seedState });
  assert.equal(second.store.state.tables.x_item.length, 502);
});

test('a standalone Dataverse runtime takes seedState too', async (t) => {
  const { dir, stateFile: seedState } = await prepared(t, { paged: false });
  const stateFile = path.join(dir, 'copy', 'state.json');
  const app = await createSimulator({
    runtime: { kind: 'dataverse-api' },
    stateFile,
    seedState,
    port: 0,
    watch: false,
  });
  ownedFixture(t).add(() => app.close());
  assert.equal(app.store.state.tables.x_item.length, 501);
});

test('render-sweep renders the pages of a paged state from a copy, also while a Mirage holds that state', async (t) => {
  const { dir, stateFile } = await prepared(t);
  await start(t, dir, stateFile);
  const source = await tree(path.join(dir, 'source'));
  const { status, stdout, stderr } = await run([
    ...[fileURLToPath(new URL('../../bin/paqvilo.mjs', import.meta.url)), 'mirage', 'render-sweep'],
    ...['--source', path.join(dir, 'portal'), '--state', stateFile, '--persona', 'anonymous', '--json'],
  ]);
  assert.equal(status, 0, stdout + stderr);
  assert.equal(JSON.parse(stdout).summary[0].pages, 1);
  assert.deepEqual(await tree(path.join(dir, 'source')), source);
});

test('a parity run starts on a copy of a paged baseline', async (t) => {
  const { dir, stateFile } = await prepared(t);
  const owned = await startIsolatedMirage({
    sourceDir: path.join(dir, 'portal'),
    baselineState: stateFile,
    workDir: path.join(dir, 'work'),
    origin: 'https://baseline.invalid',
  });
  ownedFixture(t).add(() => owned.app.close());
  assert.equal(owned.app.store.state.tables.x_item.length, 501);
  assert.equal(await fs.readFile(path.join(owned.workspace, 'assets/logo.svg'), 'utf8'), '<svg/>');
});

test('a persona opened in its own runtime gets the records and files of a paged state', async (t) => {
  const { dir, stateFile } = await prepared(t);
  const { app } = await start(t, dir, stateFile);
  const launched = await simulatorAdmin(app)('/personas/launch', { method: 'POST', body: { personaKey: 'ada' } });
  assert.equal(launched.status, 200, JSON.stringify(launched.body));
  const [instance] = await fs.readdir(path.join(dir, '.paqvilo/persona-runtimes'));
  const snapshot = path.join(dir, '.paqvilo/persona-runtimes', instance);
  assert.equal((await fs.readdir(snapshot)).includes('state.json.records'), true);
  assert.equal(await fs.readFile(path.join(snapshot, 'blobs/ab/file'), 'utf8'), 'Invented bytes');
});
