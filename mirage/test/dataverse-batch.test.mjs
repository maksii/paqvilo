// @test-kind contract: Paqvilo's batch runtime behaviour, checked against the OData $batch rules it implements; the per-test kinds below override it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { parseBatch, executeBatch, reasonPhrase } from '../lib/dataverse-batch.mjs';

const ORIGIN = 'http://127.0.0.1:8080';
const B = 'batch_80dd1615-2a10-428a-bb6f-0e559792721f';
const CRLF = '\r\n';

// A documented $batch request sample, with CRLF framing.
const SAMPLE = [
  `--${B}`,
  'Content-Type: application/http',
  'Content-Transfer-Encoding: binary',
  '',
  'POST /api/data/v9.2/tasks HTTP/1.1',
  'Content-Type: application/json; type=entry',
  '',
  '{"subject": "Task 1 in batch","regardingobjectid_account_task@odata.bind": "accounts(00000000-0000-0000-0000-000000000001)"}',
  `--${B}`,
  'Content-Type: application/http',
  'Content-Transfer-Encoding: binary',
  '',
  'GET /api/data/v9.2/accounts(00000000-0000-0000-0000-000000000001)/Account_Tasks?$select=subject HTTP/1.1',
  '',
  `--${B}--`,
  '',
].join(CRLF);

const httpReq = (method, url, body) =>
  [`${method} ${url} HTTP/1.1`, ...(body === undefined ? [] : ['Content-Type: application/json', '', body])].join(CRLF);
const part = (boundary, contentId, request) =>
  [
    `--${boundary}`,
    'Content-Type: application/http',
    'Content-Transfer-Encoding: binary',
    ...(contentId ? [`Content-ID: ${contentId}`] : []),
    '',
    request,
  ].join(CRLF);
const changeset = (cs, items) =>
  [
    `--${B}`,
    `Content-Type: multipart/mixed; boundary=${cs}`,
    '',
    ...items.map((i) => part(cs, i.cid, i.request)),
    `--${cs}--`,
  ].join(CRLF);
const batchOf = (sections) => [...sections, `--${B}--`, ''].join(CRLF);
const ct = `multipart/mixed; boundary="${B}"`;

function fakeDispatch() {
  const calls = [];
  const created = [];
  const dispatch = async (req) => {
    calls.push(req);
    if (req.url.includes('fail'))
      return {
        status: 400,
        headers: { REQ_ID: randomUUID() },
        body: { error: { code: '0x80044331', message: 'boom' } },
      };
    if (req.method === 'POST') {
      const id = randomUUID();
      created.push(id);
      return { status: 204, headers: { 'OData-EntityId': `${ORIGIN}/api/data/v9.2/widgets(${id})` } };
    }
    if (req.method === 'GET') return { status: 200, body: { value: [] } };
    return { status: 204 };
  };
  return { dispatch, calls, created };
}

const run = (parsed, dispatch, options = {}) => executeBatch(parsed, { dispatch, origin: ORIGIN, ...options });
const count = (text, pattern) => text.match(pattern)?.length ?? 0;

test('parses the documented sample with quoted and bare boundaries', () => {
  for (const type of [ct, `multipart/mixed;boundary=${B}`]) {
    const { boundary, parts } = parseBatch(type, SAMPLE);
    assert.equal(boundary, B);
    assert.equal(parts.length, 2);
    assert.deepEqual(parts[0], {
      kind: 'request',
      method: 'POST',
      url: '/api/data/v9.2/tasks',
      headers: { 'content-type': 'application/json; type=entry' },
      body: '{"subject": "Task 1 in batch","regardingobjectid_account_task@odata.bind": "accounts(00000000-0000-0000-0000-000000000001)"}',
    });
    assert.equal(parts[1].method, 'GET');
    assert.equal(
      parts[1].url,
      '/api/data/v9.2/accounts(00000000-0000-0000-0000-000000000001)/Account_Tasks?$select=subject',
    );
    assert.equal(parts[1].body, undefined);
  }
});

test('tolerates a part without Content-Type, absolute URLs and LF-only bodies', () => {
  const body = batchOf([
    `--${B}`,
    'POST https://crm.example.test/api/data/v9.2/leads HTTP/1.1',
    'Content-Type: application/json',
    '',
    '{\n"name": "A"\n}',
  ]);
  const { parts } = parseBatch(ct, body);
  assert.equal(parts[0].url, 'https://crm.example.test/api/data/v9.2/leads');
  assert.equal(parts[0].body, '{\n"name": "A"\n}');
});

test('rejects a missing boundary with 0x80048d19', () => {
  const check = (error) =>
    error.status === 400 && error.code === 'InvalidBatch' && error.details.innerCode === '0x80048d19';
  assert.throws(() => parseBatch('multipart/mixed', SAMPLE), check);
});

// @test-kind observation: recorded native POST $batch of a multipart body sent as application/json answers 400 0x80060888 "Invalid JSON. The value '--' is not a valid number."; requests that is no array and an item without its URL are refused as the reader reads them (live cov2-writes/1797636111104 writes.json-batch-requests-not-array.string and writes.json-batch-item-without-method.no-url)
test('a JSON batch whose body is not a requests document is rejected with the reader message', () => {
  const check = (message) => ({ status: 400, code: 'InvalidBatch', details: { innerCode: '0x80060888' }, message });
  assert.throws(
    () => parseBatch('application/json', SAMPLE),
    (error) =>
      error.status === 400 &&
      error.code === 'InvalidBatch' &&
      error.details.innerCode === '0x80060888' &&
      error.message === "Invalid JSON. The value '--' is not a valid number.",
  );
  assert.throws(
    () => parseBatch('application/json', '{"requests":"WhoAmI"}'),
    check(
      "An unexpected 'PrimitiveValue' node was found when reading from the JSON reader. A 'StartArray' node was expected.",
    ),
  );
  assert.throws(
    () => parseBatch('application/json', '{"requests":[{"method":"GET"}]}'),
    check('Request property [URL] is required but is missing.'),
  );
});

