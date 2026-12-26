// @test-kind observation: the expected values are the answers of the Dataverse Web API, recorded 2026-12-24, two runs each
// The name a file column brings to a read, and what an upload refuses. Of a page of rows the first one decides: when it has
// a file, every row carries the name of its file or null, else no row carries the property. Invented schema, loopback only.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { APPS, startSecuredOrganization } from './support/secured-reads.mjs';
import { soapSession } from './support/soap-session.mjs';

const BYTES = { 'content-type': 'application/octet-stream' };
const upload = (session, id, name) =>
  session.request(`x_items(${id})/x_doc`, {
    method: 'PATCH',
    headers: { ...BYTES, 'x-ms-file-name': name },
    body: Buffer.from(name),
  });

let session;
// The cases: A1 and D1 have a file, A2, B1 and C1 none, B2 has one; case E has no row.
const cases = {};
const docs = {};
before(async () => {
  session = await soapSession();
  for (const name of 'ABCDE') cases[name] = await session.create({ x_name: `case ${name}` });
  for (const [name, file] of Object.entries({ A1: true, A2: false, B1: false, B2: true, C1: false, D1: true })) {
    docs[name] = await session.create({ x_name: name, 'x_parent@odata.bind': `/x_items(${cases[name[0]]})` });
    if (file) assert.equal((await upload(session, docs[name], `${name}.txt`)).status, 204);
  }
});
after(() => session.close());

const read = async (route, headers) => {
  const { status, body } = await session.call(route, { headers });
  assert.equal(status, 200, `${route}: ${JSON.stringify(body)}`);
  return body;
};
// The name of each row, or 'missing' where the row has no such property. The column itself is always there.
const namesOf = (rows) =>
  Object.fromEntries(
    rows.map((row) => {
      assert.ok(Object.hasOwn(row, 'x_doc'), row.x_name);
      return [row.x_name, Object.hasOwn(row, 'x_doc_name') ? row.x_doc_name : 'missing'];
    }),
  );
const missing = (...names) => Object.fromEntries(names.map((name) => [name, 'missing']));
const ALL = { A1: 'A1.txt', A2: null, B1: null, B2: 'B2.txt', C1: null, D1: 'D1.txt' };
const pick = (...names) => Object.fromEntries(names.map((name) => [name, ALL[name]]));

test('the first row of a list decides whether its rows carry the name of a file', async () => {
  const list = (filter, order = 'x_name', select = 'x_name,x_doc') =>
    read(`x_items?$select=${select}&$orderby=${order}&$filter=${filter}`).then((body) => namesOf(body.value));
  const all = '_x_parent_value ne null';
  const later = `x_name ge 'B1' and ${all}`;
  assert.deepEqual(await list(all), ALL);
  assert.deepEqual(await list(all, 'x_name desc'), ALL);
  assert.deepEqual(await list(later), missing('B1', 'B2', 'C1', 'D1'));
  assert.deepEqual(await list(later, 'x_name', 'x_name,x_doc,x_doc_name'), pick('B1', 'B2', 'C1', 'D1'));
  assert.deepEqual(
    namesOf((await read(`x_items(${cases.A})/x_item_parent?$select=x_name,x_doc&$orderby=x_name`)).value),
    pick('A1', 'A2'),
  );
  assert.deepEqual(
    namesOf((await read(`x_items(${cases.B})/x_item_parent?$select=x_name,x_doc&$orderby=x_name`)).value),
    missing('B1', 'B2'),
  );
  for (const [name, expected] of [
    ['A1', pick('A1')],
    ['A2', missing('A2')],
  ])
    assert.deepEqual(namesOf([await read(`x_items(${docs[name]})?$select=x_name,x_doc`)]), expected);
});

test('each page decides anew', async () => {
  const prefer = { prefer: 'odata.maxpagesize=2' };
  const pages = [];
  let next = 'x_items?$select=x_name,x_doc&$orderby=x_name&$filter=_x_parent_value ne null';
  while (next) {
    const body = await read(next, prefer);
    pages.push(namesOf(body.value));
    next = body['@odata.nextLink']?.split('/api/data/v9.2/')[1];
  }
  assert.deepEqual(pages, [pick('A1', 'A2'), missing('B1', 'B2'), missing('C1', 'D1')]);
});

