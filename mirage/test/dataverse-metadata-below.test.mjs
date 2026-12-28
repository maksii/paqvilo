// @test-kind contract: paths below metadata properties and the managed property definitions, as the private live run open43 (below.*, managed.*) and open42 (complex.*, miss.*) recorded them; checked over loopback HTTP with an invented table and choice
// The path parser below a metadata property, its handlers, the options of a complex value and ManagedPropertyDefinitions.
import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../lib/data.mjs';
import { jsonOf, signedInDataverse } from './support/signed-in-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000d7';
const SECRET = 'PAQVILO_METADATA_BELOW_TEST_SECRET';
const TABLE = "EntityDefinitions(LogicalName='x_item')";
const MISSING = "EntityDefinitions(LogicalName='x_none')";
const COLUMN = `${TABLE}/Attributes(LogicalName='x_name')`;
const CHOICE = "GlobalOptionSetDefinitions(Name='x_choice')";
const ISCUSTOMIZABLE = 'e2548abc-1b4a-11df-988f-00155da18b00';
const UNKNOWN_ID = '90000000-0000-4000-8000-0000000000d7';
const label = (text) => ({ Label: text, LanguageCode: 1033, IsManaged: true, MetadataId: null, HasChanged: null });
const choice = {
  Name: 'x_choice',
  definition: {
    '@odata.type': '#Microsoft.Dynamics.CRM.OptionSetMetadata',
    MetadataId: '70000000-0000-4000-8000-0000000000d7',
    HasChanged: null,
    IsCustomOptionSet: true,
    IsGlobal: true,
    IsManaged: false,
    Name: 'x_choice',
    ExternalTypeName: null,
    OptionSetType: 'Picklist',
    IntroducedVersion: '1.0.0.0',
    ParentOptionSetName: null,
    Description: { LocalizedLabels: [], UserLocalizedLabel: null },
    DisplayName: { LocalizedLabels: [label('Invented')], UserLocalizedLabel: label('Invented') },
    IsCustomizable: { Value: true, CanBeChanged: true, ManagedPropertyLogicalName: 'iscustomizable' },
    Options: [1, 2].map((Value) => ({
      Value,
      Color: null,
      IsManaged: false,
      ExternalValue: null,
      ParentValues: [],
      Tag: null,
      IsHidden: false,
      MetadataId: null,
      HasChanged: null,
      Label: { LocalizedLabels: [label(`Option ${Value}`)], UserLocalizedLabel: label(`Option ${Value}`) },
      Description: { LocalizedLabels: [], UserLocalizedLabel: null },
    })),
  },
};

function fixtureState(managedProperties) {
  const state = emptyState();
  state.mappings.x_item = {
    logicalName: 'x_item',
    entitySet: 'x_items',
    idColumn: 'x_itemid',
    nameColumn: 'x_name',
    fields: { x_name: { dataverseType: 'nvarchar' } },
    relationships: {},
  };
  state.tables.x_item = [];
  state.dataverse = { globalOptionSets: { x_choice: choice }, ...(managedProperties ? { managedProperties } : {}) };
  return state;
}

async function start(t, managedProperties) {
  const { api, token } = await signedInDataverse(t, {
    app: APP,
    secret: SECRET,
    state: fixtureState(managedProperties),
  });
  const root = `${api.origin}/api/data/v9.2/`;
  return async (path, headers = {}) => {
    const response = await fetch(root + path, { headers: { authorization: `Bearer ${token}`, ...headers } });
    const text = Buffer.from(await response.arrayBuffer()).toString('utf8');
    const json = jsonOf(text);
    const error = json?.error ?? {};
    return {
      status: response.status,
      text,
      json,
      root,
      code: error.code,
      message: error.message ?? json?.Message ?? '',
    };
  };
}

const COLLECTION_LAST =
  "The request URI is not valid. Since the segment 'LocalizedLabels' refers to a collection, this must be the last segment";

