// @test-kind contract: an exported state is one file that holds everything another runtime needs, and a reset or import that fails loses nothing (mirage/docs/state-storage.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { DataStore } from '../lib/data.mjs';
import { measuredChunks } from '../lib/json-response.mjs';
import { ProviderError } from '../lib/storage-provider.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { b64, routingApi, WIDGET } from './storage-routing-fixture.mjs';

const G = (n) => `75000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const CLIENT = G(1),
  ITEM = G(2),
  NOTE = G(3),
  EMAIL = G(4),
  ATTACHMENT = G(5),
  DELETED = G(6);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7, 7, 7]);
const FILE = Buffer.alloc(300_000, 'invented file bytes ');
const BODY = b64('invented note body '.repeat(4000)),
  ATTACHED = b64('invented attachment');
const SOURCE = {
  'website.yml': `adx_websiteid: ${G(7)}\nadx_name: Invented site`,
  'home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /',
};
const mapping = {
  logicalName: 'x_item',
  entitySet: 'x_items',
  idColumn: 'x_itemid',
  nameColumn: 'x_name',
  relationships: {},
  fields: {
    x_name: { dataverseType: 'nvarchar' },
    x_doc: { dataverseType: 'file', MaxSizeInKB: 32768 },
    x_photo: { dataverseType: 'image', canStoreFullImage: true },
  },
};

/** A portal runtime with the Dataverse API and its files on disk. */
async function runtime(t, { dataverse = true } = {}) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'state-export-bytes-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const sourceDir = path.join(root, 'site');
  await fs.mkdir(sourceDir);
  for (const [name, body] of Object.entries(SOURCE)) await fs.writeFile(path.join(sourceDir, name), body);
  const app = await createSimulator({
    sourceDir,
    projectRoot: root,
    port: 0,
    watch: false,
    stateFile: path.join(root, 'state', 'state.json'),
    ...(dataverse ? { dataverse: { enabled: true, tls: false, tds: { enabled: false } } } : {}),
    initial: { mappings: { x_item: mapping }, tables: { x_item: [] } },
  });
  ownedFixture(t).add(() => app.close());
  const admin = async (method, route, body) => {
    const response = await fetch(`${app.adminOrigin}/_sim/api${route}`, {
      method,
      headers: { 'x-sim-csrf': app.csrf, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
    return { status: response.status, text: await response.text() };
  };
  if (!dataverse) return { app, admin };
  const registered = await admin('POST', '/dataverse/applications', {
    appId: CLIENT,
    displayName: 'Invented client',
    roles: ['System Administrator'],
  });
  assert.equal(registered.status, 201, registered.text);
  let secret = JSON.parse(registered.text).secret;
  const signIn = async () => {
    const response = await fetch(`${app.dataverse.authority}/oauth2/v2.0/token`, {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: CLIENT,
        client_secret: secret,
        scope: `${app.dataverse.origin}/.default`,
      }),
    });
    assert.equal(response.status, 200);
    return (await response.json()).access_token;
  };
  let token = await signIn();
  const call = async (method, suffix, body, headers = {}) => {
    const raw = Buffer.isBuffer(body);
    const response = await fetch(`${app.dataverse.origin}/api/data/v9.2/${suffix}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined && !raw ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      ...(body === undefined ? {} : { body: raw ? body : JSON.stringify(body) }),
    });
    const bytes = Buffer.from(await response.arrayBuffer());
    return { status: response.status, bytes, json: () => JSON.parse(bytes.toString()) };
  };
  const diagnostics = async () =>
    JSON.parse((await admin('GET', '/diagnostics')).text).diagnostics?.map(({ code }) => code) ?? [];
  // An import replaces the registrations with the ones of the file, which hold no secret.
  const registerAgain = async () => {
    const answer = await admin('POST', `/dataverse/applications/${CLIENT}/secrets`, {});
    if (answer.status < 300) secret = JSON.parse(answer.text).secret;
    token = await signIn();
  };
  return { app, admin, call, diagnostics, registerAgain, root };
}

