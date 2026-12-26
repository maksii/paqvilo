// @test-kind contract: the local Blob endpoint's REST contract (https://learn.microsoft.com/rest/api/storageservices/blob-service-rest-api) over synthetic data shared with the flow Blob connector.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { blobRoutes } from '../lib/azure-blob-endpoint.mjs';
import { createBlobStore } from '../lib/azure-blob-store.mjs';
import { DataStore, emptyState } from '../lib/data.mjs';
import { createServerClock } from '../lib/server-clock.mjs';
import { createMemoryStorage } from '../lib/storage-memory.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { startEndpoints, signText } from './support/azure-endpoints.mjs';

const text = { 'x-ms-blob-type': 'BlockBlob', 'content-type': 'text/plain' };
const code = (reply) => reply.headers['x-ms-error-code'];
const names = (xml, element) => [...xml.matchAll(new RegExp(`<${element}>([^<]*)</${element}>`, 'g'))].map((m) => m[1]);
/** A service SAS for one blob, signed as the SDKs do it; overrides are the response headers rscc, rscd, rsce, rscl and rsct. */
function serviceSas(
  { account, key },
  permissions,
  { blobName = 'a', expiry = Date.now() + 60_000, overrides = {} } = {},
) {
  const se = new Date(expiry).toISOString().replace(/\.\d+Z$/, 'Z');
  const headers = ['rscc', 'rscd', 'rsce', 'rscl', 'rsct'].map((name) => overrides[name] ?? '');
  const resource = `/blob/${account}/orders/${blobName}`;
  const signed = [permissions, '', se, resource, '', '', '', '2021-12-02', 'b', '', '', ...headers];
  const sig = signText(key, signed.join('\n'));
  return String(new URLSearchParams({ sp: permissions, se, sv: '2021-12-02', sr: 'b', sig, ...overrides }));
}
const accountKey = (endpoints) => /AccountKey=([^;]+)/.exec(endpoints.connectionStrings().storage)[1];
async function withContainer(t, options) {
  const fixture = await startEndpoints(t, options);
  assert.equal((await fixture.blob('PUT', '/orders?restype=container')).status, 201);
  return fixture;
}

test('a tagged blob uploads, downloads, lists and is found by its tags', async (t) => {
  const { blob } = await withContainer(t);
  const put = await blob('PUT', '/orders/2026/one%20a.txt', {
    headers: { ...text, 'x-ms-tags': 'state=open&area=north%20east', 'x-ms-meta-Owner': 'Contoso' },
    body: 'first order',
  });
  assert.equal(put.status, 201);
  assert.equal(put.headers['content-md5'], createHash('md5').update('first order').digest('base64'));
  await blob('PUT', '/orders/two.txt', { headers: { ...text, 'x-ms-tags': 'state=closed' }, body: 'second' });

  const got = await blob('GET', '/orders/2026/one%20a.txt');
  assert.deepEqual([got.status, got.text, got.headers['content-type']], [200, 'first order', 'text/plain']);
  assert.deepEqual([got.headers.etag, got.headers['x-ms-tag-count']], [put.headers.etag, '2']);
  assert.equal(got.headers['x-ms-meta-owner'], 'Contoso');
  const head = await blob('HEAD', '/orders/2026/one%20a.txt');
  assert.deepEqual([head.status, head.text, head.headers['content-length']], [200, '', '11']);

  const list = await blob('GET', '/orders?restype=container&comp=list&delimiter=/');
  assert.deepEqual(names(list.text, 'Name'), ['2026/', 'two.txt']);
  const first = await blob('GET', '/orders?restype=container&comp=list&maxresults=1&include=tags');
  assert.deepEqual(names(first.text, 'Name'), ['2026/one a.txt']);
  assert.deepEqual(names(first.text, 'Value'), ['open', 'north east']);
  const [marker] = names(first.text, 'NextMarker');
  const second = await blob('GET', `/orders?restype=container&comp=list&maxresults=1&marker=${marker}`);
  assert.deepEqual(names(second.text, 'Name'), ['two.txt']);
  assert.equal(names(second.text, 'NextMarker').length, 0);

  const where = encodeURIComponent(`@container='orders' AND "state" >= 'open'`);
  const found = await blob('GET', `/?comp=blobs&where=${where}`);
  assert.deepEqual(names(found.text, 'Name'), ['2026/one a.txt']);
  assert.deepEqual(names(found.text, 'Key'), ['state'], 'a result shows only the tags the expression names');
});

