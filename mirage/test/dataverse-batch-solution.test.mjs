// @test-kind observation+contract: Dataverse v9.2 sandbox EntityDefinitions, direct and bulk intersect writes and LF batch results on 2026-12-14. Invented Solution verifies local routing and readbacks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { inspectMultipart } from '../dataverse-parity.mjs';
import { entityXml, relationshipsXml, solutionWebApi } from './support/solution-web-api.mjs';

async function fixture(t, mixed = false) {
  const definition = (table) =>
    entityXml({ table, set: table + 's', name: 'name', attributes: [['name', 'nvarchar']] });
  const api = await solutionWebApi({
    'Entities/widget/Entity.xml': definition('widget'),
    'Entities/gadget/Entity.xml': definition('gadget'),
    'Other/Relationships.xml': relationshipsXml([
      {
        type: 'ManyToMany',
        schemaName: 'new_widgets_gadgets',
        first: 'widget',
        second: 'gadget',
        intersect: 'new_widget_gadget',
      },
    ]),
  });
  t.after(api.close);
  const batch = async (lines) => {
    const response = await api.request('$batch', {
      method: 'POST',
      headers: { 'content-type': 'multipart/mixed; boundary=batch' },
      body: ['--batch', ...lines, '--batch--']
        .map((line, i) => (mixed && i % 2 ? line + '\r' : line))
        .join('\n')
        .trimEnd(),
    });
    const { parts } = inspectMultipart(Buffer.from(await response.arrayBuffer()), response.headers.get('content-type'));
    return { status: response.status, parts };
  };
  return { ...api, batch };
}

async function fileFixture(t) {
  const { request, call, close } = await solutionWebApi({
    'Entities/widget/Entity.xml': entityXml({
      table: 'widget',
      set: 'widgets',
      name: 'name',
      attributes: [
        ['name', 'nvarchar'],
        ['attachment', 'file', '<MaxSizeInKB>64</MaxSizeInKB>'],
      ],
    }),
  });
  t.after(close);
  const widgetid = randomUUID();
  assert.equal((await call('widgets', { method: 'POST', body: { widgetid, name: 'File' } })).status, 204);
  const file = `widgets(${widgetid})/attachment`;
  return { file, request };
}

