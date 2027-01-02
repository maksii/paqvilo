// @test-kind observation: read 2026-12-31 on a hosted Power Pages site with the standard data model, one run, signed in: which refusal answers a POST to the $ref of a collection-valued navigation, and a PATCH, when a row does not exist
import test from 'node:test';
import assert from 'node:assert/strict';
import { startPortalSite } from './portal-webapi-site-fixture.mjs';

const id = (number) => `30000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
const [FILE, TAG, PART, MISSING] = [id(1), id(10), id(20), id(999)];
const text = { dataverseType: 'nvarchar' };
const lookup = (target) => ({ dataverseType: 'lookup', targets: [target] });
const table = (name, fields = {}, relationships = {}) => ({
  entitySet: `${name}s`,
  idColumn: `${name}id`,
  nameColumn: 'x_name',
  fields: { x_name: text, ...fields },
  relationships,
});
const mappings = {
  x_file: table(
    'x_file',
    { x_main: lookup('x_tag') },
    {
      x_main: { entity: 'x_tag', from: 'x_main', to: 'x_tagid', many: false },
      x_file_parts: { entity: 'x_part', from: 'x_fileid', to: 'x_file', many: true },
      x_file_tag: {
        entity: 'x_tag',
        from: 'x_fileid',
        to: 'x_tagid',
        many: true,
        intersect: { entity: 'x_file_tag', from: 'x_fileid', to: 'x_tagid' },
      },
    },
  ),
  x_part: table(
    'x_part',
    { x_file: lookup('x_file') },
    { x_file: { entity: 'x_file', from: 'x_file', to: 'x_fileid', many: false } },
  ),
  x_tag: table('x_tag'),
  x_file_tag: {
    entitySet: 'x_file_tagset',
    idColumn: 'x_file_tagid',
    intersect: true,
    fields: { x_fileid: text, x_tagid: text },
  },
};
const NAVIGATIONS = [
  ['x_file_tag', 'x_tags', TAG],
  ['x_file_parts', 'x_parts', PART],
];

/** A site whose visitor has every right and whose column list of x_file holds the navigations or not. `call.add` posts a body to a `$ref`. */
async function site(t, { listed = true, observed = null } = {}) {
  const fields = ['x_name', ...(listed ? ['x_main', 'x_file_parts', 'x_file_tag'] : [])].join(',');
  const call = await startPortalSite(t, {
    name: 'reference-order',
    observed,
    settings: {
      'Webapi/error/innererror': 'true',
      ...Object.fromEntries(
        Object.entries({ x_file: fields, x_tag: 'x_name', x_part: 'x_name,x_file' }).flatMap(([name, list]) => [
          [`Webapi/${name}/enabled`, 'true'],
          [`Webapi/${name}/fields`, list],
        ]),
      ),
    },
    initial: {
      version: 1,
      settings: { permissionMode: 'enforce' },
      mappings,
      permissions: ['x_file', 'x_part', 'x_tag'].map((entity) => ({
        id: entity,
        entity,
        operations: ['read', 'create', 'update', 'delete', 'append', 'appendTo'],
        scope: 'global',
      })),
      tables: {
        x_file: [{ x_fileid: FILE, x_name: 'File' }],
        x_tag: [{ x_tagid: TAG, x_name: 'Tag' }],
        x_part: [{ x_partid: PART, x_name: 'Part' }],
        x_file_tag: [],
      },
    },
  });
  call.add = (file, navigation, body) => call(`/_api/x_files(${file})/${navigation}/$ref`, { method: 'POST', body });
  call.unchanged = () => {
    assert.deepEqual(call.rows('x_file_tag') ?? [], []);
    assert.equal(call.rows('x_part')[0].x_file ?? null, null);
  };
  return call;
}
const refers = (origin, set, row) => ({ '@odata.id': `${origin}/_api/${set}(${row})` });
/** The 404 of a missing row in the portal: no code of Dataverse and no inner error, also where the site shows them. */
function assertPlainNotFound({ status, json }, label) {
  assert.equal(status, 404, label);
  assert.equal(json.error.code, '9004010D', label);
  assert.equal('cdscode' in json.error || 'innererror' in json.error, false, label);
}
function assertNotEnabled({ status, json }, name) {
  assert.equal(status, 403, name);
  assert.equal(json.error.code, '90040101');
  assert.match(json.error.message, new RegExp(`Attribute ${name} in table x_file `));
}

test('a POST to a collection $ref of an unknown row answers the plain 404 before it reads the body', async (t) => {
  for (const listed of [true, false]) {
    const call = await site(t, { listed });
    for (const [navigation, set, row] of NAVIGATIONS)
      for (const body of [refers(call.url, set, row), refers(call.url, set, MISSING), {}, [], 5, 'text'])
        assertPlainNotFound(
          await call.add(MISSING, navigation, body),
          `${listed} ${navigation} ${JSON.stringify(body)}`,
        );
    call.unchanged();
  }
});

test('a POST to a collection $ref that names an unknown row answers the plain 404, whatever the host', async (t) => {
  for (const listed of [true, false]) {
    const call = await site(t, { listed });
    for (const [navigation, set] of NAVIGATIONS)
      for (const origin of [call.url, 'https://other.example.invalid'])
        assertPlainNotFound(
          await call.add(FILE, navigation, refers(origin, set, MISSING)),
          `${listed} ${navigation} ${origin}`,
        );
    call.unchanged();
  }
});

test('with the body in a JSON string the column list comes first, then the 404 of Dataverse', async (t) => {
  const observed = { webApiRequestBody: 'portal-classic', evidence: 'invented test site' };
  const unlisted = await site(t, { listed: false, observed });
  const listed = await site(t, { observed });
  for (const [navigation, set] of NAVIGATIONS) {
    const add = (call) => call.add(FILE, navigation, JSON.stringify(refers(call.url, set, MISSING)));
    assertNotEnabled(await add(unlisted), navigation);
    const { status, json } = await add(listed);
    assert.equal(status, 404);
    assert.equal(json.error.innererror.code, '0x80040217');
    assert.match(json.error.innererror.message, /Does Not Exist/);
  }
  unlisted.unchanged();
  listed.unchanged();
});

test('a PATCH of an unknown row answers the plain 404 before the column list refuses its bind', async (t) => {
  const call = await site(t, { listed: false });
  for (const row of [TAG, MISSING]) {
    const body = { 'x_main@odata.bind': `/x_tags(${row})` };
    assertPlainNotFound(await call(`/_api/x_files(${MISSING})`, { method: 'PATCH', body }), row);
  }
  assert.equal(call.rows('x_file').length, 1);
});

// @test-kind security+unproven: no recording has an existing row under another host in a POST to a $ref; Mirage refuses it, listed or not, and writes nothing
test('an existing row under another host stays refused', async (t) => {
  for (const listed of [true, false]) {
    const call = await site(t, { listed });
    for (const [navigation, set, row] of NAVIGATIONS) {
      const { status, json } = await call.add(FILE, navigation, refers('https://other.example.invalid', set, row));
      assert.equal(status, 400);
      assert.equal(json.error.code, '9004010D');
    }
    call.unchanged();
  }
});

// @test-kind observation: read 2026-12-31 and 2027-01-01 on hosted Power Pages sites with the standard and the enhanced data model, one run each: a POST with a bind refuses in the order of a PATCH (replay suite portal-webapi/upstream-refusal-order); nothing is created
test('a create with a bind looks up the named row before the column list, but not for an unknown navigation', async (t) => {
  for (const listed of [true, false]) {
    const call = await site(t, { listed });
    const create = (bind) => call('/_api/x_files', { method: 'POST', body: { x_name: 'New', ...bind } });
    assertPlainNotFound(await create({ 'x_main@odata.bind': `/x_tags(${MISSING})` }), `${listed}`);
    for (const row of [TAG, MISSING])
      assertNotEnabled(await create({ 'x_nosuch@odata.bind': `/x_tags(${row})` }), 'x_nosuch');
    if (!listed) assertNotEnabled(await create({ 'x_main@odata.bind': `/x_tags(${TAG})` }), 'x_main');
    assert.equal(call.rows('x_file').length, 1);
  }
});

// @test-kind observation: full body of a POST to the $ref of an unknown navigation, hosted Power Pages site, 2026-12-31 and 2027-01-01, two runs: 400 9004010A with its inner error; the other verbs answer the same code and message (replay suite portal-webapi/upstream-refusal-order)
test('a $ref of an unknown navigation has the inner error of an unexpected request', async (t) => {
  const call = await site(t, { listed: false });
  const unexpected = { code: '9004010A', message: 'An unexpected error occurred while processing the request' };
  const error = { ...unexpected, innererror: { ...unexpected, type: 'UnexpectedError' } };
  for (const method of ['POST', 'PUT', 'DELETE']) {
    const body = method === 'DELETE' ? undefined : refers(call.url, 'x_tags', TAG);
    const answer = await call(`/_api/x_files(${FILE})/x_nosuch/$ref`, { method, body });
    assert.deepEqual(answer, { status: 400, json: { error } }, method);
  }
});

// @test-kind unproven: a $ref that names a navigation in another letter case is not recorded; Mirage asks the column list as before and writes nothing
test('a $ref of a navigation in another letter case still asks the column list', async (t) => {
  const call = await site(t, { listed: false });
  const body = refers(call.url, 'x_tags', TAG);
  assertNotEnabled(await call(`/_api/x_files(${FILE})/X_Main/$ref`, { method: 'PUT', body }), 'X_Main');
  assert.equal(call.rows('x_file')[0].x_main ?? null, null);
});
