// Service-scoped changes share the admin batch validators. A checkpoint sees the prior values even if the
// runtime dies before normal shutdown. Unrelated SDK and administration changes pass through untouched.
import { applyEnvironmentOverrides, environmentVariableTable } from './sim-environment-routes.mjs';

const VALUE = 'environmentvariablevalue';
const id = (value) =>
  String(value?.id ?? value?.value ?? value ?? '')
    .toLowerCase()
    .replace(/[{}]/g, '');
function variableProjection(store, values) {
  const names = Object.keys(values);
  const originals = store.state.simulator.environmentVariables;
  const definitions = environmentVariableTable(store).definitions.filter((entry) =>
    Object.hasOwn(values, entry.schemaName),
  );
  const ids = new Set(definitions.map((entry) => entry.id));
  const scoped = (row) =>
    Object.hasOwn(values, row.schemaname) ||
    ids.has(id(row.environmentvariabledefinitionid ?? row._environmentvariabledefinitionid_value));
  const rows = structuredClone((store.state.tables[VALUE] ?? []).filter(scoped));
  const seeds = store.state.simulator.solutionData?.seededRows?.[VALUE] ?? [];
  return (state) => {
    const simulator = { ...state.simulator };
    const variables = { ...simulator.environmentVariables };
    for (const name of names) {
      if (Object.hasOwn(originals ?? {}, name)) variables[name] = originals[name];
      else delete variables[name];
    }
    if (originals || Object.keys(variables).length) simulator.environmentVariables = variables;
    else delete simulator.environmentVariables;
    const table = state.tables[VALUE] ?? [];
    const seededRows = simulator.solutionData?.seededRows;
    if (seededRows?.[VALUE]) {
      const temporary = new Set(table.filter(scoped).map((row) => id(row.environmentvariablevalueid)));
      const retained = seededRows[VALUE].filter((key) => !temporary.has(id(key)) || seeds.includes(key));
      simulator.solutionData = { ...simulator.solutionData, seededRows: { ...seededRows, [VALUE]: retained } };
    }
    const tables = { ...state.tables, [VALUE]: [...table.filter((row) => !scoped(row)), ...rows] };
    return { ...state, tables, simulator };
  };
}

function ruleProjection(state, rules) {
  const flags = new Map(
    state.plugins.filter((rule) => Object.hasOwn(rules, rule.id)).map((rule) => [rule.id, rule.enabled]),
  );
  return (current) => ({
    ...current,
    plugins: current.plugins.map((rule) => {
      if (!flags.has(rule.id)) return rule;
      const original = { ...rule, enabled: flags.get(rule.id) };
      if (original.enabled === undefined) delete original.enabled;
      return original;
    }),
  });
}

function stagePolicy(host, { rewrites, local }, error) {
  if (!local && !rewrites.length) return { apply: () => {}, restore: () => {} };
  const previous = host.pluginOutbound();
  const prefixes = new Set(rewrites.map(({ from }) => from));
  const policy = {
    ...previous,
    rewrites: [...rewrites, ...previous.rewrites.filter(({ from }) => !prefixes.has(from))],
    ...(local && { entraAuthority: 'local' }),
  };
  return {
    apply: host.stagePluginOutbound({ pluginOutbound: policy }, error),
    restore: host.stagePluginOutbound({ pluginOutbound: previous }, error),
  };
}

// A successful administration write must not disappear when services detach. Reject the whole request
// before mutating anything, including a batch undo which touches even one service-owned rule.
function guard({ values, rules, local, rewrites }, error) {
  const keys = {
    variables: new Set(Object.keys(values)),
    plugins: new Set(Object.keys(rules)),
    config: new Set(local || rewrites.length ? ['pluginOutbound'] : []),
  };
  return (section, names) => {
    if (names.some((name) => keys[section].has(name)))
      throw error(
        'A startup profile companion service controls this setting until it stops.',
        409,
        'COMPANION_SETTING_IN_USE',
      );
  };
}

export async function attachCompanionOverrides(plan, { store, host, saveState, editRuleBatch, error, change }) {
  const { values, rules } = plan;
  const policy = stagePolicy(host, plan, error);
  const variables = Object.keys(values).length > 0,
    plugins = Object.keys(rules).length > 0;
  const assertWritable = guard(plan, error);
  if (!variables && !plugins) {
    policy.apply();
    store.companionScope = { assertWritable };
    return () => {
      policy.restore();
      delete store.companionScope;
    };
  }
  const rebase = (state) => {
    if (variables) applyEnvironmentOverrides(store, state, values);
    if (plugins) {
      // Preserve the administrator's prior undo slot. Service teardown uses its own inverse.
      const undo = state.pluginBatchUndo;
      editRuleBatch(state, { rules });
      if (undo) state.pluginBatchUndo = undo;
      else delete state.pluginBatchUndo;
    }
  };
  const state = store.snapshot(undefined, { forkTables: true });
  rebase(state);
  const restoreVariables = variables ? variableProjection(store, values) : (state) => state;
  const restoreRules = plugins ? ruleProjection(store.state, rules) : (state) => state;
  const project = (state) => restoreRules(restoreVariables(state));
  store.companionScope = { project, assertWritable };
  try {
    await saveState(state, { rebase });
    policy.apply();
  } catch (error_) {
    delete store.companionScope;
    throw error_;
  }
  return () =>
    change(async () => {
      policy.restore();
      const restore = (target) => Object.assign(target, project(target));
      const state = store.snapshot(undefined, { forkTables: true });
      restore(state);
      await saveState(state, { rebase: restore });
      delete store.companionScope;
    });
}
