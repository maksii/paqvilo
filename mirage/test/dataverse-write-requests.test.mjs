// @test-kind observation: live cov-writes run 1797629102654 (writes.* items named per test) on an invented Solution
// Request forms of record writes, file columns and $batch that the service refuses or reads in its own way.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { inspectMultipart } from '../dataverse-parity.mjs';
import { entityXml, relationshipsXml, solutionWebApi } from './support/solution-web-api.mjs';

async function fixture(t) {
  const api = await solutionWebApi({
    'Entities/widget/Entity.xml': entityXml({
      table: 'widget',
      set: 'widgets',
      name: 'name',
      attributes: [
        ['name', 'nvarchar'],
        ['note', 'nvarchar'],
        ['attachment', 'file', '<MaxSizeInKB>64</MaxSizeInKB>'],
        ['price', 'money'],
        ['picture', 'image'],
        ['total', 'decimal', '<SourceType>2</SourceType>'],
      ],
    }),
    'Entities/gadget/Entity.xml': entityXml({
      table: 'gadget',
      set: 'gadgets',
      name: 'name',
      attributes: [['name', 'nvarchar']],
    }),
    'Entities/part/Entity.xml': entityXml({
      table: 'part',
      set: 'parts',
      name: 'name',
      attributes: [
        ['name', 'nvarchar'],
        ['widgetref', 'lookup'],
      ],
    }),
    'Other/Relationships.xml': relationshipsXml([
      { schemaName: 'widget_parts', type: 'OneToMany', referencing: 'part', referenced: 'widget', lookup: 'widgetref' },
      {
        schemaName: 'widget_gadgets',
        type: 'ManyToMany',
        first: 'widget',
        second: 'gadget',
        intersect: 'widget_gadgets',
      },
    ]),
  });
  t.after(api.close);
  const widget = async (extra = {}) => {
    const id = randomUUID();
    assert.equal(
      (await api.call('widgets', { method: 'POST', body: { widgetid: id, name: 'W', ...extra } })).status,
      204,
    );
    return id;
  };
  const error = async (response) => (await response.json()).error;
  return { ...api, widget, error };
}

const json = { 'content-type': 'application/json' };

// @test-kind observation: live cov-writes writes.if-match-on-create, if-match-and-if-none-match, if-match-list, if-match-malformed
test('If-Match on a create, with If-None-Match, as a list or without an entity tag', async (t) => {
  const { request, widget, error, call } = await fixture(t);
  const id = randomUUID();
  const create = await request('widgets', {
    method: 'POST',
    headers: { ...json, 'If-Match': '*' },
    body: JSON.stringify({ widgetid: id, name: 'W' }),
  });
  assert.equal(create.status, 400);
  assert.deepEqual(await error(create), {
    code: '0x80060888',
    message: "The specified If-Match condition isn't valid for a POST request.",
  });
  assert.equal((await call(`widgets(${id})`)).status, 404);
  const row = await widget();
  const patch = (headers, note) =>
    request(`widgets(${row})`, { method: 'PATCH', headers: { ...json, ...headers }, body: JSON.stringify({ note }) });
  const both = await patch({ 'If-Match': '*', 'If-None-Match': '*' }, 'both');
  assert.equal(both.status, 400);
  assert.deepEqual(await error(both), {
    code: '0x80060888',
    message:
      "The specified combination of If-Match having * and If-None-Match having * or a version number isn't valid.",
  });
  const etag = (await request(`widgets(${row})?$select=note`)).headers.get('etag');
  const list = await patch({ 'If-Match': `W/"1", ${etag}` }, 'list');
  assert.equal(list.status, 405);
  assert.deepEqual(await error(list), {
    code: '0x80060888',
    message: `Only one ETag is allowed in widgets(${row}) action.`,
  });
  assert.equal((await patch({ 'If-Match': 'abc' }, 'untagged')).status, 204);
  assert.equal((await call(`widgets(${row})?$select=note`)).body.note, 'untagged');
});

