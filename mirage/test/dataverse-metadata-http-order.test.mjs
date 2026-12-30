// @test-kind contract: HTTP metadata ordering is separate from SDK registration order; captured identities overlay only matching generated menu-label cultures.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createMetadataService } from '../lib/dataverse-metadata.mjs';
import { metadataRead } from '../lib/dataverse-api.mjs';
import { parseDataverseRoute } from '../lib/dataverse-odata.mjs';

const origin = 'http://127.0.0.1:39123';
const read = (service, path) => {
  const url = new URL('/api/data/v9.2/' + path, origin);
  return metadataRead({ url, origin }, service, parseDataverseRoute(url.pathname)).body;
};

// @test-kind observation: two Dataverse Web API v9.2 captures on 2026-12-15 of a keyed EntityDefinition with reversed property groups.
test('a table selection keeps the requested context but writes properties in inherited CSDL order', () => {
  const service = createMetadataService({
    organizationId: '80000000-0000-4000-8000-000000000001',
    mappings: {
      sample: {
        entitySet: 'samples',
        idColumn: 'sampleid',
        nameColumn: 'name',
        fields: { name: { dataverseType: 'nvarchar' } },
      },
    },
  });
  const fields = [
    'IsOptimisticConcurrencyEnabled',
    'ChangeTrackingEnabled',
    'LogicalName',
    'ObjectTypeCode',
    'PrimaryNameAttribute',
    'PrimaryIdAttribute',
    'EntitySetName',
  ];
  for (const selected of [fields.toReversed(), ['LogicalName', 'EntitySetName', 'PrimaryIdAttribute']]) {
    const select = selected.join(',');
    const result = read(service, `EntityDefinitions(LogicalName='sample')?$select=${select}`);
    assert.equal(result['@odata.context'], `${origin}/api/data/v9.2/$metadata#EntityDefinitions(${select})/$entity`);
    assert.deepEqual(Object.keys(result), [
      '@odata.context',
      'MetadataId',
      ...fields.filter((key) => selected.includes(key)),
    ]);
    assert.equal(result.EntitySetName, 'samples');
    assert.equal(result.PrimaryIdAttribute, 'sampleid');
  }
});

// @test-kind observation: two Dataverse Web API v9.2 captures on 2026-12-15 of a keyed GlobalOptionSetDefinition and its inherited metadata.
test('a global choice writes scalar and enum properties before complex properties and the option collection', () => {
  const service = createMetadataService({
    organizationId: '80000000-0000-4000-8000-000000000001',
    mappings: {},
    globalOptionSets: {
      shades: { Name: 'shades', OptionSetType: 'Picklist', Options: [{ Value: 7, Label: 'Amber' }] },
    },
  });
  const before = service.globalOptionSet('shades');
  const result = read(service, "GlobalOptionSetDefinitions(Name='shades')");
  assert.deepEqual(Object.keys(result), [
    '@odata.context',
    '@odata.type',
    'MetadataId',
    'HasChanged',
    'IsCustomOptionSet',
    'IsGlobal',
    'IsManaged',
    'Name',
    'ExternalTypeName',
    'OptionSetType',
    'IntroducedVersion',
    'ParentOptionSetName',
    'Description',
    'DisplayName',
    'IsCustomizable',
    'Options',
  ]);
  assert.deepEqual(result.Options, before.Options);
  assert.deepEqual(Object.keys(service.globalOptionSet('shades')), Object.keys(before));
});

