// Change log for Dataverse change tracking (Prefer: odata.track-changes and $deltatoken).
// Committed store events become per-table entries keyed by the org row version the commit produced (state.rowVersion,
// the counter behind versionnumber and the ETag); a delta token names that version, and a delta read answers with
// everything logged after it. Creates and updates take the next version per row they write; a commit whose counter did
// not move (a delete, a portal write) takes one here, so a token issued before the commit cannot hide it.
// A token's stamp is the log's epoch, so a token from another log (a restart, a reset) is expired, not replayed.
// ponytail: in-memory ring, so a token outlives the process only as an "expired" answer; persist the log if that matters.
// ponytail: epochs are whole seconds, made distinct per store; a new store in the same clock second as the old log aliases its tokens.
import { isDeepStrictEqual } from 'node:util';
import { batchRecordEdits, pagedRecordsOf, rowVersionFloor } from './record-tables.mjs';
import { untrackedEntries, untrackedMember, untrackedValues } from './state-tracking.mjs';
import { DataError } from './data-error.mjs';
import { isElastic } from './dataverse-elastic.mjs';

/** The org-wide row version: the persisted counter every Dataverse create, update and delete takes the next value of. */
const rowVersionOf = (store) => store.state?.rowVersion ?? 0;
function versionAfter(version) {
  const next = version + 1;
  if (!Number.isSafeInteger(next))
    throw new DataError('The organization row version exceeds the safe integer range.', 500, 'NumericVersionOverflow');
  return next;
}
export function nextRowVersion(store, previous = 0) {
  store.state.rowVersion = versionAfter(Math.max(rowVersionOf(store), rowVersionFloor(previous)));
  return store.state.rowVersion;
}

// The highest version among the rows of one table, and whether a row has none.
function versionsOf(rows) {
  const stored = pagedRecordsOf(rows);
  if (stored) {
    // ponytail: only a paged table without any version counts as unversioned; its index keeps no note of single rows.
    const max = stored.maximumVersion();
    return { max, missing: max === 0 && rows.length > 0 };
  }
  let max = 0,
    missing = false;
  for (const row of Array.isArray(rows) ? rows : []) {
    const version = row?.versionnumber;
    if (version == null) missing ||= Boolean(row);
    else max = Math.max(max, rowVersionFloor(version));
  }
  return { max, missing };
}

/**
 * The row that the organization itself adds, with its version. Before the counter starts, versionSeededRows gives it one. An
 * exhausted counter refuses writes, but no start: a seeded row then has no version.
 */
export function withRowVersion(store, row) {
  const version = rowVersionOf(store);
  if (version > 0 && version < Number.MAX_SAFE_INTEGER) row.versionnumber ??= nextRowVersion(store);
  return row;
}

/** Whether a stored row is the seeded one: the version that the organization gave it is no difference. */
export function isSeededRow(stored, row) {
  let others = 0;
  for (const name of Object.keys(row)) {
    if (!Object.hasOwn(stored, name)) return false;
    if (!Object.is(stored[name], row[name]) && !isDeepStrictEqual(stored[name], row[name])) return false;
    others++;
  }
  if (Object.hasOwn(stored, 'versionnumber') && !Object.hasOwn(row, 'versionnumber')) others++;
  return others === Object.keys(stored).length;
}

/** Rows that every start derives again, each with the version of the stored row that it equals. */
export function withStoredVersions(rows, stored, idColumn) {
  const previous = new Map((stored ?? []).map((row) => [row[idColumn], row]));
  return rows.map((row) => {
    const before = previous.get(row[idColumn]);
    return before && isSeededRow(before, row) ? { ...row, versionnumber: before.versionnumber } : row;
  });
}

function maxRowVersion(state, names) {
  let max = 0;
  const tables = names ? names.map((name) => untrackedMember(state.tables, name)) : untrackedValues(state.tables ?? {});
  for (const rows of tables) max = Math.max(max, versionsOf(rows).max);
  return max;
}

/**
 * Every row of a Dataverse table has a version, so a start gives one to each row that the sources, a data pack or the
 * organization seeded without. The rows of a virtual table come from its provider and have none. Starts the organization's
 * counter above every version in the state first. A later start finds no such row and only reads.
 */
export async function versionSeededRows(store, { change = (fn) => fn(), isVirtual = () => false } = {}) {
  const { state } = store;
  let max = Number(state.rowVersion ?? 0);
  const unversioned = [];
  for (const [table, rows] of untrackedEntries(state.tables ?? {})) {
    const versions = versionsOf(rows);
    max = Math.max(max, versions.max);
    if (versions.missing && untrackedMember(state.mappings, table) && !isVirtual(table)) unversioned.push(table);
  }
  state.rowVersion = max;
  const count = unversioned.reduce((sum, table) => sum + untrackedMember(state.tables, table).length, 0);
  if (!count || !Number.isSafeInteger(max + count)) return;
  const stamp = () => {
    for (const table of unversioned) {
      const rows = store.state.tables[table];
      stampLastRows(store, rows, rows.length);
    }
  };
  await change(() => store.transact(stamp, { cloneResult: false }));
}

