// @test-kind contract: how often the storage routing writes its index does not grow with the number of notes (mirage/docs/storage-providers.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { EXTENSION as routing } from '../lib/dataverse-storage-routing.mjs';
import { b64, routingApi, tempRoot, widgetState, WIDGET } from './storage-routing-fixture.mjs';

const G = (n) => `76000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const NOTES = 200;
const noteState = (count, name = 'body') => {
  const state = widgetState();
  state.tables.annotation = Array.from({ length: count }, (_, index) => ({
    annotationid: G(index),
    subject: `note ${index}`,
    filename: 'n.txt',
    documentbody: b64(`${name} ${index}`),
  }));
  state.dataverse = {
    ...state.dataverse,
    files: Object.fromEntries(
      Array.from({ length: count }, (_, index) => [
        G(10_000 + index),
        { entity: 'fx_widget', recordId: WIDGET, column: 'fx_doc', name: 'f.bin', size: 4, data: b64('file') },
      ]),
    ),
  };
  return state;
};
function indexWrites(t) {
  const rename = fs.rename;
  const mock = t.mock.method(fs, 'rename', (from, to) => rename(from, to));
  return () => {
    const count = mock.mock.calls.filter(({ arguments: [from] }) => path.basename(from).startsWith('index-')).length;
    mock.mock.resetCalls();
    return count;
  };
}
const bodies = async (h) =>
  (await h.call('GET', 'annotations?$select=documentbody&$orderby=annotationid')).json.value.map((row) =>
    Buffer.from(row.documentbody, 'base64').toString(),
  );
const expected = (name) => Array.from({ length: NOTES }, (_, index) => `${name} ${index}`);

test('a start and a reset move many bodies to storage in a few writes of its index', async (t) => {
  const writes = indexWrites(t);
  const h = await routingApi(t, { state: noteState(NOTES) });
  const atStart = writes();
  assert.ok(atStart <= 6, `${atStart} index writes for ${NOTES} notes at start`);
  assert.deepEqual(await bodies(h), expected('body'));

  // As a reset or an import does: the state is replaced, and the extensions seed it again, inside one transaction.
  const replace = (state, after = () => {}) =>
    h.store.transact(
      async () => {
        Object.assign(h.store.state.tables, { annotation: state.tables.annotation });
        await routing.reset(h.api);
        after();
      },
      { isolated: true, cloneResult: false },
    );
  writes();
  await replace(noteState(NOTES, 'again'));
  await h.settle();
  const atReset = writes();
  assert.ok(atReset <= 6, `${atReset} index writes for ${NOTES} notes at a reset`);
  assert.deepEqual(await bodies(h), expected('again'));
  assert.equal((await h.blobKeys()).filter((key) => key.startsWith('annotations/')).length, NOTES);

  // Rolled back: the bodies in storage are the ones of the rows that came back, and nothing else stays.
  await assert.rejects(
    replace(noteState(NOTES, 'rolled back'), () => {
      throw new Error('invented failure');
    }),
    /invented failure/,
  );
  await h.settle();
  assert.deepEqual(await bodies(h), expected('again'));
  assert.equal((await h.blobKeys()).filter((key) => key.startsWith('annotations/')).length, NOTES);
});

test('other bytes for a stored file replace it only when their transaction commits', async (t) => {
  const FILE = G(20_000);
  const entry = (text) => ({
    entity: 'fx_widget',
    recordId: WIDGET,
    column: 'fx_doc',
    name: 'f.bin',
    size: text.length,
    data: b64(text),
  });
  const seeded = widgetState();
  seeded.tables.fx_widget[0].fx_doc = FILE;
  seeded.dataverse = { ...seeded.dataverse, files: { [FILE]: entry('first') } };
  const h = await routingApi(t, { state: seeded });
  const replace = (text, after = () => {}) =>
    h.store.transact(
      async () => {
        h.store.state.dataverse.files[FILE] = entry(text);
        await routing.reset(h.api);
        after();
      },
      { isolated: true, cloneResult: false },
    );
  const stored = async () => {
    await h.settle();
    const { key, data } = h.store.state.dataverse.files[FILE];
    const bytes = (await h.call('GET', `fx_widgets(${WIDGET})/fx_doc/$value`)).buffer.toString();
    return { key, data, bytes, keys: await h.blobKeys() };
  };
  const held = (bytes) => ({ key: `files/${FILE}`, data: undefined, bytes, keys: [`files/${FILE}`] });
  assert.deepEqual(await stored(), held('first'));
  const failed = () => {
    throw new Error('invented failure');
  };
  await assert.rejects(replace('second', failed), /invented failure/);
  assert.deepEqual(await stored(), held('first'));
  await replace('second');
  assert.deepEqual(await stored(), held('second'));
  // The same bytes again, as a reset to the same preset has them: nothing is stored a second time.
  const put = t.mock.method(h.provider, 'put'),
    putMany = t.mock.method(h.provider, 'putMany');
  await replace('second');
  assert.deepEqual(await stored(), held('second'));
  assert.equal(put.mock.callCount(), 0);
  assert.equal(putMany.mock.calls.flatMap(({ arguments: [objects] }) => [...objects]).length, 0);
});

test('a sweep deletes many unreferenced objects in one write per route', async (t) => {
  const h = await routingApi(t, { state: noteState(3) });
  await h.provider.putMany(
    Array.from({ length: NOTES }, (_, index) => ({
      key: `annotations/${G(500 + index)}/1`,
      body: Buffer.from('orphan'),
    })),
  );
  const writes = indexWrites(t);
  const swept = await h.api.storageRouting.sweep();
  assert.equal(swept.removed, NOTES);
  assert.ok(writes() <= 2);
  assert.equal((await h.blobKeys()).filter((key) => key.startsWith('annotations/')).length, 3);
});

test('a start removes what an interrupted process left in the storage folder', async (t) => {
  const root = await tempRoot(t);
  const file = path.join(root, 'state.json');
  const first = await routingApi(t, { root, file, state: noteState(2) });
  await first.close();
  await fs.writeFile(path.join(root, 'blobs', 'tmp', 'put-00000000-0000-4000-8000-000000000001'), 'partial');
  await fs.writeFile(path.join(root, 'blobs', 'objects', 'f'.repeat(64)), 'stored, but in no index');
  const second = await routingApi(t, { root, file });
  assert.deepEqual(await fs.readdir(path.join(root, 'blobs', 'tmp')), []);
  assert.equal((await fs.readdir(path.join(root, 'blobs', 'objects'))).includes('f'.repeat(64)), false);
  assert.equal(
    (await second.call('GET', `annotations(${G(1)})?$select=documentbody`)).json.documentbody,
    b64('body 1'),
  );
});
