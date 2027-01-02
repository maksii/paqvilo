// @test-kind security: only explicit dataset grants supplement exported permissions, within the originating website.
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { createSimulator } from '../api.mjs';
import { DataStore } from '../lib/data.mjs';
import { mergeDataset } from '../lib/data-generation.mjs';
import { inactiveDatasetPermissions } from '../lib/dataset-permissions.mjs';
import { buildPermissionModel } from '../lib/permissions.mjs';
import { ownedClose } from '../testing/owned-fixture.mjs';
import { sourceFixture } from './fixtures/source-site.mjs';

const grant = (id, entity) => ({ id, entity, scope: 'global', operations: ['read'] });
const state = () => ({
  version: 1,
  simulator: { permissionSource: 'exported' },
  mappings: {},
  tables: {},
  permissions: [grant('legacy', 'contact')],
});
const portal = { website: { id: 'alpha' }, records: [] };
const ids = (merged, site = portal, options) =>
  buildPermissionModel(site, merged, options).permissions.map((rule) => rule.id);

test('only permissions declared on opted-in fragments join exported grants', () => {
  const fragment = { permissions: [grant('slice', 'account')] };
  const options = { sliceId: 'extra', basePreset: { permissions: [grant('base', 'task')] }, portal };
  const ordinary = mergeDataset(state(), fragment, options);
  assert.deepEqual(ids(ordinary.state), []);
  assert.deepEqual(ids(ordinary.state, portal, { source: 'combined' }), ['legacy', 'base', 'slice']);
  assert.throws(
    () => mergeDataset(ordinary.state, fragment, { ...options, additivePermissions: true }),
    /distinct slice ID/,
  );
  const enabled = mergeDataset(state(), fragment, { ...options, additivePermissions: true });
  assert.deepEqual(ids(enabled.state), ['slice']);
  assert.deepEqual(ids(enabled.state, portal, { source: 'combined' }), ['legacy', 'base', 'slice']);
  assert.deepEqual(ids(enabled.state, portal, { source: 'configured' }), ['legacy', 'base', 'slice']);
  const sibling = { website: { id: 'beta' }, records: [] };
  for (const source of ['configured', 'exported', 'combined'])
    assert.equal(ids(enabled.state, sibling, { source, shared: true }).includes('slice'), false);
  const unbound = mergeDataset(state(), fragment, { sliceId: 'extra', additivePermissions: true });
  assert.deepEqual(ids(unbound.state), ['slice']);
  assert.deepEqual(ids(unbound.state, portal, { shared: true }), []);
});

test('a shared slice with no grants can be reused by either website even when opted in', () => {
  const options = { sliceId: 'common', additivePermissions: true, portal };
  const fragment = { tables: { item: [{ itemid: 'first' }] } };
  const first = mergeDataset(state(), fragment, options);
  const sibling = { website: { id: 'beta' }, records: [] };
  const second = mergeDataset(first.state, fragment, { ...options, portal: sibling });
  assert.deepEqual(second.state, first.state);
  assert.deepEqual(ids(second.state, sibling, { shared: true }), []);
});

test('additive permissions reject imported grants and conflicting IDs', () => {
  const options = { sliceId: 'first', additivePermissions: true, portal };
  const fragment = { permissions: [grant('slice', 'account')] };
  const first = mergeDataset(state(), fragment, options);
  for (const permission of [
    grant('LEGACY', 'task'),
    grant('slice', 'task'),
    { ...grant('other', 'account'), imported: true },
    { entity: 'account' },
  ])
    assert.throws(
      () => mergeDataset(first.state, { permissions: [permission] }, { ...options, sliceId: 'second' }),
      /permission/i,
    );
  assert.deepEqual(ids(first.state), ['slice']);
});

test('a direct data preset replacement revokes grants and clears slice receipts', async () => {
  const { state: merged } = mergeDataset(
    state(),
    { permissions: [grant('slice', 'account')] },
    {
      sliceId: 'extra',
      additivePermissions: true,
      portal,
    },
  );
  merged.permissions = buildPermissionModel(portal, merged).permissions;
  const store = new DataStore({ state: { ...merged, presets: { reset: { tables: {} } } } });
  assert.deepEqual(ids(store.state), ['slice']);
  await store.applyPreset('reset');
  assert.deepEqual(ids(store.state), []);
  assert.deepEqual(store.state.permissions, []);
  assert.equal(store.state.provenance?.datasetSlices, undefined);
  assert.equal(store.state.provenance?.datasetSliceDetails, undefined);
});

const entities = ['base', 'first', 'second', 'sibling', 'ordinary', 'native', 'restricted'];
function files(site) {
  return {
    [site + '/website.yml']: 'adx_websiteid: ' + site + '\nadx_name: ' + site,
    [site + '/Home.webpage.yml']: 'adx_webpageid: home-' + site + '\nadx_name: Home\nadx_partialurl: /',
    [site + '/sitesetting.yml']: entities
      .map(
        (entity) =>
          '- adx_name: Webapi/fx_' +
          entity +
          '/enabled\n  adx_value: true\n' +
          '- adx_name: Webapi/fx_' +
          entity +
          '/fields\n  adx_value: fx_title\n',
      )
      .join(''),
    [site + '/Public.webrole.yml']:
      'adx_webroleid: public-' + site + '\nadx_name: Public\nadx_anonymoususersrole: true',
    [site + '/Read.tablepermission.yml']:
      'adx_entitypermissionid: native-' +
      site +
      '\nadx_entityname: Native read\nadx_entitylogicalname: fx_native\n' +
      'adx_scope: 756150000\nadx_read: true\nadx_entitypermission_webrole:\n- public-' +
      site,
  };
}