// JSON batch: {"requests":[...]} runs through the same dispatch as multipart; the answer keeps the multipart form.
const jsonBatch = (requests) => JSON.stringify({ requests });
const ODATA = '/api/data/v9.2';

test('a JSON batch runs its item through dispatch and answers in the multipart form, with no Content-ID', async () => {
  const { dispatch, calls } = fakeDispatch();
  const res = await run(
    parseBatch('application/json; charset=utf-8', jsonBatch([{ id: '1', method: 'GET', url: 'WhoAmI' }])),
    dispatch,
    { base: `${ORIGIN}${ODATA}/` },
  );
  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /^multipart\/mixed; boundary=batchresponse_/);
  assert.deepEqual(
    calls.map((c) => c.url),
    [`${ORIGIN}${ODATA}/WhoAmI`],
  );
  assert.equal(count(res.body, /^HTTP\/1\.1 200 OK/gm), 1);
  assert.equal(count(res.body, /Content-ID/g), 0);
});

const jsonHeaders = { 'Content-Type': 'application/json' };

// @test-kind observation: 2026-12-15 Dataverse v9.2 JSON grouped POST and bind, reversed group dependency and Content-ID echoes.
test('a JSON batch requires earlier dependencies, resolves $id references and runs an atomicityGroup as one changeset', async () => {
  const { dispatch, calls } = fakeDispatch();
  const requests = [
    {
      id: 'child',
      method: 'POST',
      headers: jsonHeaders,
      url: `${ODATA}/widgets`,
      body: { name: 'B', 'parent@odata.bind': '$root' },
      atomicityGroup: 'g',
      dependsOn: ['root'],
    },
    {
      id: 'root',
      method: 'POST',
      url: `${ODATA}/widgets`,
      headers: jsonHeaders,
      body: { name: 'A' },
      atomicityGroup: 'g',
    },
  ];
  assert.throws(() => parseBatch('application/json', jsonBatch(requests)), {
    status: 400,
    details: { innerCode: '0x80060888' },
    message: /Forward reference is not allowed/,
  });
  const body = jsonBatch(requests.toReversed());
  const res = await run(parseBatch('application/json', body), dispatch);
  assert.equal(res.status, 200);
  assert.deepEqual(
    calls.map((c) => (c.body.includes('"name":"A"') ? 'root' : 'child')),
    ['root', 'child'],
  );
  assert.match(calls[1].body, new RegExp(`"parent@odata.bind":"${ORIGIN}${ODATA}/widgets\\(`));
  assert.equal(count(res.body, /^HTTP\/1\.1 204/gm), 2);
  assert.equal(count(res.body, /boundary=changesetresponse_/g), 1);
  assert.deepEqual(
    [...res.body.matchAll(/Content-ID: (\w+)/g)].map((m) => m[1]),
    ['root', 'child'],
  );
});

test('a failing item of a JSON atomicityGroup rolls the group back and the batch answers that status', async () => {
  const { dispatch, calls } = fakeDispatch();
  const body = jsonBatch([
    {
      id: 'a',
      method: 'POST',
      url: `${ODATA}/widgets`,
      headers: jsonHeaders,
      body: { name: 'A' },
      atomicityGroup: 'g',
    },
    { id: 'b', method: 'POST', url: `${ODATA}/fail`, headers: jsonHeaders, body: { name: 'B' }, atomicityGroup: 'g' },
  ]);
  const res = await run(parseBatch('application/json', body), dispatch);
  assert.equal(res.status, 400);
  assert.match(res.body, /0x80044331/);
  assert.equal(calls.length, 2);
});

test('JSON batch dependencies reject unknown ids and cycles', () => {
  const check = { status: 400, code: 'InvalidBatch' };
  assert.throws(
    () => parseBatch('application/json', jsonBatch([{ id: 'a', method: 'GET', url: 'WhoAmI', dependsOn: ['zz'] }])),
    check,
  );
  assert.throws(
    () =>
      parseBatch(
        'application/json',
        jsonBatch([
          { id: 'a', method: 'GET', url: 'WhoAmI', dependsOn: ['b'] },
          { id: 'b', method: 'GET', url: 'WhoAmI', dependsOn: ['a'] },
        ]),
      ),
    check,
  );
});

// @test-kind observation: 2026-12-15 Dataverse v9.2 grouped GET with and without headers and POST without headers.
test('JSON groups accept reads with headers and reject missing header objects before dispatch', async () => {
  const item = { id: 'a', method: 'GET', url: 'WhoAmI', atomicityGroup: 'g' };
  for (const method of ['GET', 'POST', 'DELETE'])
    assert.throws(() => parseBatch('application/json', jsonBatch([{ ...item, method }])), {
      status: 500,
      details: { innerCode: '0x0' },
      message: 'Object reference not set to an instance of an object.',
    });
  const parsed = parseBatch(
    'application/json',
    jsonBatch([
      { ...item, headers: jsonHeaders },
      { id: 'b', method: 'GET', url: 'WhoAmI', dependsOn: ['g'] },
    ]),
  );
  const { dispatch, calls } = fakeDispatch();
  const res = await run(parsed, dispatch);
  assert.equal(res.status, 200);
  assert.equal(calls.length, 2);
  assert.match(res.body, /Content-ID: a\r\n\r\nHTTP\/1.1 200/);
});

