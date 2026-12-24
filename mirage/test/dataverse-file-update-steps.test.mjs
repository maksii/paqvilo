// Which requests of an image or file column run the steps of an Update, and what their Target shows.
// Invented schema, loopback only.
// @test-kind observation: recorded 2026-12-24 with the Dataverse Web API, two runs, with Update steps at PreOperation and PostOperation, on an image column that keeps the full image and on a file column
import test from 'node:test';
import assert from 'node:assert/strict';
import { contractModuleFixture } from './contract-module-fixture.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { createOrganizationBackend } from '../lib/organization-backend.mjs';
import { pluginCatalogue } from '../lib/exported-plugins.mjs';
import { recordToSdkEntity } from '../lib/plugin-clr.mjs';
import { sdkValueToRecord } from '../lib/local-organization-service.mjs';

const ID = '20000000-0000-4000-8000-000000000001';
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const OTHER = Buffer.concat([PNG, Buffer.from([0])]);
const EMPTY = Buffer.alloc(0);
const NO_BYTES = { $type: 'Bytes', value: '' };
const STAMPS = ['modifiedon', 'modifiedby', 'modifiedonbehalfby'];
const COLUMNS = ['x_scan', 'x_doc', 'x_name'];

/** One row with Update steps at both stages: one without filtering attributes and one for each column. */
async function site(t, { onStep = () => undefined } = {}) {
  const f = await contractModuleFixture(t, {
    mappings: {
      x_item: {
        logicalName: 'x_item',
        entitySet: 'x_items',
        idColumn: 'x_itemid',
        nameColumn: 'x_name',
        fields: {
          x_name: { dataverseType: 'nvarchar' },
          x_doc: { dataverseType: 'file' },
          x_scan: { dataverseType: 'image', canStoreFullImage: true },
          x_photo: { dataverseType: 'image', canStoreFullImage: false },
        },
      },
    },
    tables: {
      x_item: [{ x_itemid: ID, x_name: 'one', versionnumber: 5, modifiedon: '2020-01-01T00:00:00Z' }],
    },
    extension: { name: 'file-steps', install() {} },
  });
  let seen = [];
  const events = [];
  const steps = [];
  const handlers = new Map();
  for (const stage of [20, 40])
    for (const filter of [null, ...COLUMNS]) {
      const id = `30000000-0000-4000-8000-${String(steps.length + 1).padStart(12, '0')}`;
      steps.push({
        id,
        enabled: true,
        entity: 'x_item',
        message: 'Update',
        stage,
        rank: 1,
        mode: 0,
        supportedDeployment: 0,
        filteringAttributes: filter ? [filter] : [],
        images: [],
        typeName: `Invented.Step${steps.length}`,
        assemblyId: 'invented',
      });
      handlers.set(id, ({ target }) => {
        const shown = Object.fromEntries(Object.entries(target).filter(([name]) => !STAMPS.includes(name)));
        seen.push([stage, filter, shown]);
        return onStep({ stage, filter, target });
      });
    }
  const items = pluginCatalogue({ plugins: { steps }, handlers });
  const backend = await createOrganizationBackend({ store: f.store, items: () => items, handlers });
  ownedFixture(t).add(() => backend.close());
  f.store.addCommittedEvents((committed) => events.push(...committed.map(({ operation }) => operation)));
  const send = (method, route, body, headers = {}) =>
    fetch(`${f.server.origin}/api/data/v9.2/${route}`, {
      method,
      headers: {
        authorization: f.bearer,
        connection: 'close',
        ...(Buffer.isBuffer(body) ? { 'content-type': 'application/octet-stream' } : {}),
        ...(body && !Buffer.isBuffer(body) ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: body && !Buffer.isBuffer(body) ? JSON.stringify(body) : body,
    });
  const column = (method, name, body) => send(method, `x_items(${ID})/${name}`, body);
  const row = async () => {
    const select = 'x_name,x_scanid,x_scan_timestamp,x_photoid,x_doc,x_doc_name,modifiedon,versionnumber';
    const response = await send('GET', `x_items(${ID})?$select=${select}`);
    assert.equal(response.status, 200);
    return response.json();
  };
  const bytes = async (name) => {
    const response = await send('GET', `x_items(${ID})/${name}/$value?size=full`);
    return response.status === 200 ? Buffer.from(await response.arrayBuffer()) : null;
  };
  const post = async (name, body) => {
    const response = await send('POST', name, body);
    return { status: response.status, body: response.status === 200 ? await response.json() : null };
  };
  /** The two requests before the commit of a chunked upload to x_doc; the commit is answered as a call. */
  const chunked = async (text) => {
    const started = await post('InitializeFileBlocksUpload', {
      Target: { '@odata.type': 'Microsoft.Dynamics.CRM.x_item', x_itemid: ID },
      FileAttributeName: 'x_doc',
      FileName: 'note.txt',
    });
    assert.equal(started.status, 200);
    const { FileContinuationToken } = started.body;
    const BlockId = Buffer.from('one').toString('base64');
    const BlockData = Buffer.from(text).toString('base64');
    assert.equal((await post('UploadBlock', { FileContinuationToken, BlockId, BlockData })).status, 204);
    return () =>
      post('CommitFileBlocksUpload', {
        FileContinuationToken,
        FileName: 'note.txt',
        MimeType: 'text/plain',
        BlockList: [BlockId],
      });
  };
  /** What a request ran: the steps with their Target and the committed messages. */
  const ran = async (request) => {
    seen = [];
    events.length = 0;
    const answer = await request();
    await f.store.flushCommittedEvents?.();
    return { status: answer.status, seen, events: [...events] };
  };
  return {
    ...f,
    send,
    column,
    row,
    bytes,
    chunked,
    ran,
    files: () => Object.keys(f.store.state.dataverse.files ?? {}),
  };
}
/** Both stages show the same Target to the unfiltered step and to the step of `filter`. */
const both = (target, filter) =>
  [20, 40].flatMap((stage) => [[stage, null, target], ...(filter ? [[stage, filter, target]] : [])]);
const UPDATED = (target, filter, status = 204) => ({ status, seen: both(target, filter), events: ['update'] });
const SILENT = (status = 204) => ({ status, seen: [], events: [] });

test('the requests of an image column run the recorded Update steps', async (t) => {
  const { column, row, bytes, ran, files } = await site(t);
  const first = await row();
  // On an empty column the Target holds only the id, so the step filtered on the column does not run.
  const added = await ran(() => column('PUT', 'x_scan', PNG));
  const held = await row();
  assert.ok(held.x_scanid);
  assert.deepEqual(added, UPDATED({ x_scanid: held.x_scanid }));
  assert.ok(held.versionnumber > first.versionnumber);
  assert.notEqual(held.modifiedon, first.modifiedon);

  // Over an existing image no message is sent: only the bytes and the time stamp change.
  assert.deepEqual(await ran(() => column('PUT', 'x_scan', OTHER)), SILENT());
  const replaced = await row();
  assert.notEqual(replaced.x_scan_timestamp, held.x_scan_timestamp);
  const { x_scan_timestamp, x_scan_url } = held;
  assert.deepEqual({ ...replaced, x_scan_timestamp, x_scan_url }, held);
  assert.deepEqual(await bytes('x_scan'), OTHER);
  assert.equal(files().length, 1);

  assert.deepEqual(
    await ran(() => column('PUT', 'x_scan', EMPTY)),
    UPDATED({ x_scan: NO_BYTES, x_scanid: null }, 'x_scan'),
  );
  assert.equal((await row()).x_scanid, null);
  assert.equal(files().length, 0);

  assert.equal((await column('PUT', 'x_scan', PNG)).status, 204);
  const removed = UPDATED({ x_scan: null, x_scanid: null }, 'x_scan');
  assert.deepEqual(await ran(() => column('DELETE', 'x_scan')), removed);
  const empty = await row();
  assert.deepEqual([empty.x_scanid, await bytes('x_scan'), files().length], [null, null, 0]);
  assert.deepEqual(await ran(() => column('DELETE', 'x_scan')), UPDATED({ x_scan: null }, 'x_scan'));
  assert.ok((await row()).versionnumber > empty.versionnumber);
});

test('a chunked upload of a file runs the Update steps with its commit alone', async (t) => {
  const { row, bytes, chunked, ran, files } = await site(t);
  for (const text of ['first', 'second']) {
    let commit;
    const opened = await ran(async () => {
      commit = await chunked(text);
      return { status: 204 };
    });
    assert.deepEqual(opened, SILENT());
    const committed = await ran(commit);
    const { x_doc, x_doc_name } = await row();
    assert.deepEqual(committed, UPDATED({ x_doc }, 'x_doc', 200));
    assert.equal(x_doc_name, 'note.txt');
    assert.equal(String(await bytes('x_doc')), text);
    assert.deepEqual(files(), [x_doc]);
  }
});

test('the row version stays for an ETag and for change tracking when an image replaces another one', async (t) => {
  const { column, row, send } = await site(t);
  let link = null;
  const changed = async () => {
    const route = link ? link.slice(link.indexOf('x_items')) : 'x_items?$select=x_name';
    const answer = await send('GET', route, undefined, link ? {} : { prefer: 'odata.track-changes' });
    const body = await answer.json();
    link = body['@odata.deltaLink'];
    return body.value.length;
  };
  await changed();
  const rename = (etag) => send('PATCH', `x_items(${ID})`, { x_name: 'two' }, { 'if-match': etag });
  const before = (await row())['@odata.etag'];
  assert.equal((await column('PUT', 'x_scan', PNG)).status, 204);
  assert.equal((await rename(before)).status, 412);
  assert.equal(await changed(), 1);
  const held = (await row())['@odata.etag'];
  assert.equal((await column('PUT', 'x_scan', OTHER)).status, 204);
  assert.equal(await changed(), 0);
  assert.equal((await rename(held)).status, 204);
});

test('a Target gives a plug-in the recorded types', async (t) => {
  const { store } = await site(t);
  const target = { x_scan: NO_BYTES, x_scanid: ID, x_doc: ID };
  const entity = recordToSdkEntity(store, 'x_item', target, { allColumns: true, target: true });
  const guid = { $type: 'Guid', value: ID };
  assert.deepEqual(entity.attributes, { x_scan: NO_BYTES, x_scanid: guid, x_doc: guid });
  assert.deepEqual(sdkValueToRecord(entity), target);
});

// @test-kind contract: a request and its steps are one transaction, so a failing step leaves the file, the row and the stored bytes as they were
test('a step that fails leaves the file and the row as they were', async (t) => {
  let failing = null;
  const f = await site(t, {
    onStep: ({ stage }) => {
      if (stage === failing) throw new Error('Contoso refuses');
    },
  });
  const { column, row, bytes, chunked, files } = f;
  const unchanged = async (label, request) => {
    const held = [await row(), await bytes('x_scan'), await bytes('x_doc'), files()];
    for (const stage of [20, 40]) {
      failing = stage;
      const { status } = await request();
      failing = null;
      assert.equal(status, 400, `${label} ${stage}`);
      assert.deepEqual([await row(), await bytes('x_scan'), await bytes('x_doc'), files()], held, `${label} ${stage}`);
    }
  };
  await unchanged('PUT on an empty column', () => column('PUT', 'x_scan', PNG));
  await unchanged('DELETE of an empty column', () => column('DELETE', 'x_scan'));
  const commit = await chunked('first');
  await unchanged('commit', commit);
  // The blocks are still there, so the same commit can be sent again.
  assert.equal((await commit()).status, 200);
  await unchanged('commit over a file', await chunked('second'));
  assert.equal(String(await bytes('x_doc')), 'first');
  assert.equal((await column('PUT', 'x_scan', PNG)).status, 204);
  await unchanged('DELETE', () => column('DELETE', 'x_scan'));
  await unchanged('empty PUT', () => column('PUT', 'x_scan', EMPTY));
  assert.deepEqual(await bytes('x_scan'), PNG);
});

// @test-kind unproven: no recording changes the Target of such an Update; Mirage stores the other columns and keeps the file of the request
test('a step can set another column, and not the file of the request', async (t) => {
  const f = await site(t, {
    onStep: ({ stage, filter, target }) =>
      stage === 20 && !filter
        ? { target: { ...target, x_name: 'step', x_doc: null, ...('x_scanid' in target ? { x_scan: null } : {}) } }
        : undefined,
  });
  const { column, row, bytes, chunked, store } = f;
  assert.equal((await column('PUT', 'x_scan', PNG)).status, 204);
  assert.deepEqual([(await row()).x_name, await bytes('x_scan')], ['step', PNG]);
  assert.equal((await (await chunked('first'))()).status, 200);
  assert.equal(String(await bytes('x_doc')), 'first');
  assert.deepEqual(await bytes('x_scan'), PNG);
  assert.equal(Object.hasOwn(store.tableRows('x_item')[0], 'x_scanid'), false);
});

// @test-kind unproven: not recorded, so these requests run no steps, as before: a thumbnail-only image column, and the PUT and DELETE of a file column
test('the requests that were not recorded run no Update steps', async (t) => {
  const { column, ran } = await site(t);
  for (const [method, name, body] of [
    ['PUT', 'x_photo', PNG],
    ['PUT', 'x_photo', OTHER],
    ['DELETE', 'x_photo'],
  ])
    assert.deepEqual(await ran(() => column(method, name, body)), SILENT(), `${method} ${name}`);
});
