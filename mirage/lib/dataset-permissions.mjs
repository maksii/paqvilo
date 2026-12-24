import { DATASET_ERRORS, datasetError } from './dataset-error.mjs';

// Keep the original grants apart from the compiled permission list. A reload can rebuild that
// list from exports, and a shared organization compiles it independently for each website.
const key = (value) =>
  String(value ?? '')
    .replace(/[{}]/g, '')
    .trim()
    .toLowerCase();
/** The ID of the website of an export, or empty text. */
export const portalWebsiteId = (portal) => {
  const site = portal?.website;
  return key(site?.id ?? site?.adx_websiteid ?? site?.mspp_websiteid);
};

export function assertDatasetPermissionWebsite(state, dataset, portal) {
  const saved = state.datasetPermissions?.[dataset.id];
  if (dataset.additivePermissions && !Array.isArray(saved?.permissions))
    throw datasetError(
      DATASET_ERRORS.conflict,
      'Dataset ' + dataset.id + ' was applied without additive permissions. Use a distinct slice ID.',
    );
  // An empty receipt records the opt-in, but there are no website grants to isolate.
  if (!saved?.permissions?.length) return;
  if (saved?.websiteId && saved.websiteId !== portalWebsiteId(portal))
    throw datasetError(
      DATASET_ERRORS.conflict,
      'Dataset ' + dataset.id + ' grants permissions to another website. Use a distinct slice ID.',
    );
  if (dataset.additivePermissions && saved?.websiteId === '' && portalWebsiteId(portal))
    throw datasetError(
      DATASET_ERRORS.conflict,
      'Dataset ' + dataset.id + ' has no saved website binding. Use a distinct slice ID.',
    );
}

export const isDatasetPermission = (rule) => rule?.provenance?.type === 'dataset-slice';

function registerPermissionId(existing, id) {
  if (existing.has(id)) throw datasetError(DATASET_ERRORS.conflict, 'Duplicate additive dataset permission ID: ' + id);
  existing.add(id);
}

function slicePermissions(rules, existing) {
  return rules.map((rule) => {
    const id = key(rule.id);
    if (!id || typeof rule.id !== 'string' || rule.imported || !rule.entity)
      throw new Error('An additive dataset permission requires a local permission ID and entity.');
    registerPermissionId(existing, id);
    return structuredClone(rule);
  });
}

function existingPermissionIds(state, websiteId) {
  const existing = new Set(state.permissions.filter((rule) => !isDatasetPermission(rule)).map((rule) => key(rule.id)));
  for (const slice of Object.values(state.datasetPermissions ?? {})) {
    if (websiteId && slice.websiteId && websiteId !== slice.websiteId) continue;
    for (const rule of slice.permissions) existing.add(key(rule.id));
  }
  return existing;
}

export function mergeDatasetPermissions(
  state,
  permissions = [],
  base = [],
  { sliceId, additivePermissions = false, portal } = {},
) {
  if (typeof additivePermissions !== 'boolean') throw new Error('additivePermissions must be a boolean.');
  const ids = new Set(state.permissions.map((rule) => rule.id));
  let added = 0;
  for (const rule of additivePermissions ? base : [...base, ...permissions]) {
    if (!rule.id || ids.has(rule.id)) continue;
    state.permissions.push(structuredClone(rule));
    ids.add(rule.id);
    added++;
  }
  if (!additivePermissions) return added;
  if (typeof sliceId !== 'string' || !sliceId.trim()) throw new Error('additivePermissions requires a sliceId.');
  const websiteId = portalWebsiteId(portal);
  const grants = slicePermissions(permissions, existingPermissionIds(state, websiteId));
  state.datasetPermissions = {
    ...state.datasetPermissions,
    [sliceId]: { websiteId, permissions: grants },
  };
  return added + grants.length;
}

export function addDatasetPermissions(permissions, portal, state, shared) {
  if (!state.datasetPermissions) return;
  const current = portalWebsiteId(portal);
  const existing = new Set(permissions.map((rule) => key(rule.id)));
  for (const [sliceId, slice] of Object.entries(state.datasetPermissions)) {
    if (slice.websiteId ? slice.websiteId !== current : shared) continue;
    for (const rule of slice.permissions) {
      registerPermissionId(existing, key(rule.id));
      permissions.push({
        ...structuredClone(rule),
        provenance: { type: 'dataset-slice', sliceId, websiteId: slice.websiteId },
      });
    }
  }
}
