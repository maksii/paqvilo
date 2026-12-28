// @test-kind contract: Paqvilo refuses to change or delete a column a Solution or the platform defines, and says so for every column the metadata shows
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { entityXml, relationshipsXml, solutionWebApi } from './support/solution-web-api.mjs';

const TYPE = 'Microsoft.Dynamics.CRM.';
const label = (text) => ({ LocalizedLabels: [{ Label: text, LanguageCode: 1033 }] });
const textColumn = (name, extra = {}) => ({
  '@odata.type': `${TYPE}StringAttributeMetadata`,
  SchemaName: name,
  MaxLength: 100,
  FormatName: { Value: 'Text' },
  DisplayName: label(name),
  RequiredLevel: { Value: 'None' },
  ...extra,
});
const table = (name) => `EntityDefinitions(LogicalName='${name}')`;
const named = (name) => `LogicalName='${name}'`;

let api;
before(async () => {
  api = await solutionWebApi({
    'Entities/new_site/Entity.xml': entityXml({
      table: 'new_site',
      set: 'new_sites',
      name: 'new_name',
      attributes: [
        ['new_name', 'nvarchar', '<MaxLength>100</MaxLength>'],
        ['new_code', 'nvarchar', '<MaxLength>20</MaxLength>'],
        ['new_no', 'int'],
      ],
    }),
    'Entities/new_unit/Entity.xml': entityXml({
      table: 'new_unit',
      set: 'new_units',
      name: 'new_name',
      attributes: [
        ['new_name', 'nvarchar'],
        ['new_siteid', 'lookup'],
      ],
    }),
    'Other/Relationships.xml': relationshipsXml([
      {
        type: 'OneToMany',
        schemaName: 'new_site_units',
        referencing: 'new_unit',
        referenced: 'new_site',
        lookup: 'new_siteid',
      },
    ]),
  });
});
after(() => api?.close());

const send = async (method, path, body) => {
  const { status, body: answer } = await api.call(path, { method, body });
  return { status, message: answer?.error?.message ?? null, answer };
};
const idOf = async (logical, column) =>
  (await send('GET', `${table(logical)}/Attributes(${named(column)})?$select=MetadataId`)).answer.MetadataId;
const refusal = (column) => `${column} is a managed Solution or system column and cannot be changed or deleted.`;

// A Solution table has no columns of its own on the mapping until the API adds one, and then only that one.
const COLUMNS = ['new_name', 'new_code', 'new_no', 'new_siteid', 'createdon', 'ownerid', 'statecode'];
async function assertRefused() {
  for (const column of COLUMNS)
    for (const key of [named(column), await idOf('new_site', column)])
      for (const [method, body] of [['PUT', textColumn(column)], ['DELETE']]) {
        const { status, message } = await send(method, `${table('new_site')}/Attributes(${key})`, body);
        assert.deepEqual([status, message], [400, refusal(column)], `${method} ${column} by ${key}`);
      }
  for (const key of [named('new_absent'), '11111111-2222-4333-8444-555555555555'])
    for (const [method, body] of [['PUT', textColumn('new_absent')], ['DELETE']]) {
      const { status, message } = await send(method, `${table('new_site')}/Attributes(${key})`, body);
      assert.deepEqual([status, message], [404, `Attribute with key '${key}' could not be found.`], `${method} ${key}`);
    }
}

test('a change or delete of a column of a Solution table is refused by name and by id, also once the table has a column of its own', async () => {
  await assertRefused();
  assert.equal((await send('POST', `${table('new_site')}/Attributes`, textColumn('new_extra'))).status, 204);
  await assertRefused();

  const own = `${table('new_site')}/Attributes(${named('new_extra')})`;
  assert.equal((await send('PUT', own, textColumn('new_extra', { MaxLength: 7 }))).status, 204);
  const read = await send('GET', `${own}/${TYPE}StringAttributeMetadata?$select=MaxLength`);
  assert.equal(read.answer.MaxLength, 7);
  assert.equal((await send('DELETE', own)).status, 204);
  assert.equal((await send('GET', own)).status, 404);
  assert.equal((await send('POST', `${table('new_site')}/Attributes`, textColumn('new_extra'))).status, 204);
  assert.equal((await send('DELETE', own)).status, 204);
});

test('a delete of a Solution lookup names its relationship', async () => {
  for (const key of [named('new_siteid'), await idOf('new_unit', 'new_siteid')]) {
    const { status, message } = await send('DELETE', `${table('new_unit')}/Attributes(${key})`);
    assert.equal(status, 400);
    assert.match(message, /^new_site_units is a managed Solution relationship/);
  }
});

test('a column cannot be created over one the Solution defines', async () => {
  for (const column of ['new_name', 'new_code', 'new_siteid']) {
    const logical = column === 'new_siteid' ? 'new_unit' : 'new_site';
    const { status, message } = await send('POST', `${table(logical)}/Attributes`, textColumn(column));
    assert.equal(status, 400, column);
    assert.match(message, new RegExp(`^An attribute with the specified name ${column} already exists`));
  }
  const read = await send(
    'GET',
    `${table('new_site')}/Attributes(${named('new_code')})/${TYPE}StringAttributeMetadata?$select=MaxLength`,
  );
  assert.equal(read.answer.MaxLength, 20, 'the Solution definition stays');
});
