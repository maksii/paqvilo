import { DataError } from './data-error.mjs';
import { handoffPluginResponse } from './plugin-response.mjs';
import { assertReferenceTable, missingReference } from './reference-target.mjs';
import { withoutPrivileges } from './dataverse-security.mjs';
const fail = (message, code = 'LocalSdkRelationshipUnsupported', status = 501) => {
  throw new DataError(message, status, code);
};
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const validId = (value, allowLocalIds) =>
  typeof value === 'string' && (uuid.test(value) || (allowLocalIds && value.trim().length > 0));
const RELATED_REFERENCES = 'Related SDK references must have unique valid IDs and one exact target table.';
const scalar = (value) => (value && typeof value === 'object' && value.id ? value.id : value);
/** SDK schema names are not navigation properties. Select one source-defined
 * direction, retaining explicit EntityRole for self-referential relationships. */
/**
 * The SDK EntityRole a navigation stands for. A self-referencing many-to-many relationship's Entity1 navigation (named
 * as the relationship) is Referencing (recorded native associate: POST <set>(id)/<schema>/$ref), its partner Referenced;
 * a non-reflexive many-to-many navigation has no role. An explicit sdkEntityRole on the relationship wins.
 */
export function navigationRole(mapping, navigation, rel) {
  // A one-to-many collection navigation (the referenced side) is Referenced (recorded native relationsReads).
  if (rel && !rel.intersect) return rel.many === false ? null : 'Referenced';
  if (!rel?.intersect || rel.entity !== mapping.logicalName) return null;
  if (rel.sdkEntityRole) return rel.sdkEntityRole;
  const schema = String(rel.schemaName ?? '').toLowerCase();
  if (String(navigation).toLowerCase() === schema) return 'Referencing';
  if (String(rel.partner ?? '').toLowerCase() === schema) return 'Referenced';
  return null;
}

// The rows of a many-to-many relationship are looked up in its other table, whatever table the references name.
function relatedReferences(store, related, rel) {
  if (!rel.intersect) return related;
  for (const { logicalName } of related.values)
    if (logicalName !== rel.entity) assertReferenceTable(store, logicalName);
  return { ...related, values: related.values.map((ref) => ({ ...ref, logicalName: rel.entity })) };
}

export function associationBinding(
  store,
  entity,
  relationship,
  related,
  identity,
  { navigationFallback = false, allowLocalIds = false, preferredNavigation } = {},
) {
  if (
    relationship?.$type !== 'Relationship' ||
    typeof relationship.schemaName !== 'string' ||
    !relationship.schemaName.trim() ||
    related?.$type !== 'EntityReferenceCollection' ||
    !Array.isArray(related.values) ||
    !related.values.length
  )
    fail('SDK relationship and one or more typed related references are required.');
  if (
    related.values.some((ref) => ref?.$type !== 'EntityReference' || !validId(ref.id, allowLocalIds)) ||
    new Set(related.values.map((ref) => ref.id.toLowerCase())).size !== related.values.length
  )
    fail(RELATED_REFERENCES, 'LocalSdkRelationshipInput', 400);
  const mapping = store.resolveMapping(entity),
    role = relationship.primaryEntityRole;
  if (role !== null && role !== undefined && !['Referencing', 'Referenced'].includes(role))
    fail('SDK EntityRole is not supported.');
  let candidates = Object.entries(store.relationshipsFor(mapping, identity)).filter(
    ([navigation, rel]) =>
      (rel.schemaName ?? (navigationFallback ? navigation : null))?.toLowerCase() ===
        relationship.schemaName.toLowerCase() &&
      (rel.intersect || rel.entity === related.values[0].logicalName) &&
      (!role ||
        (!rel.intersect && role === (rel.many === false ? 'Referencing' : 'Referenced')) ||
        (rel.intersect && navigationRole(mapping, navigation, rel) === role)),
  );
  // A Web API navigation already resolves a source-defined direction. Retain
  // that binding when a step changes only its record identities.
  if (preferredNavigation && candidates.some(([navigation]) => navigation === preferredNavigation))
    candidates = candidates.filter(([navigation]) => navigation === preferredNavigation);
  if (candidates.length !== 1)
    fail(
      'SDK relationship schema/direction must resolve to one exact source mapping; self-reference needs source EntityRole metadata.',
    );
  const [navigation, rel] = candidates[0];
  if (!rel.intersect && related.values.some((ref) => ref.logicalName !== rel.entity))
    fail(RELATED_REFERENCES, 'LocalSdkRelationshipInput', 400);
  if (rel.many === false && related.values.length !== 1)
    fail('A referencing lookup accepts one related SDK reference.', 'LocalSdkRelationshipInput', 400);
  return { mapping, navigation, rel, related: relatedReferences(store, related, rel) };
}
export function associationRequestBinding(store, parameters, identity, options) {
  const target = parameters?.Target;
  if (
    target?.$type !== 'EntityReference' ||
    !validId(target.id, options?.allowLocalIds) ||
    typeof target.logicalName !== 'string'
  )
    fail(
      'Association Target must remain a typed entity reference with a valid identity.',
      'LocalSdkRelationshipInput',
      400,
    );
  return {
    ...associationBinding(
      store,
      target.logicalName,
      parameters.Relationship,
      parameters.RelatedEntities,
      identity,
      options,
    ),
    entity: target.logicalName,
    id: target.id,
  };
}

