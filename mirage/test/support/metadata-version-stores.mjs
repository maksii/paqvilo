// Stores, transaction kinds and mapping writes for the tests of the synthetic global metadata version
// (lib/metadata-version.mjs).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DataStore } from '../../lib/data.mjs';
import { globalMetadataVersion, mappingsChangedInPlace } from '../../lib/metadata-version.mjs';
import { untracked } from '../../lib/state-tracking.mjs';

/** The version as a digest of the whole JSON text of the mappings. */
export const digestOf = (mappings) =>
  String(Number.parseInt(createHash('sha256').update(JSON.stringify(mappings)).digest('hex').slice(0, 8), 16));
/** The mapping of a table with one column. */
export const mapping = (name) => ({
  logicalName: name,
  entitySet: `${name}s`,
  idColumn: `${name}id`,
  fields: { name: { dataverseType: 'nvarchar' } },
});
export const NAMES = ['alpha', 'beta', 'gamma'];
/** A store whose version was read once, so the version of its mappings as they start is known to it. */
export function storeOf() {
  const store = new DataStore({
    state: {
      mappings: Object.fromEntries(NAMES.map((name) => [name, mapping(name)])),
      tables: Object.fromEntries(NAMES.map((name) => [name, []])),
      dataverse: { metadataLog: [] },
    },
  });
  return { store, first: globalMetadataVersion(store) };
}
/**
 * The version that the store reports is the one of its mappings as they are now. The mappings are read without taking
 * them from the running transaction, which would otherwise copy each of them for this check.
 */
export const current = (store, what) => {
  const version = globalMetadataVersion(store);
  assert.equal(version, digestOf(untracked(store.state.mappings)), `${what}: the version of the mappings as they are`);
  return version;
};

export const kinds = {
  plain: {},
  tracked: { tracked: true },
  journaled: { incremental: true },
  private: { isolated: true },
  'private and journaled': { isolated: true, incremental: true },
};
// The transactions that write the state where it is.
export const inPlace = ['plain', 'tracked', 'journaled'];

/** A metadata write in the log of the store, with the next sequence. */
export const logged = (store) => {
  const log = store.state.dataverse.metadataLog;
  log.push({ seq: (log.at(-1)?.seq ?? 0) + 1 });
};
export const column = (store, table, name) => {
  store.state.mappings[table].fields[name] = { dataverseType: 'int' };
};
// The ways a write changes the mapping of `table` where it is.
export const edits = {
  'says that it logs no metadata write': (store, table, name) => {
    column(store, table, name);
    mappingsChangedInPlace(store);
  },
  'logs a metadata write': (store, table, name) => {
    column(store, table, name);
    logged(store);
  },
  'says nothing': column,
};