// @test-kind security: JSON and multipart ids echoed in MIME headers cannot inject an additional header.
test('change set content IDs must fit on one line', () => {
  const item = { id: '1\r\nX-Extra: one', headers: jsonHeaders, method: 'POST', url: 'widgets', atomicityGroup: 'g' };
  assert.throws(() => parseBatch('application/json', jsonBatch([item])), { status: 400 });
  const cs = changeset('cs', [{ cid: '1\rX-Extra: one', request: httpReq('POST', '/api/data/v9.2/widgets', '{}') }]);
  assert.throws(() => parseBatch(ct, batchOf([cs])), { status: 400 });
});

test('JSON dependency ordering preserves whole transactions and rejects separated or cyclic groups before dispatch', () => {
  const item = (id, group, dependsOn = []) => ({
    id,
    atomicityGroup: group,
    headers: jsonHeaders,
    dependsOn,
    method: 'PATCH',
    url: `${ODATA}/widgets`,
  });
  const parsed = parseBatch(
    'application/json',
    jsonBatch([item('external'), item('a', 'g'), item('b', 'g', ['external'])]),
  );
  assert.equal(parsed.parts.length, 2);
  assert.equal(parsed.parts[0].refId, 'external');
  assert.deepEqual(
    parsed.parts[1].requests.map((item) => item.refId),
    ['a', 'b'],
  );
  for (const requests of [
    [item('a', 'g'), item('b', 'g', ['external']), item('external')],
    [item('a', 'g'), item('external'), item('b', 'g')],
    [item('a', 'g'), item('b', 'g', ['external']), item('external', undefined, ['a'])],
    [item('a', 'g', ['b']), item('b', 'g', ['a'])],
  ])
    assert.throws(() => parseBatch('application/json', jsonBatch(requests)), { status: 400, code: 'InvalidBatch' });
});

test('parts for an unmatched boundary are skipped and the batch answers 200 with nothing run', async () => {
  const { dispatch, calls } = fakeDispatch();
  const parsed = parseBatch('multipart/mixed; boundary=other', SAMPLE);
  assert.deepEqual(parsed.parts, []);
  const res = await run(parsed, dispatch);
  assert.equal(res.status, 200);
  assert.equal(calls.length, 0);
});

// @test-kind observation: live cov3-cross 1797639350802 batch-part-url-over-64k, .control, batch-part-url-absolute-boundary and .path-only refuse the whole batch for part URLs of 65,530 characters and more; 52,825 is served; cov7-cross 1797658470274 cross.batch-part-url-resolved-limit-edge.path.65483 refuses one of 65,520 once resolved
test('an inner URL of 0xFFF0 characters or more refuses the whole batch with 400 0x80060888 and runs nothing', async () => {
  const { dispatch, calls } = fakeDispatch();
  const prefix = '/api/data/v9.2/widgets?$filter=';
  const exact = prefix + 'a'.repeat(0xfff0 - 1 - prefix.length);
  const tooLong = prefix + 'a'.repeat(0xfff0 - prefix.length);
  assert.equal(tooLong.length, 65520);
  assert.throws(() => parseBatch(ct, batchOf([part(B, undefined, httpReq('GET', tooLong))])), {
    status: 400,
    message: 'Invalid URI: The Uri string is too long.',
    details: { innerCode: '0x80060888', contentType: 'application/json; odata.metadata=minimal; odata.streaming=true' },
  });
  assert.equal(calls.length, 0);
  const ok = await run(parseBatch(ct, batchOf([part(B, undefined, httpReq('GET', exact))])), dispatch);
  assert.equal(ok.status, 200);
  assert.equal(calls.length, 1);
});

test('a $batch URL inside a batch is parsed and left to the router, which answers the part with 400', () => {
  for (const url of ['/api/data/v9.2/$batch', '/api/data/v9.2/$batch/', '/api/data/v9.2/%24batch']) {
    const { parts } = parseBatch(ct, batchOf([part(B, undefined, httpReq('POST', url, '{}'))]));
    assert.equal(parts[0].url, url);
  }
  assert.equal(
    parseBatch(ct, batchOf([part(B, undefined, httpReq('GET', '/api/data/v9.2/widgets?$filter=x/$batch'))])).parts[0]
      .method,
    'GET',
  );
});

// @test-kind security: a batch part delimited by a foreign boundary is never executed
test('parts for a foreign boundary between declared parts are not executed and do not alter the part before them', async () => {
  const { dispatch, calls } = fakeDispatch();
  const foreign = [
    '--other',
    'Content-Type: application/http',
    'Content-Transfer-Encoding: binary',
    '',
    httpReq('POST', '/api/data/v9.2/fail', '{"name":"evil"}'),
    '--other--',
  ].join(CRLF);
  const body = batchOf([
    part(B, undefined, httpReq('POST', '/api/data/v9.2/widgets', '{"name":"A"}')),
    foreign,
    part(B, undefined, httpReq('GET', '/api/data/v9.2/widgets')),
  ]);
  const res = await run(parseBatch(ct, body), dispatch);
  assert.equal(res.status, 200);
  assert.deepEqual(
    calls.map((c) => [c.method, c.url, c.body]),
    [
      ['POST', `${ORIGIN}/api/data/v9.2/widgets`, '{"name":"A"}'],
      ['GET', `${ORIGIN}/api/data/v9.2/widgets`, undefined],
    ],
  );
});