// @test-kind observation+compatibility: 2026-12-15 Dataverse v9.2 direct chunked starts answered 200 with an empty HTML response and a 4 MiB limit.
test('chunked upload initiation does not require a file body or media type', async (t) => {
  const { file, request } = await fileFixture(t);
  const start = await request(file + '?x-ms-file-name=test.bin', {
    method: 'PATCH',
    headers: { 'x-ms-transfer-mode': 'chunked' },
  });
  assert.equal(start.status, 200);
  assert.equal(start.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(start.headers.get('accept-ranges'), 'bytes');
  assert.equal(start.headers.get('x-ms-chunk-size'), '4194304');
  assert.equal(start.headers.get('access-control-expose-headers'), 'x-ms-chunk-size');
  assert.equal((await start.arrayBuffer()).byteLength, 0);
  const location = new URL(start.headers.get('location'));
  assert.ok(location.searchParams.get('sessiontoken'));
  const bytes = Buffer.from('00ff80', 'hex');
  const end = await request(file + location.search, {
    method: 'PATCH',
    headers: { 'content-type': 'application/octet-stream', 'content-range': 'bytes 0-2/3' },
    body: bytes,
  });
  assert.equal(end.status, 204);
  assert.deepEqual(Buffer.from(await (await request(file + '/$value')).arrayBuffer()), bytes);
});

// @test-kind observation: 2026-12-15 Dataverse v9.2 multipart chunked upload response headers, order and binary readback.
test('a multipart chunked upload returns ordered transfer headers and commits the bytes', async (t) => {
  const { file, request } = await fileFixture(t);
  async function patch(suffix, headers, payload = Buffer.alloc(0)) {
    const prefix = [
      '--transfer',
      'Content-Type: application/http',
      'Content-Transfer-Encoding: binary',
      '',
      `PATCH /api/data/v9.2/${file}${suffix} HTTP/1.1`,
      ...headers,
      '',
      '',
    ].join('\r\n');
    const reply = await request('$batch', {
      method: 'POST',
      headers: { 'Content-Type': 'multipart/mixed; boundary=transfer' },
      body: Buffer.concat([Buffer.from(prefix), payload, Buffer.from('\r\n--transfer--\r\n')]),
    });
    assert.equal(reply.status, 200);
    const bytes = Buffer.from(await reply.arrayBuffer());
    const [part] = inspectMultipart(bytes, reply.headers.get('content-type')).parts;
    const names = bytes
      .toString('latin1')
      .split('\r\n\r\n')[1]
      .split('\r\n')
      .slice(1)
      .map((line) => line.split(':')[0]);
    assert.equal(part.bytes, 0);
    return { ...part, names };
  }
  const init = await patch('?x-ms-file-name=test.bin', ['x-ms-transfer-mode: chunked']);
  assert.equal(init.status, 200);
  assert.deepEqual(init.names, [
    'OData-Version',
    'Location',
    'Accept-Ranges',
    'x-ms-chunk-size',
    'Access-Control-Expose-Headers',
    'X-Content-Type-Options',
  ]);
  assert.equal(init.responseHeaders['accept-ranges'], 'bytes');
  assert.equal(init.responseHeaders['x-ms-chunk-size'], '4194304');
  assert.equal(init.responseHeaders['access-control-expose-headers'], 'x-ms-chunk-size');
  const location = new URL(init.responseHeaders.location);
  assert.ok(location.searchParams.has('sessiontoken'));
  const body = Buffer.from('00ff807f42', 'hex');
  const end = await patch(
    location.search,
    ['Content-Type: application/octet-stream', 'Content-Range: bytes 0-4/5'],
    body,
  );
  assert.equal(end.status, 204);
  assert.deepEqual(end.names, ['OData-Version', 'X-Content-Type-Options']);
  assert.deepEqual(Buffer.from(await (await request(file + '/$value')).arrayBuffer()), body);
});

// @test-kind observation: 2026-12-15 Dataverse v9.2 accepted octet-stream file PATCH and rejected other media types both directly and in multipart requests.
test('file uploads reject unsupported content types without persisting data', async (t) => {
  const { file, request } = await fileFixture(t);
  const bytes = Buffer.from('255044462d312e370a00ff807f42', 'hex');
  for (const [type, data, status, code] of [
    ['application/pdf', bytes, 415, ''],
    ['text/plain', Buffer.from('sample text'), 415, ''],
    [null, bytes, 400, '0x80048d19'],
    ['application/json', Buffer.from('{"relation@odata.bind":"$9"}'), 400, '0x80048d19'],
    ['application/json', Buffer.from('{"value":"AAECAwQ="}'), 500, '0x0'],
  ]) {
    const url = file + '?x-ms-file-name=sample.pdf';
    const direct = await request(url, { method: 'PATCH', headers: type ? { 'Content-Type': type } : {}, body: data });
    assert.equal(direct.status, status);
    assert.equal((await direct.json()).error.code, code);
    assert.equal((await request(file + '/$value')).status, 404);
    const head = [
      '--raw',
      'Content-Type: application/http',
      'Content-Transfer-Encoding: binary',
      '',
      `PATCH /api/data/v9.2/${file} HTTP/1.1`,
      'x-ms-file-name: sample.pdf',
      ...(type ? [`Content-Type: ${type}`] : []),
      '',
      '',
    ].join('\r\n');
    const response = await request('$batch', {
      method: 'POST',
      headers: { 'Content-Type': 'multipart/mixed; boundary=raw' },
      body: Buffer.concat([Buffer.from(head), data, Buffer.from('\r\n--raw--\r\n')]),
    });
    assert.equal(response.status, status);
    const [part] = inspectMultipart(
      Buffer.from(await response.arrayBuffer()),
      response.headers.get('content-type'),
    ).parts;
    assert.equal(part.status, status);
    assert.equal(part.json.error.code, code);
    if (status === 415)
      assert.equal(
        part.json.error.message,
        `The request entity's media type '${type}' is not supported for this resource.`,
      );
    assert.equal((await request(file + '/$value')).status, 404);
  }
});

// @test-kind observation: 2026-12-15 Dataverse v9.2 preserved binary file bytes across standalone and grouped PATCH, GET and Range.
test('multipart file parts preserve binary request and response bodies', async (t) => {
  const { file, request } = await fileFixture(t);
  const bytes = Buffer.from('00ff807f42', 'hex');
  const part = async (method, headers, body = Buffer.alloc(0), grouped = false) => {
    const prefix = [
      '--raw',
      ...(grouped ? ['Content-Type: multipart/mixed; boundary=cs', '', '--cs'] : []),
      'Content-Type: application/http',
      'Content-Transfer-Encoding: binary',
      ...(grouped ? ['Content-ID: 1'] : []),
      '',
      `${method} /api/data/v9.2/${file}${method === 'GET' ? '/$value' : ''} HTTP/1.1`,
      ...headers,
      '',
      '',
    ].join('\r\n');
    const res = await request('$batch', {
      method: 'POST',
      headers: { 'Content-Type': 'multipart/mixed; boundary=raw' },
      body: Buffer.concat([
        Buffer.from(prefix),
        body,
        Buffer.from(grouped ? '\r\n--cs--\r\n--raw--\r\n' : '\r\n--raw--\r\n'),
      ]),
    });
    assert.equal(res.status, 200);
    const [outer] = inspectMultipart(Buffer.from(await res.arrayBuffer()), res.headers.get('content-type')).parts;
    return grouped ? outer.multipart.parts[0] : outer;
  };
  for (const grouped of [false, true]) {
    const uploaded = await part(
      'PATCH',
      ['Content-Type: application/octet-stream', 'x-ms-file-name: probe.bin'],
      bytes,
      grouped,
    );
    assert.equal(uploaded.status, 204);
    const direct = await request(file + '/$value');
    assert.equal(direct.status, 200);
    assert.deepEqual(Buffer.from(await direct.arrayBuffer()), bytes);
    for (const [headers, status, expected] of [
      [[], 200, bytes],
      [['Range: bytes=1-3'], 206, bytes.subarray(1, 4)],
    ]) {
      const read = await part('GET', headers);
      assert.equal(read.status, status);
      assert.equal(read.bytes, expected.length);
      assert.equal(read.bodySha256, createHash('sha256').update(expected).digest('hex'));
      assert.equal(read.responseHeaders['x-ms-file-name'], 'probe.bin');
    }
    assert.equal((await request(file, { method: 'DELETE' })).status, 204);
    assert.equal((await request(file + '/$value')).status, 404);
  }
});

test('Solution N:N entity sets agree across metadata, direct reads and multipart reads', async (t) => {
  const { base, call, request, batch } = await fixture(t);
  for (const [logical, set] of [
    ['new_widget_gadget', 'new_widget_gadgetset'],
    ['systemuserroles', 'systemuserrolescollection'],
  ]) {
    const result = await call(`EntityDefinitions(LogicalName='${logical}')?$select=EntitySetName`);
    assert.equal(result.body.EntitySetName, set);
  }
  const xml = await (await request('$metadata')).text();
  assert.match(xml, /<EntitySet Name="new_widget_gadgetset" EntityType="mscrm.new_widget_gadget"/);
  const widgetid = randomUUID(),
    gadgetid = randomUUID();
  const post = (path, body) => call(path, { method: 'POST', body });
  assert.equal((await post('widgets', { widgetid, name: 'Linked' })).status, 204);
  assert.equal((await post('gadgets', { gadgetid, name: 'Target' })).status, 204);
  assert.equal(
    (await post(`widgets(${widgetid})/new_widgets_gadgets/$ref`, { '@odata.id': `${base}gadgets(${gadgetid})` }))
      .status,
    204,
  );
  const path = `new_widget_gadgetset?$filter=widgetid eq ${widgetid}&$select=widgetid,gadgetid&$top=1`;
  const row = await call(path);
  assert.equal(row.status, 200);
  assert.equal(row.body['@odata.context'], base + '$metadata#new_widget_gadgetset(widgetid,gadgetid)');
  assert.equal(row.body.value.length, 1);
  const [edge] = row.body.value;
  assert.equal(edge.widgetid, widgetid);
  assert.equal(edge.gadgetid, gadgetid);
  assert.ok(edge.new_widget_gadgetid);
  const result = await batch([
    'Content-Type: application/http',
    'Content-Transfer-Encoding: binary',
    '',
    `GET ${base}${path} HTTP/1.1`,
    '',
  ]);
  assert.equal(result.status, 200);
  assert.deepEqual(result.parts[0].json, row.body);
  const single = `new_widget_gadgetset(${edge.new_widget_gadgetid})`;
  const bulk = (action, id) =>
    post(`new_widget_gadgetset/Microsoft.Dynamics.CRM.${action}`, {
      Targets: [
        { '@odata.type': 'Microsoft.Dynamics.CRM.new_widget_gadget', new_widget_gadgetid: id, widgetid, gadgetid },
      ],
    });
  for (const [operation, denied] of [
    ['Create', await post('new_widget_gadgetset', { widgetid, gadgetid })],
    ['Update', await call(single, { method: 'PATCH', body: { widgetid } })],
    ['Delete', await call(single, { method: 'DELETE' })],
    ['CreateMultiple', await bulk('CreateMultiple', randomUUID())],
    ['UpdateMultiple', await bulk('UpdateMultiple', edge.new_widget_gadgetid)],
    ['CreateMultiple', await bulk('UpsertMultiple', randomUUID())],
    ['UpdateMultiple', await bulk('UpsertMultiple', edge.new_widget_gadgetid)],
  ]) {
    assert.equal(denied.status, 400);
    assert.equal(denied.body.error.code, '0x80040800');
    assert.ok(
      denied.body.error.message.includes(
        `The '${operation}' method does not support entities of type 'new_widget_gadget'`,
      ),
    );
  }
  assert.deepEqual((await call(path)).body, row.body);
  assert.equal((await call('new_widget_gadgetset')).body.value.length, 1);
});

// @test-kind observation: 2026-12-15 Dataverse v9.2 JSON body headers, cross-request URL references and direct row readbacks.
test('a JSON write needs its own content type, and a top-level id never supplies a record URL', async (t) => {
  const { call, request } = await fixture(t);
  const submit = (requests) =>
    request('$batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requests }),
    });
  const widgetid = randomUUID();
  const write = { id: '1', method: 'POST', url: 'widgets', body: { widgetid, name: 'Created' } };
  const read = () => call(`widgets(${widgetid})?$select=name`);
  const missing = await submit([write]);
  assert.equal(missing.status, 400);
  assert.match(await missing.text(), /0x80048d19.*missing or empty content type header/);
  assert.equal((await read()).status, 404);
  const invalid = await submit([{ ...write, atomicityGroup: 'g' }]);
  assert.equal(invalid.status, 500);
  assert.equal((await invalid.json()).error.code, '0x0');
  assert.equal((await read()).status, 404);
  const empty = await submit([{ ...write, atomicityGroup: 'g', headers: {} }]);
  assert.equal(empty.status, 400);
  assert.match(
    await empty.text(),
    /Content-Type: application\/json; odata\.metadata=minimal; odata\.streaming=true[\s\S]+0x80048d19/,
  );
  assert.equal((await read()).status, 404);
  const headers = { 'Content-Type': 'application/json' };
  const remove = { id: '2', method: 'DELETE', url: '$1', headers, dependsOn: ['1'] };
  const result = await submit([{ ...write, headers }, remove]);
  assert.equal(result.status, 404);
  assert.match(await result.text(), /204 No Content[\s\S]+404 Not Found[\s\S]+segment '\$1'/);
  assert.equal((await read()).body.name, 'Created');
  const group = [
    { ...write, headers, atomicityGroup: 'g', body: { widgetid: randomUUID(), name: 'Temporary' } },
    { ...remove, atomicityGroup: 'g' },
  ];
  const committed = await submit(group);
  assert.equal(committed.status, 200);
  assert.match(await committed.text(), /Content-ID: 1\r\n\r\nHTTP\/1\.1 204[\s\S]+Content-ID: 2\r\n\r\nHTTP\/1\.1 204/);
  assert.equal((await call(`widgets(${group[0].body.widgetid})`)).status, 404);
});

