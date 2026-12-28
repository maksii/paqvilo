// What the engine and its hosts remember about a table row beside its columns. The notes are held by object identity, so
// they never appear in JSON, snapshots, comparisons or copies that a formula makes.
const notes = new WeakMap();
const templates = new WeakSet();
let rowCount = 0;
const newRowId = () => {
  rowCount += 1;
  return `row:${rowCount}`;
};

/** The identity of a row that outlives an edit (Patch and UpdateIf replace the object), or undefined. */
export const rowId = (row) => notes.get(row)?.id;
/** Gives a new collection row, or a row read from a data source, its identity. */
export function identifyRow(row, id = newRowId()) {
  notes.set(row, { id });
  return row;
}
/** Gives a record a formula writes out in a table, or a counted row, its place as identity: the row stays the same one when
 * the formula answers other values in it. */
export function placeRow(row, place) {
  notes.set(row, { id: `place:${place}` });
  return row;
}
/** Passes everything known about a row on to the object that stands for the same row (an edited or extended copy). */
export function carryRow(from, to) {
  const note = notes.get(from);
  if (note && !notes.has(to)) notes.set(to, note);
  return to;
}
/** Passes only the identity on, to a record that a formula shaped from the row. */
export function carryRowId(from, to) {
  const id = rowId(from);
  if (id !== undefined && !notes.has(to)) notes.set(to, { id });
  return to;
}
/** Links a copy of a gallery's row to the gallery and the row it shows. */
export function linkRow(row, link) {
  notes.set(row, { ...notes.get(row), link });
  return row;
}
export const rowLink = (row) => notes.get(row)?.link;
/** Marks the record Defaults answers: Patch with it always adds a row. */
export function markTemplate(record) {
  templates.add(record);
  return record;
}
export const isTemplate = (record) => templates.has(record);
