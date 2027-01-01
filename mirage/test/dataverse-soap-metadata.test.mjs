// @test-kind contract: Paqvilo's own SOAP metadata messages over the Dataverse emulation, with invented schemas and fixture organisations
// Dataverse SOAP metadata messages: DataContract XML in xrm/2011/Metadata, parsed back with the SOAP codec.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataError } from '../lib/data-error.mjs';
import { metadataRequests } from '../lib/dataverse-soap-metadata.mjs';
import { NS, envelope, parseXml } from '../lib/dataverse-soap-xml.mjs';

const METADATA_NS = 'http://schemas.microsoft.com/xrm/2011/Metadata';
const ORG = 'aaaaaaaa-0000-4000-8000-0000000000aa';
const text = (value) => ({ type: 'string', value });

const mappings = {
  invented_widget: {
    logicalName: 'invented_widget',
    entitySet: 'invented_widgets',
    idColumn: 'invented_widgetid',
    nameColumn: 'invented_name',
    fields: {
      invented_name: { dataverseType: 'text' },
      invented_qty: { dataverseType: 'int' },
      invented_ownerid: {
        dataverseType: 'lookup',
        targets: ['invented_owner'],
        label: 'Owner',
        schemaName: 'invented_OwnerId',
      },
    },
    relationships: {
      invented_ownerid: {
        entity: 'invented_owner',
        from: 'invented_ownerid',
        to: 'invented_ownerid',
        many: false,
        partner: 'invented_owner_widget',
        schemaName: 'invented_owner_widget',
        cascade: { Assign: 'NoCascade', Delete: 'RemoveLink' },
        isManaged: false,
        isCustomizable: true,
      },
    },
  },
  invented_owner: {
    logicalName: 'invented_owner',
    entitySet: 'invented_owners',
    idColumn: 'invented_ownerid',
    nameColumn: 'invented_name',
    fields: { invented_name: { dataverseType: 'text' } },
    relationships: {
      invented_owner_widget: {
        entity: 'invented_widget',
        from: 'invented_ownerid',
        to: 'invented_ownerid',
        many: true,
        partner: 'invented_ownerid',
        schemaName: 'invented_owner_widget',
        cascade: { Assign: 'NoCascade', Delete: 'RemoveLink' },
        isManaged: false,
        isCustomizable: true,
      },
    },
  },
};

const api = { settings: { organizationId: ORG }, schema: null, store: { state: { mappings } } };
const handlers = metadataRequests(api);
const run = (name, entries) =>
  handlers.get(name) ? handlers.get(name)(new Map(entries)) : assert.fail(`no handler ${name}`);

// Parses the result's raw key/value pairs and returns the b:value element for the key.
function valueOf(result, key) {
  const raw = result.results.get(key).rawValueXml;
  const root = parseXml(
    envelope(
      `<svc:ExecuteResponse><svc:ExecuteResult><a:Results>${raw}</a:Results></svc:ExecuteResult></svc:ExecuteResponse>`,
    ),
  );
  const results = root.children[0].children[0].children[0].children[0];
  return results.children[0].children.find((node) => node.ns === NS.b && node.name === 'value');
}
const child = (node, name) => node.children.find((c) => c.name === name);
const names = (node) => node.children.map((c) => c.name);
const textOfChild = (node, name) => child(node, name)?.text;
const typeOfNode = (node) => node.attrs.find((a) => a.name === 'type')?.value;

test('entity key AsyncJob is a SOAP EntityReference while its Web API value is a GUID', () => {
  const state = { mappings: structuredClone(mappings) };
  state.mappings.invented_widget.alternateKeys = [
    { name: 'invented_name_key', attributes: ['invented_name'], asyncJob: 'aaaaaaaa-bbbb-4000-8000-000000000001' },
  ];
  const handler = metadataRequests({ ...api, store: { state } }).get('RetrieveEntity');
  const value = valueOf(
    handler(
      new Map([
        ['LogicalName', text('invented_widget')],
        ['EntityFilters', 2],
      ]),
    ),
    'EntityMetadata',
  );
  const job = child(child(value, 'Keys').children[0], 'AsyncJob');
  assert.equal(typeOfNode(job), 'a:EntityReference');
  assert.equal(textOfChild(job, 'Id'), 'aaaaaaaa-bbbb-4000-8000-000000000001');
  assert.equal(textOfChild(job, 'LogicalName'), 'asyncoperation');
  assert.equal(job.text, '');
});

test('the seven metadata requests are registered by request name', () => {
  assert.deepEqual([...handlers.keys()].filter((name) => name.startsWith('Retrieve')).sort(), [
    'RetrieveAllEntities',
    'RetrieveAllOptionSets',
    'RetrieveAttribute',
    'RetrieveEntity',
    'RetrieveMetadataChanges',
    'RetrieveOptionSet',
    'RetrieveRelationship',
  ]);
  for (const name of [
    'CreateEntity',
    'UpdateEntity',
    'DeleteEntity',
    'CreateAttribute',
    'UpdateAttribute',
    'DeleteAttribute',
    'CreateOneToMany',
    'CreateManyToMany',
    'UpdateRelationship',
    'DeleteRelationship',
    'CreateOptionSet',
    'UpdateOptionSet',
    'DeleteOptionSet',
    'CreateEntityKey',
    'DeleteEntityKey',
  ]) {
    assert.ok(handlers.has(name), name);
  }
});

