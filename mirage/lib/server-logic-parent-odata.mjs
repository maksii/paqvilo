import { DataError } from './data-error.mjs';
import { parseExpand } from './odata-query.mjs';
import { odataPermissionPathFeatures } from './odata-permission-query.mjs';
import { hostedDataverseFailure } from './server-logic.mjs';

function directContactParent(path) {
  return (
    !path.unresolved &&
    path.parentHops === 1 &&
    path.crossTableLookupHops === 1 &&
    path.terminalScope === 'contact' &&
    !path.identityRelationship
  );
}

// https://olashyn.dev/server-logic-the-good-the-bad-the-ugly/ reports one Parent lookup into a Contact-scoped
// table. The graph alone does not predict a failure. Require a site observation for the specific child table.
function affectedTable(store, identity, mapping, tables, expansions) {
  const table = mapping.logicalName;
  const grants = store.rules(table, 'read', identity);
  if (!grants.length) return false;
  if (tables.includes(table.toLowerCase())) {
    const candidates = grants.filter((grant) => grant.scope !== 'parent' || !grant.relationship?.many);
    const { paths, globalGrant } = odataPermissionPathFeatures({
      table,
      identity,
      permissions: store.portalPermissions ?? store.state.permissions,
      rules: (entity, right) =>
        entity === table && right === 'read' ? candidates : store.rules(entity, right, identity),
    });
    if (!globalGrant && paths.some(directContactParent)) return true;
  }
  return expansions.some(({ navigation, expand }) => {
    const target = mapping.relationships[navigation]?.entity;
    return target && affectedTable(store, identity, store.resolveMapping(target), tables, expand);
  });
}

export function serverLogicParentODataError(store, identity, message, params) {
  const tables = store.observed?.serverLogicParentODataError;
  if (
    !Array.isArray(tables) ||
    !['query', 'get'].includes(message.kind) ||
    !identity ||
    identity.admin ||
    !(identity.contactId || identity.id) ||
    store.state.settings.permissionMode === 'permissive'
  )
    return null;
  const query = Object.fromEntries(params);
  if (query.fetchXml || query.fetchxml) return null;
  try {
    const mapping = store.resolveMapping(message.entitySet);
    if (!affectedTable(store, identity, mapping, tables, parseExpand(query.$expand))) return null;
  } catch (error) {
    // Leave invalid requests to the ordinary read, including its permission check before parsing $expand.
    if (error instanceof DataError) return null;
    throw error;
  }
  const target = message.kind === 'get' ? `${message.entitySet}(${message.id})` : message.entitySet;
  return hostedDataverseFailure(400, 'GET', target, {
    code: '9004010D',
    message: 'Common Data Service error occurred.',
    cdscode: '0x80040216',
    innererror: { code: '0x80040216', message: 'entityRelationshipRole for given navigation property not found' },
  });
}
