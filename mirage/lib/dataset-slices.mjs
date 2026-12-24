import { isDatasetPermission } from './dataset-permissions.mjs';

const details = (state) => Object.values(state.provenance?.datasetSliceDetails ?? {});

// A later local rule can legitimately reuse the deleted ID.
export function forgetDatasetPlugin(state, id) {
  for (const slice of details(state)) {
    if (!slice.pluginIds?.includes(id)) continue;
    slice.pluginIds = slice.pluginIds.filter((key) => key !== id);
  }
}

// Both the portal and DataStore replace data presets. A rules-only preset transfers ownership of its whole list,
// while a preset omitting rules keeps local rules and discards only those installed with the replaced data.
export function resetDatasetSlices(state, preset) {
  if (preset.permissions) delete state.configuredPermissions;
  const slices = details(state);
  if (preset.plugins) {
    for (const slice of slices) delete slice.pluginIds;
  }
  if (!preset.tables && !(preset.permissions && state.datasetPermissions)) return;
  const removed = new Set(slices.flatMap((slice) => slice.pluginIds ?? []));
  if (removed.size) {
    state.plugins = state.plugins.filter((rule) => !removed.has(rule.id));
    if (Object.keys(state.pluginBatchUndo?.rules ?? {}).some((id) => removed.has(id))) delete state.pluginBatchUndo;
  }
  if (state.datasetPermissions && !preset.permissions)
    state.permissions = state.permissions.filter((rule) => !isDatasetPermission(rule));
  delete state.datasetPermissions;
  delete state.provenance?.datasetSlices;
  delete state.provenance?.datasetSliceDetails;
}
