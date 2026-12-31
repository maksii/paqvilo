import { isDeepStrictEqual, types } from 'node:util';
import { pagedRecordsOf, rawRecordOf, recordTablesCreated } from './record-tables.mjs';
import { untracked } from './state-tracking.mjs';
const recordVersion = Symbol('record version');

export function hasRecordGraph(value) {
  if (!recordTablesCreated) return false;
  const pending = [untracked(value)],
    seen = new WeakSet();
  while (pending.length) {
    const item = pending.pop();
    if (!item || typeof item !== 'object' || seen.has(item)) continue;
    if (pagedRecordsOf(item) || rawRecordOf(item)) return true;
    if (types.isProxy(item)) continue;
    seen.add(item);
    // State tables are the common large case; inspect them before metadata.
    if (tablesHaveRecordGraph(item)) return true;
    enqueueGraphChildren(item, pending);
  }
  return false;
}

function tablesHaveRecordGraph(item) {
  const tables = Object.getOwnPropertyDescriptor(item, 'tables')?.value;
  if (!tables || typeof tables !== 'object' || types.isProxy(tables)) return false;
  for (const key of Object.keys(tables))
    if (pagedRecordsOf(Object.getOwnPropertyDescriptor(tables, key)?.value)) return true;
  return false;
}

function enqueueGraphChildren(item, pending) {
  if (types.isMap(item)) {
    for (const [key, value] of item) pending.push(key, value);
  } else if (types.isSet(item)) {
    for (const value of item) pending.push(value);
  } else
    for (const key of Object.keys(item)) {
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      if (descriptor && Object.hasOwn(descriptor, 'value') && descriptor.value && typeof descriptor.value === 'object')
        pending.push(descriptor.value);
    }
}

/**
 * The keys of an ordinary object whose values are objects, or null when it holds something else than plain data. Such an
 * object is copied in one step, and its objects are replaced then: the copy has the compact object form. One of more than a
 * dozen columns that is filled key by key takes several times the memory.
 */
export function objectKeys(source, keys) {
  if (Array.isArray(source) || Object.getOwnPropertySymbols(source).length) return null;
  let plain = true;
  const objects = keys.filter((key) => {
    const descriptor = Object.getOwnPropertyDescriptor(source, key),
      value = descriptor?.value;
    if (!descriptor || !Object.hasOwn(descriptor, 'value') || ['function', 'symbol'].includes(typeof value))
      plain = false;
    return value !== null && typeof value === 'object';
  });
  return plain ? objects : null;
}

/** What the copy of `source` starts as; `objects` is the answer of objectKeys. */
export function copyTarget(source, objects) {
  if (Array.isArray(source)) return new Array(source.length);
  return objects ? { ...source } : {};
}

// Internal state copies fork immutable pages. Public values remain ordinary
// structured-clone data, including array holes, aliases, cycles and native types.
export function cloneRecordGraph(value, { forkTables = false, recordVersions = false } = {}) {
  const memo = new Map(),
    frames = [];
  const define = (target, key, item) =>
    Object.defineProperty(target, key, { value: item, enumerable: true, configurable: true, writable: true });
  const make = (source) => {
    if (source === null || typeof source !== 'object')
      return typeof source === 'function' || typeof source === 'symbol' ? structuredClone(source) : source;
    if (memo.has(source)) return memo.get(source);
    const table = cloneTableValue(source, { memo, frames, make, define, forkTables, recordVersions });
    if (table.handled) return table.value;
    const native = cloneNativeValue(source, { memo, frames, make });
    if (native.handled) return native.value;
    const names = Object.keys(source),
      objects = objectKeys(source, names),
      keys = objects ?? names;
    const target = copyTarget(source, objects);
    memo.set(source, target);
    if (!keys.length) return target;
    frames.push({
      next: 0,
      run() {
        if (this.next === keys.length) return false;
        const key = keys[this.next++];
        define(target, key, make(source[key]));
        return true;
      },
    });
    return target;
  };
  const result = make(value);
  while (frames.length) {
    const frame = frames.at(-1);
    if (!frame.run()) frames.pop();
  }
  return result;
}

function cloneTableValue(source, { memo, frames, make, define, forkTables, recordVersions }) {
  const paged = pagedRecordsOf(source);
  if (paged && recordVersions) {
    const version = { [recordVersion]: paged.fingerprint() };
    memo.set(source, version);
    return { handled: true, value: version };
  }
  if (paged && forkTables) {
    const target = paged.fork();
    memo.set(source, target);
    return { handled: true, value: target };
  }
  const raw = rawRecordOf(source);
  if (raw) {
    const target = make(raw);
    memo.set(source, target);
    return { handled: true, value: target };
  }
  if (!paged) return { handled: false };
  const target = new Array(paged.length),
    rows = new Map();
  memo.set(source, target);
  frames.push({
    next: 0,
    run() {
      if (this.next === paged.length) return false;
      const index = this.next++,
        id = paged.id(index);
      if (id) {
        let row = rows.get(id);
        if (!row) {
          row = make(paged.raw(index, { borrow: true }));
          rows.set(id, row);
        }
        define(target, index, row);
      }
      return true;
    },
  });
  return { handled: true, value: target };
}

