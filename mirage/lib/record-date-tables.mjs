// Which tables a move of record dates takes without being told, and which rows belong to the history of a record
// (record-dates.mjs).
import { standardTableDef } from './dataverse-standard.mjs';
import { runtimeRows } from './simulation-persistence.mjs';

// Standard tables that hold records of the business. Every other standard table belongs to the platform.
const BUSINESS_TABLES = new Set([
  'account',
  'activityparty',
  'annotation',
  'category',
  'connection',
  'contact',
  'customeraddress',
  'goal',
  'kbarticle',
  'knowledgearticle',
  'post',
  'postcomment',
  'queueitem',
  'sharepointdocumentlocation',
  'socialprofile',
  'workqueueitem',
]);

/** A table that moves only when it is named: metadata, solutions, jobs, users and what else the platform writes. */
export function isPlatformTable(table) {
  const standard = standardTableDef(table);
  if (standard) return !standard.isActivity && !BUSINESS_TABLES.has(table);
  return runtimeRows(table);
}

// The rows that tell the history of a record, by the lookup that names the record.
const HISTORY_LOOKUPS = {
  annotation: 'objectid',
  audit: 'objectid',
  activityparty: 'activityid',
  queueitem: 'objectid',
  post: 'regardingobjectid',
  postcomment: 'postid',
  slakpiinstance: 'regarding',
};

/** The lookups of a table through which its rows follow a record that moves; empty for a table that is no history. */
export function historyLookups(store, table) {
  const known = HISTORY_LOOKUPS[table];
  if (known) return [known];
  if (table !== 'activitypointer' && isActivityTable(store, table)) return ['regardingobjectid'];
  // The instances of a business process flow: one lookup bpf_<table>id for each table that takes part.
  const mapping = store.state.mappings?.[table];
  return Object.keys({ ...mapping?.fields, ...mapping?.fieldMetadata })
    .map((name) => name.toLowerCase())
    .filter((name) => /^bpf_\w+id$/.test(name) && !name.endsWith('_value'));
}

const isActivityTable = (store, table) =>
  standardTableDef(table)?.isActivity === true || store.state.mappings?.[table]?.idColumn === 'activityid';