// Live open43 below.table.*, below.missingTable.*: the parser reads each segment by the type of the one before it.
test('the path below a property is parsed segment by segment by type before any item is looked up', async (t) => {
  const get = await start(t);
  for (const owner of [TABLE, MISSING]) {
    const nested = await get(`${owner}/DisplayName/LocalizedLabels`);
    assert.equal(nested.status, 405, owner);
    assert.equal(
      nested.message,
      'GET on nested property is not supported. Entity name = EntityMetadata, property = DisplayName, nested property = LocalizedLabels',
    );
    const member = await get(`${owner}/DisplayName/UserLocalizedLabel?$top=1`);
    assert.equal(member.status, 404);
    assert.equal(member.code, '');
    assert.equal(
      member.message,
      `No HTTP resource was found that matches the request URI '${member.root}${owner}/DisplayName/UserLocalizedLabel?$top=1'.`,
    );
    const unknown = await get(`${owner}/DisplayName/Nothing`);
    assert.equal(unknown.status, 404);
    assert.equal(unknown.message, "Resource not found for the segment 'Nothing'");
    const counted = await get(`${owner}/DisplayName/$count`);
    assert.equal(counted.status, 404);
    assert.match(
      counted.message,
      /^The request URI is not valid\. \$count cannot be applied to the segment 'DisplayName'/,
    );
    const reference = await get(`${owner}/DisplayName/$ref`);
    assert.equal(reference.status, 500);
    assert.equal(reference.json.ExceptionType, 'System.NotImplementedException');
    const value = await get(`${owner}/DisplayName/LocalizedLabels/$value`);
    assert.equal(value.status, 400);
    assert.equal(value.message, '$value cannot be applied to a collection.');
    const after = await get(`${owner}/DisplayName/LocalizedLabels/Nothing`);
    assert.equal(after.status, 400);
    assert.ok(after.message.startsWith(COLLECTION_LAST), after.message);
    const all = await get(`${owner}/DisplayName/LocalizedLabels/$count`);
    assert.equal(all.status, 405);
    assert.equal(all.message, "The requested resource does not support http method 'GET'.");
    const enumeration = await get(`${owner}/OwnershipType/Nothing`);
    assert.equal(enumeration.status, 404);
    assert.equal(enumeration.message, "Resource not found for the segment 'Nothing'.");
    const primitive = await get(`${owner}/IsCustomizable/Value/Nothing`);
    assert.equal(primitive.status, 404);
    assert.match(primitive.message, /The segment 'Value' refers to a primitive property/);
  }
  // A name that is no property is refused before the table is looked up.
  const missing = await get(`${MISSING}/Nothing`);
  assert.equal(missing.status, 404);
  assert.equal(missing.message, "Resource not found for the segment 'Nothing'");
  const absent = await get(`${MISSING}/DisplayName`);
  assert.equal(absent.status, 404);
  assert.equal(absent.message, "EntityMetadata With Id = LogicalName='x_none' does not exist.");
});

