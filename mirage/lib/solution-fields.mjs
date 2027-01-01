// Field projections shared by built-in Dataverse tables and imported Solution schemas.
import { pickLabel } from './solution-xml.mjs';
import {
  standardTable,
  standardOptionSet,
  IMPLICIT_SYSTEM_COLUMNS,
  STANDARD_LOOKUP_TARGETS,
} from './solution-standard.mjs';

export const norm = (value) =>
  String(value ?? '')
    .trim()
    .toLowerCase();
export const compact = (object) =>
  Object.fromEntries(
    Object.entries(object).filter(([, value]) => value !== undefined && value !== null && value !== ''),
  );

const SIMPLE_TYPES = {
  memo: 'textarea',
  ntext: 'textarea',
  bit: 'boolean',
  boolean: 'boolean',
  picklist: 'number',
  state: 'number',
  status: 'number',
  int: 'number',
  decimal: 'number',
  float: 'number',
  money: 'number',
  datetime: 'date',
  lookup: 'lookup',
  customer: 'lookup',
  owner: 'lookup',
};

/**
 * Exported column facts behind the platform's AttributeMetadata (entity-grid-data echoes
 * them per record): the column's own properties and its local or global option set.
 */
function columnMetadataFacts(tableName, attribute, globalSet) {
  if (attribute.implicit || attribute.intersectTarget) return undefined;
  const {
    source: _s, // NOSONAR: binding is excluded from the rest object or is a placeholder
    sources: _ss, // NOSONAR: binding is excluded from the rest object or is a placeholder
    name: _n, // NOSONAR: binding is excluded from the rest object or is a placeholder
    formulaDefinitionSource: _fs, // NOSONAR: binding is excluded from the rest object or is a placeholder
    formulaDefinitionFileName: _ff, // NOSONAR: binding is excluded from the rest object or is a placeholder
    optionSet,
    ...facts
  } = attribute;
  const set =
    optionSet ??
    (globalSet && !globalSet.dynamic ? (({ source: _gs, sourceKind: _k, ...rest }) => rest)(globalSet) : undefined);
  return { ...facts, ...(set ? { optionSet: set } : {}), customTable: !standardTable(tableName) };
}

/** Field definition used by forms, the Web API policy and persisted mapping metadata. */
export function fieldDefinition(
  schema,
  tableName,
  attribute,
  { lcid = schema.lcid ?? 1033, provenance = true, diagnostics } = {},
) {
  const table = schema.tables[tableName];
  const labelText = (labels, fallback) => pickLabel(labels, lcid) ?? fallback;
  const { states, statuses, options } = fieldOptions(attribute, labelText);
  const globalSet = attribute.optionSetName
    ? (schema.optionSets[norm(attribute.optionSetName)] ?? standardOptionSet(attribute.optionSetName))
    : null;
  appendGlobalOptions(options, globalSet, labelText, attribute);
  if (attribute.optionSetName && !options.length && !globalSet?.dynamic)
    diagnostics?.push({
      code: 'SOLUTION_OPTIONSET_UNRESOLVED',
      file: attribute.source,
      entity: tableName,
      field: attribute.name,
      optionSetName: attribute.optionSetName,
      message: `Global option set ${attribute.optionSetName} is not available in the selected solution roots.`,
    });
  const type = !options.length && globalSet?.dynamic ? 'entityname' : (attribute.type ?? 'nvarchar');
  const lookupTargets = lookupTargetsFor(schema, tableName, attribute, type);
  const appDefault = attribute.appDefaultValue;
  const defaultValue = fieldDefault(type, appDefault);
  const optionSetType = fieldOptionSetType(attribute, globalSet);
  return {
    name: attribute.name,
    ...(attribute.validForCreate !== undefined ? { validForCreate: attribute.validForCreate } : {}),
    ...(attribute.validForUpdate !== undefined ? { validForUpdate: attribute.validForUpdate } : {}),
    label: labelText(attribute.labels, attribute.name),
    dataverseType: type,
    ...fieldOptionNameFacts(attribute, globalSet),
    ...(states.length ? { states } : {}),
    ...(statuses.length ? { statuses } : {}),
    type: SIMPLE_TYPES[type] ?? 'text',
    required: ['required', 'systemrequired', 'applicationrequired'].includes(attribute.requiredLevel),
    maxLength: attribute.maxLength || undefined,
    ...(options.length || ['picklist', 'state', 'status'].includes(type) ? { options } : {}),
    ...compact({
      schemaName: attribute.schemaName,
      requiredLevel: attribute.requiredLevel,
      validForRead: attribute.validForRead,
      precision: attribute.precision,
      precisionSource: attribute.precisionSource,
      minValue: attribute.minValue,
      maxValue: attribute.maxValue,
      format: attribute.format,
      dateTimeBehavior: attribute.dateTimeBehavior,
      autoNumberFormat: attribute.autoNumberFormat,
      isSecured: attribute.isSecured || undefined,
      canStoreFullImage: attribute.canStoreFullImage,
      defaultValue,
      optionSetType,
      targets: lookupTargets,
      isPrimaryId: table?.primaryIdAttribute === attribute.name || undefined,
      isPrimaryName: table?.primaryNameAttribute === attribute.name || undefined,
      attributeOf: attribute.attributeOf,
      implicit: attribute.implicit,
      ...(provenance ? fieldProvenanceFacts(tableName, attribute, globalSet) : {}),
    }),
  };
}

function fieldOptionNameFacts(attribute, globalSet) {
  if (!attribute.optionSetName) return {};
  return {
    optionSetName: attribute.optionSetName,
    optionSetSource: globalSet?.source,
    ...(globalSet?.sourceKind ? { optionSetSourceKind: globalSet.sourceKind } : {}),
    ...(!attribute.optionSet?.options?.length && globalSet?.open ? { optionSetOpen: true } : {}),
    ...(globalSet?.dynamic ? { optionSetDynamic: true } : {}),
  };
}