test('RetrieveEntity emits EntityMetadata in the metadata namespace, base members first', () => {
  const value = valueOf(
    run('RetrieveEntity', [
      ['LogicalName', text('invented_widget')],
      ['EntityFilters', 15],
    ]),
    'EntityMetadata',
  );
  assert.equal(typeOfNode(value), 'm:EntityMetadata');
  assert.equal(value.scope.get('m'), METADATA_NS);
  assert.ok(
    value.children.every((c) => c.ns === METADATA_NS),
    'every member is in xrm/2011/Metadata',
  );
  assert.deepEqual(names(value).slice(0, 2), ['MetadataId', 'HasChanged']);
  const n = names(value);
  assert.ok(
    n.indexOf('LogicalName') < n.indexOf('SchemaName') && n.indexOf('SchemaName') < n.indexOf('EntitySetName'),
    'Order-72 EntitySetName follows the unordered members',
  );
  assert.ok(
    child(value, 'DisplayName').children.every((c) => c.ns === NS.a),
    'Label members are in xrm/2011/Contracts',
  );
  assert.equal(textOfChild(value, 'LogicalName'), 'invented_widget');
  assert.equal(textOfChild(value, 'EntitySetName'), 'invented_widgets');
  assert.equal(textOfChild(value, 'PrimaryIdAttribute'), 'invented_widgetid');
});

test('EntityFilters bits choose the collections: Entity alone omits Attributes, Attributes omits Privileges', () => {
  const entityOnly = names(
    valueOf(
      run('RetrieveEntity', [
        ['LogicalName', text('invented_widget')],
        ['EntityFilters', 1],
      ]),
      'EntityMetadata',
    ),
  );
  assert.ok(!entityOnly.includes('Attributes'));
  const withAttributes = names(
    valueOf(
      run('RetrieveEntity', [
        ['LogicalName', text('invented_widget')],
        ['EntityFilters', 2],
      ]),
      'EntityMetadata',
    ),
  );
  assert.ok(withAttributes.includes('Attributes'));
  assert.ok(!withAttributes.includes('Privileges'));
});

test('Attributes items are AttributeMetadata with xsi:type, base members first, LogicalName before SchemaName', () => {
  const value = valueOf(
    run('RetrieveEntity', [
      ['LogicalName', text('invented_widget')],
      ['EntityFilters', 2],
    ]),
    'EntityMetadata',
  );
  const attributes = child(value, 'Attributes');
  assert.ok(
    ['invented_widgetid', 'invented_name', 'invented_qty', 'invented_ownerid'].every((name) =>
      attributes.children.some((item) => textOfChild(item, 'LogicalName') === name),
    ),
  );
  for (const item of attributes.children) {
    assert.equal(item.name, 'AttributeMetadata');
    assert.equal(item.ns, METADATA_NS);
    assert.deepEqual(names(item).slice(0, 2), ['MetadataId', 'HasChanged']);
    const order = names(item);
    assert.ok(order.indexOf('LogicalName') >= 0 && order.indexOf('LogicalName') < order.indexOf('SchemaName'));
    assert.ok(order.indexOf('SchemaName') < order.indexOf('AttributeTypeName'));
  }
  const lookup = attributes.children.find((item) => textOfChild(item, 'LogicalName') === 'invented_ownerid');
  assert.equal(typeOfNode(lookup), 'm:LookupAttributeMetadata');
});

test('RetrieveAttribute returns the typed AttributeMetadata of one column', () => {
  const value = valueOf(
    run('RetrieveAttribute', [
      ['EntityLogicalName', text('invented_widget')],
      ['LogicalName', text('invented_qty')],
    ]),
    'AttributeMetadata',
  );
  assert.equal(typeOfNode(value), 'm:IntegerAttributeMetadata');
  assert.equal(textOfChild(value, 'LogicalName'), 'invented_qty');
  assert.deepEqual(names(value).slice(0, 2), ['MetadataId', 'HasChanged']);
});

test('a ManagedProperty<T> member is written as its Value, CanBeChanged and ManagedPropertyLogicalName group, never as plain text', () => {
  // The SDK reads IsValidForAdvancedFind as BooleanManagedProperty; a bare <IsValidForAdvancedFind>false</...> is a DataContract error.
  const primary = valueOf(
    run('RetrieveAttribute', [
      ['EntityLogicalName', text('invented_widget')],
      ['LogicalName', text('invented_widgetid')],
    ]),
    'AttributeMetadata',
  );
  const advanced = child(primary, 'IsValidForAdvancedFind');
  assert.deepEqual(names(advanced), ['CanBeChanged', 'ManagedPropertyLogicalName', 'Value']);
  assert.equal(textOfChild(advanced, 'Value'), 'false');
  assert.equal(textOfChild(advanced, 'ManagedPropertyLogicalName'), 'canmodifysearchsettings');
  const qty = valueOf(
    run('RetrieveAttribute', [
      ['EntityLogicalName', text('invented_widget')],
      ['LogicalName', text('invented_qty')],
    ]),
    'AttributeMetadata',
  );
  assert.equal(textOfChild(child(qty, 'IsValidForAdvancedFind'), 'Value'), 'true');
  assert.equal(textOfChild(child(qty, 'IsCustomizable'), 'ManagedPropertyLogicalName'), 'iscustomizable');
});

