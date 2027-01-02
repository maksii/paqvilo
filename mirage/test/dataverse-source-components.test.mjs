// @test-kind contract: Mirage's own storage of source solution components (layers, baselines, restart and export); no native capture is cited
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DataStore, emptyState } from '../lib/data.mjs';
import { createSourceSolutionComponentStorage } from '../lib/dataverse-source-components.mjs';
import {
  solutionDocumentComponents,
  mergeSolutionCustomizationEntries,
  applySolutionPayloads,
  removeSolutionPayloads,
  withSolutionAppMembers,
} from '../lib/dataverse-solution-components.mjs';
import { standardTableDef } from '../lib/dataverse-standard.mjs';
import { modelDrivenFixture } from './model-driven-fixture.mjs';
import { parseSchemaDocument, buildSolutionSchema } from '../lib/solution-schema.mjs';
import { importSolutionMetadata } from '../lib/solution-metadata.mjs';
import { zipOf } from '../lib/zip-writer.mjs';
import { readSolutionAssetEntries } from '../lib/dataverse-solution-assets.mjs';
import { SCENARIO_HANG_GUARD_MS } from '../../test/helpers/bounded-command.mjs';

const APP = '77777777-7777-4777-8777-777777777777';
const FORM = '77777777-7777-4777-8777-777777777778';
const CLIENT = '77777777-7777-4777-8777-777777777779';
const ADMIN = { admin: true };

test('materializing source forms detaches records without copying immutable XML through native serialization', (t) => {
  const xml = '<form>' + 'Invented '.repeat(20000) + '</form>';
  const component = {
    logical: 'systemform',
    kind: 'systemform',
    id: FORM,
    row: { formid: FORM, name: 'Source', formxml: xml },
  };
  const store = new DataStore();
  const adapter = createSourceSolutionComponentStorage({ store, components: () => [component] });
  t.after(adapter.close);
  const native = globalThis.structuredClone;
  try {
    globalThis.structuredClone = (value, ...options) => {
      if ((typeof value === 'string' && value.length > 100000) || value?.formxml?.length > 100000)
        throw new Error('Duplicated source XML serialization');
      return native(value, ...options);
    };
    adapter.materialize();
  } finally {
    globalThis.structuredClone = native;
  }
  const row = store.state.tables.systemform.find((row) => row.formid === FORM);
  assert.equal(row.formxml, xml);
  assert.notEqual(row, component.row);
  row.formxml = '<form>Local</form>';
  assert.equal(component.row.formxml, xml);
  assert.deepEqual(store.state.dataverse.sourceSolutionComponents.baseline['systemform/' + FORM], {
    component: { logical: 'systemform', id: FORM },
  });
});

test('persisted source baselines hold identities only, so row writes do not copy or compare source rows', async (t) => {
  const xml = (text) => '<form>' + text.repeat(20000) + '</form>';
  let forms = [1, 2, 3].map((n) => ({
    logical: 'systemform',
    kind: 'systemform',
    id: FORM.slice(0, -1) + n,
    row: { formid: FORM.slice(0, -1) + n, name: 'Source ' + n, description: 'Source text', formxml: xml('Invented ') },
  }));
  const store = new DataStore({ state: emptyState() });
  const adapter = createSourceSolutionComponentStorage({ store, components: () => forms });
  t.after(adapter.close);
  adapter.materialize();
  const section = JSON.stringify(store.state.dataverse);
  assert.ok(section.length < 2000, `Source rows stay out of the dataverse section: ${section.length} bytes`);
  await store.update('systemform', forms[0].id, { name: 'Local 1' }, ADMIN);
  assert.deepEqual(store.state.dataverse.sourceSolutionComponents.overlays['systemform/' + forms[0].id], {
    values: { name: 'Local 1' },
    unset: [],
    from: { name: 'Source 1' },
  });

  // A restart restores identities and overlays; a later source change still reaches unedited columns.
  const restarted = new DataStore({ state: JSON.parse(JSON.stringify(store.state)) });
  forms = forms.map((form) => ({
    ...form,
    row: { ...form.row, description: 'Changed source', formxml: xml('Next ') },
  }));
  const again = createSourceSolutionComponentStorage({ store: restarted, components: () => forms });
  t.after(again.close);
  again.materialize();
  const rows = new Map(restarted.state.tables.systemform.map((row) => [row.formid, row]));
  assert.equal(rows.get(forms[0].id).name, 'Local 1');
  assert.equal(rows.get(forms[0].id).description, 'Changed source');
  assert.equal(rows.get(forms[1].id).name, 'Source 2');
  assert.equal(rows.get(forms[1].id).formxml, xml('Next '));

  // A write against a copied baseline (an isolated working state) still records a sparse delta.
  const settings = restarted.state.dataverse.sourceSolutionComponents;
  settings.baseline = { ...settings.baseline };
  await restarted.update('systemform', forms[1].id, { description: 'Local 2' }, ADMIN);
  assert.deepEqual(settings.overlays['systemform/' + forms[1].id], {
    values: { description: 'Local 2' },
    unset: [],
    from: { description: 'Changed source' },
  });
});

