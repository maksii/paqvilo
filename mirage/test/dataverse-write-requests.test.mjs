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

// @test-kind observation: live cov11-writes/1797704059126 writes.r11-lookup-ref-put-representation (200 with the child row typed in the referenced set's context), .annotated, .batch, .plain (204) and their .read steps; writes.r11-peer-link-representation (200 with the linked peer) and .plain (204)
test('a lookup set by reference answers the updated row, typed, when its representation is asked for', async (t) => {
  const { request, call, widget } = await fixture(t);
  const { origin } = new URL((await request('WhoAmI')).url);
  const reference = (set, id) => JSON.stringify({ '@odata.id': `${origin}/api/data/v9.2/${set}(${id})` });
  const put = async (prefer) => {
    const row = await widget();
    const part = randomUUID();
    assert.equal((await call('parts', { method: 'POST', body: { partid: part, name: 'P' } })).status, 204);
    const response = await request(`parts(${part})/widgetref/$ref`, {
      method: 'PUT',
      headers: { ...json, ...prefer },
      body: reference('widgets', row),
    });
    assert.equal((await call(`parts(${part})?$select=_widgetref_value`)).body._widgetref_value, row);
    return { response, row, part };
  };
  const { response, row, part } = await put({ Prefer: 'return=representation' });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('preference-applied'), 'return=representation');
  const body = await response.json();
  assert.match(body['@odata.context'], /\$metadata#widgets\/Microsoft\.Dynamics\.CRM\.part\/\$entity$/);
  assert.deepEqual(Object.keys(body).slice(0, 2), ['@odata.context', '@odata.type']);
  assert.equal(body['@odata.type'], '#Microsoft.Dynamics.CRM.part');
  assert.equal(body.partid, part);
  assert.equal(body._widgetref_value, row);
  assert.ok(!Object.values(body).includes(null), 'null columns are left out');
  const annotated = await put({ Prefer: 'return=representation,odata.include-annotations="*"' });
  assert.equal(annotated.response.status, 200);
  const named = await annotated.response.json();
  assert.equal(named['_widgetref_value@Microsoft.Dynamics.CRM.lookuplogicalname'], 'widget');
  assert.equal((await put({})).response.status, 204);
  // A many-to-many link answers the linked row the same way, and 204 without the preference.
  const gadget = randomUUID();
  assert.equal((await call('gadgets', { method: 'POST', body: { gadgetid: gadget, name: 'G' } })).status, 204);
  const peer = await request(`widgets(${row})/widget_gadgets/$ref`, {
    method: 'POST',
    headers: { ...json, Prefer: 'return=representation' },
    body: reference('gadgets', gadget),
  });
  assert.equal(peer.status, 200);
  assert.equal((await peer.json()).gadgetid, gadget);
  const other = randomUUID();
  assert.equal((await call('gadgets', { method: 'POST', body: { gadgetid: other, name: 'H' } })).status, 204);
  const plain = await request(`widgets(${row})/widget_gadgets/$ref`, {
    method: 'POST',
    headers: json,
    body: reference('gadgets', other),
  });
  assert.equal(plain.status, 204);
});

