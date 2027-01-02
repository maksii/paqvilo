// The Web API field lists against the letter case of the navigation properties that page code binds (PP-API-005). The list
// is compared with the name as it is sent, so x_region in a list does not cover "x_Region@odata.bind".
import {
  booleanValue,
  groupsBySite,
  isActive,
  tablesWithSettings,
  textValue,
  unresolvedSetting,
} from './record-rules.mjs';
import { pageRequests } from './webapi-requests.mjs';
import { webApiTables } from './webapi-tables.mjs';

const BOUND_NAVIGATION = /(?<!\w)([A-Za-z_]\w*)@odata\.bind\b/g;
const SETTING = /^webapi\/([^/]+)\/(fields|usefieldsfromview)$/i;
const lower = (value) => value.toLowerCase();

/** The places in a unit that bind a navigation property, in the text with its comments. */
const writtenNames = ({ text }) =>
  [...String(text).matchAll(BOUND_NAVIGATION)].map(({ 1: name, index }) => ({ name, index }));

/**
 * The bindings of a unit: `{ name, entitySet }` for each one that a request sends, and `{ name }` for each other place, of
 * which the code does not show the table. A name that a constant holds stands at the constant, not in the request.
 */
function bindings(unit) {
  const sent = (pageRequests(unit) ?? []).flatMap(({ entitySet, sent: uses = [] }) =>
    uses.filter(({ bind }) => bind).map(({ column: name, at }) => ({ name, at, entitySet })),
  );
  const isSent = ({ name, index }) =>
    sent.some((use) => use.name === name && (Math.abs(index - use.at) <= 1 || !unit.text.startsWith(name, use.at + 1)));
  return [
    ...sent,
    ...writtenNames(unit)
      .filter((place) => !isSent(place))
      .map(({ name }) => ({ name })),
  ];
}

/** The field lists of a site that the portal reads; a table that takes its columns from a view does not read its list. */
function fieldLists(siteRecords) {
  const settings = siteRecords.flatMap((record) => {
    const [, table, kind] = SETTING.exec(textValue(record.fields.name)) ?? [];
    return table ? [{ record, table: lower(table), kind: lower(kind) }] : [];
  });
  const fromView = new Set(
    settings
      .filter(({ kind, record }) => kind !== 'fields' && booleanValue(record.fields.value) === true)
      .map(({ table }) => table),
  );
  return settings
    .filter(({ kind, table }) => kind === 'fields' && !fromView.has(table))
    .map(({ record, table }) => ({
      record,
      table,
      isOpen: unresolvedSetting('', record),
      names: textValue(record.fields.value)
        .split(',')
        .map((name) => name.trim()),
    }));
}

/** The names that code sends, or may send, to the table of a list, without those that a list of the site holds exactly. */
function sentTo(list, lists, bound) {
  const exact = new Set(lists.flatMap(({ names }) => names));
  const own = bound.filter(({ table }) => table === list.table).map(({ name }) => name);
  // Code that sends the listed form to this table shows that the other form belongs to another one.
  const correct = new Set(own.filter((name) => list.names.includes(name)).map(lower));
  const isResolved = !lists.some(({ isOpen, names }) => isOpen || names.includes('*'));
  const open = bound.filter(({ table, name }) => isResolved && !table && !correct.has(lower(name)));
  return [...own, ...open.map(({ name }) => name)].filter((name) => !exact.has(name));
}

/** Adds the names that a finding reports to `reported`, by the record of the list. */
function reportSite(siteRecords, bound, emit, reported) {
  const lists = fieldLists(siteRecords);
  for (const list of lists) {
    if (list.isOpen || list.names.includes('*')) continue;
    const sent = new Map(sentTo(list, lists, bound).map((name) => [lower(name), name]));
    const pairs = list.names.filter((name) => sent.has(lower(name)));
    if (!pairs.length) continue;
    const text = pairs.map((name) => `Listed: ${name}; sent: ${sent.get(lower(name))}.`).join(' ');
    if (emit('PP-API-005', list.record, 'value', undefined, text))
      reported.set(list.record, new Set(pairs.map((name) => sent.get(lower(name)))));
  }
}

/** Whether a list of the site has a bound name in another letter case only: most sites stop here. */
function hasVariant(siteRecords, names) {
  const sent = new Set([...names].map(lower));
  return fieldLists(siteRecords).some((list) =>
    list.names.some((name) => sent.has(lower(name)) && [...names].some((n) => n !== name && lower(n) === lower(name))),
  );
}

/**
 * Reports each field list that names a bound navigation property only in another letter case. A binding counts for the table
 * that its request addresses. Where the code does not show the table, a name that any list of the site holds exactly is left
 * alone, and so is a site with a list that this export cannot resolve. Returns the reported names, a Map from the record of
 * a list to the names as they are sent.
 */
export function analyzeWebApiFieldCase({ records, units, inputs }, emit) {
  const roots = new Map(inputs.map((input) => [input.file, input.rootId ?? 'source']));
  const binding = units.filter(({ text }) => String(text).includes('@odata.bind'));
  const unitsOf = Map.groupBy(binding, ({ file }) => roots.get(file) ?? 'source');
  const settings = records.filter((record) => record.kind === 'sitesetting' && isActive(record));
  const reported = new Map();
  let tables;
  for (const siteRecords of groupsBySite(settings)) {
    const own = unitsOf.get(siteRecords[0].rootId ?? 'source') ?? [];
    const found = own.flatMap(bindings);
    const names = new Set(found.map(({ name }) => name));
    if (!names.size || !hasVariant(siteRecords, names)) continue;
    tables ??= webApiTables(inputs, tablesWithSettings(records));
    // A written name is asked of the list of the table itself, also for the common columns of an activity.
    const bound = found.map(({ name, entitySet }) => ({ name, table: entitySet ? tables.ofSet(entitySet) : null }));
    reportSite(siteRecords, bound, emit, reported);
  }
  return reported;
}