// @test-kind observation: native uncast and typed attribute collections use ordinal LogicalName order per fixtures/dataverse-native-metadata-order.json (request and response hashes only); explicit asc/desc and an unknown order field are ignored in the two owned cohorts of fixtures/dataverse-native-deep-facts.json. Requests are typed here, so it is not a replay case.
test('HTTP attribute collections retain native default order across ignored order options', async () => {
  const bytes = await readFile(new URL('./fixtures/dataverse-native-metadata-order.json', import.meta.url));
  assert.equal(
    createHash('sha256').update(bytes).digest('hex'),
    'dd52593f7c4e69cf79dcd0bf631765224967efc8a6056f1e71fe00599f1bd2f8',
  );
  const deep = await readFile(new URL('./fixtures/dataverse-native-deep-facts.json', import.meta.url));
  assert.equal(
    createHash('sha256').update(deep).digest('hex'),
    'ee6c0d877b0863af30a9c03fea8e7ece92ba5cd9e542f2d4b4e16a01ca924ad6',
  );
  const proof = JSON.parse(bytes),
    holds = JSON.parse(deep);
  assert.equal(proof.expected.attributes, 'ordinal-ascending-LogicalName');
  assert.deepEqual(holds.expected.metadataOrdering, {
    attributesAscIgnored: true,
    attributesDescIgnored: true,
    unknownOrderFieldIgnored: true,
  });
  const service = createMetadataService({
    organizationId: '80000000-0000-4000-8000-000000000001',
    mappings: {
      sample: {
        entitySet: 'samples',
        idColumn: 'sampleid',
        fields: { zulu: { dataverseType: 'nvarchar' }, alpha: { dataverseType: 'nvarchar' } },
      },
    },
  });
  for (const cast of ['', '/Microsoft.Dynamics.CRM.StringAttributeMetadata'])
    for (const order of cast
      ? ['']
      : ['', '&$orderby=LogicalName asc', '&$orderby=LogicalName desc', '&$orderby=invented_missing desc']) {
      const rows = read(
        service,
        "EntityDefinitions(LogicalName='sample')/Attributes" + cast + '?$select=LogicalName' + order,
      ).value;
      assert.deepEqual(
        rows.filter((row) => ['zulu', 'alpha', 'sampleid'].includes(row.LogicalName)).map((row) => row.LogicalName),
        cast ? ['alpha', 'zulu'] : ['alpha', 'sampleid', 'zulu'],
      );
    }
});

test('HTTP ordering leaves SDK and internal attribute registration order unchanged', () => {
  const service = createMetadataService({
    organizationId: '80000000-0000-4000-8000-000000000001',
    mappings: { sample: { fields: { zulu: { dataverseType: 'nvarchar' }, alpha: { dataverseType: 'nvarchar' } } } },
  });
  const names = (values) =>
    values.filter((row) => ['zulu', 'alpha'].includes(row.LogicalName)).map((row) => row.LogicalName);
  assert.deepEqual(names(service.attributes('sample')), ['zulu', 'alpha']);
  assert.deepEqual(names(service.retrieveEntityResponse('sample', 2).EntityMetadata.Attributes), ['zulu', 'alpha']);
  read(service, "EntityDefinitions(LogicalName='sample')/Attributes?$select=LogicalName");
  assert.deepEqual(names(service.attributes('sample')), ['zulu', 'alpha']);
});

// @test-kind observation: native expanded relationship arrays (platform reference, inferred notes, authored source, then file/duplicate template order) recorded as metadata.relationships response hashes in fixtures/dataverse-native-metadata-order.json plus an independent exported-source kind proof; requests are typed here, so it is not a replay case. Direct navigation endpoint order is not covered.
test('expanded HTTP relationships use native source-kind order', async () => {
  const bytes = await readFile(new URL('./fixtures/dataverse-native-metadata-order.json', import.meta.url));
  assert.equal(
    createHash('sha256').update(bytes).digest('hex'),
    'dd52593f7c4e69cf79dcd0bf631765224967efc8a6056f1e71fe00599f1bd2f8',
  );
  const proof = JSON.parse(bytes);
  assert.equal(proof.captures.length, 2);
  assert.deepEqual(proof.expected.relationshipSourceKindCounts, [7, 1, 1, 3]);
  const schema = {
    targets: {},
    optionSets: {},
    tables: {
      new_sample: {
        logicalName: 'new_sample',
        primaryIdAttribute: 'new_sampleid',
        ownership: 'UserOwned',
        attributes: { new_file: { name: 'new_file', type: 'file' } },
      },
    },
    relationships: {
      authored: {
        type: 'one-to-many',
        schemaName: 'new_sample_children',
        referencedEntity: 'new_sample',
        referencedAttribute: 'new_sampleid',
        referencingEntity: 'new_child',
        referencingAttribute: 'new_parent',
        referencedNavigation: 'new_children',
        referencingNavigation: 'new_parent',
      },
      notes: {
        type: 'one-to-many',
        schemaName: 'new_sample_Annotations',
        referencedEntity: 'new_sample',
        referencedAttribute: 'new_sampleid',
        referencingEntity: 'annotation',
        referencingAttribute: 'objectid',
        referencedNavigation: 'new_sample_Annotations',
        relatedNotes: true,
      },
    },
  };
  const service = createMetadataService({ organizationId: '80000000-0000-4000-8000-000000000001', schema });
  const rows = read(
    service,
    "EntityDefinitions(LogicalName='new_sample')?$select=LogicalName&$expand=OneToManyRelationships",
  ).OneToManyRelationships;
  assert.deepEqual(
    rows.map((row) => row.SchemaName),
    [
      'new_sample_SyncErrors',
      'new_sample_AsyncOperations',
      'new_sample_MailboxTrackingFolders',
      'new_sample_UserEntityInstanceDatas',
      'new_sample_ProcessSession',
      'new_sample_BulkDeleteFailures',
      'new_sample_PrincipalObjectAttributeAccesses',
      'new_sample_Annotations',
      'new_sample_children',
      'new_sample_FileAttachments',
      'new_sample_DuplicateMatchingRecord',
      'new_sample_DuplicateBaseRecord',
    ],
  );
});