function fixturePack() {
  const table = (name) => 'fx_' + name;
  return {
    id: 'examples',
    name: 'Examples',
    description: 'Invented dataset permissions',
    matches: () => true,
    presets: () => ({
      core: {
        name: 'Core',
        description: 'Exported permissions only',
        permissionSource: 'exported',
        permissions: [grant('unrelated', 'fx_base')],
        settings: { permissionMode: 'enforce' },
        mappings: Object.fromEntries(
          entities.map((name) => [table(name), { entitySet: table(name) + 's', idColumn: table(name) + 'id' }]),
        ),
        tables: Object.fromEntries(
          entities.map((name) => [
            table(name),
            [{ [table(name) + 'id']: '10000000-0000-4000-8000-000000000001', fx_title: name }],
          ]),
        ),
      },
    }),
    dataset: ({ profile }) => ({
      permissions: [
        grant('slice-' + profile, table(profile)),
        { ...grant('restricted-' + profile, 'fx_restricted'), roles: ['Managers'] },
      ],
    }),
  };
}

const dataset = (id) => ({ id, pack: 'examples', profile: id, counts: {}, additivePermissions: id !== 'ordinary' });
const inactive = (app) => app.state().diagnostics.filter(({ code }) => code === 'DATASET_PERMISSIONS_INACTIVE');
const profile = (...names) => ({ name: 'review', datasets: names.map(dataset) });
async function verify(app, expected) {
  assert.equal(app.state().status.permissionModel.source, 'exported');
  for (const name of entities) {
    const response = await fetch(app.url + '/_api/fx_' + name + 's?$select=fx_title');
    const body = await response.json();
    if (expected.includes(name)) {
      assert.equal(response.status, 200, name + JSON.stringify(body));
      assert.deepEqual(
        body.value.map((row) => row.fx_title),
        [name],
      );
    } else {
      assert.equal(response.status, 403, name + JSON.stringify(body));
      assert.equal(body.error.code, '90040120');
    }
  }
}

test('slice permissions survive reload and restart, without crossing shared website boundaries', async (t) => {
  const { root } = await sourceFixture(t, {
    prefix: 'mirage-dataset-grants-',
    files: { ...files('alpha'), ...files('beta') },
  });
  const start = async (site, other, ownerProfile) =>
    ownedClose(
      t,
      await createSimulator({
        sourceDir: path.join(root, site),
        additionalPortals: [
          { sourceDir: path.join(root, other), startupProfile: other === 'beta' ? profile('sibling') : profile() },
        ],
        stateFile: path.join(root, 'state.json'),
        watch: false,
        port: 0,
        preset: 'core',
        presetMode: 'bootstrap',
        packs: [fixturePack()],
        startupProfile: ownerProfile ?? (site === 'alpha' ? profile('first', 'ordinary', 'second') : profile()),
      }),
    );
  const app = await start('alpha', 'beta');
  const expected = ['first', 'second', 'native'];
  await verify(app, expected);
  await verify(app.additionalPortals[0], ['native', 'sibling']);
  // Only the slice without additivePermissions is named, with its two grants.
  const [finding, ...others] = inactive(app);
  assert.deepEqual(others, []);
  assert.equal(finding.severity, 'info');
  assert.deepEqual([finding.dataset, finding.pack, finding.count], ['ordinary', 'examples', 2]);
  assert.match(
    finding.message,
    /'ordinary' brought 2 local table permissions that do not count.*additivePermissions: true/,
  );
  await app.reload();
  await verify(app, expected);
  await app.close();
  const upgraded = { name: 'review', datasets: [{ ...dataset('ordinary'), additivePermissions: true }] };
  await assert.rejects(start('alpha', 'beta', upgraded), /distinct slice ID/);
  await assert.rejects(start('beta', 'alpha', upgraded), /distinct slice ID/);
  await assert.rejects(start('beta', 'alpha', profile('first')), /another website.*distinct slice ID/);
  const reversed = await start('beta', 'alpha');
  await verify(reversed, ['native', 'sibling']);
  await verify(reversed.additionalPortals[0], expected);
  await reversed.applyPreset('core');
  await verify(reversed, ['native']);
  await verify(reversed.additionalPortals[0], ['native']);
  assert.deepEqual(inactive(reversed), []);
  assert.equal(reversed.store.state.datasetPermissions, undefined);
  assert.equal(reversed.store.state.provenance?.datasetSliceDetails, undefined);
});

// @test-kind contract: the finding follows the grant source and leaves out grants that would not count anyway
test('grants of a slice are reported as inactive only where another grant source would count them', () => {
  const applied = {
    ...state(),
    permissions: [grant('legacy', 'contact'), grant('one', 'account'), { ...grant('off', 'account'), enabled: false }],
    provenance: {
      datasetSlices: ['plain', 'empty'],
      datasetSliceDetails: {
        plain: { packId: 'examples', added: { rows: {}, permissions: ['one', 'off'] } },
        empty: {},
      },
    },
  };
  const [finding, ...others] = inactiveDatasetPermissions(applied, 'exported');
  assert.deepEqual([finding.dataset, finding.count, others], ['plain', 1, []]);
  assert.match(finding.message, /brought 1 local table permission that does not count/);
  for (const source of ['configured', 'combined']) assert.deepEqual(inactiveDatasetPermissions(applied, source), []);
  const additive = { ...applied, datasetPermissions: { plain: { websiteId: 'alpha', permissions: [] } } };
  assert.deepEqual(inactiveDatasetPermissions(additive, 'exported'), []);
});
