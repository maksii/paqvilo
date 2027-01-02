// Record messages of the simulated Dataverse Web API: the Merge action and the
// InitializeFrom, CalculateRollupField, IsValidStateTransition and FormatAddress
// functions. install(api) registers them with the operation registry; each handler
// authorizes through api.principals and writes through api.store inside api.change.
// Stored lookups are { id, logical_name, name } objects; exported metadata keeps column
// facts under columnMetadata. Secured columns pass through api.fieldSecurity?.mask.
import { DataError } from './data-error.mjs';
import { parseEntityReference } from './entity-reference.mjs';
import { LINKED_JSON_TYPE } from './dataverse-json-response.mjs';
import { contextUrl, preferenceApplied } from './dataverse-odata.mjs';
import { relationshipsOf } from './dataverse-standard.mjs';
import { requireMergePrivilege } from './dataverse-security.mjs';
import {
  entryMessageActive,
  mergeChanges,
  recordSharingChange,
  runEntryMessage,
  writeMerge,
} from './plugin-platform-messages.mjs';
import { recordToSdkEntity } from './plugin-clr.mjs';
import { metadataCacheMiss, unsupportedTable } from './dataverse-operation-signatures.mjs';

// Microsoft Learn: Merge table rows using the Web API (lead and incident require their Dynamics apps).
const MERGE_TABLES = new Set(['account', 'contact', 'lead', 'incident']);
const FIELD_TYPE_FLAG = {
  ValidForCreate: 'validForCreate',
  ValidForUpdate: 'validForUpdate',
  ValidForRead: 'validForRead',
};
// TargetFieldType enum: All = 0, ValidForCreate = 1, ValidForUpdate = 2, ValidForRead = 3.
const TARGET_FIELD_TYPES = ['All', 'ValidForCreate', 'ValidForUpdate', 'ValidForRead'];
const LOOKUP_TYPES = new Set(['lookup', 'customer', 'owner']);
const ROLLUP_SOURCE_TYPE = 2;
const EDM_OBJECT = 'EdmEntityObject passed should have the key property value set.';
// A typed object without its key (live cov6-operations 1797653526063 r6-merge-reference-refusals: 400 0x80060888).
const keyless = () =>
  new DataError('EdmEntityObject passed has neither primary or alternate key values set.', 400, 'InvalidRequest', {
    innerCode: '0x80060888',
  });
// 0x80040203 is a guess for every 400 below; the reference pages give no inner codes.
const INVALID = '0x80040203';

const invalid = (message, innerCode = INVALID) => new DataError(message, 400, 'InvalidRequest', { innerCode });
const notFound = (logical, id) =>
  new DataError(`${logical} With Id = ${id} Does Not Exist`, 404, 'NotFound', { id, innerCode: '0x80040217' });
