// Reads the rows that the setting `hostedData` declares from the Web API of an organisation: the named columns of the named
// tables, the primary names of their rows, and the definitions of those tables. What the definition of a column refuses is
// refused before a row is read, and a value that looks like a secret is left out and reported.
import { credentialForm, namesCredential } from '../../lense/analysis/credentials.mjs';
import { auditText } from './audit-log.mjs';
import { columnNamesSecret, looksSecret, namesSecret } from './companion-redaction.mjs';
import { guidKey } from './dataverse-values.mjs';
import { COUNT_EXCEEDED, FORMATTED_VALUE, LOOKUP_TABLE, NOT_READABLE, refused } from './hosted-configuration.mjs';
import { holdsCredentialAddress } from './profile-suggestions.mjs';
import { isPersonalTable, MAX_ROWS } from './startup-profiles.mjs';

const LOOKUPS = new Set(['Lookup', 'Customer', 'Owner']);
// A value of these types is a date, an option or a flag, which is no credential.
const CLOSED_TYPES = new Set(['Boolean', 'DateTime', 'Picklist', 'State', 'Status', 'MultiSelectPicklistType']);
const OPEN_TYPES = new Set(['BigInt', 'Decimal', 'Double', 'Integer', 'Memo', 'Money', 'String', 'Uniqueidentifier']);

const PERSONAL_FORMATS = new Set(['Email', 'Phone', 'PhoneNumber']);

const definitionOf = (table) => `EntityDefinitions(LogicalName='${table}')`;

const refuseColumn = (table, column, why) =>
  refused('column_refused', `hostedData: the column ${column} of ${table} ${why} Nothing was stored.`);

/** The type of a declared column, which a dataset can hold. */
function columnType(table, column, attribute) {
  if (!attribute) throw refuseColumn(table, column, 'does not exist in the organisation.');
  if (attribute.IsSecured)
    throw refuseColumn(table, column, 'has column security, which marks it as protected. It is never captured.');
  const type = attribute.AttributeType === 'Virtual' ? attribute.AttributeTypeName?.Value : attribute.AttributeType;
  if (!LOOKUPS.has(type) && !CLOSED_TYPES.has(type) && !OPEN_TYPES.has(type))
    throw refuseColumn(table, column, `has the type ${type ?? 'unknown'}, which a dataset cannot hold.`);
  return type;
}

/** Refuses a column for e-mail addresses or phone numbers, unless the declaration says that people are meant. */
async function checkFormats({ read }, table, texts, personalData) {
  if (personalData || !texts.length) return;
  const { value } = await read(
    `${definitionOf(table)}/Attributes/Microsoft.Dynamics.CRM.StringAttributeMetadata?$select=LogicalName,Format,FormatName`,
  );
  const formats = new Map(
    (value?.value ?? []).map((each) => [each.LogicalName, [each.Format, each.FormatName?.Value]]),
  );
  for (const column of texts) {
    const format = formats.get(column);
    if (!format) throw refuseColumn(table, column, 'is a text whose format cannot be read.');
    if (format.some((name) => PERSONAL_FORMATS.has(name)))
      throw refuseColumn(
        table,
        column,
        'holds e-mail addresses or phone numbers. State personalData: true for the table when that is meant.',
      );
  }
}

/** Refuses a lookup that can name a person, unless the declaration says that this is meant. */
async function checkLookups(reader, table, lookups, personalData) {
  if (!lookups.length) return;
  const targets = await readTargets(reader, table);
  for (const column of lookups) {
    const tables = targets.get(column);
    if (!tables?.length) throw refuseColumn(table, column, 'is a lookup whose tables cannot be read.');
    const personal = tables.find((target) => isPersonalTable(target));
    if (personal && !personalData)
      throw refuseColumn(
        table,
        column,
        `can name rows of ${personal}. State personalData: true for the table when that is meant.`,
      );
  }
}

/** The names of a table and the types of the declared columns, or `{ status }` when the definition cannot be read. */
async function readDefinition(reader, table, { columns, personalData }) {
  const { status, value } = await reader.read(
    `${definitionOf(table)}?$select=EntitySetName,PrimaryIdAttribute,PrimaryNameAttribute&$expand=Attributes($select=LogicalName,AttributeType,AttributeTypeName,IsSecured)`,
  );
  if (!value) return { status };
  const known = new Map((value.Attributes ?? []).map((attribute) => [attribute.LogicalName, attribute]));
  const types = new Map(columns.map((column) => [column, columnType(table, column, known.get(column))]));
  const lookups = columns.filter((column) => LOOKUPS.has(types.get(column)));
  await checkLookups(reader, table, lookups, personalData);
  const texts = columns.filter((column) => types.get(column) === 'String');
  await checkFormats(reader, table, texts, personalData);
  return { status, set: value.EntitySetName, id: value.PrimaryIdAttribute, name: value.PrimaryNameAttribute, types };
}