test('an enum member is written as its DataContract name, not its number (PrivilegeType)', () => {
  const value = valueOf(
    run('RetrieveEntity', [
      ['LogicalName', text('invented_widget')],
      ['EntityFilters', 4],
    ]),
    'EntityMetadata',
  );
  // The invented table declares no ownership, so it has the six organization-owned rights.
  assert.deepEqual(
    child(value, 'Privileges').children.map((privilege) => textOfChild(privilege, 'PrivilegeType')),
    ['Create', 'Read', 'Write', 'Delete', 'Append', 'AppendTo'],
  );
});

// RetrieveAllEntitiesResponse.EntityMetadata casts its result to EntityMetadata[], so the value is the metadata array
// (ArrayOfEntityMetadata, items in xrm/2011/Metadata); an EntityMetadataCollection fails that cast.
test('RetrieveAllEntities returns an EntityMetadata array of both invented tables in the metadata namespace', () => {
  const value = valueOf(run('RetrieveAllEntities', [['EntityFilters', 1]]), 'EntityMetadata');
  assert.equal(typeOfNode(value), 'm:ArrayOfEntityMetadata');
  const logical = value.children.map((item) => textOfChild(item, 'LogicalName'));
  assert.deepEqual(logical.sort(), ['invented_owner', 'invented_widget']);
  assert.ok(value.children.every((item) => item.name === 'EntityMetadata' && item.ns === METADATA_NS));
});

test('RetrieveAllEntities reads relationships once and validates filters only for a nonempty catalogue', () => {
  let reads = 0;
  const schema = {
    get relationships() {
      reads++;
      return {};
    },
  };
  const all = metadataRequests({ ...api, schema }).get('RetrieveAllEntities');
  const filters = new Map([['EntityFilters', text('Relationships')]]);
  const [owner, widget] = valueOf(all(filters), 'EntityMetadata').children;
  assert.equal(reads, 1);
  assert.equal(textOfChild(child(owner, 'OneToManyRelationships').children[0], 'SchemaName'), 'invented_owner_widget');
  assert.equal(textOfChild(child(widget, 'ManyToOneRelationships').children[0], 'SchemaName'), 'invented_owner_widget');
  const invalid = new Map([['EntityFilters', text('UnknownFilter')]]);
  assert.throws(() => all(invalid), {
    status: 400,
    code: 'UnsupportedQuery',
    message: "Unknown EntityFilters value 'UnknownFilter'.",
  });
  const empty = metadataRequests({ ...api, store: { state: { mappings: {} } } }).get('RetrieveAllEntities');
  assert.deepEqual(valueOf(empty(invalid), 'EntityMetadata').children, []);
  assert.equal(reads, 1);
});

test('RetrieveRelationship returns the one-to-many relationship by SchemaName, typed', () => {
  const value = valueOf(run('RetrieveRelationship', [['Name', text('invented_owner_widget')]]), 'RelationshipMetadata');
  assert.equal(typeOfNode(value), 'm:OneToManyRelationshipMetadata');
  assert.deepEqual(names(value).slice(0, 2), ['MetadataId', 'HasChanged']);
  assert.equal(textOfChild(value, 'SchemaName'), 'invented_owner_widget');
  const order = names(value);
  assert.ok(order.indexOf('SecurityTypes') >= 0 && order.indexOf('SecurityTypes') < order.indexOf('RelationshipType'));
  assert.deepEqual(names(child(value, 'CascadeConfiguration')), [
    'Archive',
    'Assign',
    'Delete',
    'Merge',
    'Reparent',
    'Share',
    'Unshare',
    'RollupView',
  ]);
});

test('RetrieveRelationship writes the RelationshipMetadataBase members: SecurityTypes by name, IsCustomizable as a managed property', () => {
  const value = valueOf(run('RetrieveRelationship', [['Name', text('invented_owner_widget')]]), 'RelationshipMetadata');
  assert.equal(textOfChild(value, 'SecurityTypes'), 'None');
  assert.equal(textOfChild(value, 'RelationshipType'), 'OneToManyRelationship');
  assert.equal(textOfChild(value, 'IsCustomRelationship'), 'true', 'the referencing column carries a table prefix');
  assert.deepEqual(names(child(value, 'IsCustomizable')), ['CanBeChanged', 'ManagedPropertyLogicalName', 'Value']);
  assert.equal(textOfChild(child(value, 'IsCustomizable'), 'ManagedPropertyLogicalName'), 'iscustomizable');
  assert.equal(
    textOfChild(value, 'IsValidForAdvancedFind'),
    'true',
    'a plain bool? on RelationshipMetadataBase (Learn), not a managed property',
  );
  assert.equal(textOfChild(value, 'RelationshipBehavior'), '0');
  assert.equal(
    typeOfNode(child(value, 'AssociatedMenuConfiguration')),
    undefined,
    'a nested member without @odata.type is written untyped',
  );
});

