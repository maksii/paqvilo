import { isDatasetPermission } from './dataset-permissions.mjs';
import { forgetReplaced, takeSeeds } from './record-date-log.mjs';

const CATALOG = ['groups', 'subgroups', 'personas', 'contexts', 'scenarios'];
const details = (state) => Object.values(state.provenance?.datasetSliceDetails ?? {});

// A later local rule can legitimately reuse the deleted ID.
export function forgetDatasetPlugin(state, id) {
  for (const slice of details(state)) {
    if (!slice.pluginIds?.includes(id)) continue;
    slice.pluginIds = slice.pluginIds.filter((key) => key !== id);
  }
}

/** Whether applying the preset `body` takes the datasets out of the state; one without rows leaves them. */
export const replacesDatasets = (body) => Boolean(body.tables);

// Both the portal and DataStore replace data presets, and `state` has the tables of the preset already. A rules-only preset
// transfers ownership of its whole list, while a preset omitting rules keeps local rules and discards only those installed
// with the replaced data. `stays(table)` names a table that keeps its rows all the same.
export function resetDatasetSlices(state, preset, stays) {
  takeSeeds(state, preset, { kept: forgetReplaced(state, preset, stays) });
  if (preset.permissions) delete state.configuredPermissions;
  const slices = details(state);
  if (preset.plugins) {
    for (const slice of slices) delete slice.pluginIds;
  }
  // Its lists replace those of the state, so the datasets have nothing in it any more.
  const replaced = new Set([...(preset.permissions ? ['permissions'] : []), ...(preset.personaCatalog ? CATALOG : [])]);
  for (const slice of slices)
    slice.added = Object.fromEntries(Object.entries(slice.added).filter(([section]) => !replaced.has(section)));
  if (preset.personaCatalog) delete state.provenance?.datasetGroupsOver;
  if (!replacesDatasets(preset)) return;
  const removed = new Set(slices.flatMap((slice) => slice.pluginIds ?? []));
  if (removed.size) {
    state.plugins = state.plugins.filter((rule) => !removed.has(rule.id));
    if (Object.keys(state.pluginBatchUndo?.rules ?? {}).some((id) => removed.has(id))) delete state.pluginBatchUndo;
  }
  if (state.datasetPermissions && !preset.permissions)
    state.permissions = state.permissions.filter((rule) => !isDatasetPermission(rule));
  delete state.datasetPermissions;
  delete state.provenance?.datasetSlices;
  delete state.provenance?.datasetLostColumns;
  delete state.provenance?.datasetsOver;
  delete state.provenance?.datasetMappingsOver;
  delete state.provenance?.datasetRowsOver;
  delete state.provenance?.datasetGroupsOver;
  delete state.provenance?.datasetSliceDetails;
}
