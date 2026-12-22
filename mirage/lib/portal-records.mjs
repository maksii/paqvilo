// Lookups over the records, pages and web templates of a loaded portal, built once per array (or templates object). A reload replaces the arrays, so an index
// ends with its array; one whose elements were added, removed or replaced in place is built again, so no access decision
// reads a rule, role or page the portal no longer holds.
const indexes = new WeakMap();

function sameElements(before, now) {
  if (before.length !== now.length) return false;
  for (let position = 0; position < now.length; position++) if (before[position] !== now[position]) return false;
  return true;
}

function indexOf(rows, build) {
  const known = indexes.get(rows);
  if (known && sameElements(known.rows, rows)) return known.index;
  const index = build(rows);
  indexes.set(rows, { rows: [...rows], index });
  return index;
}

const byKind = (records) => Map.groupBy(records, (record) => record.kind);

function byId(pages) {
  const index = new Map();
  for (const page of pages) if (!index.has(page.id)) index.set(page.id, page);
  return index;
}

const nameKey = (value) =>
  String(value ?? '')
    .trim()
    .toLowerCase();

function webTemplatesByName(templates) {
  const exact = new Map();
  const folded = new Map();
  for (const [key, template] of Object.entries(templates)) {
    if (!template || typeof template !== 'object') continue;
    const name = template.name ?? key;
    if (!exact.has(name)) exact.set(name, template);
    if (!folded.has(nameKey(name))) folded.set(nameKey(name), template);
  }
  return { exact, folded };
}

const templateIndexes = new WeakMap();

function templateIndex(templates) {
  const rows = Object.values(templates);
  const known = templateIndexes.get(templates);
  if (known && sameElements(known.rows, rows)) return known.index;
  const index = webTemplatesByName(templates);
  templateIndexes.set(templates, { rows, index });
  return index;
}

/**
 * (reference) => the web template record a name selects: the first in portal.templates order whose name equals it exactly,
 * else the first whose trimmed, case-insensitive name does. The lookup answers for the templates the portal holds now.
 */
export function webTemplateLookup(portal) {
  const { exact, folded } = templateIndex(portal?.templates ?? {});
  return (reference) =>
    reference == null ? undefined : (exact.get(String(reference)) ?? folded.get(nameKey(reference)));
}

/** The portal's records of one kind in export order. The array is shared: callers must not change it. */
export const portalRecordsOfKind = (portal, kind) =>
  (portal.records && indexOf(portal.records, byKind).get(kind)) || [];

/** The portal's pages by id; the first page of an id, as a search through portal.pages finds it. */
export const portalPagesById = (portal) => (portal.pages ? indexOf(portal.pages, byId) : new Map());
