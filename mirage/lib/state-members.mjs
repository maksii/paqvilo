/**
 * Journal operations for the changed members of one state section (`mappings`, `settings`, ...), so an edit of one table
 * mapping does not write every mapping again. A section is a JSON value; `path` names a member inside it.
 */
import { types } from 'node:util';
import { privateRecordEqual } from './record-clone.mjs';
import { cloneStateData } from './state-clone.mjs';
import { DataError } from './data-error.mjs';

// A value whose JSON text is shorter than this is written whole: naming its members would save nothing.
const WHOLE_CHARACTERS = 4096;
// Deeper members are written whole. No section nests this deep, and a circular one then fails in the serializer.
const MAX_DEPTH = 12;
const MAX_COMPARED_DEPTH = 64;

const put = (object, key, value) =>
  Object.defineProperty(object, key, { value, writable: true, enumerable: true, configurable: true });

/** Whether the JSON text of `value` is longer than `limit` characters; the walk ends as soon as that is known. */
function longerThan(value, limit) {
  let left = limit;
  const pending = [value];
  while (pending.length && left >= 0) {
    const item = pending.pop();
    left -= typeof item === 'string' ? item.length + 3 : 4;
    if (types.isProxy(item)) return true;
    if (!item || typeof item !== 'object') continue;
    const names = Object.keys(item);
    // The brackets, quotes and commas of the members alone, before any of them is visited.
    left -= Array.isArray(item) ? names.length : names.reduce((sum, name) => sum + name.length + 3, 0);
    if (left >= 0) for (const name of names) pending.push(item[name]);
  }
  return left < 0;
}