test('the first expanded row of the whole page decides for the expanded rows of every row', async () => {
  const expanded = async (options, { filter = "startswith(x_name,'case')", order = 'x_name' } = {}) => {
    const body = await read(
      `x_items?$select=x_name&$orderby=${order}&$filter=${filter}&$expand=x_item_parent${options && `(${options})`}`,
    );
    return namesOf(body.value.flatMap((row) => row.x_item_parent));
  };
  const select = '$select=x_name,x_doc';
  const later = { filter: "startswith(x_name,'case') and x_name ne 'case A'" };
  assert.deepEqual(await expanded(`${select};$orderby=x_name`), ALL);
  assert.deepEqual(await expanded(`${select};$orderby=x_name`, { order: 'x_name desc' }), ALL, 'case E has no row');
  assert.deepEqual(await expanded(`${select};$orderby=x_name`, later), missing('B1', 'B2', 'C1', 'D1'));
  assert.deepEqual(await expanded(`${select};$orderby=x_name desc`), missing(...Object.keys(ALL)));
  assert.deepEqual(await expanded(`${select},x_doc_name;$orderby=x_name`, later), pick('B1', 'B2', 'C1', 'D1'));
  assert.deepEqual(await expanded('', later), pick('B1', 'B2', 'C1', 'D1'));
  const single = async (name) =>
    namesOf(
      (await read(`x_items(${cases[name]})?$select=x_name&$expand=x_item_parent(${select};$orderby=x_name)`))
        .x_item_parent,
    );
  assert.deepEqual(await single('A'), pick('A1', 'A2'));
  assert.deepEqual(await single('B'), missing('B1', 'B2'));
  assert.deepEqual(await single('C'), missing('C1'));
  assert.deepEqual(await single('D'), pick('D1'));
});

const fetchXml = (inner) =>
  `x_items?fetchXml=${encodeURIComponent(`<fetch><entity name="x_item">${inner}</entity></fetch>`)}`;
test('in fetchXml a later row with a file has its name, although the first row has none', async () => {
  const { value, '@odata.context': context } = await read(
    fetchXml(
      `<attribute name="x_name"/><attribute name="x_doc"/><order attribute="x_name"/><filter><condition attribute="x_parent" operator="eq" value="${cases.B}"/></filter>`,
    ),
  );
  // The context leaves the name out then.
  assert.deepEqual(/\(([^)]*)\)$/.exec(context)[1].split(',').sort(), ['x_doc', 'x_itemid', 'x_name']);
  const [first, later] = value;
  assert.deepEqual([first.x_name, 'x_doc' in first, 'x_doc_name' in first], ['B1', false, false]);
  assert.deepEqual([later.x_name, typeof later.x_doc, later.x_doc_name], ['B2', 'string', 'B2.txt']);
});

