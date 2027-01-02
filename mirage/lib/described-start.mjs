// The tables and rows that a start has beside those of the Solutions, for a description that judges flows on them.
import { managementOverlay, powerPagesTables } from './model-driven/power-pages.mjs';
import { mergedMapping } from './mapping-statements.mjs';
import { createModelDrivenStorage } from './model-driven-storage.mjs';
import { refreshReferencedTables } from './referenced-tables.mjs';
import { sharedManagementTables, sharedSiteTables } from './shared-organization.mjs';
import { buildSiteTables } from './site-tables.mjs';

/** Adds what startRows() of start-rows.mjs answers to `state`. The mappings of the Solutions stay, but for guesses. */
export function addStartTables(state, { tables, mappings, names }) {
  Object.assign(state.tables, tables);
  for (const table of names) state.tables[table] ??= [];
  for (const [table, mapping] of Object.entries(mappings))
    state.mappings[table] = state.mappings[table] ? mergedMapping(state.mappings[table], mapping) : mapping;
}

/**
 * Adds the tables of the portals of one organization to `store`, as their host does: those that they name, those of their
 * components and their role links.
 */
export function addSiteTables(store, portals, { metadata, solutionData }) {
  refreshReferencedTables(store.state, portals, solutionData);
  const tables = () => sharedManagementTables(portals.map((portal) => () => powerPagesTables(portal, metadata)));
  const storage = createModelDrivenStorage({ store, tables, overlayOf: managementOverlay });
  storage.materialize();
  storage.close();
  const providers = portals.map((portal) => {
    const siteTables = buildSiteTables(portal, store.state);
    return () => siteTables;
  });
  store.setSiteTables(sharedSiteTables(providers[0], providers));
}
