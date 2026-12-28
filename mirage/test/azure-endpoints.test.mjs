// @test-kind contract: the azureEndpoints setting and the lifecycle of the loopback Azure endpoints in both runtimes, with invented data.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { azureEndpointSettings } from '../lib/azure-endpoint-settings.mjs';
import { parseSetting } from '../lib/config-keys.mjs';
import { startAzureRuntime } from './support/azure-runtime.mjs';
import { parts, restClients, startEndpoints } from './support/azure-endpoints.mjs';

const BLOB = { 'x-ms-blob-type': 'BlockBlob', 'content-type': 'text/plain', 'x-ms-tags': 'state=open' };
const JSON_TYPE = { 'content-type': 'application/json', accept: 'application/json;odata=nometadata' };
const messaging = { local: { kind: 'local-queue', queues: { orders: {} } } };
const providers = { azureEndpoints: true, messaging };
const keysOf = ({ storage, serviceBus }) => [parts(storage).AccountKey, parts(serviceBus).SharedAccessKey];

async function fill(sim) {
  const rest = restClients(sim.azureEndpoints.connectionStrings().storage);
  await rest.blob('PUT', '/orders?restype=container');
  await rest.blob('PUT', '/orders/a.txt', { headers: BLOB, body: 'kept' });
  await rest.queue('PUT', '/orders');
  await rest.queue('POST', '/orders/messages', {
    body: '<QueueMessage><MessageText>kept</MessageText></QueueMessage>',
  });
  await rest.table('POST', '/Tables', { headers: JSON_TYPE, body: '{"TableName":"Orders"}' });
  await rest.table('POST', '/Orders', { headers: JSON_TYPE, body: '{"PartitionKey":"p","RowKey":"1","State":"kept"}' });
}
/** What a client finds: [blob, blob found by tag, queue message, table row]. */
async function found(sim) {
  const rest = restClients(sim.azureEndpoints.connectionStrings().storage);
  const blob = await rest.blob('GET', '/orders/a.txt');
  const tagged = await rest.blob('GET', `/?comp=blobs&where=${encodeURIComponent(`"state" = 'open'`)}`);
  const queue = await rest.queue('GET', '/orders/messages?peekonly=true');
  const row = await rest.table('GET', "/Orders(PartitionKey='p',RowKey='1')", { headers: JSON_TYPE });
  return [
    blob.status === 200 && blob.text,
    /<Name>a\.txt<\/Name>/.test(tagged.text),
    /<MessageText>(.*?)</.exec(queue.text)?.[1] ?? false,
    row.status === 200 && row.json().State,
  ];
}
const KEPT = ['kept', true, 'kept', 'kept'];
const NOTHING = [false, false, false, false];

test('a runtime without the setting opens no endpoint', async (t) => {
  const sim = await (await startAzureRuntime(t, { providers: { messaging } }))();
  assert.equal(sim.azureEndpoints, null);
  assert.ok(!sim.status().providers.azureEndpoints);
});

test('a standalone runtime keeps the data and keys of its endpoints over a restart', async (t) => {
  const start = await startAzureRuntime(t, { providers });
  const first = await start();
  const strings = first.azureEndpoints.connectionStrings();
  await fill(first);
  assert.deepEqual(await found(first), KEPT);
  await first.close();
  const { BlobEndpoint } = parts(strings.storage);
  await assert.rejects(fetch(BlobEndpoint), /fetch failed/, 'a closed runtime listens no longer');
  const second = await start();
  assert.deepEqual(keysOf(second.azureEndpoints.connectionStrings()), keysOf(strings));
  assert.deepEqual(await found(second), KEPT);
});

