// @test-kind security: at every simulation level a persona copy opens with the data of its owner, and a write in one reaches neither the other nor its files (mirage/docs/persona-catalog.md)
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSimulator } from '../api.mjs';
import { DataStore } from '../lib/data.mjs';
import { loadPack } from '../lib/preset-registry.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

const guid = (n) => `7a5e0003-0000-4000-8000-${String(n).padStart(12, '0')}`;
const PERSON = guid(1),
  ITEM = guid(2);
const LEVELS = ['dry-run', 'simulation', 'deep'];
const mapping = (name) => ({
  entitySet: `${name}s`,
  idColumn: `${name}id`,
  fields: { [`${name}id`]: { type: 'guid' }, x_name: { type: 'text' } },
});
const PACK = `
export default {
  id: 'invented', name: 'Invented', description: 'Invented fixture', matches: () => true,
  presets: () => ({ other: { name: 'Other rows', tables: { x_item: [{ x_itemid: '${guid(9)}', x_name: 'Of the preset' }], contact: [{ contactid: '${PERSON}', fullname: 'Invented Person', statecode: 0 }] } } }),
  dataFiles: [{
    file: 'data.json',
    tables: { x_item: { path: ['items'], idColumn: 'x_itemid' } },
    newTablesPath: ['created'],
    schemaPath: ['schema'],
  }],
};`;

