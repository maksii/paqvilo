// The records a move is asked for: by ID, or by an OData or FetchXML filter that the local organization answers as an
// administrator, without plug-ins (record-dates.mjs).
import { DataError } from './data-error.mjs';
import { isElastic } from './dataverse-elastic.mjs';
import { keyText } from './record-date-log.mjs';
import { rowKeyOf } from './record-date-rows.mjs';

const ADMINISTRATOR = { admin: true };
const OPTIONS = { skipPluginRead: true, bypassCustomPlugins: true };
const PAGE = 5000;

const refused = (table, filter, error) =>
  new DataError(
    `The filter ${JSON.stringify(filter)} of ${table} cannot be read: ${error.message}`,
    400,
    'InvalidMove',
    { table, filter },
  );

async function odataRows(store, mapping, filter, metadata) {
  const $select = [mapping.idColumn, ...(isElastic(mapping) ? ['partitionid'] : [])].join(',');
  const answer = await store.query(mapping.logicalName, { $select, $filter: filter }, ADMINISTRATOR, undefined, {
    ...OPTIONS,
    dialect: 'dataverse',
    metadata,
  });
  return answer.value;
}

function* fetchPages(mapping, filter) {
  const partition = isElastic(mapping) ? '<attribute name="partitionid"/>' : '';
  const xml = /^<fetch\b/i.test(filter)
    ? filter
    : `<fetch><entity name="${mapping.logicalName}"><attribute name="${mapping.idColumn}"/>${partition}${filter}</entity></fetch>`;
  const [head] = /^<fetch\b[^>]*>/i.exec(xml);
  if (/\s(?:top|count|page)\s*=/i.test(head)) {
    yield xml;
    return;
  }
  for (let page = 1; ; page++) yield xml.replace(/^<fetch\b/i, () => `<fetch page="${page}" count="${PAGE}"`);
}

async function fetchRows(store, mapping, filter, metadata) {
  const rows = [];
  for (const xml of fetchPages(mapping, filter)) {
    const answer = await store.fetchXml(xml, ADMINISTRATOR, { ...OPTIONS, metadata });
    if (answer.entity_name && answer.entity_name !== mapping.logicalName)
      throw new Error(`it reads ${answer.entity_name}`);
    for (const row of answer.entities) rows.push(row);
    if (!answer.more_records) break;
  }
  return rows;
}

/** The keys of the rows of `table` that a move names with `ids` or `filter`; null for all of them. */
export async function selectedKeys({ store, metadataFields }, table, { ids, filter }) {
  if (!ids && filter === undefined) return null;
  const mapping = store.resolveMapping(table);
  const named = ids && new Set(ids.map(keyText));
  if (filter === undefined) return { has: (key) => named.has(key.split('\u0001')[0]), named };
  let rows;
  try {
    const text = filter.trim();
    rows = await (text.startsWith('<') ? fetchRows : odataRows)(store, mapping, text, metadataFields);
  } catch (error) {
    throw refused(table, filter, error);
  }
  const keyOf = rowKeyOf(mapping, table);
  const keys = new Set(rows.map(keyOf));
  if (keys.has(null)) throw refused(table, filter, new Error(`it does not return ${mapping.idColumn}`));
  return {
    has: (key) => keys.has(key) && (!named || named.has(key.split('\u0001')[0])),
    named,
  };
}