// @test-kind security: keys stay out of status and dashboards, listeners stay on loopback and the key file is private.
test('status names the endpoints without their keys and every listener is on loopback', async (t) => {
  const start = await startAzureRuntime(t, { providers });
  const sim = await start();
  const strings = sim.azureEndpoints.connectionStrings();
  const status = sim.status().providers.azureEndpoints;
  assert.equal(status.listening, true);
  assert.match(status.connectionStrings.storage, /AccountKey=\[redacted\];BlobEndpoint=http:\/\/127\.0\.0\.1:\d+\//);
  assert.match(
    status.connectionStrings.serviceBus,
    /^Endpoint=sb:\/\/127\.0\.0\.1:\d+;.*SharedAccessKey=\[redacted\];/,
  );
  const pages = [JSON.stringify(sim.status())];
  for (const route of ['status', 'dashboard', 'capabilities', 'state'])
    pages.push(await (await fetch(`${sim.url}/_sim/api/${route}`)).text());
  for (const key of keysOf(strings)) for (const page of pages) assert.ok(!page.includes(key));

  const { BlobEndpoint, QueueEndpoint, TableEndpoint } = parts(strings.storage);
  for (const endpoint of [BlobEndpoint, QueueEndpoint, TableEndpoint, parts(strings.serviceBus).Endpoint])
    assert.equal(new URL(endpoint).hostname, '127.0.0.1');
  const files = await fs.readdir(start.root, { recursive: true });
  const file = path.join(
    start.root,
    files.find((name) => name.endsWith('keys.json')),
  );
  if (process.platform !== 'win32') assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
});

test('a Power Pages runtime serves the endpoints and a reset clears their data', async (t) => {
  const start = await startAzureRuntime(t, { providers });
  const sourceDir = path.join(start.root, 'site');
  await fs.mkdir(sourceDir);
  await fs.writeFile(path.join(sourceDir, 'website.yml'), 'adx_websiteid: site\nadx_name: Contoso\n');
  const sim = await start({ runtime: undefined, solutionRoots: undefined, dataverse: undefined, sourceDir });
  await fill(sim);
  assert.deepEqual(await found(sim), KEPT);
  const reset = await fetch(`${sim.url}/_sim/api/reset`, { method: 'POST', headers: { 'x-sim-csrf': sim.csrf } });
  assert.equal(reset.status, 200);
  assert.deepEqual(await found(sim), NOTHING);
  await fill(sim);
  assert.deepEqual(await found(sim), KEPT, 'the endpoints stay usable after a reset');
});

test('portals that share an organization share one set of endpoints', async (t) => {
  const start = await startAzureRuntime(t, { providers });
  const site = async (name) => {
    const sourceDir = path.join(start.root, name);
    await fs.mkdir(sourceDir);
    await fs.writeFile(path.join(sourceDir, 'website.yml'), `adx_websiteid: ${name}\nadx_name: ${name}\n`);
    return sourceDir;
  };
  const sim = await start({
    runtime: undefined,
    solutionRoots: undefined,
    dataverse: undefined,
    sourceDir: await site('first'),
    additionalPortals: [{ sourceDir: await site('second'), port: 0 }],
  });
  const [second] = sim.additionalPortals;
  assert.deepEqual(second.azureEndpoints.connectionStrings(), sim.azureEndpoints.connectionStrings());
  await fill(sim);
  assert.deepEqual(await found(second), KEPT);
});

test('a companion service receives usable connection strings and templates', async (t) => {
  const start = await startAzureRuntime(t, { providers });
  const script = path.join(start.root, 'worker.mjs');
  await fs.writeFile(
    script,
    `import fs from 'node:fs';
import http from 'node:http';
const { MIRAGE_AZURE_STORAGE_CONNECTION_STRING: storage, MIRAGE_SERVICEBUS_CONNECTION_STRING: bus, OWN, BUS, PORT } = process.env;
fs.writeFileSync('received.json', JSON.stringify({ storage, bus, OWN, BUS }));
http.createServer((request, response) => response.end()).listen(Number(PORT), '127.0.0.1');`,
  );
  const service = {
    name: 'worker',
    command: [process.execPath, script],
    port: 0,
    env: { OWN: 'x;${storageConnectionString}', BUS: '${serviceBusConnectionString}' },
  };
  const parse = () => parseSetting('companionServices', [service], { base: start.root });
  const sim = await start({ companionServices: parse() });
  const received = JSON.parse(await fs.readFile(path.join(start.root, 'received.json'), 'utf8'));
  const { storage, serviceBus } = sim.azureEndpoints.connectionStrings();
  assert.deepEqual(received, { storage, bus: serviceBus, OWN: `x;${storage}`, BUS: serviceBus });
  await sim.close();
  await assert.rejects(
    start({ companionServices: parse(), providers: { messaging } }),
    /Unavailable companion identity \$\{storageConnectionString\} in env\.OWN of companion service worker\. .*providers\.azureEndpoints/,
  );
});

test('parts, ports, accounts and development keys follow the setting', async (t) => {
  const { endpoints } = await startEndpoints(t, {
    providers: { azureEndpoints: { key: 'development', serviceBus: false } },
  });
  const { storage, serviceBus } = endpoints.connectionStrings();
  assert.equal(serviceBus, undefined);
  assert.equal(parts(storage).AccountName, 'devstoreaccount1');
  assert.match(parts(storage).AccountKey, /^Eby8vdM02x/, 'the public key of the storage emulator');
  const busOnly = await startEndpoints(t, { providers: { azureEndpoints: { storage: false } } });
  assert.deepEqual(Object.keys(busOnly.endpoints.connectionStrings()), ['serviceBus']);

  const holder = net.createServer().listen(0, '127.0.0.1');
  await new Promise((resolve) => holder.once('listening', resolve));
  t.after(() => holder.close());
  const { port } = holder.address();
  await assert.rejects(
    startEndpoints(t, { providers: { azureEndpoints: { storage: { tablePort: port } } } }),
    new RegExp(`cannot listen on port ${port}: it is in use`),
  );
});

test('a damaged key file is reported instead of replaced', async (t) => {
  const start = await startAzureRuntime(t, { providers });
  const stateDirectory = path.join(start.root, 'keys');
  await fs.mkdir(path.join(stateDirectory, 'azure-endpoints'), { recursive: true });
  await fs.writeFile(path.join(stateDirectory, 'azure-endpoints', 'keys.json'), '{"storage":"short"}');
  await assert.rejects(startEndpoints(t, { stateDirectory }), /key file is damaged/);
});

test('the setting refuses unknown parts, literal keys and unusable values', () => {
  assert.equal(azureEndpointSettings(undefined), null);
  assert.equal(azureEndpointSettings(false), null);
  assert.deepEqual(azureEndpointSettings(true), {
    key: 'generated',
    storage: { provider: 'local', blobPort: 0, queuePort: 0, tablePort: 0 },
    serviceBus: { port: 0 },
  });
  for (const [value, expected] of [
    ['yes', /must be true, false or an object/],
    [{ host: '0.0.0.0' }, /Unknown providers\.azureEndpoints key 'host'/],
    [{ key: 'c2VjcmV0' }, /key must be generated or development/],
    [{ storage: { account: 'Not-Valid' } }, /storage\.account must be 3-24/],
    [{ storage: { blobPort: 70_000 } }, /storage\.blobPort must be a port/],
    [{ storage: { provider: '../x' } }, /storage\.provider must name/],
    [{ serviceBus: { port: '5672' } }, /serviceBus\.port must be a port/],
  ])
    assert.throws(() => parseSetting('providers', { azureEndpoints: value }), expected);
});

test('an unknown storage provider fails before anything listens', async (t) => {
  await assert.rejects(
    startEndpoints(t, { providers: { azureEndpoints: { storage: { provider: 'missing' } } } }),
    /missing/,
  );
});