// @test-kind observation: live cov2-writes/1797636111104 writes.json-batch-requests-not-array, json-batch-item-without-method (and .no-url, .number), batch-changeset-over-1000 and batch-part-nested-batch
test('a JSON batch whose requests or items do not read, an overfull change set and a nested batch', async (t) => {
  const { request, error } = await fixture(t);
  const send = (body) => request('$batch', { method: 'POST', headers: json, body: JSON.stringify(body) });
  const refusals = [
    [
      { requests: {} },
      "An unexpected 'StartObject' node was found when reading from the JSON reader. A 'StartArray' node was expected.",
    ],
    [
      { requests: 'x' },
      "An unexpected 'PrimitiveValue' node was found when reading from the JSON reader. A 'StartArray' node was expected.",
    ],
    [
      { requests: [1] },
      "An unexpected 'PrimitiveValue' node was found when reading from the JSON reader. A 'StartObject' node was expected.",
    ],
    [{ requests: [{ id: '1', url: 'WhoAmI', headers: {} }] }, 'Request property [METHOD] is required but is missing.'],
    [{ requests: [{ id: '1', method: 'GET', headers: {} }] }, 'Request property [URL] is required but is missing.'],
  ];
  for (const [body, message] of refusals) {
    const response = await send(body);
    assert.equal(response.status, 400, message);
    assert.deepEqual(await error(response), { code: '0x80060888', message });
  }
  const part = (n) =>
    `--cs\r\nContent-Type: application/http\r\nContent-Transfer-Encoding: binary\r\nContent-ID: ${n}\r\n\r\nPOST /api/data/v9.2/widgets HTTP/1.1\r\nContent-Type: application/json\r\n\r\n{}\r\n`;
  const big = await request('$batch', {
    method: 'POST',
    headers: { 'content-type': 'multipart/mixed; boundary=b' },
    body: `--b\r\nContent-Type: multipart/mixed; boundary=cs\r\n\r\n${Array.from({ length: 1001 }, (_, n) => part(n + 1)).join('')}--cs--\r\n--b--\r\n`,
  });
  assert.equal(big.status, 400);
  assert.deepEqual(await error(big), {
    code: '0x80060888',
    message:
      "The current change set contains too many operations. A maximum number of '1000' operations are allowed in a change set.",
  });
  const nested = await request('$batch', {
    method: 'POST',
    headers: { 'content-type': 'multipart/mixed; boundary=b' },
    body: multipart('b', [
      'POST /api/data/v9.2/$batch HTTP/1.1\r\nContent-Type: application/json\r\n\r\n{"requests":[]}',
    ]),
  });
  const { parts } = inspectMultipart(Buffer.from(await nested.arrayBuffer()), nested.headers.get('content-type'));
  assert.equal(nested.status, 400);
  assert.deepEqual(parts[0].json.error, { code: '0x80060888', message: 'Nested batch requests are not supported.' });
});

// @test-kind observation: live cov2-writes/1797636111104 writes.batch-collection-bind-content-id answered the part 400 and created neither row
test('a Content-ID inside a collection bind is read as an unknown segment', async (t) => {
  const { request, call } = await fixture(t);
  const [part, row] = [randomUUID(), randomUUID()];
  const cs = (n, path, body) =>
    `--cs\r\nContent-Type: application/http\r\nContent-Transfer-Encoding: binary\r\nContent-ID: ${n}\r\n\r\nPOST /api/data/v9.2/${path} HTTP/1.1\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(body)}\r\n`;
  const response = await request('$batch', {
    method: 'POST',
    headers: { 'content-type': 'multipart/mixed; boundary=b' },
    body: `--b\r\nContent-Type: multipart/mixed; boundary=cs\r\n\r\n${cs(1, 'parts', { partid: part, name: 'P' })}${cs(2, 'widgets', { widgetid: row, name: 'W', 'widget_parts@odata.bind': ['$1'] })}--cs--\r\n--b--\r\n`,
  });
  const raw = Buffer.from(await response.arrayBuffer());
  assert.equal(response.status, 400, raw.toString());
  assert.ok(
    raw
      .toString()
      .includes(
        '{"error":{"code":"0x80060888","message":"URL was not parsed due to an ODataUnrecognizedPathException. Resource not found for the segment \'$1\' provided in the URL."}}',
      ),
    raw.toString(),
  );
  assert.equal((await call(`parts(${part})`)).status, 404);
  assert.equal((await call(`widgets(${row})`)).status, 404);
});