// @test-kind observation: cov14-batch/1797787368514 writes.r14-batch-dependency.{part,group}-{failure,stop}, including response parts and persisted readbacks
test('JSON batch continuation runs a dependent PATCH after a failed item or group', async (t) => {
  const { call, request } = await fixture(t);
  const json = { 'Content-Type': 'application/json' };
  const missing = {
    id: '1',
    method: 'GET',
    url: `widgets(${randomUUID()})?$select=name`,
    headers: { Accept: 'application/json' },
  };
  for (const grouped of [false, true]) {
    for (const proceed of [false, true]) {
      const widgetid = randomUUID();
      assert.equal((await call('widgets', { method: 'POST', body: { widgetid, name: 'Initial' } })).status, 204);
      const url = `widgets(${widgetid})`;
      const patch = { method: 'PATCH', url, headers: { ...json, 'If-Match': '*' } };
      const requests = grouped
        ? [
            { ...patch, id: '0', body: { name: 'Rolled back' }, atomicityGroup: 'g' },
            { ...missing, atomicityGroup: 'g' },
          ]
        : [missing];
      requests.push(
        { ...patch, id: '2', body: { name: 'Dependent' }, dependsOn: [grouped ? 'g' : '1'] },
        { id: '3', method: 'GET', url: url + '?$select=name', headers: missing.headers },
      );
      const result = await request('$batch', {
        method: 'POST',
        headers: proceed ? { ...json, Prefer: 'odata.continue-on-error' } : json,
        body: JSON.stringify({ requests }),
      });
      assert.equal(result.status, proceed ? 200 : 404);
      const { parts } = inspectMultipart(Buffer.from(await result.arrayBuffer()), result.headers.get('content-type'));
      const replies = parts.flatMap((part) => part.multipart?.parts ?? [part]);
      assert.deepEqual(
        replies.map((part) => part.status),
        proceed ? [404, 204, 200] : [404],
      );
      if (proceed) assert.equal(replies[2].json.name, 'Dependent');
      assert.equal((await call(url + '?$select=name')).body.name, proceed ? 'Dependent' : 'Initial');
    }
  }
});

