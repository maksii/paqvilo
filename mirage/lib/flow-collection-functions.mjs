// The string, collection and object functions of the workflow definition language beyond the ones flow-runtime.mjs evaluates
// itself: https://learn.microsoft.com/azure/logic-apps/expression-functions-reference#string-functions, #collection-functions and
// #manipulation-functions-json--xml.
import { DataError } from './data-error.mjs';
import { compareNumeric, isExactNumeric } from './exact-numeric.mjs';
import { knownPropertyFailure, propertyKey } from './flow-property-names.mjs';
import { checkSortTypes, sortFieldFailure } from './flow-template-errors.mjs';

const fail = (message) => {
  throw new DataError(message, 400, 'LocalFlowExpression');
};
const isNumber = (value) => isExactNumeric(value) || typeof value === 'number';
const isObject = (value) =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value) && !isExactNumeric(value);
const requireStrings = (values, name) => {
  if (values.some((value) => typeof value !== 'string')) fail(`${name}() requires strings.`);
};
const requireArray = (value, name) => {
  if (!Array.isArray(value)) fail(`${name}() requires an array.`);
};

// ---- Positions in a text. Case is ignored one character at a time, so that every position is one of the text itself.
const folded = (text) =>
  Array.from({ length: text.length }, (item, index) => {
    const upper = text[index].toUpperCase();
    return upper.length === 1 ? upper : text[index];
  }).join('');
function indexOf([text, search]) {
  requireStrings([text, search], 'indexOf');
  return folded(text).indexOf(folded(search));
}
function lastIndexOf([text, search]) {
  requireStrings([text, search], 'lastIndexOf');
  if (!text) return search ? -1 : 0;
  return search ? folded(text).lastIndexOf(folded(search)) : text.length - 1;
}
function nthIndexOf([text, search, occurrence]) {
  requireStrings([text, search], 'nthIndexOf');
  if (!Number.isSafeInteger(occurrence) || occurrence === 0 || !search)
    fail('nthIndexOf() requires a search text and an occurrence other than 0.');
  const source = folded(text),
    wanted = folded(search),
    found = [];
  for (let at = source.indexOf(wanted); at >= 0; at = source.indexOf(wanted, at + 1)) found.push(at);
  return found.at(occurrence > 0 ? occurrence - 1 : occurrence) ?? -1;
}
function slice([text, start, end]) {
  requireStrings([text], 'slice');
  if (![start, end ?? 0].every(Number.isSafeInteger)) fail('slice() requires integer positions.');
  return text.slice(start, end ?? undefined);
}

// ---- Arrays
function chunk([collection, length]) {
  if (typeof collection !== 'string' && !Array.isArray(collection)) fail('chunk() requires a string or an array.');
  if (!Number.isSafeInteger(length) || length < 1) fail('chunk() requires a length of at least 1.');
  return Array.from({ length: Math.ceil(collection.length / length) }, (item, index) =>
    collection.slice(index * length, (index + 1) * length),
  );
}
function reverse([collection]) {
  requireArray(collection, 'reverse');
  return collection.toReversed();
}
// Built with the first comparison (the first collator of a process costs some milliseconds).
let collator;
const BY_LANGUAGE = () => (collator ??= new Intl.Collator('en', { sensitivity: 'accent' }));
/** Texts by language, without letter case: greater(), less() and sort() by a property (recorded 2026-12-23). */
export const compareTexts = (a, b) => BY_LANGUAGE().compare(a, b);
// Numbers sort by value, false before true and null first. The texts of a plain array sort by their UTF-16 code units
// (recorded 2026-12-23).
function compareKeys(a, b, byProperty) {
  if (isNumber(a) && isNumber(b)) return compareNumeric(a, b);
  if (byProperty && typeof a === 'string') return compareTexts(a, b);
  if (a === b) return 0;
  if (a === null || b === null) return a === null ? -1 : 1;
  return a < b ? -1 : 1;
}
function sort([collection, name]) {
  requireArray(collection, 'sort');
  if (name != null && typeof name !== 'string') fail('sort() requires the name of a property to sort by.');
  const keyOf = (item) => {
    if (name == null) return item ?? null;
    const key = isObject(item) ? propertyKey(item, name) : undefined;
    if (key === undefined) throw sortFieldFailure(name);
    return item[key];
  };
  const entries = collection.map((item) => ({ item, key: keyOf(item) }));
  checkSortTypes(
    entries.map(({ key }) => key),
    name,
  );
  return entries.sort((a, b) => compareKeys(a.key, b.key, name != null)).map(({ item }) => item);
}
function commonItems([first, ...others], sameValue) {
  const kept = [],
    within = (list, item) => list.some((other) => sameValue(other, item));
  for (const item of first) if (!within(kept, item) && others.every((list) => within(list, item))) kept.push(item);
  return kept;
}
function commonProperties(objects) {
  if (!objects.every(isObject)) fail('intersection() requires arrays or objects, not both.');
  const names = Object.keys(objects[0]).filter((name) => objects.every((item) => Object.hasOwn(item, name)));
  return objectOf(names.map((name) => [name, objects.at(-1)[name]]));
}
const intersection = (collections, state, { sameValue }) =>
  collections.every(Array.isArray) ? commonItems(collections, sameValue) : commonProperties(collections);