test('legacy baselines with stored source rows keep local edits apart from later source changes', (t) => {
  const old = { formid: FORM, name: 'Source', description: 'Old source', formxml: '<form>Old</form>' };
  const state = emptyState();
  state.tables.systemform = [{ ...old, name: 'Local edit', __simVersion: 3 }];
  state.dataverse = {
    sourceSolutionComponents: {
      version: 1,
      baseline: {
        ['systemform/' + FORM]: { component: { logical: 'systemform', kind: 'systemform', id: FORM }, row: old },
      },
      overlays: {},
    },
  };
  const store = new DataStore({ state });
  const component = {
    logical: 'systemform',
    kind: 'systemform',
    id: FORM,
    row: { ...old, description: 'New source', formxml: '<form>New</form>' },
  };
  const adapter = createSourceSolutionComponentStorage({ store, components: () => [component] });
  t.after(adapter.close);
  adapter.materialize();
  const row = store.state.tables.systemform[0];
  assert.equal(row.name, 'Local edit');
  assert.equal(row.description, 'New source');
  assert.equal(row.formxml, '<form>New</form>');
  assert.equal(store.state.dataverse.sourceSolutionComponents.baseline['systemform/' + FORM].row, undefined);
});

test('unchanged restored source rows keep identity, versions and read-only properties while sharing source text', (t) => {
  const xml = '<form>' + 'Invented text '.repeat(20000) + '</form>';
  const component = {
    logical: 'systemform',
    kind: 'systemform',
    id: FORM,
    row: { formid: FORM, name: 'Source', formxml: xml },
  };
  const store = new DataStore();
  const adapter = createSourceSolutionComponentStorage({ store, components: () => [component] });
  t.after(adapter.close);
  adapter.materialize();
  const restored = JSON.parse(JSON.stringify(store.state.tables.systemform[0]));
  restored.__simVersion = 20;
  restored.versionnumber = 20;
  Object.defineProperty(restored, 'name', { writable: false });
  store.state.tables.systemform[0] = restored;
  adapter.materialize();
  assert.equal(store.state.tables.systemform[0], restored);
  assert.equal(restored.formxml, xml);
  assert.equal(restored.__simVersion, 20);
  assert.equal(restored.versionnumber, 20);
  assert.equal(Object.getOwnPropertyDescriptor(restored, 'name').writable, false);
  assert.deepEqual(store.state.dataverse.sourceSolutionComponents.overlays['systemform/' + FORM], {
    values: {},
    unset: [],
  });
});
const source = (name = 'Source app') =>
  solutionDocumentComponents(
    `<AppModule><AppModuleId>${APP}</AppModuleId><UniqueName>new_sourceapp</UniqueName><Name>${name}</Name></AppModule>`,
  );