// @test-kind observation: statuses, error codes and body format recorded from Azure Blob Storage with its .NET client on 2026-12-22.
test('conflicts, conditions, ranges and missing resources answer as the service does', async (t) => {
  const { blob } = await withContainer(t);
  const again = await blob('PUT', '/orders?restype=container');
  assert.deepEqual([again.status, code(again)], [409, 'ContainerAlreadyExists']);
  assert.equal(again.reason, 'The specified container already exists.');
  assert.match(
    again.text,
    /^\uFEFF<\?xml [^>]*\?><Error><Code>ContainerAlreadyExists<\/Code><Message>The specified container already exists\.\nRequestId:[\da-f-]{36}\nTime:[^<]+<\/Message><\/Error>$/,
  );
  const { etag } = (await blob('PUT', '/orders/a', { headers: text, body: 'hello' })).headers;
  const upload = (headers, name = 'a') =>
    blob('PUT', `/orders/${name}`, { headers: { ...text, ...headers }, body: 'x' });
  const cases = [
    [upload({ 'if-none-match': '*' }), 409, 'BlobAlreadyExists'],
    [upload({ 'if-match': '"0x0"' }), 412, 'ConditionNotMet'],
    [upload({ 'if-match': '*' }, 'none'), 412, 'ConditionNotMet'],
    [blob('GET', '/orders/a', { headers: { 'if-none-match': etag } }), 304, 'ConditionNotMet'],
    [blob('HEAD', '/orders/none'), 404, 'BlobNotFound'],
    [blob('DELETE', '/orders/none'), 404, 'BlobNotFound'],
    [blob('GET', '/none/a'), 404, 'ContainerNotFound'],
  ];
  for (const [reply, status, expected] of cases) {
    const answer = await reply;
    assert.deepEqual([answer.status, code(answer)], [status, expected]);
  }
  const range = await blob('GET', '/orders/a', { headers: { 'x-ms-range': 'bytes=1-3' } });
  assert.deepEqual([range.status, range.text, range.headers['content-range']], [206, 'ell', 'bytes 1-3/5']);
  const past = await blob('GET', '/orders/a', { headers: { 'x-ms-range': 'bytes=9-' } });
  assert.deepEqual([past.status, code(past), past.headers['content-range']], [416, 'InvalidRange', 'bytes */5']);
  assert.equal((await blob('DELETE', '/orders/a')).status, 202);
  assert.equal((await blob('DELETE', '/orders?restype=container')).status, 202);
});

test('a blob that is replaced while its download starts arrives whole, as one version', async () => {
  const blobs = createBlobStore({
    store: await new DataStore({ state: emptyState() }).init(),
    bindings: [],
    providerOf: (
      (storage) => () =>
        storage
    )(createMemoryStorage()),
    defaultStorage: 'memory',
  });
  const place = ['contoso', 'orders', 'a.txt'];
  const write = (body, contentType) => blobs.put(...place, Buffer.from(body), { contentType }, () => {});
  await blobs.createContainer('contoso', 'orders', {});
  for (const [headers, status, expected] of [
    [{}, 200, 'the second version'],
    [{ 'x-ms-range': 'bytes=4-' }, 206, 'second version'],
    [{ 'x-ms-range': 'bytes=4-', 'x-ms-range-get-content-md5': 'true' }, 206, 'second version'],
  ]) {
    await write('first', 'text/plain');
    let reads = 0;
    const replaced = async (...args) => {
      if (++reads === 1) await write('the second version', 'text/html');
      return blobs.read(...args);
    };
    const route = blobRoutes({ blobs: { ...blobs, read: replaced }, origin: () => '' });
    const request = { method: 'GET', query: new URLSearchParams(), path: place.slice(1), headers, account: place[0] };
    const reply = await route(request).run({ method: 'GET', headers }, {});
    const chunks = [];
    for await (const chunk of Buffer.isBuffer(reply.body) ? [reply.body] : reply.body) chunks.push(chunk);
    assert.equal(Buffer.concat(chunks).toString(), expected);
    assert.deepEqual(
      [reply.status, reply.headers['content-length'], reply.headers['content-type'], reads],
      [status, expected.length, 'text/html', 2],
    );
  }
});

