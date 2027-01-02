import { types } from 'node:util';
import { materializeRecord, pagedRecordsOf, rawRecordOf, recordTablesCreated } from './record-tables.mjs';
import { cloneRecordGraph, copyTarget, objectKeys } from './record-clone.mjs';
import { untracked } from './state-tracking.mjs';

const BULK_ROWS = 100000;
const MEMO_PARTITION_LIMIT = 4000000;
const own = (value, name) => Object.hasOwn(value, name);

/** Wide heterogeneous metadata maps need dictionary storage without changing
 * their public Object prototype or the data-property semantics of object spread.
 * Starting with null-prototype storage avoids a separate descriptor transition
 * chain for every table's distinct primary-key column. */
export function plainDataObject(...sources) {
  const result = Object.setPrototypeOf(Object.create(null), Object.prototype),
    property = { value: undefined, writable: true, enumerable: true, configurable: true };
  for (const source of sources) {
    if (source == null) continue;
    for (const key of Reflect.ownKeys(Object(source))) {
      if (!Object.getOwnPropertyDescriptor(source, key)?.enumerable) continue;
      property.value = source[key];
      Object.defineProperty(result, key, property);
    }
  }
  return result;
}
const descriptorValue = (value, key) => {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor && own(descriptor, 'value') ? descriptor.value : undefined;
};

const bulkRows = (value) => {
  if (!value || typeof value !== 'object' || types.isProxy(value)) return false;
  if (Array.isArray(value)) return value.length >= BULK_ROWS;
  const tables = descriptorValue(value, 'tables') ?? value;
  if (!tables || typeof tables !== 'object' || types.isProxy(tables)) return false;
  let count = 0;
  for (const key of Object.keys(tables)) {
    const rows = descriptorValue(tables, key);
    if (!Array.isArray(rows) || types.isProxy(rows)) return false;
    count += rows.length;
  }
  return count >= BULK_ROWS;
};
const bulkMetadata = (value) => {
  if (!value || typeof value !== 'object' || types.isProxy(value)) return false;
  const entities = descriptorValue(value, 'mappings') ?? descriptorValue(value, 'tables') ?? value;
  if (!entities || typeof entities !== 'object' || types.isProxy(entities)) return false;
  let fields = 0;
  for (const key of Object.keys(entities)) {
    const table = descriptorValue(entities, key);
    if (!table || typeof table !== 'object' || types.isProxy(table)) continue;
    for (const section of ['fields', 'fieldMetadata', 'attributes', 'relationships']) {
      const values = descriptorValue(table, section);
      if (values && typeof values === 'object' && !types.isProxy(values)) fields += Object.keys(values).length;
    }
    if (fields >= BULK_ROWS) return true;
  }
  return false;
};

const member = (object, key) =>
  object && typeof object === 'object' && !types.isProxy(object) ? descriptorValue(object, key) : undefined;

const bulkSourceComponents = (value) => {
  const dataverse = member(value, 'dataverse') ?? value;
  const components = member(dataverse, 'sourceSolutionComponents');
  const baseline = member(components, 'baseline');
  return baseline && typeof baseline === 'object' && !types.isProxy(baseline) && Object.keys(baseline).length >= 1000;
};

// The memo partition of an object: a hash of its first value, so that one collection does not hold every object.
function memoBucket(source, keys) {
  const sample = keys.length ? descriptorValue(source, keys[0]) : undefined;
  if (typeof sample === 'number') return sample & 255;
  let bucket = 0;
  if (typeof sample === 'string')
    for (let i = 0; i < Math.min(64, sample.length); i++) bucket = (bucket * 31 + sample.charCodeAt(i)) & 255; // NOSONAR: UTF-16 code unit semantics are required
  return bucket;
}

function makePlainTarget(source, context) {
  const { memos, notPlain, setTop } = context;
  if (types.isProxy(source) || JSON.isRawJSON?.(source)) throw notPlain;
  const array = Array.isArray(source),
    prototype = Object.getPrototypeOf(source);
  if (!array && prototype !== Object.prototype && prototype !== null) throw notPlain;
  const keys = Object.keys(source),
    bucket = memoBucket(source, keys);
  for (let memo = memos[bucket]; memo; memo = memo.previous) {
    const target = memo.values.get(source);
    if (target !== undefined) return target;
  }
  if (!memos[bucket] || memos[bucket].count >= MEMO_PARTITION_LIMIT)
    memos[bucket] = { values: new Map(), count: 0, previous: memos[bucket] ?? null };
  const objects = objectKeys(source, keys),
    rest = objects ?? keys,
    target = copyTarget(source, objects);
  memos[bucket].values.set(source, target);
  memos[bucket].count++;
  if (rest.length) setTop({ source, target, keys: rest, index: 0 });
  return target;
}

