// @test-kind contract: invented tables isolate the portal's table, read, field and create checks on the same site.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startPortalSite } from './portal-webapi-site-fixture.mjs';

// https://carldesouza.com/calling-dynamics-365-webapi-from-power-apps-portal/ walks these configuration steps.
test('portal Web API checks publication, table read and enabled fields in order, then requires create separately', async (t) => {
  const mappings = {},
    tables = {},
    permissions = [],
    settings = { 'Webapi/error/innererror': 'true' };
  for (const [stage, name] of ['widget', 'project', 'ticket', 'product'].entries()) {
    mappings[name] = { entitySet: name + 's', idColumn: name + 'id', fields: { title: { dataverseType: 'nvarchar' } } };
    tables[name] = [];
    if (stage >= 1) settings[`Webapi/${name}/enabled`] = 'true';
    if (stage >= 2) permissions.push({ id: name, entity: name, scope: 'global', operations: ['read'] });
    if (stage >= 3) settings[`Webapi/${name}/fields`] = 'title';
  }
  const call = await startPortalSite(t, {
    settings,
    observed: { webApiInnerError: 'all-errors', evidence: 'Invented site with inner errors on column refusals' },
    initial: { mappings, tables, permissions, settings: { permissionMode: 'enforce' } },
  });
  for (const [name, status, code] of [
    ['widget', 404, '9004010C'],
    ['project', 403, '90040120'],
    ['ticket', 403, '90040101'],
  ]) {
    const result = await call('/_api/' + name + 's');
    assert.deepEqual([result.status, result.json?.error?.code], [status, code], name);
    if (name === 'ticket') assert.equal(result.json.error.innererror.type, 'AttributePermissionIsMissing');
  }
  const read = await call('/_api/products');
  assert.equal(read.status, 200);
  assert.deepEqual(read.json.value, []);
  const create = await call('/_api/products', { method: 'POST', body: { title: 'Not saved' } });
  assert.deepEqual([create.status, create.json?.error?.code], [403, '90040103']);
  assert.deepEqual(call.rows('product'), []);
});
