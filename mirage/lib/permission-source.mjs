// Which table permissions a state keeps while another grant source counts (simulator.permissionSource). With `exported` and
// `combined`, `state.permissions` holds the permissions compiled from the portal export, and `state.configuredPermissions`
// the configured rules that do not count then: the local copies of the exported permissions, and with `exported` the local
// rules too. With `configured` it holds the copies when some belong to another website (website-permission-copies.mjs).
// Every decision of a person is in them, so `configured` finds all of them again. A local rule whose `roles` and `roleIds`
// do not say the same counts for fewer web roles (local-permission-roles.mjs): it is kept here as it was written.
import { isDeepStrictEqual } from 'node:util';
import { isDatasetPermission } from './dataset-permissions.mjs';

/** The configured rules of a state, whichever grant source counts. */
export function configuredRules(state) {
  const rules = state.permissions ?? [];
  const kept = state.configuredPermissions;
  if (!kept) return rules;
  const ids = new Set(kept.map((rule) => rule.id));
  // An imported one comes from the export here. Another local one counts now or was added in the meantime.
  return [...kept, ...rules.filter((rule) => !rule.imported && !ids.has(rule.id))];
}

/** Makes the configured rules the permissions of `state` again: a compilation, and a change of these rules, starts there. */
export function restoreConfiguredRules(state) {
  if (state.configuredPermissions) state.permissions = configuredRules(state);
  delete state.configuredPermissions;
  return state;
}

/** The local rules of `rules` that count for other web roles in `model`, by the ID that they have there. */
function recastRules(rules, model) {
  const compiled = new Map(model.permissions.map((rule) => [rule.id, rule]));
  const lists = ({ roles = [], roleIds = [] }) => [roles, roleIds];
  const recast = new Map();
  for (const rule of rules) {
    if (rule.imported || !rule.roleIds?.length || isDatasetPermission(rule)) continue;
    const now = compiled.get(String(rule.id).replace(/[{}]/g, '').toLowerCase());
    if (now && !isDeepStrictEqual(lists(now), lists(rule))) recast.set(rule, { ...rule, id: now.id });
  }
  return recast;
}

/**
 * The sections that hold the compiled `model` of the configured rules in `state`, and the rules that it does not count.
 * `models`: the compiled models of every website that uses the state. A copy that does not count here keeps the form that
 * its own website compiled.
 */
export function permissionSections(state, model, models = [model]) {
  const rules = state.permissions ?? [];
  const recast = recastRules(rules, model);
  if (model.source === 'configured') {
    const counted = new Set(model.permissions.map((rule) => rule.id));
    if (!recast.size && rules.every((rule) => !rule.imported || counted.has(rule.id)))
      return { permissions: model.permissions };
    // configuredRules() takes every copy from here, so those of this website are in it too.
    const compiled = new Map(models.flatMap(({ permissions }) => permissions).map((rule) => [rule.id, rule]));
    return {
      permissions: model.permissions,
      configuredPermissions: rules
        .filter((rule) => rule.imported || recast.has(rule))
        .map((rule) => recast.get(rule) ?? compiled.get(rule.id) ?? rule),
    };
  }
  const counted = (rule) => isDatasetPermission(rule) || (model.source === 'combined' && !rule.imported);
  return {
    permissions: model.permissions,
    configuredPermissions: rules
      .filter((rule) => !counted(rule) || recast.has(rule))
      .map((rule) => recast.get(rule) ?? rule),
  };
}