// A pack bypasses the create pipeline. Stamp only the tables it supplies, leaving other rows (including rows
// without a stored version, whose ETag follows the content) alone. Count from the highest version already present.
export function stampSeededVersions(
  state,
  tables,
  { added = (_table, rows) => rows.length, retained, scanSuppliedOnly = false } = {},
) {
  const store = { state };
  const names = [...tables];
  if (!names.length) return;
  state.rowVersion = Math.max(
    Number(state.rowVersion ?? 0),
    maxRowVersion(state, scanSuppliedOnly ? names : undefined),
  );
  for (const table of names) {
    const rows = untrackedMember(state.tables, table);
    if (!Array.isArray(rows) || !rows.length) continue;
    const count = added(table, rows);
    if (count) stampLastRows(store, state.tables[table], count, retained?.get(table));
  }
}

// A dataset appends rows to an existing table. Keep earlier rows, including unversioned ones, untouched.
function stampLastRows(store, rows, count, retained) {
  const paged = pagedRecordsOf(rows);
  batchRecordEdits(rows, () => {
    for (let index = rows.length - count; index < rows.length; index++) {
      if (retained?.has(index)) continue;
      const row = paged ? paged.raw(index) : rows[index];
      if (row && typeof row === 'object' && row.versionnumber == null)
        rows[index] = { ...row, versionnumber: nextRowVersion(store) };
    }
  });
}

const DEFAULT_LIMIT = 10000;
const EXPIRED_MESSAGE = 'Version stamp associated with the client has expired. Please perform a full sync.';
const pad = (n) => String(n).padStart(2, '0');
const lower = (value) => String(value ?? '').toLowerCase();