// @test-kind observation: live cov-writes writes.solutionuniquename-on-data-create answered 404 0x80040217 for a solution that does not exist
test('a data create that names an unknown solution is refused', async (t) => {
  const { request, call, error } = await fixture(t);
  const create = (solution) =>
    request('widgets', {
      method: 'POST',
      headers: { ...json, 'MSCRM.SolutionUniqueName': solution },
      body: JSON.stringify({ widgetid: randomUUID(), name: 'W' }),
    });
  const unknown = await create('inv_nosolution');
  assert.equal(unknown.status, 404);
  assert.deepEqual(await error(unknown), {
    code: '0x80040217',
    message: 'The given solution unique name (inv_nosolution) is not valid',
  });
  assert.equal((await call('widgets?$select=name')).body.value.length, 0);
  assert.equal((await create('InventedReplay')).status, 204);
});

// @test-kind observation: live cov-writes writes.bypass-plugins-invalid answered 405 0x80060888 and left the row unchanged
test('a BypassCustomPluginExecution value that is no boolean is refused', async (t) => {
  const { request, call, widget, error } = await fixture(t);
  const row = await widget({ note: 'kept' });
  const response = await request(`widgets(${row})`, {
    method: 'PATCH',
    headers: { ...json, 'MSCRM.BypassCustomPluginExecution': 'yes' },
    body: JSON.stringify({ note: 'changed' }),
  });
  assert.equal(response.status, 405);
  assert.deepEqual(await error(response), {
    code: '0x80060888',
    message: 'BypassCustomPluginExecution parameter should be a boolean',
  });
  assert.equal((await call(`widgets(${row})?$select=note`)).body.note, 'kept');
});

// @test-kind observation: live cov-writes writes.method-post-count, method-post-property and delete-via-navigation-item
test('POST on a count or a column and DELETE of a row through its parent', async (t) => {
  const { request, call, widget, error } = await fixture(t);
  const count = await request('widgets/$count', { method: 'POST', headers: json, body: '{}' });
  assert.equal(count.status, 405);
  assert.equal(count.headers.get('allow'), 'GET,OPTIONS,GET,HEAD,POST');
  assert.deepEqual(await error(count), {
    code: '0x80060888',
    message: 'Unmapped Request found, PathTemplate:~/entityset/$count, HttpVerb:POST',
  });
  const row = await widget();
  const column = await request(`widgets(${row})/note`, { method: 'POST', headers: json, body: '{"value":"x"}' });
  assert.equal(column.status, 405);
  assert.deepEqual(await error(column), {
    code: '0x80060888',
    message: 'Unmapped Request found, PathTemplate:~/entityset/key/property, HttpVerb:POST',
  });
  const part = randomUUID();
  const bind = { partid: part, name: 'P', 'widgetref@odata.bind': `/widgets(${row})` };
  assert.equal((await call('parts', { method: 'POST', body: bind })).status, 204);
  const member = await request(`widgets(${row})/widget_parts(${part})`, { method: 'DELETE' });
  assert.equal(member.status, 405);
  assert.equal(member.headers.get('allow'), 'NONE,OPTIONS,GET,HEAD,POST');
  assert.deepEqual(await error(member), { code: '0x80060888', message: 'Operation not supported on widget' });
  assert.equal((await call(`parts(${part})?$select=name`)).status, 200);
});