async function fill({ call }) {
  const done = async (...request) => {
    const answer = await call(...request);
    assert.ok(answer.status < 300, `${request[1]}: ${answer.status} ${answer.bytes}`);
  };
  await done('POST', 'x_items', { x_itemid: ITEM, x_name: 'one' });
  await done('PATCH', `x_items(${ITEM})/x_doc`, FILE, {
    'content-type': 'application/octet-stream',
    'x-ms-file-name': 'invented.bin',
  });
  await done('PATCH', `x_items(${ITEM})`, { x_photo: PNG.toString('base64') });
  await done('POST', 'annotations', {
    annotationid: NOTE,
    subject: 'kept',
    filename: 'note.txt',
    mimetype: 'text/plain',
    documentbody: BODY,
  });
  await done('POST', 'emails', { activityid: EMAIL, subject: 'carrier' });
  await done('POST', 'activitymimeattachments', {
    activitymimeattachmentid: ATTACHMENT,
    filename: 'attached.txt',
    mimetype: 'text/plain',
    body: ATTACHED,
    objecttypecode: 'email',
    'objectid_activitypointer@odata.bind': `/activitypointers(${EMAIL})`,
  });
}
/** What a client reads back of everything fill() wrote. */
async function contents({ call }) {
  const bytes = async (suffix) => {
    const answer = await call('GET', suffix);
    return answer.status === 200 ? answer.bytes.toString('base64') : answer.status;
  };
  const column = async (suffix, name) => (await call('GET', `${suffix}?$select=${name}`)).json()[name];
  return {
    file: await bytes(`x_items(${ITEM})/x_doc/$value`),
    image: await bytes(`x_items(${ITEM})/x_photo/$value?size=full`),
    note: await column(`annotations(${NOTE})`, 'documentbody'),
    attachment: await column(`activitymimeattachments(${ATTACHMENT})`, 'body'),
  };
}
const FILLED = { file: b64(FILE), image: b64(PNG), note: BODY, attachment: ATTACHED };

test('file, image, note and attachment bytes come back from an export: after a reset, and in another runtime', async (t) => {
  const first = await runtime(t);
  await fill(first);
  assert.deepEqual(await contents(first), FILLED);
  const exported = await first.admin('GET', '/state/export');
  assert.equal(exported.status, 200);
  const state = JSON.parse(exported.text);
  assert.equal(state.tables.annotation[0].documentbody, BODY);
  assert.equal(exported.text.includes('__blobkey'), false);

  assert.equal((await first.admin('POST', '/reset?summary=1')).status, 200);
  assert.equal((await first.call('GET', `annotations(${NOTE})`)).status >= 400, true);
  const imported = await first.admin('POST', '/state/import', exported.text);
  assert.equal(imported.status, 200, imported.text);
  assert.equal('missingObjects' in JSON.parse(imported.text), false);
  await first.registerAgain();
  assert.deepEqual(await contents(first), FILLED);
  assert.deepEqual(
    JSON.parse((await first.admin('GET', '/state/export')).text).tables.annotation,
    state.tables.annotation,
  );

  const second = await runtime(t);
  const moved = await second.admin('POST', '/state/import', exported.text);
  assert.equal(moved.status, 200, moved.text);
  await second.registerAgain();
  assert.deepEqual(await contents(second), FILLED);
});

test('a reset or an import that cannot be saved keeps every byte of the state it would have replaced', async (t) => {
  const current = await runtime(t);
  await fill(current);
  const exported = JSON.parse((await current.admin('GET', '/state/export')).text);
  const other = structuredClone(exported);
  other.tables.annotation[0].documentbody = b64('another body');
  const empty = structuredClone(exported);
  empty.tables.annotation = [];
  empty.dataverse.files = {};
  for (const [route, body] of [
    ['/reset?summary=1', undefined],
    ['/state/import', other],
    ['/state/import', empty],
  ]) {
    const save = t.mock.method(DataStore.prototype, 'save', async () => {
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    });
    assert.equal((await current.admin('POST', route, body)).status, 500);
    save.mock.restore();
    assert.deepEqual(await contents(current), FILLED, `after a failed ${route}`);
  }
  assert.equal((await current.admin('POST', '/state/import', other)).status, 200);
  await current.registerAgain();
  assert.equal((await contents(current)).note, b64('another body'));
});

test('an export without the bytes, as earlier releases made it, imports and says how many are missing', async (t) => {
  const first = await runtime(t);
  await fill(first);
  const keysOnly = JSON.stringify(first.app.store.snapshot());
  const back = await first.admin('POST', '/state/import', keysOnly);
  assert.equal(back.status, 200, back.text);
  assert.equal('missingObjects' in JSON.parse(back.text), false, 'the runtime that made it still has the objects');
  const second = await runtime(t);
  const imported = await second.admin('POST', '/state/import', keysOnly);
  assert.equal(imported.status, 200, imported.text);
  assert.equal(JSON.parse(imported.text).missingObjects, 4);
  assert.ok((await second.diagnostics()).includes('STORAGE_OBJECTS_MISSING'));
  const portalOnly = await runtime(t, { dataverse: false });
  const there = await portalOnly.admin('POST', '/state/import', keysOnly);
  assert.equal(there.status, 200, there.text);
  assert.equal(JSON.parse(there.text).missingObjects, 4, 'a runtime without the Dataverse API counts them too');
  // Such a state still exports: the bodies stay keys.
  const again = await second.admin('GET', '/state/export');
  assert.equal(again.status, 200);
  assert.match(JSON.parse(again.text).tables.annotation[0].__blobkey, new RegExp(`^annotations/${NOTE}/`));
});