// @test-kind observation: index tag rules recorded from Azure Blob Storage with its .NET client on 2026-12-22.
test('a search by tags pages through containers whose names share a beginning', async (t) => {
  const { blob } = await startEndpoints(t);
  const headers = { ...text, 'x-ms-tags': 'state=open' };
  for (const container of ['abc', 'abc-d', 'abc0']) {
    await blob('PUT', `/${container}?restype=container`);
    for (const name of ['1', '2']) await blob('PUT', `/${container}/${name}`, { headers, body: 'x' });
  }
  const where = encodeURIComponent(`"state" = 'open'`);
  const found = [];
  let marker = '';
  do {
    const page = await blob('GET', `/?comp=blobs&where=${where}&maxresults=1&marker=${marker}`);
    found.push(`${names(page.text, 'ContainerName')}/${names(page.text, 'Name')}`);
    [marker] = names(page.text, 'NextMarker');
  } while (marker);
  assert.deepEqual(found, ['abc-d/1', 'abc-d/2', 'abc/1', 'abc/2', 'abc0/1', 'abc0/2']);
});

test('a blob may have the name of a prototype property', async (t) => {
  const { blob } = await withContainer(t);
  for (const name of ['__proto__', 'constructor']) {
    const headers = { ...text, 'x-ms-tags': 'state=open', 'x-ms-meta-Owner': 'Contoso' };
    await blob('PUT', `/orders/${name}`, { headers, body: name });
    const got = await blob('GET', `/orders/${name}`);
    assert.deepEqual([got.text, got.headers['x-ms-meta-owner'], got.headers['x-ms-tag-count']], [name, 'Contoso', '1']);
  }
  const found = await blob('GET', `/?comp=blobs&where=${encodeURIComponent(`"state" = 'open'`)}`);
  assert.deepEqual(names(found.text, 'Name'), ['__proto__', 'constructor']);
  assert.equal((await blob('DELETE', '/orders/__proto__')).status, 202);
  assert.equal((await blob('GET', '/orders/__proto__')).status, 404);
});

test('index tags replace each other, keep the ETag and act as conditions', async (t) => {
  const { blob } = await withContainer(t);
  const { etag } = (await blob('PUT', '/orders/a', { headers: { ...text, 'x-ms-tags': 'state=open&n=1' }, body: 'x' }))
    .headers;
  const tags = (pairs) =>
    `<Tags><TagSet>${pairs.map(([k, v]) => `<Tag><Key>${k}</Key><Value>${v}</Value></Tag>`).join('')}</TagSet></Tags>`;
  const set = (pairs, headers = {}) => blob('PUT', '/orders/a?comp=tags', { headers, body: tags(pairs) });
  assert.equal((await set([['state', 'closed']])).status, 204);
  assert.deepEqual(names((await blob('GET', '/orders/a?comp=tags')).text, 'Key'), ['state']);
  assert.equal((await blob('HEAD', '/orders/a')).headers.etag, etag);

  const unmet = { 'x-ms-if-tags': `"state" = 'open'` };
  for (const reply of [
    blob('GET', '/orders/a', { headers: unmet }),
    blob('HEAD', '/orders/a', { headers: unmet }),
    blob('PUT', '/orders/a', { headers: { ...text, ...unmet }, body: 'y' }),
    blob('GET', '/orders/a?comp=tags', { headers: unmet }),
    set([], unmet),
    blob('DELETE', '/orders/a', { headers: unmet }),
  ]) {
    const answer = await reply;
    assert.deepEqual([answer.status, code(answer)], [412, 'ConditionNotMet']);
  }
  const met = { 'x-ms-if-tags': `("state" <> 'open' AND "state" >= 'c') OR "n" = '9'` };
  assert.equal((await blob('GET', '/orders/a', { headers: met })).status, 200);

  const many = await set(Array.from({ length: 11 }, (_, n) => [`k${n}`, 'v']));
  assert.deepEqual([many.status, code(many)], [400, 'TagsTooLarge']);
  const bad = await set([['state', 'a,b']]);
  assert.deepEqual([bad.status, code(bad)], [400, 'InvalidTag']);
  const expression = await blob('GET', `/?comp=blobs&where=${encodeURIComponent('state is open')}`);
  assert.deepEqual([expression.status, code(expression)], [400, 'InvalidQueryParameterValue']);
  await blob('PUT', '/orders/a', { headers: text, body: 'z' });
  assert.deepEqual(names((await blob('GET', '/orders/a?comp=tags')).text, 'Key'), [], 'an overwrite removes the tags');
});