// @test-kind observation: live cov2-writes/1797636111104 writes.impersonate-callerid-braces (200), impersonate-objectid-empty (204) and batch-part-impersonate-absent-in-changeset (both rows created)
test('an MSCRMCallerID in braces, an empty CallerObjectId and a part naming no user', async (t) => {
  const { request, call, widget } = await fixture(t);
  const { UserId } = await (await request('WhoAmI')).json();
  const row = await widget();
  const patch = (headers) =>
    request(`widgets(${row})`, {
      method: 'PATCH',
      headers: { ...json, ...headers },
      body: JSON.stringify({ note: 'n' }),
    });
  assert.equal((await patch({ MSCRMCallerID: `{${UserId}}` })).status, 204);
  assert.equal((await patch({ CallerObjectId: '' })).status, 204);
  assert.equal(
    (await patch({ MSCRMCallerID: randomUUID() })).status,
    404,
    'at top level a user that is not there is not found',
  );
  const [first, second] = [randomUUID(), randomUUID()];
  const cs = (n, id, extra = '') =>
    `--cs\r\nContent-Type: application/http\r\nContent-Transfer-Encoding: binary\r\nContent-ID: ${n}\r\n\r\nPOST /api/data/v9.2/widgets HTTP/1.1\r\nContent-Type: application/json\r\n${extra}\r\n${JSON.stringify({ widgetid: id, name: 'W' })}\r\n`;
  const response = await request('$batch', {
    method: 'POST',
    headers: { 'content-type': 'multipart/mixed; boundary=b' },
    body: `--b\r\nContent-Type: multipart/mixed; boundary=cs\r\n\r\n${cs(1, first)}${cs(2, second, `MSCRMCallerID: ${randomUUID()}\r\n`)}--cs--\r\n--b--\r\n`,
  });
  assert.equal(response.status, 200);
  assert.equal((await call(`widgets(${first})`)).status, 200);
  assert.equal((await call(`widgets(${second})?$select=_ownerid_value`)).body._ownerid_value, UserId);
});

// @test-kind observation: live cov2-writes/1797636111104 writes.bypass-plugins-numeric-one (1 and 0 answered 405) and writes.suppressdup-invalid-value (405, nothing created)
test('1 and 0 are no boolean for a bypass header, nor any other word for SuppressDuplicateDetection', async (t) => {
  const { request, call, widget, error } = await fixture(t);
  const row = await widget({ note: 'kept' });
  for (const value of ['1', '0']) {
    const response = await request(`widgets(${row})`, {
      method: 'PATCH',
      headers: { ...json, 'MSCRM.BypassCustomPluginExecution': value },
      body: JSON.stringify({ note: 'changed' }),
    });
    assert.equal(response.status, 405, value);
    assert.deepEqual(await error(response), {
      code: '0x80060888',
      message: 'BypassCustomPluginExecution parameter should be a boolean',
    });
  }
  assert.equal((await call(`widgets(${row})?$select=note`)).body.note, 'kept');
  const id = randomUUID();
  const created = await request('widgets', {
    method: 'POST',
    headers: { ...json, 'MSCRM.SuppressDuplicateDetection': 'maybe' },
    body: JSON.stringify({ widgetid: id, name: 'W' }),
  });
  assert.equal(created.status, 405);
  assert.deepEqual(await error(created), {
    code: '0x80060888',
    message: 'SuppressDuplicateDetection parameter should be a boolean',
  });
  assert.equal((await call(`widgets(${id})`)).status, 404);
});