test('a state put back while the files of the state before it are being deleted keeps its file bytes', async (t) => {
  const h = await routingApi(t);
  const upload = { 'content-type': 'application/octet-stream', 'x-ms-file-name': 'w.bin' };
  assert.equal((await h.call('PATCH', `fx_widgets(${WIDGET})/fx_doc`, FILE, upload)).status, 204);
  await h.settle();
  const exported = JSON.parse(await exportOf(h));
  const replace = (rows, files) =>
    h.store.transact(
      async () => {
        h.store.state.tables.fx_widget = rows;
        h.store.state.dataverse.files = files;
        await h.server.organization.seedAgain();
      },
      { isolated: true, cloneResult: false },
    );
  let open;
  const gate = new Promise((resolve) => {
    open = resolve;
  });
  let deletions = 0;
  for (const name of ['delete', 'deleteMany']) {
    const remove = h.provider[name].bind(h.provider);
    t.mock.method(h.provider, name, async (...args) => {
      deletions += 1;
      await gate;
      return remove(...args);
    });
  }
  await replace([], {});
  await replace(exported.tables.fx_widget, exported.dataverse.files);
  assert.ok(deletions > 0, 'the deletion of the first replacement is still waiting');
  open();
  await h.settle();
  const read = await h.call('GET', `fx_widgets(${WIDGET})/fx_doc/$value`);
  assert.equal(read.status, 200);
  assert.ok(read.buffer.equals(FILE));
});

const exportOf = (h, consume) =>
  h.store.exportState(
    consume ??
      (async (chunks) => {
        let text = '';
        for await (const chunk of chunks) text += chunk;
        return text;
      }),
    { external: h.api.storageRouting.openExport },
  );

test('a deleted note in the recycle bin keeps its body through an export', async (t) => {
  const first = await routingApi(t);
  first.store.state.tables.recyclebinconfig = [{ name: 'annotation', statecode: 0, isreadyforrecyclebin: true }];
  const note = { annotationid: DELETED, subject: 'deleted', filename: 'n.txt', documentbody: BODY };
  assert.equal((await first.call('POST', 'annotations', note)).status, 204);
  assert.equal((await first.call('DELETE', `annotations(${DELETED})`)).status, 204);
  await first.settle();
  assert.equal(first.store.tableRows('deleteditemreference').length, 1);
  const state = JSON.parse(await exportOf(first));
  const snapshot = Object.values(state.dataverse.files).find(({ entity }) => entity === 'deleteditemreference');
  assert.equal(Buffer.from(snapshot.data, 'base64').toString().includes(BODY), true);
  assert.equal(Buffer.from(snapshot.data, 'base64').length, snapshot.size);

  const second = await routingApi(t, { state });
  const restored = await second.call('POST', 'Restore', {
    Target: { '@odata.type': 'Microsoft.Dynamics.CRM.annotation', annotationid: DELETED },
  });
  assert.equal(restored.status, 200, JSON.stringify(restored.json));
  await second.settle();
  assert.equal((await second.call('GET', `annotations(${DELETED})?$select=documentbody`)).json.documentbody, BODY);
});

test('an export holds the bytes of its start while notes and files are changed and deleted', async (t) => {
  const h = await routingApi(t);
  const note = (id) => ({ annotationid: id, subject: 'note', filename: 'n.txt', documentbody: b64(`body of ${id}`) });
  const ids = [11, 12, 13].map(G);
  for (const id of ids) assert.equal((await h.call('POST', 'annotations', note(id))).status, 204);
  assert.equal(
    (
      await h.call('PATCH', `fx_widgets(${WIDGET})/fx_doc`, FILE, {
        'content-type': 'application/octet-stream',
        'x-ms-file-name': 'w.bin',
      })
    ).status,
    204,
  );
  const text = await exportOf(h, async (chunks) => {
    const iterator = chunks[Symbol.asyncIterator]();
    let out = (await iterator.next()).value;
    assert.equal((await h.call('PATCH', `annotations(${ids[0]})`, { documentbody: b64('changed') })).status, 204);
    assert.equal((await h.call('DELETE', `annotations(${ids[1]})`)).status, 204);
    assert.equal((await h.call('DELETE', `fx_widgets(${WIDGET})/fx_doc`)).status, 204);
    await h.settle();
    for (let next = await iterator.next(); !next.done; next = await iterator.next()) out += next.value;
    return out;
  });
  const state = JSON.parse(text);
  assert.deepEqual(
    state.tables.annotation.map((row) => [row.annotationid, row.documentbody]),
    ids.map((id) => [id, b64(`body of ${id}`)]),
  );
  assert.equal(Object.values(state.dataverse.files)[0].data, b64(FILE));
  // What the export kept goes once it has ended.
  await h.settle();
  assert.deepEqual((await h.blobKeys()).sort(), [`annotations/${ids[0]}/2`, `annotations/${ids[2]}/1`]);
});