test('staged blocks become the blob in the order of the committed list', async (t) => {
  const { blob } = await withContainer(t);
  const id = (n) => Buffer.from(`block-${n}`).toString('base64');
  for (const n of [1, 2, 3])
    await blob('PUT', `/orders/big?comp=block&blockid=${encodeURIComponent(id(n))}`, { body: `part${n};` });
  assert.equal((await blob('GET', '/orders/big')).status, 404, 'a staged block is no blob yet');
  const commit = (ids) =>
    blob('PUT', '/orders/big?comp=blocklist', {
      body: `<?xml version="1.0"?><BlockList>${ids.map((n) => `<Latest>${id(n)}</Latest>`).join('')}</BlockList>`,
    });
  assert.equal((await commit([2, 1])).status, 201);
  assert.equal((await blob('GET', '/orders/big')).text, 'part2;part1;');
  const missing = await commit([3]);
  assert.deepEqual([missing.status, code(missing)], [400, 'InvalidBlockList'], 'a commit discards the other blocks');
  assert.equal((await commit([1])).status, 201, 'a committed block can be committed again');
  assert.equal((await blob('GET', '/orders/big')).text, 'part1;');
});

test('a flow and the endpoint see the same blobs', async (t) => {
  const connectorId = 'shared_azureblob';
  const parameters = { account: 'contosofiles', container: 'orders', storage: 'local' };
  const { blob, account, providers } = await startEndpoints(t, {
    connections: { [connectorId]: { provider: 'azure-blob', connector: connectorId, settings: { parameters } } },
  });
  assert.equal(account, 'contosofiles', 'the only connected account is the default one');
  const { connectors } = providers;
  const invoke = (operationId, fields) =>
    connectors.invoke({
      connectorId,
      operationId,
      connection: connectors.resolve({ connectorId, connectionId: connectorId }),
      parameters: { dataset: 'contosofiles', ...fields },
    });
  await invoke('CreateFile_V2', { folderPath: '/orders', name: 'flow.txt', body: 'from a flow' });
  assert.equal((await blob('GET', '/orders/flow.txt')).text, 'from a flow');
  await blob('PUT', '/orders/sdk.txt', { headers: text, body: 'from a client' });
  const read = await invoke('GetFileContentByPath_V2', { path: '/orders/sdk.txt' });
  assert.match(JSON.stringify(read), new RegExp(Buffer.from('from a client').toString('base64')));
});

test('unsupported features are refused instead of ignored', async (t) => {
  const { blob } = await withContainer(t);
  for (const [method, path, headers] of [
    ['PUT', '/orders/a', { ...text, 'x-ms-lease-id': 'x' }],
    ['PUT', '/orders/a', { ...text, 'x-ms-copy-source': 'http://127.0.0.1/x' }],
    ['PUT', '/orders/a?comp=appendblock', {}],
    ['GET', '/orders/a?snapshot=2026-01-01T00:00:00Z', {}],
  ]) {
    const reply = await blob(method, path, { headers });
    assert.deepEqual([reply.status, code(reply)], [501, 'NotImplemented'], `${method} ${path}`);
  }
  const dots = await blob('PUT', '/orders/a%2F..%2F..%2Fescape', { headers: text, body: 'x' });
  assert.equal(dots.status, 400, 'a dot segment never reaches the store');
});