test('expanded definitions share one relationship catalogue per read and preserve source overrides', () => {
  let reads = 0;
  const parent = {
    type: 'one-to-many',
    schemaName: 'new_parent_children',
    referencedEntity: 'new_parent',
    referencedAttribute: 'new_parentid',
    referencingEntity: 'new_child',
    referencingAttribute: 'new_parent',
  };
  const schema = {
    tables: {
      new_parent: { logicalName: 'new_parent', attributes: {} },
      new_child: { logicalName: 'new_child', attributes: {} },
    },
    get relationships() {
      reads++;
      return { parent };
    },
  };
  const service = createMetadataService({ organizationId: '80000000-0000-4000-8000-000000000001', schema });
  const path = 'EntityDefinitions?$select=LogicalName';
  assert.equal(read(service, path).value.length, 2);
  assert.equal(reads, 0);
  const expand =
    '&$expand=OneToManyRelationships($select=SchemaName),ManyToOneRelationships($select=SchemaName),ManyToManyRelationships';
  const [child, root] = read(service, path + expand).value;
  assert.equal(reads, 1);
  assert.equal(root.LogicalName, 'new_parent');
  assert.ok(root.OneToManyRelationships.some((r) => r.SchemaName === parent.schemaName));
  assert.ok(child.ManyToOneRelationships.some((r) => r.SchemaName === parent.schemaName));
  assert.deepEqual(child.ManyToManyRelationships, []);
  // An authored definition wins even when its casing differs from the generated platform relationship.
  parent.schemaName = 'new_parent_syncerrors';
  const filtered = read(
    service,
    path +
      "&$filter=LogicalName eq 'new_parent'&$expand=OneToManyRelationships($select=SchemaName,ReferencedEntityNavigationPropertyName;$filter=ReferencingEntity eq 'new_child')",
  ).value;
  assert.equal(reads, 2);
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].LogicalName, 'new_parent');
  assert.deepEqual(filtered[0].OneToManyRelationships, [
    {
      MetadataId: service.metadataId('relationship', parent.schemaName),
      SchemaName: parent.schemaName,
      ReferencedEntityNavigationPropertyName: null,
    },
  ]);
});