test('a condition operator is read by its MetadataConditionOperator number: 0 Equals, 4 GreaterThan, 5 LessThan', () => {
  const select = (operator, value) =>
    entityNamesOf(
      run('RetrieveMetadataChanges', [
        [
          'Query',
          queryParameter(
            `<m:Criteria><m:FilterOperator>And</m:FilterOperator><m:Conditions>${stringCondition('LogicalName', operator, value)}</m:Conditions></m:Criteria>`,
          ),
        ],
      ]),
    );
  assert.deepEqual(select('0', 'invented_owner'), ['invented_owner']);
  assert.deepEqual(select('Equals', 'invented_owner'), ['invented_owner']);
  assert.deepEqual(select('4', 'invented_owner'), ['invented_widget']);
  assert.deepEqual(select('5', 'invented_widget'), ['invented_owner']);
});

test('unknown names fail with NotFound so the fault carries the platform code', () => {
  assert.throws(
    () => run('RetrieveEntity', [['LogicalName', text('invented_missing')]]),
    (error) => error instanceof DataError && error.code === 'NotFound',
  );
  assert.throws(
    () => run('RetrieveOptionSet', [['Name', text('invented_missing_set')]]),
    (error) => error.code === 'NotFound',
  );
});

// A typed EntityQueryExpression parameter, as the SDK sends it (xsi:type on the parameter value, so the decoder keeps the node).
const QUERY_NS =
  'xmlns:m="http://schemas.microsoft.com/xrm/2011/Metadata" xmlns:c="http://www.w3.org/2001/XMLSchema" xmlns:i="http://www.w3.org/2001/XMLSchema-instance"';
const queryParameter = (body) => ({
  type: 'Raw',
  node: parseXml(`<m:EntityQueryExpression ${QUERY_NS}>${body}</m:EntityQueryExpression>`),
});
const stringCondition = (name, operator, value) =>
  `<m:MetadataConditionExpression><m:ConditionOperator>${operator}</m:ConditionOperator>` +
  `<m:PropertyName>${name}</m:PropertyName><m:Value i:type="c:string">${value}</m:Value></m:MetadataConditionExpression>`;
const entityNamesOf = (result) =>
  valueOf(result, 'EntityMetadata')
    .children.map((e) => textOfChild(e, 'LogicalName'))
    .sort();

// @test-kind compatibility: Plugin Registration reads attribute names through the SDK's non-nullable managed property enum.
test('RetrieveMetadataChanges omits a missing ValueAttributeTypeCode on projected managed properties', () => {
  const sample = { idColumn: 'sampleid', fields: { iscustomizable: { dataverseType: 'managedproperty' } } };
  const read = metadataRequests({ ...api, store: { state: { mappings: { sample } } } }).get('RetrieveMetadataChanges');
  const query = queryParameter(
    '<m:Properties><m:AllProperties>false</m:AllProperties><m:PropertyNames>' +
      '<c:string>LogicalName</c:string><c:string>Attributes</c:string></m:PropertyNames></m:Properties>' +
      '<m:AttributeQuery><m:Properties><m:AllProperties>false</m:AllProperties>' +
      '<m:PropertyNames><c:string>LogicalName</c:string></m:PropertyNames></m:Properties></m:AttributeQuery>',
  );
  const entity = valueOf(read(new Map([['Query', query]])), 'EntityMetadata').children[0];
  const managed = child(entity, 'Attributes').children.find(
    (item) => textOfChild(item, 'LogicalName') === 'iscustomizable',
  );
  assert.equal(typeOfNode(managed), 'm:ManagedPropertyAttributeMetadata');
  assert.equal(child(managed, 'ValueAttributeTypeCode'), undefined);
});

// @test-kind compatibility: original SDK tools load columns lazily only when a projected table has no Attributes member.
test('RetrieveMetadataChanges distinguishes unrequested collections from requested empty results', () => {
  const project = (properties, children = '') => {
    const query = queryParameter(
      '<m:Properties><m:AllProperties>false</m:AllProperties><m:PropertyNames>' +
        properties.map((name) => `<c:string>${name}</c:string>`).join('') +
        '</m:PropertyNames></m:Properties>' +
        children,
    );
    return valueOf(run('RetrieveMetadataChanges', [['Query', query]]), 'EntityMetadata').children.find(
      (entity) => textOfChild(entity, 'LogicalName') === 'invented_widget',
    );
  };
  const summary = project(['LogicalName']);
  for (const name of ['Attributes', 'Keys', 'Privileges', 'ManyToOneRelationships'])
    assert.equal(child(summary, name), undefined, name);
  const selected = ['LogicalName', 'Attributes'];
  assert.ok(
    child(project(selected), 'Attributes').children.some(
      (column) => textOfChild(column, 'LogicalName') === 'invented_name',
    ),
  );
  const filtered = project(
    selected,
    '<m:AttributeQuery><m:Criteria><m:Conditions>' +
      stringCondition('LogicalName', 'Equals', 'invented_missing') +
      '</m:Conditions></m:Criteria></m:AttributeQuery>',
  );
  assert.deepEqual(child(filtered, 'Attributes').children, []);
});

