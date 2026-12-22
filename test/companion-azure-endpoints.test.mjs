// @test-kind security: a guarded companion service reaches the local Azure endpoints and nothing else, and its log file holds no connection string or key.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { parseSetting } from '../mirage/lib/config-keys.mjs';
import { startAzureRuntime } from '../mirage/test/support/azure-runtime.mjs';

// Calls every endpoint over the kind of connection its SDK client uses, and prints its credentials in several forms.
const service = `
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
const { MIRAGE_AZURE_STORAGE_CONNECTION_STRING: storage, MIRAGE_SERVICEBUS_CONNECTION_STRING: bus } = process.env;
const field = (text, name) => new RegExp('(?:^|;)' + name + '=([^;]+)').exec(text)[1];
const viaFetch = (address) => fetch(address).then((response) => response.status, (error) => error.cause.code);
const viaTcp = (address) => new Promise((resolve) => {
  const { hostname, port } = new URL(address);
  const socket = net.connect({ host: hostname, port: Number(port) }, () => socket.write(Buffer.from('AMQP\\x03\\x01\\x00\\x00', 'latin1')));
  socket.once('data', (data) => { socket.destroy(); resolve(data.subarray(0, 4).toString()); });
  socket.once('error', (error) => resolve(error.code));
});
const report = {
  blob: await viaFetch(field(storage, 'BlobEndpoint')),
  queue: await viaFetch(field(storage, 'QueueEndpoint')),
  table: await viaFetch(field(storage, 'TableEndpoint') + '/Tables'),
  bus: await viaTcp(field(bus, 'Endpoint').replace('sb:', 'http:')),
  external: await viaFetch('https://contosofiles.blob.core.windows.net/'),
  externalBus: await viaTcp('http://contoso.servicebus.windows.net:5671'),
};
const keys = [field(storage, 'AccountKey'), field(bus, 'SharedAccessKey')];
for (const text of [storage, bus, ...keys]) {
  console.log('plain ' + text);
  console.error('json ' + JSON.stringify({ text }));
  console.log('url ' + encodeURIComponent(text));
}
console.log('ready');
fs.writeFileSync('report.json', JSON.stringify(report));
http.createServer((request, response) => response.end('ok')).listen(Number(process.env.PORT), '127.0.0.1');
`;

test('the outbound guard allows the Azure endpoints, and the log file masks their credentials', async (t) => {
  const start = await startAzureRuntime(t, {
    providers: {
      azureEndpoints: true,
      messaging: { local: { kind: 'local-queue', queues: { orders: {} } } },
    },
  });
  const directory = path.join(start.root, 'worker');
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, 'service.mjs'), service);
  const stateDir = path.join(start.root, '.paqvilo');
  const sim = await start({
    stateDir,
    companionServices: parseSetting(
      'companionServices',
      [
        {
          name: 'worker',
          command: [process.execPath, 'service.mjs'],
          port: 0,
          logFile: true,
          outbound: 'loopback-only',
        },
      ],
      { base: directory },
    ),
  });
  // 401 is the endpoint's own answer to an unsigned request.
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, 'report.json'), 'utf8')), {
    blob: 401,
    queue: 401,
    table: 401,
    bus: 'AMQP',
    external: 'PAQVILO_OUTBOUND_REFUSED',
    externalBus: 'PAQVILO_OUTBOUND_REFUSED',
  });
  const { storage, serviceBus } = sim.azureEndpoints.connectionStrings();
  await sim.close();
  const [file] = fs.readdirSync(stateDir, { recursive: true }).filter((name) => name.endsWith('worker.log'));
  const log = fs.readFileSync(path.join(stateDir, file), 'utf8');
  assert.equal(log.match(/\[redacted\]/g)?.length, 12, log.replaceAll(/[\w+/%]{20,}/g, '[long]'));
  assert.match(log, /^ready$/m);
  const keys = [/AccountKey=([^;]+)/.exec(storage)[1], /SharedAccessKey=([^;]+)/.exec(serviceBus)[1]];
  for (const secret of [storage, serviceBus, ...keys])
    for (const form of [secret, encodeURIComponent(secret)]) assert.equal(log.includes(form), false);
});
