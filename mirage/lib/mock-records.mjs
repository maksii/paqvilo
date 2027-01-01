// A simulated record as Liquid or an API fixture reads it. Neither representation changes the stored row.
import { DataError } from './data-error.mjs';
import { optionMetadataLabel, primaryNameValue } from './dataverse-values.mjs';
import { parseFetchXml } from './fetchxml-engine.mjs';
import { formattedAnnotation, lookupAnnotation, ownMember, scalar } from './record-values.mjs';
import { cloneStateData as clone } from './state-clone.mjs';

const metadataField = (mapping, key) => {
  const fields = mapping?.fields ?? mapping?.fieldMetadata ?? {};
  return (
    ownMember(fields, key) ??
    ownMember(
      fields,
      Object.keys(fields).find((name) => name.toLowerCase() === key.toLowerCase()),
    )
  );
};
const choiceDefinition = (definition) => {
  const type = String(definition?.dataverseType ?? definition?.type ?? '').toLowerCase();
  return (
    ['picklist', 'state', 'status', 'choice', 'optionset'].includes(type) ||
    (Array.isArray(definition?.options) &&
      !['bit', 'boolean', 'int', 'integer', 'bigint', 'decimal', 'double', 'float', 'money'].includes(type))
  );
};
function boundChoiceLabel(name, value, lcid, globalChoices) {
  if (!name || !globalChoices) return undefined;
  const option = globalChoices(name)?.Options?.find((item) => item.Value === Number(value));
  return optionMetadataLabel(option, lcid);
}

function choiceLabel(definition, value, lcid, globalChoices) {
  const bound = boundChoiceLabel(definition?.globalOptionSet, value, lcid, globalChoices);
  if (bound != null) return bound;
  if (lcid != null) {
    const set = definition?.columnMetadata?.optionSet;
    for (const options of [set?.options, set?.states, set?.statuses]) {
      const match = options?.find((option) => Number(option.value) === Number(value));
      const label = ownMember(match?.labels, String(lcid));
      if (label != null) return label;
    }
  }
  return Array.isArray(definition?.options)
    ? definition.options.find((option) => Number(option.value) === Number(value))?.label
    : undefined;
}

/** Native Liquid entity.id is metadata, not an additional Dataverse JSON column. */
export function withLiquidEntityId(record, mapping = {}, { aggregate = false } = {}) {
  const primary = mapping?.idColumn && record?.[mapping.idColumn];
  if (!aggregate && primary != null && !Object.hasOwn(record, 'id'))
    Object.defineProperty(record, 'id', {
      value: scalar(primary),
      enumerable: false,
      configurable: true,
    });
  return record;
}

/** Format permission-filtered local reads for Liquid; never change persisted/API scalars. */
export function normalizeMockLiquidRecord(record, mapping = {}, options = {}) {
  if (record == null || typeof record !== 'object') return record;
  if (Array.isArray(record)) return record.map((row) => normalizeMockLiquidRecord(row, mapping, options));
  const out = clone(record);
  for (const [key, value] of Object.entries(record))
    normalizeLiquidRecordField(record, out, key, value, mapping, options);
  return withLiquidEntityId(out, mapping, { aggregate: options.aggregate });
}

function normalizeLiquidRecordField(
  record,
  out,
  key,
  value,
  mapping,
  { aggregate, mappings = {}, aliasFields = {}, lcid, globalChoices },
) {
  if (key.includes('@')) return;
  const definition = ownMember(aliasFields, key) ?? metadataField(mapping, key);
  if (!aggregate && typeof value === 'number' && choiceDefinition(definition)) {
    out[key] = {
      value,
      label: choiceLabel(definition, value, lcid, globalChoices) ?? record[key + formattedAnnotation] ?? '',
    };
    return;
  }
  if (value && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, 'value')) {
    // Preserve explicit typed fixture values. A label omitted by a caller may
    // be supplied from metadata without mutating that caller's record.
    if (!aggregate && choiceDefinition(definition) && !Object.hasOwn(value, 'label'))
      out[key].label = choiceLabel(definition, value.value, lcid, globalChoices) ?? '';
    return;
  }
  if (value && typeof value === 'object' && mapping.relationships?.[key] && !Object.hasOwn(value, 'id')) {
    const target = mapping.relationships[key].entity;
    const targetMapping = typeof mappings === 'function' ? mappings(target) : ownMember(mappings, target);
    out[key] = normalizeMockLiquidRecord(value, targetMapping ?? {}, { aggregate, mappings, lcid, globalChoices });
  }
}

