// @test-kind observation: hosted Power Pages site with the standard data model, 2027-01-01: writes of adx_entitypermission over the Dataverse Web API and the parent link read back afterwards (the first four cases twice, the others once); invented names
import test from 'node:test';
import assert from 'node:assert/strict';
import { openUpstreamSite } from './parity/upstream-fixture-site.mjs';
import { importPortal } from '../lib/importer.mjs';
import { preflight } from '../lib/preflight.mjs';
import { initialState } from '../lib/bootstrap.mjs';
import { emptyPermissionParent } from '../lib/site-tables.mjs';

const [GLOBAL, CONTACT, ACCOUNT, PARENT, SELF] = [756150000, 756150001, 756150002, 756150003, 756150004];
const link = () => ({ adx_parententitypermission: { id: 'above' }, adx_parentrelationship: 'x_lot_part' });
const kept = (operation, sent, stored = {}) => {
  const row = { ...link(), ...stored, ...sent };
  emptyPermissionParent('adx_entitypermission', operation, row, sent);
  const values = [row.adx_parententitypermission, row.adx_parentrelationship];
  assert.ok(values.every(Boolean) || values.every((value) => value === null), 'both columns go together');
  return values.every(Boolean);
};

test('saving the Global scope of a table permission empties its parent link, and a create with Contact as well', () => {
  for (const [name, expected, operation, sent, stored] of [
    ['create Parent', true, 'create', { adx_scope: PARENT, ...link() }],
    ['create Global', false, 'create', { adx_scope: GLOBAL, ...link() }],
    ['create Contact', false, 'create', { adx_scope: CONTACT, ...link() }],
    ['link a Global permission', true, 'update', link(), { adx_scope: GLOBAL }],
    ['change the name', true, 'update', { adx_entityname: 'Renamed' }, { adx_scope: GLOBAL }],
    ['change a right', true, 'update', { adx_write: true }, { adx_scope: GLOBAL }],
    ['deactivate', true, 'update', { statecode: 1, statuscode: 2 }, { adx_scope: GLOBAL }],
    ['Parent to Global', false, 'update', { adx_scope: GLOBAL }, { adx_scope: PARENT }],
    ['Global again', false, 'update', { adx_scope: GLOBAL }, { adx_scope: GLOBAL }],
    ['Global with a parent', false, 'update', { adx_scope: GLOBAL, ...link() }, { adx_scope: GLOBAL }],
  ])
    assert.equal(kept(operation, sent, stored), expected, name);
});

// @test-kind unproven: these scopes were not recorded, so the link stays as the write sends it
test('a write of a scope that was not recorded keeps the link', () => {
  for (const [operation, scope] of [
    ['create', ACCOUNT],
    ['create', SELF],
    ['update', CONTACT],
    ['update', ACCOUNT],
    ['update', SELF],
  ])
    assert.equal(kept(operation, { adx_scope: scope }), true, `${operation} ${scope}`);
});

test('a write of the local Dataverse stores the emptied link and answers 204', async (t) => {
  const site = await openUpstreamSite({ family: 'binds-shape-b-roleless', dataModel: 'standard' });
  t.after(() => site.close());
  const set = 'adx_entitypermissions';
  const row = async (key) => (await site.organization('GET', `${set}(${key})`)).body;
  const child = (await site.organization('GET', set)).body.value.find((entry) => entry.adx_parententitypermission);
  assert.ok(child, 'the exported child permission names its parent');
  const key = child.adx_entitypermissionid;
  assert.equal(
    (await site.organization('PATCH', `${set}(${key})`, { body: { adx_entityname: 'Renamed' } })).status,
    204,
  );
  assert.ok((await row(key)).adx_parententitypermission);
  assert.equal((await site.organization('PATCH', `${set}(${key})`, { body: { adx_scope: GLOBAL } })).status, 204);
  const after = await row(key);
  assert.equal(after.adx_parententitypermission, null);
  assert.equal(after.adx_parentrelationship, null);
});

// @test-kind contract: the import names permissions whose access rests on such a link, and does not call them unusable
test('the import reports access that rests on a parent link, on the standard data model only', async (t) => {
  const open = async (phase) => {
    const site = await openUpstreamSite({ family: `binds-${phase}`, dataModel: 'standard' });
    t.after(() => site.close());
    return site.directory;
  };
  const code = 'PERMISSION_ROLES_FROM_PARENT_LINK';
  const found = (portal) => portal.diagnostics.filter((entry) => entry.code === code);
  const directory = await open('shape-b-roleless');
  const standard = await importPortal(directory, { dataModel: 'standard' });
  const [finding, ...others] = found(standard);
  assert.deepEqual(others, []);
  assert.deepEqual(finding.items, ['ctso up bind 8841 (web roles of ctso up bind 8840)']);
  assert.match(finding.message, /saving the scope of such a permission again empties the link without a warning/);
  const report = await preflight({ sourceDir: directory, dataModel: 'standard' });
  assert.deepEqual(found(report), [finding]);
  assert.deepEqual(
    initialState(standard).simulator.importDiagnostics.filter((entry) => entry.code === 'PERMISSION_MAPPING_REQUIRED'),
    [],
  );
  assert.deepEqual(found(await importPortal(directory, { dataModel: 'enhanced' })), []);
  for (const phase of ['reversed', 'shape-b-roleless-parent-scope'])
    assert.deepEqual(found(await importPortal(await open(phase), { dataModel: 'standard' })), [], phase);
});
