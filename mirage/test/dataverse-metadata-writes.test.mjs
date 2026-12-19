// @test-kind contract: Paqvilo's own metadata write behaviour through the Web API, exercised on loopback with an invented schema
// Metadata ids of solution components, upsert locations, secured primary names and $batch metadata writes.
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DataStore, emptyState } from '../lib/data.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { startDataverseApi } from '../lib/dataverse-api.mjs';
import { EXTENSIONS } from '../lib/dataverse-extensions.mjs';
import { zipOf } from '../lib/dataverse-solutions.mjs';
import '../lib/provider-modules.mjs';

const APP = '77777777-7777-4777-8777-777777777777',
  NOBODY = '77777777-7777-4777-8777-7777777777b1';
const SOLUTION = {
  solutionid: '77777777-7777-4777-8777-7777777777a1',
  uniquename: 'x_sol',
  friendlyname: 'x_sol',
  version: '1.0',
  ismanaged: false,
};

async function start(t, state, users = []) {
  const store = await new DataStore({ state }).init();
  const secret = `METADATA_WRITES_${process.pid}_${Math.random().toString(36).slice(2).toUpperCase()}`;
  process.env[secret] = 's';
  t.after(() => {
    delete process.env[secret];
  });
  const server = await startDataverseApi({
    store,
    extensions: EXTENSIONS,
    log: () => {},
    settings: dataverseSettings({
      enabled: true,
      applications: [
        { appId: APP, displayName: 'a', secretEnvironmentVariable: secret, roles: ['System Administrator'] },
      ],
      users,
    }),
  });
  ownedFixture(t).add(() => server.close());
  const token = (
    await (
      await fetch(`${server.origin}/${server.tenantId}/oauth2/v2.0/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          client_id: APP,
          client_secret: 's',
          scope: `${server.origin}/.default`,
        }),
      })
    ).json()
  ).access_token;
  const call = async (method, path, body, headers = {}) => {
    const r = await fetch(`${server.origin}/api/data/v9.2${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : body && JSON.stringify(body),
    });
    const text = await r.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* Non-JSON responses retain their raw body for assertions. */
    }
    return { status: r.status, headers: r.headers, text, json };
  };
  return { store, server, call };
}

test('binds a published standard global choice by name or its returned MetadataId', async (t) => {
  const state = emptyState();
  state.mappings.x_widget = {
    logicalName: 'x_widget',
    entitySet: 'x_widgets',
    idColumn: 'x_widgetid',
    nameColumn: 'x_name',
    fields: { x_name: { dataverseType: 'nvarchar' } },
  };
  state.tables.x_widget = [];
  const { call } = await start(t, state);
  const standard = await call('GET', "/GlobalOptionSetDefinitions(Name='field_security_permission_type')");
  assert.equal(standard.status, 200, standard.text);
  assert.equal(standard.json.OptionSetType, 'Picklist');
  assert.ok(standard.json.Options.length > 1);
  const byName = `/GlobalOptionSetDefinitions(Name='${standard.json.Name.toUpperCase()}')`;
  const byId = `/GlobalOptionSetDefinitions(${standard.json.MetadataId})`;

  const attributes = "/EntityDefinitions(LogicalName='x_widget')/Attributes";
  // A Name key fails to parse as the MetadataId the service reads (live cov2-operations-defs 1797636574826 def-create-picklist-bound-to-global-choice: a Name key answers 500).
  const named = await call('POST', attributes, {
    '@odata.type': 'Microsoft.Dynamics.CRM.PicklistAttributeMetadata',
    SchemaName: 'new_shared_choice_name',
    'GlobalOptionSet@odata.bind': byName,
  });
  assert.equal(named.status, 500, named.text);
  assert.deepEqual(
    [named.json.error.code, named.json.error.message],
    ['0x0', 'Guid should contain 32 digits with 4 dashes (xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx).'],
  );
  for (const [suffix, reference] of [['id', byId]]) {
    const column = `new_shared_choice_${suffix}`;
    const created = await call('POST', attributes, {
      '@odata.type': 'Microsoft.Dynamics.CRM.PicklistAttributeMetadata',
      SchemaName: column,
      'GlobalOptionSet@odata.bind': reference,
    });
    assert.equal(created.status, 204, created.text);
    const bound = await call(
      'GET',
      `${attributes}(LogicalName='${column}')/Microsoft.Dynamics.CRM.PicklistAttributeMetadata/GlobalOptionSet`,
    );
    assert.equal(bound.status, 200, bound.text);
    assert.equal(bound.json.MetadataId, standard.json.MetadataId);
    assert.deepEqual(bound.json.Options, standard.json.Options);
  }

  const byMetadataId = await call('GET', byId);
  assert.equal(byMetadataId.status, 200, byMetadataId.text);
  assert.deepEqual(byMetadataId.json, standard.json);
});