// @test-kind compatibility: SQL 4 CDS completes a typed column using projected attributes and relationships from the SDK.
test('RetrieveMetadataChanges omits unselected non-nullable relationship types while keeping the requested columns', () => {
  const properties = (...selected) =>
    '<m:Properties><m:AllProperties>false</m:AllProperties><m:PropertyNames>' +
    selected.map((name) => `<c:string>${name}</c:string>`).join('') +
    '</m:PropertyNames></m:Properties>';
  const query = queryParameter(
    properties('LogicalName', 'Attributes', 'ManyToOneRelationships') +
      '<m:Criteria><m:Conditions>' +
      stringCondition('LogicalName', 'Equals', 'invented_widget') +
      '</m:Conditions></m:Criteria>' +
      `<m:AttributeQuery>${properties('LogicalName', 'AttributeType', 'IsValidForRead')}</m:AttributeQuery>` +
      `<m:RelationshipQuery>${properties('ReferencedEntity', 'ReferencingAttribute')}</m:RelationshipQuery>`,
  );
  const [widget] = valueOf(run('RetrieveMetadataChanges', [['Query', query]]), 'EntityMetadata').children;
  const quantity = child(widget, 'Attributes').children.find(
    (item) => textOfChild(item, 'LogicalName') === 'invented_qty',
  );
  assert.equal(typeOfNode(quantity), 'm:IntegerAttributeMetadata');
  assert.equal(textOfChild(quantity, 'AttributeType'), 'Integer');
  assert.equal(textOfChild(quantity, 'IsValidForRead'), 'true');
  const owner = child(widget, 'ManyToOneRelationships').children.find(
    (item) => textOfChild(item, 'ReferencingAttribute') === 'invented_ownerid',
  );
  assert.equal(textOfChild(owner, 'ReferencedEntity'), 'invented_owner');
  assert.equal(child(owner, 'RelationshipType'), undefined);
});

test('RetrieveMetadataChanges without a Query, or with a nil one, is a full read of every table', () => {
  assert.deepEqual(entityNamesOf(run('RetrieveMetadataChanges', [])), ['invented_owner', 'invented_widget']);
  assert.deepEqual(entityNamesOf(run('RetrieveMetadataChanges', [['Query', null]])), [
    'invented_owner',
    'invented_widget',
  ]);
});

test('RetrieveMetadataChanges Query criteria: Or conditions select tables, and And with NotEquals excludes one', () => {
  const either = run('RetrieveMetadataChanges', [
    [
      'Query',
      queryParameter(
        `<m:Properties><m:AllProperties>false</m:AllProperties><m:PropertyNames><c:string>SchemaName</c:string></m:PropertyNames></m:Properties>` +
          `<m:Criteria><m:FilterOperator>Or</m:FilterOperator><m:Conditions>` +
          stringCondition('LogicalName', 'Equals', 'invented_owner') +
          stringCondition('LogicalName', 'Equals', 'invented_widget') +
          `</m:Conditions></m:Criteria>`,
      ),
    ],
  ]);
  assert.deepEqual(entityNamesOf(either), ['invented_owner', 'invented_widget']);
  const notOwner = run('RetrieveMetadataChanges', [
    [
      'Query',
      queryParameter(
        `<m:Criteria><m:FilterOperator>And</m:FilterOperator><m:Conditions>${stringCondition('LogicalName', 'NotEquals', 'invented_owner')}</m:Conditions></m:Criteria>`,
      ),
    ],
  ]);
  assert.deepEqual(entityNamesOf(notOwner), ['invented_widget']);
  // Properties name only SchemaName, so the entity keeps its base keys and its unrequested members are nil.
  const widget = valueOf(either, 'EntityMetadata').children.find(
    (e) => textOfChild(e, 'LogicalName') === 'invented_widget',
  );
  assert.equal(textOfChild(widget, 'SchemaName'), 'Invented_widget');
  assert.deepEqual(
    child(widget, 'DisplayName').attrs.map(({ name, value }) => [name, value]),
    [['nil', 'true']],
  );
  assert.deepEqual(child(widget, 'DisplayName').children, []);
});

// ---- SOAP typed metadata writes: decoded typed metadata goes through the Web API metadata writers ----
const WRITE_ORG = 'aaaaaaaa-0000-4000-8000-0000000000ee';
const WRITE_ADMIN = 'aaaaaaaa-0000-4000-8000-000000000001';
const WRITE_SETTINGS = {
  organizationId: WRITE_ORG,
  tenantId: 'tenant-test',
  uniqueName: 'testorg',
  friendlyName: 'Test Org',
  version: '9.2.25041.00000',
  users: [{ objectId: WRITE_ADMIN, upn: 'admin@example.test', displayName: 'Admin', roles: ['System Administrator'] }],
};
const M_NS =
  'xmlns:m="http://schemas.microsoft.com/xrm/2011/Metadata" xmlns:i="http://www.w3.org/2001/XMLSchema-instance" xmlns:a="http://schemas.microsoft.com/xrm/2011/Contracts"';
