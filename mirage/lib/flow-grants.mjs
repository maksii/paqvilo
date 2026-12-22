// The local backend grants an imported flow's Dataverse row trigger and actions need from a flow identity (a pack
// flowIdentities entry or a connection principal), as connector-runtime.mjs and local-organization-service.mjs check them.
// What a run decides (a table, query or message named by an expression) is listed as unresolved.
import { inspectFlowTrigger } from './flow-runtime.mjs';
import { messageName, sdkFetchTables } from './local-organization-service.mjs';
import { parseExpand } from './odata-query.mjs';

const DATAVERSE_API = '/shared_commondataserviceforapps';
const TABLE_OPERATIONS = {
  CreateRecord: ['create'],
  // "Upsert a row" reads the row, then updates it or creates it.
  UpdateRecord: ['read', 'create', 'update'],
  UpdateOnlyRecord: ['update'],
  DeleteRecord: ['delete'],
  GetItem: ['read'],
  ListRecords: ['read'],
  GetEntityFileImageFieldContent: ['read'],
  UpdateEntityFileImageFieldContent: ['update'],
  PerformBoundAction: ['read'],
};
const ORDER = ['read', 'create', 'update', 'delete', 'associate', 'disassociate'];
const byName = (a, b) => a.localeCompare(b, 'en');

const isExpression = (value) =>
  typeof value === 'string' && !value.startsWith('@@') && (value.startsWith('@') || value.includes('@{'));
const fixedText = (value) => (typeof value === 'string' && value && !isExpression(value) ? value : null);

function grantCollector(store) {
  const tables = new Map(),
    messages = new Set(),
    unresolved = [];
  const mappingOf = (name) => {
    if (!fixedText(name)) return null;
    try {
      return store.resolveMapping(name);
    } catch {
      return null;
    }
  };
  return {
    mappingOf,
    table(entity, operations) {
      const granted = tables.get(entity) ?? new Set();
      for (const operation of operations) granted.add(operation);
      tables.set(entity, granted);
    },
    message: (name) => messages.add(messageName(name)),
    unresolved: (action, reason) => unresolved.push({ action, reason }),
    relationships: (mapping) => store.relationshipsFor(mapping, { dataverse: true }),
    result: () => ({
      grants: [
        ...[...tables.keys()].sort(byName).map((entity) => ({
          entity,
          operations: ORDER.filter((operation) => tables.get(entity).has(operation)),
        })),
        ...[...messages].sort(byName).map((message) => ({ message, operations: ['execute'] })),
      ],
      unresolved,
    }),
  };
}

function expandGrants(out, action, mapping, specs) {
  for (const spec of specs) {
    const relationship = out.relationships(mapping)[spec.navigation];
    const target = relationship && out.mappingOf(relationship.entity);
    if (!target) {
      out.unresolved(action, `The expanded relationship ${spec.navigation} is not known.`);
      continue;
    }
    out.table(target.logicalName, ['read']);
    expandGrants(out, action, target, spec.expand);
  }
}

// ListRecords reads every table its FetchXML or $expand names.
function queryGrants(out, action, mapping, parameters) {
  const { $expand: expand, fetchXml } = parameters;
  if (!expand && !fetchXml) return;
  if (isExpression(expand) || isExpression(fetchXml))
    return out.unresolved(action, 'The query is an expression, so the other tables it reads are not known.');
  try {
    if (fetchXml)
      for (const table of sdkFetchTables(String(fetchXml))) out.table(out.mappingOf(table).logicalName, ['read']);
    else expandGrants(out, action, mapping, parseExpand(String(expand)));
  } catch {
    out.unresolved(action, 'The query names tables that are not known.');
  }
}