/** Dataverse-style stamp inside the token: MM/dd/yyyy HH:mm:ss (UTC). */
function stamp(ms) {
  const d = new Date(ms);
  return `${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())}/${pad(d.getUTCFullYear())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

/** Dataverse escapes only a few characters in the token and keeps lowercase hex. */
export function encodeDeltaToken(token) {
  return encodeURIComponent(token)
    .replaceAll('!', '%21')
    .replace(/%[0-9A-F]{2}/g, (escape) => escape.toLowerCase());
}

/** ExpiredVersionStamp (0x80044352): the answer for a token this log cannot continue from. */
export function expiredVersionStamp() {
  return new DataError(EXPIRED_MESSAGE, 400, 'InvalidRequest', { innerCode: '0x80044352' });
}

// The version a committed row carries; null for a row without one (written by the portal and never by the pipeline).
const storedVersion = (row) => {
  const version = Number(row?.versionnumber ?? Number.NaN);
  return Number.isSafeInteger(version) ? version : null;
};

// Each log takes an epoch later than any earlier log of the same store, from its own clock (no process-wide state, so a
// fixed clock gives the same tokens in every run).
const nextEpoch = (store, clock) =>
  (store.changeLogEpoch = Math.max(Math.floor(clock() / 1000), (store.changeLogEpoch ?? 0) + 1));

/** What a change is tracked by: the row's id, and in an elastic table, whose entries name one, its partition too. */
export const changeKey = ({ id, partition }) =>
  partition === undefined ? lower(id) : `${lower(id)} ${JSON.stringify(partition)}`;

export function createChangeLog(store, { limit = DEFAULT_LIMIT, clock = () => Date.now() } = {}) {
  const entries = [];
  // The version the last logged commit took; a commit that leaves the counter where it was takes the next one.
  let lastStamp = rowVersionOf(store);
  // Tokens below this revision lack entries (trimmed away, or issued before this log existed: a restart under a fixed
  // clock takes the same epoch), so they are expired; a token at the current revision stays valid.
  let expiredBelow = rowVersionOf(store);
  let epoch = nextEpoch(store, clock);
  const epochStamp = () => stamp(epoch * 1000);
  // The id of a row and, in an elastic table, the partition that holds it.
  const rowNamed = (entity, row) => {
    try {
      const mapping = store.resolveMapping(entity);
      return {
        id: lower(row?.[mapping.idColumn]),
        ...(isElastic(mapping) ? { partition: row?.partitionid ?? null } : {}),
      };
    } catch {
      return { id: '' };
    }
  };
  const trim = () => {
    if (entries.length <= limit) return;
    const dropped = entries.splice(0, entries.length - limit);
    expiredBelow = Math.max(expiredBelow, dropped.at(-1).revision);
  };
  // Deletes and other unstamped writes take a revision in the committed-event consumer. Check capacity
  // before the save, while a failed allocation can still roll back the rows and their DATA files.
  const unguard = store.addCommitStager?.(() => {
    if (rowVersionOf(store) === lastStamp) versionAfter(lastStamp);
  });
  const unsubscribe = store.addCommittedEvents((events) => {
    if (rowVersionOf(store) === lastStamp) nextRowVersion(store);
    const revision = (lastStamp = rowVersionOf(store));
    for (const event of events) {
      const named = rowNamed(event.entity, event.row);
      const deleted = event.operation === 'delete';
      if (named.id)
        entries.push({ revision, entity: lower(event.entity), ...named, deleted, version: storedVersion(event.row) });
    }
    trim();
  });

  // A move of record dates (record-dates.mjs) writes rows without a record operation. More rows than the log holds expire
  // the tokens, as too many record writes do.
  const unsubscribeRestamped = store.onRestamped?.((entity) => {
    const named = [];
    let count = 0;
    store.onCommit(() => {
      if (count > limit) return api.reset();
      if (!count) return;
      if (rowVersionOf(store) === lastStamp) nextRowVersion(store);
      lastStamp = rowVersionOf(store);
      for (const entry of named) entries.push({ revision: lastStamp, entity: lower(entity), ...entry, deleted: false });
      trim();
    });
    return (before, after) => {
      count += 1;
      if (count > limit) return;
      const name = rowNamed(entity, after);
      if (name.id) named.push({ ...name, version: storedVersion(after) });
    };
  });

  // The last entry of each row of `entity` logged after `revision` and up to `until`, in log order.
  async function latest(entity, revision, until) {
    await store.flushCommittedEvents?.();
    if (revision < expiredBelow) throw expiredVersionStamp();
    const found = new Map();
    for (const entry of entries) {
      if (entry.revision <= revision || entry.revision > until || entry.entity !== lower(entity)) continue;
      const key = changeKey(entry);
      found.delete(key);
      found.set(key, entry);
    }
    return [...found.values()];
  }

  const api = {
    /** Token for the current row version and this log's epoch. */
    token: (revision = rowVersionOf(store)) => `${revision}!${epochStamp()}`,

    /** Logs a row whose version advanced outside a record write: a file or image column's own route. */
    note(entity, row) {
      lastStamp = rowVersionOf(store);
      entries.push({
        revision: lastStamp,
        entity: lower(entity),
        ...rowNamed(entity, row),
        deleted: false,
        version: lastStamp,
      });
    },

    /** The current row version: a changeset takes it before it runs, and rewinds to it on rollback. */
    current: () => rowVersionOf(store),

    /**
     * { revision } for a token this log issued. null for text that is not token-shaped; an ExpiredVersionStamp
     * error for a token from another epoch, a revision ahead of the store, or one below the log's floor.
     */
    parse(text) {
      const match = /^(\d+)!(.*)$/.exec(String(text ?? ''));
      if (!match) return null;
      const revision = Number(match[1]);
      if (!Number.isSafeInteger(revision)) return null;
      if (match[2] !== epochStamp() || revision > rowVersionOf(store) || revision < expiredBelow)
        throw expiredVersionStamp();
      return { revision };
    },

    /**
     * Changed and deleted row ids for `entity` after `revision` (and up to `until` when given), in change order; a deleted
     * row never appears in both. Each partition's row of an elastic table is a row of its own.
     */
    async since(entity, revision, until = Infinity) {
      const found = await latest(entity, revision, until);
      const ids = (deleted) => found.filter((entry) => entry.deleted === deleted).map((entry) => entry.id);
      return { changed: ids(false), deleted: ids(true) };
    },

    /**
     * What a delta read from `revision` to `until` pages: `entries`, one { id, deleted, version } per row, the changed rows
     * in version order and then the deleted ones; an elastic table's changed and deleted rows, each with its `partition`,
     * stay in the order they happened (recorded 2026-12-22, two runs). Later commits leave that list as it is, so a page
     * resumes at a place in it. `newer` holds the keys (changeKey) logged after `until`, which the next delta delivers.
     */
    async window(entity, revision, until) {
      const newer = new Set((await latest(entity, until, Infinity)).map(changeKey));
      const found = await latest(entity, revision, until);
      if (found.some((entry) => entry.partition !== undefined)) return { entries: found, newer };
      const changed = found.filter((entry) => !entry.deleted);
      changed.sort((a, b) => a.revision - b.revision || (a.version ?? 0) - (b.version ?? 0));
      return { entries: [...changed, ...found.filter((entry) => entry.deleted)], newer };
    },

    /** Drops the entries logged after `revision`, for a changeset rolled back to it. Flush committed events first. */
    rewind(revision) {
      const at = entries.findIndex((entry) => entry.revision > revision);
      if (at !== -1) entries.splice(at);
      lastStamp = rowVersionOf(store); // a rolled-back changeset may have reverted the counter
    },

    /** Expires every token issued so far, for a full store reset. */
    reset() {
      entries.length = 0;
      expiredBelow = rowVersionOf(store);
      lastStamp = expiredBelow;
      epoch = nextEpoch(store, clock);
    },

    close() {
      unguard?.();
      unsubscribe();
      unsubscribeRestamped?.();
    },
  };
  return api;
}
