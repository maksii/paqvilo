// @test-kind compatibility: a synchronous C# plug-in step may wait for a service that writes to Azure Storage and Service Bus, which take no part in the Dataverse transaction (https://learn.microsoft.com/power-apps/developer/data-platform/scalable-customization-design/database-transactions). Invented service over the local endpoints.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { encodeMessage } from '../lib/amqp-client.mjs';
import { globalMetadataVersion } from '../lib/metadata-version.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { CLR_SKIP } from './fixtures/clr-sdk.mjs';
import { amqpConnection, parts, restClients } from './support/azure-endpoints.mjs';
import { clrId, clrSolution } from './support/clr-solution.mjs';

const source = `
  public class CallService : Step { protected override void Run(IPluginExecutionContext ctx, IOrganizationService svc) {
    var url = ((Entity)ctx.InputParameters["Target"]).GetAttributeValue<string>("description");
    if (string.IsNullOrEmpty(url)) return;
    using (var client = new System.Net.Http.HttpClient { Timeout = TimeSpan.FromSeconds(20) }) {
      var answer = client.GetAsync(url).GetAwaiter().GetResult();
      if (!answer.IsSuccessStatusCode) throw new Exception("The service answered " + answer.StatusCode);
    }
    if (url.EndsWith("?refuse")) throw new InvalidPluginExecutionException("Refused after the call");
  } }`;
const JSON_ENTITY = { 'content-type': 'application/json', accept: 'application/json;odata=nometadata' };
const providers = {
  azureEndpoints: true,
  messaging: { local: { kind: 'local-queue', queues: { orders: {} } } },
};

/** The endpoints of `app` as the outside service uses them. */
async function clients(t, app) {
  const { storage, serviceBus } = app.azureEndpoints.connectionStrings();
  const { Endpoint, SharedAccessKey } = parts(serviceBus);
  const amqp = await amqpConnection(t, {
    port: Number(new URL(Endpoint).port),
    mechanism: 'PLAIN',
    response: Buffer.from(`\0RootManageSharedAccessKey\0${SharedAccessKey}`),
  });
  return { ...restClients(storage), sender: await amqp.link('orders', { role: 'sender' }) };
}
async function listening(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  ownedFixture(t).add(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  );
  return `http://127.0.0.1:${server.address().port}`;
}