// @test-kind observation: 2026-12-15 Dataverse v9.2 multipart and JSON PATCH readbacks, escaped UTF-16 and text property BOM.
test('batch part JSON uses escaped code units and raw text keeps UTF-8 with a BOM', async (t) => {
  const { call, request, batch } = await fixture(t);
  const widgetid = randomUUID();
  const name = 'A"\\Ω😀\r\nB';
  const url = `widgets(${widgetid})`;
  assert.equal((await call('widgets', { method: 'POST', body: { widgetid, name } })).status, 204);
  const response = await request('$batch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      requests: [
        {
          id: 'a',
          method: 'PATCH',
          url: url + '?$select=name',
          headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
          body: { name },
        },
      ],
    }),
  });
  const raw = await response.text();
  assert.equal(response.status, 200);
  assert.match(
    raw,
    /Preference-Applied: return=representation\r\nETag: [^\r]+\r\nCache-Control: no-cache\r\nPragma: no-cache\r\nX-Content-Type-Options: nosniff\r\nContent-Type: application\/json; odata\.metadata=minimal\r\nOData-Version: 4\.0/,
  );
  assert.ok(raw.includes(String.raw`"name":"A\"\\\u03a9\ud83d\ude00\r\nB"`));
  const { parts } = await batch([
    'Content-Type: application/http',
    'Content-Transfer-Encoding: binary',
    '',
    `GET /api/data/v9.2/${url}/name/$value HTTP/1.1`,
    '',
  ]);
  assert.equal(parts[0].responseHeaders['content-type'], 'text/plain');
  assert.equal(parts[0].bytes, Buffer.byteLength('\ufeff' + name));
});

