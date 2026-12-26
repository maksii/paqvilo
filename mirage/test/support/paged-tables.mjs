// Preloaded by paged-suites.mjs (`node --import`): keeps every table of every store in record pages and reports each
// call of the runtime's own code that copies a paged row or table without the record-aware cloner (lib/state-clone.mjs).
import fs from 'node:fs';
import { types } from 'node:util';
import { isMainThread } from 'node:worker_threads';

// Workers inherit this preload and have little memory (server logic: 32 MB): only the main thread loads the runtime.
const { DataStore } = isMainThread ? await import('../../lib/data.mjs') : {};
const { cloneRecordGraph } = isMainThread ? await import('../../lib/record-clone.mjs') : {};
const { pagedRecordsOf, rawRecordOf } = isMainThread ? await import('../../lib/record-tables.mjs') : {};

const REPORT = process.env.PAQ_TEST_PAGED_REPORT;
const runtimeCode = new URL('../../', import.meta.url).href;
const cloner = /\/lib\/(?:state-clone|record-clone|record-tables)\.mjs:/;
const violations = new Set();
let paged = 0;

/** The line that called the replaced global `wrapper`, when it is the runtime's own code. */
function runtimeCaller(wrapper) {
  const at = {};
  Error.captureStackTrace(at, wrapper);
  const line = at.stack.split('\n')[1] ?? '';
  return line.includes(runtimeCode) && !line.includes(runtimeCode + 'test') && !line.includes('/node_modules/')
    ? line.trim().replace(runtimeCode, 'mirage/')
    : null;
}

/** 'table' when `value` holds a paged table, 'row' when it holds only paged rows or their columns, else null. */
function holds(value) {
  const pending = [value],
    seen = new Set();
  let found = null;
  while (pending.length) {
    const item = pending.pop();
    if (!item || typeof item !== 'object' || seen.has(item)) continue;
    seen.add(item);
    if (pagedRecordsOf(item)) return 'table';
    if (rawRecordOf(item)) found = 'row';
    else if (!types.isProxy(item))
      for (const { value: child } of Object.values(Object.getOwnPropertyDescriptors(item)))
        if (child && typeof child === 'object') pending.push(child);
  }
  return found;
}

function pageTables(store) {
  const { tables, mappings } = store.state ?? {};
  for (const [table, rows] of Object.entries(tables ?? {})) {
    if (!Array.isArray(rows) || pagedRecordsOf(rows)) continue;
    tables[table] = store.ensureRecordSession().from(rows, { primaryKey: mappings?.[table]?.idColumn });
    paged += rows.length;
  }
}

function watchStores() {
  const { init, transact } = DataStore.prototype;
  DataStore.prototype.init = async function (...args) {
    const store = await init.apply(this, args);
    pageTables(this);
    return store;
  };
  DataStore.prototype.transact = function (...args) {
    // Tables that a preset, a reload or a new mapping made since. Nobody else works on the state now.
    if (!this.unpublished && !this.transactionsQueued && !this.inTransaction()) pageTables(this);
    return transact.apply(this, args);
  };
}

function watchCopies() {
  const nativeClone = globalThis.structuredClone,
    { stringify, parse } = JSON;
  let rowText = null;
  globalThis.structuredClone = function structuredClone(value, options) {
    try {
      return nativeClone(value, options);
    } catch (error) {
      if (error.name !== 'DataCloneError' || !holds(value)) throw error;
      const caller = runtimeCaller(structuredClone);
      // A test's own copy of a row or a state is no concern of the runtime.
      if (!caller) return cloneRecordGraph(value);
      if (!cloner.test(caller)) violations.add(`structuredClone of a paged ${holds(value)} ${caller}`);
      throw error;
    }
  };
  JSON.stringify = function (value, ...options) {
    const text = stringify(value, ...options);
    const held = value && typeof value === 'object' ? holds(value) : null;
    if (!held) return text;
    const caller = runtimeCaller(JSON.stringify);
    if (caller && held === 'table' && !cloner.test(caller))
      violations.add(`JSON text of a whole paged table ${caller}`);
    rowText = text;
    return text;
  };
  JSON.parse = function (text, ...options) {
    if (rowText !== null && text === rowText) {
      const caller = runtimeCaller(JSON.parse);
      if (caller && !cloner.test(caller)) violations.add(`JSON copy of a paged row ${caller}`);
    }
    return parse(text, ...options);
  };
}

if (isMainThread) {
  watchStores();
  watchCopies();
  process.on('exit', () => fs.writeFileSync(REPORT, JSON.stringify({ paged, violations: [...violations] })));
}