// ---- Objects
function requireName(name) {
  if (typeof name !== 'string') fail('The name of a property must be a string.');
  if (['__proto__', 'constructor', 'prototype'].includes(name)) fail('Unsafe flow property.');
}
function objectOf(entries) {
  for (const [name] of entries) requireName(name);
  return Object.fromEntries(entries);
}
function requireObject(value, name) {
  if (!isObject(value)) fail(`${name}() requires an object.`);
}
// The key of the object that a name stands for, or undefined.
function keyOfName(object, name, caller) {
  requireObject(object, caller);
  requireName(name);
  const key = propertyKey(object, name);
  if (key !== undefined) requireName(key);
  return key;
}
const without = (object, key) => Object.fromEntries(Object.entries(object).filter(([name]) => name !== key));
// A property that is set keeps the spelling it has and moves to the end, also when its name is exact.
function setProperty([object, name, value]) {
  const key = keyOfName(object, name, 'setProperty') ?? name;
  return { ...without(object, key), [key]: value };
}
function addProperty([object, name, value]) {
  if (keyOfName(object, name, 'addProperty') !== undefined) throw knownPropertyFailure(name, object);
  return { ...object, [name]: value };
}
function removeProperty([object, name]) {
  return without(object, keyOfName(object, name, 'removeProperty'));
}
// Names match without case and keep the spelling of the first object; arrays merge by index.
function mergeValues(first, second) {
  if (Array.isArray(first) && Array.isArray(second))
    return Array.from({ length: Math.max(first.length, second.length) }, (item, index) => {
      if (index >= second.length) return first[index];
      return index < first.length ? mergeValues(first[index], second[index]) : second[index];
    });
  if (!isObject(first) || !isObject(second)) return second;
  const names = new Map(Object.keys(first).map((name) => [name.toLowerCase(), name])),
    merged = new Map(Object.entries(first));
  for (const [name, value] of Object.entries(second)) {
    const known = names.get(name.toLowerCase());
    merged.set(known ?? name, known === undefined ? value : mergeValues(first[known], value));
  }
  return objectOf([...merged]);
}
function mergeObjects([first, second]) {
  requireObject(first, 'mergeObjects');
  requireObject(second, 'mergeObjects');
  return mergeValues(first, second);
}

function typeOf(value) {
  if (value == null) return 'null';
  if (isNumber(value)) return 'number';
  return Array.isArray(value) ? 'array' : typeof value;
}
function strongEquals(values, state, { sameValue }) {
  const types = new Set(values.map(typeOf).filter((type) => type !== 'null'));
  if (types.size > 1) return fail('strongEquals() requires values of the same type.');
  return values.every((value) => sameValue(value ?? null, values[0] ?? null));
}

/** The functions of this module by their lower-case name, each (arguments, state, { sameValue }) => value. */
export const COLLECTION_FUNCTIONS = {
  indexof: indexOf,
  lastindexof: lastIndexOf,
  nthindexof: nthIndexOf,
  slice,
  array: ([value]) => [value],
  chunk,
  reverse,
  sort,
  intersection,
  addproperty: addProperty,
  setproperty: setProperty,
  removeproperty: removeProperty,
  mergeobjects: mergeObjects,
  strongequals: strongEquals,
};
