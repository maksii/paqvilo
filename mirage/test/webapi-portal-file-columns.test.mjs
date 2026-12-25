// @test-kind observation: file columns of the portal Web API, recorded on hosted Power Pages on 2026-12-22 in two agreeing runs; invented schema and data, not a replay case
import test from 'node:test';
import assert from 'node:assert/strict';
import { simulatorFixture } from './fixtures/source-site.mjs';
import { signInHeaders } from '../testing/session.mjs';
import { soapSession } from './support/soap-session.mjs';

const G = (n) => `0dec2200-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [FULL, EMPTY, LINKED, UNLINKED, CONTACT, MEMBER] = [1, 2, 11, 12, 21, 31].map(G);
const text = { dataverseType: 'nvarchar', maxLength: 100 };
const SETTINGS = {
  'Webapi/x_document/enabled': 'true',
  'Webapi/x_document/fields': 'x_name,x_file,x_document_reviews',
  'Webapi/x_review/enabled': 'true',
  'Webapi/x_review/fields': 'x_name,x_document',
};
const FILES = {
  'website.yml': `adx_websiteid: ${G(90)}\nadx_name: Contoso documents`,
  'webrole.yml': `- adx_webroleid: ${MEMBER}\n  adx_name: Member`,
  'web-pages/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
  'sitesetting.yml': Object.entries(SETTINGS)
    .map(
      ([name, value], index) => `- adx_sitesettingid: ${G(50 + index)}\n  adx_name: ${name}\n  adx_value: "${value}"`,
    )
    .join('\n'),
};
const allow = (entity) => ({
  id: entity,
  entity,
  scope: 'global',
  roles: ['Member'],
  operations: ['read', 'create', 'update', 'append', 'appendTo'],
});

// A document with an uploaded file and one without, each named by a review.
async function site(t, { files = {}, file = { dataverseType: 'file' }, upload = true, tables = {} } = {}) {
  const app = await simulatorFixture(t, {
    prefix: 'portal-file-columns-',
    files: { ...FILES, ...files },
    port: 0,
    watch: false,
    initial: {
      version: 1,
      mappings: {
        contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' },
        x_document: {
          entitySet: 'x_documents',
          idColumn: 'x_documentid',
          nameColumn: 'x_name',
          fields: { x_name: text, x_file: file, x_review: { dataverseType: 'lookup', targets: ['x_review'] } },
          relationships: {
            x_document_reviews: { entity: 'x_review', from: 'x_documentid', to: 'x_document', many: true },
          },
        },
        x_review: {
          entitySet: 'x_reviews',
          idColumn: 'x_reviewid',
          nameColumn: 'x_name',
          fields: { x_name: text, x_document: { dataverseType: 'lookup', targets: ['x_document'] } },
          relationships: {
            x_document: { entity: 'x_document', from: 'x_document', to: 'x_documentid', many: false },
            x_review_documents: { entity: 'x_document', from: 'x_reviewid', to: 'x_review', many: true },
          },
        },
      },
      tables: {
        contact: [{ contactid: CONTACT, fullname: 'Invented Visitor', statecode: 0 }],
        x_document: [
          { x_documentid: FULL, x_name: 'Full', x_review: { id: LINKED, logical_name: 'x_review' } },
          { x_documentid: EMPTY, x_name: 'Vacant', x_review: { id: UNLINKED, logical_name: 'x_review' } },
        ],
        x_review: [
          { x_reviewid: LINKED, x_name: 'Full', x_document: { id: FULL, logical_name: 'x_document' } },
          { x_reviewid: UNLINKED, x_name: 'Vacant', x_document: { id: EMPTY, logical_name: 'x_document' } },
        ],
        ...tables,
      },
      permissions: [allow('x_document'), allow('x_review')],
      settings: { permissionMode: 'enforce' },
      simulator: {
        mode: 'local',
        pageMode: 'local',
        permissionSource: 'configured',
        live: {},
        endpoints: [],
        contactRoles: [{ contactId: CONTACT, roleId: MEMBER }],
      },
    },
  });
  const session = { ...signInHeaders(app, CONTACT), __RequestVerificationToken: app.csrf };
  const call = async (route, { method = 'GET', body, headers } = {}) => {
    const response = await fetch(`${app.url}/_api/${route}`, {
      method,
      headers: { ...session, 'content-type': 'application/json', ...headers },
      body: typeof body === 'string' || body === undefined ? body : JSON.stringify(body),
    });
    const raw = await response.text();
    return { status: response.status, raw, json: raw.startsWith('{') ? JSON.parse(raw) : null };
  };
  const put = () =>
    call(`x_documents(${FULL})/x_file`, {
      method: 'PUT',
      body: 'invented bytes',
      headers: { 'content-type': 'application/octet-stream', 'x-ms-file-name': 'summary.json' },
    });
  if (upload) assert.equal((await put()).status, 204);
  const row = (id) => app.store.tableRows('x_document').find((item) => item.x_documentid === id);
  const fetchXml = async (entity) => {
    const answer = await call(`${entity.set}?fetchXml=${encodeURIComponent(`<fetch>${entity.xml}</fetch>`)}`);
    assert.equal(answer.status, 200, answer.raw);
    return answer.json.value;
  };
  return { app, call, row, fetchXml };
}

const DOCUMENTS = (attribute) => ({
  set: 'x_documents',
  xml: `<entity name="x_document"><attribute name="x_name"/>${attribute}<order attribute="x_name"/></entity>`,
});
const REVIEWS = (attribute) => ({
  set: 'x_reviews',
  xml: `<entity name="x_review"><attribute name="x_name"/><order attribute="x_name"/><link-entity name="x_document" from="x_documentid" to="x_document" alias="d">${attribute}</link-entity></entity>`,
});
// The properties of a row that belong to its file, without their annotations.
const ofFile = (row) =>
  Object.fromEntries(Object.entries(row).filter(([key]) => /file|doc_|^doc$/.test(key) && !key.includes('@')));

test('fetchXml answers the name of a file by its own name, in a link after the key of its column, and nothing for an empty column', async (t) => {
  const { row, fetchXml } = await site(t);
  const file = row(FULL).x_file;
  const plain = await fetchXml(DOCUMENTS('<attribute name="x_file"/>'));
  assert.deepEqual(plain.map(ofFile), [{ x_file: file, x_file_name: 'summary.json' }, {}]);
  const aliased = await fetchXml(DOCUMENTS('<attribute name="x_file" alias="doc"/>'));
  assert.deepEqual(aliased.map(ofFile), [{ doc: file, x_file_name: 'summary.json' }, {}]);
  const linked = await fetchXml(REVIEWS('<attribute name="x_file"/>'));
  assert.deepEqual(linked.map(ofFile), [{ 'd.x_file': file, 'd.x_file_x_file_name': 'summary.json' }, {}]);
  const both = await fetchXml(REVIEWS('<attribute name="x_file" alias="doc"/>'));
  assert.deepEqual(both.map(ofFile), [{ doc: file, doc_x_file_name: 'summary.json' }, {}]);
  // Only a name of a link, or one after an alias, is annotated with its column.
  const annotated = (row) => Object.keys(row).filter((key) => /_name@.*AttributeName$/.test(key) && /file/.test(key));
  assert.deepEqual([...plain, ...aliased].flatMap(annotated), []);
  assert.deepEqual([...linked, ...both].flatMap(annotated), [
    'd.x_file_x_file_name@OData.Community.Display.V1.AttributeName',
    'doc_x_file_name@OData.Community.Display.V1.AttributeName',
  ]);
});

const contextColumns = (answer) => /\(([^)]*)\)$/.exec(answer['@odata.context'])[1];
const read = (table, content) => `<fetch><entity name="${table}">${content}</entity></fetch>`;
// Each query with the columns its context lists: `name`, `file` and `id` stand for the columns of the table read.
const contexts = (name, file, id) => [
  [`<attribute name="${name}"/><attribute name="${file}"/>`, [name, file, id, `${file}_name`]],
  [`<attribute name="${file}"/><order attribute="${name}"/>`, [file, id, name, `${file}_name`]],
  [`<attribute name="${name}"/><attribute name="${file}" alias="doc"/>`, [name, id, `${file}_name`, file]],
  [`<attribute name="${name}"/><attribute name="${file}_name"/>`, [name, id, `${file}_name`]],
];

test('the context of a portal fetchXml read lists the name of a file last and nothing of a link', async (t) => {
  // A query that selects the name itself needs it listed.
  const listed = FILES['sitesetting.yml'].replace('x_name,x_file,', 'x_name,x_file,x_file_name,');
  const { call } = await site(t, { files: { 'sitesetting.yml': listed } });
  const link = `<attribute name="x_name"/><link-entity name="x_document" from="x_documentid" to="x_document" alias="d"><attribute name="x_file"/></link-entity>`;
  for (const [table, content, columns] of [
    ...contexts('x_name', 'x_file', 'x_documentid').map((query) => ['x_document', ...query]),
    ['x_review', link, ['x_name', 'x_reviewid']],
  ])
    for (const headers of [{}, { prefer: 'odata.include-annotations="*"' }]) {
      const answer = await call(`${table}s?fetchXml=${encodeURIComponent(read(table, content))}`, { headers });
      assert.equal(answer.status, 200, answer.raw);
      assert.equal(contextColumns(answer.json), columns.join(), content);
    }
});

test('the context of a Dataverse fetchXml read lists the same columns', async (t) => {
  const session = await soapSession();
  t.after(() => session.close());
  const id = await session.create({ x_name: 'a' });
  const upload = await session.request(`x_items(${id})/x_doc`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/octet-stream', 'x-ms-file-name': 'summary.json' },
    body: Buffer.from('invented bytes'),
  });
  assert.equal(upload.status, 204);
  const link = `<attribute name="x_name"/><link-entity name="x_item" from="x_itemid" to="x_itemid" alias="d"><attribute name="x_doc"/></link-entity>`;
  for (const [content, columns] of [...contexts('x_name', 'x_doc', 'x_itemid'), [link, ['x_name', 'x_itemid']]])
    for (const headers of [{}, { prefer: 'odata.include-annotations="*"' }]) {
      const answer = await session.call(`x_items?fetchXml=${encodeURIComponent(read('x_item', content))}`, { headers });
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      assert.equal(contextColumns(answer.body), columns.join(), content);
    }
});

test('a $select list names a missing file null, a single row and an expanded row leave the name out', async (t) => {
  const { call, row } = await site(t);
  const file = row(FULL).x_file;
  const list = await call('x_documents?$select=x_name,x_file&$orderby=x_name');
  assert.deepEqual(list.json.value.map(ofFile), [
    { x_file: file, x_file_name: 'summary.json' },
    { x_file: null, x_file_name: null },
  ]);
  const single = await call(`x_documents(${EMPTY})?$select=x_name,x_file`);
  assert.deepEqual(ofFile(single.json), { x_file: null });
  const expanded = await call(`x_reviews(${UNLINKED})?$select=x_name&$expand=x_document($select=x_file)`);
  assert.deepEqual(ofFile(expanded.json.x_document), { x_file: null });
});

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs, each answer read twice, as a signed-in contact, with the file column alone in the fields setting: which reads answer the file, its name and the key of the row, and the text of each refusal
test('a file column that is alone in the fields setting is read with its name and the key, but not as all columns', async (t) => {
  const { call, row } = await site(t, {
    files: { 'sitesetting.yml': FILES['sitesetting.yml'].replace('x_name,x_file,x_document_reviews', 'x_file') },
  });
  const query = (set, xml) => `${set}?fetchXml=${encodeURIComponent(`<fetch>${xml}</fetch>`)}`;
  const documents = (inner) => query('x_documents', `<entity name="x_document">${inner}</entity>`);
  const reviews = (inner) => query(REVIEWS('').set, REVIEWS(inner).xml);
  const FILE = '<attribute name="x_file"/>';
  const KEY = `<filter><condition attribute="x_documentid" operator="eq" value="${FULL}"/></filter>`;
  const read = async (route) => {
    const answer = await call(route);
    assert.equal(answer.status, 200, `${route} ${answer.raw}`);
    return answer.json;
  };
  const values = ({ x_file, x_file_name, x_documentid }) => ({ x_file, x_file_name, x_documentid });
  const full = { x_file: row(FULL).x_file, x_file_name: 'summary.json', x_documentid: FULL };

  assert.deepEqual(values(await read(`x_documents(${FULL})?$select=x_file`)), full);
  assert.deepEqual(values(await read(`x_documents(${FULL})`)), full);
  assert.deepEqual(values((await read(documents(FILE))).value[0]), full);
  const expanded = await read(`x_reviews(${LINKED})?$select=x_name&$expand=x_document($select=x_file)`);
  assert.deepEqual(values(expanded.x_document), full);
  const linked = (await read(reviews(FILE))).value[0];
  assert.deepEqual(
    [linked['d.x_file'], linked['d.x_file_x_file_name'], linked.x_reviewid],
    [full.x_file, full.x_file_name, LINKED],
  );

  const refused = (attribute) => ({
    error: { code: '90040101', message: `Attribute ${attribute} in table x_document is not enabled for Web Api.` },
  });
  for (const [route, attribute] of [
    [documents('<all-attributes/>'), 'All Columns'],
    [documents(`<all-attributes/>${KEY}`), 'All Columns'],
    [reviews('<all-attributes/>'), 'All Columns'],
    [documents(FILE + KEY), 'x_documentid'],
    [`x_documents?$select=x_file&$filter=x_documentid eq ${FULL}`, 'x_documentid'],
  ]) {
    const answer = await call(route);
    assert.deepEqual([answer.status, answer.json], [403, refused(attribute)], route);
  }
});

// The rows of the recording: D1, D4 and D5 have no file, and C5 has no document.
const FILED = ['D2', 'D3', 'D6'];
const DOCUMENTS_OF = { C1: ['D1'], C2: ['D2'], C3: ['D3', 'D4'], C4: ['D5', 'D6'], C5: [] };
const idOf = (name) => G((name.startsWith('C') ? 100 : 200) + Number(name[1]));
async function firstRows(t) {
  const listed = FILES['sitesetting.yml']
    .replace('x_name,x_file,x_document_reviews', 'x_documentid,x_name,x_review,x_file,x_file_name,createdon')
    .replace('x_name,x_document"', 'x_reviewid,x_name"');
  const { call } = await site(t, {
    files: { 'sitesetting.yml': listed },
    upload: false,
    tables: {
      x_review: Object.keys(DOCUMENTS_OF).map((name) => ({ x_reviewid: idOf(name), x_name: name })),
      x_document: Object.entries(DOCUMENTS_OF).flatMap(([parent, names]) =>
        names.map((name) => ({
          x_documentid: idOf(name),
          x_name: name,
          x_review: { id: idOf(parent), logical_name: 'x_review' },
        })),
      ),
    },
  });
  for (const name of FILED) {
    const headers = { 'content-type': 'application/octet-stream', 'x-ms-file-name': `${name}.txt` };
    const answer = await call(`x_documents(${idOf(name)})/x_file`, { method: 'PUT', body: 'invented', headers });
    assert.equal(answer.status, 204, answer.raw);
  }
  return async (route) => {
    const answer = await call(route);
    assert.equal(answer.status, 200, `${route} ${answer.raw}`);
    return answer.json;
  };
}
const hasFile = (row) => FILED.includes(row.x_name);
// Each row with its file and the name of the file: `named` is whether the first row has a file.
const assertFileNames = (rows, names, named, label) => {
  assert.deepEqual(
    rows.map((row) => row.x_name),
    names,
    label,
  );
  for (const row of rows) {
    assert.equal(typeof row.x_file, hasFile(row) ? 'string' : 'object', `${label} ${row.x_name}`);
    const expected = hasFile(row) ? `${row.x_name}.txt` : null;
    assert.deepEqual(
      Object.entries(row).filter(([key]) => key === 'x_file_name'),
      named ? [['x_file_name', expected]] : [],
      `${label} ${row.x_name}`,
    );
  }
};

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs, each answer read twice, as a signed-in contact with a Global table permission: the first row of a $select list, and the first related row of all rows of the page, decides whether the rows carry the name of a file
test('the first row of a portal read decides whether its rows carry the name of a file', async (t) => {
  const read = await firstRows(t);
  const list = async (order) => (await read(`x_documents?$select=x_name,x_file&$orderby=${order}`)).value;
  assertFileNames(await list('x_name'), ['D1', 'D2', 'D3', 'D4', 'D5', 'D6'], false, 'list');
  assertFileNames(await list('x_name desc'), ['D6', 'D5', 'D4', 'D3', 'D2', 'D1'], true, 'list descending');

  const related = '$expand=x_review_documents($select=x_name,x_file;$orderby=x_name)';
  const expanded = async (filter) => {
    const { value } = await read(`x_reviews?$select=x_name&$orderby=x_name${filter}&${related}`);
    return value.flatMap((row) => row.x_review_documents);
  };
  assertFileNames(await expanded(''), ['D1', 'D2', 'D3', 'D4', 'D5', 'D6'], false, 'expanded list');
  const later = "&$filter=x_name eq 'C2' or x_name eq 'C3' or x_name eq 'C4'";
  assertFileNames(await expanded(later), ['D2', 'D3', 'D4', 'D5', 'D6'], true, 'expanded list from C2');
  const empty = await read(
    `x_reviews?$select=x_name&$orderby=x_name desc&$filter=x_name eq 'C1' or x_name eq 'C5'&${related}`,
  );
  assertFileNames(
    empty.value.flatMap((row) => row.x_review_documents),
    ['D1'],
    false,
    'expanded list from C5',
  );
  for (const [parent, named] of [
    ['C1', false],
    ['C2', true],
    ['C3', true],
    ['C4', false],
  ]) {
    const one = await read(`x_reviews(${idOf(parent)})?$select=x_name&${related}`);
    assertFileNames(one.x_review_documents, DOCUMENTS_OF[parent], named, parent);
  }
});

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs, each answer read twice, as a signed-in contact with a Global table permission: a fetchXml read names every file, whatever the first row has, and its context lists the name only when the first row has a file
test('a portal fetchXml read names every file and lists the name when the first row has a file', async (t) => {
  const read = await firstRows(t);
  const [NAME, FILE, UP] = ['<attribute name="x_name"/>', '<attribute name="x_file"/>', '<order attribute="x_name"/>'];
  const DOWN = UP.replace('/>', ' descending="true"/>');
  for (const [inner, columns] of [
    [NAME + FILE + UP, 'x_name,x_documentid,x_file'],
    [NAME + FILE + DOWN, 'x_name,x_file,x_documentid,x_file_name'],
    [FILE + UP, 'x_documentid,x_name,x_file'],
    [FILE + DOWN, 'x_file,x_documentid,x_name,x_file_name'],
    [FILE, 'x_documentid,x_file'],
  ]) {
    const xml = `<fetch><entity name="x_document">${inner}</entity></fetch>`;
    const body = await read(`x_documents?fetchXml=${encodeURIComponent(xml)}`);
    assert.equal(contextColumns(body), columns, inner);
    assert.equal(body.value.length, 6);
    const names = body.value.map((row) => row.x_file_name).filter(Boolean);
    assert.deepEqual(
      names.sort(),
      FILED.map((name) => `${name}.txt`),
    );
    for (const row of body.value) assert.equal('x_file' in row, 'x_file_name' in row, inner);
  }
});

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs, as a signed-in contact with a Global table permission: a file column in a matchfirstrowusingcrossapply link, with and without an alias of the link, answers the file and its name of every related row, since the site sends the link without its type
test('a portal fetchXml read names the files of a link that loses its type', async (t) => {
  const read = await firstRows(t);
  for (const [alias, key] of [
    ['', 'x_document1'],
    [' alias="d"', 'd'],
  ]) {
    const link = `<link-entity name="x_document" from="x_review" to="x_reviewid"${alias} link-type="matchfirstrowusingcrossapply"><attribute name="x_file"/></link-entity>`;
    const xml = `<fetch><entity name="x_review"><attribute name="x_name"/><order attribute="x_name"/>${link}</entity></fetch>`;
    const { value } = await read(`x_reviews?fetchXml=${encodeURIComponent(xml)}`);
    assert.deepEqual(
      value.map((row) => row.x_name),
      ['C1', 'C2', 'C3', 'C3', 'C4', 'C4'],
    );
    const named = value.filter((row) => row[`${key}.x_file`]);
    assert.deepEqual(named.map((row) => row[`${key}.x_file_x_file_name`]).sort(), ['D2.txt', 'D3.txt', 'D6.txt']);
    for (const row of value) {
      const keys = Object.keys(row).filter((name) => name.startsWith(`${key}.`) && !name.includes('@'));
      assert.equal(keys.length, named.includes(row) ? 2 : 0, JSON.stringify(row));
    }
    const annotation = '@OData.Community.Display.V1.AttributeName';
    assert.ok(named.every((row) => row[`${key}.x_file${annotation}`] === 'x_file'));
    assert.ok(named.every((row) => `${key}.x_file_x_file_name${annotation}` in row));
  }
});

// @test-kind observation: hosted Power Pages, seen once on 2026-12-22: a list with $expand=<children>($select=x_file) answers x_file_name with null for a child without a file
test('a collection expanded in a list names a missing file null', async (t) => {
  const listed = FILES['sitesetting.yml'].replace('"x_name,x_document"', '"x_name,x_document,x_review_documents"');
  const { call, row } = await site(t, { files: { 'sitesetting.yml': listed } });
  const { status, raw, json } = await call(
    'x_reviews?$select=x_name&$orderby=x_name&$expand=x_review_documents($select=x_name,x_file)',
  );
  assert.equal(status, 200, raw);
  assert.deepEqual(
    json.value.map((review) => review.x_review_documents.map(ofFile)),
    [[{ x_file: row(FULL).x_file, x_file_name: 'summary.json' }], [{ x_file: null, x_file_name: null }]],
  );
});

// @test-kind observation: hosted Dataverse Web API, seen once on 2026-12-22: the same list names a missing file null
test('a collection expanded in a Dataverse list names a missing file null', async (t) => {
  const session = await soapSession();
  t.after(() => session.close());
  const parents = [await session.create({ x_name: 'p1' }), await session.create({ x_name: 'p2' })];
  const [full] = [
    await session.create({ x_name: 'Full', 'x_parent@odata.bind': `/x_items(${parents[0]})` }),
    await session.create({ x_name: 'Vacant', 'x_parent@odata.bind': `/x_items(${parents[1]})` }),
  ];
  const upload = await session.request(`x_items(${full})/x_doc`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/octet-stream', 'x-ms-file-name': 'summary.json' },
    body: Buffer.from('invented bytes'),
  });
  assert.equal(upload.status, 204);
  const { status, body } = await session.call(
    "x_items?$select=x_name&$orderby=x_name&$filter=startswith(x_name,'p')&$expand=x_item_parent($select=x_name,x_doc)",
  );
  assert.equal(status, 200, JSON.stringify(body));
  const [[named], [missing]] = body.value.map((row) => row.x_item_parent);
  assert.deepEqual([named.x_name, named.x_doc_name], ['Full', 'summary.json']);
  assert.deepEqual([missing.x_name, missing.x_doc, missing.x_doc_name], ['Vacant', null, null]);
});

test('a file column in the body of a PATCH or a POST is ignored', async (t) => {
  const { call, row } = await site(t);
  const { x_file: file } = row(FULL);
  for (const value of [null, G(77)]) {
    const patched = await call(`x_documents(${FULL})`, { method: 'PATCH', body: { x_name: 'Kept', x_file: value } });
    assert.equal(patched.status, 204, patched.raw);
    assert.deepEqual([row(FULL).x_name, row(FULL).x_file, row(FULL).x_file_name], ['Kept', file, 'summary.json']);
  }
  const alone = await call(`x_documents(${FULL})`, { method: 'PATCH', body: { x_file: null } });
  assert.equal(alone.status, 204, alone.raw);
  assert.equal((await call(`x_documents(${FULL})/x_file/$value`)).raw, 'invented bytes');
  for (const [name, value] of [
    ['Sent the id of another row', file],
    ['Sent null', null],
  ]) {
    const created = await call('x_documents', { method: 'POST', body: { x_name: name, x_file: value } });
    assert.equal(created.status, 204, created.raw);
    const stored = await call(`x_documents?$select=x_file&$filter=x_name eq '${name}'`);
    assert.deepEqual(stored.json.value.map(ofFile), [{ x_file: null }]);
  }
  // The column's own route still removes the file.
  assert.equal((await call(`x_documents(${FULL})/x_file`, { method: 'DELETE' })).status, 204);
  assert.equal(row(FULL).x_file ?? null, null);
});

// @test-kind security: a file name follows the column permission of the name column, by every key a fetchXml read gives it
test('fetchXml answers a file name only with the column permission of the name', async (t) => {
  const [CREATE, READ] = [746610000, 746610001];
  for (const permission of [READ, CREATE]) {
    const { call, fetchXml } = await site(t, {
      files: {
        'documents.columnpermissionprofile.yml': `adx_columnpermissionprofileid: ${G(60)}\nadx_name: Documents\nadx_tablename: x_document\nadx_columnpermissionprofile_webrole:\n- ${MEMBER}`,
        'name.columnpermission.yml': `adx_columnpermissionid: ${G(61)}\nadx_name: Name\nadx_columnpermissionprofileid: ${G(60)}\nadx_columnname: x_file_name\nadx_permissions: ${permission}`,
      },
    });
    for (const query of [
      DOCUMENTS('<attribute name="x_file"/>'),
      DOCUMENTS('<attribute name="x_file" alias="doc"/>'),
      REVIEWS('<attribute name="x_file"/>'),
      REVIEWS('<attribute name="x_file" alias="doc"/>'),
    ]) {
      const [first] = await fetchXml(query);
      assert.equal(Object.keys(ofFile(first)).length, permission === READ ? 2 : 1, JSON.stringify(first));
      assert.equal(JSON.stringify(first).includes('summary.json'), permission === READ);
    }
    const { json } = await call(
      `x_documents?fetchXml=${encodeURIComponent(read('x_document', '<attribute name="x_file"/>'))}`,
    );
    assert.equal(contextColumns(json).includes('x_file_name'), permission === READ);
  }
});

// @test-kind security: under enhanced authorization a value for a secured file column is refused without the profile's permission, although the write would ignore it
test('column security still refuses a value for a secured file column', async (t) => {
  const { app, call, row } = await site(t, {
    files: { 'website.yml': `${FILES['website.yml']}\nadx_enhancedauthorization: 3` },
    file: { dataverseType: 'file', columnMetadata: { isSecured: true } },
    upload: false,
  });
  const patch = () => call(`x_documents(${FULL})`, { method: 'PATCH', body: { x_file: null } });
  const post = () => call('x_documents', { method: 'POST', body: { x_name: 'New', x_file: null } });
  assert.deepEqual([(await patch()).status, (await post()).status], [403, 403]);
  await app.store.transact(() => {
    const { tables } = app.store.state;
    const profile = { id: G(70), logical_name: 'fieldsecurityprofile' };
    const user = tables.systemuser.find((item) => item.systemmanagedusertype === 1);
    tables.fieldsecurityprofile.push({ fieldsecurityprofileid: G(70), name: 'Invented writers' });
    tables.fieldpermission.push({
      fieldpermissionid: G(71),
      fieldsecurityprofileid: profile,
      entityname: 'x_document',
      attributelogicalname: 'x_file',
      canread: 4,
      cancreate: 4,
      canupdate: 4,
      canreadunmasked: 0,
    });
    tables.systemuserprofiles.push({
      systemuserprofileid: G(72),
      systemuserid: { id: user.systemuserid, logical_name: 'systemuser' },
      fieldsecurityprofileid: profile,
    });
    Object.assign(tables.x_document[0], { x_file: G(77), x_file_name: 'summary.json' });
  });
  assert.deepEqual([(await patch()).status, (await post()).status], [204, 204]);
  assert.equal(row(FULL).x_file, G(77));
});

// @test-kind observation: recorded on hosted Power Pages 2026-12-24, two agreeing runs: a PUT of a file column with another Content-Type than application/octet-stream answers 400 9004010D, cdscode 0x80048d19, and stores nothing
test('a PUT of a file column with another media type is refused and stores nothing', async (t) => {
  const { app, call } = await site(t, { upload: false });
  const put = (type) =>
    call(`x_documents(${EMPTY})/x_file`, {
      method: 'PUT',
      body: 'invented bytes',
      headers: { 'content-type': type, 'x-ms-file-name': 'one.pdf' },
    });
  const stored = () => app.store.tableRows('x_document').find((item) => item.x_documentid === EMPTY).x_file ?? null;
  for (const type of ['application/pdf', 'image/png', 'application/json', 'text/plain', 'application/x-made-up']) {
    const answer = await put(type);
    assert.equal(answer.status, 400, `${type} ${answer.raw}`);
    const { code, message, cdscode } = answer.json.error;
    assert.deepEqual([code, message, cdscode], ['9004010D', 'Common Data Service error occurred.', '0x80048d19'], type);
    assert.equal(stored(), null, type);
  }
  assert.equal((await put('application/octet-stream')).status, 204);
  assert.notEqual(stored(), null);
});
