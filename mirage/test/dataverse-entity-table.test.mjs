// @test-kind observation: the entity rows of a live organization (FetchXML read, 2026-12-04)
import test from 'node:test';
import assert from 'node:assert/strict';
import { EXTENSION } from '../lib/dataverse-entity-table.mjs';
import { contractModuleFixture } from './contract-module-fixture.mjs';

const mappings = {
  x_case: { logicalName: 'x_case', entitySet: 'x_cases', idColumn: 'x_caseid', nameColumn: 'x_name', fields: {} },
  x_setting: {
    logicalName: 'x_setting',
    entitySet: 'x_settings',
    idColumn: 'x_settingid',
    fields: { x_tableid: { dataverseType: 'uniqueidentifier' } },
  },
};

test('entity lists every table with the id and type code of its definition, joins and refuses writes', async (t) => {
  const { request, json } = await contractModuleFixture(t, { mappings, extension: EXTENSION });
  const read = async (path) => json(await request('GET', path), 200);
  const { value: definitions } = await read('/EntityDefinitions?$select=LogicalName,MetadataId,ObjectTypeCode');
  const { value: rows } = await read('/entities?$select=entityid,logicalname,objecttypecode,basetablename,isactivity');
  const ids = (list, id, name, code) => list.map((row) => `${row[name]} ${row[id]} ${row[code]}`).sort();
  assert.deepEqual(
    ids(rows, 'entityid', 'logicalname', 'objecttypecode'),
    ids(definitions, 'MetadataId', 'LogicalName', 'ObjectTypeCode'),
  );
  const byName = Object.fromEntries(rows.map((row) => [row.logicalname, row]));
  assert.deepEqual([byName.account.basetablename, byName.account.isactivity], ['AccountBase', false]);
  assert.deepEqual([byName.task.basetablename, byName.task.isactivity], ['ActivityPointerBase', true]);

  await json(await request('POST', '/x_settings', { x_tableid: byName.x_case.entityid }), 201);
  const fetchXml = `<fetch><entity name="x_setting"><attribute name="x_tableid"/><link-entity name="entity" from="entityid" to="x_tableid" alias="e"><attribute name="logicalname"/></link-entity></entity></fetch>`;
  const joined = await read(`/x_settings?fetchXml=${encodeURIComponent(fetchXml)}`);
  assert.deepEqual(
    joined.value.map((row) => row['e.logicalname']),
    ['x_case'],
  );

  const refused = await json(await request('POST', '/entities', { name: 'x' }), 400);
  assert.equal(refused.error.code, '0x80040800');
});
