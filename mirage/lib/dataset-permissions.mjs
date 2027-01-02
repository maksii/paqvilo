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

/** Adds permissions that the state does not have yet. Answers how many. */
export function mergePermissions(state, permissions) {
  const ids = new Set(state.permissions.map((rule) => rule.id));
  const before = state.permissions.length;
  for (const rule of permissions) {
    if (!rule.id || ids.has(rule.id)) continue;
    state.permissions.push(structuredClone(rule));
    ids.add(rule.id);
  }
  return state.permissions.length - before;
}

/** Keeps the additive permissions of a dataset apart, for its website. `order` has the datasets in their order. */
export function grantDatasetPermissions(state, permissions = [], { sliceId, portal, order }) {
  if (typeof sliceId !== 'string' || !sliceId.trim()) throw new Error('additivePermissions requires a sliceId.');
  const websiteId = portalWebsiteId(portal);
  const grants = slicePermissions(permissions, existingPermissionIds(state, websiteId));
  const all = { ...state.datasetPermissions, [sliceId]: { websiteId, permissions: grants } };
  state.datasetPermissions = Object.fromEntries(order.filter((id) => all[id]).map((id) => [id, all[id]]));
  return grants.length;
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

/**
 * With `exported` only the exported grants and those of slices with `additivePermissions` count. One finding for each
 * other applied slice names how many of its grants do not. `state` holds the configured rules as its permissions.
 */
export function inactiveDatasetPermissions(state, source) {
  if (source !== 'exported') return [];
  const kept = new Set(
    (state.permissions ?? []).filter((rule) => !rule.imported && rule.enabled !== false).map((rule) => rule.id),
  );
  const { datasetSlices = [], datasetSliceDetails = {} } = state.provenance ?? {};
  return datasetSlices.flatMap((dataset) => {
    // The receipt of an additive slice names only the grants of its base preset, which the setting never adds.
    if (Object.hasOwn(state.datasetPermissions ?? {}, dataset)) return [];
    const { packId = null, added } = datasetSliceDetails[dataset] ?? {};
    const inactive = (added?.permissions ?? []).filter((id) => kept.has(id)).length;
    if (!inactive) return [];
    const finding = {
      code: 'DATASET_PERMISSIONS_INACTIVE',
      severity: 'info',
      dataset,
      pack: packId,
      count: inactive,
      message:
        `Dataset '${dataset}' brought ${inactive} local table permission${inactive === 1 ? '' : 's'} that ${inactive === 1 ? 'does' : 'do'} not count: the grant source is 'exported'. ` +
        "To add the dataset's own permissions to the exported ones, set additivePermissions: true on its entry under datasets in the startup profile, and give the entry a new id if the state is kept.",
    };
    return [finding];
  });
}