// @test-kind observation: live cov2-writes/1797636111104 writes.chunk-final-over-max (204, stored), writes.chunk-token-other-row (204, nothing stored), writes.put-file-octet-stream (204, stored)
test('a last chunk counts the bytes sent, a block token on a chunk stores nothing, and a PUT of bytes uploads', async (t) => {
  const { request, call, widget } = await fixture(t);
  const id = await widget();
  const file = `widgets(${id})/attachment`;
  const start = await request(file + '?x-ms-file-name=c.bin', {
    method: 'PATCH',
    headers: { 'x-ms-transfer-mode': 'chunked' },
  });
  const { search } = new URL(start.headers.get('location'));
  const over = 64 * 1024 + 1;
  const last = await request(file + search, {
    method: 'PATCH',
    headers: { 'content-type': 'application/octet-stream', 'content-range': `bytes ${over - 5}-${over - 1}/${over}` },
    body: 'hello',
  });
  assert.equal(last.status, 204);
  assert.equal((await call(`widgets(${id})?$select=attachment_name`)).body.attachment_name, 'c.bin');
  const other = await widget();
  const init = await call('InitializeFileBlocksUpload', {
    method: 'POST',
    body: {
      Target: { '@odata.type': 'Microsoft.Dynamics.CRM.widget', widgetid: id },
      FileAttributeName: 'attachment',
      FileName: 'x.txt',
    },
  });
  const token = init.body.FileContinuationToken;
  const chunk = await request(`widgets(${other})/attachment?sessiontoken=${encodeURIComponent(token)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/octet-stream', 'content-range': 'bytes 0-4/5' },
    body: 'other',
  });
  assert.equal(chunk.status, 204);
  assert.equal((await call(`widgets(${other})?$select=attachment_name`)).body.attachment_name, null);
  const put = await request(`widgets(${other})/attachment`, {
    method: 'PUT',
    headers: { 'content-type': 'application/octet-stream', 'x-ms-file-name': 'put.txt' },
    body: 'put me',
  });
  assert.equal(put.status, 204);
  assert.equal(await (await request(`widgets(${other})/attachment/$value`)).text(), 'put me');
});

// @test-kind observation: live cov2-writes/1797636111104 writes.blocks-* (download-empty-file, commit-unknown-block, init-upload-non-file-column and .absent, upload-bad-token, download-zero-length and .past-end/.fraction, upload-blockid-length-mismatch)
test('block uploads and downloads refused or read as the service does', async (t) => {
  const { call, widget, request } = await fixture(t);
  const id = await widget();
  const target = { '@odata.type': 'Microsoft.Dynamics.CRM.widget', widgetid: id };
  const action = (name, body) => call(name, { method: 'POST', body });
  const fault = (response) => [response.status, response.body?.error?.code, response.body?.error?.message];
  assert.deepEqual(
    fault(await action('InitializeFileBlocksDownload', { Target: target, FileAttributeName: 'attachment' })),
    [404, '0x80040217', `No file attachment found for attribute: attachment EntityId: ${id}.`],
  );
  assert.deepEqual(
    fault(await action('InitializeFileBlocksUpload', { Target: target, FileAttributeName: 'note', FileName: 'x' })),
    [400, '0x80090007', 'Invalid File Attribute Name: [note].'],
  );
  const absent = fault(
    await action('InitializeFileBlocksUpload', { Target: target, FileAttributeName: 'nothing', FileName: 'x' }),
  );
  assert.deepEqual(absent.slice(0, 2), [400, '0x80041103']);
  assert.match(
    absent[2],
    /^'widget' entity doesn't contain attribute with Name = 'nothing' and NameMapping = 'Platform'/,
  );
  const bad = { BlockId: 'QkxPQ0sx', BlockData: 'aGVsbG8=', FileContinuationToken: 'not-a-token' };
  assert.deepEqual(fault(await action('UploadBlock', bad)), [
    400,
    '0x80040216',
    'Invalid FileContinuationToken provided',
  ]);
  const token = (
    await action('InitializeFileBlocksUpload', { Target: target, FileAttributeName: 'attachment', FileName: 'c.txt' })
  ).body.FileContinuationToken;
  assert.equal((await action('UploadBlock', { ...bad, FileContinuationToken: token })).status, 204);
  assert.deepEqual(
    fault(
      await action('UploadBlock', { BlockId: 'QkxPQ0sxMg==', BlockData: 'd29ybGQ=', FileContinuationToken: token }),
    ),
    [400, '0x80040216', 'An unexpected error occurred.'],
  );
  assert.deepEqual(
    fault(
      await action('CommitFileBlocksUpload', {
        FileName: 'c.txt',
        MimeType: 'text/plain',
        BlockList: ['QkxPQ0sx', 'QkxPQ0sy'],
        FileContinuationToken: token,
      }),
    ),
    [
      400,
      '0x80090006',
      'Commit file operation failed. Either the specified block list is invalid or some chunk(s) are missing to upload.',
    ],
  );
  await request(`widgets(${id})/attachment`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/octet-stream', 'x-ms-file-name': 'ten.txt' },
    body: '0123456789',
  });
  const download = (await action('InitializeFileBlocksDownload', { Target: target, FileAttributeName: 'attachment' }))
    .body.FileContinuationToken;
  const read = async (Offset, BlockLength) => {
    const response = await action('DownloadBlock', { Offset, BlockLength, FileContinuationToken: download });
    return response.status === 200 ? Buffer.from(response.body.Data, 'base64').toString() : fault(response);
  };
  assert.equal(await read(0, 0), '0123456789');
  assert.deepEqual(await read(100, 4), [400, '0x80040216', 'An unexpected error occurred.']);
});

// @test-kind observation: live cov2-writes-defs/1797636279877 setup.images.read and writes.tmpimage-create-nonprimary.primary (the image created IsPrimaryImage true takes a create), image-upload-over-max-size.small-limit (0 MB) and tmpimage-full-download.primary.blocks
test('an image column created as the primary image takes a create, and its size refusal counts whole megabytes', async (t) => {
  const { call, request } = await fixture(t);
  const attribute = (name, primary, full) => ({
    '@odata.type': 'Microsoft.Dynamics.CRM.ImageAttributeMetadata',
    SchemaName: name,
    DisplayName: { LocalizedLabels: [{ Label: name, LanguageCode: 1033 }] },
    RequiredLevel: { Value: 'None' },
    IsPrimaryImage: primary,
    CanStoreFullImage: full,
    MaxSizeInKB: 10,
  });
  for (const [name, primary, full] of [
    ['new_shot', true, false],
    ['new_scan', false, true],
  ]) {
    const created = await call(`EntityDefinitions(LogicalName='gadget')/Attributes`, {
      method: 'POST',
      body: attribute(name, primary, full),
    });
    assert.ok(created.status < 300, JSON.stringify(created.body));
  }
  const read = await call(
    "EntityDefinitions(LogicalName='gadget')/Attributes/Microsoft.Dynamics.CRM.ImageAttributeMetadata?$select=LogicalName,IsPrimaryImage",
  );
  assert.deepEqual(Object.fromEntries(read.body.value.map((a) => [a.LogicalName, a.IsPrimaryImage])), {
    new_shot: true,
    new_scan: false,
  });
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const id = randomUUID();
  assert.equal(
    (await call('gadgets', { method: 'POST', body: { gadgetid: id, name: 'G', new_shot: png } })).status,
    204,
  );
  const blocks = await call('InitializeFileBlocksDownload', {
    method: 'POST',
    body: { Target: { '@odata.type': 'Microsoft.Dynamics.CRM.gadget', gadgetid: id }, FileAttributeName: 'new_scan' },
  });
  assert.equal(blocks.status, 404);
  assert.equal(
    blocks.body.error.message,
    `No ImageDescriptor records found for image attribute :new_scan of gadget record with id ${id}`,
  );
  const big = Buffer.concat([Buffer.from(png, 'base64'), Buffer.alloc(11 * 1024)]);
  const upload = await request(`gadgets(${id})/new_scan`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/octet-stream', 'x-ms-file-name': 'big.png' },
    body: big,
  });
  assert.equal(upload.status, 400);
  assert.equal(
    (await upload.json()).error.message,
    'Error occured when processing image. Reason: File size is too big. MaxSize: 0 MB, Uploaded filesize: 0 MB.',
  );
});

// @test-kind observation: live cov3-writes/1797638260214 writes.deep-update-single-navigation (and .no-id) and writes.upsert-create-deep-insert answered 400 0x80060888 and wrote nothing
test('a PATCH that carries a related row is refused, whether it updates or creates', async (t) => {
  const { request, call, widget, error } = await fixture(t);
  const row = await widget();
  const part = randomUUID();
  assert.equal((await call('parts', { method: 'POST', body: { partid: part, name: 'P' } })).status, 204);
  const patch = (path, body) => request(path, { method: 'PATCH', headers: json, body: JSON.stringify(body) });
  const refusal = { code: '0x80060888', message: 'Deep update of navigation properties is not allowed.' };
  const single = await patch(`parts(${part})`, { name: 'changed', widgetref: { widgetid: randomUUID(), name: 'new' } });
  assert.equal(single.status, 400);
  assert.deepEqual(await error(single), refusal);
  assert.equal((await call(`parts(${part})?$select=name`)).body.name, 'P');
  const created = randomUUID();
  const upsert = await patch(`widgets(${created})`, { name: 'W', widget_parts: [{ partid: randomUUID(), name: 'C' }] });
  assert.equal(upsert.status, 400);
  assert.deepEqual(await error(upsert), refusal);
  assert.equal((await call(`widgets(${created})`)).status, 404);
  assert.equal((await patch(`widgets(${row})`, { note: 'plain' })).status, 204);
});

// @test-kind observation: live cov3-writes/1797638260214 writes.blocks-upload-over-4mb (0x80090008) and writes.blocks-upload-exactly-4mb (the block taken; its commit refusal is tested in dataverse-files.test.mjs)
test('a block over 4 MB is refused by its size and a block of 4 MB is taken', async (t) => {
  const { call, widget } = await fixture(t);
  const id = await widget();
  const init = async () =>
    (
      await call('InitializeFileBlocksUpload', {
        method: 'POST',
        body: {
          Target: { '@odata.type': 'Microsoft.Dynamics.CRM.widget', widgetid: id },
          FileAttributeName: 'attachment',
          FileName: 'four.bin',
        },
      })
    ).body.FileContinuationToken;
  const block = (token, size) =>
    call('UploadBlock', {
      method: 'POST',
      body: { BlockId: 'YmxvY2s=', BlockData: Buffer.alloc(size, 97).toString('base64'), FileContinuationToken: token },
    });
  const over = await block(await init(), 4 * 1024 * 1024 + 1);
  assert.equal(over.status, 400);
  assert.deepEqual(over.body.error, {
    code: '0x80090008',
    message: 'Invalid file chunk size: 4 MB. Maximum chunk size supported: 4 MB.',
  });
  const token = await init();
  assert.equal((await block(token, 4 * 1024 * 1024)).status, 204);
});

// @test-kind observation: live cov3-writes-idle/1797638321198 writes.chunk-session-idle-expiry: a chunked upload continued after 16 idle minutes
test('a chunked upload session is still open after sixteen idle minutes', async (t) => {
  const { request, widget } = await fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const file = `widgets(${await widget()})/attachment`;
  const start = await request(file + '?x-ms-file-name=idle.txt', {
    method: 'PATCH',
    headers: { 'x-ms-transfer-mode': 'chunked' },
  });
  const { search } = new URL(start.headers.get('location'));
  now += 16 * 60 * 1000;
  const last = await request(file + search, {
    method: 'PATCH',
    headers: { 'content-type': 'application/octet-stream', 'content-range': 'bytes 0-4/5' },
    body: 'hello',
  });
  assert.equal(last.status, 204);
  assert.equal(await (await request(file + '/$value')).text(), 'hello');
});

// @test-kind observation: live cov2-writes/1797636111104 writes.blocks-download-zero-length.fraction (DownloadBlock Offset 1.5 read from byte 2) and writes.image-json-over-max-size (a record write stored one byte over the limit in an image column that keeps no full image)
test('an Int64 operation parameter takes a fraction, and a record write of an image that keeps no full image is not held to its size', async (t) => {
  const { call, request, widget } = await fixture(t);
  const id = await widget();
  await request(`widgets(${id})/attachment`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/octet-stream', 'x-ms-file-name': 'ten.txt' },
    body: '0123456789',
  });
  const target = { '@odata.type': 'Microsoft.Dynamics.CRM.widget', widgetid: id };
  const token = (
    await call('InitializeFileBlocksDownload', {
      method: 'POST',
      body: { Target: target, FileAttributeName: 'attachment' },
    })
  ).body.FileContinuationToken;
  const block = await call('DownloadBlock', {
    method: 'POST',
    body: { Offset: 1.5, BlockLength: 4, FileContinuationToken: token },
  });
  assert.equal(block.status, 200, JSON.stringify(block.body));
  assert.equal(Buffer.from(block.body.Data, 'base64').toString(), '2345');
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  const big = Buffer.concat([png, Buffer.alloc(10 * 1024 * 1024 + 1 - png.length)]).toString('base64');
  const write = await request(`widgets(${id})`, {
    method: 'PATCH',
    headers: json,
    body: JSON.stringify({ picture: big }),
  });
  assert.equal(write.status, 204);
  assert.ok((await call(`widgets(${id})?$select=pictureid`)).body.pictureid);
});

// @test-kind observation: live cov4-writes-defs/1797644934427 writes.r4-image-json-over-size-primary-vs-full-image.* and writes.r4-image-json-primary-far-over-limit.* (10 KB columns: the full-image primary refused, the thumbnail-only one stored; the full image of an uncreated row answered 204)
test('a record write is held to the image size only by a column that keeps the full image', async (t) => {
  const { call } = await fixture(t);
  for (const [name, primary, full] of [
    ['new_full', true, true],
    ['new_thumb', false, false],
  ]) {
    const created = await call(`EntityDefinitions(LogicalName='gadget')/Attributes`, {
      method: 'POST',
      body: {
        '@odata.type': 'Microsoft.Dynamics.CRM.ImageAttributeMetadata',
        SchemaName: name,
        DisplayName: { LocalizedLabels: [{ Label: name, LanguageCode: 1033 }] },
        RequiredLevel: { Value: 'None' },
        IsPrimaryImage: primary,
        CanStoreFullImage: full,
        MaxSizeInKB: 10,
      },
    });
    assert.ok(created.status < 300, JSON.stringify(created.body));
  }
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  const over = Buffer.concat([png, Buffer.alloc(10 * 1024 + 1 - png.length)]).toString('base64');
  const refused = randomUUID();
  const create = await call('gadgets', { method: 'POST', body: { gadgetid: refused, name: 'G', new_full: over } });
  assert.equal(create.status, 400);
  assert.deepEqual(create.body.error, {
    code: '0x80072553',
    message:
      'Error occured when processing image. Reason: File size is too big. MaxSize: 0 MB, Uploaded filesize: 0 MB.',
  });
  // The row was not created, and its full image reads as empty.
  assert.equal((await call(`gadgets(${refused})/new_full/$value?size=full`)).status, 204);
  assert.equal((await call(`gadgets(${refused})`)).status, 404);
  // A non-primary image is written by an update.
  const stored = randomUUID();
  assert.equal((await call('gadgets', { method: 'POST', body: { gadgetid: stored, name: 'G' } })).status, 204);
  assert.equal((await call(`gadgets(${stored})`, { method: 'PATCH', body: { new_thumb: over } })).status, 204);
  assert.ok((await call(`gadgets(${stored})?$select=new_thumbid`)).body.new_thumbid);
});
