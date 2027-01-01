// @test-kind contract: Paqvilo's trusted JavaScript plug-in handler file operations (service.uploadFile, downloadFile, deleteFile) over the native file store
// A pluginSteps handler of a synchronous PostOperation Create step writes the row's file and image columns.
import test from 'node:test';
import assert from 'node:assert/strict';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';
import { closeSyncIoBridge } from '../lib/sync-io-bridge.mjs';
import { durableState } from '../lib/state-delta.mjs';
import { readStateFile } from '../lib/state-storage.mjs';
import { signInHeaders } from '../testing/session.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { assemblyXml, pluginId, stepXml, packSiteSimulator } from './plugin-fixture.mjs';

const CONTACT = 'c0c00000-0000-4000-8000-000000000001';
const READER = 'c0c00000-0000-4000-8000-0000000000a1';
const OUTSIDER = 'c0c00000-0000-4000-8000-000000000002';
const STORED = 'c0c00000-0000-4000-8000-000000000003';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7, 7, 7]);
const DOCUMENT = 'contoso_document';

const MEMORY = pathToFileURL(path.join(import.meta.dirname, '../lib/storage-memory.mjs')).href;
// A storage provider as a project may write one: the required asynchronous operations only.
const ASYNCHRONOUS = {
  storage: { plain: { kind: 'pack:contoso-files/plain' } },
  routes: { dataverseFiles: 'plain' },
};

/** `handler` is the Create step's handler; `providers` are the simulator's storage providers. */
async function site(t, handler, { providers, mode = 0, message = 'Create', persistence } = {}) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'handler-files-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  const hook = `paqvilo.test.handler-files.${path.basename(dir)}`;
  globalThis[Symbol.for(hook)] = handler;
  t.after(() => delete globalThis[Symbol.for(hook)]);
  const setting = (n, name, value) =>
    `adx_sitesettingid: setting-${n}\nadx_name: Webapi/contoso_report/${name}\nadx_value: "${value}"`;
  const files = {
    'portal/website.yml': 'adx_websiteid: contoso-site\nadx_name: Contoso reports',
    'portal/Editor.webrole.yml': 'adx_webroleid: editor-role\nadx_name: Editor',
    'portal/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
    'portal/Home.webpage.copy.html': '<p>Contoso reports</p>',
    'portal/Webapi-enabled.sitesetting.yml': setting(1, 'enabled', 'true'),
    'portal/Webapi-fields.sitesetting.yml': setting(
      2,
      'fields',
      'contoso_reportid,contoso_name,contoso_document,contoso_document_name',
    ),
    'solution/Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>ContosoReports</UniqueName></SolutionManifest></ImportExportXml>',
    'solution/PluginAssemblies/Invented.WidgetRules/Invented.WidgetRules.xml': assemblyXml,
    [`solution/SdkMessageProcessingSteps/${pluginId(3)}.xml`]: stepXml(3, {
      message,
      entity: 'contoso_report',
      stage: 40,
      mode,
    }),
    'pack.mjs': `import { createMemoryStorage } from '${MEMORY}';
export default { id: 'contoso-files', name: 'Contoso files', description: 'Handler files', matches: () => true,
  storageProviders: { plain: ({ id }) => ({ ...createMemoryStorage({ id }), readSync: undefined }) },
  presets: () => ({}), pluginSteps: { '${pluginId(3)}': (context) => globalThis[Symbol.for('${hook}')](context) } };\n`,
  };
  const app = await packSiteSimulator(dir, files, 'contoso-files', {
    port: 0,
    dataverse: {
      enabled: true,
      port: 0,
      asyncStartDelayMs: 0,
      users: [{ objectId: READER, domainname: 'basic@example.test', fullname: 'Basic Contoso', roles: ['Basic User'] }],
    },
    ...(providers ? { providers } : {}),
    // The test of what a save leaves reads the state file; the other simulators keep their state in memory.
    ...(persistence ? { persistence, stateFile: path.join(dir, 'state.json') } : {}),
    initial: {
      version: 1,
      mappings: {
        contoso_report: {
          entitySet: 'contoso_reports',
          idColumn: 'contoso_reportid',
          nameColumn: 'contoso_name',
          ownership: 'UserOwned',
          fields: {
            contoso_name: { dataverseType: 'nvarchar' },
            contoso_document: { dataverseType: 'file', MaxSizeInKB: 1 },
            contoso_document_name: { dataverseType: 'nvarchar' },
            contoso_sealed: { dataverseType: 'file', columnMetadata: { isSecured: true } },
            contoso_photo: { dataverseType: 'image', canStoreFullImage: true },
          },
        },
        contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' },
        systemuser: { entitySet: 'systemusers', idColumn: 'systemuserid', nameColumn: 'fullname' },
      },
      tables: {
        contoso_report: [{ contoso_reportid: STORED, contoso_name: 'Stored' }],
        contact: [{ contactid: CONTACT, fullname: 'Ada Contoso' }],
        systemuser: [{ systemuserid: OUTSIDER, fullname: 'Roleless Contoso', isdisabled: false }],
      },
      permissions: [
        {
          id: 'reports',
          entity: 'contoso_report',
          scope: 'global',
          operations: ['read', 'create', 'update', 'delete'],
          roles: ['Editor'],
        },
      ],
      settings: { permissionMode: 'enforce' },
      simulator: {
        mode: 'local',
        pageMode: 'local',
        identity: { roles: [] },
        live: {},
        endpoints: [],
        platformOverrides: { BlockedAttachments: 'exe' },
      },
    },
  });
  ownedFixture(t).add(() => app.close());
  const call = (method, suffix, body, headers = {}) =>
    fetch(`${app.url}/_api/${suffix}`, {
      method,
      headers: {
        ...signInHeaders(app, CONTACT, { roles: ['Editor'] }),
        __RequestVerificationToken: app.csrf,
        'content-type': 'application/json',
        ...headers,
      },
      body: Buffer.isBuffer(body) || body === undefined ? body : JSON.stringify(body),
    });
  const create = (name = 'Quarterly') => call('POST', 'contoso_reports', { contoso_name: name });
  const reports = () => app.store.tableRows('contoso_report');
  const report = (name = 'Quarterly') => reports().find((row) => row.contoso_name === name);
  const entries = () => Object.values(app.store.state.dataverse?.files ?? {});
  return { app, dir, call, create, report, entries };
}