// A typed metadata parameter, as the SOAP decoder hands it over: a Raw node holding the element.
const typed = (xml) => ({ type: 'Raw', node: parseXml(`<root ${M_NS}>${xml}</root>`).children[0] });
const labelXml = (tag, text) =>
  `<m:${tag}><a:LocalizedLabels><a:LocalizedLabel><a:Label>${text}</a:Label><a:LanguageCode>1033</a:LanguageCode></a:LocalizedLabel></a:LocalizedLabels></m:${tag}>`;
const entityXml = (schema) =>
  `<m:Entity i:type="m:EntityMetadata"><m:SchemaName>${schema}</m:SchemaName>${labelXml('DisplayName', 'Bank Account')}` +
  `${labelXml('DisplayCollectionName', 'Bank Accounts')}<m:OwnershipType>UserOwned</m:OwnershipType><m:IsActivity>false</m:IsActivity></m:Entity>`;
const primaryXml = (schema) =>
  `<m:PrimaryAttribute i:type="m:StringAttributeMetadata"><m:SchemaName>${schema}</m:SchemaName>` +
  `${labelXml('DisplayName', 'Account Name')}<m:IsPrimaryName>true</m:IsPrimaryName><m:MaxLength>100</m:MaxLength></m:PrimaryAttribute>`;
const attributeXml = (schema) =>
  `<m:Attribute i:type="m:IntegerAttributeMetadata"><m:SchemaName>${schema}</m:SchemaName>` +
  `${labelXml('DisplayName', 'Quantity')}<m:MinValue>0</m:MinValue><m:MaxValue>100</m:MaxValue></m:Attribute>`;

// A Boolean column whose option set names its type by the SDK enum value 'Boolean', with the True and False options.
const booleanAttributeXml = (schema) =>
  `<m:Attribute i:type="m:BooleanAttributeMetadata"><m:SchemaName>${schema}</m:SchemaName>` +
  `${labelXml('DisplayName', 'Flag')}<m:OptionSet><m:OptionSetType>Boolean</m:OptionSetType>` +
  `<m:TrueOption><m:Value>1</m:Value></m:TrueOption><m:FalseOption><m:Value>0</m:Value></m:FalseOption></m:OptionSet></m:Attribute>`;

async function writeSession() {
  const { DataStore, emptyState } = await import('../lib/data.mjs');
  const { createPrincipals, ensureSecurityModel } = await import('../lib/dataverse-security.mjs');
  const store = new DataStore({ state: emptyState() });
  await ensureSecurityModel(store, WRITE_SETTINGS);
  const api = {
    store,
    change: (fn) => fn(),
    settings: { organizationId: WRITE_ORG },
    schema: null,
    addRoute() {},
    principals: createPrincipals(store, WRITE_SETTINGS),
  };
  const caller = api.principals.byObjectId(WRITE_ADMIN);
  const session = {
    api,
    version: 'v9.2',
    origin: 'http://127.0.0.1:5555',
    user: caller,
    caller,
    identity: null,
    requestId: 'r-soap-1',
  };
  return { api, store, session, handlers: metadataRequests(api) };
}

test('CreateEntity decodes the typed EntityMetadata and its primary column, creates the table and answers its EntityId', async () => {
  const { store, session, handlers } = await writeSession();
  const result = await handlers.get('CreateEntity')(
    new Map([
      ['Entity', typed(entityXml('new_BankAccount'))],
      ['PrimaryAttribute', typed(primaryXml('new_AccountName'))],
      ['HasActivities', { type: 'boolean', value: false }],
      ['HasNotes', { type: 'boolean', value: false }],
    ]),
    session,
  );
  assert.equal(result.name, 'CreateEntity');
  assert.equal(result.responseType, 'CreateEntityResponse');
  const entityId = result.results.get('EntityId').value;
  assert.match(entityId, /^[0-9a-f]{8}-[0-9a-f]{4}-/);
  const mapping = store.state.mappings.new_bankaccount;
  assert.ok(mapping, 'the invented table exists');
  assert.equal(mapping.dataverseMetadata.labels.DisplayName[1033], 'Bank Account');
  assert.equal(mapping.nameColumn, 'new_accountname', 'the primary column is the primary name');
  assert.equal(mapping.fields.new_accountname?.dataverseType, 'nvarchar');
  assert.equal(mapping.fields.new_accountname.columnMetadata.maxLength, 100);
});

test('CreateAttribute adds a typed column and answers its AttributeId; DeleteAttribute and DeleteEntity remove them', async () => {
  const { store, session, handlers } = await writeSession();
  await handlers.get('CreateEntity')(
    new Map([
      ['Entity', typed(entityXml('new_Shelf'))],
      ['PrimaryAttribute', typed(primaryXml('new_ShelfName'))],
      ['HasActivities', { type: 'boolean', value: false }],
      ['HasNotes', { type: 'boolean', value: false }],
    ]),
    session,
  );
  const created = await handlers.get('CreateAttribute')(
    new Map([
      ['EntityName', { type: 'string', value: 'new_shelf' }],
      ['Attribute', typed(attributeXml('new_Quantity'))],
    ]),
    session,
  );
  assert.equal(created.responseType, 'CreateAttributeResponse');
  assert.match(created.results.get('AttributeId').value, /^[0-9a-f]{8}-[0-9a-f]{4}-/);
  const quantity = store.state.mappings.new_shelf.fields.new_quantity;
  assert.equal(quantity?.dataverseType, 'int', 'the column is created with the Web API writer');
  assert.deepEqual([quantity.columnMetadata.minValue, quantity.columnMetadata.maxValue], [0, 100]);

  await handlers.get('DeleteAttribute')(
    new Map([
      ['EntityLogicalName', { type: 'string', value: 'new_shelf' }],
      ['LogicalName', { type: 'string', value: 'new_quantity' }],
    ]),
    session,
  );
  assert.equal(store.state.mappings.new_shelf.fields.new_quantity, undefined);

  const removed = await handlers.get('DeleteEntity')(
    new Map([['LogicalName', { type: 'string', value: 'new_shelf' }]]),
    session,
  );
  assert.equal(removed.name, 'DeleteEntity');
  assert.equal(store.state.mappings.new_shelf, undefined);
});