/** The tables that each lookup of a table can name. */
async function readTargets({ read }, table) {
  const { value } = await read(
    `${definitionOf(table)}/Attributes/Microsoft.Dynamics.CRM.LookupAttributeMetadata?$select=LogicalName,Targets`,
  );
  return new Map((value?.value ?? []).map(({ LogicalName, Targets }) => [LogicalName, Targets ?? []]));
}

const isLookup = ({ types }, column) => LOOKUPS.has(types.get(column));
const sentName = (definition, column) => (isLookup(definition, column) ? `_${column}_value` : column);

function lookupValue(row, column, table) {
  const sent = `_${column}_value`;
  if (row[sent] === null || row[sent] === undefined) return null;
  const target = row[`${sent}@${LOOKUP_TABLE}`];
  if (!target)
    throw refused('capture_failed', `${table}.${column} did not say which table it names. Nothing was stored.`);
  const name = row[`${sent}@${FORMATTED_VALUE}`];
  return { id: guidKey(row[sent]) ?? row[sent], logical_name: target, ...(name ? { name } : {}) };
}

// The name of a setting, written without a space and with more than one word: LicenseKey, Smtp/Pass, signing_cert. One word
// alone proves nothing: PASS is a kind of study.
const SETTING_NAME = /^[\w./:]+$/;
const lastWord = (name) =>
  name
    .replaceAll(/([a-z\d])(?=[A-Z])/g, '$1_')
    .split(/[^a-z\d]+/i)
    .slice(1)
    .at(-1);

/**
 * Whether a name says that what belongs to it is a credential. The words decide, as in the analysis, so "Turkey" and
 * "Organisation system key" are ordinary rows. Only the name of a setting is judged more strictly, by its last word.
 */
const isCredentialName = (name) =>
  namesCredential(name) || (SETTING_NAME.test(name) && columnNamesSecret(`_${lastWord(name) ?? ''}`));

/** Whether a text resembles a secret without having the form of one: a generated value, or what a log would mask. */
const resemblesSecret = (text) =>
  looksSecret('', text) || holdsCredentialAddress(text) || auditText(text, text.length) !== text;

/**
 * Why the text of a value is left out: 'form' when it has the form of a credential, 'doubt' when it resembles one or a
 * name in `names` says that it is one, else null. A lookup is judged by its own text: what it holds is an ID.
 */
function secrecy(value, type, names) {
  const text = LOOKUPS.has(type) ? value?.name : value;
  if (text === null || text === undefined || text === '' || CLOSED_TYPES.has(type)) return null;
  const shown = String(text);
  if (credentialForm(shown)) return 'form';
  if (resemblesSecret(shown)) return 'doubt';
  const isNamed = !LOOKUPS.has(type) && names.some(isCredentialName);
  // A flag or a symbol protects nothing, whatever it is called.
  return isNamed && looksSecret('secret', shown) ? 'doubt' : null;
}

/**
 * The names that say what the value in `column` is for, as in a table of names and values: the primary name of the row,
 * which is read for this also when it is not declared, and each column in `keys`, which can be the key of the row.
 */
function rowNames(row, column, { definition, keys }) {
  if (column === definition.name) return [];
  return [definition.name, ...keys]
    .filter((name) => name && name !== column && row[name] !== null && row[name] !== undefined)
    .map((name) => String(row[name]));
}

/**
 * A captured row, the columns left out because their value looks like a secret or belongs to one, and the columns taken
 * only because the declaration calls them plain text.
 */
function capturedRow(row, { table, columns, reviewed, plain, keys, definition }) {
  const id = guidKey(row[definition.id]);
  if (!id) throw refused('capture_failed', `A row of ${table} has no ID. Nothing was stored.`);
  const values = { [definition.id]: id };
  const withheld = [];
  const trusted = [];
  for (const column of columns.filter((name) => name !== definition.id)) {
    const value = isLookup(definition, column) ? lookupValue(row, column, table) : (row[column] ?? null);
    // The review covers the name of the column only. What its values look like still counts.
    const names = [
      table,
      ...(reviewed.includes(column) ? [] : [column]),
      ...rowNames(row, column, { definition, keys }),
    ];
    const reason = secrecy(value, definition.types.get(column), names);
    const isTrusted = reason === 'doubt' && plain.includes(column);
    if (reason && !isTrusted) withheld.push(column);
    else values[column] = value;
    if (isTrusted) trusted.push(column);
  }
  return { values, withheld, trusted };
}

/** For each plain column, how many values were taken only because of its declaration. */
const trustedCounts = (captured, plain) =>
  Object.fromEntries(
    plain.map((column) => [column, captured.filter(({ trusted }) => trusted.includes(column)).length]),
  );

const byId = (key) => (a, b) => (a[key] < b[key] ? -1 : 1);

// An aggregate reads 50,000 rows at most, and answers this code for more.
const MAX_AGGREGATED = 50_000;
const TOO_MANY_TO_AGGREGATE = /8004e023/i;

