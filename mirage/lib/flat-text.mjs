// V8 keeps text that code joined ('a' + b, a template string) as a tree of its parts, several times as large as the
// text. Here the rows that a data pack has built get the plain text instead. An engine that does nothing of this keeps
// the same values: only memory depends on it.
import v8 from 'node:v8';
import { types } from 'node:util';
import { pagedRecordsOf } from './record-tables.mjs';

// V8 keeps shorter text flat when code joins it.
const JOINED_LENGTH = 13;
const BATCH = 1000;
// One joined column takes about 30 bytes in each row when it is read, flat text nothing.
const JOINED_BYTES = 8;

const plain = (value) => value !== null && typeof value === 'object' && !types.isProxy(value);

// Reading one character makes the text flat in place and lets go of its parts. A small wrapper around it remains. The
// answer is kept, because an optimizer may leave out a read that nobody uses.
let _characters = 0;
function readText(owner, key, text) {
  _characters ^= text.charCodeAt(text.length - 1); // NOSONAR: UTF-16 code unit semantics are required
}
// Splitting at a character that the text does not hold answers the flat text itself, without wrapper and without a copy.
function replaceText(owner, key, text) {
  const parts = text.split('\0', 2);
  if (parts.length === 1 && Object.hasOwn(owner, key)) owner[key] = parts[0];
}

// Visits the text of one object and answers the objects in it, added to `found`. A row has nearly always none.
function visitMembers(value, visit, found) {
  let nested = found;
  for (const key in value) {
    const member = value[key];
    if (typeof member === 'string') {
      if (member.length >= JOINED_LENGTH) visit(value, key, member);
    } else if (plain(member)) {
      nested ??= new Set();
      nested.add(member);
    }
  }
  return nested;
}

function visitRow(row, visit) {
  // The text of a frozen row can only be replaced in a copy, and a pack may keep such a row for other uses.
  if (!plain(row) || Object.isFrozen(row)) return;
  try {
    const nested = visitMembers(row, visit, null);
    // The set grows while it is read, and holds an object that refers to itself once.
    if (nested) for (const value of nested) if (!Object.isFrozen(value)) visitMembers(value, visit, nested);
  } catch (error) {
    // A read-only column keeps the text it has.
    if (!(error instanceof TypeError)) throw error;
  }
}

/** Puts plain text in place of the joined text of a row that code has just built. Answers the row. */
export function flattenRow(row) {
  visitRow(row, replaceText);
  return row;
}

// How much the heap grows while the text of `rows` is read.
function readingTakes(rows) {
  const before = v8.getHeapStatistics().used_heap_size;
  for (const row of rows) visitRow(row, readText);
  return v8.getHeapStatistics().used_heap_size - before;
}

// Replacing takes several times as long as reading, and most of it is wasted on text that is flat already. Reading joined
// text allocates its flat form, but only the first time; what the walk itself allocates, it allocates again. So the heap
// tells whether a batch had joined text. A batch that this misses keeps the small wrappers, its parts are gone.
function holdsJoinedText(rows) {
  if (rows.length < BATCH) return true;
  const limit = JOINED_BYTES * rows.length,
    first = readingTakes(rows);
  if (first >= 0 && first <= limit) return false;
  // Clearly below zero, other work of the process took part, such as a collection. Replacing is right in any case.
  return first < 0 || Math.abs(first - readingTakes(rows)) > limit;
}

/** flattenRow for every row of `tables`. Paged tables and record sources hold no rows in memory. */
export function flattenRows(tables) {
  if (!plain(tables)) return;
  for (const rows of Object.values(tables)) {
    if (!Array.isArray(rows) || types.isProxy(rows) || pagedRecordsOf(rows)) continue;
    for (let start = 0; start < rows.length; start += BATCH) {
      const batch = rows.slice(start, start + BATCH);
      if (holdsJoinedText(batch)) batch.forEach(flattenRow);
    }
  }
}