/** A project with a pack DATA file: `start` runs its site and returns { app, open }, `files` is everything on disk. */
async function project(t, level) {
  // A declared DATA file is refused below a symbolic link, which the temporary folder of a runner may be.
  const root = await fs.realpath(await makeTemporaryDirectory(path.join(os.tmpdir(), 'persona-levels-')));
  const fixture = ownedFixture(t);
  fixture.remove(() => fs.rm(root, { recursive: true, force: true }));
  const data = path.join(root, 'pack', 'data.json');
  await fs.mkdir(path.join(root, 'pack'));
  await fs.mkdir(path.join(root, 'portal'));
  await fs.writeFile(path.join(root, 'portal', 'website.yml'), `adx_websiteid: ${guid(5)}\nadx_name: Invented`);
  await fs.writeFile(path.join(root, 'pack', 'pack.mjs'), PACK);
  await fs.writeFile(
    data,
    JSON.stringify({ items: [{ x_itemid: ITEM, x_name: 'Original' }], created: {}, schema: {}, kept: true }),
  );
  const pack = await loadPack(path.join(root, 'pack', 'pack.mjs'));
  // Every store in the order the runtimes load theirs: the owner, then the copies.
  const stores = [],
    { init } = DataStore.prototype;
  t.mock.method(DataStore.prototype, 'init', function (...args) {
    stores.push(this);
    return init.apply(this, args);
  });
  const start = async () => {
    const app = await createSimulator({
      sourceDir: path.join(root, 'portal'),
      projectRoot: root,
      ...(level === 'dry-run' ? {} : { stateFile: path.join(root, 'state', 'state.json') }),
      simulation: { level },
      port: 0,
      watch: false,
      log: () => {},
      packs: [pack],
      initial: {
        version: 1,
        mappings: { x_item: mapping('x_item'), x_loose: mapping('x_loose') },
        settings: { permissionMode: 'permissive' },
        tables: {
          x_item: [],
          x_loose: [],
          contact: [{ contactid: PERSON, fullname: 'Invented Person', statecode: 0 }],
        },
        personaCatalog: {
          version: 1,
          groups: [{ id: 'g', label: 'G' }],
          personas: [
            { key: 'person', contactId: PERSON, group: 'g', context: 'plain' },
            { key: 'preset', contactId: PERSON, group: 'g', context: 'preset' },
          ],
          contexts: [
            { id: 'plain', label: 'Plain' },
            { id: 'preset', label: 'Preset', preset: 'other' },
          ],
        },
      },
    });
    fixture.add(() => app.close());
    const open = async (personaKey = 'person') => {
      const response = await fetch(`${app.url}/_sim/api/personas/launch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
        body: JSON.stringify({ personaKey }),
      });
      const opened = await response.json();
      assert.equal(response.status, 200, JSON.stringify(opened));
      return { store: stores.at(-1), origin: opened.origin, id: opened.id };
    };
    return { app, store: app.store, open };
  };
  const files = async () => {
    const found = {};
    for (const entry of await fs.readdir(root, { recursive: true, withFileTypes: true }))
      if (entry.isFile()) {
        const file = path.join(entry.parentPath, entry.name);
        found[path.relative(root, file)] = await fs.readFile(file, 'utf8');
      }
    return found;
  };
  const items = async () => JSON.parse(await fs.readFile(data, 'utf8')).items;
  return { root, data, start, files, items };
}

const names = (store) => store.state.tables.x_item.map((row) => row.x_name).sort();
const rename = (store, x_name) => store.update('x_item', ITEM, { x_name }, { admin: true });
const add = (store, x_name) => store.create('x_item', { x_name }, { admin: true });
const textOf = (store) => JSON.stringify(store.snapshot());
// The files of the owner: the copies have theirs under .paqvilo/persona-runtimes/.
const ownerFiles = (files) =>
  Object.fromEntries(Object.entries(files).filter(([name]) => !name.includes('persona-runtimes')));
const objectsOf = (value) => {
  const found = new Set([value]);
  for (const object of found)
    for (const key of Reflect.ownKeys(object)) {
      const member = Object.getOwnPropertyDescriptor(object, key).value;
      if (member !== null && typeof member === 'object') found.add(member);
    }
  return found;
};

for (const level of LEVELS) {
  test(`${level}: a copy opens with the current data of its owner, and neither writes into the other`, async (t) => {
    const { start, files, items } = await project(t, level);
    const owner = await start();
    await rename(owner.store, 'Changed before');
    const before = await files();
    const copy = await owner.open();
    assert.notEqual(copy.store, owner.store);
    assert.deepEqual(names(copy.store), ['Changed before']);
    const common = objectsOf(owner.store.state).intersection(objectsOf(copy.store.state));
    assert.deepEqual(
      [...common].filter((object) => !Object.isFrozen(object)),
      [],
      'no object in common',
    );

    const ownerText = textOf(owner.store);
    await rename(copy.store, 'Changed in the copy');
    await add(copy.store, 'Added in the copy');
    assert.equal(textOf(owner.store), ownerText);
    assert.deepEqual(ownerFiles(await files()), ownerFiles(before), 'the state file and the DATA file of the owner');

    // The owner goes on writing its own DATA file, which the copy has not touched.
    const copyText = textOf(copy.store),
      copyFiles = Object.entries(await files()).filter(([name]) => name.includes('persona-runtimes'));
    await rename(owner.store, 'Changed after');
    await add(owner.store, 'Added after');
    assert.equal(textOf(copy.store), copyText);
    const now = await files();
    for (const [name, text] of copyFiles) assert.equal(now[name], text, name);
    assert.equal(copyFiles.length > 0, level !== 'dry-run', 'a dry run writes no file for a copy either');
    if (level === 'dry-run') assert.deepEqual(now, before, 'a dry run writes no file');
    else assert.deepEqual((await items()).map((row) => row.x_name).sort(), ['Added after', 'Changed after']);
  });

  test(`${level}: a copy keeps the rules of the level`, async (t) => {
    const { start, files } = await project(t, level);
    const owner = await start(),
      copy = await owner.open(),
      before = ownerFiles(await files()),
      loose = () => copy.store.create('x_loose', { x_name: 'Loose' }, { admin: true }),
      schema = () => copy.store.transact(() => void (copy.store.state.mappings.x_new = mapping('x_new')));
    if (level === 'dry-run') await loose();
    else await assert.rejects(loose, { status: 409, code: 'SimulationDataTargetRequired' });
    if (level === 'deep') await schema();
    else await assert.rejects(schema, { status: 403, code: 'SimulationSchemaDisabled' });
    assert.equal(owner.store.state.mappings.x_new, undefined);
    assert.deepEqual(ownerFiles(await files()), before);
    const report = await (await fetch(`${copy.origin}/_sim/api/simulation`)).json();
    assert.equal(report.level, level);
    assert.equal(report.recordPersistence, level === 'dry-run' ? 'memory' : 'local-state');
    assert.deepEqual(
      report.targets.filter((target) => target.packId),
      [],
    );
  });

  test(`${level}: the preset of a context replaces the rows of the copy only`, async (t) => {
    const { start, files } = await project(t, level);
    const owner = await start(),
      before = ownerFiles(await files()),
      copy = await owner.open('preset');
    assert.deepEqual(names(copy.store), ['Of the preset']);
    assert.deepEqual(names(owner.store), ['Original']);
    assert.deepEqual(ownerFiles(await files()), before);
  });

  test(`${level}: a copy has the DATA that was edited while its owner was stopped`, async (t) => {
    const { start, data, items } = await project(t, level);
    const first = await start();
    await first.app.close();
    const document = JSON.parse(await fs.readFile(data, 'utf8'));
    document.items[0].x_name = 'Edited while stopped';
    await fs.writeFile(data, JSON.stringify(document));
    const owner = await start(),
      copy = await owner.open();
    assert.deepEqual(names(owner.store), ['Edited while stopped']);
    assert.deepEqual(names(copy.store), ['Edited while stopped']);
    assert.deepEqual(
      (await items()).map((row) => row.x_name),
      ['Edited while stopped'],
    );
  });
}

test('a state file changed by another program is still refused', async (t) => {
  const { root, start } = await project(t, 'simulation');
  const owner = await start();
  await fs.appendFile(path.join(root, 'state', 'state.json'), ' ');
  await assert.rejects(owner.open(), /StateConflict/);
});