// @test-kind security: every request needs a valid signature of the endpoint's own key, within its scope and time.
test('requests without a valid signature are refused and never show the expected one', async (t) => {
  const { blob, account, endpoints } = await withContainer(t);
  await blob('PUT', '/orders/a', { headers: text, body: 'secret text' });
  const key = accountKey(endpoints);
  const wrong = Buffer.alloc(64, 1).toString('base64');
  for (const [options, status, expected] of [
    [{ authorization: null }, 401, 'NoAuthenticationInformation'],
    [{ authorization: `SharedKey ${account}:${wrong}` }, 403, 'AuthenticationFailed'],
    [{ authorization: 'Bearer invented' }, 403, 'AuthenticationFailed'],
    [{ headers: { 'x-ms-date': new Date(Date.now() - 3_600_000).toUTCString() } }, 403, 'AuthenticationFailed'],
  ]) {
    const reply = await blob('GET', '/orders/a', options);
    assert.deepEqual([reply.status, code(reply)], [status, expected]);
    assert.ok(!reply.text.includes(key) && !reply.text.includes('secret text'));
  }
  const sas = (permissions, options) => serviceSas({ account, key }, permissions, options);
  const read = (query, method = 'GET', path = '/orders/a') => blob(method, `${path}?${query}`, { authorization: null });
  assert.equal((await read(sas('r'))).text, 'secret text');
  for (const [reply, expected] of [
    [read(sas('r'), 'DELETE'), 'AuthorizationPermissionMismatch'],
    [read(sas('r'), 'GET', '/orders/b'), 'AuthenticationFailed'],
    [read(sas('r', { expiry: Date.now() - 1000 })), 'AuthenticationFailed'],
    [read(sas('r').replace('sp=r', 'sp=rd')), 'AuthenticationFailed'],
  ]) {
    const answer = await reply;
    assert.deepEqual([answer.status, code(answer)], [403, expected]);
  }
});

// @test-kind contract: a shared access signature ends when the server time passes it, and with time.tokens: real it does not.
test('a signature follows the server time unless tokens keep the time of the computer', async (t) => {
  for (const [tokens, status] of [
    ['server', 403],
    ['real', 200],
  ]) {
    const clock = createServerClock();
    clock.setTokensReal(tokens === 'real');
    const { blob, account, endpoints } = await withContainer(t, { clock });
    await blob('PUT', '/orders/a', { headers: text, body: 'x' });
    const link = `/orders/a?${serviceSas({ account, key: accountKey(endpoints) }, 'r')}`;
    assert.equal((await blob('GET', link, { authorization: null })).status, 200, tokens);
    clock.change({ offsetMs: 3_600_000 }, 'set');
    assert.equal((await blob('GET', link, { authorization: null })).status, status, tokens);
  }
});

/** open(overrides, method): the blob "a" with the text "content", through a download link that sets these headers. */
async function downloadLink(t) {
  const { blob, account, endpoints } = await withContainer(t);
  assert.equal((await blob('PUT', '/orders/a', { headers: text, body: 'content' })).status, 201);
  const key = accountKey(endpoints);
  return (overrides, method = 'GET') =>
    blob(method, `/orders/a?${serviceSas({ account, key }, 'r', { overrides })}`, { authorization: null });
}
const errorElement = (reply, name) => names(reply.text, name)[0];

// @test-kind observation+security: Azure Blob, rscd of a service SAS, recorded 2026-12-22, two runs; a value can never add a header line
test('the file name of a download link is sent as the low byte of each UTF-16 unit', async (t) => {
  const open = await downloadLink(t);
  for (const [value, sent] of [
    ['attachment; filename=Za\u017c\u00f3\u0142.txt', 'attachment; filename=Za|\u00f3B.txt'],
    ['attachment; filename=caf\u00e9.txt', 'attachment; filename=caf\u00e9.txt'],
    ['attachment; filename=\u0109a.txt', 'attachment; filename=\ta.txt'],
    ['attachment; filename=%C5%82.txt', 'attachment; filename=%C5%82.txt'],
    ["attachment; filename*=UTF-8''%C5%82.txt", "attachment; filename*=UTF-8''%C5%82.txt"],
    [undefined, undefined],
  ])
    for (const method of ['GET', 'HEAD']) {
      const reply = await open(value === undefined ? {} : { rscd: value }, method);
      assert.deepEqual([reply.status, reply.headers['content-disposition']], [200, sent], `${method} ${value}`);
    }
  // The low bytes of U+0107, U+010A, U+017F and of the second half of a surrogate pair are control characters.
  for (const value of [
    'attachment; filename=Za\u017c\u00f3\u0142\u0107.txt',
    'a\u010ax-injected: 1',
    '\u017f',
    '\u{1f600}',
    'a\r\nx-injected: 1',
    'a\nb',
    'a\0b',
    'a\u007fb',
    '\u0142\u0007',
  ]) {
    const refused = await open({ rscd: value });
    assert.deepEqual([refused.status, code(refused)], [400, 'InvalidQueryParameterValue'], JSON.stringify(value));
    assert.deepEqual(
      ['Code', 'QueryParameterName', 'Reason'].map((name) => errorElement(refused, name)),
      ['InvalidQueryParameterValue', 'rscd', 'HTTP query parameter values contain invalid characters'],
    );
    const head = await open({ rscd: value }, 'HEAD');
    assert.deepEqual([head.status, code(head), head.text], [400, 'InvalidQueryParameterValue', '']);
    for (const { headers } of [refused, head])
      assert.deepEqual([headers['x-injected'], headers['content-disposition']], [undefined, undefined]);
  }
});