// @test-kind observation: live cov-writes writes.file-upload-no-name, method-patch-file-value, method-delete-file-value
test('a nameless upload is stored as Untitled.txt and a file $value takes no write', async (t) => {
  const { request, widget, error } = await fixture(t);
  const file = `widgets(${await widget()})/attachment`;
  const octet = { 'content-type': 'application/octet-stream' };
  assert.equal((await request(file, { method: 'PATCH', headers: octet, body: 'no name' })).status, 204);
  const read = await request(file + '/$value');
  assert.equal(await read.text(), 'no name');
  assert.equal(read.headers.get('x-ms-file-name'), 'Untitled.txt');
  assert.equal(read.headers.get('mimetype'), 'text/plain');
  for (const method of ['PATCH', 'DELETE']) {
    const value = await request(file + '/$value', {
      method,
      headers: { ...octet, 'x-ms-file-name': 'v.txt' },
      ...(method === 'PATCH' ? { body: 'value' } : {}),
    });
    assert.equal(value.status, 400, method);
    assert.equal(value.headers.get('content-type'), 'application/json');
    const { code, message } = await error(value);
    assert.equal(code, '0x80060888');
    assert.match(message, /^A supported MIME type could not be found that matches the content type of the response\./);
    assert.match(message, /\.\.\.' matches the content type 'application\/octet-stream'\.$/);
  }
  assert.equal(await (await request(file + '/$value')).text(), 'no name');
});

// @test-kind observation: live cov-writes writes.range-suffix (bytes=-3 answered bytes 0-3) and writes.range-multiple (416 0x80090000)
test('a range without a start reads from byte 0 and a list of ranges is unsatisfiable', async (t) => {
  const { request, widget, error } = await fixture(t);
  const file = `widgets(${await widget()})/attachment`;
  await request(file, {
    method: 'PATCH',
    headers: { 'content-type': 'application/octet-stream', 'x-ms-file-name': 'ten.txt' },
    body: '0123456789',
  });
  const suffix = await request(file + '/$value', { headers: { Range: 'bytes=-3' } });
  assert.equal(suffix.status, 206);
  assert.equal(suffix.headers.get('content-range'), 'bytes 0-3/10');
  assert.equal(await suffix.text(), '0123');
  const many = await request(file + '/$value', { headers: { Range: 'bytes=0-1,4-5' } });
  assert.equal(many.status, 416);
  assert.deepEqual(await error(many), {
    code: '0x80090000',
    message: 'Chunk range used in this call is either not valid or it is bigger than allowed 4 MB.',
  });
  assert.equal((await request(file + '/$value', { headers: { Range: 'items=0-1' } })).status, 400);
});

// @test-kind observation: live cov-writes writes.chunk-bad-session-token and writes.chunk-after-complete
test('a token never issued does not decrypt, and a completed session takes its last chunk again', async (t) => {
  const { request, widget, error } = await fixture(t);
  const file = `widgets(${await widget()})/attachment`;
  const chunk = (search, body) =>
    request(file + search, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/octet-stream',
        'content-range': `bytes 0-${body.length - 1}/${body.length}`,
      },
      body,
    });
  const bad = await chunk('?sessiontoken=not-a-token', 'hello');
  assert.equal(bad.status, 400);
  assert.deepEqual(await error(bad), {
    code: '0x80040216',
    message: 'Unable to decrypt FileContinuationToken. Encrypted token is: not-a-token',
  });
  const start = await request(file + '?x-ms-file-name=c.txt', {
    method: 'PATCH',
    headers: { 'x-ms-transfer-mode': 'chunked' },
  });
  const { search } = new URL(start.headers.get('location'));
  assert.equal((await chunk(search, 'hello')).status, 204);
  assert.equal((await chunk(search, 'again')).status, 204);
  assert.equal(await (await request(file + '/$value')).text(), 'again');
});

const multipart = (boundary, parts, close = true) =>
  parts
    .map(
      (part) =>
        `--${boundary}\r\nContent-Type: application/http\r\nContent-Transfer-Encoding: binary\r\n\r\n${part}\r\n`,
    )
    .join('') + (close ? `--${boundary}--\r\n` : '');

// @test-kind observation: live cov-writes writes.batch-part-odata-version (part and batch 412) and writes.batch-no-closing-delimiter (200)
test('a batch part with an OData-Version the service does not take, and a batch without its closing delimiter', async (t) => {
  const { request } = await fixture(t);
  const send = async (text) => {
    const response = await request('$batch', {
      method: 'POST',
      headers: { 'content-type': 'multipart/mixed; boundary=b' },
      body: text,
    });
    const { parts } = inspectMultipart(Buffer.from(await response.arrayBuffer()), response.headers.get('content-type'));
    return { status: response.status, parts };
  };
  const version = await send(
    multipart('b', ['GET /api/data/v9.2/WhoAmI HTTP/1.1\r\nAccept: application/json\r\nOData-Version: 3.0\r\n']),
  );
  assert.equal(version.status, 412);
  assert.equal(version.parts[0].status, 412);
  assert.equal(version.parts[0].responseHeaders.req_id, undefined);
  assert.deepEqual(version.parts[0].json.error, {
    code: '0x80060888',
    message:
      "The value '3.0' of the OData-Version HTTP header is invalid. Only '4.0' and '4.01' are supported as values for the OData-Version header.",
  });
  const open = await send(
    multipart('b', ['GET /api/data/v9.2/WhoAmI HTTP/1.1\r\nAccept: application/json\r\n'], false),
  );
  assert.equal(open.status, 200);
  assert.equal(open.parts[0].status, 200);
});