function authorizeIntersectBefore(store, rel, source, records, associate, authorize) {
  // A copy of the intersect table alone (a whole snapshot copied every table for this one).
  const edges = store.snapshot({ tables: [rel.intersect.entity] }).tables[rel.intersect.entity] ?? [];
  for (const row of records) {
    const values = { [rel.intersect.from]: scalar(source[rel.from]), [rel.intersect.to]: scalar(row[rel.to]) };
    const existing = edges.filter((edge) => Object.keys(values).every((key) => scalar(edge[key]) === values[key]));
    for (const edge of existing.length ? existing : [values])
      authorize(rel.intersect.entity, associate ? 'create' : 'delete', edge, { link: true });
  }
}

function authorizeLookupBefore(entity, rel, source, records, associate, authorize) {
  const affected = rel.many === false ? [source] : records;
  for (const row of affected) {
    const table = rel.many === false ? entity : rel.entity,
      column = rel.many === false ? rel.from : rel.to,
      value = scalar(rel.many === false ? records[0][rel.to] : source[rel.from]);
    authorize(table, 'update', row);
    authorize(table, 'update', { ...row, [column]: associate ? value : null });
  }
}

function checkAssociationPermissions({ store, entity, id, rel, related, operation, associate, get, authorize }) {
  const source = get(entity, id),
    records = related.values.map((ref) => get(ref.logicalName, ref.id, missingReference));
  const pair = Boolean(rel.intersect) && withoutPrivileges(store.resolveMapping(rel.intersect.entity));
  authorize(entity, operation, source, { pair });
  for (const row of records) authorize(rel.entity, operation, row, { pair });
  if (rel.intersect) authorizeIntersectBefore(store, rel, source, records, associate, authorize);
  else authorizeLookupBefore(entity, rel, source, records, associate, authorize);
  return { source, records };
}

function authorizeIntersectAfter(store, rel, source, records, authorize) {
  // A copy of the intersect table alone (a whole snapshot copied every table for this one).
  const edges = store.snapshot({ tables: [rel.intersect.entity] }).tables[rel.intersect.entity] ?? [];
  for (const row of records) {
    const values = { [rel.intersect.from]: scalar(source[rel.from]), [rel.intersect.to]: scalar(row[rel.to]) };
    for (const edge of edges)
      if (Object.keys(values).every((key) => scalar(edge[key]) === values[key]))
        authorize(rel.intersect.entity, 'create', edge, { link: true });
  }
}

function authorizeAssociationResult({ store, entity, id, rel, related, source, records, get, authorize, associate }) {
  if (rel.intersect && associate) authorizeIntersectAfter(store, rel, source, records, authorize);
  if (rel.intersect) return;
  const table = rel.many === false ? entity : rel.entity,
    keys = rel.many === false ? [id] : related.values.map((ref) => ref.id);
  for (const key of keys) authorize(table, 'update', get(table, key));
}

function* associationWrites({ store, entity, id, rel, related, mapping, identity, navigation, change, associate }) {
  if (rel.many !== false) {
    for (const ref of related.values) yield change(entity, id, navigation, ref.id, identity, associate);
    return;
  }
  const targetMapping = store.resolveMapping(rel.entity),
    reverse = Object.entries(store.relationshipsFor(targetMapping, identity)).filter(
      ([nav, candidate]) =>
        nav === rel.partner &&
        candidate.schemaName === rel.schemaName &&
        candidate.entity === mapping.logicalName &&
        candidate.many !== false &&
        !candidate.intersect,
    );
  if (reverse.length !== 1) fail('Referencing SDK relationship requires its exact source-defined collection partner.');
  yield change(rel.entity, related.values[0].id, reverse[0][0], id, identity, associate);
}
/** The SDK Associate/Disassociate: explicit grants, plug-in stages 10/20/40 and the store association write. executeAssociation
 * runs them synchronously (a synchronous service endpoint step posts through the synchronous I/O bridge: the SDK inside a
 * plug-in); executeAssociationAsync awaits each stage's post and the related row's update steps (a flow Relate/Unrelate rows
 * action, which is not nested inside a plug-in), so Mirage keeps serving while a receiver answers. */