// @test-kind unproven: only rscd is recorded; the other headers of a download link are assumed to follow the same rule
test('the other headers of a download link follow the rule of the file name', async (t) => {
  const open = await downloadLink(t);
  const { headers } = await open({
    rscc: 'no-store',
    rscd: "attachment; filename*=UTF-8''%C5%82.txt",
    rsce: 'identity',
    rscl: 'pl',
    rsct: 'text/x-\u0142',
  });
  assert.deepEqual(
    ['cache-control', 'content-disposition', 'content-encoding', 'content-language'].map((name) => headers[name]),
    ['no-store', "attachment; filename*=UTF-8''%C5%82.txt", 'identity', 'pl'],
  );
  assert.equal(headers['content-type'], 'text/x-B');
  for (const parameter of ['rscc', 'rsce', 'rscl', 'rsct']) {
    const refused = await open({ [parameter]: 'a\u0107' });
    assert.deepEqual([refused.status, code(refused)], [400, 'InvalidQueryParameterValue']);
    assert.equal(errorElement(refused, 'QueryParameterName'), parameter);
  }
});

test('a block list and a container are cleaned up with one write of the index', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-blob-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  const { blob } = await withContainer(t, { stateDirectory: directory });
  const root = path.join(directory, 'blobs');
  const stored = async () => {
    const { sequence, entries } = JSON.parse(await fs.readFile(path.join(root, 'index.json'), 'utf8'));
    return { sequence, keys: Object.keys(entries), objects: await fs.readdir(path.join(root, 'objects')) };
  };
  const writes = [];
  const rename = fs.rename;
  t.mock.method(fs, 'rename', (from, to) => {
    if (path.basename(to) === 'index.json') writes.push(to);
    return rename(from, to);
  });
  const id = (number) => Buffer.from(String(number).padStart(4, '0')).toString('base64');
  const ids = Array.from({ length: 12 }, (_, number) => id(number));
  const block = (name, blockId) => `/orders/${name}?comp=block&blockid=${encodeURIComponent(blockId)}`;
  // Two blocks with the same bytes share one object, and so does another blob.
  for (const [number, blockId] of ids.entries())
    await blob('PUT', block('big', blockId), { body: number < 2 ? 'same' : `block ${number}` });
  await blob('PUT', '/orders/other', { headers: text, body: 'same' });
  await blob('PUT', block('unfinished', ids[0]), { body: 'waits' });
  writes.length = 0;
  const list = `<BlockList>${ids.map((blockId) => `<Latest>${blockId}</Latest>`).join('')}</BlockList>`;
  assert.equal((await blob('PUT', '/orders/big?comp=blocklist', { body: list })).status, 201);
  assert.equal(writes.length, 2, 'the blob, then all of its blocks');
  assert.match((await blob('GET', '/orders/big')).text, /^samesameblock 2block 3/);
  assert.equal((await blob('GET', '/orders/other')).text, 'same', 'shared bytes stay');
  const after = await stored();
  assert.deepEqual([after.keys.length, after.objects.length], [3, 3], 'big, other and the block of another blob');
  assert.equal((await blob('PUT', '/orders/big?comp=blocklist', { body: list })).status, 201, 'a repeated commit');

  writes.length = 0;
  assert.equal((await blob('DELETE', '/orders?restype=container')).status, 202);
  assert.equal(writes.length, 2, 'the blobs, then the staged blocks');
  assert.deepEqual(await stored().then(({ keys, objects }) => [keys, objects]), [[], []]);
});
