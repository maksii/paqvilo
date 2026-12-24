// The local copies of the exported table permissions when several websites use one organization, and so one state. Each
// website gets its own copies once, also when it joins later, and only they count there. `websiteId` of a copy names its
// website, and `simulator.permissionWebsites` the websites that had their first copies: a copy that a person deleted does
// not come back. `*` stands for every website, after a preset replaced all permissions.
import { importedPermissions } from './bootstrap.mjs';
import { portalWebsiteId } from './dataset-permissions.mjs';

const EVERY_WEBSITE = '*';
const exportedIds = (portal) =>
  new Set(portal.records.filter((row) => row.kind === 'tablepermission').map((row) => row.id));

/** The websites that need no first copies. A state of an earlier release does not name them: the ones with copies count. */
function copiedWebsites(state, rules, sites) {
  const named = state.simulator.permissionWebsites;
  const copied = new Set(Array.isArray(named) ? named : []);
  for (const rule of rules) if (rule.imported && rule.websiteId) copied.add(rule.websiteId);
  // The first website of such a state had copies, and all of them were deleted.
  if (!Array.isArray(named) && !rules.some((rule) => rule.imported)) copied.add(sites[0].websiteId);
  return copied;
}

/** `state` with the first copies of every website in `portals` that has not had them. `permissions`: the configured rules. */
export function addWebsiteCopies(state, portals) {
  if (!state.simulator) return state;
  const sites = portals.map((portal) => ({ portal, websiteId: portalWebsiteId(portal), ids: exportedIds(portal) }));
  const rules = (state.permissions ?? []).map((rule) => {
    const websiteId = rule.imported && !rule.websiteId && sites.find(({ ids }) => ids.has(rule.id))?.websiteId;
    return websiteId ? { ...rule, websiteId } : rule;
  });
  const copied = copiedWebsites(state, rules, sites);
  const present = new Set(rules.map((rule) => rule.id));
  for (const { portal, websiteId } of sites) {
    if (copied.has(websiteId) || copied.has(EVERY_WEBSITE)) continue;
    copied.add(websiteId);
    for (const rule of importedPermissions(portal)) if (!present.has(rule.id)) rules.push({ ...rule, websiteId });
  }
  return { ...state, permissions: rules, simulator: { ...state.simulator, permissionWebsites: [...copied] } };
}

/** A preset replaced every permission of the organization, also those of a website that starts later. */
export function replaceWebsiteCopies(state) {
  state.simulator.permissionWebsites = [EVERY_WEBSITE];
}

/** The configured rules that count on the website of `portal`. `shared`: several websites use the state now. */
export function websitePermissionState(portal, state, { source, shared }) {
  if (source !== 'configured') return state;
  const ids = exportedIds(portal);
  const websiteId = portalWebsiteId(portal);
  // On its own, a website also keeps a copy whose permission is no longer in its export.
  const own = (rule) => ids.has(rule.id) || (!shared && (!rule.websiteId || rule.websiteId === websiteId));
  return { ...state, permissions: (state.permissions ?? []).filter((rule) => !rule.imported || own(rule)) };
}