function copyPlainFrame(frame, context) {
  const { blocked, property, notPlain, make } = context;
  const key = frame.keys[frame.index++],
    descriptor = Object.getOwnPropertyDescriptor(frame.source, key);
  if (!descriptor || !own(descriptor, 'value')) throw notPlain;
  const item = descriptor.value;
  if (typeof item === 'function' || typeof item === 'symbol') throw notPlain;
  const copied = item !== null && typeof item === 'object' ? make(item) : item;
  if (blocked.has(key)) {
    property.value = copied;
    Object.defineProperty(frame.target, key, property);
  } else frame.target[key] = copied;
}

// Assignment is safe for ordinary keys. Inherited setters/read-only properties
// require CreateDataProperty semantics, including customized array prototypes.
function guardedKeys() {
  const blocked = new Set();
  for (const base of [Object.prototype, Array.prototype]) {
    for (let current = base; current; current = Object.getPrototypeOf(current)) {
      if (types.isProxy(current)) return null;
      for (const key of Object.getOwnPropertyNames(current)) {
        const descriptor = Object.getOwnPropertyDescriptor(current, key);
        if (!own(descriptor, 'value') || !descriptor.writable) blocked.add(key);
      }
    }
  }
  return blocked;
}

/** Copy ordinary data graphs without a complete serialization buffer. Aliases,
 * cycles, sparse arrays and native data-property semantics remain intact.
 * Special types/accessors/proxies use structuredClone without invoking a getter
 * first. Memo partitions also avoid one collection's entry limit at high volume. */
export function copyPlainGraph(value) {
  if (value === null || typeof value !== 'object')
    return typeof value === 'function' || typeof value === 'symbol' ? structuredClone(value) : value;
  const blocked = guardedKeys();
  if (!blocked) return structuredClone(value);
  const notPlain = Symbol('native clone required');
  const memos = Object.create(null);
  let top = null,
    result;
  const property = { value: undefined, enumerable: true, writable: true, configurable: true };
  const context = {
    blocked,
    notPlain,
    property,
    memos,
    make: null,
    setTop(frame) {
      frame.parent = top;
      top = frame;
    },
  };
  context.make = (source) => makePlainTarget(source, context);
  try {
    result = context.make(value);
    while (top) {
      const frame = top;
      if (frame.index === frame.keys.length) {
        top = frame.parent;
        continue;
      }
      copyPlainFrame(frame, context);
    }
    return result;
  } catch (error) {
    if (error !== notPlain) throw error;
    top = null;
    property.value = undefined;
    return structuredClone(value);
  }
}

// Runtime state keeps paged tables in `tables`; checking those members is not a graph walk.
const stateTables = (value) => {
  const tables =
    value && typeof value === 'object' && !types.isProxy(value) ? descriptorValue(value, 'tables') : undefined;
  if (!tables || typeof tables !== 'object' || types.isProxy(tables)) return false;
  for (const key of Object.keys(tables)) if (pagedRecordsOf(descriptorValue(tables, key))) return true;
  return false;
};

/**
 * A private copy of a state, or a part of one, that shares the text of its source whatever its size. Native cloning, which
 * cloneStateData uses for smaller states, copies every string as well.
 */
export const copyStateGraph = (value) =>
  recordTablesCreated && (pagedRecordsOf(value) || stateTables(value))
    ? cloneRecordGraph(value, { forkTables: true })
    : copyPlainGraph(untracked(value));

// Every object of state.dataverse.sourceSolutionComponents, which holds an entry for every form, view and other component of
// the sources, that is frozen here with all it holds.
const shared = new WeakSet();

/** The values of a plain object or array, or null when it holds anything but plain data. */
function plainValues(object) {
  const prototype = types.isProxy(object) ? undefined : Object.getPrototypeOf(object);
  if (!Array.isArray(object) && prototype !== Object.prototype && prototype !== null) return null;
  const values = [];
  for (const key of Reflect.ownKeys(object)) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    const plain = typeof key === 'string' && own(descriptor, 'value');
    if (!plain || ['function', 'symbol'].includes(typeof descriptor.value)) return null;
    values.push(descriptor.value);
  }
  return values;
}

