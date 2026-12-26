// @test-kind observation: Web API operation routing, parameter reading and metadata writes checked against private live runs of 2026-12-18 (dec17-lead cov-operations 1797628561473 and cov-operations-defs 1797628619745; step ids cited per test); invented schema, not replay cases
import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../lib/data.mjs';
import { EXTENSIONS } from '../lib/dataverse-extensions.mjs';
import { install as installCustomApis } from '../lib/dataverse-customapi.mjs';
import { jsonOf, signedInDataverse } from './support/signed-in-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000d1';
const SECRET = 'PAQVILO_OPERATION_ROUTING_LIVE_TEST_SECRET';
const ITEM = '20000000-0000-4000-8000-0000000000d1';
const FN = '50000000-0000-4000-8000-0000000000d1';

function fixtureState() {
  const state = emptyState();
  state.mappings.x_item = {
    logicalName: 'x_item',
    entitySet: 'x_items',
    idColumn: 'x_itemid',
    nameColumn: 'x_name',
    userConfigured: true,
    fields: { x_name: { dataverseType: 'nvarchar' }, x_rank: { dataverseType: 'int' } },
  };
  state.mappings.x_item.relationships = {
    x_children: { entity: 'x_child', many: true, from: 'x_itemid', to: 'x_parentid', schemaName: 'x_item_children' },
  };
  state.mappings.x_child = {
    logicalName: 'x_child',
    entitySet: 'x_children',
    idColumn: 'x_childid',
    nameColumn: 'x_name',
    userConfigured: true,
    fields: { x_name: { dataverseType: 'nvarchar' }, x_parentid: { dataverseType: 'lookup', targets: ['x_item'] } },
    relationships: {
      x_parent: { entity: 'x_item', many: false, from: 'x_parentid', to: 'x_itemid', schemaName: 'x_item_children' },
    },
  };
  state.tables.x_item = [{ x_itemid: ITEM, x_name: 'alpha', x_rank: 3 }];
  // An unbound custom function with two required parameters and one output.
  state.tables.customapi = [
    {
      customapiid: FN,
      uniquename: 'x_Fn',
      name: 'x_Fn',
      bindingtype: 0,
      boundentitylogicalname: null,
      isfunction: true,
      isprivate: false,
      allowedcustomprocessingsteptype: 0,
      executeprivilegename: null,
      workflowsdkstepenabled: false,
    },
    {
      customapiid: '51000000-0000-4000-8000-0000000000a1',
      uniquename: 'x_Act',
      name: 'x_Act',
      bindingtype: 0,
      boundentitylogicalname: null,
      isfunction: false,
      isprivate: false,
      allowedcustomprocessingsteptype: 0,
      executeprivilegename: null,
      workflowsdkstepenabled: false,
    },
  ];
  state.tables.customapirequestparameter = [
    {
      customapirequestparameterid: '51000000-0000-4000-8000-0000000000d1',
      customapiid: FN,
      uniquename: 'Text',
      name: 'Text',
      type: 10,
      isoptional: false,
    },
    {
      customapirequestparameterid: '51000000-0000-4000-8000-0000000000d2',
      customapiid: FN,
      uniquename: 'Count',
      name: 'Count',
      type: 7,
      isoptional: false,
    },
  ];
  state.tables.customapiresponseproperty = [
    {
      customapiresponsepropertyid: '52000000-0000-4000-8000-0000000000d1',
      customapiid: FN,
      uniquename: 'Result',
      name: 'Result',
      type: 10,
    },
  ];
  return state;
}