function fieldProvenanceFacts(tableName, attribute, globalSet) {
  return {
    source: attribute.source,
    sources: attribute.sources?.length > 1 ? attribute.sources : undefined,
    columnMetadata: columnMetadataFacts(tableName, attribute, globalSet),
  };
}

// A choices (multi-select) option's labels in every exported language when it has more than one: the choices control's
// option metadata lists each of them (hosted F2: LocalizedLabels carry the 1033 and 1031 labels).
const languageLabels = (attribute, labels) =>
  /^multiselect/i.test(attribute.type ?? '') && Object.keys(labels ?? {}).length > 1 ? { labels: { ...labels } } : {};

function fieldOptions(attribute, labelText) {
  const states = (attribute.optionSet?.states ?? []).map((o) => ({
    value: o.value,
    label: labelText(o.labels, String(o.value)),
    defaultStatus: o.defaultStatus,
    invariantName: o.invariantName,
  }));
  const statuses = (attribute.optionSet?.statuses ?? []).map((o) => ({
    value: o.value,
    label: labelText(o.labels, String(o.value)),
    state: o.state,
  }));
  const options = (attribute.optionSet?.options ?? [])
    .map((o) => ({
      value: o.value,
      label: labelText(o.labels, String(o.value)),
      ...languageLabels(attribute, o.labels),
    }))
    .concat(states, statuses);
  return { states, statuses, options };
}

function appendGlobalOptions(options, globalSet, labelText, attribute) {
  if (!options.length && globalSet)
    options.push(
      ...(globalSet.options ?? []).map((o) => ({
        value: o.value,
        label: labelText(o.labels, String(o.value)),
        ...languageLabels(attribute, o.labels),
      })),
    );
}

function lookupTargetsFor(schema, tableName, attribute, type) {
  const sourceLookupTargets =
    schema.targets[tableName + '/' + attribute.name] ??
    (attribute.intersectTarget ? [attribute.intersectTarget] : undefined) ??
    (['lookup', 'owner'].includes(type) ? STANDARD_LOOKUP_TARGETS[attribute.name] : undefined);
  // Solution relationships can name the abstract owner table. Owner columns
  // resolve to the concrete user/team targets, unlike ordinary lookup columns.
  return type === 'owner' && sourceLookupTargets?.includes('owner')
    ? [
        ...new Set(
          sourceLookupTargets.flatMap((target) => (target === 'owner' ? STANDARD_LOOKUP_TARGETS.ownerid : [target])),
        ),
      ]
    : sourceLookupTargets;
}

/* NOSONAR: mixed return values are part of the contract */ function fieldDefault(type, appDefault) {
  if (['bit', 'boolean'].includes(type) && /^[01]$/.test(appDefault ?? '')) return appDefault === '1';
  if (
    ['picklist', 'multiselectpicklist', 'state', 'status'].includes(type) &&
    /^-?\d+$/.test(appDefault ?? '') &&
    appDefault !== '-1'
  )
    return Number(appDefault);
}

function fieldOptionSetType(attribute, globalSet) {
  if (attribute.optionSet)
    return { bit: 'boolean', state: 'state', status: 'status' }[attribute.optionSet.type] ?? 'local';
  if (globalSet || attribute.optionSetName) return 'global';
}

function addDeclaredPrimaryFields(fields, table, options) {
  // A selected layer may extend a base table without repeating the base
  // attribute definitions. Its declared primary columns still exist. Keep
  // these narrow declarations distinct from a complete inferred schema.
  for (const [name, dataverseType, source] of [
    [table.primaryIdAttribute, 'primarykey', table.primaryIdSource],
    [table.primaryNameAttribute, 'nvarchar', table.primaryNameSource],
  ])
    if (name && source && source !== 'convention')
      fields[name] ??= {
        name,
        dataverseType,
        ...(options.provenance === false ? {} : { source: `${source}-primary-declaration` }),
      };
}

/** All field definitions of a table, adding Dataverse columns never written to solution XML when the table is complete. */
export function tableFields(schema, tableName, options = {}) {
  const table = schema.tables[tableName];
  if (!table) return {};
  const fields = {};
  for (const attribute of Object.values(table.attributes))
    fields[attribute.name] = fieldDefinition(schema, tableName, attribute, options);
  addDeclaredPrimaryFields(fields, table, options);
  // Implicit Dataverse columns (versionnumber) exist on stored tables, not on virtual ones.
  if (table.schemaComplete && !table.isVirtual)
    for (const [name, column] of Object.entries(IMPLICIT_SYSTEM_COLUMNS))
      fields[name] ??= options.provenance === false ? (({ source, ...rest }) => rest)(column) : { ...column };
  return fields;
}

/**
 * The column values Dataverse fills on create when a row omits them: the two-option and choice
 * AppDefaultValue of the table's columns. The create pipeline (DataStore.createRecord through the
 * solution mapping's recordDefaults) and seeded rows (seedRecordDefaults) share this table.
 */
export function tableColumnDefaults(attributes) {
  const defaults = {};
  for (const a of Object.values(attributes ?? {})) {
    const raw = a.appDefaultValue;
    if (['bit', 'boolean'].includes(a.type) && /^[01]$/.test(raw ?? '')) defaults[a.name] = raw === '1';
    else if (a.type === 'picklist' && /^-?\d+$/.test(raw ?? '') && raw !== '-1') defaults[a.name] = Number(raw);
  }
  return defaults;
}
