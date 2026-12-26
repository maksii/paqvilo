// What the local message bus keeps beside its messages: the locks and states of message sessions, and the rules that a
// client gave a topic subscription. Both are rows of internal tables, so restart, snapshot and reset follow the store.
import { DataError } from './data-error.mjs';
import { QUEUE_RULE_TABLE, QUEUE_SESSION_TABLE } from './service-state.mjs';

export { QUEUE_RULE_TABLE, QUEUE_SESSION_TABLE } from './service-state.mjs';
const SESSION_ID = 'paqvilo_queuesessionid';
export const QUEUE_SESSION_MAPPING = Object.freeze({
  logicalName: QUEUE_SESSION_TABLE,
  idColumn: SESSION_ID,
  dataverseOnly: true,
  fields: {
    [SESSION_ID]: { dataverseType: 'uniqueidentifier' },
    entity: { dataverseType: 'nvarchar' },
    sessionid: { dataverseType: 'nvarchar' },
    state: { dataverseType: 'nvarchar' },
    stateupdatedat: { dataverseType: 'bigint' },
    locktoken: { dataverseType: 'nvarchar' },
    lockeduntil: { dataverseType: 'bigint' },
  },
  relationships: {},
});
const RULE_ID = 'paqvilo_queueruleid';
export const QUEUE_RULE_MAPPING = Object.freeze({
  logicalName: QUEUE_RULE_TABLE,
  idColumn: RULE_ID,
  dataverseOnly: true,
  fields: {
    [RULE_ID]: { dataverseType: 'uniqueidentifier' },
    entity: { dataverseType: 'nvarchar' },
  },
  relationships: {},
});

const sessionLost = () =>
  new DataError('The session lock has expired or was released. Accept the session again.', 410, 'SessionLockLost');

/** The session rows of a bus. seedTable(mapping) returns a table's rows inside a write. */
export function createSessionLocks({ store, seedTable, uuid }) {
  const rowsOf = () => store.state.tables?.[QUEUE_SESSION_TABLE] ?? [];
  const isHeld = (row, at) => row.locktoken != null && row.lockeduntil > at;
  const indexOf = (rows, row) => rows.findIndex((item) => item[SESSION_ID] === row[SESSION_ID]);
  const change = (row, values) => {
    const rows = rowsOf();
    store.mutateRow(QUEUE_SESSION_TABLE, rows, indexOf(rows, row), values);
  };
  return {
    /** The session that a lock token holds now, or null. Reads only. */
    held: (lockToken, at) =>
      rowsOf().find((row) => row.locktoken != null && row.locktoken === lockToken && isHeld(row, at)) ?? null,
    locked(lockToken, at) {
      const row = this.held(lockToken, at);
      if (!row) throw sessionLost();
      return row;
    },
    /** The ids of an entity's sessions that somebody holds. */
    heldIds: (entity, at) =>
      new Set(rowsOf().flatMap((row) => (row.entity === entity && isHeld(row, at) ? [row.sessionid] : []))),
    /** The sessions of an entity that have a state: [{ sessionId, updatedAt }]. */
    withState: (entity) =>
      rowsOf()
        .filter((row) => row.entity === entity && row.state != null)
        .map((row) => ({ sessionId: row.sessionid, updatedAt: row.stateupdatedat })),
    lock(entity, sessionId, at, lockeduntil) {
      const rows = seedTable(QUEUE_SESSION_MAPPING),
        locktoken = uuid();
      // A lock that ended with its time was never released, so its row is still here.
      const ended = (row) => row.entity === entity && row.state == null && !isHeld(row, at);
      for (let index = rows.length - 1; index >= 0; index -= 1)
        if (ended(rows[index])) store.removeRow(QUEUE_SESSION_TABLE, rows, index);
      const row = rows.find((item) => item.entity === entity && item.sessionid === sessionId);
      if (row) change(row, { locktoken, lockeduntil });
      else
        store.insertRow(QUEUE_SESSION_TABLE, rows, {
          [SESSION_ID]: uuid(),
          entity,
          sessionid: sessionId,
          state: null,
          stateupdatedat: null,
          locktoken,
          lockeduntil,
        });
      return { sessionId, lockToken: locktoken, lockedUntil: lockeduntil };
    },
    extend: (row, lockeduntil) => change(row, { lockeduntil }),
    /** A session without a state leaves no row behind. */
    unlock(row) {
      const rows = rowsOf();
      if (row.state == null) store.removeRow(QUEUE_SESSION_TABLE, rows, indexOf(rows, row));
      else change(row, { locktoken: null, lockeduntil: null });
    },
    setState: (row, state, at) => change(row, { state, stateupdatedat: state == null ? null : at }),
  };
}

/** The rules that clients changed, by subscription. They replace the declared ones until the declaration itself changes. */
export function createRuleOverrides({ store, seedTable, uuid }) {
  function rulesOf(entity, declared) {
    const row = (store.state.tables?.[QUEUE_RULE_TABLE] ?? []).find((item) => item.entity === entity);
    if (!row) return declared; // most subscriptions, on every message
    return row.declared === JSON.stringify(declared) ? row.rules : declared;
  }
  return {
    rulesOf,
    save(entity, declared, rules) {
      const rows = seedTable(QUEUE_RULE_MAPPING),
        index = rows.findIndex((row) => row.entity === entity),
        values = { declared: JSON.stringify(declared), rules };
      if (index >= 0) store.mutateRow(QUEUE_RULE_TABLE, rows, index, values);
      else store.insertRow(QUEUE_RULE_TABLE, rows, { [RULE_ID]: uuid(), entity, ...values });
    },
  };
}
