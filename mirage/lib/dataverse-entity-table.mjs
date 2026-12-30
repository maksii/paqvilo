// The `entity` table: one read-only row per table of the organization, computed from its metadata. SDK queries link to
// it (SQL 4 CDS joins recyclebinconfig to it). Columns and values follow a FetchXML read of a live organization
// (2026-12-04): isactivity, the base table of activities and intersects, and entityid as the table's MetadataId.
import { DataError } from './data-error.mjs';
import { bindOrganizationMapEntry } from './store-hooks.mjs';

const ENTITY = 'entity';
// The Default Solution, the same id in every organization.
const DEFAULT_SOLUTION = 'fd140aae-4df4-11dd-bd17-0019b9312238';
const VERB = { create: 'Create', update: 'Update', delete: 'Delete' };
const COLUMNS = {
  entityid: 'primarykey',
  logicalname: 'nvarchar',
  name: 'nvarchar',
  physicalname: 'nvarchar',
  basetablename: 'nvarchar',
  entitysetname: 'nvarchar',
  collectionname: 'nvarchar',
  logicalcollectionname: 'nvarchar',
  originallocalizedname: 'nvarchar',
  originallocalizedcollectionname: 'nvarchar',
  objecttypecode: 'int',
  isactivity: 'bit',
  componentstate: 'picklist',
  solutionid: 'uniqueidentifier',
};

const labelOf = (label) => label?.UserLocalizedLabel?.Label ?? label?.LocalizedLabels?.[0]?.Label ?? null;

function baseTable({ LogicalName: logical, SchemaName: name, IsActivity, IsIntersect }) {
  if (IsActivity) return 'ActivityPointerBase';
  return IsIntersect || logical === ENTITY ? name : `${name}Base`;
}

const rowOf = (table) => ({
  entityid: table.MetadataId,
  logicalname: table.LogicalName,
  name: table.SchemaName,
  physicalname: table.SchemaName,
  basetablename: baseTable(table),
  entitysetname: table.EntitySetName,
  collectionname: table.IsIntersect ? null : table.EntitySetName,
  logicalcollectionname: table.LogicalCollectionName,
  originallocalizedname: labelOf(table.DisplayName),
  originallocalizedcollectionname: labelOf(table.DisplayCollectionName),
  objecttypecode: table.ObjectTypeCode,
  isactivity: table.IsActivity,
  componentstate: 0,
  solutionid: DEFAULT_SOLUTION,
});

function seed(store) {
  store.state.mappings[ENTITY] = {
    logicalName: ENTITY,
    entitySet: 'entities',
    idColumn: 'entityid',
    nameColumn: 'name',
    userConfigured: true,
    dataverseOnly: true,
    metadataAttributes: 'declared',
    fields: Object.fromEntries(Object.entries(COLUMNS).map(([column, type]) => [column, { dataverseType: type }])),
    relationships: {},
  };
  store.state.tables[ENTITY] = [];
}

function install(api) {
  const { store } = api;
  let rows;
  let rowsKey;
  bindOrganizationMapEntry(api, 'computedTables', ENTITY, () => {
    const key = `${store.dataRevision()}|${Object.keys(store.state.mappings).length}`;
    if (key !== rowsKey) {
      rows = api.metadata.entities().map(rowOf);
      rowsKey = key;
    }
    return rows;
  });
  api.recordHooks.add(
    'beforeWrite',
    (_c, mapping, { operation }) => {
      if (mapping.logicalName === ENTITY && VERB[operation])
        throw new DataError(
          `The '${VERB[operation]}' method does not support entities of type 'entity'. MessageProcessorCache returned MessageProcessor.Empty. `,
          400,
          'InvalidRequest',
          { innerCode: '0x80040800' },
        );
    },
    'dataverse-entity-table',
  );
  return store.transact(() => seed(store));
}

const describe = () => ({
  name: 'dataverse-entity-table',
  version: 1,
  kind: 'dataverse-extension',
  level: 'behaviour',
  requires: [],
  principal: 'caller',
  stateOwner: 'store',
  lifecycle: 'per-request',
});

export const EXTENSION = {
  name: 'dataverse-entity-table',
  install,
  reset: (api) => api.store.transact(() => seed(api.store)),
  seedMappings: (api) => seed(api.store),
  describe,
};