// A lookup written as <navigation>@odata.bind reads the bound row.
function bindingGrants(out, action, parameters) {
  const item = parameters.item && typeof parameters.item === 'object' ? parameters.item : {};
  const values = [
    ...Object.entries(item),
    ...Object.entries(parameters)
      .filter(([key]) => key.startsWith('item/'))
      .map(([key, value]) => [key.slice(5), value]),
  ];
  for (const [column, value] of values) {
    if (!column.endsWith('@odata.bind') || value == null) continue;
    const set = /^\/?([a-z_]\w*)\(/i.exec(typeof value === 'string' ? value : '')?.[1];
    const target = out.mappingOf(set);
    if (target) out.table(target.logicalName, ['read']);
    else out.unresolved(action, `The table bound by ${column} is not known.`);
  }
}

// Relate and unrelate rows: the privilege on both tables, then the write (the intersect row, or the lookup column).
function associationGrants(out, action, mapping, operationId, parameters) {
  const associate = operationId === 'AssociateEntities',
    operation = associate ? 'associate' : 'disassociate';
  out.table(mapping.logicalName, [operation]);
  const schemaName = fixedText(parameters.associationEntityRelationship)?.toLowerCase();
  const relationship = Object.values(out.relationships(mapping)).find(
    (candidate) => candidate.schemaName?.toLowerCase() === schemaName,
  );
  if (!relationship) return out.unresolved(action, 'The relationship is not known.');
  out.table(relationship.entity, [operation]);
  if (relationship.intersect) out.table(relationship.intersect.entity, [associate ? 'create' : 'delete']);
  else out.table(relationship.many === false ? mapping.logicalName : relationship.entity, ['update']);
}

function actionGrants(out, action, call, parameters) {
  const operationId = call.operationId;
  if (['PerformBoundAction', 'PerformUnboundAction'].includes(operationId)) {
    const message = fixedText(parameters.actionName);
    if (message) out.message(message);
    else out.unresolved(action, 'The action name is an expression.');
  }
  const association = ['AssociateEntities', 'DisassociateEntities'].includes(operationId);
  if (!association && !Object.hasOwn(TABLE_OPERATIONS, operationId)) return;
  const mapping = out.mappingOf(parameters.entityName);
  if (!mapping) return out.unresolved(action, 'The table is not known.');
  if (association) return associationGrants(out, action, mapping, operationId, parameters);
  out.table(mapping.logicalName, TABLE_OPERATIONS[operationId]);
  if (operationId === 'ListRecords') queryGrants(out, action, mapping, parameters);
  bindingGrants(out, action, parameters);
}

const childMaps = (action, key) => [
  [action.actions, key + '/'],
  [action.else?.actions, key + '/else/'],
  [action.default?.actions, key + '/default/'],
  ...Object.entries(action.cases ?? {}).map(([name, branch]) => [branch?.actions, `${key}/case:${name}/`]),
];

// A mocked or disabled action (and its branches) runs nothing, so it needs no grant.
function actionMapGrants(out, map, steps, prefix = '', depth = 0) {
  if (depth > 16) return;
  for (const [name, action] of Object.entries(map ?? {})) {
    const key = prefix + name;
    if (!action || typeof action !== 'object' || ['mock', 'disabled'].includes(steps[key]?.mode)) continue;
    const host = action.type === 'OpenApiConnection' ? action.inputs?.host : null;
    if (String(host?.apiId ?? '').endsWith(DATAVERSE_API)) actionGrants(out, key, host, action.inputs.parameters ?? {});
    for (const [children, path] of childMaps(action, key)) actionMapGrants(out, children, steps, path, depth + 1);
  }
}

/**
 * The grants a flow definition needs: { grants: [{ entity, operations } | { message, operations: ['execute'] }],
 * unresolved: [{ action, reason }] }. steps are the flow's action overrides; store resolves tables and relationships.
 */
export function flowGrants(definition, { store, steps = {} }) {
  const out = grantCollector(store);
  const trigger = inspectFlowTrigger(definition);
  if (trigger.kind === 'dataverse' && trigger.supported) {
    const mapping = out.mappingOf(trigger.table);
    if (mapping) out.table(mapping.logicalName, ['read']);
    else out.unresolved(Object.keys(definition.triggers)[0], 'The table is not known.');
  }
  actionMapGrants(out, definition?.actions, steps);
  return out.result();
}