const idOf = ({ target }) => target.contoso_reportid;
const upload = (context, name = 'report.txt', bytes = Buffer.from('hello'), options = { contentType: 'text/plain' }) =>
  context.service.uploadFile('contoso_report', idOf(context), DOCUMENT, name, bytes, options);

for (const [label, providers] of [
  ['the default storage', undefined],
  ['a provider without a synchronous read', ASYNCHRONOUS],
])
  test(`a handler uploads a file that FetchXML names and the Web API downloads, with ${label}`, async (t) => {
    const seen = [];
    const { app, call, create, report, entries } = await site(t, (context) => void seen.push(upload(context)), {
      providers,
    });
    const created = await create();
    assert.equal(created.status, 204, await created.text());
    assert.deepEqual(seen, [undefined]);
    const id = report().contoso_reportid;
    const fetchXml = `<fetch><entity name="contoso_report"><attribute name="contoso_document_name"/><filter><condition attribute="contoso_reportid" operator="eq" value="${id}"/></filter></entity></fetch>`;
    const listed = await call('GET', `contoso_reports?fetchXml=${encodeURIComponent(fetchXml)}`);
    assert.equal((await listed.json()).value[0].contoso_document_name, 'report.txt');
    const download = async () => {
      const response = await call('GET', `contoso_reports(${id})/contoso_document/$value`);
      return [response.status, await response.text()];
    };
    assert.deepEqual(await download(), [200, 'hello']);
    // Once the transaction has committed the bytes leave the state for the storage provider.
    await app.store.recordPipeline.organizationApi.storageRouting.settle();
    const [entry] = entries();
    assert.equal(entry.data, undefined);
    assert.match(entry.key, /^files\//);
    assert.deepEqual(await download(), [200, 'hello']);
  });

test('a handler reads and deletes a file the Web API uploaded', async (t) => {
  const seen = [];
  const { call, create, report, entries } = await site(t, ({ service }) => {
    seen.push(service.downloadFile('contoso_report', STORED, DOCUMENT));
    service.deleteFile('contoso_report', STORED, DOCUMENT);
    seen.push(service.downloadFile('contoso_report', STORED, DOCUMENT));
    service.deleteFile('contoso_report', STORED, DOCUMENT);
  });
  const uploaded = await call('PATCH', `contoso_reports(${STORED})/${DOCUMENT}`, Buffer.from('from the page'), {
    'content-type': 'application/octet-stream',
    'x-ms-file-name': 'page.txt',
  });
  assert.equal(uploaded.status, 204, await uploaded.text());
  const before = report('Stored').versionnumber;
  const created = await create();
  assert.equal(created.status, 204, await created.text());
  assert.equal(seen[0].fileName, 'page.txt');
  assert.ok(Buffer.isBuffer(seen[0].bytes));
  assert.equal(seen[0].bytes.toString(), 'from the page');
  assert.equal(seen[1], null);
  const row = report('Stored');
  assert.deepEqual([row[DOCUMENT], row.contoso_document_name], [null, null]);
  assert.notEqual(row.versionnumber, before, 'the row takes a new version, as after a Web API delete');
  assert.deepEqual(entries(), []);
});

test('a download from a provider without a synchronous read fails the write and names the missing operation', async (t) => {
  let refusal;
  const { call, create, report } = await site(
    t,
    ({ service }) => {
      try {
        service.downloadFile('contoso_report', STORED, DOCUMENT);
      } catch (error) {
        refusal = error;
        throw error;
      }
    },
    { providers: ASYNCHRONOUS },
  );
  const uploaded = await call('PATCH', `contoso_reports(${STORED})/${DOCUMENT}`, Buffer.from('from the page'), {
    'content-type': 'application/octet-stream',
    'x-ms-file-name': 'page.txt',
  });
  assert.equal(uploaded.status, 204, await uploaded.text());
  const created = await create();
  assert.ok(created.status >= 400, await created.text());
  assert.equal(refusal.code, 'SdkFileDownloadUnsupported');
  assert.match(refusal.message, /readSync/);
  assert.equal(report(), undefined);
});

// The Azurite stand-in runs on its own thread: the runtime waits while its synchronous read is answered.
async function azuriteThread(t) {
  const code = `import(${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, '../testing/azurite-fake.mjs')).href)})
    .then((module) => module.startAzuriteFake())
    .then((fake) => require('node:worker_threads').parentPort.postMessage(fake.connectionString()));`;
  const worker = new Worker(code, { eval: true });
  ownedFixture(t).add(() => worker.terminate());
  t.after(() => closeSyncIoBridge());
  const [connection] = await once(worker, 'message');
  const variable = 'FX_HANDLER_AZURITE';
  process.env[variable] = connection;
  t.after(() => delete process.env[variable]);
  return { worker, variable };
}

test('a handler reads a file that Azurite holds, and an Azurite that is gone fails the write', async (t) => {
  const { worker, variable } = await azuriteThread(t);
  const seen = [];
  const { app, call, create, entries, report } = await site(
    t,
    ({ service }) => void seen.push(service.downloadFile('contoso_report', STORED, DOCUMENT).bytes.toString()),
    {
      providers: {
        storage: { blobs: { kind: 'azurite', connectionString: `env:${variable}`, container: 'handler-files' } },
        routes: { dataverseFiles: 'blobs' },
      },
    },
  );
  const uploaded = await call('PATCH', `contoso_reports(${STORED})/${DOCUMENT}`, Buffer.from('from the page'), {
    'content-type': 'application/octet-stream',
    'x-ms-file-name': 'page.txt',
  });
  assert.equal(uploaded.status, 204, await uploaded.text());
  await app.store.recordPipeline.organizationApi.storageRouting.settle();
  assert.equal(entries()[0].data, undefined, 'the bytes are in Azurite only');
  const created = await create('Read');
  assert.equal(created.status, 204, await created.text());
  assert.deepEqual(seen, ['from the page']);
  await worker.terminate();
  const failed = await create('Unread');
  assert.ok(failed.status >= 400, await failed.text());
  assert.equal(report('Unread'), undefined);
});

test('the uploads of a failed operation roll back with it', async (t) => {
  const { create, report, entries } = await site(t, (context) => {
    upload(context);
    context.service.uploadFile('contoso_report', STORED, DOCUMENT, 'other.txt', Buffer.from('other'));
    assert.equal(context.service.downloadFile('contoso_report', STORED, DOCUMENT).bytes.toString(), 'other');
    context.reject('Not today');
  });
  const created = await create();
  assert.equal(created.status, 400, await created.text());
  assert.equal(report(), undefined);
  assert.equal(report('Stored')[DOCUMENT] ?? null, null);
  assert.deepEqual(entries(), []);
});

for (const [label, providers] of [
  ['the default storage', undefined],
  ['a provider without a synchronous read', ASYNCHRONOUS],
])
  test(`the state file takes a row and its upload in one journaled commit and never one of a failed operation, with ${label}`, async (t) => {
    let reject = false;
    const { app, dir, create, entries } = await site(
      t,
      (context) => {
        upload(context);
        if (reject) context.reject('Not today');
      },
      { providers, persistence: { journalThresholdBytes: 0 } },
    );
    const { store } = app,
      saves = [];
    // What a process killed right after each save would find.
    store.onSave = ({ mode }) => saves.push({ mode, saved: fsSync.readFileSync(path.join(dir, 'state.json'), 'utf8') });
    assert.equal((await create('Kept')).status, 204);
    await store.recordPipeline.organizationApi.storageRouting.settle();
    await app.settle?.();
    reject = true;
    assert.equal((await create('Dropped')).status, 400);
    await app.settle?.();
    await store.recordPipeline.organizationApi.storageRouting.settle();
    assert.deepEqual([...new Set(saves.map(({ mode }) => mode))], ['journal']);
    const at = path.join(dir, 'killed.json');
    for (const { saved } of saves) {
      await fs.writeFile(at, saved);
      const { tables, dataverse } = await readStateFile(at),
        rows = tables.contoso_report;
      assert.ok(!rows.some((row) => row.contoso_name === 'Dropped'));
      assert.deepEqual(
        rows.map((row) => row[DOCUMENT]).filter(Boolean),
        Object.keys(dataverse.files ?? {}),
        'every saved row has its content and no content lacks its row',
      );
    }
    assert.equal(entries().length, 1);
    // The file keeps no findings about the sources; every start makes them again.
    assert.deepEqual(await readStateFile(path.join(dir, 'state.json')), durableState(store.snapshot()));
  });

test('an asynchronous handler uploads after the triggering Create has committed', async (t) => {
  const { app, create, report, call } = await site(t, (context) => upload(context), { mode: 1 });
  const created = await create();
  assert.equal(created.status, 204, await created.text());
  await app.settle?.();
  const deadline = Date.now() + 60_000;
  while (!report().contoso_document_name && Date.now() < deadline) await new Promise((done) => setTimeout(done, 50));
  const response = await call('GET', `contoso_reports(${report().contoso_reportid})/${DOCUMENT}/$value`);
  assert.deepEqual([response.status, await response.text()], [200, 'hello']);
});

test('a file a Retrieve step uploads stays after the read', async (t) => {
  const { app, call, report, entries } = await site(
    t,
    ({ service }) => {
      if (service.downloadFile('contoso_report', STORED, DOCUMENT)) return;
      service.uploadFile('contoso_report', STORED, DOCUMENT, 'opened.txt', Buffer.from('opened'));
    },
    { message: 'Retrieve' },
  );
  const opened = await call('GET', `contoso_reports(${STORED})?$select=contoso_name`);
  assert.equal(opened.status, 200, await opened.text());
  await app.store.settleReadLanes();
  assert.equal(report('Stored').contoso_document_name, 'opened.txt');
  assert.equal(entries().length, 1);
  const response = await call('GET', `contoso_reports(${STORED})/${DOCUMENT}/$value`);
  assert.deepEqual([response.status, await response.text()], [200, 'opened']);
});

test('an image column takes image bytes and answers them', async (t) => {
  const seen = [];
  const { create } = await site(t, (context) => {
    const { service } = context;
    service.uploadFile('contoso_report', idOf(context), 'contoso_photo', 'photo.png', PNG);
    seen.push(service.downloadFile('contoso_report', idOf(context), 'contoso_photo'));
  });
  const created = await create();
  assert.equal(created.status, 204, await created.text());
  assert.deepEqual([seen[0].contentType, seen[0].bytes], ['image/png', PNG]);
});

// @test-kind security: a handler upload passes the checks of a Web API upload (size, blocked extension, image format, argument types) and the run-as user's privileges
test('a handler upload is held to the size, type and privilege checks of the Web API', async (t) => {
  const refusals = [];
  const attempts = {
    size: (context) => upload(context, 'big.txt', Buffer.alloc(1025)),
    extension: (context) => upload(context, 'tool.exe'),
    image: ({ service }) =>
      service.uploadFile('contoso_report', STORED, 'contoso_photo', 'photo.png', Buffer.from('not an image')),
    bytes: (context) => upload(context, 'text.txt', 'a string'),
    name: (context) => upload(context, ''),
    column: ({ service }) => service.uploadFile('contoso_report', STORED, 'contoso_name', 'a.txt', Buffer.from('a')),
    row: ({ service }) => service.uploadFile('contoso_report', CONTACT, DOCUMENT, 'a.txt', Buffer.from('a')),
    write: ({ organizationService }) =>
      organizationService(OUTSIDER).uploadFile('contoso_report', STORED, DOCUMENT, 'a.txt', Buffer.from('a')),
    read: ({ organizationService }) => organizationService(OUTSIDER).downloadFile('contoso_report', STORED, DOCUMENT),
    delete: ({ organizationService }) => organizationService(OUTSIDER).deleteFile('contoso_report', STORED, DOCUMENT),
    // The Basic User role covers the user's own row, not its secured column.
    sealed: (context) => own(context, 'uploadFile', 'a.txt', Buffer.from('a')),
    unsealed: (context) => own(context, 'downloadFile'),
  };
  const basicUser = () =>
    app.store.tableRows('systemuser').find((row) => row.domainname === 'basic@example.test').systemuserid;
  const own = ({ organizationService }, operation, ...content) => {
    const service = organizationService(basicUser());
    const id = service.create('contoso_report', { contoso_name: 'Own' });
    service[operation]('contoso_report', id, 'contoso_sealed', ...content);
  };
  let attempt;
  const { app, create, report, entries } = await site(t, (context) => {
    if (context.target.contoso_name === 'Own') return;
    try {
      attempts[attempt](context);
    } catch (error) {
      refusals.push([attempt, error.details?.innerCode ?? error.code]);
      throw error;
    }
  });
  for (attempt of Object.keys(attempts)) {
    const created = await create(attempt);
    assert.ok(created.status >= 400, `${attempt} is refused`);
    await created.text();
    assert.equal(report(attempt), undefined);
  }
  assert.deepEqual(Object.fromEntries(refusals), {
    size: '0x80044a02',
    extension: '0x80043e09',
    image: '0x80072553',
    bytes: '0x80040203',
    name: '0x80040203',
    column: '0x80040203',
    row: '0x80040217',
    write: '0x80040220',
    read: '0x80040220',
    delete: '0x80040220',
    sealed: '0x8004f507',
    unsealed: '0x8004f508',
  });
  assert.deepEqual(entries(), []);
});