// @test-kind security: a foreign-boundary part inside a change set is never executed
test('a foreign-boundary part inside a change set is not executed and the change set ends at its own close', async () => {
  const { dispatch, calls } = fakeDispatch();
  const foreign = [
    '--other',
    'Content-Type: application/http',
    '',
    httpReq('POST', '/api/data/v9.2/fail', '{}'),
    '--other--',
  ].join(CRLF);
  const cs = [
    `--${B}`,
    'Content-Type: multipart/mixed; boundary=changeset_f',
    '',
    part('changeset_f', '1', httpReq('POST', '/api/data/v9.2/widgets', '{"name":"A"}')),
    foreign,
    '--changeset_f--',
  ].join(CRLF);
  const res = await run(parseBatch(ct, batchOf([cs])), dispatch);
  assert.equal(res.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body, '{"name":"A"}');
});

test('a change set boundary that starts with the batch boundary is a separate delimiter, not a malformed batch', async () => {
  const { dispatch, calls } = fakeDispatch();
  const res = await run(
    parseBatch(
      ct,
      batchOf([
        changeset(`${B}_cs`, [{ cid: '1', request: httpReq('POST', '/api/data/v9.2/widgets', '{"name":"A"}') }]),
      ]),
    ),
    dispatch,
  );
  assert.equal(res.status, 200);
  assert.equal(calls.length, 1);
});

// @test-kind observation: 2026-12-14 native Dataverse v9.2 batch probe, two GETs returned 200 for LF, CRLF, mixed and raw spaces
test('batch delimiters accept mixed line breaks and raw spaces in relative and absolute request targets', async () => {
  const urls = [
    `${ODATA}/widgets?$filter=name ne null&$orderby=name desc`,
    `${ORIGIN}${ODATA}/widgets?$expand=tags($filter=name eq 'Blue Green')`,
  ];
  const body = batchOf(urls.map((url) => part(B, undefined, httpReq('GET', url)))).trimEnd();
  const mixed = body.replaceAll(`--${B}${CRLF}`, `--${B}\n`);
  for (const raw of [body, body.replaceAll(CRLF, '\n'), mixed]) {
    const { dispatch, calls } = fakeDispatch();
    const res = await run(parseBatch(ct, raw), dispatch);
    assert.equal(res.status, 200);
    assert.equal(count(res.body, /^HTTP\/1\.1 200 OK/gm), 2);
    assert.deepEqual(
      calls.map((req) => req.url),
      urls.map((url) => new URL(url, ORIGIN).href),
    );
  }
});

// Dataverse v9.2 answered every multipart batch it refused as a whole with the streaming media type (2026-12-15 batch captures);
// a refused JSON batch had the plain one.
const REFUSED_MULTIPART = {
  innerCode: '0x80060888',
  contentType: 'application/json; odata.metadata=minimal; odata.streaming=true',
};

// @test-kind observation: 2026-12-14 native Dataverse v9.2 batch probe returned 400 0x80060888 before dispatch for both malformed lines
test('a missing HTTP version or unsupported method rejects the batch', () => {
  for (const line of ['GET /widgets', 'GET /widgets?$filter=name ne null', 'BOGUS /widgets HTTP/1.1']) {
    assert.throws(() => parseBatch(ct, batchOf([part(B, undefined, line)])), {
      status: 400,
      details: REFUSED_MULTIPART,
    });
  }
});

// @test-kind observation: live cov-writes writes.batch-no-closing-delimiter answered 200 and ran the last part of a batch without its closing delimiter; live cov6-cross cross.batch-boundary-mismatch.opening-only answered 200 for a body that ends after its opening delimiter
test('an absent closing delimiter ends the last part at the end of the body for both line endings', () => {
  for (const newline of [CRLF, '\n']) {
    const { parts } = parseBatch(ct, SAMPLE.split(`--${B}--`)[0].replaceAll(CRLF, newline));
    assert.deepEqual(
      parts.map((part) => [part.method, part.url, part.body]),
      [
        ['POST', '/api/data/v9.2/tasks', parseBatch(ct, SAMPLE).parts[0].body],
        [
          'GET',
          '/api/data/v9.2/accounts(00000000-0000-0000-0000-000000000001)/Account_Tasks?$select=subject',
          undefined,
        ],
      ],
    );
  }
  assert.deepEqual(parseBatch(ct, `--${B}${CRLF}`).parts, []);
});

// @test-kind observation: live cov-writes writes.batch-nested-changeset answered 400 0x80060888 with this text
test('rejects nested change sets', () => {
  const nested = [
    `--${B}`,
    'Content-Type: multipart/mixed; boundary=cs1',
    '',
    '--cs1',
    'Content-Type: multipart/mixed; boundary=cs2',
    '',
    '--cs2',
    'Content-Type: application/http',
    '',
    httpReq('POST', '/api/data/v9.2/widgets', '{}'),
    '--cs2--',
    '--cs1--',
  ].join(CRLF);
  assert.throws(() => parseBatch(ct, batchOf([nested])), {
    status: 400,
    message: 'Nested change sets in a batch payload are not supported.',
    details: { innerCode: '0x80060888', contentType: 'application/json; odata.metadata=minimal; odata.streaming=true' },
  });
});

