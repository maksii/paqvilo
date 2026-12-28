// Entity.FormattedValues of the rows an organization service answers a plug-in (Retrieve, RetrieveMultiple, related rows):
// the texts the Web API answers for the same columns. The pipeline's own Targets and images have other texts
// (plugin-formatted-values.mjs).
import { baseCurrencyRow } from './dataverse-security.mjs';
import { fieldKind, formattedValue } from './dataverse-values.mjs';
import { exactNumeric } from './exact-numeric.mjs';
import { organizationRecord } from './organization-context.mjs';
import { createWebApiFormatter, statedMoneyText } from './webapi-format.mjs';

const idOf = (value) => String(value?.id ?? value?.value ?? value ?? '').toLowerCase();

// The record value of a typed attribute that has a text of its own; undefined for ids and references (named already).
function labelledValue(value) {
  if (value === null || typeof value !== 'object') return value ?? undefined;
  switch (value.$type) {
    case 'OptionSetValue':
      return value.value;
    case 'OptionSetValueCollection':
      return (value.values ?? []).map((item) => item?.value ?? item);
    case 'Money':
    case 'Decimal':
    case 'Int64':
      return exactNumeric(String(value.value), value.$type);
    case 'Double':
      return Number(value.value);
    case 'DateTime':
      return typeof value.value === 'string' ? value.value : undefined;
    default:
      return undefined;
  }
}

// Labels the rows of one answer: every column definition and every currency is resolved once, whatever the number of rows.
function rowLabeller(store) {
  const settings = store.state?.settings ?? {},
    fields = new Map(),
    columns = new Map(),
    currencies = new Map();
  const readFields = store.recordPipeline?.readFields;
  const base = baseCurrencyRow(store, organizationRecord(store)?.organizationid);
  const formatter = createWebApiFormatter({
    store,
    metadata: readFields
      ? (logical) => {
          if (!fields.has(logical)) fields.set(logical, readFields(logical));
          return fields.get(logical);
        }
      : undefined,
    formatting: { ...settings, currencySymbol: base?.currencysymbol ?? settings.currencySymbol ?? '$' },
  });
  const columnOf = (entity, attribute) => {
    const key = `${entity}\u0000${attribute}`;
    if (!columns.has(key)) columns.set(key, formatter.columnText(entity, attribute));
    return columns.get(key);
  };
  const currencyOf = (row) => {
    const stored = formatter.storedRow(formatter.mappingFor(row.logicalName), row.id);
    const id = idOf(row.attributes.transactioncurrencyid ?? stored?.transactioncurrencyid);
    if (!id) return null;
    if (!currencies.has(id))
      currencies.set(
        id,
        store.tableRows('transactioncurrency').find((item) => idOf(item.transactioncurrencyid) === id) ?? null,
      );
    return currencies.get(id);
  };
  // An amount is stated in its row's currency, a base amount in the organization's, as on the Web API.
  const statedCurrency = (row, attribute, definition) => {
    if (attribute.endsWith('_base')) return Number(definition.precisionSource) === 2 ? base : null;
    const own = currencyOf(row);
    return own && idOf(own.transactioncurrencyid) !== idOf(base?.transactioncurrencyid) ? own : null;
  };
  const labelOf = (row, attribute, value) => {
    const aliased = value?.$type === 'AliasedValue';
    const answered = labelledValue(aliased ? value.value : value);
    if (answered === undefined) return undefined;
    const column = aliased
      ? columnOf(value.entityLogicalName, value.attributeLogicalName)
      : columnOf(row.logicalName, attribute);
    const kind = fieldKind(column.definition);
    // A year or a month a query grouped by is a number of its date column.
    if (kind === 'datetime' && typeof answered === 'number') return formattedValue(answered, { dataverseType: 'int' });
    const currency = kind === 'money' && !aliased ? statedCurrency(row, attribute, column.definition) : null;
    return currency ? statedMoneyText(answered, column.definition, currency, settings) : column.text(answered);
  };
  return function label(row) {
    if (row?.$type !== 'Entity') return row;
    const formattedValues = { ...row.formattedValues };
    for (const [attribute, value] of Object.entries(row.attributes ?? {})) {
      if (Object.hasOwn(formattedValues, attribute)) continue;
      const text = labelOf(row, attribute, value);
      if (typeof text === 'string') formattedValues[attribute] = text;
    }
    return {
      ...row,
      ...(Object.keys(formattedValues).length ? { formattedValues } : {}),
      ...(row.relatedEntities
        ? {
            relatedEntities: row.relatedEntities.map((related) => ({
              ...related,
              entities: labelledCollection(related.entities, label),
            })),
          }
        : {}),
    };
  };
}
const labelledCollection = (answer, label) =>
  answer?.$type === 'EntityCollection' && Array.isArray(answer.entities)
    ? { ...answer, entities: answer.entities.map(label) }
    : answer;

/** An SDK Entity or EntityCollection with the labels its rows lack. A label a mock or a step already set stays. */
export function labelledSdkAnswer(store, answer) {
  if (answer?.$type === 'Entity') return rowLabeller(store)(answer);
  return answer?.entities?.length ? labelledCollection(answer, rowLabeller(store)) : answer;
}
