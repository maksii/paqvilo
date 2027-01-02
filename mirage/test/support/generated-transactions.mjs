// Generated transactions over a small state, with a plain-object model as their oracle: outer steps and SDK calls
// (savepoints) that commit or fail, then a commit or a failure.
import assert from 'node:assert/strict';
import { emptyState } from '../../lib/data.mjs';

const plain = (value) => structuredClone(value);

// A small deterministic generator (mulberry32): a failing sequence is reproduced by its seed.
export const random = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const TABLES = ['t0', 't1', 't2', 't3', 't4', 't5'];
export const seedState = () => {
  const state = emptyState();
  for (const [index, name] of TABLES.entries()) {
    if (index === 5) continue; // t5 starts absent
    state.mappings[name] = { logicalName: name, idColumn: name + 'id', fields: { v: { type: 'number' } } };
    state.tables[name] = Array.from({ length: index + 1 }, (_, n) => ({ [name + 'id']: n, v: n }));
  }
  return state;
};
// The same state with members in every part that holds no rows: single ones, lists and stores of entries.
export const seedSections = () => {
  const state = seedState();
  state.dataverse = { ...state.dataverse, invented: { first: { value: 1 }, second: { value: 2 } } };
  state.dataverse.diagnostics = [{ code: 'A' }, { code: 'B' }];
  state.dataverse.files = { one: { blocks: [1] }, two: { blocks: [2] } };
  state.dataverse.auditDetails = { one: { note: 1 }, two: { note: 2 } };
  state.simulator = {
    ...state.simulator,
    invented: { value: 1 },
    flowRuns: { one: { journal: { step: 1 } }, two: { journal: { step: 2 } } },
  };
  state.permissions = [
    { id: 'one', entity: 't0' },
    { id: 'two', entity: 't1' },
  ];
  return state;
};
// Where `sectionSteps` change something: the members of a container, by a path from the state.
const SECTION_PATHS = [
  [],
  ['dataverse'],
  ['simulator'],
  ['dataverse', 'files'],
  ['dataverse', 'auditDetails'],
  ['dataverse', 'invented'],
  ['simulator', 'flowRuns'],
];
// A change of one member below one of these containers: edited where it is, replaced, removed, added or read.
function sectionStep(next) {
  const pick = (list) => list[Math.floor(next() * list.length)],
    path = pick(SECTION_PATHS),
    kind = pick(['edit', 'edit', 'replace', 'remove', 'add', 'read']),
    value = Math.floor(next() * 1000),
    position = next();
  // The parts that every state has are changed below, never removed or replaced.
  const fixed = new Set(['tables', 'mappings', 'dataverse', 'simulator', 'version', 'settings']);
  const apply = ({ state }) => {
    const container = path.reduce((part, name) => part?.[name], state);
    if (!container) return;
    const names = Object.keys(container).filter((name) => !fixed.has(name) && typeof container[name] === 'object'),
      name = names[Math.floor(position * names.length)];
    if (kind === 'add') container['added' + (value % 3)] = { value };
    else if (name === undefined || container[name] === null) return;
    else if (kind === 'edit' && Array.isArray(container[name])) container[name].push({ value });
    else if (kind === 'edit') container[name]['k' + (value % 3)] = { value };
    else if (kind === 'replace') container[name] = Array.isArray(container[name]) ? [{ value }] : { value };
    else if (kind === 'remove') delete container[name];
  };
  return { kind: `section-${kind}`, table: path.join('.') || 'state', apply };
}

