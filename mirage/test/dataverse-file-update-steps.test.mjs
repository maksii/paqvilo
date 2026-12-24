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
const COLUMNS = ['x_scan', 'x_photo', 'x_doc', 'x_name'];

/** One row with Update steps at both stages: one without filtering attributes and one for each column. */
async function site(t, { onStep = () => undefined, stages = [20, 40] } = {}) {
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
  for (const stage of stages)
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
      handlers.set(id, ({ target, reject }) => {
        const shown = Object.fromEntries(Object.entries(target).filter(([name]) => !STAMPS.includes(name)));
        seen.push([stage, filter, shown]);
        return onStep({ stage, filter, target, reject });
      });
    }
  const items = pluginCatalogue({ plugins: { steps }, handlers });
  const findings = [];
  const diagnostic = (finding) => findings.push(finding);
  const backend = await createOrganizationBackend({ store: f.store, items: () => items, handlers, diagnostic });
  ownedFixture(t).add(() => backend.close());
  const frames = [];
  f.store.addCommittedEvents((committed) => {
    events.push(...committed.map(({ operation }) => operation));
    frames.push(...committed.map(({ frame }) => frame));
  });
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
    frames.length = 0;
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
    frames,
    findings,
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

test('a single request to a file column runs the Update steps under the message of the platform', async (t) => {
  const { send, row, bytes, ran, frames, files } = await site(t);
  const upload = (method, text) => () =>
    send(method, `x_items(${ID})/x_doc`, Buffer.from(text), { 'x-ms-file-name': `${text}.txt` });
  const remove = () => send('DELETE', `x_items(${ID})/x_doc`);
  // The parent message and the depth of each Update; all of them share one correlation id.
  const under = (message, count) => {
    assert.deepEqual(
      frames.map((frame) => [frame.delegatedParentContext.values.MessageName, frame.operationDepth]),
      Array.from({ length: count }, () => [message, 1]),
    );
    assert.equal(new Set(frames.map(({ correlationId }) => correlationId)).size, 1);
  };
  for (const method of ['PUT', 'PATCH']) {
    const empty = await row();
    const added = await ran(upload(method, 'first'));
    const held = await row();
    assert.deepEqual(added, UPDATED({ x_doc: held.x_doc }, 'x_doc'), method);
    under('CommitFileBlocksUpload', 1);
    assert.ok(held.versionnumber > empty.versionnumber);
    if (method === 'PUT') assert.notEqual(held.modifiedon, empty.modifiedon);

    // Over another file the column is emptied first, so the step filtered on the column runs twice.
    const replaced = await ran(upload(method, 'second'));
    const next = await row();
    assert.notEqual(next.x_doc, held.x_doc);
    assert.deepEqual(replaced, {
      status: 204,
      seen: [...both({ x_doc: null }, 'x_doc'), ...both({ x_doc: next.x_doc }, 'x_doc')],
      events: ['update', 'update'],
    });
    under('CommitFileBlocksUpload', 2);
    assert.ok(next.versionnumber > held.versionnumber);
    assert.deepEqual([next.x_doc_name, String(await bytes('x_doc'))], ['second.txt', 'second']);
    assert.deepEqual(files(), [next.x_doc]);

    assert.deepEqual(await ran(remove), UPDATED({ x_doc: null }, 'x_doc'));
    under('DeleteFile', 1);
    const removed = await row();
    assert.deepEqual([removed.x_doc, removed.x_doc_name, files().length], [null, null, 0]);
    assert.ok(removed.versionnumber > next.versionnumber);
    // An empty file column sends no message, unlike an empty image column.
    assert.deepEqual(await ran(remove), SILENT());
    assert.deepEqual(await row(), removed);
  }
});

