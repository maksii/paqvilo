// Which table permissions a state keeps while another grant source counts (simulator.permissionSource). With `exported` and
// `combined`, `state.permissions` holds the permissions compiled from the portal export, and `state.configuredPermissions`
// the configured rules that do not count then: the local copies of the exported permissions, and with `exported` the local
// rules too. With `configured` it holds the copies when some belong to another website (website-permission-copies.mjs). Every decision of a person is in them, so `configured` finds all of them again.
import { isDatasetPermission } from './dataset-permissions.mjs';

/** The configured rules of a state, whichever grant source counts. */
export function configuredRules(state) {
  const rules = state.permissions ?? [];
  const kept = state.configuredPermissions;
  if (!kept) return rules;
  const ids = new Set(kept.map((rule) => rule.id));
  // An imported one comes from the export here. A local one counts now (`combined`) or was added in the meantime.
  return [...kept, ...rules.filter((rule) => !rule.imported && !ids.has(rule.id))];
}

/** Makes the configured rules the permissions of `state` again: a compilation, and a change of these rules, starts there. */
export function restoreConfiguredRules(state) {
  if (state.configuredPermissions) state.permissions = configuredRules(state);
  delete state.configuredPermissions;
  return state;
}

/**
 * The sections that hold the compiled `model` of the configured rules in `state`, and the rules that it does not count.
 * `models`: the compiled models of every website that uses the state. A copy that does not count here keeps the form that
 * its own website compiled.
 */
export function permissionSections(state, model, models = [model]) {
  const rules = state.permissions ?? [];
  if (model.source === 'configured') {
    const counted = new Set(model.permissions.map((rule) => rule.id));
    if (rules.every((rule) => !rule.imported || counted.has(rule.id))) return { permissions: model.permissions };
    // configuredRules() takes every copy from here, so those of this website are in it too.
    const compiled = new Map(models.flatMap(({ permissions }) => permissions).map((rule) => [rule.id, rule]));
    return {
      permissions: model.permissions,
      configuredPermissions: rules.filter((rule) => rule.imported).map((rule) => compiled.get(rule.id) ?? rule),
    };
  }
  const counted = (rule) => isDatasetPermission(rule) || (model.source === 'combined' && !rule.imported);
  return { permissions: model.permissions, configuredPermissions: rules.filter((rule) => !counted(rule)) };
}