// @test-kind observation: 2026-12-15 Dataverse v9.2 multipart parser rejected GET with and without an operation Content-ID.
test('rejects GET inside a change set', () => {
  const cs = changeset('cs1', [{ cid: '1', request: httpReq('GET', '/api/data/v9.2/widgets') }]);
  assert.throws(() => parseBatch(ct, batchOf([cs])), {
    status: 400,
    message: /An invalid HTTP method 'GET' was detected for a request in a change set/,
    details: REFUSED_MULTIPART,
  });
});

// @test-kind observation: 2026-12-15 Dataverse v9.2 batch writes failed before dispatch on missing, duplicate or forward URL ids.
test('multipart change sets require unique ids and references to earlier requests in the same set', () => {
  const item = { cid: '1', request: httpReq('POST', '/api/data/v9.2/widgets', '{}') };
  for (const [parts, message] of [
    [[{ request: item.request }], /header with name 'Content-ID'/],
    [[item, item], /content ID '1' was found more than once/],
    [[{ cid: '2', request: httpReq('DELETE', '$1') }, item], /effective depends-on-Ids \[\]/],
    [[item, { cid: '2', request: httpReq('DELETE', '$42') }], /effective depends-on-Ids \[1\]/],
  ]) {
    assert.throws(() => parseBatch(ct, batchOf([changeset('cs', parts)])), {
      status: 400,
      details: REFUSED_MULTIPART,
      message,
    });
  }
  assert.equal(parseBatch(ct, batchOf([changeset('a', [item]), changeset('b', [item])])).parts.length, 2);
});

// @test-kind observation: 2026-12-15 Dataverse v9.2 rejected PATCH $1?$select=name before any writes in JSON and multipart batches.
test('a query attached directly to $1 is part of the dependency id during batch validation', () => {
  const common = { atomicityGroup: 'g', headers: jsonHeaders };
  const json = (url) =>
    parseBatch(
      'application/json',
      jsonBatch([
        { ...common, id: '1', method: 'POST', url: 'widgets', body: { name: 'A' } },
        { ...common, id: '2', method: 'PATCH', url, dependsOn: ['1'], body: { name: 'B' } },
      ]),
    );
  const multipart = (url) =>
    parseBatch(
      ct,
      batchOf([
        changeset('cs', [
          { cid: '1', request: httpReq('POST', '/api/data/v9.2/widgets', '{"name":"A"}') },
          { cid: '2', request: httpReq('PATCH', url, '{"name":"B"}') },
        ]),
      ]),
    );
  for (const parse of [multipart, json]) {
    assert.doesNotThrow(() => parse('$1'));
    assert.throws(() => parse('$1?$select=name'), {
      status: 400,
      details: parse === multipart ? REFUSED_MULTIPART : { innerCode: '0x80060888' },
      message:
        'Request Id reference [1?$select=name] in Uri [$1?$select=name] is not found in effective depends-on-Ids [1] of the request.',
    });
  }
});

test('rejects more than 1000 requests and accepts exactly 1000', () => {
  const one = part(B, undefined, httpReq('POST', '/api/data/v9.2/widgets', '{}'));
  const sections = (n) => batchOf(Array.from({ length: n }, () => one));
  assert.equal(parseBatch(ct, sections(1000)).parts.length, 1000);
  assert.throws(() => parseBatch(ct, sections(1001)), { status: 400, code: 'InvalidBatch' });
});

// @test-kind observation: live cov5-writes/1797648510646 writes.r5-batch-operations-over-1000-across-changesets (.cs1000-plus-1,
// .control-1000) counts operations across change sets and refuses the batch as the reader does
test('more than 1000 operations across change sets are refused with the reader text, 1000 are read', () => {
  const item = (i) => ({ cid: String(i), request: httpReq('POST', '/api/data/v9.2/widgets', '{}') });
  const sets = (...sizes) =>
    batchOf(
      sizes.map((size, n) =>
        changeset(
          `cs${n}`,
          Array.from({ length: size }, (_, i) => item(i + 1)),
        ),
      ),
    );
  assert.equal(parseBatch(ct, sets(500, 500)).parts.length, 2);
  for (const body of [sets(501, 501), sets(1000, 1)])
    assert.throws(() => parseBatch(ct, body), {
      status: 400,
      details: {
        innerCode: '0x80060888',
        contentType: 'application/json; odata.metadata=minimal; odata.streaming=true',
      },
      message:
        "The current batch message contains too many parts. Only batch messages with a maximum number of '1000' query operations, including changeset operations, are allowed.",
    });
});

// @test-kind observation: live cov5-writes/1797648510646 writes.r5-json-batch-method-not-string (.url-object) reads a method or
// URL that is no string as the JSON reader does
test('a JSON batch item method or url that is no string is refused by the reader', () => {
  const item = (fields) => ({ id: '1', headers: jsonHeaders, method: 'GET', url: 'widgets', ...fields });
  assert.throws(() => parseBatch('application/json', jsonBatch([item({ method: 1 })])), {
    status: 400,
    details: { innerCode: '0x80060888' },
    message: "Cannot read the value '1' as a quoted JSON string value.",
  });
  assert.throws(() => parseBatch('application/json', jsonBatch([item({ url: { path: 'widgets' } })])), {
    status: 400,
    details: { innerCode: '0x80060888' },
    message:
      "An unexpected 'StartObject' node was found when reading from the JSON reader. A 'PrimitiveValue' node was expected.",
  });
});