test('an image column that keeps the thumbnail only runs the same Update steps', async (t) => {
  const { column, row, ran, files } = await site(t);
  const first = await row();
  const added = await ran(() => column('PUT', 'x_photo', PNG));
  const held = await row();
  assert.ok(held.x_photoid);
  assert.deepEqual(added, UPDATED({ x_photoid: held.x_photoid }));
  assert.ok(held.versionnumber > first.versionnumber);
  assert.notEqual(held.modifiedon, first.modifiedon);

  assert.deepEqual(await ran(() => column('PUT', 'x_photo', OTHER)), SILENT());
  const { versionnumber, modifiedon, x_photoid } = await row();
  assert.deepEqual([versionnumber, modifiedon, x_photoid], [held.versionnumber, held.modifiedon, held.x_photoid]);

  const removed = UPDATED({ x_photo: null, x_photoid: null }, 'x_photo');
  assert.deepEqual(await ran(() => column('DELETE', 'x_photo')), removed);
  const empty = await row();
  assert.deepEqual([empty.x_photoid, files().length], [null, 0]);
  assert.ok(empty.versionnumber > held.versionnumber);
  assert.deepEqual(await ran(() => column('DELETE', 'x_photo')), UPDATED({ x_photo: null }, 'x_photo'));
  assert.ok((await row()).versionnumber > empty.versionnumber);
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

/** The requests of a file column whose refusal was recorded; the first one is sent to an empty column. */
const FILE_REQUESTS = ({ send }) => {
  const upload = (name) => () => send('PUT', `x_items(${ID})/x_doc`, Buffer.from(name), { 'x-ms-file-name': name });
  return {
    empty: upload('first.txt'),
    over: upload('second.txt'),
    remove: () => send('DELETE', `x_items(${ID})/x_doc`),
  };
};
const REFUSED = 'Contoso takes no such file';

test('a step at PreOperation or PostOperation refuses a file with its text, and the old file stays', async (t) => {
  let refusing = null;
  const f = await site(t, {
    onStep: ({ stage, filter, reject }) => {
      if (stage === refusing && filter === 'x_doc') reject(REFUSED);
    },
  });
  const { row, bytes, files, ran } = f;
  const requests = FILE_REQUESTS(f);
  const refused = async (label, request, target) => {
    const held = [await row(), await bytes('x_doc'), files()];
    for (const stage of [20, 40]) {
      refusing = stage;
      let body;
      const { status, seen, events } = await ran(async () => {
        const answer = await request();
        body = await answer.json();
        return answer;
      });
      refusing = null;
      assert.deepEqual([status, body.error.code, body.error.message], [400, '0x80040265', REFUSED], label);
      assert.deepEqual(events, [], label);
      // Over a file, the first Update fails: no step sees the new file.
      const [last, , shown] = seen.at(-1);
      assert.equal(last, stage, label);
      if (target) assert.deepEqual(shown, target, label);
      assert.deepEqual([await row(), await bytes('x_doc'), files()], held, label);
    }
  };
  await refused('PUT, empty column', requests.empty);
  assert.equal((await requests.empty()).status, 204);
  await refused('PUT over a file', requests.over, { x_doc: null });
  await refused('DELETE', requests.remove, { x_doc: null });
});

test('a step at PreValidation never runs for a request to a file column', async (t) => {
  const f = await site(t, {
    stages: [10],
    onStep: ({ reject }) => reject(REFUSED),
  });
  const { send, bytes, ran, findings } = f;
  const requests = FILE_REQUESTS(f);
  assert.deepEqual(await ran(requests.empty), { status: 204, seen: [], events: ['update'] });
  assert.deepEqual(await ran(requests.over), { status: 204, seen: [], events: ['update', 'update'] });
  assert.equal(String(await bytes('x_doc')), 'second.txt');
  assert.deepEqual(await ran(requests.remove), { status: 204, seen: [], events: ['update'] });
  assert.equal(await bytes('x_doc'), null);
  // It does run for another column.
  assert.equal((await send('PATCH', `x_items(${ID})`, { x_name: 'two' })).status, 400);
  // The local finding names the step that is filtered on the column, once.
  const reported = findings.filter(({ code }) => code === 'PLUGIN_STEP_FILE_COLUMN_NOT_RUN');
  assert.deepEqual(
    reported.map(({ entity, column, severity }) => [entity, column, severity]),
    [['x_item', 'x_doc', 'warning']],
  );
});

// @test-kind unproven: a refusal of the second Update alone was not recorded; Mirage rolls back both, as one transaction
test('a step that refuses only the second Update of a replaced file restores the old file', async (t) => {
  let refusing = null;
  const f = await site(t, {
    onStep: ({ stage, filter, target, reject }) => {
      if (stage === refusing && filter === 'x_doc' && target.x_doc) reject(REFUSED);
    },
  });
  const { row, bytes, files, ran } = f;
  const { empty, over } = FILE_REQUESTS(f);
  assert.equal((await empty()).status, 204);
  const held = [await row(), files()];
  for (const stage of [20, 40]) {
    refusing = stage;
    const { status, seen, events } = await ran(over);
    refusing = null;
    assert.deepEqual([status, events], [400, []], `stage ${stage}`);
    assert.ok(seen.some(([, , target]) => target.x_doc === null));
    assert.deepEqual([await row(), files()], held, `stage ${stage}`);
    assert.equal(String(await bytes('x_doc')), 'first.txt');
  }
  assert.equal((await over()).status, 204);
  assert.equal(String(await bytes('x_doc')), 'second.txt');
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
  const upload = () => f.send('PUT', `x_items(${ID})/x_doc`, Buffer.from('third'), { 'x-ms-file-name': 'third.txt' });
  await unchanged('PUT over a file', upload);
  await unchanged('DELETE of a file', () => column('DELETE', 'x_doc'));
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

// @test-kind contract: the message of an upload is the parent of that request alone, also when several wait for one transaction
test('two uploads at once keep their message to themselves', async (t) => {
  const { store, send, row, ran, frames } = await site(t);
  const other = '20000000-0000-4000-8000-000000000002';
  assert.equal((await send('POST', 'x_items', { x_itemid: other, x_name: 'two' })).status, 204);
  const parents = () => frames.map(({ delegatedParentContext: parent }) => parent?.values.MessageName ?? null);
  const rename = (x_name) => () => send('PATCH', `x_items(${ID})`, { x_name });
  let open;
  const gate = new Promise((resolve) => (open = resolve));
  let entered;
  const inside = new Promise((resolve) => (entered = resolve));
  const busy = store.transact(async () => {
    entered();
    await gate;
  });
  await inside;
  const waiting = await ran(async () => {
    // Both uploads have named their message when each has asked for its transaction.
    let asked = 0;
    const both = new Promise((resolve) => {
      const { transact } = store;
      t.mock.method(store, 'transact', function (...args) {
        asked += 1;
        if (asked === 2) resolve();
        return transact.apply(this, args);
      });
    });
    const uploads = [ID, other].map((id) => send('PUT', `x_items(${id})/x_scan`, PNG));
    await both;
    open();
    await busy;
    return { status: (await Promise.all(uploads)).map(({ status }) => status) };
  });
  t.mock.restoreAll();
  assert.deepEqual(waiting.status, [204, 204]);
  assert.deepEqual(parents(), ['CommitFileBlocksUpload', 'CommitFileBlocksUpload']);
  assert.equal(new Set(frames.map(({ correlationId }) => correlationId)).size, 2);
  assert.equal(store.pluginMainOperation ?? null, null);
  const correlations = new Set(frames.map(({ correlationId }) => correlationId));
  for (const name of ['later', 'last']) {
    assert.equal((await ran(rename(name))).status, 204);
    assert.deepEqual(parents(), [null]);
    assert.equal(correlations.has(frames[0].correlationId), false);
    correlations.add(frames[0].correlationId);
  }
  assert.equal((await row()).x_name, 'last');
});