/** An object the journal can address by member: plain data that serializes as its own enumerable properties. */
function addressable(value) {
  if (!value || typeof value !== 'object' || types.isProxy(value) || typeof value.toJSON === 'function') return false;
  if (Array.isArray(value)) return true;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

const written = (value) => value !== undefined && typeof value !== 'function' && typeof value !== 'symbol';
const memberNames = (value) => Object.keys(value).filter((name) => written(value[name]));

function sameMembers(left, right, depth) {
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  if (Array.isArray(left))
    return left.length === right.length && left.every((item, index) => sameJson(item, right[index], depth));
  const names = memberNames(left);
  return (
    names.length === memberNames(right).length &&
    names.every((name) => Object.hasOwn(right, name) && sameJson(left[name], right[name], depth))
  );
}
function sameJson(left, right, depth) {
  if (left === right) return true;
  if (depth > 0 && addressable(left) && addressable(right)) return sameMembers(left, right, depth - 1);
  return privateRecordEqual(left, right);
}
/**
 * Whether the file would hold the same for both. A member that is undefined is not written, so a value made again at a
 * start equals the loaded one that lacks it.
 */
export const equalInFile = (left, right) =>
  left === right || privateRecordEqual(left, right) || sameJson(left, right, MAX_COMPARED_DEPTH);

/** The kept names must stay in order and the new ones must follow them: replay appends a new member at the end. */
function keepsOrder(before, after) {
  const kept = after.filter((name) => before.has(name));
  let index = 0;
  for (const name of before) if (name === kept[index]) index++;
  return index === kept.length && after.slice(0, kept.length).every((name, at) => name === kept[at]);
}

function objectMembers(before, after, path, emit, depth) {
  const names = new Set(memberNames(before)),
    next = memberNames(after);
  if (!keepsOrder(names, next)) return false;
  const present = new Set(next);
  for (const name of names) if (!present.has(name)) emit({ path: [...path, name], remove: true });
  for (const name of next)
    compare(names.has(name) ? { value: before[name] } : null, after[name], [...path, name], emit, depth);
  return true;
}

function arrayMembers(before, after, path, emit, depth) {
  // A shorter array, or one with an omitted element (null in JSON), is written whole.
  if (after.length < before.length || !after.every(written) || !before.every(written)) return false;
  if (Object.keys(after).length !== after.length || Object.keys(before).length !== before.length) return false;
  for (let index = 0; index < after.length; index++)
    compare(index < before.length ? { value: before[index] } : null, after[index], [...path, index], emit, depth);
  return true;
}

function compare(previous, value, path, emit, depth) {
  if (previous && equalInFile(previous.value, value)) return;
  const before = previous?.value,
    descend =
      path.length < depth &&
      addressable(before) &&
      addressable(value) &&
      Array.isArray(before) === Array.isArray(value) &&
      longerThan(value, WHOLE_CHARACTERS);
  if (descend && (Array.isArray(value) ? arrayMembers : objectMembers)(before, value, path, emit, depth)) return;
  emit({ path, value });
}

/**
 * The operations that turn section `key` from `before` into `after`; a `section` operation when it is small. Members
 * below `depth` levels are not named: the value holding them is written whole.
 */
function sectionMembers(key, before, after, depth = MAX_DEPTH) {
  const entries = [];
  const emit = ({ path, remove, value }) => {
    if (!path.length) entries.push({ op: 'section', key, value });
    else if (remove) entries.push({ op: 'remove-member', key, path });
    else entries.push({ op: 'member', key, path, value });
  };
  compare({ value: before }, after, [], emit, depth);
  return entries;
}

const damaged = (key) =>
  new DataError(`The local state journal names a missing member of section ${key}`, 500, 'StateIntegrity');

function ownMember(container, name) {
  if (!container || typeof container !== 'object') return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(container, name);
  return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
}

function ownedChild(parent, name, child, owned) {
  const copy = Array.isArray(child)
    ? child.slice()
    : Object.defineProperties({}, Object.getOwnPropertyDescriptors(child));
  owned.add(copy);
  put(parent, name, copy);
  return copy;
}

/**
 * Applies a `member` or `remove-member` operation to `state`. With `owned` (a WeakSet), containers that are not in it
 * belong to another state object: they are copied before they change.
 */
export function applyMember(state, { op, key, path, value }, owned = null) {
  if (!Array.isArray(path) || !path.length || !path.every((name) => typeof name === 'string' || Number.isInteger(name)))
    throw damaged(key);
  let parent = state;
  for (const name of [key, ...path.slice(0, -1)]) {
    const child = ownMember(parent, name);
    if (!child || typeof child !== 'object') throw damaged(key);
    parent = owned && !owned.has(child) ? ownedChild(parent, name, child, owned) : child;
  }
  const name = path.at(-1);
  if (op === 'member') {
    if (Array.isArray(parent) && !(Number.isInteger(name) && name >= 0 && name <= parent.length)) throw damaged(key);
    put(parent, name, value);
  } else if (Array.isArray(parent)) throw damaged(key);
  else delete parent[name];
}

// Sections that may hold as much as the tables: a change names a mapping or a preset and writes that one whole, so no
// copy of the section is needed to know that its path exists in the file.
const SHALLOW = new Set(['mappings', 'presets']);
const cloneValue = (value) => cloneStateData(value, { forkTables: true });

/**
 * The sections of the journal file, as copies the runtime never changes. Member operations are made against them, not
 * against the state a transaction began on: a value written to that state outside a transaction is not in the file, and
 * an operation naming a member of it could not be replayed.
 */
export class FileSections {
  #sections = {};
  constructor(state) {
    for (const [key, value] of Object.entries(state)) if (key !== 'tables') this.#set(key, value);
  }
  #set(key, value) {
    put(this.#sections, key, SHALLOW.has(key) ? addressable(value) && !Array.isArray(value) : cloneValue(value));
  }
  /**
   * The operations that write `value` as section `key`; none when the file holds it already. `before` is what a
   * transaction began on, which decides for a section without a copy here.
   */
  changes(key, before, value) {
    if (!Object.hasOwn(this.#sections, key)) return [{ op: 'section', key, value }];
    if (!SHALLOW.has(key)) return sectionMembers(key, this.#sections[key], value);
    if (equalInFile(before, value)) return [];
    return this.#sections[key] ? sectionMembers(key, before, value, 1) : [{ op: 'section', key, value }];
  }
  /** Follows operations the file now holds. */
  apply(entries) {
    for (const { op, key, path, value } of entries)
      if (op === 'section') this.#set(key, value);
      else if (op === 'remove-section') delete this.#sections[key];
      else if (!SHALLOW.has(key)) applyMember(this.#sections, { op, key, path, value: cloneValue(value) });
  }
}