test('app members use known canonical targets, retain source reference provenance and omit unknown references', () => {
  const nativeTable = '77777777-7777-4777-8777-777777777783',
    localTable = '77777777-7777-4777-8777-777777777784';
  const components = solutionDocumentComponents(
    `<AppModule><AppModuleId>${APP}</AppModuleId><AppModuleComponents><AppModuleComponent type="1" schemaName="new_known" id="${nativeTable}"/><AppModuleComponent type="1" schemaName="new_unknown" id="${CLIENT}"/><AppModuleComponent type="60" id="${FORM}"/><AppModuleComponent type="26" id="${CLIENT}"/></AppModuleComponents></AppModule>`,
  );
  components.push(
    ...solutionDocumentComponents(
      `<Entity><Name>new_known</Name><FormXml><systemform><formid>${FORM}</formid><form/></systemform></FormXml></Entity>`,
    ),
  );
  const snapshot = JSON.stringify(components),
    state = { mappings: { new_known: {} }, tables: {} };
  const rows = withSolutionAppMembers(components, state, () => localTable).filter(
    (component) => component.kind === 'appmodulecomponent',
  );
  assert.equal(rows.length, 2);
  assert.equal(rows.find((component) => component.row.componenttype === 1).row.objectid, localTable);
  assert.equal(rows.find((component) => component.row.componenttype === 1).sourceObjectId, nativeTable);
  assert.match(rows[0].id, /^[a-f\d]{8}-[a-f\d]{4}-5[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/);
  assert.equal(JSON.stringify(components), snapshot);
});

function roundTripPayload(xml) {
  const state = emptyState();
  applySolutionPayloads(state, '77777777-7777-4777-8777-777777777780', solutionDocumentComponents(xml), {
    definitionOf: standardTableDef,
  });
  const read = () => solutionDocumentComponents(mergeSolutionCustomizationEntries([], xml, state)[0].data.toString());
  return { state, read };
}

for (const appKey of [`<AppModuleId>${APP}</AppModuleId>`, '<UniqueName>new_app</UniqueName>'])
  test(`an exported app with ${appKey.includes('UniqueName') ? 'a generated' : 'an explicit'} ID retains a named sitemap reference once and respects a removed membership`, () => {
    const { state, read } = roundTripPayload(
      `<ImportExportXml><AppModules><AppModule>${appKey}<AppModuleIdUnique>${FORM}</AppModuleIdUnique>
    <AppModuleComponents><AppModuleComponent type="62" schemaName="New_App"/><AppModuleComponent type="62" schemaName="other"/></AppModuleComponents>
    </AppModule></AppModules><AppModuleSiteMaps><AppModuleSiteMap><SiteMapId>${CLIENT}</SiteMapId>
    <SiteMapUniqueName>new_app</SiteMapUniqueName></AppModuleSiteMap></AppModuleSiteMaps></ImportExportXml>`,
    );
    const member = state.tables.appmodulecomponent;
    assert.equal(member.length, 1);
    assert.equal(member[0].componenttype, 62);
    assert.equal(member[0].objectid, CLIENT);
    assert.equal(member[0].appmoduleidunique, FORM);
    const names = () =>
      read()
        .find((component) => component.kind === 'appmodule')
        .members.map((item) => item.entity);
    assert.deepEqual(names().sort(), ['new_app', 'other']);
    member.pop();
    assert.deepEqual(names(), ['other'], 'unresolved references survive but a removed membership does not return');
  });

for (const escaped of [false, true])
  test(`a saved view keeps ${escaped ? 'escaped' : 'inline'} role display XML through import, edit and clear without changing its layout`, () => {
    const initial = `<DisplayConditions><Role Id="{${APP}}"></Role></DisplayConditions>`;
    const updated = `<DisplayConditions><Role Id="{${CLIENT}}"></Role></DisplayConditions>`;
    const { state, read } = roundTripPayload(
      `<ImportExportXml><SavedQueries><savedquery><savedqueryid>${FORM}</savedqueryid>
    <roledisplayconditionsxml>${escaped ? initial.replaceAll('<', '&lt;') : initial}</roledisplayconditionsxml><layoutxml><grid name="items"/></layoutxml>
    </savedquery></SavedQueries></ImportExportXml>`,
    );
    const row = state.tables.savedquery[0];
    assert.equal(row.roledisplayconditionsxml, initial);
    row.roledisplayconditionsxml = updated;
    assert.equal(read()[0].row.roledisplayconditionsxml, updated);
    row.roledisplayconditionsxml = null;
    assert.equal(read()[0].row.roledisplayconditionsxml, '');
    assert.equal(read()[0].row.layoutxml, '<grid name="items"></grid>');
  });

test('large application memberships resolve each source or existing table key within a bounded read budget', () => {
  const count = 2000,
    id = (value) => `${value.toString(16).padStart(8, '0')}-1111-4111-8111-111111111111`;
  let componentReads = 0,
    rowReads = 0;
  const forms = Array.from({ length: count }, (_, index) => ({
    logical: 'systemform',
    kind: 'systemform',
    get id() {
      componentReads++;
      return id(index + 1);
    },
    row: {},
  }));
  const rows = Array.from({ length: count }, (_, index) => ({
    get savedqueryid() {
      rowReads++;
      return id(count + index + 1);
    },
  }));
  const members = forms
    .map((form, index) => ({ type: 60, objectId: id(index + 1) }))
    .concat(rows.map((row, index) => ({ type: 26, objectId: id(count + index + 1) })));
  const app = { logical: 'appmodule', kind: 'appmodule', id: APP, row: {}, members };
  const expanded = withSolutionAppMembers([...forms, app], { mappings: {}, tables: { savedquery: rows } });
  assert.equal(expanded.filter((component) => component.kind === 'appmodulecomponent').length, count * 2);
  assert.ok(componentReads <= count * 3, `Repeated source component scans: ${componentReads}`);
  assert.ok(rowReads <= count * 3, `Repeated existing-row scans: ${rowReads}`);
});

test('source metadata overlays are sparse, transactional and retain source siblings and deletion across restart', async (t) => {
  const store = new DataStore({ state: emptyState() });
  let components = source();
  const adapter = createSourceSolutionComponentStorage({ store, components: () => components });
  t.after(adapter.close);
  adapter.materialize();
  await store.update('appmodule', APP, { name: 'Local app' }, ADMIN);
  const before = store.snapshot();
  await assert.rejects(
    store.transact(
      async () => {
        await store.update('appmodule', APP, { name: 'Discarded' }, ADMIN);
        throw new Error('rollback');
      },
      { isolated: true },
    ),
    /rollback/,
  );
  assert.deepEqual(store.snapshot(), before);
  components = source();
  components[0].row.uniquename = 'new_sourcechanged';
  adapter.materialize();
  assert.equal(store.state.tables.appmodule[0].name, 'Local app');
  assert.equal(store.state.tables.appmodule[0].uniquename, 'new_sourcechanged');
  // The change stays until the source changes the same column.
  components = source('Changed source');
  components[0].row.uniquename = 'new_sourcechanged';
  adapter.materialize();
  assert.equal(store.state.tables.appmodule[0].name, 'Changed source');
  assert.equal(components[0].row.name, 'Changed source');
  await store.remove('appmodule', APP, ADMIN);
  const restarted = new DataStore({ state: JSON.parse(JSON.stringify(store.state)) });
  const again = createSourceSolutionComponentStorage({ store: restarted, components: () => components });
  t.after(again.close);
  again.materialize();
  assert.equal(
    restarted.state.tables.appmodule.some((row) => row.appmoduleid === APP),
    false,
  );
});

test('active API solution layer does not leak into source deltas or resurrect after its removal', async (t) => {
  const store = new DataStore({ state: emptyState() });
  const adapter = createSourceSolutionComponentStorage({ store, components: () => source() });
  t.after(adapter.close);
  adapter.materialize();
  const sourceOverlay = structuredClone(store.state.dataverse.sourceSolutionComponents.overlays[`appmodule/${APP}`]);
  const solutionId = '77777777-7777-4777-8777-777777777780';
  applySolutionPayloads(store.state, solutionId, source('Imported app'), {
    overwrite: true,
    definitionOf: standardTableDef,
  });
  adapter.materialize();
  assert.equal(store.state.tables.appmodule[0].name, 'Imported app');
  await store.update('appmodule', APP, { name: 'Imported local edit' }, ADMIN);
  adapter.materialize();
  assert.deepEqual(store.state.dataverse.sourceSolutionComponents.overlays[`appmodule/${APP}`], sourceOverlay);
  removeSolutionPayloads(store.state, [solutionId]);
  adapter.materialize();
  assert.equal(store.state.tables.appmodule[0].name, 'Source app');
  const metadata = solutionDocumentComponents(
    `<Entity><Name>x_item</Name><FormXml><systemform><formid>${FORM}</formid><form /></systemform></FormXml><SavedQueries><savedquery><savedqueryid>${CLIENT}</savedqueryid></savedquery></SavedQueries></Entity>`,
  );
  applySolutionPayloads(store.state, solutionId, metadata, { definitionOf: standardTableDef });
  assert.equal(store.state.mappings.savedquery.entitySet, 'savedqueries');
  assert.equal(store.state.mappings.systemform.idColumn, 'formid');
});

test('large source tables reconcile with bounded key reads while preserving order, local edits, tombstones and row versions', (t) => {
  const count = 2000,
    id = (value) => `${value.toString(16).padStart(8, '0')}-1111-4111-8111-111111111111`;
  let components = Array.from({ length: count }, (_, index) => ({
    logical: 'systemform',
    kind: 'systemform',
    id: id(index + 1),
    type: 60,
    row: { formid: id(index + 1), name: `Source ${index}`, formxml: '<form/>' },
  }));
  const rows = components.map((component) => ({ ...component.row, __simVersion: 20, versionnumber: 20 }));
  rows[3].name = 'Local form edit';
  const local = { formid: id(count + 1), name: 'Local only form', formxml: '<form/>' };
  rows.splice(1000, 0, local);
  const state = emptyState();
  state.tables.systemform = rows;
  state.rowVersion = 20;
  const store = new DataStore({ state });
  let keyReads = 0;
  for (const row of store.state.tables.systemform) {
    const value = row.formid;
    Object.defineProperty(row, 'formid', {
      enumerable: true,
      configurable: true,
      get() {
        keyReads++;
        return value;
      },
    });
  }
  const adapter = createSourceSolutionComponentStorage({ store, components: () => components });
  t.after(adapter.close);
  adapter.materialize();
  assert.ok(keyReads <= count * 8, `Unexpected repeated source-table scan: ${keyReads} key reads for ${count} rows.`);
  assert.equal(store.state.rowVersion, 20);
  assert.equal(store.state.tables.systemform[3].name, 'Local form edit');
  const tombstone = `systemform/${id(6)}`;
  store.state.dataverse.sourceSolutionComponents.overlays[tombstone] = null;
  components = components.filter((_, index) => index % 2 === 1);
  components[4] = { ...components[4], row: { ...components[4].row, name: 'Changed source form' } };
  const added = {
    logical: 'systemform',
    kind: 'systemform',
    type: 60,
    id: id(count + 2),
    row: { formid: id(count + 2), name: 'Added source form', formxml: '<form/>' },
  };
  components.push(added);
  keyReads = 0;
  adapter.materialize();
  assert.ok(keyReads <= count * 12, `Unexpected repeated removal scan: ${keyReads} key reads.`);
  const expected = rows
    .filter((row) => row === local || (parseInt(row.formid.slice(0, 8), 16) % 2 === 0 && row.formid !== id(6)))
    .map((row) => row.formid)
    .concat(added.id);
  assert.deepEqual(
    store.state.tables.systemform.map((row) => row.formid),
    expected,
  );
  assert.equal(store.state.tables.systemform.find((row) => row.formid === id(4)).name, 'Local form edit');
  assert.equal(store.state.dataverse.sourceSolutionComponents.overlays[tombstone], null);
  assert.equal(store.state.rowVersion, 22);
  assert.equal(store.state.tables.systemform.find((row) => row.name === 'Changed source form').versionnumber, 21);
  assert.equal(store.state.tables.systemform.find((row) => row.name === 'Added source form').versionnumber, 22);
  assert.equal(store.state.dataverse.sourceSolutionComponents.baseline[`systemform/${id(1)}`], undefined);
});

test('source flags retain explicit false through layers and expose source ownership/providers', async () => {
  const entity = (flags) =>
    `<Entity><Name LocalizedName="Probe" OriginalName="new_probe" /><EntityInfo><entity Name="new_probe">${flags}<attributes /></entity></EntityInfo></Entity>`;
  const docs = [
    entity(
      '<OwnershipTypeMask>OrganizationOwned</OwnershipTypeMask><TableType>Virtual</TableType><DataSourceId>{11111111-2222-4333-8444-555555555555}</DataSourceId><DataProviderId>{11111111-2222-4333-8444-555555555556}</DataProviderId><ChangeTrackingEnabled>True</ChangeTrackingEnabled><IsOptimisticConcurrencyEnabled>1</IsOptimisticConcurrencyEnabled>',
    ),
    entity(
      '<ChangeTrackingEnabled>False</ChangeTrackingEnabled><IsOptimisticConcurrencyEnabled>0</IsOptimisticConcurrencyEnabled>',
    ),
  ];
  const scan = {
    inputs: [],
    diagnostics: [],
    layers: docs.map((xml, index) => ({
      index,
      name: `fixture${index}`,
      files: [],
      documents: [{ file: `fixture${index}.xml`, facts: parseSchemaDocument(xml) }],
    })),
  };
  const schema = buildSolutionSchema(scan);
  assert.equal(schema.tables.new_probe.changeTrackingEnabled, false);
  assert.equal(schema.tables.new_probe.isOptimisticConcurrencyEnabled, false);
  const metadata = await importSolutionMetadata([], { scan, schema });
  assert.equal(metadata.entities.new_probe.ownership, 'OrganizationOwned');
  assert.equal(metadata.entities.new_probe.tableType, 'Virtual');
  assert.equal(metadata.entities.new_probe.dataSourceId, '11111111-2222-4333-8444-555555555555');
});

async function client(sim, oldSecret) {
  const read = async (response, status = 200) => {
    const text = await response.text();
    assert.equal(response.status, status, text);
    return text ? JSON.parse(text) : null;
  };
  const secret =
    oldSecret ??
    (
      await read(
        await fetch(`${sim.url}/_sim/api/dataverse/applications`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-sim-csrf': sim.csrf },
          body: JSON.stringify({
            appId: CLIENT,
            displayName: 'Source component fixture',
            roles: ['System Administrator'],
          }),
        }),
        201,
      )
    ).secret;
  const token = await read(
    await fetch(`${sim.dataverse.authority}/oauth2/v2.0/token`, {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: CLIENT,
        client_secret: secret,
        scope: `${sim.dataverse.origin}/.default`,
      }),
    }),
  );
  return {
    secret,
    read,
    api: (method, suffix, body) =>
      fetch(`${sim.dataverse.origin}/api/data/v9.2${suffix}`, {
        method,
        headers: { authorization: `Bearer ${token.access_token}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    catalogue: () => fetch(`${sim.url}/_apps/api`).then(read),
  };
}

test(
  'selected source app/form API writes and tombstones update catalogue, retain sitemap and survive restart without source writes',
  // Hang guard only: one scenario of three runtime starts over one export, with writes between them.
  { timeout: SCENARIO_HANG_GUARD_MS },
  sourceWritesSurviveRestart,
);
async function sourceWritesSurviveRestart(t) {
  // The form id is edited into the export before the first start, so the fixture only writes its files.
  const fixture = await modelDrivenFixture(t, { dataverse: { enabled: true }, defer: true });
  const formFile = path.join(fixture.solutionDir, 'Entities/x_item/FormXml/main/item.xml');
  await fs.writeFile(formFile, (await fs.readFile(formFile, 'utf8')).replace('{item-form}', `{${FORM}}`));
  const beforeForm = await fs.readFile(formFile, 'utf8');
  const appFile = path.join(fixture.solutionDir, 'AppModules/x_example/AppModule.xml'),
    beforeApp = await fs.readFile(appFile, 'utf8');
  const sim = await fixture.start();
  const connected = await client(sim);
  assert.equal((await connected.read(await connected.api('GET', `/appmodules(${APP})`))).uniquename, 'x_example');
  assert.equal((await connected.read(await connected.api('GET', `/systemforms(${FORM})`))).type, 2);
  const table = await connected.read(
    await connected.api('GET', "/EntityDefinitions(LogicalName='x_item')?$select=MetadataId"),
  );
  const members = await connected.read(await connected.api('GET', `/RetrieveAppComponents(AppModuleId=${APP})`));
  assert.equal(members.value.length, 1);
  assert.equal(members.value[0].componenttype, 1);
  assert.equal(members.value[0].objectid, table.MetadataId);
  await connected.read(
    await connected.api('POST', '/RemoveAppComponents', { AppId: APP, Components: [{ objectid: table.MetadataId }] }),
    204,
  );
  assert.equal(
    (await connected.read(await connected.api('GET', `/RetrieveAppComponents(AppModuleId=${APP})`))).value.length,
    0,
  );
  await connected.read(
    await connected.api('PATCH', `/appmodules(${APP})`, { name: 'Renamed source app', uniquename: 'x_renamed' }),
    204,
  );
  await connected.read(await connected.api('PATCH', `/systemforms(${FORM})`, { name: 'Renamed source form' }), 204);
  // An app and a form show a change once it is published (recorded 2026-12-24, two runs).
  await connected.read(await connected.api('POST', '/PublishAllXml', {}), 204);
  const catalogue = await connected.catalogue();
  const app = catalogue.apps.find((app) => app.id === APP);
  assert.equal(app.name, 'Renamed source app');
  assert.equal(app.uniqueName, 'x_renamed');
  assert.equal(app.navigation[0].groups[0].title, 'Work');
  assert.equal(catalogue.tables.x_item.forms.find((form) => form.id === FORM)?.name, 'Renamed source form');
  await connected.read(await connected.api('DELETE', `/systemforms(${FORM})`), 204);
  assert.equal(
    (await connected.catalogue()).tables.x_item.forms.some((form) => form.id === FORM),
    false,
  );
  await sim.close();
  const restarted = await fixture.start();
  const again = await client(restarted, connected.secret);
  assert.equal(
    (await again.read(await again.api('GET', `/RetrieveAppComponents(AppModuleId=${APP})`))).value.length,
    0,
    'source membership removal survives refresh/restart',
  );
  await again.read(
    await again.api('POST', '/AddAppComponents', {
      AppId: APP,
      Components: [{ '@odata.type': 'Microsoft.Dynamics.CRM.entity', objectid: table.MetadataId }],
    }),
    204,
  );
  assert.equal(
    (await again.read(await again.api('GET', `/RetrieveAppComponents(AppModuleId=${APP})`))).value.length,
    1,
  );
  assert.equal((await again.read(await again.api('GET', `/appmodules(${APP})`))).name, 'Renamed source app');
  await again.read(await again.api('GET', `/systemforms(${FORM})`), 404);
  assert.equal((await again.catalogue()).apps.find((app) => app.id === APP).navigation[0].groups[0].title, 'Work');
  await again.read(await again.api('DELETE', `/appmodules(${APP})`), 204);
  assert.equal(
    (await again.catalogue()).apps.some((app) => app.id === APP),
    false,
  );
  await restarted.close();
  const deletedRestart = await fixture.start();
  const deletedClient = await client(deletedRestart, connected.secret);
  await deletedClient.read(await deletedClient.api('GET', `/appmodules(${APP})`), 404);
  assert.equal(
    (await deletedClient.catalogue()).apps.some((app) => app.id === APP),
    false,
  );
  assert.equal(await fs.readFile(formFile, 'utf8'), beforeForm);
  assert.equal(await fs.readFile(appFile, 'utf8'), beforeApp);
}

// Hang guard only: one scenario of an archive import, a restart and an export into a second instance.
// @test-kind contract: Mirage's storage of source components; each import sends every parameter the recorded native ImportSolution requires
test(
  'API archive import runs its model app, shares UI/API CRUD, restarts and exports into a fresh instance',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const appId = '88888888-8888-4888-8888-888888888881',
      formId = '88888888-8888-4888-8888-888888888882',
      viewId = '88888888-8888-4888-8888-888888888883';
    const files = [
      { name: '[Content_Types].xml', data: Buffer.from('<Types />') },
      {
        name: 'solution.xml',
        data: Buffer.from(
          '<ImportExportXml><SolutionManifest><UniqueName>new_runtimeapp</UniqueName><Version>1.0.0.0</Version><Managed>0</Managed><Publisher><UniqueName>new_fixturepublisher</UniqueName><CustomizationPrefix>new</CustomizationPrefix></Publisher></SolutionManifest></ImportExportXml>',
        ),
      },
      {
        name: 'customizations.xml',
        data: Buffer.from(
          `<ImportExportXml><Entities><Entity><Name LocalizedName="Runtime item" OriginalName="new_runtimeitem"/><EntityInfo><entity Name="new_runtimeitem"><OwnershipTypeMask>OrganizationOwned</OwnershipTypeMask><attributes><attribute PhysicalName="new_Name"><Type>nvarchar</Type><Name>new_Name</Name><LogicalName>new_name</LogicalName><DisplayMask>ValidForRead|ValidForForm|PrimaryName</DisplayMask><MaxLength>100</MaxLength></attribute></attributes></entity></EntityInfo><FormXml><systemform><formid>${formId}</formid><type>2</type><LocalizedNames><LocalizedName languagecode="1033" description="Runtime form"/></LocalizedNames><form><tabs><tab name="general"><columns><column><sections><section><rows><row><cell><control datafieldname="new_name" /></cell></row></rows></section></sections></column></columns></tab></tabs></form></systemform></FormXml><SavedQueries><savedquery><savedqueryid>${viewId}</savedqueryid><querytype>0</querytype><isdefault>1</isdefault><LocalizedNames><LocalizedName languagecode="1033" description="Runtime items"/></LocalizedNames><fetchxml><fetch><entity name="new_runtimeitem"><attribute name="new_name"/></entity></fetch></fetchxml><layoutxml><grid><row><cell name="new_name" width="240"/></row></grid></layoutxml></savedquery></SavedQueries></Entity></Entities><AppModules><AppModule><AppModuleId>${appId}</AppModuleId><UniqueName>new_runtime</UniqueName><Name>Runtime app</Name><SiteMap><Area Id="runtime"><Group Id="work"><SubArea Id="items" Entity="new_runtimeitem"/></Group></Area></SiteMap></AppModule></AppModules></ImportExportXml>`,
        ),
      },
      { name: 'WebResources/new_opaque.js', data: Buffer.from('throw new Error("never execute imported scripts");\n') },
    ];
    const fixture = await modelDrivenFixture(t, { dataverse: { enabled: true } }),
      connected = await client(fixture.sim);
    const sourceAppFile = path.join(fixture.solutionDir, 'AppModules/x_example/AppModule.xml'),
      sourceBefore = await fs.readFile(sourceAppFile, 'utf8');
    await connected.read(
      await connected.api('POST', '/ImportSolution', {
        CustomizationFile: zipOf(files).toString('base64'),
        ImportJobId: '88888888-8888-4888-8888-8888888888f1',
        OverwriteUnmanagedCustomizations: false,
        PublishWorkflows: false,
      }),
      204,
    );
    const catalogue = await connected.catalogue(),
      app = catalogue.apps.find((app) => app.id === appId);
    assert.equal(app.navigation[0].groups[0].items[0].entity, 'new_runtimeitem');
    assert.equal(catalogue.tables.new_runtimeitem.forms[0].id, formId);
    assert.equal(catalogue.tables.new_runtimeitem.views[0].id, viewId);
    const created = await connected.read(
      await fetch(`${fixture.sim.url}/_apps/api/tables/new_runtimeitem`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-sim-csrf': fixture.sim.csrf },
        body: JSON.stringify({ new_name: 'Created in model app' }),
      }),
      201,
    );
    const recordId = created.row.new_runtimeitemid;
    assert.equal(
      (await connected.read(await connected.api('GET', `/new_runtimeitems(${recordId})`))).new_name,
      'Created in model app',
    );
    await connected.read(
      await connected.api('PATCH', `/new_runtimeitems(${recordId})`, { new_name: 'Changed through API' }),
      204,
    );
    assert.equal(
      (await connected.read(await fetch(`${fixture.sim.url}/_apps/api/tables/new_runtimeitem/${recordId}`))).row
        .new_name,
      'Changed through API',
    );
    await fixture.sim.close();
    const restarted = await fixture.start();
    const again = await client(restarted, connected.secret);
    assert.equal((await again.catalogue()).tables.new_runtimeitem.forms[0].id, formId);
    assert.equal(
      (await again.read(await again.api('GET', `/new_runtimeitems(${recordId})`))).new_name,
      'Changed through API',
    );
    const exported = await again.read(
      await again.api('POST', '/ExportSolution', { SolutionName: 'new_runtimeapp', Managed: false }),
    );
    assert.deepEqual(
      readSolutionAssetEntries(Buffer.from(exported.ExportSolutionFile, 'base64')).find(
        (entry) => entry.name === 'WebResources/new_opaque.js',
      ).data,
      files.at(-1).data,
    );
    const target = await modelDrivenFixture(t, { dataverse: { enabled: true } }),
      fresh = await client(target.sim);
    await fresh.read(
      await fresh.api('POST', '/ImportSolution', {
        CustomizationFile: exported.ExportSolutionFile,
        ImportJobId: '88888888-8888-4888-8888-8888888888f2',
        OverwriteUnmanagedCustomizations: false,
        PublishWorkflows: false,
      }),
      204,
    );
    const imported = await fresh.catalogue();
    assert.deepEqual(imported.apps.find((app) => app.id === appId).navigation, app.navigation);
    assert.equal(imported.tables.new_runtimeitem.forms[0].id, formId);
    assert.equal(imported.tables.new_runtimeitem.views[0].id, viewId);
    assert.equal(await fs.readFile(sourceAppFile, 'utf8'), sourceBefore);
  },
);