function cloneNativeValue(source, { memo, frames, make }) {
  if (types.isProxy(source)) return { handled: true, value: structuredClone(source) };
  if (types.isMap(source) || types.isSet(source)) return cloneCollection(source, { memo, frames, make });
  if (ArrayBuffer.isView(source)) return cloneArrayBufferView(source, memo, make);
  if (!isStructuredNativeValue(source)) return { handled: false };
  const target = structuredClone(source);
  memo.set(source, target);
  return { handled: true, value: target };
}

function cloneCollection(source, { memo, frames, make }) {
  const map = types.isMap(source),
    target = map ? new Map() : new Set();
  memo.set(source, target);
  const iterator = map ? source.entries() : source.values();
  frames.push({
    run() {
      const next = iterator.next();
      if (next.done) return false;
      if (map) target.set(make(next.value[0]), make(next.value[1]));
      else target.add(make(next.value));
      return true;
    },
  });
  return { handled: true, value: target };
}

function cloneArrayBufferView(source, memo, make) {
  const native = structuredClone(source),
    buffer = make(source.buffer);
  const target = types.isDataView(source)
    ? new DataView(buffer, source.byteOffset, source.byteLength)
    : new native.constructor(buffer, source.byteOffset, source.length);
  memo.set(source, target);
  return { handled: true, value: target };
}

function isStructuredNativeValue(source) {
  return (
    types.isAnyArrayBuffer(source) ||
    types.isDate(source) ||
    types.isRegExp(source) ||
    types.isBoxedPrimitive(source) ||
    types.isNativeError(source) ||
    types.isWeakMap(source) ||
    types.isWeakSet(source) ||
    types.isPromise(source) ||
    types.isKeyObject(source) ||
    types.isCryptoKey(source) ||
    source instanceof URL ||
    source instanceof URLSearchParams ||
    source instanceof WeakRef ||
    source instanceof FinalizationRegistry ||
    (typeof Blob !== 'undefined' && source instanceof Blob) ||
    JSON.isRawJSON?.(source)
  );
}