/** Freezes a part that private copies of the state share, with everything in it. Only plain data can be shared. */
function freezePart(part) {
  if (shared.has(part)) return true;
  const objects = new Set([part]);
  for (const object of objects) {
    const values = plainValues(object);
    if (!values) return false;
    for (const value of values)
      if (value !== null && typeof value === 'object' && !shared.has(value)) objects.add(value);
  }
  for (const object of objects) shared.add(Object.freeze(object));
  return true;
}

// An overlay entry without a change of its component: null for a deleted one.
const isUnchanged = (entry) =>
  entry === null || (Object.keys(entry.values ?? {}).length === 0 && !entry.unset?.length && !entry.from);

/** The overlays for a private copy: shared while no entry records a change, else a copy with the changed entries copied. */
function privateOverlays(overlays) {
  if (shared.has(overlays)) return overlays;
  const changed = Object.entries(overlays).filter(([, entry]) => !isUnchanged(entry));
  if (!changed.length) return freezePart(overlays) ? overlays : undefined;
  if (!Object.values(overlays).every((entry) => entry === null || !isUnchanged(entry) || freezePart(entry)))
    return undefined;
  return { ...overlays, ...cloneStateData(Object.fromEntries(changed)) };
}

/**
 * cloneStateData for the rollback points and working copies of a store. The entries that record the components of the
 * sources grow with every form and view of an organization and hardly ever change, so the copy shares them: they are
 * frozen here, and a writer replaces them (writableOverlays). An entry that records a change is copied.
 */
export function clonePrivateState(source) {
  const value = untracked(source),
    whole = member(value, 'dataverse'),
    dataverse = whole ?? value,
    components = member(dataverse, 'sourceSolutionComponents');
  if (!components) return copyComponents(value) ?? cloneStateData(value, PRIVATE);
  const kept = copyComponents(components);
  if (!kept) return cloneStateData(value, PRIVATE);
  const without = { ...dataverse, sourceSolutionComponents: null };
  const copy = cloneStateData(whole ? { ...value, dataverse: without } : without, PRIVATE);
  (whole ? copy.dataverse : copy).sourceSolutionComponents = kept;
  return copy;
}
const PRIVATE = { forkTables: true };

// A private copy of state.dataverse.sourceSolutionComponents that shares its frozen entries; null when `components` is
// not that, or cannot be shared.
function copyComponents(components) {
  const baseline = member(components, 'baseline'),
    overlays = member(components, 'overlays');
  if (!baseline || !overlays || !freezePart(baseline)) return null;
  const kept = privateOverlays(overlays);
  if (!kept) return null;
  const copy = cloneStateData({ ...components, baseline: null, overlays: null }, PRIVATE);
  return Object.assign(copy, { baseline, overlays: kept });
}

/** The overlays of state.dataverse.sourceSolutionComponents (`components`) to change: a copy of its own once they are shared. */
export function writableOverlays(components) {
  if (Object.isFrozen(components.overlays)) components.overlays = { ...components.overlays };
  return components.overlays;
}

// Native cloning is fast for small values. Large JSON state/metadata needs no
// duplicated scalar strings or deserialized wire buffer. Record proxies are not
// structured-cloneable: a graph holding one elsewhere is detected by that clone
// failing, and is then copied by the record-aware cloner (which reports every
// other unsupported value with the same DataCloneError).
export const cloneStateData = (source, options) => {
  // A state whose containers a running transaction tracks is read without handing its members out.
  const value = untracked(source);
  if (recordTablesCreated && (pagedRecordsOf(value) || stateTables(value))) return cloneRecordGraph(value, options);
  // A row of a paged table is a facade over the stored values.
  if (recordTablesCreated && rawRecordOf(value)) return materializeRecord(value);
  try {
    return bulkRows(value) || bulkMetadata(value) || bulkSourceComponents(value)
      ? copyPlainGraph(value)
      : structuredClone(value);
  } catch (error) {
    if (!recordTablesCreated || error?.name !== 'DataCloneError') throw error;
    return cloneRecordGraph(value, options);
  }
};
