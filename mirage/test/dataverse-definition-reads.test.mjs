// @test-kind observation: repeated table-definition reads on the direct Dataverse Web API over loopback HTTP, checked against live answers recorded on 2026-12-17 (dec17 runs open29 *.000 and q17w-s7 s.metadata.header.*, and read-only probes of 34 addresses); invented schema, not replay cases
// dataverse-definition-reads.mjs: the sixth answered read of one address is kept, tagged and answers every later one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { WIDGET, keyRulesApi } from './support/dataverse-key-rules.mjs';
import { queryRulesApi } from './support/dataverse-query-rules.mjs';

const TABLE = "EntityDefinitions(LogicalName='widget')?$select=LogicalName,SchemaName";
const times = async (count, read) => {
  let last;
  for (let index = 0; index < count; index++) last = await read();
  return last;
};

test('the sixth read of a definition is tagged and kept, and later reads get it whatever they prefer', async (t) => {
  const { send } = await keyRulesApi(t);
  const fifth = await times(5, () => send('GET', TABLE));
  assert.equal(fifth.headers.etag, undefined);
  assert.equal(fifth.headers.expires, '-1');
  const sixth = await send('GET', TABLE);
  assert.equal(sixth.status, 200);
  assert.match(sixth.headers.etag, /^"1033\d+"$/);
  assert.equal(sixth.headers.expires, undefined);
  assert.equal(sixth.headers['odata-version'], '4.0');
  assert.equal(sixth.text, fifth.text);
  const later = await send('GET', TABLE, {
    headers: { accept: 'application/json;odata.metadata=full', prefer: 'odata.include-annotations="*"' },
  });
  assert.equal(later.status, 200);
  assert.equal(later.text, fifth.text);
  assert.equal(later.headers.etag, sixth.headers.etag);
  assert.equal(later.headers['content-type'], 'application/json; charset=utf-8');
  for (const name of ['odata-version', 'expires', 'preference-applied', 'x-content-type-options'])
    assert.equal(later.headers[name], undefined, name);
});

// @test-kind contract: a cached definition must keep the service root of the requested Web API version.
test('each API version keeps its own definition body and read count', async (t) => {
  const { get, api } = await queryRulesApi(t);
  const read = (version) => get(`../${version}/${TABLE}`);
  const current = await times(6, () => read('v9.2'));
  assert.ok(current.headers.get('etag'));
  for (const version of ['v8.2', 'v9.0', 'v9.1', 'V9.2']) {
    const fresh = await read(version);
    assert.equal(fresh.status, 200);
    assert.ok(fresh.json['@odata.context'].startsWith(`${api.origin}/api/data/${version}/`), version);
    assert.equal(fresh.headers.get('etag'), null);
  }
  const older = await times(5, () => read('v8.2'));
  assert.ok(older.headers.get('etag'));
  assert.deepEqual((await read('v8.2')).json, older.json);
  assert.deepEqual((await read('v9.2')).json, current.json);
});

// @test-kind contract: Mirage must keep the negotiated 4.01 control names and never send them to 4.0 clients.
test('a kept definition uses its negotiated OData format across repeated and mixed reads', async (t) => {
  const { send } = await keyRulesApi(t);
  const read401 = () => send('GET', TABLE, { headers: { 'odata-maxversion': '4.01' } });
  const modern = await times(6, read401);
  assert.ok(modern.headers.etag);
  assert.ok(modern.json['@context']);
  assert.equal((await read401()).text, modern.text);
  const legacy = await send('GET', TABLE);
  assert.equal(legacy.headers.etag, undefined);
  assert.equal(legacy.json['@odata.context'], modern.json['@context']);
  assert.equal(legacy.json['@context'], undefined);
  const kept = await times(6, () => send('GET', TABLE, { headers: { 'odata-maxversion': '4.0' } }));
  assert.equal(kept.text, legacy.text);
  assert.ok(kept.headers.etag);
  assert.equal((await read401()).text, modern.text);
});

test('a definition read that names the tag answers 304 at any time, and no other condition does', async (t) => {
  const { send } = await keyRulesApi(t);
  const { etag } = (await times(6, () => send('GET', TABLE))).headers;
  const other = "EntityDefinitions(LogicalName='part')?$select=LogicalName";
  for (const path of [TABLE, other])
    for (const value of [etag, `W/${etag}`]) {
      const answer = await send('GET', path, { headers: { 'if-none-match': value } });
      assert.equal(answer.status, 304, `${path} ${value}`);
      assert.equal(answer.text, '');
    }
  for (const value of ['*', '"1"'])
    assert.equal((await send('GET', TABLE, { headers: { 'if-none-match': value } })).status, 200, value);
});

test('lists below a table, its properties, failures and other queries are not kept', async (t) => {
  const { send } = await keyRulesApi(t);
  for (const path of [
    "EntityDefinitions(LogicalName='widget')/Attributes?$select=LogicalName",
    "EntityDefinitions(LogicalName='widget')/SchemaName",
    "EntityDefinitions(LogicalName='absent')",
  ]) {
    const answer = await times(8, () => send('GET', path));
    assert.equal(answer.headers.etag, undefined, path);
  }
  await times(6, () => send('GET', TABLE));
  assert.equal((await send('GET', `${TABLE},EntitySetName`)).headers.etag, undefined);
  // The written escapes of the path do not make another address.
  assert.notEqual((await send('GET', TABLE.replace("'widget'", '%27widget%27'))).headers.etag, undefined);
});

