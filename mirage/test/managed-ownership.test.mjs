// Ownership of managed components: components of a managed solution are not edited or deleted directly; a customizable
// one takes an unmanaged layer on top; uninstall removes them.
// @test-kind contract: Paqvilo's own managed-layer ownership model; no recorded platform capture backs these assertions
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DataStore, emptyState } from '../lib/data.mjs';
import { label, stringColumn as column, tableBody, startAdminApi } from './support/web-api.mjs';
import { readSolutionZip } from '../lib/solution-documents.mjs';
import { solutionImportJob } from '../lib/dataverse-solutions.mjs';
import { zipOf } from '../lib/zip-writer.mjs';

// ImportSolution's non-nullable value parameters are required by the Web API parameter reader (live operations-actions
// ImportSolution.empty lists OverwriteUnmanagedCustomizations, PublishWorkflows, CustomizationFile and ImportJobId).
const importFlags = () => ({
  OverwriteUnmanagedCustomizations: false,
  PublishWorkflows: false,
  ImportJobId: randomUUID(),
});

async function server(owner) {
  const store = await new DataStore({ state: emptyState() }).init();
  const { request } = await startAdminApi(owner, store);
  return { store, request };
}

// A managed fx_base with fx_widget (fx_code customizable, fx_note not customizable) and the key fx_codekey, exported once
// per file and imported into a new organization by each test.
let zip;
before(async () => {
  const closers = [];
  const src = await server({ after: (fn) => closers.push(fn) });
  const created = (response) => assert.equal(response.status, 204, JSON.stringify(response.json));
  created(
    await src.request('POST', '/publishers', {
      uniquename: 'fx_pub',
      friendlyname: 'Fx',
      customizationprefix: 'fx',
      customizationoptionvalueprefix: 10000,
    }),
  );
  const pub = (await src.request('GET', "/publishers?$select=publisherid&$filter=uniquename eq 'fx_pub'")).json.value[0]
    .publisherid;
  created(
    await src.request('POST', '/solutions', {
      uniquename: 'fx_base',
      friendlyname: 'fx_base',
      version: '1.0.0.0',
      'publisherid@odata.bind': `/publishers(${pub})`,
    }),
  );
  const H = { 'MSCRM.SolutionUniqueName': 'fx_base' };
  created(await src.request('POST', '/EntityDefinitions', tableBody('fx_widget'), H));
  for (const name of ['fx_Code', 'fx_Note'])
    created(
      await src.request(
        'POST',
        "/EntityDefinitions(LogicalName='fx_widget')/Attributes",
        column(name, { MaxLength: 20 }),
        H,
      ),
    );
  assert.equal(
    (
      await src.request(
        'POST',
        "/EntityDefinitions(LogicalName='fx_widget')/Keys",
        { SchemaName: 'fx_CodeKey', KeyAttributes: ['fx_code'], DisplayName: label('Code') },
        H,
      )
    ).status,
    204,
  );
  const exported = Buffer.from(
    (await src.request('POST', '/ExportSolution', { SolutionName: 'fx_base', Managed: true })).json.ExportSolutionFile,
    'base64',
  );
  zip = zipOf(
    readSolutionZip(exported).map((entry) => ({
      name: entry.name,
      data: Buffer.from(
        entry.xml != null
          ? entry.xml.replace(/(<attribute PhysicalName="fx_Note">)/i, '$1<IsCustomizable>0</IsCustomizable>')
          : entry.read(),
      ),
    })),
  );
  for (const close of closers) await close();
});

async function managedImport(t) {
  const dst = await server(t);
  assert.equal(
    (await dst.request('POST', '/ImportSolution', { ...importFlags(), CustomizationFile: zip.toString('base64') }))
      .status,
    204,
  );
  const idOf = async (name) =>
    (
      await dst.request(
        'GET',
        `/EntityDefinitions(LogicalName='fx_widget')/Attributes(LogicalName='${name}')?$select=MetadataId`,
      )
    ).json.MetadataId;
  return { dst, idOf };
}

