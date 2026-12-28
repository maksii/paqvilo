// The rows among the outputs of a custom API or a process action as the Web API writes them (recorded 2026-12-24, two runs):
// the columns that the plug-in set and no others, as a read writes them. Entity.Id is no column, so it is not in the answer.
import { DataError } from './data-error.mjs';
import { fullMetadata, httpRow } from './dataverse-json-response.mjs';
import { annotationMatcher, contextUrl } from './dataverse-odata.mjs';
import { isDateOnlyField } from './dataverse-values.mjs';
import { sdkValueToRecord } from './local-organization-service.mjs';
import { pluginMessageValues } from './plugin-message-values.mjs';
import { createWebApiFormatter } from './webapi-format.mjs';

const CRM = 'Microsoft.Dynamics.CRM.';
const TYPE = '@odata.type';
// The type of `new Entity()`, free data without a table.
const FREE = 'expando';
const tableOf = (entity) => entity.logicalName || FREE;
const isFree = (entity) => tableOf(entity) === FREE;
const sameName = (left, right) => String(left ?? '').toLowerCase() === String(right ?? '').toLowerCase();
const refused = (message) => new DataError(message, 400, 'InvalidRequest', { innerCode: '0x80060888' });

/** Whether an output holds a row, or a list with rows. */
export const holdsRows = (value) => value?.$type === 'Entity' || value?.entities?.length > 0;

// A date of a row keeps its fraction of a second, unlike a DateTime output.
function instant(text) {
  const [, seconds, digits = ''] = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,7}))?Z?$/.exec(text) ?? [];
  if (!seconds) return text;
  let fraction = digits;
  while (fraction.endsWith('0')) fraction = fraction.slice(0, -1);
  const at = fraction ? [seconds, fraction].join('.') : seconds;
  return `${at}Z`;
}

// The types that free data states; the others are plain JSON. Recorded: Decimal, Money, DateTime, Guid and a list of texts.
const FREE_TYPES = { Decimal: 'Decimal', Money: 'Decimal', DateTime: 'DateTimeOffset', Guid: 'Guid', Int64: 'Int64' };