/** The number of rows that an aggregate counts, as `{ rows, more }`, or null when the organisation does not tell. */
async function aggregatedSize({ read }, set, filter) {
  const count = 'aggregate($count as total)';
  const steps = filter ? `filter(${filter})/${count}` : count;
  const { value, refusal } = await read(`${set}?$apply=${encodeURIComponent(steps)}`, undefined, { optional: true });
  if (TOO_MANY_TO_AGGREGATE.test(refusal ?? '')) return { rows: MAX_AGGREGATED, more: true };
  const total = value?.value?.[0]?.total;
  return Number.isInteger(total) ? { rows: total, more: false } : null;
}

/**
 * The size of a table above its limit, by the first page of its rows: `{ rows, more }`, where `more` says that there are
 * more than these rows. Null when the table is within its limit, or when only reading it can tell.
 */
async function sizeOver(page, { limit, countAll }) {
  const rows = page['@odata.count'];
  if (!Number.isInteger(rows) || rows < 0) return null;
  const more = page[`@${COUNT_EXCEEDED}`] === true;
  if (rows > limit || (more && rows === limit)) return { rows, more };
  const size = more ? await countAll() : null;
  return size && (size.rows > limit || (size.more && size.rows === limit)) ? size : null;
}

/** Why a table above its limit is not captured, with advice that can be followed. */
function tooLargeText({ rows, more }, { limit, filter }) {
  const size = `it has ${more ? 'more than ' : ''}${rows} rows, and its limit is ${limit}`;
  const narrower = filter ? 'narrow its filter' : 'give it a filter';
  const isBeyond = more ? rows >= MAX_ROWS : rows > MAX_ROWS;
  if (isBeyond) return `${size}. No limit can be above ${MAX_ROWS}: ${narrower}`;
  const needed = more ? '' : ` to ${rows} or more`;
  return `${size}. Raise its limit${needed}, up to ${MAX_ROWS}, or ${narrower}`;
}

const noSet = (set) =>
  set
    ? `the organisation has the table, but nothing under the name of its set, ${set}`
    : 'the organisation has the table, but gives no address for its rows';

/**
 * The rows of a set, with the name that answered. The definition can write the name with capitals, while the Web API
 * answers 404 for it and knows the name in lower case only, as for the link table of a many-to-many relationship.
 */
async function listRows(reader, defined, query, options) {
  let answer = { status: 404 };
  for (const set of new Set([defined, defined?.toLowerCase()].filter(Boolean))) {
    answer = { set, ...(await reader.list(`${set}?${query}`, options(set))) };
    if (answer.status !== 404) break;
  }
  return answer;
}

async function readTable(reader, table, declared) {
  const definition = await readDefinition(reader, table, declared);
  if (!definition.types) return { why: NOT_READABLE[definition.status] };
  const { columns, reviewedColumns: reviewed = [], plainColumns: plain = [], filter, limit } = declared;
  const keys = [...new Set([...reviewed, ...plain.filter(namesSecret)])];
  const sent = columns.map((column) => sentName(definition, column));
  const selected = [...new Set([definition.id, ...sent, definition.name])].filter(Boolean);
  const query = [`$select=${selected.join(',')}`, `$orderby=${definition.id}`, '$count=true'];
  if (filter) query.push(`$filter=${encodeURIComponent(filter)}`);
  const { set, status, rows, ...found } = await listRows(reader, definition.set, query.join('&'), (name) => ({
    limit,
    lookups: true,
    refuse: (page) => sizeOver(page, { limit, countAll: () => aggregatedSize(reader, name, filter) }),
  }));
  const size = found.refused ?? (rows?.length > limit ? { rows: limit, more: true } : null);
  if (size) return { why: tooLargeText(size, declared), size: { limit, ...size } };
  if (!rows) return { why: status === 404 ? noSet(definition.set) : NOT_READABLE[status] };
  const captured = rows.map((row) => capturedRow(row, { table, columns, reviewed, plain, keys, definition }));
  return {
    declared,
    entitySet: set,
    idColumn: definition.id,
    nameColumn: definition.name,
    rows: captured.map(({ values }) => values).sort(byId(definition.id)),
    withheld: captured
      .filter(({ withheld }) => withheld.length)
      .map(({ values, withheld }) => ({
        id: values[definition.id],
        name: values[definition.name] ?? null,
        columns: withheld,
      }))
      .sort(byId('id')),
    ...(plain.length ? { plainColumns: trustedCounts(captured, plain) } : {}),
  };
}

/**
 * `{ datasets, notReadable, tooLarge }` of the declared `datasets` ([id, declaration] pairs), each by dataset and table.
 * A table above its limit is never cut: it is not readable either, and `tooLarge` has its size as `{ limit, rows, more }`.
 */
export async function readHostedRows(reader, datasets) {
  const found = {};
  const notReadable = {};
  const tooLarge = {};
  for (const [id, { tables }] of datasets) {
    found[id] = {};
    const unread = {};
    const large = {};
    for (const [table, declared] of Object.entries(tables)) {
      const { why, size, ...captured } = await readTable(reader, table, declared);
      if (why) unread[table] = why;
      else found[id][table] = captured;
      if (size) large[table] = size;
    }
    if (Object.keys(unread).length) notReadable[id] = unread;
    if (Object.keys(large).length) tooLarge[id] = large;
  }
  return { datasets: found, notReadable, tooLarge };
}