test('a cross-applied file column answers only the name, and an alias on it a SQL error', async () => {
  const route = (type, { alias = '', attribute = '' } = {}) =>
    fetchXml(
      `<attribute name="x_name"/><filter><condition attribute="x_itemid" operator="in"><value>${cases.C}</value><value>${cases.D}</value></condition></filter><order attribute="x_name"/>` +
        `<link-entity name="x_item" from="x_parent" to="x_itemid" link-type="${type}"${alias}><attribute name="x_doc"${attribute}/></link-entity>`,
    );
  const columns = async (...options) =>
    (await read(route(...options))).value.map((row) =>
      Object.fromEntries(Object.entries(row).filter(([name]) => /doc/i.test(name) && !name.includes('@'))),
    );
  const apply = 'matchfirstrowusingcrossapply';
  assert.deepEqual(await columns(apply), [{}, { x_doc_Name: 'D1.txt' }]);
  assert.deepEqual(await columns(apply, { alias: ' alias="d"' }), [{}, { x_doc_Name: 'D1.txt' }]);
  const { x_doc: file } = await read(`x_items(${docs.D1})?$select=x_doc`);
  for (const type of ['inner', 'outer'])
    assert.deepEqual(await columns(type), [{}, { 'x_item1.x_doc': file, 'x_item1.x_doc_x_doc_name': 'D1.txt' }]);
  for (const [options, status, code, text] of [
    [[apply, { attribute: ' alias="doc"' }], 500, '0x80044150', /Sql Number: 207$/],
    [['in'], 400, '0x80041121', /^In doesn't support attribute inside linkentity expression\.$/],
    [['exists'], 400, '0x80041121', /^Exists doesn't support attribute inside linkentity expression\.$/],
  ]) {
    const answer = await session.call(route(...options));
    assert.deepEqual([answer.status, answer.body.error.code], [status, code]);
    assert.match(answer.body.error.message.trim(), text);
  }
});

test('an upload without a byte is refused and the row keeps its file', async () => {
  const json = { 'content-type': 'application/json' };
  const named = { ...BYTES, 'x-ms-file-name': 'empty.txt' };
  for (const [method, headers] of [
    ['PUT', BYTES],
    ['PUT', named],
    ['PUT', json],
    ['PATCH', BYTES],
    ['PATCH', named],
  ])
    for (const name of ['A1', 'A2']) {
      const answer = await session.request(`x_items(${docs[name]})/x_doc`, { method, headers, body: '' });
      const { error } = await answer.json();
      assert.deepEqual(
        [answer.status, error.code, error.message],
        [400, '0x80060888', 'Validate the request.'],
        method,
      );
    }
  const kept = await session.request(`x_items(${docs.A1})/x_doc/$value`);
  assert.deepEqual([kept.status, await kept.text()], [200, 'A1.txt']);
  assert.equal((await read(`x_items(${docs.A2})?$select=x_doc`)).x_doc, null);
});

test('the token of an unfinished upload is no value for a file column', async () => {
  const started = await session.call('InitializeFileBlocksUpload', {
    method: 'POST',
    body: {
      Target: { '@odata.type': 'Microsoft.Dynamics.CRM.x_item', x_itemid: docs.A2 },
      FileAttributeName: 'x_doc',
      FileName: 'later.txt',
    },
  });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const token = started.body.FileContinuationToken;
  const { status, body } = await session.call(`x_items(${docs.A2})`, {
    method: 'PATCH',
    body: { x_name: 'changed', x_doc: token },
  });
  assert.deepEqual(
    [status, body.error.code, body.error.message],
    [400, '0x80060888', `The file attribute value sent ${token} is not a valid Guid.`],
  );
  assert.equal((await read(`x_items(${docs.A2})?$select=x_name`)).x_name, 'A2');
});

test('an elastic row with a file has no file name', async (t) => {
  const organization = await startSecuredOrganization({
    envPrefix: 'PAQ_ELASTIC_FILE',
    apps: { admin: APPS.admin },
    mappings: {
      x_flex: {
        logicalName: 'x_flex',
        entitySet: 'x_flexes',
        idColumn: 'x_flexid',
        nameColumn: 'x_name',
        ownership: 'UserOwned',
        tableType: 'Elastic',
        fields: {
          x_name: { dataverseType: 'nvarchar' },
          x_file: { dataverseType: 'file' },
          x_file_name: { dataverseType: 'nvarchar' },
          partitionid: { dataverseType: 'nvarchar' },
          ttlinseconds: { dataverseType: 'int' },
        },
      },
    },
  });
  t.after(() => organization.close());
  const { call, transport, tokens } = organization;
  const { x_flexid: id } = (await call('admin', 'POST', 'x_flexes', { x_name: 'one' })).body;
  const file = (options) =>
    fetch(`${transport.origin}/api/data/v9.2/x_flexes(${id})/x_file${options?.path ?? ''}`, {
      ...options,
      headers: { authorization: `Bearer ${tokens.admin}`, ...options?.headers },
    });
  const sent = await file({ method: 'PATCH', headers: { ...BYTES, 'x-ms-file-name': 'one.txt' }, body: 'bytes' });
  assert.equal(sent.status, 204, await sent.text());
  const { body, text } = await call('admin', 'GET', `x_flexes(${id})?$select=x_file,x_file_name`);
  assert.equal(typeof body.x_file, 'string', text);
  assert.equal(body.x_file_name, null);
  assert.equal(await (await file({ path: '/$value' })).text(), 'bytes');
});
