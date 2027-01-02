// The recorded behaviour of Solution versions is replayed by parity/cases/dataverse-webapi/solution-version.json; here is
// what that recording does not hold.
import test from 'node:test';
import assert from 'node:assert/strict';
import { solutionWebApi } from './support/solution-web-api.mjs';

const SOURCE = {
  'Other/Solution.xml':
    '<ImportExportXml><SolutionManifest><UniqueName>InventedUnversioned</UniqueName></SolutionManifest></ImportExportXml>',
};
const rowOf = async (call, name) =>
  (await call(`solutions?$select=solutionid,version&$filter=uniquename eq '${name}'`)).body.value[0];

// @test-kind contract: Mirage lists a Solution source as a row; one that states no version gets the version an import gives
test('a Solution source without a version is listed with version 1.0', async (t) => {
  const { call, close } = await solutionWebApi(SOURCE);
  t.after(close);
  assert.equal((await rowOf(call, 'InventedUnversioned')).version, '1.0');
});

// @test-kind unproven: the recording holds refused creates and accepted updates; refused updates are assumed to answer alike
test('an update of the solutions row refuses what a create refuses and keeps the stored version', async (t) => {
  const { call, close } = await solutionWebApi(SOURCE);
  t.after(close);
  const { solutionid } = await rowOf(call, 'InventedUnversioned');
  for (const [version, message] of [
    ['1', 'Invalid number of components in version. Version: 1'],
    ['1.0.beta', 'The version is in an invalid format. Version: 1.0.beta'],
  ]) {
    const { status, body } = await call(`solutions(${solutionid})`, { method: 'PATCH', body: { version } });
    assert.deepEqual([status, body.error.code, body.error.message], [400, '0x8004f01e', message]);
  }
  assert.equal((await rowOf(call, 'InventedUnversioned')).version, '1.0');
});