test('CreateAttribute on a table that does not exist fails through the Web API writer', async () => {
  const { session, handlers } = await writeSession();
  await assert.rejects(
    handlers.get('CreateAttribute')(
      new Map([
        ['EntityName', { type: 'string', value: 'new_missing' }],
        ['Attribute', typed(attributeXml('new_Quantity'))],
      ]),
      session,
    ),
    (error) => error instanceof DataError && error.status === 404,
  );
});

test('a typed request without its required member is refused as InvalidRequest', async () => {
  const { session, handlers } = await writeSession();
  await assert.rejects(
    handlers.get('CreateEntity')(new Map(), session),
    (error) => error instanceof DataError && error.status === 400,
  );
});

// Wire shapes the .NET Framework SDK (Microsoft.Xrm.Sdk 9.0, CrmServiceClient) reads; each case below failed its
// DataContract deserialization before.
const runOn = (state, name, entries) => metadataRequests({ ...api, store: { state } }).get(name)(new Map(entries));

// @test-kind contract: the SDK messages describe a column with the facts of its Web API definition
test('RetrieveEntity, RetrieveAllEntities and RetrieveAttribute state number, dates and version of a column', () => {
  const stamped = {
    ColumnNumber: 10_000,
    CreatedOn: '2026-12-01T00:00:00Z',
    ModifiedOn: '2026-12-02T00:00:00Z',
    IntroducedVersion: '1.0',
  };
  const text30 = { dataverseType: 'nvarchar', columnMetadata: { type: 'nvarchar', maxLength: 30 } };
  const mapping = (logicalName, name) => ({
    logicalName,
    entitySet: `${logicalName}s`,
    idColumn: `${logicalName}id`,
    fields: { [name]: text30 },
    dataverseMetadata: { attributes: { [name]: stamped } },
  });
  const state = {
    mappings: {
      contact: mapping('contact', 'invented_rank'),
      invented_part: mapping('invented_part', 'invented_code'),
    },
  };
  const facts = (column) => Object.keys(stamped).map((name) => textOfChild(column, name));
  const added = Object.values(stamped).map(String);
  const platform = ['18', '1900-01-01T00:00:00Z', '1900-01-01T00:00:00Z', '5.0.0.0'];
  const columnOf = (entity, name) =>
    child(entity, 'Attributes').children.find((column) => textOfChild(column, 'LogicalName') === name);
  const all = valueOf(runOn(state, 'RetrieveAllEntities', [['EntityFilters', 2]]), 'EntityMetadata').children;
  for (const [logical, name, expected] of [
    ['contact', 'invented_rank', added],
    ['contact', 'jobtitle', platform],
    ['invented_part', 'invented_code', added],
  ]) {
    const one = runOn(state, 'RetrieveEntity', [
      ['LogicalName', text(logical)],
      ['EntityFilters', 2],
    ]);
    const column = runOn(state, 'RetrieveAttribute', [
      ['EntityLogicalName', text(logical)],
      ['LogicalName', text(name)],
    ]);
    assert.deepEqual(facts(columnOf(valueOf(one, 'EntityMetadata'), name)), expected, `${logical}.${name}`);
    assert.deepEqual(facts(valueOf(column, 'AttributeMetadata')), expected);
    const listed = all.find((entity) => textOfChild(entity, 'LogicalName') === logical);
    assert.deepEqual(facts(columnOf(listed, name)), expected);
  }
});

test('EntityMetadata managed properties are BooleanManagedProperty elements, never plain values', () => {
  const state = { mappings: structuredClone(mappings) };
  state.mappings.invented_widget.tableType = 'Elastic';
  const value = valueOf(
    runOn(state, 'RetrieveEntity', [
      ['LogicalName', text('invented_widget')],
      ['EntityFilters', 1],
    ]),
    'EntityMetadata',
  );
  // The elastic shape writes CanCreateCharts and IsDuplicateDetectionEnabled as plain false in the Web API JSON.
  for (const name of ['CanCreateCharts', 'IsDuplicateDetectionEnabled']) {
    assert.deepEqual(names(child(value, name)), ['CanBeChanged', 'ManagedPropertyLogicalName', 'Value'], name);
    assert.equal(textOfChild(child(value, name), 'Value'), 'false');
  }
  assert.equal(textOfChild(child(value, 'CanCreateCharts'), 'ManagedPropertyLogicalName'), 'cancreatecharts');
});