test('a body that its storage lost stays missing in the export, which goes on', async (t) => {
  const h = await routingApi(t);
  for (const id of [G(21), G(22)])
    assert.equal(
      (await h.call('POST', 'annotations', { annotationid: id, filename: 'n.txt', documentbody: b64(id) })).status,
      204,
    );
  await h.provider.delete(`annotations/${G(21)}/1`);
  const { annotation } = JSON.parse(await exportOf(h)).tables;
  assert.deepEqual(
    annotation.map(({ documentbody, __blobkey }) => [documentbody, __blobkey]),
    [
      [null, `annotations/${G(21)}/1`],
      [b64(G(22)), undefined],
    ],
  );
  assert.ok(h.diagnostics.some(({ code }) => code === 'STORAGE_OBJECT_MISSING'));
});

test('a file that no import could take stays a key in the export, which says so', async (t) => {
  const h = await routingApi(t);
  const upload = await h.call('PATCH', `fx_widgets(${WIDGET})/fx_doc`, FILE, {
    'content-type': 'application/octet-stream',
    'x-ms-file-name': 'w.bin',
  });
  assert.equal(upload.status, 204);
  const [entry] = Object.values(h.store.state.dataverse.files);
  const exportedFile = async () => Object.values(JSON.parse(await exportOf(h)).dataverse.files)[0];
  entry.size = 192 * 1024 * 1024;
  assert.equal((await exportedFile()).data, b64(FILE));
  entry.size += 1;
  const { key, data } = await exportedFile();
  assert.deepEqual({ key, data }, { key: entry.key, data: undefined });
  const [found] = h.diagnostics.filter(({ code }) => code === 'STATE_EXPORT_TOO_LARGE');
  assert.match(found.message, /leaves out the 193 MiB of fx_widget .* fx_doc: .*copyState/);
});

test('an export fails as a whole when its storage does not answer, and the store takes writes again', async (t) => {
  const h = await routingApi(t);
  const note = { annotationid: G(31), filename: 'n.txt', documentbody: BODY };
  assert.equal((await h.call('POST', 'annotations', note)).status, 204);
  const get = t.mock.method(h.provider, 'get', async () => {
    throw new ProviderError('Unavailable', 'Invented outage.');
  });
  await assert.rejects(exportOf(h), { code: 'Unavailable' });
  get.mock.restore();
  assert.equal((await h.call('DELETE', `annotations(${G(31)})`)).status, 204);
  await h.settle();
  assert.deepEqual(await h.blobKeys(), []);
});

test('an import above the size limit is refused and says how to copy a large state', async (t) => {
  const { app } = await runtime(t);
  const answer = await new Promise((resolve, reject) => {
    const request = http.request(`${app.adminOrigin}/_sim/api/state/import`, {
      method: 'POST',
      headers: { 'x-sim-csrf': app.csrf, 'content-type': 'application/json' },
    });
    const piece = Buffer.alloc(1024 * 1024, ' ');
    let sent = 0,
      answered = false;
    const send = () => {
      while (!answered && sent < 257) {
        sent += 1;
        if (!request.write(piece)) return void request.once('drain', send);
      }
      if (!answered) request.end();
    };
    request.on('response', async (response) => {
      answered = true;
      let text = '';
      for await (const chunk of response) text += chunk;
      resolve({ status: response.statusCode, text });
      request.destroy();
    });
    request.on('error', (error) => answered || reject(error));
    send();
  });
  assert.equal(answer.status, 413, answer.text);
  assert.match(JSON.parse(answer.text).error.message, /exceeds 256 MiB\. .*copyState/);
});

test('the size of an answer is known once its last piece was taken', async () => {
  const sizes = [];
  const done = (bytes) => sizes.push(bytes);
  assert.deepEqual([...measuredChunks(['a', '\u20ac'], done)], ['a', '\u20ac']);
  const pieces = [];
  for await (const piece of measuredChunks(
    (async function* () {
      yield 'one';
      yield Buffer.from('two');
    })(),
    done,
  ))
    pieces.push(String(piece));
  assert.deepEqual(pieces, ['one', 'two']);
  assert.deepEqual(sizes, [4, 6]);
});