// The general comparison: native deep equality, or the same comparison over
// copies in which every paged table is replaced by its content fingerprint.
function projectedEqual(left, right) {
  if (!hasRecordGraph(left) && !hasRecordGraph(right)) return isDeepStrictEqual(left, right);
  const project = (value) => {
    const memo = new Map(),
      frames = [];
    const make = (source) => {
      if (!source || typeof source !== 'object' || !hasRecordGraph(source)) return source;
      if (memo.has(source)) return memo.get(source);
      const table = pagedRecordsOf(source);
      if (table) {
        const version = { [recordVersion]: table.fingerprint() };
        memo.set(source, version);
        return version;
      }
      const prototype = Object.getPrototypeOf(source);
      if (types.isProxy(source) || (!Array.isArray(source) && prototype !== Object.prototype && prototype !== null))
        return cloneRecordGraph(source, { recordVersions: true });
      const target = Array.isArray(source) ? new Array(source.length) : Object.create(prototype);
      memo.set(source, target);
      frames.push({
        source,
        target,
        keys: Reflect.ownKeys(source).filter((key) => Object.prototype.propertyIsEnumerable.call(source, key)),
        index: 0,
      });
      return target;
    };
    const result = make(value);
    while (frames.length) {
      const frame = frames.at(-1);
      if (frame.index === frame.keys.length) {
        frames.pop();
        continue;
      }
      const key = frame.keys[frame.index++];
      Object.defineProperty(frame.target, key, {
        value: make(frame.source[key]),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return result;
  };
  return isDeepStrictEqual(project(left), project(right));
}

const PENDING = 2,
  GENERAL = 3,
  MAX_DEPTH = 1000;
const { hasOwnProperty } = Object.prototype;
const keysOf = Object.keys,
  symbolsOf = Object.getOwnPropertySymbols,
  prototypeOf = Object.getPrototypeOf;
// true for an ordinary array, false for an ordinary object, otherwise undefined.
const ordinaryKind = (value, prototype) => {
  if (prototype === Object.prototype || prototype === null) return false;
  if (prototype === Array.prototype && Array.isArray(value)) return true;
  return undefined;
};
// With these built-in values, a constructor or tag comparison of ordinary
// objects and arrays is exactly a prototype comparison.
const ordinaryPrototypes = () =>
  Object.prototype.constructor === Object &&
  Array.prototype.constructor === Array &&
  Object.prototype[Symbol.toStringTag] === undefined &&
  Array.prototype[Symbol.toStringTag] === undefined;

/** One resumable pass. Ordinary objects and arrays (Object.prototype, null or
 * Array.prototype, ordered string keys, no symbols, no own `constructor`) are
 * compared here with isDeepStrictEqual's rules; paged tables compare by content
 * fingerprint and record facades by their raw value. Any other pair is compared
 * by isDeepStrictEqual when its subtree holds no records, ancestors or shared
 * objects; otherwise, and for very deep or cyclic graphs, the whole comparison
 * falls back to projectedEqual. `symbolFreeRight` states that every ordinary
 * object on the right was created by a copy that never defines symbol keys.
 * `ordered`: objects that name equal members in another order are different,
 * as their text is (isDeepStrictEqual takes them for equal). */
class Comparison {
  constructor(left, right, { symbolFreeRight = false, ordered = false } = {}) {
    this.left = left;
    this.right = right;
    this.symbolFreeRight = symbolFreeRight;
    this.ordered = ordered;
    this.as = [];
    this.bs = [];
    this.keys = [];
    this.next = [];
    this.top = -1;
    this.visited = 0;
    this.started = false;
    this.result = undefined;
  }
  // 1 equal, 0 different, PENDING frame pushed, GENERAL fall back.
  pair(a, b) {
    if (a === b) return a !== 0 || Object.is(a, b) ? 1 : 0;
    if (typeof a !== 'object' || typeof b !== 'object')
      return typeof a === 'number' && Number.isNaN(a) && b !== b ? 1 : 0; // NOSONAR: operand may not be a number
    if (a === null || b === null) return 0;
    this.visited++;
    if (types.isProxy(a) || types.isProxy(b)) return this.pairProxy(a, b);
    return this.pairOrdinary(a, b);
  }
  pairProxy(a, b) {
    const tableA = pagedRecordsOf(a),
      tableB = pagedRecordsOf(b);
    if (tableA || tableB) return tableA && tableB && tableA.fingerprint() === tableB.fingerprint() ? 1 : 0;
    const rawA = rawRecordOf(a),
      rawB = rawRecordOf(b);
    if (rawA || rawB) return this.pair(rawA ?? a, rawB ?? b);
    return this.delegate(a, b);
  }
  pairOrdinary(a, b) {
    const prototype = prototypeOf(a),
      other = prototypeOf(b),
      array = ordinaryKind(a, prototype);
    if (array === undefined || ordinaryKind(b, other) === undefined) return this.delegate(a, b);
    if (hasOwnProperty.call(a, 'constructor') || hasOwnProperty.call(b, 'constructor')) return this.delegate(a, b);
    if (other !== prototype) return 0;
    if (symbolsOf(a).length || (!this.symbolFreeRight && symbolsOf(b).length)) return this.delegate(a, b);
    const checked = this.ordinaryKeys(a, b, array);
    if (checked.outcome !== undefined) return checked.outcome;
    const { keys } = checked;
    if (this.top + 1 >= MAX_DEPTH) return GENERAL;
    const top = ++this.top;
    this.as[top] = a;
    this.bs[top] = b;
    this.keys[top] = keys;
    this.next[top] = 0;
    return PENDING;
  }
  /* NOSONAR: single-pass routine, splitting it would change shared state */ ordinaryKeys(a, b, array) {
    let keys = null;
    if (array) {
      if (a.length !== b.length) return { outcome: 0 };
      if (keysOf(a).length !== a.length || keysOf(b).length !== b.length) return { outcome: this.delegate(a, b) };
      if (!a.length) return { outcome: 1 };
    } else {
      keys = keysOf(a);
      const others = keysOf(b);
      if (keys.length !== others.length) return { outcome: 0 };
      for (let i = 0; i < keys.length; i++) if (keys[i] !== others[i]) return { outcome: this.delegate(a, b) };
      if (!keys.length) return { outcome: 1 };
    }
    return { keys };
  }
  delegate(a, b) {
    if (!this.isolated(a) || !this.isolated(b)) return GENERAL;
    return isDeepStrictEqual(a, b) && (!this.ordered || sameKeyOrder(a, b)) ? 1 : 0;
  }
  // A delegated subtree must hold no record, no current ancestor and no object twice.
  isolated(value) {
    const ancestors = new Set(),
      seen = new Set(),
      pending = [value];
    for (let top = 0; top <= this.top; top++) ancestors.add(this.as[top]).add(this.bs[top]);
    while (pending.length) {
      const item = pending.pop();
      if (!item || typeof item !== 'object') continue;
      if (seen.has(item) || ancestors.has(item) || pagedRecordsOf(item) || rawRecordOf(item)) return false;
      seen.add(item);
      if (types.isProxy(item)) continue;
      enqueueComparisonChildren(item, pending);
    }
    return true;
  }
  finish(outcome) {
    this.as.length = this.bs.length = this.keys.length = this.next.length = 0;
    this.top = -1;
    this.result =
      outcome === GENERAL
        ? projectedEqual(this.left, this.right) && (!this.ordered || sameKeyOrder(this.left, this.right))
        : outcome === 1;
    return this.result;
  }
  /** Compare until `budget` more objects have been visited; undefined while unfinished. */
  run(budget) {
    if (this.result !== undefined) return this.result;
    if (!this.started) {
      this.started = true;
      if (!ordinaryPrototypes()) return this.finish(GENERAL);
      const outcome = this.pair(this.left, this.right);
      if (outcome !== PENDING) return this.finish(outcome);
    }
    const limit = this.visited + budget;
    while (this.top >= 0) {
      if (this.visited >= limit) return undefined;
      const top = this.top,
        a = this.as[top],
        b = this.bs[top],
        keys = this.keys[top],
        index = this.next[top];
      const outcome = this.advanceFrame(top, a, b, keys, index);
      if (outcome === undefined) continue;
      if (outcome === 0 || outcome === GENERAL) return this.finish(outcome);
    }
    return this.finish(1);
  }
  advanceFrame(top, a, b, keys, index) {
    if (keys) {
      if (index === keys.length) {
        this.top--;
        return undefined;
      }
      this.next[top] = index + 1;
      return this.pair(a[keys[index]], b[keys[index]]);
    }
    if (index === a.length) {
      this.top--;
      return undefined;
    }
    this.next[top] = index + 1;
    const x = a[index],
      y = b[index];
    if ((x === undefined && !hasOwnProperty.call(a, index)) || (y === undefined && !hasOwnProperty.call(b, index))) {
      this.top--;
      return this.delegate(a, b);
    }
    return this.pair(x, y);
  }
}

function enqueueComparisonChildren(item, pending) {
  if (types.isMap(item)) {
    for (const [key, entry] of item) pending.push(key, entry);
  } else if (types.isSet(item)) {
    for (const entry of item) pending.push(entry);
  } else
    for (const key of keysOf(item)) {
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      if (descriptor && Object.hasOwn(descriptor, 'value')) pending.push(descriptor.value);
    }
}

// Whether two objects name their members in the same order; the values of those members are put on `pending`, in pairs.
function sameKeys(value, other, pending) {
  const keys = keysOf(value),
    others = keysOf(other);
  if (keys.length !== others.length) return false;
  for (const [index, key] of keys.entries()) {
    if (key !== others[index]) return false;
    const member = Object.getOwnPropertyDescriptor(value, key),
      otherMember = Object.getOwnPropertyDescriptor(other, key);
    if (Object.hasOwn(member, 'value') && Object.hasOwn(otherMember, 'value'))
      pending.push(member.value, otherMember.value);
  }
  return true;
}
const entered = (value) => value !== null && typeof value === 'object' && !types.isProxy(value);
// Whether two equal values also name their members in the same order, at every depth. Records and paged tables are
// not entered: their content has no order of its own here.
function sameKeyOrder(left, right) {
  const pending = [left, right],
    seen = new Set();
  while (pending.length) {
    const other = pending.pop(),
      value = pending.pop();
    if (!entered(value) || !entered(other) || seen.has(value)) continue;
    seen.add(value);
    if (!sameKeys(value, other, pending)) return false;
  }
  return true;
}

/** isDeepStrictEqual, except that paged tables compare by their immutable
 * content fingerprint and record facades by their raw JSON value. */
export function privateRecordEqual(left, right, options) {
  return new Comparison(untracked(left), untracked(right), options).run(Infinity);
}

/** The same comparison, yielding to the event loop after each `quantum` visited
 * objects. `stats.visited` and `stats.pauses` accumulate the work performed. */
export async function privateRecordEqualAsync(
  left,
  right,
  { quantum = 8192, pause = () => new Promise((resolve) => setImmediate(resolve)), stats, ...options } = {},
) {
  if (!Number.isSafeInteger(quantum) || quantum < 1) throw TypeError('Invalid comparison quantum');
  const comparison = new Comparison(untracked(left), untracked(right), options);
  try {
    for (;;) {
      const result = comparison.run(quantum);
      if (result !== undefined) return result;
      if (stats) stats.pauses = (stats.pauses ?? 0) + 1;
      await pause();
    }
  } finally {
    if (stats) stats.visited = (stats.visited ?? 0) + comparison.visited;
  }
}