// @test-kind compatibility: the original Metadata Browser Companion reads these SDK bounds as signed 64-bit values.
test('SOAP writes the exact Int64 bounds for BigInt metadata, without changing smaller ranges', () => {
  const state = { mappings: structuredClone(mappings) };
  const fields = state.mappings.invented_widget.fields;
  for (const [minimum, maximum] of [
    ['-9223372036854775808', '9223372036854775807'],
    ['-128', '127'],
  ]) {
    fields.invented_counter = { dataverseType: 'bigint', minValue: Number(minimum), maxValue: Number(maximum) };
    const value = valueOf(
      runOn(state, 'RetrieveAttribute', [
        ['EntityLogicalName', text('invented_widget')],
        ['LogicalName', text('invented_counter')],
      ]),
      'AttributeMetadata',
    );
    assert.equal(typeOfNode(value), 'm:BigIntAttributeMetadata');
    assert.equal(textOfChild(value, 'MaxValue'), maximum);
    assert.equal(textOfChild(value, 'MinValue'), minimum);
  }
});

test('decimal ranges are written in full, since xs:decimal has no exponent form', () => {
  const state = { mappings: structuredClone(mappings) };
  state.mappings.invented_widget.fields.invented_rate = { dataverseType: 'decimal', minValue: 1e-12, maxValue: 1e21 };
  const value = valueOf(
    runOn(state, 'RetrieveAttribute', [
      ['EntityLogicalName', text('invented_widget')],
      ['LogicalName', text('invented_rate')],
    ]),
    'AttributeMetadata',
  );
  assert.equal(typeOfNode(value), 'm:DecimalAttributeMetadata');
  assert.equal(textOfChild(value, 'MinValue'), '0.000000000001');
  assert.equal(textOfChild(value, 'MaxValue'), '1000000000000000000000');
});

test('RetrieveMetadataChanges writes SDK contract types and a typed DeletedMetadataCollection', () => {
  const result = run('RetrieveMetadataChanges', []);
  const items = valueOf(result, 'EntityMetadata').children;
  assert.ok(items.length > 0);
  // The Web API answers ComplexEntityMetadata; the SDK knows only EntityMetadata.
  assert.ok(
    items.every((item) => typeOfNode(item) === 'm:EntityMetadata'),
    items.map(typeOfNode).join(),
  );
  const deleted = valueOf(result, 'DeletedMetadata');
  assert.equal(typeOfNode(deleted), 'q:DeletedMetadataCollection');
  assert.equal(deleted.scope.get('q'), `${METADATA_NS}/Query`);
});

test('CreateAttribute of a Boolean column keeps TrueOption and FalseOption on the SOAP RetrieveAttribute read', async () => {
  const { session, handlers } = await writeSession();
  await handlers.get('CreateEntity')(
    new Map([
      ['Entity', typed(entityXml('new_Shelf'))],
      ['PrimaryAttribute', typed(primaryXml('new_ShelfName'))],
      ['HasActivities', { type: 'boolean', value: false }],
      ['HasNotes', { type: 'boolean', value: false }],
    ]),
    session,
  );
  const created = await handlers.get('CreateAttribute')(
    new Map([
      ['EntityName', text('new_shelf')],
      ['Attribute', typed(booleanAttributeXml('new_Flag'))],
    ]),
    session,
  );
  assert.equal(created.responseType, 'CreateAttributeResponse');
  const read = handlers.get('RetrieveAttribute')(
    new Map([
      ['EntityLogicalName', text('new_shelf')],
      ['LogicalName', text('new_flag')],
    ]),
  );
  const value = valueOf(read, 'AttributeMetadata');
  assert.equal(typeOfNode(value), 'm:BooleanAttributeMetadata');
  const optionSet = child(value, 'OptionSet');
  assert.ok(child(optionSet, 'TrueOption'), 'TrueOption');
  assert.ok(child(optionSet, 'FalseOption'), 'FalseOption');
});

test('RetrieveAllOptionSets returns an OptionSetMetadataBase array', () => {
  const value = valueOf(run('RetrieveAllOptionSets', []), 'OptionSetMetadata');
  assert.equal(typeOfNode(value), 'm:ArrayOfOptionSetMetadataBase');
  assert.ok(value.children.every((item) => item.name === 'OptionSetMetadataBase' && item.ns === METADATA_NS));
});

// @test-kind observation: types as GlobalOptionSetDefinitions of a live organization returned them (read 2026-12-04)
test('RetrieveAllOptionSets returns the standard choices, the Yes/No ones as BooleanOptionSetMetadata', () => {
  const sets = valueOf(run('RetrieveAllOptionSets', []), 'OptionSetMetadata').children;
  const named = (name) => sets.find((set) => child(set, 'Name').text === name);
  assert.equal(typeOfNode(named('componenttype')), 'm:OptionSetMetadata');
  assert.equal(typeOfNode(named('metric_type')), 'm:BooleanOptionSetMetadata');
  assert.ok(child(named('metric_type'), 'TrueOption') && child(named('metric_type'), 'FalseOption'));
  assert.equal(child(named('metric_type'), 'Options'), undefined);
  assert.equal(named('team_type'), undefined);
});
