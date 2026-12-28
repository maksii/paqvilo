// @test-kind contract: the refusal of a definition read for a person has the text that Learn gives (Asset Management mobile app FAQ: SecLib::CheckPrivilege failed without an application), and an answer kept for another caller is not given without the check.
import test from 'node:test';
import assert from 'node:assert/strict';
import { assertDefinitionRead, readDefinitions } from '../lib/dataverse-definition-privileges.mjs';
import { createDefinitionReads } from '../lib/dataverse-definition-reads.mjs';

const service = (held) => ({
  principals: {
    privileges: () => new Map(held.map((name) => [name, 8])),
    privilegeFacts: (name) => ({ id: `id of ${name}`, total: 700 }),
  },
});
const person = { systemuserid: 'user', fullname: 'Invented Person', businessunitid: { id: 'unit' } };
const ALL = ['prvReadEntity', 'prvReadAttribute', 'prvReadRelationship'];

test('the refusal for a person names no application', () => {
  assert.throws(
    () => assertDefinitionRead(service(ALL.slice(0, 2)), person, 'EntityDefinitions'),
    (error) => {
      assert.deepEqual([error.status, error.details.innerCode], [403, '0x80040220']);
      assert.equal(
        error.message,
        'SecLib::CheckPrivilege failed. User: user, PrivilegeName: prvReadRelationship, PrivilegeId: id of prvReadRelationship, Required Depth: Basic, BusinessUnitId: unit, MetadataCache Privileges Count: 700, User Privileges Count: 2',
      );
      return true;
    },
  );
  assert.equal(
    readDefinitions(service(ALL), person, 'EntityDefinitions', () => 'answer'),
    'answer',
  );
});

test('a kept answer is given only after the caller is permitted', async () => {
  const reads = createDefinitionReads({
    store: { state: {} },
    metadata: { etag: () => '"1"' },
    notModified: () => ({ status: 304 }),
  });
  const path = "/api/data/v9.2/EntityDefinitions(LogicalName='x_item')";
  const request = { origin: 'http://localhost', apiVersion: 'v9.2', path, search: '', headers: {} };
  for (let count = 0; count < 6; count++) await reads(request, () => ({ status: 200, body: { value: 1 } }));
  const refuse = () => {
    throw new Error('refused');
  };
  assert.equal((await reads(request, refuse, () => {})).kept, true);
  await assert.rejects(() => reads(request, refuse, refuse), /refused/);
});