/** Writes the rows of the outputs of one call `c`. */
export function entityOutputs(store, c) {
  const full = fullMetadata(c);
  const include = c.prefer?.annotations == null ? null : annotationMatcher(c.prefer.annotations);
  const fields = store.recordPipeline?.readFields;
  const settings = store.state.settings ?? {};
  const formatter = createWebApiFormatter({
    store,
    metadata: fields,
    formatting: { ...settings, currencySymbol: settings.currencySymbol ?? '$', projectedLookups: true },
  });
  const definitionOf = (mapping, name) => store.fieldDefinition(mapping.logicalName, name, fields);
  const setOf = (table) => (table === FREE ? FREE : formatter.mappingFor(table).entitySet);
  const context = (fragment) => ({ '@odata.context': contextUrl(c.origin, c.version, fragment) });

  function freeValue(value) {
    switch (value?.$type) {
      case 'Entity':
        return { json: row(value) };
      case 'EntityCollection':
        return { type: `Collection(${CRM}crmbaseentity)`, json: value.entities.map((item) => row(item)) };
      case 'PrimitiveArray':
        return { type: `Collection(${value.elementType})`, json: value.values };
      case 'DateTime':
        return { type: FREE_TYPES.DateTime, json: instant(value.value) };
      default:
        return { type: FREE_TYPES[value?.$type], json: sdkValueToRecord(value) };
    }
  }

  function freeRow(entity) {
    const out = { [TYPE]: `#${CRM}${FREE}` };
    for (const [name, value] of Object.entries(entity.attributes ?? {})) {
      if (value == null) continue;
      const { type, json } = freeValue(value);
      if (type) out[`${name}${TYPE}`] = `#${type}`;
      out[name] = json;
    }
    return out;
  }

  function tableRow(entity, typed) {
    const mapping = formatter.mappingFor(entity.logicalName);
    const attributes = Object.entries(entity.attributes ?? {}).filter(
      ([name]) => name === mapping.idColumn || definitionOf(mapping, name),
    );
    // Without its id, so that nothing of a stored row with this id is read into the answer.
    const { [mapping.idColumn]: key, ...columns } = pluginMessageValues(
      { values: Object.fromEntries(attributes) },
      store,
    );
    const formatted = formatter.formatEntity(columns, mapping, { etag: false });
    for (const [name, value] of attributes)
      if (value?.$type === 'DateTime' && !isDateOnlyField(definitionOf(mapping, name)))
        formatted[name] = instant(value.value);
    const kept = Object.entries(formatted).filter(([name]) => !name.includes('@') || include?.(name.split('@')[1]));
    const type = `${CRM}${mapping.logicalName}`;
    const out = { ...(key === undefined ? {} : { [mapping.idColumn]: key }), ...Object.fromEntries(kept) };
    if (!full) return typed ? { [TYPE]: `#${type}`, ...out } : out;
    // The types and the address of a read. The values stay as they are, and this address has no service root.
    const annotations = Object.entries(httpRow(c, mapping, { ...out }, definitionOf)).filter(([name]) =>
      name.includes('@odata.'),
    );
    const stated = { ...out, ...Object.fromEntries(annotations) };
    const address = stated['@odata.editLink'];
    return { ...stated, '@odata.id': address, '@odata.editLink': `${address}/${type}` };
  }

  const row = (entity, typed = true) => (isFree(entity) ? freeRow(entity) : tableRow(entity, typed));

  // Full metadata states the address of each row of a lone output, which needs its key.
  function assertAddress(entity) {
    if (!full) return;
    if (isFree(entity))
      throw refused(
        `An ODataResource of type '${CRM}${FREE}' is found without key properties. When writing without a user model, each resource must contain at least one property whose 'ODataProperty.SerializationInfo.PropertyKind' set to 'ODataPropertyKind.Key'. When writing with a user model, the entity type '${CRM}${FREE}' defined in the model must define at least one key property.`,
      );
    const { idColumn } = formatter.mappingFor(entity.logicalName);
    if (entity.attributes?.[idColumn] == null)
      throw refused(
        `The entity instance value of type '${CRM}${entity.logicalName}' doesn't have a value for property '${idColumn}'. To compute an entity's metadata, its key and concurrency-token property values must be provided.`,
      );
  }

  // The counts that a list states with annotations.
  const counts = ({ totalRecordCount = 0, totalRecordCountLimitExceeded = false }) =>
    Object.fromEntries(
      [
        ['totalrecordcount', Math.max(0, totalRecordCount)],
        ['totalrecordcountlimitexceeded', totalRecordCountLimitExceeded],
      ]
        .map(([name, value]) => [`${CRM}${name}`, value])
        .filter(([name]) => include?.(name))
        .map(([name, value]) => [`@${name}`, value]),
    );

  return {
    /** The answer of an API whose one output is this row. The table stands in the row only where the output declares another or none. */
    lone(entity, declared) {
      assertAddress(entity);
      return { ...context(`${setOf(tableOf(entity))}/$entity`), ...row(entity, !sameName(declared, tableOf(entity))) };
    },
    /** The answer of an API whose one output is this list. */
    loneList(list) {
      for (const entity of list.entities) assertAddress(entity);
      const [first] = list.entities;
      const table = list.entityName || (first ? tableOf(first) : FREE);
      return { ...context(setOf(table)), ...counts(list), value: list.entities.map((entity) => row(entity)) };
    },
    /** A row beside other outputs. */
    nested(entity, declared) {
      if (declared && !sameName(declared, tableOf(entity)))
        throw refused(
          `The type '${CRM}${tableOf(entity)}' of a resource in an expanded link is not compatible with the element type '${CRM}${declared}' of the expanded link. Entries in an expanded link must have entity types that are assignable to the element type of the expanded link.`,
        );
      return row(entity, !declared);
    },
    rows: (list) => list.entities.map((entity) => row(entity)),
  };
}