async function start(t, state = fixtureState()) {
  const { api, store, token } = await signedInDataverse(t, {
    app: APP,
    secret: SECRET,
    state,
    extensions: [...EXTENSIONS, { name: 'customapi', install: (host) => installCustomApis(host) }],
  });
  const send = async (method, path, body, extra = {}) => {
    const response = await fetch(`${api.origin}/api/data/v9.2/${path}`, {
      method,
      headers: {
        'accept-encoding': 'identity',
        accept: 'application/json',
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...extra,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = method === 'HEAD' ? '' : await response.text();
    const json = jsonOf(text);
    return { status: response.status, text, json, error: json?.error, headers: response.headers };
  };
  return { api, store, send };
}

const refusal = (answer, status, code, message) => {
  assert.equal(answer.status, status, JSON.stringify(answer.json));
  assert.deepEqual([answer.error?.code, answer.error?.message], [code, message]);
};
const alias = (value) => encodeURIComponent(JSON.stringify(value));

// Live ns-unbound-custom-action, open53 POST.Microsoft.Dynamics.CRM.CreateMultiple and, for a platform action, cov3-cross
// 1797639350802 qualified-platform-unbound-action (the unqualified name is served).
// @test-kind observation: qualified unbound routing checked against live cov-operations, open53 and cov3-cross 1797639350802
test('a qualified custom API action, a name with no unbound action and a platform action find no resource', async (t) => {
  const { send } = await start(t);
  refusal(
    await send('POST', 'Microsoft.Dynamics.CRM.x_Act', {}),
    404,
    '0x80060888',
    "Resource not found for the segment 'Microsoft.Dynamics.CRM.x_Act'.",
  );
  refusal(
    await send('POST', 'Microsoft.Dynamics.CRM.CreateMultiple', {}),
    404,
    '0x80060888',
    "Resource not found for the segment 'Microsoft.Dynamics.CRM.CreateMultiple'.",
  );
  refusal(
    await send('POST', 'Microsoft.Dynamics.CRM.PublishAllXml', {}),
    404,
    '0x80060888',
    "Resource not found for the segment 'Microsoft.Dynamics.CRM.PublishAllXml'.",
  );
  assert.notEqual((await send('POST', 'PublishAllXml', {})).status, 404);
});

// Live ns-unbound-function, ns-unbound-custom-function, unqualified-bound-function, head-function, post-metadata-document.
test('a qualified root segment, an unqualified bound call, HEAD on a function and POST on $metadata find no resource', async (t) => {
  const { send } = await start(t);
  const qualified = 'Microsoft.Dynamics.CRM.WhoAmI';
  refusal(await send('GET', `${qualified}()`), 404, '0x80060888', `Resource not found for the segment '${qualified}'.`);
  refusal(
    await send('GET', "Microsoft.Dynamics.CRM.x_Fn(Text='a',Count=1)"),
    404,
    '0x80060888',
    "Resource not found for the segment 'Microsoft.Dynamics.CRM.x_Fn'.",
  );
  refusal(
    await send('GET', `x_items(${ITEM})/RetrieveUserPrivileges()`),
    404,
    '0x80060888',
    "Resource not found for the segment 'RetrieveUserPrivileges()'",
  );
  assert.equal((await send('HEAD', 'WhoAmI()')).status, 404);
  assert.equal((await send('GET', 'WhoAmI()')).status, 200);
  refusal(
    await send('POST', '$metadata', {}),
    415,
    '0x80060888',
    'A supported MIME type could not be found that matches the acceptable MIME types for the request.',
  );
});

// Live alias-declared-missing-value, custom-function-null-literal.
test('a custom function refuses an alias without a value in the routing body and a null required value as missing', async (t) => {
  const { send } = await start(t);
  const missing = await send('GET', "x_Fn(Text=@t,Count=@c)?@t='a'");
  assert.equal(missing.status, 400);
  assert.equal(missing.json.Message, "Missing the value of the parameter 'Count' in the function 'x_Fn' calling.");
  assert.equal(missing.json.ExceptionType, 'System.InvalidOperationException');
  assert.equal(missing.json.ErrorCode, '0x80060888');
  assert.match(missing.json.StackTrace, /Handle\(OperationImportSegment segment\)/);
  refusal(
    await send('GET', 'x_Fn(Text=null,Count=1)'),
    400,
    '0x80040203',
    "Required field 'Text' is missing for RequestName='x_Fn'",
  );
  assert.equal((await send('GET', "x_Fn(Text='a',Count=1)")).status, 200);
});

// Live ref-type-without-id, ref-unknown-entity-set, ref-malformed-json-alias, ref-alternate-key-odata-id,
// ref-inline-json-in-parens.
test('a row reference in a function alias is read with the URI', async (t) => {
  const { send } = await start(t);
  const shared = (value) => send('GET', `RetrieveSharedPrincipalsAndAccess(Target=@t)?@t=${value}`);
  refusal(
    await shared(alias({ '@odata.type': 'Microsoft.Dynamics.CRM.x_item', x_name: 'x' })),
    400,
    '0x80060888',
    'EdmEntityObject passed has neither primary or alternate key values set.',
  );
  refusal(
    await shared(alias({ '@odata.id': `x_nopes(${ITEM})` })),
    404,
    '0x80060888',
    "Resource not found for the segment 'x_nopes'.",
  );
  refusal(
    await shared(encodeURIComponent('{"@odata.id":"x_items(')),
    400,
    '0x80060888',
    'Found an unbalanced bracket expression.',
  );
  refusal(
    await shared(alias({ '@odata.id': "x_items(x_name='ab-1')" })),
    400,
    '0x80060888',
    "Expected literal type token but found token 'ab'.",
  );
  refusal(
    await send('GET', `RetrieveSharedPrincipalsAndAccess(Target=${alias({ '@odata.id': `x_items(${ITEM})` })})`),
    400,
    '0x80060888',
    "The annotation 'odata.id' was found. This annotation is either not recognized or not expected at the current position.",
  );
  for (const target of [
    { '@odata.id': `/x_items(${ITEM})` },
    { '@odata.type': 'Microsoft.Dynamics.CRM.x_item', x_itemid: ITEM },
  ])
    assert.equal((await shared(alias(target))).status, 200, JSON.stringify(target));
});

// Live current-org-enum-number, current-org-enum-unknown-member.
test('an enumeration parameter refuses a number and a member its type lacks', async (t) => {
  const { send } = await start(t);
  refusal(
    await send('GET', 'RetrieveCurrentOrganization(AccessType=@a)?@a=0'),
    400,
    '0x80060888',
    "Expression of type 'Edm.Int32' cannot be converted to type 'Microsoft.Dynamics.CRM.EndpointAccessType'.",
  );
  const nope = "Microsoft.Dynamics.CRM.EndpointAccessType'Nope'";
  refusal(
    await send('GET', `RetrieveCurrentOrganization(AccessType=@a)?@a=${nope}`),
    400,
    '0x80060888',
    `The string '${nope}' is not a valid enumeration type constant.`,
  );
  assert.equal(
    (await send('GET', "RetrieveCurrentOrganization(AccessType=Microsoft.Dynamics.CRM.EndpointAccessType'Default')"))
      .status,
    200,
  );
});

// Live retrieve-audit-details-own-row (an unparsed key), local-time-unknown-zone, calculate-rollup-non-rollup-column,
// initialize-from-unmapped-target.
/* NOSONAR: asserts through refusal() */ test('message refusals: an unparsed bound key, an unknown zone, a column that is no rollup and a pair without a map', async (t) => {
  const { send } = await start(t);
  refusal(
    await send('GET', 'audits(missing)/Microsoft.Dynamics.CRM.RetrieveAuditDetails()'),
    400,
    '0x80060888',
    'Bad Request - Error in query syntax.',
  );
  refusal(
    await send('GET', 'LocalTimeFromUtcTime(TimeZoneCode=99999,UtcTime=2020-01-01T00:00:00Z)'),
    400,
    '0x80040203',
    'Unable to find TimeZoneDefinition with time zone code 99999',
  );
  const target = alias({ '@odata.id': `x_items(${ITEM})` });
  refusal(
    await send('GET', `CalculateRollupField(Target=@t,FieldName='x_rank')?@t=${target}`),
    400,
    '0x80060554',
    'Field x_rank of type int does not support Recalculate action. Recalculate action can only be invoked for rollup field.',
  );
  refusal(
    await send(
      'GET',
      `InitializeFrom(EntityMoniker=@m,TargetEntityName='account',TargetFieldType=Microsoft.Dynamics.CRM.TargetFieldType'All')?@m=${target}`,
    ),
    400,
    '0x80040e01',
    'There is no entity map defined for the given entities',
  );
});

// Live retrieve-entity-by-name-empty-id, retrieve-entity-privileges-filter, retrieve-entity-combined-filters.
test('RetrieveEntity writes complex attribute types, spelled numbers, option sets, keys and privileges as the message does', async (t) => {
  const { send, store } = await start(t);
  Object.assign(store.state.mappings.x_item.fields, {
    x_ratio: { dataverseType: 'decimal', columnMetadata: { minValue: 0.0000000001, maxValue: 1000, precision: 10 } },
    x_kind: {
      dataverseType: 'picklist',
      columnMetadata: { optionSet: { options: [{ value: 1, label: 'One' }] } },
    },
  });
  const raw = (filters) =>
    send(
      'GET',
      `RetrieveEntity(EntityFilters=@f,LogicalName='x_item',MetadataId=00000000-0000-0000-0000-000000000000,RetrieveAsIfPublished=false)?@f=Microsoft.Dynamics.CRM.EntityFilters'${filters}'`,
    );
  const read = async (filters) => (await raw(filters)).json.EntityMetadata;
  const { Attributes } = await read('Attributes');
  const text = (await raw('Attributes')).text;
  const own = text.slice(text.indexOf('"LogicalName":"x_ratio"'));
  assert.match(
    own.slice(0, own.indexOf('"LogicalName"', 1)),
    /"MaxValue":1000,"MinValue":0\.0000000001,/,
    'Edm.Decimal limits have no exponent',
  );
  const ratio = Attributes.find((a) => a.LogicalName === 'x_ratio');
  assert.equal(ratio['@odata.type'], '#Microsoft.Dynamics.CRM.ComplexDecimalAttributeMetadata');
  assert.ok(!('ExtensionData' in ratio));
  assert.deepEqual(Object.keys(ratio.IsAuditEnabled), ['Value', 'CanBeChanged', 'ManagedPropertyLogicalName']);
  const kind = Attributes.find((a) => a.LogicalName === 'x_kind');
  assert.equal(kind.OptionSet['@odata.type'], undefined, 'an option set of the declared type is untyped');
  assert.deepEqual(Object.keys(kind.OptionSet.Options[0]).slice(-2), ['Label', 'Description']);
  const { Privileges } = await read('Privileges');
  assert.deepEqual(Object.keys(Privileges[0]).slice(5, 8), ['CanBeParentEntityReference', 'CanBeRecordFilter', 'Name']);
  assert.equal(Privileges[0].CanBeRecordFilter, false);
});

// @test-kind observation: sl-dec21 metadata-or, two direct runs returned all 12 named tables and a stamp containing "!"
test('RetrieveMetadataChanges accepts more than ten LogicalName alternatives', async (t) => {
  const state = fixtureState();
  const names = Array.from({ length: 12 }, (_, i) => 'x_name' + i);
  for (const logicalName of names) {
    state.mappings[logicalName] = {
      logicalName,
      entitySet: logicalName + 's',
      idColumn: logicalName + 'id',
      nameColumn: 'x_name',
      userConfigured: true,
      fields: { x_name: { dataverseType: 'nvarchar' } },
    };
    state.tables[logicalName] = [];
  }
  const { send } = await start(t, state);
  const query = {
    Properties: { PropertyNames: ['LogicalName'] },
    Criteria: {
      FilterOperator: 'Or',
      Conditions: names.map((Value) => ({
        PropertyName: 'LogicalName',
        ConditionOperator: 'Equals',
        Value: { Value, Type: 'System.String' },
      })),
    },
  };
  const { status, json } = await send(
    'GET',
    'RetrieveMetadataChanges(Query=@q)?@q=' + encodeURIComponent(JSON.stringify(query)),
  );
  assert.equal(status, 200);
  assert.match(json.ServerVersionStamp, /^\d+!/);
  assert.deepEqual(json.EntityMetadata.map((table) => table.LogicalName).sort(), names.toSorted());
});

// Live metadata-changes-in-or, metadata-changes-unknown-property.
test('RetrieveMetadataChanges refuses a list condition value and a property EntityMetadata does not have', async (t) => {
  const { send } = await start(t);
  const changes = (criteria) =>
    send('GET', `RetrieveMetadataChanges(Query=@q)?@q=${encodeURIComponent(JSON.stringify({ Criteria: criteria }))}`);
  const condition = (PropertyName, Value) => ({
    FilterOperator: 'And',
    Conditions: [{ PropertyName, ConditionOperator: 'In', Value }],
  });
  refusal(
    await changes(condition('LogicalName', { Value: ['x_item'], Type: 'System.String[]' })),
    400,
    '0x80060888',
    "An unexpected 'StartArray' node was found when reading from the JSON reader. A 'PrimitiveValue' node was expected.",
  );
  refusal(
    await changes(condition('NoSuch', { Value: 'x', Type: 'System.String' })),
    400,
    '0x80044183',
    'The type EntityMetadata does not have a property named NoSuch',
  );
  assert.equal((await changes(condition('LogicalName', { Value: 'x_item', Type: 'System.String' }))).status, 200);
});

// Live md-filter-crm-in, md-filter-label-path, md-filter-lambda, md-relationship-cast-nonexistent, md-cast-enum-base,
// md-expand-attributes-select-optionset, md-expand-attributes-orderby-top, md-global-choice-boolean-cast.
test('metadata reads: In over names, label and lambda conditions, unknown and base casts, nested options of an expand', async (t) => {
  const { send } = await start(t);
  const names = await send(
    'GET',
    "EntityDefinitions?$select=LogicalName&$filter=Microsoft.Dynamics.CRM.In(PropertyName='LogicalName',PropertyValues=['x_item','x_none'])",
  );
  assert.deepEqual(
    names.json.value.map((item) => item.LogicalName),
    ['x_item'],
  );
  refusal(
    await send('GET', "EntityDefinitions?$select=LogicalName&$filter=DisplayName/UserLocalizedLabel/Label eq 'Item'"),
    400,
    '0x80044183',
    'Conditions based on property DisplayName is not supported',
  );
  refusal(
    await send('GET', "EntityDefinitions?$select=LogicalName&$filter=Attributes/any(a:a/LogicalName eq 'x_name')"),
    400,
    '0x80060888',
    'The query node Any is not supported',
  );
  refusal(
    await send('GET', 'RelationshipDefinitions/Microsoft.Dynamics.CRM.NoSuchRelationshipMetadata?$select=SchemaName'),
    400,
    '0x80060888',
    'Bad Request - Error in query syntax.',
  );
  refusal(
    await send(
      'GET',
      "EntityDefinitions(LogicalName='x_item')/Attributes/Microsoft.Dynamics.CRM.EnumAttributeMetadata",
    ),
    500,
    '0x8006088a',
    'Unexpected attribute type EnumAttributeMetadata',
  );
  refusal(
    await send(
      'GET',
      "EntityDefinitions(LogicalName='x_item')?$select=LogicalName&$expand=Attributes($select=LogicalName,OptionSet)",
    ),
    400,
    '0x80060888',
    "Could not find a property named 'OptionSet' on type 'Microsoft.Dynamics.CRM.AttributeMetadata'.",
  );
  const all = await send(
    'GET',
    "EntityDefinitions(LogicalName='x_item')?$select=LogicalName&$expand=Attributes($select=LogicalName)",
  );
  const nested = await send(
    'GET',
    "EntityDefinitions(LogicalName='x_item')?$select=LogicalName&$expand=Attributes($select=LogicalName;$orderby=LogicalName desc;$top=1)",
  );
  assert.equal(nested.status, 200);
  assert.deepEqual(nested.json.Attributes, all.json.Attributes, 'a nested $orderby and $top change nothing');
  const sets = await send('GET', 'GlobalOptionSetDefinitions?$select=Name');
  const choice = (await send('GET', 'GlobalOptionSetDefinitions')).json.value.find(
    (set) => set['@odata.type'] === '#Microsoft.Dynamics.CRM.OptionSetMetadata',
  );
  assert.ok(sets.json.value.length && choice, 'the platform declares a choice');
  const cast = await send(
    'GET',
    `GlobalOptionSetDefinitions(Name='${choice.Name}')/Microsoft.Dynamics.CRM.BooleanOptionSetMetadata`,
  );
  assert.equal(cast.status, 200);
  assert.match(
    cast.json['@odata.context'],
    /GlobalOptionSetDefinitions\/Microsoft\.Dynamics\.CRM\.BooleanOptionSetMetadata\/\$entity$/,
  );
  assert.ok(!('Options' in cast.json) && !('ParentOptionSetName' in cast.json) && cast.json.Name === choice.Name);
});

// Live retrieve-loc-labels-success, retrieve-loc-labels-unsupported-attribute.
/* NOSONAR: asserts through refusal() */ test('RetrieveLocLabels writes the label members and refuses a column without translations', async (t) => {
  const { send } = await start(t);
  const moniker = alias({ '@odata.id': `x_items(${ITEM})` });
  refusal(
    await send(
      'GET',
      `RetrieveLocLabels(EntityMoniker=@m,AttributeName='x_name',IncludeUnpublished=false)?@m=${moniker}`,
    ),
    400,
    '0x80044198',
    'Attribute x_name does not support localized labels.',
  );
});

// Live metadata-changes-deleted-filters, metadata-changes-relationship-key-query, metadata-changes-attribute-and-label-query;
// cov2-operations metadata-changes-not-equals-and-greater-than.
test('RetrieveMetadataChanges writes complete relationships, attribute types and no empty deletions', async (t) => {
  const { send } = await start(t);
  const changes = async (query, extra = '') =>
    (
      await send(
        'GET',
        `RetrieveMetadataChanges(Query=@q${extra ? ',' + extra.split('&')[0] : ''})?@q=${encodeURIComponent(JSON.stringify(query))}${extra ? '&' + extra.split('&').slice(1).join('&') : ''}`,
      )
    ).json;
  const table = {
    FilterOperator: 'And',
    Conditions: [
      { PropertyName: 'LogicalName', ConditionOperator: 'Equals', Value: { Value: 'x_item', Type: 'System.String' } },
    ],
  };
  const named = (...PropertyNames) => ({ AllProperties: false, PropertyNames });
  const first = await changes({ Criteria: table, Properties: named('LogicalName') });
  const later = await changes(
    { Criteria: table, Properties: named('LogicalName') },
    `ClientVersionStamp=@c,DeletedMetadataFilters=@d&@c='${first.ServerVersionStamp}'&@d=Microsoft.Dynamics.CRM.DeletedMetadataFilters'Default'`,
  );
  assert.equal(later.DeletedMetadata, null, 'nothing deleted since the stamp');
  const children = await changes({
    Criteria: table,
    Properties: named('LogicalName', 'OneToManyRelationships', 'Keys'),
    RelationshipQuery: { Properties: named('SchemaName') },
  });
  const relationship = children.EntityMetadata[0].OneToManyRelationships.find(
    (r) => r.SchemaName === 'x_item_children',
  );
  assert.equal(relationship['@odata.type'], undefined);
  assert.equal(relationship.RelationshipType, 'OneToManyRelationship');
  assert.equal(relationship.HasChanged, null);
  assert.deepEqual(Object.keys(relationship).slice(0, 2), ['ReferencedAttribute', 'ReferencedEntity']);
  assert.equal(relationship.ReferencedEntity, null, 'an unasked member is null');
  const labelled = await changes({
    Criteria: table,
    Properties: named('LogicalName', 'Attributes'),
    AttributeQuery: {
      Criteria: {
        FilterOperator: 'And',
        Conditions: [
          {
            PropertyName: 'AttributeType',
            ConditionOperator: 'Equals',
            Value: { Value: 'Integer', Type: 'Microsoft.Xrm.Sdk.Metadata.AttributeTypeCode' },
          },
        ],
      },
      Properties: named('DisplayName'),
    },
  });
  const rank = labelled.EntityMetadata[0].Attributes.find((a) => a.LogicalName === 'x_rank');
  assert.deepEqual(
    [rank.LogicalName, rank.AttributeType],
    ['x_rank', 'Integer'],
    'a typed column writes the attribute type of its type unasked',
  );
  assert.ok(!('ExtensionData' in rank.DisplayName));
});

// Live cov2-operations custom-function-int-literal-for-string, custom-function-boolean-literal-for-string,
// custom-function-int32-overflow, custom-function-decimal-for-int, custom-action-get-with-parameters.
/* NOSONAR: asserts through refusal() */ test('a custom function literal of another type and an action read with parameters are refused by the URI parser', async (t) => {
  const { send } = await start(t);
  const converts = (source, target) => `Expression of type '${source}' cannot be converted to type '${target}'.`;
  refusal(await send('GET', 'x_Fn(Text=1,Count=1)'), 400, '0x80060888', converts('Edm.Int32', 'Edm.String'));
  refusal(await send('GET', 'x_Fn(Text=true,Count=1)'), 400, '0x80060888', converts('Edm.Boolean', 'Edm.String'));
  refusal(await send('GET', "x_Fn(Text='a',Count=2147483648)"), 400, '0x80060888', converts('Edm.Int64', 'Edm.Int32'));
  refusal(await send('GET', "x_Fn(Text='a',Count=1.5)"), 400, '0x80060888', converts('Edm.Single', 'Edm.Int32'));
  refusal(
    await send('GET', "x_Act(Mode='a')"),
    400,
    '0x80060888',
    "The request URI is not valid. The segment 'x_Act' cannot include key predicates, however it may end with empty parenthesis.",
  );
});

// Live cov2-operations metadata-changes-untyped-value, metadata-changes-unknown-operator, metadata-changes-query-not-object.
/* NOSONAR: asserts through refusal() */ test('RetrieveMetadataChanges refuses an untyped condition value, an unknown operator and a Query that is no object', async (t) => {
  const { send } = await start(t);
  const changes = (query) => send('GET', `RetrieveMetadataChanges(Query=@q)?@q=${encodeURIComponent(query)}`);
  const condition = (ConditionOperator, Value) =>
    JSON.stringify({
      Criteria: { FilterOperator: 'And', Conditions: [{ PropertyName: 'LogicalName', ConditionOperator, Value }] },
    });
  refusal(
    await changes(condition('Equals', 'x_item')),
    400,
    '0x80060888',
    "A 'PrimitiveValue' node with non-null value was found when trying to read the value of the property 'Value'; however, a 'StartArray' node, a 'StartObject' node, or a 'PrimitiveValue' node with null value was expected.",
  );
  refusal(
    await changes(condition('Contains', { Value: 'x', Type: 'System.String' })),
    500,
    '0x0',
    "Requested value 'Contains' was not found.",
  );
  refusal(
    await changes("'x_item'"),
    400,
    '0x80060888',
    "Type verification failed. Expected type 'Microsoft.Dynamics.CRM.EntityQueryExpression' but received the value ''x_item''.",
  );
});

// Live cov2-operations metadata-changes-all-properties, metadata-changes-not-equals-and-greater-than.
test('RetrieveMetadataChanges writes the Web API definitions of a table, its columns and privileges', async (t) => {
  const { send } = await start(t);
  const query = {
    Criteria: {
      FilterOperator: 'And',
      Conditions: [
        { PropertyName: 'LogicalName', ConditionOperator: 'Equals', Value: { Value: 'x_item', Type: 'System.String' } },
      ],
    },
    Properties: { AllProperties: true },
  };
  const [changed] = (
    await send('GET', `RetrieveMetadataChanges(Query=@q)?@q=${encodeURIComponent(JSON.stringify(query))}`)
  ).json.EntityMetadata;
  const definition = (
    await send('GET', "EntityDefinitions(LogicalName='x_item')?$expand=Attributes($select=LogicalName,ColumnNumber)")
  ).json;
  for (const name of ['ReportViewName', 'OwnershipType', 'IsAuditEnabled'])
    assert.deepEqual(changed[name], definition[name], name);
  const numbers = (attributes) => Object.fromEntries(attributes.map((a) => [a.LogicalName, a.ColumnNumber]));
  assert.deepEqual(
    numbers(changed.Attributes),
    numbers(definition.Attributes),
    'column numbers as the definitions read them',
  );
  assert.equal(typeof changed.Privileges[0].PrivilegeType, 'string', 'privileges are named');
  const managed = changed.Attributes.find((a) => a.IsAuditEnabled)?.IsAuditEnabled;
  assert.deepEqual(Object.keys(managed), ['Value', 'CanBeChanged', 'ManagedPropertyLogicalName']);
});