test('HTTP RetrieveAllEntities keeps message option sets and respects partial and invalid filters', () => {
  let reads = 0;
  const schema = {
    tables: {
      new_first: { logicalName: 'new_first', attributes: {} },
      new_second: { logicalName: 'new_second', attributes: {} },
      new_third: { logicalName: 'new_third', attributes: {} },
    },
    get relationships() {
      reads++;
      return {
        pair: { type: 'many-to-many', schemaName: 'new_pair', entity1: 'new_second', entity2: 'new_third' },
        self: { type: 'many-to-many', schemaName: 'new_self', entity1: 'new_second', entity2: 'new_second' },
      };
    },
  };
  const service = createMetadataService({ organizationId: '80000000-0000-4000-8000-000000000001', schema });
  const http = { http: true };
  const filters = 'Attributes,Relationships';
  const list = service.retrieveAllEntities(filters, http);
  assert.equal(reads, 1);
  assert.deepEqual(
    list.map((item) => item.LogicalName),
    ['new_first', 'new_second', 'new_third'],
  );
  for (const item of list) {
    assert.deepEqual(item.Privileges, []);
    assert.ok(item.Attributes.find((attr) => attr.LogicalName === 'statecode').OptionSet.Options.length);
    assert.ok(item.OneToManyRelationships.some((rel) => rel.SchemaName === item.LogicalName + '_SyncErrors'));
    assert.deepEqual(item, service.httpEntityResponse(item.LogicalName, filters).EntityMetadata);
  }
  assert.equal(reads, 4);
  for (const entities of [list, service.retrieveAllEntities(8)]) {
    assert.deepEqual(
      entities.map((item) => item.ManyToManyRelationships.map((row) => row.SchemaName)),
      [[], ['new_pair', 'new_self'], ['new_pair']],
    );
  }
  assert.equal(reads, 5);
  assert.throws(() => service.retrieveAllEntities('BadFilter', http), { status: 400, code: 'UnsupportedQuery' });
  assert.throws(() => service.httpEntityResponse('missing', 'BadFilter'), { code: 'UnsupportedQuery' });
  assert.equal(service.retrieveEntityResponse('missing', 'BadFilter'), null);
  assert.equal(reads, 5);
});

test('registered scalar definitions preserve order and the normal filter and empty catalogue rules', () => {
  const organizationId = '80000000-0000-4000-8000-000000000001';
  const mappings = { sample: { idColumn: 'sampleid', fields: {} } };
  const service = createMetadataService({ organizationId, mappings });
  const options = { http: true, entityDefinitions: [{ LogicalName: 'zeta' }, { LogicalName: 'alpha' }] };
  for (const filters of [undefined, null, '', 0, 1, 'Entity']) {
    const rows = service.retrieveAllEntities(filters, options);
    assert.deepEqual(
      rows.map((row) => row.LogicalName),
      ['zeta', 'alpha'],
    );
    assert.deepEqual(rows[0].Privileges, []);
  }
  for (const filters of [2, 4, 8, 15, 'Entity,Relationships'])
    assert.deepEqual(
      service.retrieveAllEntities(filters, options),
      service.retrieveAllEntities(filters, { http: true }),
    );
  assert.throws(() => service.retrieveAllEntities('BadFilter', options), { status: 400, code: 'UnsupportedQuery' });
  const empty = createMetadataService({ organizationId });
  assert.deepEqual(empty.retrieveAllEntities('BadFilter', options), []);
  assert.deepEqual(empty.retrieveAllEntities(null, options), []);
});

test('captured relationship menu identities preserve generated text, culture and defaults', () => {
  const identity = '80000000-0000-4000-8000-000000000002';
  const menu = { labels: { 1033: 'Authored label', 1045: 'Authored second culture' } };
  const relationship = {
    schemaName: 'sample_child',
    entity: 'child',
    from: 'sampleid',
    to: 'parentid',
    many: true,
    associatedMenu: menu,
  };
  const mappings = {
    sample: { idColumn: 'sampleid', fields: {}, relationships: { children: relationship } },
    child: { idColumn: 'childid', fields: {} },
  };
  const service = createMetadataService({ organizationId: identity, mappings });
  const label = () => service.oneToMany('sample')[0].AssociatedMenuConfiguration.Label;
  assert.ok(label().LocalizedLabels.every((row) => row.MetadataId === null));
  relationship.dataverseMetadata = {
    AssociatedMenuConfiguration: {
      Label: {
        LocalizedLabels: [
          { LanguageCode: 1033, MetadataId: identity, Label: 'Must not replace source text', IsManaged: true },
          { LanguageCode: 1045, MetadataId: 'invalid' },
          { LanguageCode: 9999, MetadataId: identity },
        ],
        UserLocalizedLabel: { LanguageCode: 9999, MetadataId: identity },
      },
    },
  };
  const current = label();
  assert.equal(current.UserLocalizedLabel.MetadataId, identity);
  assert.equal(current.UserLocalizedLabel.Label, 'Authored label');
  assert.equal(current.UserLocalizedLabel.LanguageCode, 1033);
  assert.equal(current.UserLocalizedLabel.IsManaged, false);
  assert.deepEqual(
    current.LocalizedLabels.map((row) => [row.LanguageCode, row.MetadataId]),
    [
      [1033, identity],
      [1045, null],
    ],
  );
});