test('a service that a waiting step calls writes to the local Azure services', { skip: CLR_SKIP }, async (t) => {
  const { app, start, call } = await clrSolution(t, {
    source,
    types: ['CallService'],
    steps: [{ n: 20, type: 'CallService', message: 'Update', entity: 'account' }],
    options: { providers },
  });
  let services = await clients(t, app);
  await services.blob('PUT', '/files?restype=container');
  await services.queue('PUT', '/jobs');
  await services.table('POST', '/Tables', { headers: JSON_ENTITY, body: '{"TableName":"Jobs"}' });
  let count = 0;
  const work = {
    none: async () => 200,
    read: async () => (await services.table('GET', '/Tables', { headers: JSON_ENTITY })).status,
    blob: async () => {
      const headers = { 'x-ms-blob-type': 'BlockBlob' };
      return (await services.blob('PUT', `/files/${++count}.txt`, { body: 'hi', headers })).status;
    },
    table: async () => {
      const body = JSON.stringify({ PartitionKey: 'p', RowKey: `${++count}` });
      return (await services.table('POST', '/Jobs', { headers: JSON_ENTITY, body })).status;
    },
    queue: async () => {
      const body = '<QueueMessage><MessageText>hi</MessageText></QueueMessage>';
      return (await services.queue('POST', '/jobs/messages', { body })).status;
    },
    bus: async () => (await services.sender.send(encodeMessage({ body: { number: ++count } })), 200),
  };
  const answered = [];
  const origin = await listening(t, async (req, res) => {
    const name = new URL(req.url, 'http://service.invalid').pathname.slice(1);
    const status = await work[name]();
    answered.push([name, status]);
    res.writeHead(status < 300 ? 200 : 500).end();
  });
  const id = clrId(70);
  assert.equal((await call('POST', 'accounts', { accountid: id, name: 'Contoso' })).status, 204);
  const update = async (name, query = '') => {
    const body = { name: `${name}${query}`, description: `${origin}/${name}${query}` };
    const response = await call('PATCH', `accounts(${id})`, body);
    return { status: response.status, text: await response.text(), answered: answered.splice(0) };
  };
  const title = async () => (await (await call('GET', `accounts(${id})?$select=name`)).json()).name;
  const expected = { none: 200, read: 200, blob: 201, table: 201, queue: 201, bus: 200 };
  for (const [name, status] of Object.entries(expected)) {
    const accepted = await update(name);
    assert.deepEqual([accepted.status, accepted.answered], [204, [[name, status]]], accepted.text);
    const refused = await update(name, '?refuse');
    assert.equal(refused.status, 400);
    assert.match(refused.text, /Refused after the call/);
    assert.deepEqual(refused.answered, [[name, status]]);
    assert.equal(await title(), name, 'the row rolled back');
  }

  /** What the services hold: one of each from the accepted update and one from the refused one. */
  const held = async (host) => {
    const listed = await services.blob('GET', '/files?restype=container&comp=list');
    const peeked = await services.queue('GET', '/jobs/messages?peekonly=true&numofmessages=32');
    const rows = await services.table('GET', '/Jobs()', { headers: JSON_ENTITY });
    return {
      blobs: listed.text.match(/<Blob>/g)?.length ?? 0,
      messages: peeked.text.match(/<QueueMessage>/g)?.length ?? 0,
      rows: rows.status === 200 ? rows.json().value.length : 0,
      orders: host.store.state.tables.paqvilo_queuemessage?.length ?? 0,
    };
  };
  const both = { blobs: 2, messages: 2, rows: 2, orders: 2 };
  assert.deepEqual(await held(app), both);
  await app.close();
  const restart = await start();
  services = await clients(t, restart);
  assert.deepEqual(await held(restart), both, 'after a restart');

  const reset = await fetch(`${restart.url}/_sim/api/reset`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-sim-csrf': restart.csrf },
    body: '{}',
  });
  assert.equal(reset.status, 200, await reset.text());
  assert.deepEqual(await held(restart), { blobs: 0, messages: 0, rows: 0, orders: 0 }, 'after a reset');
});