test('a metadata change starts the count again', async (t) => {
  const { send } = await keyRulesApi(t);
  const before = (await times(6, () => send('GET', TABLE))).headers.etag;
  const created = await send('POST', "EntityDefinitions(LogicalName='widget')/Attributes", {
    body: {
      '@odata.type': 'Microsoft.Dynamics.CRM.StringAttributeMetadata',
      SchemaName: 'new_Extra',
      MaxLength: 20,
      FormatName: { Value: 'Text' },
      RequiredLevel: { Value: 'None' },
      DisplayName: { LocalizedLabels: [{ Label: 'Extra', LanguageCode: 1033 }] },
    },
  });
  assert.equal(created.status, 204, created.text);
  assert.equal((await send('GET', TABLE)).headers.etag, undefined);
  const again = (await times(5, () => send('GET', TABLE))).headers.etag;
  assert.match(again, /^"1033\d+"$/);
  assert.notEqual(again, before);
});

test('the parts of a $batch share the kept answers', async (t) => {
  const { send } = await keyRulesApi(t);
  await times(6, () => send('GET', TABLE));
  const body = `--b\r\nContent-Type: application/http\r\nContent-Transfer-Encoding: binary\r\n\r\nGET /api/data/v9.2/${TABLE} HTTP/1.1\r\nAccept: application/json\r\n\r\n\r\n--b--\r\n`;
  const batch = await send('POST', '$batch', { body, headers: { 'content-type': 'multipart/mixed;boundary=b' } });
  assert.equal(batch.status, 200, batch.text);
  const part = batch.text.slice(batch.text.indexOf('HTTP/1.1 200 OK'));
  const head = part.slice(0, part.indexOf('\r\n\r\n'));
  assert.match(head, /^ETag: "1033\d+"$/m);
  assert.doesNotMatch(head, /^(?:OData-Version|Expires):/m);
});

// @test-kind contract: a cached batch part keeps its own context origin without changing the listener's answer.
test('a definition read in a batch keeps the part origin after the sixth read', async (t) => {
  const { send, base } = await keyRulesApi(t);
  const other = 'https://contoso.invalid';
  const body = `--b\r\nContent-Type: application/http\r\nContent-Transfer-Encoding: binary\r\n\r\nGET ${other}/api/data/v9.2/${TABLE} HTTP/1.1\r\nAccept: application/json\r\n\r\n\r\n--b--\r\n`;
  const read = async () => {
    const batch = await send('POST', '$batch', { body, headers: { 'content-type': 'multipart/mixed;boundary=b' } });
    assert.equal(batch.status, 200, batch.text);
    return {
      head: batch.text.slice(0, batch.text.indexOf('{')),
      text: batch.text.slice(batch.text.indexOf('{'), batch.text.lastIndexOf('}') + 1),
    };
  };
  const first = await read();
  assert.equal(new URL(JSON.parse(first.text)['@odata.context']).origin, other);
  assert.equal((await times(5, read)).text, first.text);
  const kept = await read();
  assert.match(kept.head, /^ETag: "1033\d+"$/m);
  assert.doesNotMatch(kept.head, /^(?:OData-Version|Expires):/m);
  assert.equal(kept.text, first.text);
  const local = await times(7, () => send('GET', TABLE));
  assert.equal(new URL(local.json['@odata.context']).origin, new URL(base).origin);
  assert.equal((await read()).text, first.text);
});

test('a kept table list and its count keep nosniff, a kept table does not', async (t) => {
  const { send } = await keyRulesApi(t);
  for (const [path, nosniff] of [
    [TABLE, undefined],
    ['EntityDefinitions?$select=LogicalName', 'nosniff'],
    ['EntityDefinitions/$count', 'nosniff'],
  ]) {
    const kept = await times(7, () => send('GET', path));
    assert.equal(kept.headers['odata-version'], undefined, path);
    assert.equal(kept.headers['x-content-type-options'], nosniff, path);
  }
});

test('a registered document supplies the table and relationship lists while its metadata version is current', async (t) => {
  const document =
    '<?xml version="1.0" encoding="utf-8"?><edmx:Edmx Version="4.0"><EntityContainer Name="System"><EntitySet Name="widgets" /></EntityContainer></edmx:Edmx>';
  const registered = (metadataVersion) => ({
    metadataVersion,
    document,
    sets: ['widgets'],
    entityDefinitions: [
      { LogicalName: 'widget', MetadataId: WIDGET(1) },
      { LogicalName: 'elsewhere', MetadataId: WIDGET(2) },
    ],
    relationshipDefinitions: [
      {
        '@odata.type': '#Microsoft.Dynamics.CRM.OneToManyRelationshipMetadata',
        SchemaName: 'elsewhere_widgets',
        MetadataId: WIDGET(3),
      },
    ],
    sha256: createHash('sha256').update(document).digest('hex'),
  });
  const first = await keyRulesApi(t);
  const version = /"1033(\d+)"/.exec((await times(6, () => first.send('GET', TABLE))).headers.etag)[1];
  const { send } = await keyRulesApi(t, { metadataDocument: registered(version) });
  const names = (answer) => answer.json.value.map((row) => row.LogicalName ?? row.SchemaName);
  assert.deepEqual(names(await send('GET', 'EntityDefinitions?$select=LogicalName')), ['widget', 'elsewhere']);
  assert.match((await send('GET', 'EntityDefinitions/$count')).text, /2$/);
  assert.deepEqual(names(await send('GET', 'RelationshipDefinitions?$select=SchemaName')), ['elsewhere_widgets']);
  const stale = await keyRulesApi(t, { metadataDocument: registered('1') });
  assert.equal(names(await stale.send('GET', 'EntityDefinitions?$select=LogicalName')).includes('elsewhere'), false);
});