// One generated step: a function that applies the same change to a target, { state, rowApi }. The store target reads
// the state through the store on every step (the tracked contract); the model target is a plain object.
function generateStep(next, { rowApiOnly }) {
  const pick = (list) => list[Math.floor(next() * list.length)],
    table = pick(TABLES),
    value = Math.floor(next() * 1000),
    position = next();
  const at = (rows) => Math.floor(position * rows.length);
  const kinds = [
    [
      'insert',
      ({ state, rowApi }) =>
        state.tables[table] && rowApi.insert(table, state.tables[table], { [table + 'id']: value, v: value }),
    ],
    [
      'mutate',
      ({ state, rowApi }) =>
        state.tables[table]?.length && rowApi.mutate(table, state.tables[table], at(state.tables[table]), { v: value }),
    ],
    [
      'remove',
      ({ state, rowApi }) =>
        state.tables[table]?.length && rowApi.remove(table, state.tables[table], at(state.tables[table])),
    ],
    [
      'mapping',
      ({ state }) => state.mappings[table] && (state.mappings[table].fields['f' + (value % 4)] = { type: 'x' + value }),
    ],
    [
      'mapping-drop-field',
      ({ state }) => state.mappings[table] && delete state.mappings[table].fields['f' + (value % 4)],
    ],
    ['section', ({ state }) => (state.settings['k' + (value % 3)] = value)],
    [
      'create-table',
      ({ state }) => {
        if (state.tables[table]) return;
        state.tables[table] = [];
        state.mappings[table] = { logicalName: table, idColumn: table + 'id', fields: {} };
      },
    ],
  ];
  if (!rowApiOnly)
    kinds.push(
      [
        'edit-in-place',
        ({ state }) => state.tables[table]?.length && (state.tables[table][at(state.tables[table])].v = value),
      ],
      ['push', ({ state }) => state.tables[table]?.push({ [table + 'id']: value, v: value })],
      ['splice', ({ state }) => state.tables[table]?.length && state.tables[table].splice(at(state.tables[table]), 1)],
      [
        'replace-table',
        ({ state }) =>
          state.tables[table] && (state.tables[table] = state.tables[table].map((row) => ({ ...row, v: value }))),
      ],
      [
        'drop-table',
        ({ state }) => {
          delete state.tables[table];
          delete state.mappings[table];
        },
      ],
      ['read-all', ({ state }) => Object.values(state.tables).reduce((sum, rows) => sum + rows.length, 0)],
    );
  const [kind, apply] = pick(kinds);
  return { kind, table, apply };
}

const storeTarget = (store) => ({
  get state() {
    return store.state;
  },
  rowApi: {
    insert: (table, rows, row) => store.insertRow(table, rows, row),
    mutate: (table, rows, index, values) => store.mutateRow(table, rows, index, values),
    remove: (table, rows, index) => store.removeRow(table, rows, index),
  },
});
const modelTarget = (model) => ({
  get state() {
    return model.state;
  },
  rowApi: {
    insert: (table, rows, row) => rows.push(row),
    mutate: (table, rows, index, values) => Object.assign(rows[index], values),
    remove: (table, rows, index) => rows.splice(index, 1),
  },
});

// One generated transaction: outer steps, SDK calls (savepoints) that commit or fail, then a commit or a failure.
export function generateTransaction(next, { journaled, sections = false }) {
  const step = (options) => (sections && next() < 0.6 ? sectionStep(next) : generateStep(next, options));
  const parts = [];
  for (let count = 1 + Math.floor(next() * 6); count > 0; count--) {
    if (next() < 0.3) {
      const steps = Array.from({ length: 1 + Math.floor(next() * 3) }, () => step({ rowApiOnly: true }));
      parts.push({ sdk: steps, fails: next() < 0.4 });
    } else parts.push({ step: step({ rowApiOnly: journaled }) });
  }
  return { parts, fails: next() < 0.4 };
}

const sdkFailure = new Error('the SDK call failed'),
  outerFailure = new Error('the transaction failed');

// The whole-copy model of a transaction: every backup and savepoint is a complete copy of a plain state. Without
// `independent` a failure also discards the SDK calls that committed (a visible change set).
export function runOnModel(model, transaction, { independent = true } = {}) {
  const target = modelTarget(model),
    start = plain(model.state);
  let committed = null; // the state at the last SDK call that committed on its own
  for (const part of transaction.parts) {
    if (part.step) {
      part.step.apply(target);
      continue;
    }
    const savepoint = plain(model.state);
    for (const step of part.sdk) step.apply(target);
    if (part.fails) model.state = savepoint;
    else committed = plain(model.state);
  }
  if (transaction.fails) model.state = (independent && committed) || start;
}

export async function runOnStore(store, transaction, options) {
  const target = storeTarget(store);
  const run = store.transact(() => {
    for (const part of transaction.parts) {
      if (part.step) {
        part.step.apply(target);
        continue;
      }
      try {
        store.sdkMutation(() => {
          for (const step of part.sdk) step.apply(target);
          if (part.fails) throw sdkFailure;
        });
      } catch (error) {
        if (error !== sdkFailure) throw error;
      }
    }
    if (transaction.fails) throw outerFailure;
  }, options);
  if (transaction.fails) await assert.rejects(run, outerFailure);
  else await run;
}

export const describeTransaction = (transaction) =>
  JSON.stringify({
    fails: transaction.fails,
    parts: transaction.parts.map((part) =>
      part.step
        ? `${part.step.kind}:${part.step.table}`
        : { sdk: part.sdk.map((step) => `${step.kind}:${step.table}`), fails: part.fails },
    ),
  });
