// Which table permissions a state keeps while another grant source counts (simulator.permissionSource). With `exported` and
// `combined`, `state.permissions` holds the permissions compiled from the portal export, and `state.configuredPermissions`
// the configured rules that do not count then: the local copies of the exported permissions, and with `exported` the local
// rules too. Every decision of a person is in them, so `configured` finds all of them again.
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

/** The sections that hold the compiled `model` of the configured rules in `state`, and the rules that it does not count. */
export function permissionSections(state, model) {
  if (model.source === 'configured') return { permissions: model.permissions };
  const counted = (rule) => isDatasetPermission(rule) || (model.source === 'combined' && !rule.imported);
  return {
    permissions: model.permissions,
    configuredPermissions: (state.permissions ?? []).filter((rule) => !counted(rule)),
  };
}
