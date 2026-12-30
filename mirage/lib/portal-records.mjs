import { portalField } from './portal-field.mjs';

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

export const nameKey = (value) =>
  String(value ?? '')
    .trim()
    .toLowerCase();

const templateIndexes = new WeakMap();
const templateName = (template, key) => (template && typeof template === 'object' ? (template.name ?? key) : undefined);

// A record may have been renamed in place or, without a name, moved under a different key.
function sameTemplates(known, templates, keys) {
  if (known.rows.length !== keys.length) return false;
  for (let position = 0; position < keys.length; position++) {
    const key = keys[position];
    const template = templates[key];
    if (known.rows[position] !== template || known.names[position] !== templateName(template, key)) return false;
  }
  return true;
}

function templateIndex(templates) {
  const keys = Object.keys(templates);
  const known = templateIndexes.get(templates);
  if (known && sameTemplates(known, templates, keys)) return known;
  const rows = [],
    names = [],
    exact = new Map(),
    folded = new Map();
  for (const key of keys) {
    const template = templates[key];
    const name = templateName(template, key);
    rows.push(template);
    names.push(name);
    if (name === undefined) continue;
    if (!exact.has(name)) exact.set(name, template);
    const normalized = nameKey(name);
    if (!folded.has(normalized)) folded.set(normalized, template);
  }
  const index = { rows, names, exact, folded };
  templateIndexes.set(templates, index);
  return index;
}

/**
 * (reference) => the web template record a name selects: the first in portal.templates order whose name equals it exactly,
 * else the first whose trimmed, case-insensitive name does. Bind once per render or source inspection.
 * A portal.templates[name] property by itself holds only the last record imported under that name.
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

/** Whether a page (or its language copy) is bound to an inactive page template: such a page is not found. */
export function pageTemplateInactive(portal, page) {
  const templateId = page?.pageTemplateId;
  return Boolean(templateId) && (portal?.inactivePageTemplates ?? []).some((template) => template.id === templateId);
}

/** Explicit page-template choices select the active source even when both references exist. */
export function pageTemplateKind(template) {
  const value = portalField(template?.metadata ?? {}, 'type');
  if (Number(value) === 756150000) return 'rewrite';
  if (Number(value) === 756150001) return 'web-template';
  // Older or partial exports omit the choice; infer the source from the references.
  if (template?.webTemplateId) return 'web-template';
  if (template?.rewriteUrl) return 'rewrite';
  return null;
}