const refId = (value) => (value !== null && typeof value === 'object' ? value.id : value);
const sameId = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase() && a != null && b != null;
const enumValue = (value) => (value !== null && typeof value === 'object' ? value.Value : value);
const logicalOf = (type) => /^#?Microsoft\.Dynamics\.CRM\.(\w+)$/.exec(String(type ?? ''))?.[1] ?? null;
const stripOrigin = (text) =>
  text
    .trim()
    .replace(/^https?:\/\/[^/]+/i, '')
    .replace(/^\/?api\/data\/v\d+\.\d+\//i, '');
const contextFor = (ctx, suffix) => contextUrl(ctx.origin, ctx.version, suffix);
const write = (api, fn) => api.change(() => api.store.transact(fn, { incremental: true }));
const authorize = (api, ctx, mapping, operation, row) =>
  api.principals.authorize({ user: ctx.user, entity: mapping.logicalName, operation, row, mapping });
// Exported metadata nests column facts under columnMetadata; runtime definitions may hold them at the top level.
const facts = (definition) => ({ ...definition, ...definition?.columnMetadata });
const fieldOf = (api, mapping, column) =>
  facts(api.store.fieldDefinition(mapping.logicalName, column, api.metadataFields));
// Secured columns the caller cannot read are nulled; without a fieldSecurity module the row passes through.
// Every use is an answer the caller receives, so masking rules apply as on a collection read (no UnMaskedData here).
const maskRow = (api, ctx, logical, row) =>
  api.fieldSecurity?.mask?.(ctx.user, logical, row, { view: { unmask: false, single: false } }) ?? row;

// Entity-typed object: @odata.type names the table, its key column carries the id.
function typedRef(api, value, allowed = null) {
  const logical = logicalOf(value?.['@odata.type']);
  if (!logical) throw invalid(EDM_OBJECT);
  if (allowed && !allowed.has(logical)) throw unsupportedTable('Merge', logical);
  const mapping = api.store.resolveMapping(logical);
  if (value[mapping.idColumn] == null) throw keyless();
  return { mapping, id: String(value[mapping.idColumn]) };
}

// Entity reference parameter: an @odata.id string or object, or a typed object.
function referenceOf(api, value, name) {
  if (value && typeof value === 'object' && value['@odata.id'] === undefined) return typedRef(api, value);
  const ref = parseEntityReference(
    stripOrigin(String((value && typeof value === 'object' ? value['@odata.id'] : value) ?? '')),
  );
  if (!ref) throw invalid(`The ${name} parameter is not an entity reference.`, '0x80048d19');
  return { mapping: api.store.resolveMapping(ref.set), id: ref.id };
}

function rowOf(api, mapping, id) {
  const row = api.store.tableRows(mapping.logicalName).find((item) => sameId(item[mapping.idColumn], id));
  if (!row) throw notFound(mapping.logicalName, id);
  return row;
}

// The navigation on `child` that points at `parent` (optionally through column `column`); undefined when none.
function lookupNav(api, child, parent, column = null) {
  return Object.entries(relationshipsOf(api.store, child.logicalName, child.relationships)).find(
    ([key, rel]) => rel.entity === parent && !rel.many && (column == null || (rel.from ?? key) === column),
  )?.[0];
}

// "<nav>@odata.bind" on a many:false navigation of the mapping; null for any other key.
function lookupBindNav(api, mapping, name) {
  const nav = /^(\w+)@odata\.bind$/.exec(name)?.[1];
  const relationships = relationshipsOf(api.store, mapping.logicalName, mapping.relationships);
  return nav && Object.hasOwn(relationships, nav) && !relationships[nav].many ? nav : null;
}

// The entitymap/attributemap column names are not documented; they are guesses.
function attributeMaps(api, source, target) {
  const ids = new Set(
    api.store
      .tableRows('entitymap')
      .filter((row) => row.sourceentityname === source && row.targetentityname === target)
      .map((row) => String(refId(row.entitymapid)).toLowerCase()),
  );
  return api.store
    .tableRows('attributemap')
    .filter((row) => ids.has(String(refId(row.entitymapid)).toLowerCase()))
    .map((row) => [row.sourceattributename, row.targetattributename]);
}

function hasEntityMap(api, source, target) {
  return (
    Boolean(lookupNav(api, target, source)) ||
    api.store
      .tableRows('entitymap')
      .some((row) => row.sourceentityname === source && row.targetentityname === target.logicalName)
  );
}

// Assumed: validForUpdate and validForRead follow the validForCreate flag name on metadata definitions.
function allowedFor(api, mapping, column, fieldType) {
  if (fieldType === 'All') return true;
  return fieldOf(api, mapping, column)[FIELD_TYPE_FLAG[fieldType]] ?? true;
}

// Accepts the enum name, the enum value (0-3) or the qualified name, e.g. Microsoft.Dynamics.CRM.TargetFieldType'ValidForCreate'.
function fieldTypeOf(value) {
  const text = String(value ?? '').replace(/^.*'(\w+)'$/, '$1');
  if (/^[0-3]$/.test(text)) return TARGET_FIELD_TYPES[Number(text)];
  if (TARGET_FIELD_TYPES.includes(text)) return text;
  throw invalid(`The TargetFieldType ${value} is not valid.`);
}

const BOOLEAN_TEXT = { true: true, false: false };
// Merge: the target gains the subordinate's empty values and UpdateContent; the subordinate
// is deactivated, takes masterid when declared, and its child rows move to the target.
async function merge(api, ctx) {
  let body = ctx.body ?? {};
  const target = typedRef(api, body.Target, MERGE_TABLES);
  const subordinate = typedRef(api, body.Subordinate, MERGE_TABLES);
  // The target row is read before the tables are compared (live cov6-operations 1797653526063
  // r6-merge-reference-refusals.mixed-tables: an absent account Target answers 404). Assumed: the same-table rule.
  rowOf(api, target.mapping, target.id);
  if (target.mapping.logicalName !== subordinate.mapping.logicalName)
    throw invalid('Target and Subordinate must be records of the same table.');
  // Live cov4-operations 1797644103755 r4-merge-guessed-refusals.
  if (sameId(target.id, subordinate.id))
    throw invalid('Merge cannot be performed on master and sub-entities that are identical.', '0x80045305');
  // The reader takes the boolean written as a string too (live r4-merge-guessed-refusals.parenting-checks-string: 204).
  const performParentingChecks = BOOLEAN_TEXT[body.PerformParentingChecks] ?? body.PerformParentingChecks;
  if (typeof performParentingChecks !== 'boolean') throw invalid('The PerformParentingChecks parameter is required.');
  body = { ...body, PerformParentingChecks: performParentingChecks };
  const { mapping } = target;
  requireMergePrivilege(api.store, api.principals, ctx.user, mapping.logicalName);
  // Merge runs its own plug-in pipeline around the merge (Target, SubordinateId, PerformParentingChecks, UpdateContent),
  // with the table as PrimaryEntityName; the writes below are its main operation's (recorded native mergeAccount).
  // One transaction holds the pipeline and the writes, so a failing step undoes the merge.
  const updateColumns = Object.fromEntries(
    Object.entries(body.UpdateContent ?? {}).filter(([name]) => !name.includes('@')),
  );
  if (entryMessageActive(api.store, 'Merge', mapping.logicalName, ctx))
    return write(api, () =>
      runEntryMessage(api.store, {
        message: 'Merge',
        entity: mapping.logicalName,
        id: target.id,
        inputs: {
          Target: { $type: 'EntityReference', logicalName: mapping.logicalName, id: target.id, name: null },
          SubordinateId: { $type: 'Guid', value: subordinate.id },
          PerformParentingChecks: body.PerformParentingChecks,
          // Native mergeAccount: UpdateContent is null when the request's UpdateContent carries only '@odata.type'.
          UpdateContent: Object.keys(updateColumns).length
            ? recordToSdkEntity(api.store, mapping.logicalName, updateColumns)
            : null,
        },
        context: ctx,
        // An image registered on SubordinateId holds the subordinate row (native mergeAccount).
        imageRecords: { SubordinateId: subordinate.id },
        // The merge records a principalobjectaccess change with POADistributionChanged 1 before its writes (native
        // mergeAccount: Update/20 < Merge/30 already lists it).
        main: () => {
          recordSharingChange(api.store, null, 1);
          return mergeRows(api, ctx, body, target, subordinate, (fn) => fn()).then(() => ({}));
        },
      }),
    ).then(() => ({ status: 204 }));
  await mergeRows(api, ctx, body, target, subordinate);
  return { status: 204 };
}

// Check the hierarchy against a Web API lookup binding as well as the SDK's stored reference form.
function boundMergeParent(api, mapping, content) {
  const relations = relationshipsOf(api.store, mapping.logicalName, mapping.relationships);
  for (const [name, value] of Object.entries(content)) {
    const nav = lookupBindNav(api, mapping, name);
    if (!nav) continue;
    const rel = relations[nav];
    if (!['parentaccountid', 'parentcustomerid'].includes(rel.from ?? nav)) continue;
    if (value === null) return null;
    const ref = parseEntityReference(value);
    if (ref) return { id: ref.id, logical_name: rel.entity };
  }
  return undefined;
}

// What a merge writes, decided on the rows as they are now and authorized: the target gains the subordinate's empty values
// and UpdateContent, the subordinate is deactivated, and its children move to the target.
function plannedMerge(api, ctx, body, target, subordinate) {
  const { mapping } = target;
  const fields = api.store.fieldDefinitions(mapping.logicalName, api.metadataFields);
  const targetRow = rowOf(api, mapping, target.id);
  const subRow = rowOf(api, mapping, subordinate.id);
  // Check update on both records and append on moved children before writing.
  authorize(api, ctx, mapping, 'update', targetRow);
  authorize(api, ctx, mapping, 'update', subRow);
  const contentAllowed = (name) =>
    !name.startsWith('@') &&
    name !== mapping.idColumn &&
    (Object.hasOwn(fields, name) || lookupBindNav(api, mapping, name) !== null);
  const content = Object.fromEntries(Object.entries(body.UpdateContent ?? {}).filter(([name]) => contentAllowed(name)));
  const changes = mergeChanges(api.store, mapping, targetRow, subRow, {
    content,
    boundParent: boundMergeParent(api, mapping, content),
    performParentingChecks: body.PerformParentingChecks,
    metadataFields: api.metadataFields,
  });
  for (const child of changes.children) authorize(api, ctx, child.childMapping, 'append', child.row);
  return changes;
}

async function mergeRows(api, ctx, body, target, subordinate, transact = (fn) => write(api, fn)) {
  const { mapping } = target;
  // The writes run the record pipeline (hooks, column security, audit, plug-in steps, modifiedby and version stamps);
  // the privileges were checked before. Without an organization (a bare store) there is no pipeline to run.
  // The main operation's Updates: PreOperation and PostOperation only, no ConcurrencyBehavior and no nested
  // SetStateDynamicEntity for the deactivated subordinate (recorded native mergeAccount).
  const writeOptions = { skipPreValidation: true, omitConcurrencyBehavior: true, stateMessage: false };
  const updated = (logical, id, data) =>
    api.records?.updateInternal
      ? api.records.updateInternal(ctx, logical, id, data, { authorized: true, writeOptions })
      : api.store.updateRecordAsync(logical, id, data, ctx.identity, writeOptions);
  await transact(async () => {
    const pair = [target, subordinate].map(({ id }) => [mapping.logicalName, id]);
    await api.store.claimRows(pair, { readsAgain: true });
    // Another request can hold a child. After a wait for it the rows are read, authorized and compared again.
    const childrenOf = ({ children }) =>
      children.map(({ childMapping, row }) => [childMapping.logicalName, row[childMapping.idColumn]]);
    let changes = plannedMerge(api, ctx, body, target, subordinate);
    while (await api.store.claimRows([...pair, ...childrenOf(changes)], { readsAgain: true }))
      changes = plannedMerge(api, ctx, body, target, subordinate);
    return writeMerge(
      api.store,
      { mapping, changes, identity: ctx.identity, awaitIo: true },
      {
        update: (id, data) => updated(mapping.logicalName, id, data),
        moveChild: ({ childMapping, row, rel }) =>
          updated(childMapping.logicalName, row[childMapping.idColumn], {
            [`${lookupNav(api, childMapping, mapping.logicalName, rel.to) ?? rel.to}@odata.bind`]: `${mapping.entitySet}(${target.id})`,
          }),
      },
    );
  });
}

// InitializeFrom: the new record's data as a body; the parental lookup bind comes first.
// A stored lookup on the source becomes its navigation bind on the target. Synchronous: a plug-in's SDK Execute calls it too.
function initializeFrom(api, ctx) {
  const params = ctx.params ?? {};
  // The target table is looked up in the metadata cache before the source row (recorded native InitializeFrom.absent).
  const targetName = String(params.TargetEntityName ?? '');
  let target;
  try {
    target = api.store.resolveMapping(targetName);
  } catch (error) {
    if (error?.code !== 'UnknownEntity') throw error;
    throw metadataCacheMiss(api.store, targetName);
  }
  const source = referenceOf(api, params.EntityMoniker, 'EntityMoniker');
  const fieldType = fieldTypeOf(params.TargetFieldType);
  // A pair without a map is refused: a one-to-many relationship maps its two tables, as an entitymap row does (live
  // cov-operations initialize-from-unmapped-target).
  if (!hasEntityMap(api, source.mapping.logicalName, target))
    throw invalid('There is no entity map defined for the given entities', '0x80040e01');
  const sourceRow = rowOf(api, source.mapping, source.id);
  authorize(api, ctx, source.mapping, 'read', sourceRow);
  // Secured source columns the caller cannot read are not copied.
  const visible = maskRow(api, ctx, source.mapping.logicalName, sourceRow);

  const data = {};
  if (String(params.SkipParentalRelationshipMapping) !== 'true') {
    const nav = lookupNav(api, target, source.mapping.logicalName);
    if (nav) data[`${nav}@odata.bind`] = `${source.mapping.entitySet}(${source.id})`;
  }
  for (const [from, to] of attributeMaps(api, source.mapping.logicalName, target.logicalName)) {
    const value = visible[from];
    if (value == null || !allowedFor(api, target, to, fieldType)) continue;
    const field = fieldOf(api, target, to);
    if (LOOKUP_TYPES.has(field.dataverseType) && typeof value === 'object' && value.id != null && value.logical_name) {
      const nav = lookupNav(api, target, value.logical_name, to) ?? to;
      data[`${nav}@odata.bind`] = `${api.store.resolveMapping(value.logical_name).entitySet}(${value.id})`;
    } else {
      data[to] = value;
    }
  }
  return {
    status: 200,
    // The row is answered as a created row's representation, whatever the request prefers (live InitializeFrom.success).
    headers: {
      'Content-Type': LINKED_JSON_TYPE,
      'Preference-Applied': preferenceApplied({ ...ctx.prefer, representation: true }),
    },
    body: {
      '@odata.context': contextFor(ctx, `${target.entitySet}/$entity`),
      '@odata.type': `#Microsoft.Dynamics.CRM.${target.logicalName}`,
      ...maskRow(api, ctx, target.logicalName, data),
    },
  };
}

// CalculateRollupField: recalculates through api.rollups.recalculate when dataverse-rollup.mjs is installed; otherwise reruns
// the column's FetchXML aggregate and stores the value with its date and state.
// Reads under the read privilege and keeps modifiedon. ponytail: the aggregate itself ignores FLS.
// The {id} placeholder, the aggregate alias convention and the Calculated state (1) are assumed.
async function calculateRollupField(api, ctx) {
  const params = ctx.params ?? {};
  const target = referenceOf(api, params.Target, 'Target');
  const name = String(params.FieldName ?? '');
  const { mapping } = target;
  // An unknown column is the metadata cache's refusal, before the row is read (recorded native CalculateRollupField.absent).
  if (!Object.hasOwn(api.store.fieldDefinitions(mapping.logicalName, api.metadataFields), name))
    throw new DataError(
      `'${mapping.logicalName}' entity doesn't contain attribute with Name = '${name}' and NameMapping = 'Platform' (look up attribute by name is case-sensitive).`,
      400,
      'InvalidFetchXml',
      { innerCode: '0x80041103', entity: mapping.logicalName, attribute: name },
    );
  const row = rowOf(api, mapping, target.id);
  const definition = fieldOf(api, mapping, name);
  if (Number(enumValue(definition.sourceType)) !== ROLLUP_SOURCE_TYPE || !definition.formulaDefinition)
    // The column's own type names it (live cov-writes-defs writes.rollup-column-write.calculate-other).
    throw new DataError(
      `Field ${name} of type ${definition.dataverseType} does not support Recalculate action. Recalculate action can only be invoked for rollup field.`,
      400,
      'InvalidRequest',
      { innerCode: '0x80060554' },
    );
  authorize(api, ctx, mapping, 'read', row);

  // dataverse-rollup.mjs, when installed, owns the evaluation (pack rollups, its subset parser and the state-2 diagnostics).
  let result;
  if (api.rollups?.recalculate)
    result = await api.rollups.recalculate(mapping.logicalName, row[mapping.idColumn], name);
  else {
    const answer = await api.store.fetchXml(definition.formulaDefinition.replaceAll('{id}', target.id), ctx.identity);
    result = {
      value: answer.entities?.[0]?.[name] ?? null,
      date: new Date(api.clock ? api.clock() : Date.now()).toISOString(),
      state: 1,
    };
    const values = { [name]: result.value, [`${name}_date`]: result.date, [`${name}_state`]: result.state };
    const kept = { systemColumns: { modifiedon: row.modifiedon } };
    await write(api, () =>
      api.records?.updateInternal
        ? api.records.updateInternal(ctx, mapping.logicalName, row[mapping.idColumn], values, {
            authorized: true,
            writeOptions: kept,
          })
        : api.store.updateRecordAsync(mapping.logicalName, row[mapping.idColumn], values, ctx.identity, kept),
    );
  }
  // A null result (MIN, MAX or a date over no children) is absent from the response, as hosted runs answer it.
  const payload = maskRow(api, ctx, mapping.logicalName, {
    [mapping.idColumn]: row[mapping.idColumn],
    ...(result.value === null ? {} : { [name]: result.value }),
    [`${name}_date`]: result.date,
    [`${name}_state`]: result.state,
  });
  // The recalculated row is answered as a representation, whatever the request prefers (live cov-writes-defs
  // writes.rollup-column-write.calculate).
  return {
    status: 200,
    headers: { 'Preference-Applied': preferenceApplied({ ...ctx.prefer, representation: true }) },
    body: { '@odata.context': contextFor(ctx, `${mapping.entitySet}/$entity`), ...payload },
  };
}

// IsValidStateTransition: a table that enforces state transitions answers 200 with IsValid null, for an allowed target, a
// refused one, the current status and a status of the other state alike (recorded 2026-12-23, two runs).
// NewState is the statecode value as a string, or the invariant name or label of that statecode option.
// Exported: dataverse-state-transitions.mjs calls this evaluator for the tables its configuration names.
// NewState names a statecode option; an unknown one is state -1, refused before the row is read. A table that does not
// enforce state transitions refuses the message (405) for any valid state (recorded native IsValidStateTransition.absent
// and .success). The enforced option overrides the table's metadata flag (dataverse-state-transitions.mjs).
export async function isValidStateTransition(api, ctx, { enforced: enforcedOption } = {}) {
  const params = ctx.params ?? {};
  const entity = referenceOf(api, params.Entity, 'Entity');
  const states = fieldOf(api, entity.mapping, 'statecode').options ?? [];
  const named = String(params.NewState ?? '').toLowerCase();
  const proposed = states.find(
    (option) =>
      String(option.value) === named ||
      [option.invariantName, option.label].some((name) => name != null && String(name).toLowerCase() === named),
  );
  if (!proposed)
    throw new DataError(
      `-1 is not a valid state code on ${entity.mapping.logicalName} with Id ${entity.id}.`,
      400,
      'InvalidValue',
      { innerCode: '0x80048408' },
    );
  const enforced = enforcedOption ?? entity.mapping.dataverseMetadata?.EnforceStateTransitions === true;
  if (!enforced)
    throw new DataError(
      `This message can not be used to check the state transition of ${entity.mapping.logicalName} to ${proposed.value}.`,
      405,
      'InvalidRequest',
      { innerCode: '0x8004023b' },
    );
  const row = rowOf(api, entity.mapping, entity.id);
  authorize(api, ctx, entity.mapping, 'read', row);

  const options = fieldOf(api, entity.mapping, 'statuscode').options ?? [];
  const status = Number(params.NewStatus);
  // 0x8004F00E (InvalidStateCodeStatusCode) for an unknown status is a guess (0x80044331 is StringLengthTooLong, not a status error).
  if (!options.some((option) => Number(option.value) === status))
    throw new DataError(
      `The status ${params.NewStatus} is not valid for ${entity.mapping.logicalName}.`,
      400,
      'InvalidValue',
      { innerCode: '0x8004F00E' },
    );
  return {
    status: 200,
    body: {
      '@odata.context': contextFor(ctx, 'Microsoft.Dynamics.CRM.IsValidStateTransitionResponse'),
      IsValid: null,
    },
  };
}

// The address layout by country name: recorded native FormatAddress answers give the US layout (street; city, state and
// postal code; country) for an unknown country and the postal code before the city for Norway.
// ponytail: other countries the platform formats in their own way take the US layout here.
const ADDRESS_LAYOUTS = {
  norway: (line1, city, _state, postal, country) => `${line1}\r\n${postal} ${city}\r\n${country}`,
};
const usLayout = (line1, city, state, postal, country) => `${line1}\r\n${city}, ${state} ${postal}\r\n${country}`;
async function formatAddress(api, ctx) {
  const params = ctx.params ?? {};
  const [line1, city, state, postal, country] = ['Line1', 'City', 'StateOrProvince', 'PostalCode', 'Country'].map(
    (name) => {
      if (params[name] == null) throw invalid(`The ${name} parameter is required.`);
      return String(params[name]);
    },
  );
  return {
    status: 200,
    body: {
      '@odata.context': contextFor(ctx, 'Microsoft.Dynamics.CRM.FormatAddressResponse'),
      Address: (ADDRESS_LAYOUTS[country.trim().toLowerCase()] ?? usLayout)(line1, city, state, postal, country),
    },
  };
}

// CSDL per operation; the registry joins the fragments into the service schema.
// The mscrm entity and enum names are assumed to be declared elsewhere in the schema.
const csdlOf = (tag, name, parameters, returns = null) =>
  [
    `<${tag} Name="${name}">`,
    ...parameters.map(([param, type]) => `  <Parameter Name="${param}" Type="${type}" />`),
    ...(returns ? [`  <ReturnType Type="${returns}" Nullable="false" />`] : []),
    `</${tag}>`,
  ].join('\n');
const responseType = (name, property, type) =>
  `<ComplexType Name="${name}Response"><Property Name="${property}" Type="${type}" /></ComplexType>`;
const CSDL = {
  Merge: csdlOf('Action', 'Merge', [
    ['Target', 'mscrm.crmbaseentity'],
    ['Subordinate', 'mscrm.crmbaseentity'],
    ['UpdateContent', 'mscrm.crmbaseentity'],
    ['PerformParentingChecks', 'Edm.Boolean'],
  ]),
  InitializeFrom: [
    '<EnumType Name="TargetFieldType"><Member Name="All" Value="0" /><Member Name="ValidForCreate" Value="1" /><Member Name="ValidForUpdate" Value="2" /><Member Name="ValidForRead" Value="3" /></EnumType>',
    csdlOf(
      'Function',
      'InitializeFrom',
      [
        ['EntityMoniker', 'mscrm.crmbaseentity'],
        ['TargetEntityName', 'Edm.String'],
        ['TargetFieldType', 'mscrm.TargetFieldType'],
        ['SkipParentalRelationshipMapping', 'Edm.Boolean'],
      ],
      'mscrm.crmbaseentity',
    ),
  ].join('\n'),
  CalculateRollupField: csdlOf(
    'Function',
    'CalculateRollupField',
    [
      ['Target', 'mscrm.crmbaseentity'],
      ['FieldName', 'Edm.String'],
    ],
    'mscrm.crmbaseentity',
  ),
  IsValidStateTransition: [
    responseType('IsValidStateTransition', 'IsValid', 'Edm.Boolean'),
    csdlOf(
      'Function',
      'IsValidStateTransition',
      [
        ['Entity', 'mscrm.crmbaseentity'],
        ['NewState', 'Edm.String'],
        ['NewStatus', 'Edm.Int32'],
      ],
      'mscrm.IsValidStateTransitionResponse',
    ),
  ].join('\n'),
  FormatAddress: [
    responseType('FormatAddress', 'Address', 'Edm.String'),
    csdlOf(
      'Function',
      'FormatAddress',
      [
        ['Line1', 'Edm.String'],
        ['City', 'Edm.String'],
        ['StateOrProvince', 'Edm.String'],
        ['PostalCode', 'Edm.String'],
        ['Country', 'Edm.String'],
      ],
      'mscrm.FormatAddressResponse',
    ),
  ].join('\n'),
};

export function install(api) {
  const register = (name, kind, handle, csdl, extra = {}) =>
    api.registry.register({ name, kind, binding: 'unbound', handle: handle.bind(null, api), csdl, ...extra });
  register('Merge', 'action', merge, CSDL.Merge, { ownPipeline: true });
  register('InitializeFrom', 'function', initializeFrom, CSDL.InitializeFrom);
  register('CalculateRollupField', 'function', calculateRollupField, CSDL.CalculateRollupField);
  // dataverse-state-transitions.mjs answers through api.stateTransitions.isValid (which calls this evaluator) when installed.
  register(
    'IsValidStateTransition',
    'function',
    (api, ctx) => api.stateTransitions?.isValid?.(ctx) ?? isValidStateTransition(api, ctx),
    CSDL.IsValidStateTransition,
  );
  register('FormatAddress', 'function', formatAddress, CSDL.FormatAddress);
}

/** Capability record for the capability registry; dataverse-extensions.mjs adds the operations install registered. */
function describe() {
  return {
    name: 'record-messages',
    version: 1,
    kind: 'dataverse-extension',
    level: 'behaviour',
    operations: [
      {
        name: 'FormatAddress',
        level: 'contract',
        reason: 'US layout, and Norway as recorded; other countries take the US layout.',
      },
    ],
    requires: [],
    principal: 'caller',
    stateOwner: 'store',
    lifecycle: 'per-request',
  };
}

export const EXTENSION = { name: 'record-messages', install, describe };
