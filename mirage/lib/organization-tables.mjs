// Internal table metadata shared by organization startup, the providers and the simulation checkpoint.
import { QUEUE_MESSAGE_TABLE, QUEUE_SEQUENCE_TABLE, QUEUE_SESSION_TABLE, QUEUE_RULE_TABLE } from './service-state.mjs';

export const FLOW_RUN_TABLE = 'flowrun';
export const OUTBOX_TABLE = 'paqvilo_outboxentry';

// These private tables have no entity set. Neither Web API routes nor portal lists expose them.
function internalMapping(logicalName, fields) {
  const idColumn = logicalName + 'id';
  return Object.freeze({
    logicalName,
    idColumn,
    dataverseOnly: true,
    fields: { [idColumn]: { dataverseType: 'uniqueidentifier' }, ...fields },
    relationships: {},
  });
}

export const QUEUE_MESSAGE_MAPPING = internalMapping(QUEUE_MESSAGE_TABLE, {
  entity: { dataverseType: 'nvarchar' },
  messageid: { dataverseType: 'nvarchar' },
  sequencenumber: { dataverseType: 'bigint' },
  enqueuedon: { dataverseType: 'datetime' },
  visibleat: { dataverseType: 'bigint' },
  deliverycount: { dataverseType: 'int' },
  locktoken: { dataverseType: 'nvarchar' },
  lockeduntil: { dataverseType: 'bigint' },
});
// The counter outlives the messages it numbered, so a sequence number is never issued twice.
export const QUEUE_SEQUENCE_MAPPING = internalMapping(QUEUE_SEQUENCE_TABLE, {
  entity: { dataverseType: 'nvarchar' },
  sequencenumber: { dataverseType: 'bigint' },
});
export const QUEUE_SESSION_MAPPING = internalMapping(QUEUE_SESSION_TABLE, {
  entity: { dataverseType: 'nvarchar' },
  sessionid: { dataverseType: 'nvarchar' },
  state: { dataverseType: 'nvarchar' },
  stateupdatedat: { dataverseType: 'bigint' },
  locktoken: { dataverseType: 'nvarchar' },
  lockeduntil: { dataverseType: 'bigint' },
});
export const QUEUE_RULE_MAPPING = internalMapping(QUEUE_RULE_TABLE, {
  entity: { dataverseType: 'nvarchar' },
});
export const OUTBOX_MAPPING = internalMapping(OUTBOX_TABLE, {
  channel: { dataverseType: 'nvarchar' },
  state: { dataverseType: 'nvarchar' },
  createdon: { dataverseType: 'datetime' },
});

// The organization's internal tables (the one registration seam): table -> its own mapping, or null for a standard table
// whose mapping the standard metadata supplies. The organization composes them in its startup transaction, before any
// simulation level captures the schema, so the first message, outbox capture or flow run writes rows, never the schema.
// Async operations (asyncoperation) are a seeded security-model table already.
const INTERNAL_TABLE_MAPPINGS = Object.freeze({
  [QUEUE_MESSAGE_TABLE]: QUEUE_MESSAGE_MAPPING,
  [QUEUE_SEQUENCE_TABLE]: QUEUE_SEQUENCE_MAPPING,
  [QUEUE_SESSION_TABLE]: QUEUE_SESSION_MAPPING,
  [QUEUE_RULE_TABLE]: QUEUE_RULE_MAPPING,
  [OUTBOX_TABLE]: OUTBOX_MAPPING,
  [FLOW_RUN_TABLE]: null,
});
/** The internal table names, for the persistence layer (runtime-owned rows at every simulation level). */
export const INTERNAL_TABLES = Object.freeze(Object.keys(INTERNAL_TABLE_MAPPINGS));
/** The null entries are standard tables, visible through normal organization metadata. */
export const isPrivateTable = (name) =>
  Object.hasOwn(INTERNAL_TABLE_MAPPINGS, name) && Boolean(INTERNAL_TABLE_MAPPINGS[name]);
export function composeInternalTables(store) {
  for (const [table, mapping] of Object.entries(INTERNAL_TABLE_MAPPINGS)) {
    if (mapping) store.state.mappings[table] ??= structuredClone(mapping);
    store.state.tables[table] ??= [];
  }
}
