// @test-kind security: the setting webhookOrigins opens exactly the listed origins to registered web hooks, and nothing else
import test from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns';
import http from 'node:http';
import { webhookOriginFindings, webhookOriginSettings } from '../lib/config-keys.mjs';
import { deliver, loopbackFetch, serviceEndpointDelivery } from '../lib/dataverse-webhooks.mjs';
import { install as installRegistration } from '../lib/dataverse-plugin-registration.mjs';
import { isForbiddenAddress, isListedOrigin } from '../lib/loopback-url.mjs';
import { syncIo } from '../lib/sync-io-bridge.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { SOLUTION_FILES, solutionProject } from './support/solution-project.mjs';
import { widgetApi, wireRegisteredSteps } from './support/service-endpoint-pipeline.mjs';

const ENDPOINT = 'cccccccc-0000-4000-8000-000000000041';
const STEP = 'dddddddd-0000-4000-8000-000000000041';

/** A receiver that a test names `backend`; answers its port and what it received. */
async function receiver(t, answer = (response) => response.writeHead(200).end()) {
  const received = [];
  const server = http.createServer((request, response) => {
    received.push({
      host: request.headers.host,
      url: request.url,
      marked: request.headers['x-mirage-content-request'],
    });
    request.resume();
    answer(response);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  ownedFixture(t).add(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return { port: server.address().port, received };
}

/** Resolves every name to loopback and notes the names. */
function resolver(t) {
  const names = [];
  t.mock.method(dns.promises, 'lookup', async (name) => {
    names.push(name);
    return [{ address: '127.0.0.1', family: 4 }];
  });
  return names;
}

/** A store with one web hook step on the creation of a widget (`mode` 1: asynchronous). */
async function hooked(t, { url, origins, mode = 1 }) {
  const diagnostics = [];
  const { store, api, messageId, filterId } = await widgetApi('contoso');
  const owner = ownedFixture(t);
  owner.add(() => api.close());
  store.webhookOrigins = webhookOriginSettings(origins);
  const endpoint = { serviceendpointid: ENDPOINT, name: 'Invented hook', url, authtype: 5, contract: 8 };
  await store.create('serviceendpoint', endpoint, { admin: true });
  const step = {
    sdkmessageprocessingstepid: STEP,
    name: 'Contoso: web hook',
    sdkmessageid: messageId,
    sdkmessagefilterid: filterId,
    eventhandler: { id: ENDPOINT, logical_name: 'serviceendpoint' },
    stage: 40,
    mode,
    rank: 1,
    statecode: 0,
    supporteddeployment: 0,
  };
  await store.create('sdkmessageprocessingstep', step, { admin: true });
  const runner = wireRegisteredSteps(store, serviceEndpointDelivery(store), (entry) => diagnostics.push(entry));
  owner.add(() => runner.close());
  const create = () => store.create('contoso_widget', { contoso_name: 'Contoso' }, { admin: true });
  return { create, runner, diagnostics };
}

test('a listed origin is exact: scheme, name and port', () => {
  const origins = webhookOriginSettings([
    'http://backend',
    'http://worker.contoso.test:8080',
    'https://secure',
    'http://10.0.0.5:81',
  ]);
  for (const url of [
    'http://backend/hook?code=1',
    'http://BACKEND:80/hook',
    'http://worker.contoso.test:8080/',
    'https://secure:443/',
    'http://10.0.0.5:81/',
    // The connection reads the address as this check does: a backslash starts the path, so the host is backend.
    'http://backend\\@evil.test/',
  ])
    assert.equal(isListedOrigin(url, origins), true, url);
  for (const url of [
    // Lookalike names.
    'http://backend.evil.test/',
    'http://evil-backend/',
    'http://sub.backend/',
    'http://backend./',
    'http://b\u0430ckend/',
    'http://backend%2eevil.test/',
    // User info, which can hide the real host.
    'http://backend@evil.test/',
    'http://backend:80@evil.test/',
    'http://user@backend/',
    'http://user:secret@backend/',
    // Another port or scheme.
    'http://backend:8080/',
    'https://backend/',
    'http://worker.contoso.test/',
    'http://secure/',
    'ftp://backend/',
    'file://backend/share',
    // Another address, in every form.
    'http://10.0.0.5/',
    'http://10.0.0.6:81/',
    'http://167772166:81/',
    'http://0x0a.0.0.6:81/',
    'http://[::ffff:10.0.0.5]:81/',
    'backend',
    '',
  ])
    assert.equal(isListedOrigin(url, origins), false, url);
  assert.equal(isListedOrigin('http://backend/'), false, 'nothing is listed by default');
});

test('the setting takes exact origins only, and no address that is never called', () => {
  assert.equal(webhookOriginSettings(undefined), undefined);
  assert.equal(webhookOriginSettings([]), undefined);
  for (const [entry, reason] of [
    ['*', /exact origin/],
    ['http://*.contoso.test', /exact origin/],
    ['backend:8080', /exact origin/],
    ['ftp://backend', /exact origin/],
    ['http://backend/', /exact origin/],
    ['http://backend/hook', /exact origin/],
    ['http://backend?x=1', /exact origin/],
    ['http://user:secret@backend', /exact origin/],
    ['http://backend:80', /exact origin/],
    ['http://Backend', /exact origin/],
    ['http://b\u0430ckend', /exact origin/],
    ['http://167772165', /exact origin/],
    [null, /exact origin/],
    ['http://localhost:81', /loopback origin/],
    ['http://127.0.0.1:81', /loopback origin/],
    ['http://hooks.localhost', /loopback origin/],
    ['http://169.254.169.254', /never called/],
    ['http://169.254.1.1:8080', /never called/],
    ['http://[fe80::1]', /never called/],
    ['http://[fd00:ec2::254]', /never called/],
    ['http://[::ffff:a9fe:a9fe]', /never called/],
    ['http://100.100.100.200', /never called/],
    ['http://0.0.0.0', /never called/],
  ])
    assert.throws(
      () => webhookOriginSettings([entry]),
      (error) => error.message.startsWith('webhookOrigins[0]') && reason.test(error.message),
      String(entry),
    );
  assert.throws(() => webhookOriginSettings('http://backend'), /webhookOrigins must be an array of origins/);
  assert.throws(
    () => webhookOriginSettings(['http://backend', 'http://backend']),
    /webhookOrigins\[1\] repeats the host/,
  );
});

test('a link-local, metadata or multicast address is found in every form', () => {
  for (const address of [
    '169.254.169.254',
    '169.254.0.1',
    'fe80::1',
    'fe80::1%eth0',
    'febf::1',
    'fd00:ec2::254',
    '[fd00:ec2::254]',
    'fd20:ce::254',
    '::ffff:169.254.169.254',
    '::ffff:a9fe:a9fe',
    '64:ff9b::169.254.169.254',
    '2002:a9fe:a9fe::1',
    '168.63.129.16',
    '100.100.100.200',
    '0.0.0.0',
    '::',
    '224.0.0.1',
    '255.255.255.255',
    'ff02::1',
  ])
    assert.equal(isForbiddenAddress(address), true, address);
  for (const address of [
    '10.0.0.5',
    '172.18.0.3',
    '192.168.1.4',
    '127.0.0.1',
    '::1',
    'fd12:3456::1',
    '8.8.8.8',
    'backend',
  ])
    assert.equal(isForbiddenAddress(address), false, address);
});

test('a listed name that leads to a forbidden address is not called, also when another address is fine', async (t) => {
  const { port, received } = await receiver(t);
  const origins = [`http://backend:${port}`];
  for (const address of ['169.254.169.254', 'fe80::1', 'fd00:ec2::254', '::ffff:169.254.169.254']) {
    const lookup = async () => [
      { address: '127.0.0.1', family: 4 },
      { address, family: address.includes(':') ? 6 : 4 },
    ];
    await assert.rejects(
      loopbackFetch(`http://backend:${port}/hook`, { method: 'POST', body: '{}', origins, lookup }),
      (error) => error.code === 'WebhookAddressRefused' && error.message.includes(address),
    );
  }
  assert.deepEqual(received, []);
});

test('the name is looked up once: a later answer of the name server changes nothing', async (t) => {
  const { port, received } = await receiver(t);
  const answers = ['127.0.0.1', '169.254.169.254'];
  const lookup = async () => [{ address: answers.shift(), family: 4 }];
  const response = await loopbackFetch(`http://backend:${port}/hook`, {
    method: 'POST',
    body: '{}',
    origins: [`http://backend:${port}`],
    lookup,
  });
  assert.equal(response.status, 200);
  assert.deepEqual([received.length, answers], [1, ['169.254.169.254']]);
});

test('a listed origin is called at the address its name resolves to, with its own Host header', async (t) => {
  const { port, received } = await receiver(t);
  const names = resolver(t);
  const { create, runner, diagnostics } = await hooked(t, {
    url: `http://backend:${port}/hook`,
    origins: [`http://backend:${port}`],
  });
  await create();
  await runner.drain();
  assert.deepEqual(received, [{ host: `backend:${port}`, url: '/hook', marked: '1' }]);
  assert.deepEqual(names, ['backend'], 'the name is resolved once, for the connection itself');
  assert.deepEqual(
    diagnostics.map(({ code }) => code),
    ['PLUGIN_ASYNC_COMPLETED'],
  );
});

test('a refused address is reported with the setting that would allow it, and never looked up', async (t) => {
  const names = resolver(t);
  for (const [url, says] of [
    [
      'http://other:8080/hook?code=invented-secret',
      /If http:\/\/other:8080 is a service of yours, add it to webhookOrigins\./,
    ],
    ['http://169.254.169.254/hook?code=invented-secret', /169\.254\.169\.254 is a link-local, .* never called\./],
    ['http://user:invented-secret@backend/hook', /An address with a user name or password is refused\./],
  ]) {
    const { create, diagnostics } = await hooked(t, { url, origins: ['http://backend'], mode: 0 });
    await create();
    const found = diagnostics.find(({ code }) => code === 'WEBHOOK_NOT_CONTACTED');
    assert.match(found.message, says);
    assert.doesNotMatch(JSON.stringify(diagnostics), /invented-secret/);
  }
  assert.deepEqual(names, []);
});

test('a listed origin cannot send the request on to another host', async (t) => {
  const target = await receiver(t);
  const location = `http://127.0.0.1:${target.port}/internal`;
  const first = await receiver(t, (response) => response.writeHead(307, { location }).end());
  resolver(t);
  await assert.rejects(
    loopbackFetch(`http://backend:${first.port}/hook`, {
      method: 'POST',
      body: '{}',
      origins: [`http://backend:${first.port}`],
    }),
    { code: 'LoopbackRedirect' },
  );
  assert.equal(first.received.length, 1);
  assert.deepEqual(target.received, []);
});

test('only a web hook passes the list: other outbound calls stay on loopback', async (t) => {
  const names = resolver(t);
  assert.throws(() => loopbackFetch('http://backend/', { method: 'POST' }), /Endpoint unavailable/);
  await assert.rejects(deliver({ url: 'http://backend/', headers: {}, body: '{}' }, loopbackFetch), /unavailable/);
  assert.deepEqual(names, []);
});

test('the synchronous bridge has the same list', () => {
  const post = (origins) =>
    syncIo('http-post', { url: 'http://backend.invalid/hook', headers: {}, body: '{}', auth: null, origins });
  assert.throws(() => post(undefined), /^\w*Error: Endpoint unavailable/);
  // The reserved name never resolves: the request got past the list.
  assert.throws(() => post(['http://backend.invalid']), /The web hook POST got no answer/);
});

test('TriggerServiceEndpointCheck reaches a listed origin', async (t) => {
  const { port, received } = await receiver(t);
  resolver(t);
  const { store, api } = await widgetApi('contoso');
  ownedFixture(t).add(() => api.close());
  const operations = [];
  await installRegistration({
    store,
    recordHooks: { add() {} },
    registry: { register: (operation) => operations.push(operation) },
    principals: {},
    settings: {},
  });
  const check = (url) =>
    operations
      .find(({ name }) => name === 'TriggerServiceEndpointCheck')
      .handle({ target: { id: 'row', row: { contract: 8, url } }, body: {}, user: { systemuserid: 'x' } });
  await assert.rejects(check(`http://backend:${port}/hook`), /the origins of webhookOrigins/);
  store.webhookOrigins = [`http://backend:${port}`];
  assert.deepEqual(await check(`http://backend:${port}/hook`), { status: 204 });
  assert.equal(received.length, 1);
});

test('the setting reaches a portal and a standalone organization, and a start refuses a wrong entry', async (t) => {
  const project = await solutionProject(t, { ...SOLUTION_FILES, 'portal/website.yml': 'adx_name: Contoso\n' });
  for (const standalone of [false, true]) {
    const start = (webhookOrigins) => project.start({ standalone, stateFile: null, webhookOrigins });
    const sim = await start(['http://backend:8080']);
    assert.deepEqual(sim.store.webhookOrigins, ['http://backend:8080']);
    const { links } = await (await fetch(`${sim.url}/_sim/api/state?summary=1`)).json();
    assert.deepEqual(links.webhookOrigins, ['http://backend:8080'], 'the status names it');
    await assert.rejects(start(['http://*.contoso.test']), /webhookOrigins\[0\] must be an exact origin/);
  }
});

test('a preflight names the listed origins', () => {
  const [finding] = webhookOriginFindings(['http://backend:8080']);
  assert.deepEqual([finding.code, finding.severity], ['WEBHOOK_ORIGINS', 'info']);
  assert.match(finding.message, /http:\/\/backend:8080/);
  assert.deepEqual(webhookOriginFindings(undefined), []);
});