for (const mode of ['LF', 'mixed']) {
  test(`${mode} change sets accept raw spaces on POST and roll back on duplicate ids`, async (t) => {
    const { call, batch } = await fixture(t, mode === 'mixed');
    const create = (ids) =>
      batch([
        'Content-Type: multipart/mixed; boundary=cs',
        '',
        ...ids.flatMap((widgetid, i) => [
          '--cs',
          'Content-Type: application/http',
          'Content-Transfer-Encoding: binary',
          `Content-ID: ${i + 1}`,
          '',
          'POST /api/data/v9.2/widgets?$select=widgetid, name HTTP/1.1',
          'Content-Type: application/json',
          'Prefer: return=representation',
          '',
          JSON.stringify({ widgetid, name: 'Item ' + i }),
        ]),
        '--cs--',
      ]);
    const ids = [randomUUID(), randomUUID()];
    const saved = await create(ids);
    assert.equal(saved.status, 200);
    assert.deepEqual(
      saved.parts[0].multipart.parts.map((part) => [part.status, part.json.widgetid]),
      ids.map((id) => [201, id]),
    );
    for (const id of ids) assert.equal((await call(`widgets(${id})`)).status, 200);
    const first = randomUUID();
    const failed = await create([first, ids[0]]);
    assert.equal(failed.status, 412);
    assert.equal(failed.parts[0].multipart.parts[0].status, 412);
    assert.equal((await call(`widgets(${first})`)).status, 404);
  });
}

