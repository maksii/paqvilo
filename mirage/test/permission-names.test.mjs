// @test-kind contract: a table permission is known by its name, which an export has in entityname, wherever a correction or a deployment profile names it (mirage/docs/corrections.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPermissionModel } from '../lib/permissions.mjs';
import { correctionsSite, entry, ID, LAYOUTS } from './support/corrections-site.mjs';

const permissionOf = (portal) => portal.records.find(({ id }) => id === ID.permission);
const readOff = (name) =>
  entry({
    id: 'orders',
    changesAccess: true,
    target: { tablepermission: name },
    field: 'read',
    expect: true,
    set: false,
  });

for (const layout of Object.keys(LAYOUTS))
  test(`a correction finds a table permission by the name that the export gives it (${layout})`, async (t) => {
    const { load } = await correctionsSite(t, { layout });
    const { portal, row } = await load([readOff('Orders')]);
    assert.equal(permissionOf(portal).name, 'Orders');
    assert.equal(row('orders').status, 'applied');
    assert.equal(permissionOf(portal).read, false);
    // The table is no name.
    assert.equal((await load([readOff('x_order')])).row('orders').status, 'target-missing');
  });

test('a deployment profile finds a table permission by its name and can give it another one', async (t) => {
  const patch = (fields) => ({ 'profiles/dev.yml': { adx_entitypermission: [fields] } });
  const named = await correctionsSite(t, { files: patch({ adx_entityname: 'Orders', adx_write: true }) });
  const { portal } = await named.load([], { profile: 'dev' });
  assert.equal(permissionOf(portal).adx_write, true);
  assert.ok(!portal.diagnostics.some(({ code }) => code === 'DEPLOYMENT_PROFILE_TARGET_UNRESOLVED'));

  const renamed = await correctionsSite(t, {
    files: patch({ adx_entitypermissionid: ID.permission, adx_entityname: 'All orders' }),
  });
  const result = await renamed.load([readOff('All orders')], { profile: 'dev' });
  assert.equal(result.row('orders').status, 'applied');
  assert.equal(permissionOf(result.portal).name, 'All orders');
  const { permissions } = buildPermissionModel(result.portal, {}, { source: 'exported' });
  assert.equal(permissions.find(({ id }) => id === ID.permission).name, 'All orders');
});