test('managed-imported tables, columns and keys report IsManaged and refuse DELETE with 0x8004F013', async (t) => {
  const { dst, idOf } = await managedImport(t);
  assert.equal(
    (await dst.request('GET', "/EntityDefinitions(LogicalName='fx_widget')?$select=IsManaged")).json.IsManaged,
    true,
  );
  assert.equal(
    (
      await dst.request(
        'GET',
        "/EntityDefinitions(LogicalName='fx_widget')/Attributes(LogicalName='fx_code')?$select=IsManaged",
      )
    ).json.IsManaged,
    true,
  );
  const keys = (
    await dst.request(
      'GET',
      "/EntityDefinitions(LogicalName='fx_widget')/Keys?$select=LogicalName,IsManaged,MetadataId",
    )
  ).json.value;
  assert.deepEqual(
    keys.map((key) => [key.LogicalName, key.IsManaged]),
    [['fx_codekey', true]],
  );
  const column = await dst.request(
    'DELETE',
    `/EntityDefinitions(LogicalName='fx_widget')/Attributes(${await idOf('fx_note')})`,
  );
  assert.equal(column.status, 400);
  assert.equal(column.json.error.code, '0x8004f013');
  const key = await dst.request('DELETE', `/EntityDefinitions(LogicalName='fx_widget')/Keys(${keys[0].MetadataId})`);
  assert.equal(key.json.error.code, '0x8004f013');
  const table = await dst.request('DELETE', "/EntityDefinitions(LogicalName='fx_widget')");
  assert.equal(table.json.error.code, '0x8004f013');
  assert.ok(dst.store.state.mappings.fx_widget?.fields?.fx_note);
  // The uninstall owns the layer: it removes the components.
  const started = await dst.request('POST', '/UninstallSolutionAsync', { SolutionUniqueName: 'fx_base' });
  assert.equal(started.status, 200);
  const job = await solutionImportJob({ store: dst.store }, started.json.AsyncOperationId);
  assert.equal(job.statuscode, 30, job.message);
  assert.equal(dst.store.state.mappings.fx_widget, undefined);
});

test('a customizable managed column takes PUT as an unmanaged layer that RemoveActiveCustomization removes', async (t) => {
  const { dst, idOf } = await managedImport(t);
  const id = await idOf('fx_code');
  assert.equal(
    (
      await dst.request('PUT', `/EntityDefinitions(LogicalName='fx_widget')/Attributes(${id})`, {
        ...column('fx_Code', { MaxLength: 60 }),
        LogicalName: 'fx_code',
      })
    ).status,
    204,
  );
  const read = async () =>
    (
      await dst.request(
        'GET',
        "/EntityDefinitions(LogicalName='fx_widget')/Attributes(LogicalName='fx_code')/Microsoft.Dynamics.CRM.StringAttributeMetadata?$select=MaxLength,IsManaged",
      )
    ).json;
  assert.equal((await read()).MaxLength, 60);
  assert.equal(
    (await dst.request('POST', '/RemoveActiveCustomization', { LogicalName: 'attribute', Id: id })).json.Success,
    true,
  );
  assert.deepEqual([(await read()).MaxLength, (await read()).IsManaged], [20, true]);
});

test('a managed column that is not customizable refuses PUT', async (t) => {
  const { dst, idOf } = await managedImport(t);
  const put = await dst.request(
    'PUT',
    `/EntityDefinitions(LogicalName='fx_widget')/Attributes(${await idOf('fx_note')})`,
    { ...column('fx_Note', { MaxLength: 60 }), LogicalName: 'fx_note' },
  );
  assert.equal(put.status, 400);
  assert.equal(put.json.error.code, '0x80047008');
});

// @test-kind contract: the archive's table-level IsCustomizable governs a PUT on the managed table as it does for a column
test('a managed table that is not customizable refuses PUT with 0x80047008', async (t) => {
  const locked = zipOf(
    readSolutionZip(zip).map((entry) => ({
      name: entry.name,
      data: Buffer.from(
        entry.xml != null
          ? entry.xml.replace(/(<entity Name="fx_widget">)/i, '$1<IsCustomizable>0</IsCustomizable>')
          : entry.read(),
      ),
    })),
  );
  const dst = await server(t);
  assert.equal(
    (await dst.request('POST', '/ImportSolution', { ...importFlags(), CustomizationFile: locked.toString('base64') }))
      .status,
    204,
  );
  const put = await dst.request('PUT', "/EntityDefinitions(LogicalName='fx_widget')", tableBody('fx_widget'));
  assert.equal(put.status, 400, JSON.stringify(put.json));
  assert.equal(put.json.error.code, '0x80047008');
  assert.equal(put.json.error.message, 'The specified entity fx_widget is not customizable');
  // The customizable table of the unchanged archive takes the same PUT.
  const { dst: open } = await managedImport(t);
  assert.equal(
    (await open.request('PUT', "/EntityDefinitions(LogicalName='fx_widget')", tableBody('fx_widget'))).status,
    204,
  );
});

test('a table created outside a managed solution reports IsManaged false and is deletable', async (t) => {
  const src = await server(t);
  await src.request('POST', '/EntityDefinitions', tableBody('fx_plain'));
  assert.equal(
    (await src.request('GET', "/EntityDefinitions(LogicalName='fx_plain')?$select=IsManaged")).json.IsManaged,
    false,
  );
  assert.equal((await src.request('DELETE', "/EntityDefinitions(LogicalName='fx_plain')")).status, 204);
});