test('a mixed-case key and a global choice resolve by their MetadataId and join the solution as rows', async (t) => {
  const state = emptyState();
  state.mappings.x_widget = {
    logicalName: 'x_widget',
    entitySet: 'x_widgets',
    idColumn: 'x_widgetid',
    nameColumn: 'x_name',
    fields: { x_name: { dataverseType: 'nvarchar' }, x_code: { dataverseType: 'nvarchar' } },
    alternateKeys: [{ name: 'x_Code_Key', attributes: ['x_code'] }],
  };
  state.tables.x_widget = [];
  state.tables.solution = [{ ...SOLUTION }];
  state.dataverse = {
    globalOptionSets: {
      x_MixedSet: {
        name: 'x_MixedSet',
        type: 'picklist',
        MetadataId: '11111111-1111-4111-8111-111111111111',
        options: [{ value: 1, label: 'One' }],
      },
    },
  };
  const { store, call } = await start(t, state);
  const component = (id) => store.state.tables.solutioncomponent.find((r) => r.solutioncomponentid === id);
  const key = (
    await call(
      'GET',
      "/EntityDefinitions(LogicalName='x_widget')?$select=MetadataId&$expand=Keys($select=MetadataId,LogicalName)",
    )
  ).json.Keys[0];
  const added = await call('POST', '/AddSolutionComponent', {
    ComponentId: key.MetadataId,
    ComponentType: 14,
    SolutionUniqueName: 'x_sol',
    AddRequiredComponents: false,
  });
  assert.equal(added.status, 200, added.text);
  assert.equal(component(added.json.id)?.componenttype, 14, 'a key writes a solutioncomponent row (never id null)');
  assert.equal(component(added.json.id).objectid, key.MetadataId);
  const set = (await call('GET', "/GlobalOptionSetDefinitions(Name='x_MixedSet')")).json;
  assert.notEqual(
    set.MetadataId,
    '11111111-1111-4111-8111-111111111111',
    'the reader answers the derived id, not a stored one',
  );
  const setAdded = await call('POST', '/AddSolutionComponent', {
    ComponentId: set.MetadataId,
    ComponentType: 9,
    SolutionUniqueName: 'x_sol',
    AddRequiredComponents: false,
  });
  assert.equal(setAdded.status, 200, setAdded.text);
  assert.equal(component(setAdded.json.id)?.componenttype, 9);
  assert.equal(component(setAdded.json.id).objectid, set.MetadataId);
});

// Live open36 patch.match.other and open38 new.other.plain: the body's key value is stored, the location names the URL's.
test('a PATCH by alternate key answers the key of the URL and stores the one of the body', async (t) => {
  const A = '77777777-7777-4777-8777-7777777777c1';
  const state = emptyState();
  state.mappings.x_item = {
    logicalName: 'x_item',
    entitySet: 'x_items',
    idColumn: 'x_itemid',
    nameColumn: 'x_name',
    fields: { x_name: { dataverseType: 'nvarchar' }, x_code: { dataverseType: 'nvarchar' } },
    alternateKeys: [{ name: 'x_code_key', attributes: ['x_code'] }],
  };
  state.tables.x_item = [{ x_itemid: A, x_name: 'Alpha', x_code: 'A1' }];
  const { store, call } = await start(t, state);
  const created = await call('PATCH', "/x_items(x_code='N1')", { x_code: 'B2', x_name: 'Beta' });
  assert.equal(created.status, 204);
  const location = created.headers.get('odata-entityid');
  assert.equal(created.headers.get('location'), location);
  assert.match(location, /x_items\(x_code='N1'\)$/);
  const stored = (name) => store.state.tables.x_item.find((row) => row.x_name === name);
  assert.equal(stored('Beta').x_code, 'B2');
  const same = await call('PATCH', "/x_items(x_code='A1')", { x_name: 'Alpha 2' });
  assert.match(
    same.headers.get('odata-entityid'),
    /x_items\(x_code='A1'\)$/,
    'the URL key still names the row it holds',
  );
  const update = await call('PATCH', "/x_items(x_code='A1')", { x_code: 'Z9' }, { 'if-match': '*' });
  assert.equal(update.status, 204);
  assert.match(update.headers.get('odata-entityid'), /x_items\(x_code='A1'\)$/);
  assert.equal(stored('Alpha 2').x_code, 'Z9');
});