// Each table of the organization that two portals share is owned by a DATA file of its own.
const dataFiles = (schema) => ({
  'readers/website.yml': 'adx_websiteid: readers\nadx_name: Invented second site',
  'readers/Home.webpage.yml': 'adx_webpageid: readershome\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
  'readers/Home.webpage.copy.html': '<p>Invented second site</p>',
  'accounts.json': '{"rows":[],"schema":{}}',
  'contacts.json': '{"rows":[],"addresses":[]}',
  'pack.mjs': `export default { id: 'contoso-pack', name: 'Contoso', description: 'Invented rows', matches: () => true, presets: () => ({}),
    dataFiles: [{ file: 'accounts.json', tables: { account: { path: ['rows'], idColumn: 'accountid' } }${schema ? ", schemaPath: ['schema']" : ''} },
      { file: 'contacts.json', tables: { contact: { path: ['rows'], idColumn: 'contactid' },
        customeraddress: { path: ['addresses'], idColumn: 'customeraddressid' } } }] };`,
});
const levels = {
  'dry run': { level: 'dry-run' },
  'simulation with a DATA file for each table': { level: 'simulation', files: dataFiles(false), shared: true },
  'deep simulation without a declared schema': { level: 'deep', files: dataFiles(false), shared: true },
  'deep simulation with a declared schema': { level: 'deep', files: dataFiles(true), shared: true },
};
for (const [title, { level, files, shared }] of Object.entries(levels))
  test(
    `${title}: a service that a waiting step calls writes, and the step's own write is saved`,
    { skip: CLR_SKIP },
    async (t) => {
      const { app, dir, call } = await clrSolution(t, {
        source,
        types: ['CallService'],
        steps: [{ n: 20, type: 'CallService', message: 'Update', entity: 'account' }],
        files,
        options: (folder) => ({
          providers,
          simulation: { level },
          ...(shared ? { additionalPortals: [{ sourceDir: path.join(folder, 'readers'), port: 0 }] } : {}),
        }),
      });
      const services = await clients(t, app);
      await services.blob('PUT', '/files?restype=container');
      await services.queue('PUT', '/jobs');
      await services.table('POST', '/Tables', { headers: JSON_ENTITY, body: '{"TableName":"Jobs"}' });
      const column = {
        '@odata.type': 'Microsoft.Dynamics.CRM.StringAttributeMetadata',
        SchemaName: 'new_Note',
        MaxLength: 50,
        DisplayName: { LocalizedLabels: [{ Label: 'Note', LanguageCode: 1033 }] },
      };
      const work = {
        api: async () => (await call('POST', 'contacts', { lastname: 'From the service' })).status,
        blob: async () =>
          (await services.blob('PUT', '/files/a.txt', { body: 'hi', headers: { 'x-ms-blob-type': 'BlockBlob' } }))
            .status,
        queue: async () => {
          const body = '<QueueMessage><MessageText>hi</MessageText></QueueMessage>';
          return (await services.queue('POST', '/jobs/messages', { body })).status;
        },
        table: async () => {
          const body = JSON.stringify({ PartitionKey: 'p', RowKey: '1' });
          return (await services.table('POST', '/Jobs', { headers: JSON_ENTITY, body })).status;
        },
        bus: async () => (await services.sender.send(encodeMessage({ body: { number: 1 } })), 200),
        schema: async () => (await call('POST', "EntityDefinitions(LogicalName='account')/Attributes", column)).status,
      };
      let answered;
      const origin = await listening(t, async (req, res) => {
        const [, action] = Object.entries(work).find(([name]) => req.url === `/${name}`);
        answered = await action();
        res.end();
      });
      const id = clrId(70);
      assert.equal((await call('POST', 'accounts', { accountid: id, name: 'Contoso' })).status, 204);
      const { mappings } = app.store.state;
      const before = [JSON.stringify(mappings), globalMetadataVersion(app.store)];
      const update = async (name) => {
        const response = await call('PATCH', `accounts(${id})`, { name, description: `${origin}/${name}` });
        assert.equal(response.status, 204, await response.text());
        const row = await (await call('GET', `accounts(${id})?$select=name`)).json();
        assert.equal(row.name, name);
        return answered;
      };
      for (const [name, status] of Object.entries({ api: 204, blob: 201, queue: 201, table: 201, bus: 200 }))
        assert.equal(await update(name), status, name);
      const contacts = await (await call('GET', 'contacts?$select=lastname')).json();
      assert.deepEqual(
        contacts.value.map((row) => row.lastname),
        ['From the service'],
      );
      assert.deepEqual([JSON.stringify(app.store.state.mappings), globalMetadataVersion(app.store)], before);
      if (files) {
        const saved = async (name) => JSON.parse(await fs.readFile(path.join(dir, name), 'utf8'));
        const own = await saved('accounts.json');
        assert.deepEqual([own.rows.map((row) => row.name), own.schema], [['bus'], {}]);
        assert.deepEqual(
          (await saved('contacts.json')).rows.map((row) => row.lastname),
          ['From the service'],
        );
      }
      // A schema change of the service keeps the rule of the level, and the waiting write is saved either way.
      const allowed = title === 'deep simulation with a declared schema';
      assert.equal(await update('schema'), allowed ? 204 : files && level === 'deep' ? 409 : 403);
      assert.equal(Boolean(app.store.state.mappings.account.fields.new_note), allowed);
    },
  );