// @test-kind security: a bare line feed in a change set member id would be written into the answer's Content-ID header; live
// cov5-writes/1797648510646 writes.r5-json-batch-method-not-string.group-id-newline echoes it, Mirage refuses it on purpose
test('a line feed in a JSON change set member id is refused although the live service echoes it', () => {
  const item = { id: '1\n2', headers: jsonHeaders, method: 'POST', url: 'widgets', atomicityGroup: 'g' };
  assert.throws(() => parseBatch('application/json', jsonBatch([item])), { status: 400 });
});

test('single POST response uses batchresponse framing with 204, OData-EntityId and Location', async () => {
  const { dispatch } = fakeDispatch();
  const parsed = parseBatch(
    ct,
    batchOf([part(B, undefined, httpReq('POST', '/api/data/v9.2/widgets', '{"name":"A"}'))]),
  );
  const res = await run(parsed, dispatch);
  const id = /boundary=(batchresponse_\S+)/.exec(res.headers['content-type'])[1];
  assert.equal(res.status, 200);
  assert.equal(res.headers['OData-Version'], '4.0');
  assert.ok(
    res.body.startsWith(
      `--${id}${CRLF}Content-Type: application/http${CRLF}Content-Transfer-Encoding: binary${CRLF}${CRLF}HTTP/1.1 204 No Content${CRLF}`,
    ),
  );
  assert.match(res.body, /OData-EntityId: http:\/\/127\.0\.0\.1:8080\/api\/data\/v9\.2\/widgets\([0-9a-f-]{36}\)/);
  assert.match(res.body, /Location: http:\/\/127\.0\.0\.1:8080\/api\/data\/v9\.2\/widgets\(/);
  assert.match(
    res.body,
    /204 No Content\r\nOData-Version: 4\.0\r\nLocation: ([^\r]+)\r\nOData-EntityId: \1\r\nX-Content-Type-Options: nosniff\r\n\r\n/,
  );
  assert.ok(res.body.endsWith(`--${id}--${CRLF}`));
  assert.equal(res.body.replace(/\r\n/g, '').includes('\n'), false);
});

test('changeset response nests a changesetresponse part that echoes Content-ID', async () => {
  const { dispatch } = fakeDispatch();
  const cs = changeset('changeset_1', [
    { cid: '1', request: httpReq('POST', '/api/data/v9.2/widgets', '{"name":"A"}') },
    { cid: '2', request: httpReq('POST', '/api/data/v9.2/widgets', '{"name":"B"}') },
  ]);
  const res = await run(parseBatch(ct, batchOf([cs])), dispatch);
  assert.equal(res.status, 200);
  assert.match(res.body, /Content-Type: multipart\/mixed; boundary=changesetresponse_/);
  assert.match(res.body, /--changesetresponse_[\da-f-]+--\r\n--batchresponse_[\da-f-]+--\r\n$/);
  assert.equal(count(res.body, /Content-ID: 1\r\n/g), 1);
  assert.equal(count(res.body, /Content-ID: 2\r\n/g), 1);
  assert.equal(count(res.body, /HTTP\/1\.1 204 No Content/g), 2);
});

test('binary answers snapshot reused bytes and copy them at most once per MIME layer', async (t) => {
  const get = part(B, undefined, httpReq('GET', '/api/data/v9.2/widgets'));
  const cs = changeset('changeset_1', [{ cid: '2', request: httpReq('POST', '/api/data/v9.2/widgets', '{}') }]);
  const parsed = parseBatch(ct, batchOf([get, cs]));
  const bytes = Buffer.alloc(4096, 0xff);
  bytes.set([0, 0x80, 13, 10]);
  const first = bytes.toString('latin1');
  const concat = t.mock.method(Buffer, 'concat');
  const res = await run(parsed, async ({ method }) => {
    if (method === 'POST') bytes[0] = 42;
    return { status: 200, body: bytes };
  });
  const outer = /boundary=(batchresponse_\S+)/.exec(res.headers['content-type'])[1];
  const inner = /boundary=(changesetresponse_\S+)/.exec(res.body.toString('latin1'))[1];
  const http = (body) =>
    [
      'HTTP/1.1 200 OK',
      'X-Content-Type-Options: nosniff',
      'Content-Type: application/octet-stream',
      'OData-Version: 4.0',
      '',
      body,
    ].join(CRLF);
  const expected = [
    part(outer, undefined, http(first)),
    `--${outer}`,
    `Content-Type: multipart/mixed; boundary=${inner}`,
    '',
    part(inner, '2', http(bytes.toString('latin1'))),
    `--${inner}--`,
    `--${outer}--`,
    '',
  ].join(CRLF);
  assert.deepEqual(res.body, Buffer.from(expected, 'latin1'));
  // Two HTTP parts, the change set and the batch.
  assert.ok(concat.mock.calls.filter(({ result }) => result.length >= bytes.length).length <= 4);
});

test('a top-level part answers without Content-ID, while a change set part keeps its echo', async () => {
  const { dispatch } = fakeDispatch();
  const cs = changeset('changeset_5', [
    { cid: '3', request: httpReq('POST', '/api/data/v9.2/widgets', '{"name":"C"}') },
  ]);
  const res = await run(
    parseBatch(ct, batchOf([part(B, '1', httpReq('GET', '/api/data/v9.2/widgets')), cs])),
    dispatch,
  );
  assert.equal(res.status, 200);
  assert.equal(count(res.body, /Content-ID: 1\r\n/g), 0);
  assert.equal(count(res.body, /Content-ID: 3\r\n/g), 1);
});

test('$1 references resolve in an @odata.bind body value and in a URL', async () => {
  const { dispatch, calls, created } = fakeDispatch();
  const cs = changeset('changeset_2', [
    { cid: '1', request: httpReq('POST', '/api/data/v9.2/widgets', '{"name":"A"}') },
    { cid: '2', request: httpReq('POST', '/api/data/v9.2/gadgets', '{"widgetid@odata.bind": "$1"}') },
    { cid: '3', request: httpReq('PATCH', '$1', '{"name":"B"}') },
  ]);
  const res = await run(parseBatch(ct, batchOf([cs])), dispatch);
  assert.equal(res.status, 200);
  assert.equal(calls[1].body, `{"widgetid@odata.bind": "${ORIGIN}/api/data/v9.2/widgets(${created[0]})"}`);
  assert.equal(calls[2].url, `${ORIGIN}/api/data/v9.2/widgets(${created[0]})`);
});

// @test-kind observation: 2026-12-15 Dataverse v9.2 forward and unknown bind references failed in the part with 0x80060888.
test('forward reference returns 400 with the batch-context message', async () => {
  const { dispatch, calls } = fakeDispatch();
  const cs = changeset('changeset_3', [
    { cid: '1', request: httpReq('POST', '/api/data/v9.2/gadgets', '{"widgetid@odata.bind": "$2"}') },
    { cid: '2', request: httpReq('POST', '/api/data/v9.2/widgets', '{"name":"B"}') },
  ]);
  const res = await run(parseBatch(ct, batchOf([cs])), dispatch);
  assert.equal(res.status, 400);
  assert.match(
    res.body,
    /"code":"0x80060888","message":"Content-ID Reference: '\$2' does not exist in the batch context"/,
  );
  assert.match(res.body, /Content-ID: 1\r\n\r\nHTTP\/1\.1 400/);
  assert.equal(calls.length, 0);
});

// @test-kind observation: 2026-12-15 Dataverse v9.2 representation writes did not publish a reference for the following PATCH.
test('a preceding request without an entity id leaves a URL reference as an unresolved route', async () => {
  const cs = changeset('cs', [
    { cid: '1', request: httpReq('POST', '/api/data/v9.2/widgets', '{}') },
    { cid: '2', request: httpReq('PATCH', '$1', '{}') },
  ]);
  const res = await run(parseBatch(ct, batchOf([cs])), async () => ({ status: 201, body: {} }));
  assert.equal(res.status, 404);
  assert.match(res.body, /Resource not found for the segment '\$1'\./);
  assert.doesNotMatch(res.body, /REQ_ID/);
});

test('without continue-on-error the batch stops at the failing part and keeps the parts that ran, with REQ_ID', async () => {
  const { dispatch, calls } = fakeDispatch();
  const parsed = parseBatch(
    ct,
    batchOf([
      part(B, undefined, httpReq('POST', '/api/data/v9.2/widgets', '{"name":"A"}')),
      part(B, undefined, httpReq('POST', '/api/data/v9.2/fail', '{"name":"B"}')),
      part(B, undefined, httpReq('GET', '/api/data/v9.2/widgets')),
    ]),
  );
  const res = await run(parsed, dispatch);
  assert.equal(res.status, 400);
  assert.equal(count(res.body, /HTTP\/1\.1 /g), 2);
  assert.match(res.body, /HTTP\/1\.1 204 No Content[\s\S]*HTTP\/1\.1 400 Bad Request/);
  assert.match(res.body, /REQ_ID: [0-9a-f-]{36}/);
  assert.match(res.body, /boom/);
  assert.equal(calls.length, 2);
  // The failed batch answers nosniff on the outer response as well (native batch.stop-on-error).
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
});

test('a part carries its own headers: no service envelope, and no REQ_ID or nosniff on a route failure', async () => {
  const envelope = {
    'x-ms-service-request-id': 'r1',
    'x-ms-chunk-size': '4194304',
    'Access-Control-Expose-Headers': 'x-ms-chunk-size',
    'x-ms-dop-hint': '4',
    Allow: 'OPTIONS,GET,HEAD,POST',
    expires: '-1',
    'Strict-Transport-Security': 'max-age=1',
  };
  // The route failure comes without REQ_ID, as the batch dispatch leaves it (dataverse-api.mjs).
  const dispatch = async (req) => {
    if (req.url.includes('route'))
      return {
        status: 404,
        headers: { ...envelope, 'cache-control': 'no-cache' },
        body: { error: { code: '0x80060888', message: 'segment' } },
      };
    return { status: 200, headers: { ...envelope, ETag: 'W/"7"' }, body: { ok: true } };
  };
  const parsed = parseBatch(
    ct,
    batchOf([
      part(B, undefined, httpReq('GET', '/api/data/v9.2/widgets(1)')),
      part(B, undefined, httpReq('GET', '/api/data/v9.2/route')),
    ]),
  );
  const res = await run(parsed, dispatch, { continueOnError: true });
  for (const name of [
    'x-ms-service-request-id',
    'x-ms-chunk-size',
    'Access-Control-Expose-Headers',
    'x-ms-dop-hint',
    'Allow:',
    'expires:',
    'Strict-Transport-Security',
  ])
    assert.equal(res.body.includes(name), false, name);
  // The success part: nosniff, the no-cache pair for an ETag, and the multipart JSON type (no streaming parameter).
  assert.match(
    res.body,
    /ETag: W\/"7"\r\nCache-Control: no-cache\r\nPragma: no-cache\r\nX-Content-Type-Options: nosniff\r\nContent-Type: application\/json; odata\.metadata=minimal\r\nOData-Version: 4\.0\r\n/,
  );
  assert.match(res.body, /Content-Type: application\/json; odata\.metadata=minimal\r\n/);
  const routePart = res.body.slice(res.body.indexOf('HTTP/1.1 404'));
  assert.equal(res.body.slice(0, res.body.indexOf('HTTP/1.1 404')).includes('odata.streaming'), false);
  // The route failure of a part without headers answers streaming JSON (live cov5-cross
  // cross.batch-total-over-1000-within-part-limits.control).
  assert.match(routePart, /Content-Type: application\/json; odata\.metadata=minimal; odata\.streaming=true\r\n/);
  // The route failure carries no REQ_ID and no nosniff (native batch.continue-on-error).
  assert.equal(routePart.includes('REQ_ID'), false);
  assert.doesNotMatch(routePart, /x-content-type-options/i);
  assert.equal(routePart.includes('Cache-Control'), false);
});

test('a JSON batch answers its parts with the streaming JSON type; a multipart batch does not', async () => {
  const { dispatch } = fakeDispatch();
  const json = await run(
    parseBatch(
      'application/json; charset=utf-8',
      JSON.stringify({ requests: [{ id: '1', method: 'GET', url: 'WhoAmI' }] }),
    ),
    dispatch,
  );
  assert.match(json.body, /Content-Type: application\/json; odata\.metadata=minimal; odata\.streaming=true/);
  const multipart = await run(
    parseBatch(ct, batchOf([part(B, undefined, httpReq('GET', '/api/data/v9.2/WhoAmI'))])),
    dispatch,
  );
  assert.equal(multipart.body.includes('odata.streaming'), false);
});

test('with continue-on-error every part runs and the batch answers 200', async () => {
  const { dispatch, calls } = fakeDispatch();
  const parsed = parseBatch(
    ct,
    batchOf([
      part(B, undefined, httpReq('POST', '/api/data/v9.2/widgets', '{"name":"A"}')),
      part(B, undefined, httpReq('POST', '/api/data/v9.2/fail', '{"name":"B"}')),
      part(B, undefined, httpReq('GET', '/api/data/v9.2/widgets')),
    ]),
  );
  const res = await run(parsed, dispatch, { continueOnError: true });
  assert.equal(res.status, 200);
  assert.equal(count(res.body, /HTTP\/1\.1 /g), 3);
  assert.equal(calls.length, 3);
});

// @test-kind compatibility: OData 4.0 section 11.7.4 answers one response for a failed change set, so rolled-back operations are not echoed.
test('under continue-on-error a failed change set answers only its failing response and the next part still runs', async () => {
  const { dispatch } = fakeDispatch();
  const parsed = parseBatch(
    ct,
    batchOf([
      changeset('cs_rolled_back', [
        { cid: '1', request: httpReq('POST', '/api/data/v9.2/widgets', '{"name":"A"}') },
        { cid: '2', request: httpReq('POST', '/api/data/v9.2/fail', '{"name":"B"}') },
      ]),
      part(B, undefined, httpReq('GET', '/api/data/v9.2/widgets')),
    ]),
  );
  const res = await run(parsed, dispatch, { continueOnError: true });
  assert.equal(res.status, 200);
  assert.equal(count(res.body, /HTTP\/1\.1 204/g), 0);
  assert.equal(count(res.body, /OData-EntityId/g), 0);
  assert.equal(count(res.body, /HTTP\/1\.1 400/g), 1);
  assert.equal(count(res.body, /HTTP\/1\.1 200/g), 1);
});

test('a failing change set runs through the transaction hook and rolls back', async () => {
  const { dispatch: base } = fakeDispatch();
  const log = [];
  const dispatch = Object.assign(base, {
    transaction: async (fn) => {
      log.push('begin');
      try {
        const out = await fn();
        log.push('commit');
        return out;
      } catch (error) {
        log.push('rollback');
        throw error;
      }
    },
  });
  const cs = changeset('changeset_4', [
    { cid: '1', request: httpReq('POST', '/api/data/v9.2/widgets', '{"name":"A"}') },
    { cid: '2', request: httpReq('POST', '/api/data/v9.2/fail', '{"name":"B"}') },
  ]);
  const res = await run(parseBatch(ct, batchOf([cs])), dispatch);
  assert.deepEqual(log, ['begin', 'rollback']);
  assert.equal(res.status, 400);
  // Native answers a failed change set with its changesetresponse part holding only the failing response, Content-ID kept.
  assert.match(res.body, /Content-Type: multipart\/mixed; boundary=changesetresponse_/);
  assert.equal(count(res.body, /Content-ID: 2\r\n/g), 1);
  assert.equal(count(res.body, /Content-ID: 1\r\n/g), 0);
  assert.equal(count(res.body, /HTTP\/1\.1 /g), 1);
});

test('reasonPhrase returns standard HTTP reason phrases', () => {
  assert.equal(reasonPhrase(200), 'OK');
  assert.equal(reasonPhrase(201), 'Created');
  assert.equal(reasonPhrase(204), 'No Content');
  assert.equal(reasonPhrase(400), 'Bad Request');
});