// @test-kind observation: live cov-writes writes.json-batch-atomicity-not-consecutive and writes.json-batch-over-limit
test('a JSON batch with a split atomicity group or more than 1000 parts', async (t) => {
  const { request, error } = await fixture(t);
  const send = (requests) => request('$batch', { method: 'POST', headers: json, body: JSON.stringify({ requests }) });
  const who = (id, extra = {}) => ({
    id,
    method: 'GET',
    url: 'WhoAmI',
    headers: { Accept: 'application/json' },
    ...extra,
  });
  const split = await send([who('1', { atomicityGroup: 'g' }), who('2'), who('3', { atomicityGroup: 'g' })]);
  assert.equal(split.status, 400);
  assert.deepEqual(await error(split), {
    code: '0x80060888',
    message: 'Message with id [3] is positioned incorrectly: all messages of same groupId [g] must be adjacent.',
  });
  const many = await send(Array.from({ length: 1001 }, (_, n) => who(String(n + 1))));
  assert.equal(many.status, 400);
  assert.deepEqual(await error(many), {
    code: '0x80060888',
    message:
      "The current batch message contains too many parts. A maximum number of '1000' query operations and change sets are allowed in a batch message.",
  });
});

// @test-kind observation: live cov-writes writes.post-readonly-money-base and post-readonly-file-image-parts created the row without those values
test('a create drops the exchange rate and the parts of file and image columns it sends', async (t) => {
  const { call, widget } = await fixture(t);
  const id = await widget({ exchangerate: 2, attachment_name: 'x.txt', picture_url: '/x', pictureid: randomUUID() });
  const read = await call(`widgets(${id})?$select=name,attachment_name,picture_url,pictureid`);
  assert.equal(read.status, 200);
  assert.deepEqual([read.body.attachment_name, read.body.picture_url, read.body.pictureid], [null, null, null]);
});

// @test-kind observation: live cov-writes writes.post-file-in-json answered 400 0x80060888 and created nothing
test('a file column sent with content in place of its id is refused', async (t) => {
  const { request, call, error } = await fixture(t);
  const id = randomUUID();
  const response = await request('widgets', {
    method: 'POST',
    headers: json,
    body: JSON.stringify({ widgetid: id, name: 'W', attachment: 'aGVsbG8=' }),
  });
  assert.equal(response.status, 400);
  assert.deepEqual(await error(response), {
    code: '0x80060888',
    message: 'The file attribute value sent aGVsbG8= is not a valid Guid.',
  });
  assert.equal((await call(`widgets(${id})`)).status, 404);
});

// @test-kind observation: live cov-writes writes.assign-null-owner (400 0x80040203) and bind-collection-on-update (400 0x80040216)
test('an update cannot clear the owner or bind a collection', async (t) => {
  const { request, widget, error, call } = await fixture(t);
  const row = await widget();
  const patch = (body) => request(`widgets(${row})`, { method: 'PATCH', headers: json, body: JSON.stringify(body) });
  const owner = await patch({ 'ownerid@odata.bind': null });
  assert.equal(owner.status, 400);
  assert.deepEqual(await error(owner), { code: '0x80040203', message: 'Attribute: ownerid cannot be set to NULL' });
  const gadget = randomUUID();
  assert.equal((await call('gadgets', { method: 'POST', body: { gadgetid: gadget, name: 'G' } })).status, 204);
  const bound = await patch({ 'widget_gadgets@odata.bind': [`/gadgets(${gadget})`] });
  assert.equal(bound.status, 400);
  assert.deepEqual(await error(bound), {
    code: '0x80040216',
    message:
      "System.ArgumentException: Invalid name character in 'Tuple`2'. The '`' character, hexadecimal value 0x60, cannot be included in a name.",
  });
  assert.equal((await call(`widgets(${row})/widget_gadgets`)).body.value.length, 0);
});

// @test-kind observation: live cov-writes writes.deep-insert-nested-bind (204, the child under the new row)
test('a row deep-inserted into a collection belongs to its new parent whatever it binds itself', async (t) => {
  const { call, widget } = await fixture(t);
  const other = await widget();
  const id = randomUUID();
  const part = randomUUID();
  const created = await call('widgets', {
    method: 'POST',
    body: {
      widgetid: id,
      name: 'W',
      widget_parts: [{ partid: part, name: 'P', 'widgetref@odata.bind': `/widgets(${other})` }],
    },
  });
  assert.equal(created.status, 204);
  assert.equal((await call(`parts(${part})?$select=_widgetref_value`)).body._widgetref_value, id);
});