// Live open43 below.column.*, below.setCast.*, below.set.*: each kind of parent answers only some of the parsed paths.
test('the parent of a property decides which parsed paths it answers', async (t) => {
  const get = await start(t);
  // Below a column nothing is read.
  for (const path of [`${COLUMN}/DisplayName/LocalizedLabels`, `${COLUMN}/DisplayName/LocalizedLabels/$count`]) {
    const answer = await get(path);
    assert.equal(answer.status, 405, path);
    assert.equal(answer.message, "The requested resource does not support http method 'GET'.", path);
  }
  // A cast choice counts its options and reads no member of a complex value.
  const options = await get(`${CHOICE}/Microsoft.Dynamics.CRM.OptionSetMetadata/Options/$count`);
  assert.equal(options.status, 200);
  assert.match(options.json['@odata.context'], /\$metadata#Microsoft\.Dynamics\.CRM\.OptionMetadata$/);
  assert.deepEqual(
    options.json.value.map((option) => option.Value),
    [1, 2],
  );
  const member = await get(`${CHOICE}/Microsoft.Dynamics.CRM.OptionSetMetadata/DisplayName/LocalizedLabels`);
  assert.equal(member.status, 501);
  assert.equal(member.code, '0x8006088a');
  assert.equal(member.message, 'Get on properties of complextype is not supported');
  const nested = await get(`${CHOICE}/DisplayName/LocalizedLabels`);
  assert.equal(nested.status, 405);
  assert.match(
    nested.message,
    /Entity name = OptionSetMetadataBase, property = DisplayName, nested property = LocalizedLabels$/,
  );
  // A primitive member of a complex value of a cast choice takes no GET with its raw value.
  const raw = await get(`${CHOICE}/Microsoft.Dynamics.CRM.OptionSetMetadata/IsCustomizable/Value/$value`);
  assert.equal(raw.status, 405);
  assert.equal(raw.message, "The requested resource does not support http method 'GET'.");
});

// Live open42 complex.*, open43 below.*.top, .custom, .selectNothing: a complex value refuses every option, of any name.
test('any option on a path that ends in a complex property is refused, even for an item that does not exist', async (t) => {
  const get = await start(t);
  for (const path of [
    `${TABLE}/DisplayName?$format=json`,
    `${MISSING}/DisplayName?$top=1`,
    `${MISSING}/Description?x_custom=1`,
    `${COLUMN}/DisplayName?$select=Nothing`,
    `${CHOICE}/DisplayName?$top=1`,
    "GlobalOptionSetDefinitions(Name='x_none')/IsCustomizable?$filter=Nothing eq 1",
    `${CHOICE}/Microsoft.Dynamics.CRM.OptionSetMetadata/Options?$top=1`,
  ]) {
    const answer = await get(path);
    assert.equal(answer.status, 400, path);
    assert.equal(answer.message, 'query parameters not supported on complex type.', path);
  }
});

// Live open43 managed.set.*, managed.item.*, managed.key.*, managed.tail.*, open42 miss.managed.*.
test('without an organization list the platform managed properties answer, addressed by name or id', async (t) => {
  const get = await start(t);
  const list = await get('ManagedPropertyDefinitions?x_custom=1&$top=1');
  assert.equal(list.status, 200);
  assert.match(list.json['@odata.context'], /\$metadata#ManagedPropertyDefinitions$/);
  assert.equal(list.json.value.length, 43);
  const first = list.json.value[0];
  assert.equal(first.LogicalName, 'iscustomizable');
  assert.equal(first.ManagedPropertyType, 'Operation');
  assert.equal(first.ErrorCode, -2147160026);
  assert.deepEqual(first.DisplayName, { LocalizedLabels: [], UserLocalizedLabel: null });
  assert.equal((await get('ManagedPropertyDefinitions/$count')).text, '\uFEFF43');
  const byName = await get("ManagedPropertyDefinitions(LogicalName='iscustomizable')?$select=LogicalName");
  assert.match(byName.json['@odata.context'], /#ManagedPropertyDefinitions\(LogicalName\)\/\$entity$/);
  assert.equal(byName.json.MetadataId, ISCUSTOMIZABLE);
  assert.equal((await get(`ManagedPropertyDefinitions(${ISCUSTOMIZABLE})`)).json.LogicalName, 'iscustomizable');
  const typed = await get(`ManagedPropertyDefinitions(${ISCUSTOMIZABLE})`, {
    accept: 'application/json;odata.metadata=full',
  });
  assert.equal(typed.json['@odata.type'], '#Microsoft.Dynamics.CRM.ManagedPropertyMetadata');
  assert.equal(typed.json['@odata.editLink'], `ManagedPropertyDefinitions(${ISCUSTOMIZABLE})`);
  assert.equal(typed.json['Operation@odata.type'], '#Microsoft.Dynamics.CRM.ManagedPropertyOperation');
  const value = await get("ManagedPropertyDefinitions(LogicalName='iscustomizable')/ErrorCode/$value");
  assert.equal(value.text, '\uFEFF-2147160026');
  const own = await get("ManagedPropertyDefinitions(LogicalName='iscustomizable')/$count");
  assert.equal(own.status, 404);
  // The name is matched exactly; a MetadataId key is read as a name.
  for (const [key, message] of [
    [
      "LogicalName='IsCustomizable'",
      "The managed property with a name = 'IsCustomizable' was not found in the MetadataCache.",
    ],
    [
      `MetadataId=${ISCUSTOMIZABLE}`,
      `The managed property with a name = '${ISCUSTOMIZABLE}' was not found in the MetadataCache.`,
    ],
    [UNKNOWN_ID, `The managed property with ManagedPropertyId = '${UNKNOWN_ID}' was not found in the MetadataCache.`],
  ]) {
    const miss = await get(`ManagedPropertyDefinitions(${key})`, { prefer: 'odata.include-annotations="*"' });
    assert.equal(miss.status, 400, key);
    assert.equal(miss.code, '0x8004024a', key);
    assert.equal(miss.message, message, key);
    const details = '@Microsoft.PowerApps.CDS.ErrorDetails.';
    assert.equal(miss.json.error[`${details}ApiExceptionMessageName`], 'MetadataNotFound');
    assert.equal(
      miss.json.error[`${details}ApiExceptionSourceKey`],
      'Plugin/Microsoft.Crm.Sdk.Metadata.MetadataServiceProvider',
    );
  }
  for (const [path, status, message] of [
    [
      "ManagedPropertyDefinitions(LogicalName='a',MetadataId=1)",
      400,
      /^The key in the request URI is not valid for resource 'Microsoft\.Dynamics\.CRM\.ManagedPropertyMetadata'/,
    ],
    ['ManagedPropertyDefinitions/LogicalName', 400, /^Bad Request - Error in query syntax\.$/],
    [
      'ManagedPropertyDefinitions/Microsoft.Dynamics.CRM.EntityMetadata',
      400,
      /neither a base type nor a sub-type of the previously-specified type 'Microsoft\.Dynamics\.CRM\.ManagedPropertyMetadata'/,
    ],
    [
      'ManagedPropertyDefinitions?$filter=IsPrivate eq true',
      405,
      /^The query parameter \$filter is not supported on ManagedPropertyDefinitions$/,
    ],
    [
      'ManagedPropertyDefinitions?$expand=DisplayName',
      400,
      /^Property 'DisplayName' on type 'Microsoft\.Dynamics\.CRM\.ManagedPropertyMetadata' is not a navigation property or complex property\./,
    ],
    ['ManagedPropertyDefinitions?$select=Nothing', 400, /^Could not find a property named 'Nothing'/],
    [
      "ManagedPropertyDefinitions(LogicalName='iscustomizable')/DisplayName?$top=1",
      400,
      /^query parameters not supported on complex type\.$/,
    ],
    [
      "ManagedPropertyDefinitions(LogicalName='iscustomizable')/DisplayName/LocalizedLabels",
      405,
      /Entity name = ManagedPropertyMetadata, property = DisplayName, nested property = LocalizedLabels$/,
    ],
  ]) {
    const answer = await get(path);
    assert.equal(answer.status, status, path);
    assert.match(answer.message, message, path);
  }
  // A cast to its own type names the set itself.
  const cast = await get('ManagedPropertyDefinitions/Microsoft.Dynamics.CRM.ManagedPropertyMetadata');
  assert.equal(cast.json.value.length, 43);
});

// The organization's list is state, as the global choices are.
test('an organization list of managed properties replaces the platform one', async (t) => {
  const row = {
    MetadataId: '80000000-0000-4000-8000-0000000000d7',
    HasChanged: null,
    LogicalName: 'x_invented',
    ManagedPropertyType: 'Custom',
    Operation: 'None',
    IsGlobalForOperation: false,
    EvaluationPriority: 'None',
    IsPrivate: true,
    ErrorCode: 0,
    EnablesEntityName: null,
    EnablesAttributeName: null,
    IntroducedVersion: '1.0.0.0',
    DisplayName: { LocalizedLabels: [label('Invented')], UserLocalizedLabel: label('Invented') },
    Description: { LocalizedLabels: [], UserLocalizedLabel: null },
  };
  const get = await start(t, [row]);
  const list = await get('ManagedPropertyDefinitions');
  assert.deepEqual(
    list.json.value.map((item) => item.LogicalName),
    ['x_invented'],
  );
  const item = await get("ManagedPropertyDefinitions(LogicalName='x_invented')/DisplayName");
  assert.equal(item.status, 200);
  assert.equal(item.json.UserLocalizedLabel.Label, 'Invented');
  assert.equal((await get("ManagedPropertyDefinitions(LogicalName='iscustomizable')")).status, 400);
});
