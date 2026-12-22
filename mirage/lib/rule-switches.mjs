// Whether a declarative rule applies. A startup profile can switch rules on and off without writing to the state, so
// another profile starts from the rules' own flags. A choice of the administrator and a companion service's flag win.
const chosen = (state) => state.simulator?.pluginRuleChoices ?? [];

export const ruleApplies = (store, rule) => store.ruleSwitch?.(rule.id) ?? rule.enabled !== false;

/** Installs the profile's switches (`{ ruleId: boolean }`) on the store. */
export function installRuleSwitches(store, switches) {
  if (!switches) return;
  store.ruleSwitch = (id) => {
    if (!Object.hasOwn(switches, id) || store.companionScope?.controlsRule?.(id) || chosen(store.state).includes(id))
      return undefined;
    return switches[id];
  };
}

/** The profile's switches that are in force now, for the administration views. */
export const activeRuleSwitches = (store, rules) =>
  Object.fromEntries(rules.map((rule) => [rule.id, store.ruleSwitch?.(rule.id)]).filter(([, on]) => on !== undefined));

/** Records that the administrator set these rules' flags, or (`chosen: false`) takes that back. */
export function chooseRules(state, ids, choice = true) {
  const rest = chosen(state).filter((id) => !ids.includes(id));
  const next = choice ? [...rest, ...ids] : rest;
  state.simulator ??= {};
  if (next.length) state.simulator.pluginRuleChoices = next;
  else delete state.simulator.pluginRuleChoices;
}

export const ruleChosen = (state, id) => chosen(state).includes(id);

/** A profile that switches a rule the state does not hold is refused by name. */
export function assertKnownRules(rules, switches, profile) {
  const known = new Set(rules.map((rule) => rule.id));
  const missing = Object.keys(switches ?? {}).filter((id) => !known.has(id));
  if (missing.length)
    throw new Error(
      `The startup profile '${profile}' switches plug-in rules that the state does not have: ${missing.join(', ')}. Rules: ${[...known].join(', ') || 'none'}.`,
    );
}