// @test-kind observation: live cov-writes writes.delete-collection-ref-without-id (400 0x80060888, the link kept)
test('a collection link cannot be removed without its $id', async (t) => {
  const { request, call, widget, error } = await fixture(t);
  const row = await widget();
  const part = randomUUID();
  const bind = { partid: part, name: 'P', 'widgetref@odata.bind': `/widgets(${row})` };
  assert.equal((await call('parts', { method: 'POST', body: bind })).status, 204);
  const unlinked = await request(`widgets(${row})/widget_parts/$ref`, { method: 'DELETE' });
  assert.equal(unlinked.status, 400);
  assert.deepEqual(await error(unlinked), {
    code: '0x80060888',
    message: "Unable to get property with name 'widgetref' in entity widget and model version 'Potassium'",
  });
  assert.equal((await call(`parts(${part})?$select=_widgetref_value`)).body._widgetref_value, row);
});

// @test-kind observation: live cov-writes writes.file-upload-no-content-type answered the binary reader's stack trace after its text
test('a file upload without a content type names where the binary reader stopped', async (t) => {
  const { request, widget, error } = await fixture(t);
  const response = await request(`widgets(${await widget()})/attachment`, {
    method: 'PATCH',
    headers: { 'x-ms-file-name': 'n.txt' },
    body: new Uint8Array([1, 2, 3]),
  });
  assert.equal(response.status, 400);
  const { code, message } = await error(response);
  assert.equal(code, '0x80048d19');
  assert.match(
    message,
    /The content type header is required\.\r\n {3}at Microsoft\.OData\.ODataMessageReader\.GetContentTypeHeader\(/,
  );
  assert.match(
    message,
    /CrmODataBinaryTypeDeserializer\.Read\(.*\r\n {3}at .*ReadFromStream\(.*Action`1 logErrorAction\)\.$/s,
  );
});

// @test-kind observation: live cov-writes-defs writes.mergelabels-temp-column.invalid answered 405 0x80060888 and left the column as it was
test('a MergeLabels value that is no boolean is refused before the definition is read', async (t) => {
  const { request, error } = await fixture(t);
  const response = await request("EntityDefinitions(LogicalName='widget')/Attributes(LogicalName='note')", {
    method: 'PUT',
    headers: { ...json, 'MSCRM.MergeLabels': 'maybe' },
    body: '{}',
  });
  assert.equal(response.status, 405);
  assert.deepEqual(await error(response), {
    code: '0x80060888',
    message: 'MergeLabels parameter should be a boolean',
  });
});

// @test-kind observation: live cov-writes-defs writes.rollup-column-write.date and .state answered 204 and left both values as they were
test('an update drops the date and state of a rollup column', async (t) => {
  const { request, call, widget } = await fixture(t);
  const row = await widget();
  const response = await request(`widgets(${row})`, {
    method: 'PATCH',
    headers: json,
    body: JSON.stringify({ total_date: '2001-02-03T04:05:06Z', total_state: 1, note: 'written' }),
  });
  assert.equal(response.status, 204);
  assert.equal((await call(`widgets(${row})?$select=note`)).body.note, 'written');
});

// @test-kind observation: live cov-writes/1797629102654 writes.prefer-representation-ref answered 200 with the linked row; without Prefer a link answers 204 (recorder relationsReads)
test('a collection link answers the linked row when its representation is asked for', async (t) => {
  const { request, call, widget } = await fixture(t);
  const row = await widget();
  const part = randomUUID();
  assert.equal((await call('parts', { method: 'POST', body: { partid: part, name: 'P' } })).status, 204);
  const { origin } = new URL((await request('WhoAmI')).url);
  const link = (prefer) =>
    request(`widgets(${row})/widget_parts/$ref`, {
      method: 'POST',
      headers: { ...json, ...prefer },
      body: JSON.stringify({ '@odata.id': `${origin}/api/data/v9.2/parts(${part})` }),
    });
  const linked = await link({ Prefer: 'return=representation' });
  assert.equal(linked.status, 200);
  assert.equal(linked.headers.get('preference-applied'), 'return=representation');
  const body = await linked.json();
  assert.match(body['@odata.context'], /\$metadata#parts\/\$entity$/);
  assert.equal(body.partid, part);
  assert.equal(body._widgetref_value, row);
  assert.ok(!Object.values(body).includes(null), 'null columns are left out');
  assert.equal((await link({})).status, 204);
});