/** Resolve attribute aliases from the authored FetchXML, retaining aggregates as numbers. */
export function normalizeMockLiquidFetchXml(result, xml, mappingResolver, { lcid, globalChoices } = {}) {
  const fetch = parseFetchXml(xml),
    root = fetch.children.find((node) => node.name === 'entity');
  if (!root) throw new DataError('FetchXML requires a root entity');
  const resolve = (name) =>
    typeof mappingResolver === 'function' ? mappingResolver(name) : (ownMember(mappingResolver, name) ?? {});
  const mapping = resolve(root.attrs.name),
    aliasFields = {};
  let serial = 0;
  const collect = (node, alias = null) => {
    const current = resolve(node.attrs.name);
    if (alias)
      for (const [key, definition] of Object.entries(current.fields ?? current.fieldMetadata ?? {}))
        aliasFields[alias + '.' + key] = definition;
    for (const attribute of node.children.filter((child) => child.name === 'attribute')) {
      const key = attribute.attrs.alias ?? (alias ? alias + '.' : '') + attribute.attrs.name;
      aliasFields[key] = metadataField(current, attribute.attrs.name);
    }
    for (const link of node.children.filter((child) => child.name === 'link-entity'))
      collect(link, link.attrs.alias ?? `${link.attrs.name}${++serial}`);
  };
  collect(root);
  // Evaluator results describe their output columns exactly (generated
  // aliases count every link-entity in document order, including filters).
  if (result.columns) {
    for (const [alias, logical] of Object.entries(result.columns.aliases ?? {})) {
      const current = resolve(logical);
      for (const [key, definition] of Object.entries(current.fields ?? current.fieldMetadata ?? {}))
        aliasFields[alias + '.' + key] ??= definition;
    }
    for (const column of result.columns.columns ?? [])
      aliasFields[column.key] = metadataField(resolve(column.entity), column.attribute);
  }
  return {
    ...result,
    entities: (result.entities ?? []).map((row) =>
      normalizeMockLiquidRecord(row, mapping, {
        aggregate: fetch.attrs.aggregate === 'true',
        aliasFields,
        mappings: resolve,
        lcid,
        globalChoices,
      }),
    ),
  };
}

/** API serialization only. Liquid and the persisted workspace retain their typed values. */
export function formatMockRecord(record, mapping = {}, mappings = {}, tables = {}) {
  if (!record || typeof record !== 'object') return record;
  if (Array.isArray(record)) return record.map((row) => formatMockRecord(row, mapping, mappings, tables));
  const out = {};
  for (const [key, value] of Object.entries(record)) formatMockRecordField(out, key, value, mapping, mappings, tables);
  return out;
}

function formatMockRecordField(out, key, value, mapping, mappings, tables) {
  if (/^__simArtifact(?:$|[/.])/i.test(key)) return;
  if (key.includes('@')) {
    out[key] = value;
    return;
  }
  const relationship = mapping.relationships?.[key];
  if (isNamedLookupValue(value)) return formatNamedLookup(out, key, value, mappings, tables);
  if (isLabeledChoice(value)) {
    out[key] = value.value;
    out[key + formattedAnnotation] = value.label;
    return;
  }
  if (value && typeof value === 'object' && relationship) {
    out[key] = formatMockRecord(value, ownMember(mappings, relationship.entity) ?? {}, mappings, tables);
    return;
  }
  out[key] = value;
  addFormattedScalarValue(out, key, value, metadataField(mapping, key));
  addFormattedLookupValue(out, key, value, mapping, mappings, tables);
}

function isNamedLookupValue(value) {
  return (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.hasOwn(value, 'id') &&
    Object.hasOwn(value, 'logical_name')
  );
}

function isLabeledChoice(value) {
  return (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.hasOwn(value, 'value') &&
    Object.hasOwn(value, 'label')
  );
}

function formatNamedLookup(out, key, value, mappings, tables) {
  const name = key.includes('.') || /^_.*_value$/.test(key) ? key : `_${key}_value`;
  out[name] = value.id;
  const targetMapping = ownMember(mappings, value.logical_name) ?? {};
  const target = (ownMember(tables, value.logical_name) ?? []).find(
    (row) =>
      String(row[targetMapping.idColumn ?? `${value.logical_name}id`]).toLowerCase() === String(value.id).toLowerCase(),
  );
  out[name + formattedAnnotation] = value.name ?? primaryNameValue(targetMapping, target, value.logical_name) ?? '';
  out[name + lookupAnnotation] = value.logical_name;
}

function addFormattedScalarValue(out, key, value, definition) {
  if (typeof value === 'number' && choiceDefinition(definition)) {
    const label = choiceLabel(definition, value);
    if (label != null) out[key + formattedAnnotation] = label;
  } else if (
    typeof value === 'number' &&
    ['int', 'integer', 'bigint'].includes(String(definition?.dataverseType ?? definition?.type ?? '').toLowerCase())
  )
    out[key + formattedAnnotation] = value.toLocaleString('en-US');
}

function addFormattedLookupValue(out, key, value, mapping, mappings, tables) {
  const physical = key.startsWith('_') && key.endsWith('_value') ? key.slice(1, -6) : key;
  const relationship = Object.values(mapping.relationships ?? {}).find(
    (item) => item.many === false && item.from === physical,
  );
  if (!relationship || value == null || typeof value === 'object') return;
  const targetMapping = ownMember(mappings, relationship.entity) ?? {};
  const target = (ownMember(tables, relationship.entity) ?? []).find(
    (row) => String(row[targetMapping.idColumn ?? relationship.to]).toLowerCase() === String(value).toLowerCase(),
  );
  const name = key.includes('.') || /^_.*_value$/.test(key) ? key : `_${key}_value`;
  out[name] = value;
  out[name + lookupAnnotation] = relationship.entity;
  if (target) out[name + formattedAnnotation] = primaryNameValue(targetMapping, target, relationship.entity) ?? '';
}