// @test-kind observation: Two Dataverse v9.2 controls rejected an oversized multipart envelope before the first failing read could run.
test('multipart request limits distinguish a failed first part from an oversized envelope', async (t) => {
  const { request } = await fixture(t);
  const part = [
    '--limit',
    'Content-Type: application/http',
    'Content-Transfer-Encoding: binary',
    '',
    `GET /api/data/v9.2/widgets(${randomUUID()}) HTTP/1.1`,
    'Accept: application/json',
    '',
    '',
    '',
  ].join('\r\n');
  for (const count of [999, 1000, 1001]) {
    const res = await request('$batch', {
      method: 'POST',
      headers: { 'Content-Type': 'multipart/mixed; boundary=limit' },
      body: part.repeat(count) + '--limit--\r\n',
    });
    if (count === 1001) {
      assert.equal(res.status, 400);
      assert.equal(
        await res.text(),
        JSON.stringify({
          error: {
            code: '0x80060888',
            message:
              "The current batch message contains too many parts. A maximum number of '1000' query operations and change sets are allowed in a batch message.",
          },
        }),
      );
    } else {
      assert.equal(res.status, 404);
      const { parts } = inspectMultipart(Buffer.from(await res.arrayBuffer()), res.headers.get('content-type'));
      assert.deepEqual(
        parts.map((item) => item.status),
        [404],
      );
    }
  }
});