export function executeAssociation(options) {
  if (!options.store.hasOperationContext())
    return options.store.withOperationContext(() => executeAssociation(options));
  const steps = associationSteps(options, false);
  let next = steps.next();
  while (!next.done) next = steps.next(next.value);
  return next.value;
}
export async function executeAssociationAsync(options) {
  if (!options.store.hasOperationContext())
    return options.store.withOperationContext(() => executeAssociationAsync(options));
  const steps = associationSteps(options, true);
  let next = steps.next();
  while (!next.done) {
    let answer,
      failed = false;
    try {
      answer = await next.value;
    } catch (error) {
      answer = error;
      failed = true;
    }
    next = failed ? steps.throw(answer) : steps.next(answer);
  }
  return next.value;
}
function* associationSteps(
  {
    store,
    entity,
    id,
    relationship,
    related,
    identity,
    authorize,
    associate,
    responseToken,
    bypassCustomPlugins = false,
    bypassCustomAsync = false,
    bypassStepIds = [],
    onRebind,
  },
  awaitIo,
) {
  if (!uuid.test(id)) fail('SDK association requires a valid source ID.', 'LocalSdkRelationshipInput', 400);
  let mapping, rel;
  ({ mapping, rel, related } = associationBinding(store, entity, relationship, related, identity));
  let navigation;
  const operation = associate ? 'associate' : 'disassociate';
  const get = (table, key, missing) => {
    const row = store.get(table, key, identity, { skipPluginRead: true });
    if (!row && missing) throw missing(store.resolveMapping(table), key);
    if (!row) fail('SDK association row not found.', 'NotFound', 404);
    return row;
  };
  let records;
  let { source } = checkAssociationPermissions({
    store,
    entity,
    id,
    rel,
    related,
    operation,
    associate,
    get,
    authorize,
  });
  const parameters = {
      Target: { $type: 'EntityReference', logicalName: mapping.logicalName, id, name: null },
      Relationship: {
        $type: 'Relationship',
        schemaName: relationship.schemaName,
        primaryEntityRole: relationship.primaryEntityRole ?? null,
      },
      RelatedEntities: {
        $type: 'EntityReferenceCollection',
        values: related.values.map((ref) => ({
          $type: 'EntityReference',
          logicalName: ref.logicalName,
          id: ref.id,
          name: ref.name ?? null,
        })),
      },
    },
    holder = structuredClone(source),
    inherited = store.pluginInTransaction;
  let finalFrame;
  const phase = function* (stage) {
    if (stage !== 10) store.pluginInTransaction = true;
    if (
      store.pluginPipeline &&
      store.pluginPipelineActive({ entity: mapping.logicalName, operation, bypassCustomPlugins, bypassStepIds })
    ) {
      const context = {
        entity: mapping.logicalName,
        operation,
        stage,
        associationParameters: parameters,
        ...(rel.intersect ? { intersectEntity: rel.intersect.entity } : {}),
        record: holder,
        identity,
        changedAttributes: [],
        bypassStepIds,
        bypassCustomPlugins,
        ...(awaitIo ? { awaitIo: true } : {}),
      };
      const frame = yield store.pluginPipeline(context);
      finalFrame = frame;
      if (stage === 40) handoffPluginResponse(store, operation, mapping.logicalName, frame, responseToken);
    }
  };
  // Disassociate empties the lookup also when it names another row (recorded 2026-12-24, two runs, over SOAP).
  const options = { bypassCustomPlugins, bypassCustomAsync, bypassStepIds, clearLookup: !associate };
  const change = (...args) =>
    awaitIo ? store.changeAssociationRecordAsync(...args, options) : store.changeAssociationRecord(...args, options);
  try {
    yield* phase(10);
    yield* phase(20);
    ({ mapping, navigation, rel, entity, id, related } = associationRequestBinding(store, parameters, identity));
    ({ source, records } = checkAssociationPermissions({
      store,
      entity,
      id,
      rel,
      related,
      operation,
      associate,
      get,
      authorize,
    }));
    onRebind?.({ mapping, entity, id, navigation, relatedIds: related.values.map((reference) => reference.id) });
    for (const key of Object.keys(holder)) delete holder[key];
    Object.assign(holder, structuredClone(source));
    yield* associationWrites({ store, entity, id, rel, related, mapping, identity, navigation, change, associate });
    authorizeAssociationResult({ store, entity, id, rel, related, source, records, get, authorize, associate });
    yield* phase(40);
    store.recordCommittedEvent(mapping.logicalName, operation, holder, [], {
      target: {},
      associationParameters: parameters,
      identity,
      frame: finalFrame ?? {},
      messageEvent: true,
      bypassCustomAsync,
      bypassStepIds,
    });
    return null;
  } finally {
    store.pluginInTransaction = inherited;
  }
}
