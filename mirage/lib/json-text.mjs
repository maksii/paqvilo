import { types } from 'node:util';

// Coalesce immutable values in owned, parsed JSON objects. Cache entries and
// journal rows otherwise duplicate recurring text across independent parses.
// Separate bounded generations keep recurring GUID references from being
// displaced by unique display text. Neither pool outlives this load. Mutable objects
// remain independent and all bytes/checksums still cover the original file.
export function createJsonTextCoalescer() {
  const pool = (limit) => {
    let current = new Map(),
      previous = new Map();
    return (value) => {
      const existing = current.get(value);
      if (existing !== undefined) return existing;
      const retained = previous.get(value) ?? value;
      if (current.size >= limit) {
        previous = current;
        current = new Map();
      }
      current.set(retained, retained);
      return retained;
    };
  };
  // At most 8,192 ordinary strings (16–256 characters) and 131,072 GUID-shaped
  // strings (36 characters), independent of the number of restored rows.
  const text = pool(4096),
    guid = pool(65536);
  // Consecutive rows often repeat a longer description. Reuse just the last one
  // without hashing long strings or retaining an unbounded payload.
  let previousLong;
  return (row) => {
    if (!row || typeof row !== 'object') return;
    for (const key of Object.keys(row)) {
      const value = row[key];
      if (typeof value !== 'string' || value.length < 16 || value.length > 4096) continue;
      if (value.length > 256) {
        if (value === previousLong) row[key] = previousLong;
        else previousLong = value;
        continue;
      }
      const identifier =
        value.length === 36 && value[8] === '-' && value[13] === '-' && value[18] === '-' && value[23] === '-';
      row[key] = identifier ? guid(value) : text(value);
    }
  };
}

const isContainer = (value) => value !== null && typeof value === 'object' && !types.isProxy(value);

/**
 * Makes `target`, data just parsed, hold the very strings of `source` wherever both have the same text at the same place.
 * Only text is shared, which nothing can change: every object and array of `target` stays its own.
 */
function shareText(target, source) {
  const pending = [[target, source]];
  while (pending.length) {
    const [to, from] = pending.pop();
    for (const key of Object.keys(to)) {
      if (!Object.hasOwn(from, key)) continue;
      const known = from[key];
      if (typeof known === 'string' && to[key] === known) to[key] = known;
      else if (isContainer(to[key]) && isContainer(known)) pending.push([to[key], known]);
    }
  }
}

// Whether a copy of `known` has the columns of `row`, in that order, and nothing else.
function sameColumns(columns, known) {
  if (Object.getOwnPropertySymbols(known).length) return false;
  const names = Object.keys(known);
  return names.length === columns.length && columns.every((name, at) => name === names[at] && name !== '__proto__');
}

/**
 * `row`, just parsed, as an object of its own that takes the least memory beside `known`, the same row of a state in
 * memory. It shares the text. Rows with many optional columns hardly ever have the same ones, and the engine then
 * describes each parsed row apart, which takes more than its values: a copy of `known` uses the description of `known`.
 */
export function compactRow(row, known) {
  if (!isContainer(row) || !isContainer(known) || Array.isArray(row) || Array.isArray(known)) return row;
  const columns = Object.keys(row);
  if (!sameColumns(columns, known)) {
    shareText(row, known);
    return row;
  }
  const copy = { ...known };
  for (const column of columns) {
    const value = row[column];
    if (isContainer(value) && isContainer(known[column])) shareText(value, known[column]);
    if (!Object.is(copy[column], value)) copy[column] = value;
  }
  return copy;
}

/** Brings `state`, just read from a file, to the least memory beside `known`, the state the file is a copy of. */
export function compactState(state, known, { rows = true } = {}) {
  const { tables, ...sections } = state;
  shareText(sections, known);
  if (!rows) return;
  for (const [name, table] of Object.entries(tables ?? {})) {
    const source = known.tables?.[name];
    if (!isContainer(table) || !isContainer(source)) continue;
    for (let index = 0; index < table.length; index++) table[index] = compactRow(table[index], source[index]);
  }
}