test('metadata that secures a primary name column is refused at load', async (t) => {
  const state = emptyState();
  state.mappings.x_item = {
    logicalName: 'x_item',
    entitySet: 'x_items',
    idColumn: 'x_itemid',
    nameColumn: 'x_name',
    fields: { x_name: { dataverseType: 'nvarchar', columnMetadata: { isSecured: true } } },
  };
  state.tables.x_item = [];
  await assert.rejects(start(t, state), /primary name column x_name of table x_item can't be secured/);
});

const L = (t) => ({ LocalizedLabels: [{ Label: t, LanguageCode: 1033 }] });
const table = (s) => ({
  '@odata.type': '#Microsoft.Dynamics.CRM.EntityMetadata',
  SchemaName: s,
  DisplayName: L(s),
  DisplayCollectionName: L(`${s}s`),
  Description: L(''),
  OwnershipType: 'UserOwned',
  IsActivity: false,
  HasNotes: false,
  HasActivities: false,
  Attributes: [
    {
      '@odata.type': '#Microsoft.Dynamics.CRM.StringAttributeMetadata',
      SchemaName: `${s}_Name`,
      IsPrimaryName: true,
      MaxLength: 100,
      FormatName: { Value: 'Text' },
      DisplayName: L('Name'),
    },
  ],
});

test('a metadata write in a $batch changeset commits with it and rolls back with it; part impersonation applies', async (t) => {
  const { store, server, call } = await start(t, emptyState(), [
    { objectId: NOBODY, fullname: 'No Roles', domainname: 'n@example.test', roles: [] },
  ]);
  const CRLF = '\r\n';
  const part = (id, method, path, json, extra = []) =>
    [
      'Content-Type: application/http',
      'Content-Transfer-Encoding: binary',
      `Content-ID: ${id}`,
      '',
      `${method} ${server.origin}/api/data/v9.2/${path} HTTP/1.1`,
      ...extra,
      'Content-Type: application/json',
      '',
      JSON.stringify(json),
    ].join(CRLF);
  const mp = (b, parts) => `${parts.map((x) => `--${b}${CRLF}${x}`).join(CRLF)}${CRLF}--${b}--`;
  const changeset = (parts) => ['Content-Type: multipart/mixed; boundary=cc', '', mp('cc', parts)].join(CRLF);
  const batch = (parts) =>
    call('POST', '/$batch', mp('bb', [changeset(parts)]), { 'content-type': 'multipart/mixed; boundary=bb' });
  const ok = await batch([part('1', 'POST', 'EntityDefinitions', table('new_good'))]);
  assert.equal(ok.status, 200, ok.text);
  assert.equal(store.state.mappings.new_good?.logicalName, 'new_good', 'the changeset created the table');
  const failed = await batch([
    part('1', 'POST', 'EntityDefinitions', table('new_gone')),
    part('2', 'POST', 'new_nothings', { name: 'x' }),
  ]);
  assert.notEqual(failed.status, 200);
  assert.match(
    failed.text,
    /Content-ID: 2\r\n\r\nHTTP\/1\.1 404 Not Found[\s\S]*"code":"0x80060888"/,
    'the failing part answers its own error',
  );
  assert.equal(store.state.mappings.new_gone, undefined, 'the table rolls back with the changeset');
  assert.equal((await call('GET', "/EntityDefinitions(LogicalName='new_gone')")).status, 404);
  const denied = await batch([
    part('1', 'POST', 'EntityDefinitions', table('new_denied'), [`CallerObjectId: ${NOBODY}`]),
  ]);
  assert.match(denied.text, /0x80040220/);
  assert.equal(store.state.mappings.new_denied, undefined);
});

// @test-kind observation: Dataverse Web API v9.2 Attributes collections captured 2026-12-17 (private evidence dec17-metadata) write the OptionSet navigation only under $expand.
test('a Boolean column created through the Web API with OptionSetType Boolean reads back with TrueOption and FalseOption', async (t) => {
  const { call } = await start(t, emptyState());
  assert.ok((await call('POST', '/EntityDefinitions', table('new_flagged'))).status < 300);
  const flag = {
    '@odata.type': '#Microsoft.Dynamics.CRM.BooleanAttributeMetadata',
    SchemaName: 'new_Flag',
    DisplayName: L('Flag'),
    Description: L(''),
    DefaultValue: false,
    OptionSet: {
      '@odata.type': '#Microsoft.Dynamics.CRM.BooleanOptionSetMetadata',
      OptionSetType: 'Boolean',
      TrueOption: { Value: 1, Label: L('Yes') },
      FalseOption: { Value: 0, Label: L('No') },
    },
  };
  const created = await call('POST', "/EntityDefinitions(LogicalName='new_flagged')/Attributes", flag);
  assert.ok(created.status < 300, created.text);
  const read = await call(
    'GET',
    "/EntityDefinitions(LogicalName='new_flagged')/Attributes/Microsoft.Dynamics.CRM.BooleanAttributeMetadata?$filter=LogicalName eq 'new_flag'&$expand=OptionSet",
  );
  assert.equal(read.status, 200, read.text);
  const [metadata] = read.json.value;
  // Every row of the cast has the type the context names.
  assert.equal(metadata['@odata.type'], undefined);
  assert.equal(metadata.OptionSet.TrueOption?.Value, 1);
  assert.equal(metadata.OptionSet.FalseOption?.Value, 0);
});

const label = (text) => ({ LocalizedLabels: [{ Label: text, LanguageCode: 1033 }] });
const column = (type, schemaName, extra = {}) => ({
  '@odata.type': `Microsoft.Dynamics.CRM.${type}AttributeMetadata`,
  SchemaName: schemaName,
  DisplayName: label(schemaName),
  ...extra,
});
const choice = (value, text) => ({ Value: value, Label: label(text) });
const FORMATTED = '@OData.Community.Display.V1.FormattedValue';
const ANNOTATIONS = { prefer: 'odata.include-annotations="*"' };

async function createItemTable(call, attributes = [], headers = {}) {
  const definition = {
    '@odata.type': 'Microsoft.Dynamics.CRM.EntityMetadata',
    SchemaName: 'xx_Item',
    DisplayName: label('Item'),
    DisplayCollectionName: label('Items'),
    OwnershipType: 'UserOwned',
    IsActivity: false,
    HasActivities: false,
    HasNotes: false,
    Attributes: [column('String', 'xx_Name', { IsPrimaryName: true, MaxLength: 100 }), ...attributes],
  };
  const created = await call('POST', '/EntityDefinitions', definition, headers);
  assert.equal(created.status, 204, created.text);
}

const optionsOf = async (call, table, name, type) => {
  const answer = await call(
    'GET',
    `/EntityDefinitions(LogicalName='${table}')/Attributes(LogicalName='${name}')/Microsoft.Dynamics.CRM.${type}AttributeMetadata?$expand=OptionSet`,
  );
  assert.equal(answer.status, 200, answer.text);
  return answer.json.OptionSet.Options.map((option) => [option.Value, option.Label.UserLocalizedLabel?.Label]);
};

test('an option added to a standard column joins the options it has, in metadata and in writes, also after a restart', async (t) => {
  const first = await start(t, emptyState());
  const before = await optionsOf(first.call, 'account', 'industrycode', 'Picklist');
  assert.ok(before.length > 10);
  const industry = { EntityLogicalName: 'account', AttributeLogicalName: 'industrycode' };
  const inserted = await first.call('POST', '/InsertOptionValue', {
    ...industry,
    Value: 100000007,
    Label: label('Invented industry'),
  });
  assert.equal(inserted.status, 200, inserted.text);
  const reason = await first.call('POST', '/InsertStatusValue', {
    EntityLogicalName: 'account',
    AttributeLogicalName: 'statuscode',
    StateCode: 0,
    Label: label('Waiting'),
  });
  assert.equal(reason.status, 200, reason.text);
  const waiting = reason.json.NewOptionValue;

  const check = async ({ call }) => {
    assert.deepEqual(await optionsOf(call, 'account', 'industrycode', 'Picklist'), [
      ...before,
      [100000007, 'Invented industry'],
    ]);
    assert.deepEqual(await optionsOf(call, 'account', 'statuscode', 'Status'), [
      [1, 'Active'],
      [2, 'Inactive'],
      [waiting, 'Waiting'],
    ]);
    for (const body of [
      { name: 'standard', industrycode: before[0][0], statuscode: 1 },
      { name: 'added', industrycode: 100000007, statuscode: waiting },
    ]) {
      const created = await call('POST', '/accounts', body, { prefer: 'return=representation' });
      assert.equal(created.status, 201, created.text);
      assert.equal(created.json.industrycode, body.industrycode);
      assert.equal(created.json.statuscode, body.statuscode);
    }
    const unlisted = await call('POST', '/accounts', { name: 'unlisted', industrycode: 987654 });
    assert.equal(unlisted.status, 400);
    assert.equal(unlisted.json.error.code, '0x8004431a');
  };
  await check(first);
  // The column stays a standard column: the API does not delete it.
  const deleted = await first.call(
    'DELETE',
    "/EntityDefinitions(LogicalName='account')/Attributes(LogicalName='industrycode')",
  );
  assert.equal(deleted.status, 400);
  await check(await start(t, JSON.parse(JSON.stringify(first.store.state))));
});

test('an option added to a column the API created stays after the next metadata write', async (t) => {
  const { call } = await start(t, emptyState());
  await createItemTable(call, [column('Picklist', 'xx_Level', { OptionSet: { Options: [choice(1, 'Low')] } })]);
  const inserted = await call('POST', '/InsertOptionValue', {
    EntityLogicalName: 'xx_item',
    AttributeLogicalName: 'xx_level',
    Value: 2,
    Label: label('High'),
  });
  assert.equal(inserted.status, 200, inserted.text);
  const added = await call(
    'POST',
    "/EntityDefinitions(LogicalName='xx_item')/Attributes",
    column('String', 'xx_Code', { MaxLength: 10 }),
  );
  assert.equal(added.status, 204, added.text);
  assert.deepEqual(await optionsOf(call, 'xx_item', 'xx_level', 'Picklist'), [
    [1, 'Low'],
    [2, 'High'],
  ]);
});

test('a row of a table the API created can be deactivated and activated', async (t) => {
  const first = await start(t, emptyState());
  await createItemTable(first.call);
  // A state stored before created tables kept their status columns.
  const stored = JSON.parse(JSON.stringify(first.store.state));
  delete stored.mappings.xx_item.fields.statecode;
  delete stored.mappings.xx_item.fields.statuscode;
  delete stored.mappings.xx_item.stateStatusDefaults;
  for (const { call } of [first, await start(t, stored)]) {
    const row = (await call('POST', '/xx_items', { xx_name: 'a' }, { prefer: 'return=representation' })).json;
    assert.deepEqual([row.statecode, row.statuscode], [0, 1]);
    for (const [body, expected] of [
      [{ statecode: 1 }, [1, 2]],
      [{ statecode: 0, statuscode: 1 }, [0, 1]],
    ]) {
      const patched = await call('PATCH', `/xx_items(${row.xx_itemid})`, body);
      assert.equal(patched.status, 204, patched.text);
      const read = (await call('GET', `/xx_items(${row.xx_itemid})`)).json;
      assert.deepEqual([read.statecode, read.statuscode], expected);
    }
    const mismatch = await call('PATCH', `/xx_items(${row.xx_itemid})`, { statecode: 1, statuscode: 1 });
    assert.equal(mismatch.status, 400);
    assert.equal(mismatch.json.error.code, '0x80048408');
  }
});

test('a status reason added to a table the API created is exported with its solution', async (t) => {
  const { call } = await start(t, emptyState());
  const solution = await call('POST', '/solutions', { uniquename: 'Items', friendlyname: 'Items', version: '1.0.0.0' });
  assert.equal(solution.status, 204, solution.text);
  await createItemTable(call, [], { 'MSCRM.SolutionUniqueName': 'Items' });
  const inserted = await call('POST', '/InsertStatusValue', {
    EntityLogicalName: 'xx_item',
    AttributeLogicalName: 'statuscode',
    StateCode: 0,
    Value: 100000003,
    Label: label('Waiting'),
  });
  assert.equal(inserted.status, 200, inserted.text);
  const exported = await call('POST', '/ExportSolution', { SolutionName: 'Items', Managed: false });
  assert.equal(exported.status, 200, exported.text);
  const target = await start(t, emptyState());
  const imported = await target.call('POST', '/ImportSolution', {
    CustomizationFile: exported.json.ExportSolutionFile,
    OverwriteUnmanagedCustomizations: false,
    PublishWorkflows: false,
    ImportJobId: randomUUID(),
  });
  assert.equal(imported.status, 204, imported.text);
  assert.deepEqual(await optionsOf(target.call, 'xx_item', 'statuscode', 'Status'), [
    [1, 'Active'],
    [2, 'Inactive'],
    [100000003, 'Waiting'],
  ]);
});

test('choice columns the API created accept only their options, and Yes/No columns format with their labels', async (t) => {
  const { call } = await start(t, emptyState());
  const set = await call('POST', '/GlobalOptionSetDefinitions', {
    '@odata.type': 'Microsoft.Dynamics.CRM.OptionSetMetadata',
    Name: 'xx_colors',
    DisplayName: label('Colors'),
    OptionSetType: 'Picklist',
    Options: [choice(5, 'Red')],
  });
  assert.equal(set.status, 204, set.text);
  const colors = (await call('GET', "/GlobalOptionSetDefinitions(Name='xx_colors')?$select=MetadataId")).json
    .MetadataId;
  const boolean = (schemaName, OptionSet) => column('Boolean', schemaName, { DefaultValue: false, OptionSet });
  await createItemTable(call, [
    column('Picklist', 'xx_Level', { OptionSet: { Options: [choice(1, 'Low')] } }),
    column('MultiSelectPicklist', 'xx_Tags', { OptionSet: { Options: [choice(1, 'One'), choice(2, 'Two')] } }),
    // Bound by MetadataId, the form the service reads (live cov2-operations-defs 1797636574826 def-create-picklist-bound-to-global-choice: a Name key answers 500).
    column('Picklist', 'xx_Color', { 'GlobalOptionSet@odata.bind': `/GlobalOptionSetDefinitions(${colors})` }),
    boolean('xx_Open', { TrueOption: choice(1, 'Open'), FalseOption: choice(0, 'Closed') }),
    boolean('xx_Plain', {}),
  ]);
  for (const body of [{ xx_level: 9 }, { xx_tags: '1,9' }, { xx_color: 9 }]) {
    const refused = await call('POST', '/xx_items', { xx_name: 'bad', ...body });
    assert.equal(refused.status, 400, JSON.stringify(body));
    assert.equal(refused.json.error.code, '0x8004431a');
  }
  const created = await call(
    'POST',
    '/xx_items',
    { xx_name: 'good', xx_level: 1, xx_tags: '1,2', xx_color: 5, xx_open: true, xx_plain: true },
    { prefer: 'return=representation' },
  );
  assert.equal(created.status, 201, created.text);
  const row = (await call('GET', `/xx_items(${created.json.xx_itemid})`, undefined, ANNOTATIONS)).json;
  assert.deepEqual(
    ['xx_level', 'xx_tags', 'xx_color', 'xx_open', 'xx_plain'].map((name) => row[`${name}${FORMATTED}`]),
    ['Low', 'One; Two', 'Red', 'Open', 'Yes'],
  );
});

test('EntityDefinitions names only privileges the organization has', async (t) => {
  const { call, store } = await start(t, emptyState());
  const held = new Set(store.state.tables.privilege.map((row) => row.name));
  const tables = (await call('GET', '/EntityDefinitions?$select=LogicalName,Privileges')).json.value;
  assert.ok(tables.length > 50);
  const missing = tables.flatMap((table) => table.Privileges.filter((item) => !held.has(item.Name)));
  assert.deepEqual(
    missing.map((item) => item.Name),
    [],
  );
});

// @test-kind security: untrusted request input answers a client error and never reaches an inherited object member
test('malformed metadata input answers 400', async (t) => {
  const { call } = await start(t, emptyState());
  await createItemTable(call);
  await call('POST', '/xx_items', { xx_name: 'a' });
  const set = (body) => ['POST', '/GlobalOptionSetDefinitions', { OptionSetType: 'Picklist', Name: 'xx_set', ...body }];
  const archive = (xml) => [
    'POST',
    '/ImportSolution',
    {
      CustomizationFile: zipOf([
        { name: 'solution.xml', data: Buffer.from(xml) },
        { name: 'customizations.xml', data: Buffer.from('<ImportExportXml />') },
      ]).toString('base64'),
      ImportJobId: '77777777-7777-4777-8777-7777777777c1',
      OverwriteUnmanagedCustomizations: false,
      PublishWorkflows: false,
    },
  ];
  for (const [method, path, body] of [
    set({ Options: 5 }),
    set({ Options: [null] }),
    set({ Options: [], DisplayName: { LocalizedLabels: 5 } }),
    set({ Options: [], Name: 'noprefix' }),
    set({ Options: [], Name: 'x set' }),
    ['DELETE', '/RelationshipDefinitions(%E0%A4)'],
    ['DELETE', '/GlobalOptionSetDefinitions(%E0%A4)'],
    ['GET', '/xx_items?$select=constructor'],
    ['GET', '/xx_items?$filter=constructor eq 1'],
    ['GET', '/RetrieveMetadataChanges(Query=@q)?@q={bad'],
    archive('<ImportExportXml><SolutionManifest'),
    archive('<!DOCTYPE a [<!ENTITY b "c">]><ImportExportXml><SolutionManifest /></ImportExportXml>'),
  ]) {
    const answer = await call(method, path, body);
    assert.equal(answer.status, 400, `${method} ${path} ${JSON.stringify(body)?.slice(0, 80)}: ${answer.text}`);
  }
  const relationship = await call('POST', '/RelationshipDefinitions', {
    '@odata.type': 'Microsoft.Dynamics.CRM.ManyToManyRelationshipMetadata',
    SchemaName: 'xx_item_constructor',
    IntersectEntityName: 'xx_item_constructor',
    Entity1LogicalName: 'xx_item',
    Entity2LogicalName: 'constructor',
  });
  assert.equal(relationship.status, 404, relationship.text);
});

test('a deleted choice, column or table leaves the solutions it was in', async (t) => {
  const state = emptyState();
  state.tables.solution = [{ ...SOLUTION }];
  const { store, call } = await start(t, state);
  const header = { 'MSCRM.SolutionUniqueName': SOLUTION.uniquename };
  const members = () => [
    store.state.tables.solutioncomponent.length,
    (store.state.dataverse.solutionComponents[SOLUTION.uniquename] ?? []).length,
  ];
  await createItemTable(call, [], header);
  const table = members();
  const note = {
    '@odata.type': 'Microsoft.Dynamics.CRM.StringAttributeMetadata',
    SchemaName: 'xx_Note',
    MaxLength: 100,
    DisplayName: label('Note'),
  };
  const choice = {
    '@odata.type': 'Microsoft.Dynamics.CRM.OptionSetMetadata',
    Name: 'xx_free',
    OptionSetType: 'Picklist',
    DisplayName: label('Free'),
    Options: [{ Value: 1, Label: label('One') }],
  };
  for (const [path, body, deleted] of [
    [
      "/EntityDefinitions(LogicalName='xx_item')/Attributes",
      note,
      "/EntityDefinitions(LogicalName='xx_item')/Attributes(LogicalName='xx_note')",
    ],
    ['/GlobalOptionSetDefinitions', choice, "/GlobalOptionSetDefinitions(Name='xx_free')"],
  ]) {
    const created = await call('POST', path, body, header);
    assert.equal(created.status, 204, created.text);
    assert.notDeepEqual(members(), table);
    const removed = await call('DELETE', deleted);
    assert.equal(removed.status, 204, removed.text);
    assert.deepEqual(members(), table, deleted);
  }
  assert.equal((await call('POST', "/EntityDefinitions(LogicalName='xx_item')/Attributes", note, header)).status, 204);
  assert.equal((await call('DELETE', "/EntityDefinitions(LogicalName='xx_item')")).status, 204);
  assert.deepEqual(members(), [0, 0]);
});

test('the Default solution and an imported one are visible', async (t) => {
  const first = await start(t, emptyState());
  await createItemTable(first.call, [], { 'MSCRM.SolutionUniqueName': 'Default' });
  const visible = async ({ call }) =>
    (await call('GET', '/solutions?$select=uniquename&$filter=isvisible eq true')).json.value.map(
      (row) => row.uniquename,
    );
  assert.ok((await visible(first)).includes('Default'));
  // A state stored before the rows carried isvisible.
  const stored = JSON.parse(JSON.stringify(first.store.state));
  stored.tables.solution.push({
    ...stored.tables.solution.find((row) => row.uniquename === 'Default'),
    solutionid: '11111111-1111-4111-8111-1111111111a1',
    uniquename: 'InventedImport',
  });
  for (const row of stored.tables.solution) delete row.isvisible;
  const names = await visible(await start(t, stored));
  assert.ok(names.includes('Default') && names.includes('InventedImport'), String(names));
});
