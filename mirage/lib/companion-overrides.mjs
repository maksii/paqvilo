// Service-scoped changes share the admin batch validators. A checkpoint sees the prior values even if the
// runtime dies before normal shutdown. Unrelated SDK and administration changes pass through untouched.
import { isDeepStrictEqual } from 'node:util';
import { bindCompanionCredentials, companionReader } from './companion-credentials.mjs';
import { cloneStateData } from './state-clone.mjs';
import { applyEnvironmentOverrides, environmentVariableTable } from './sim-environment-routes.mjs';
import { assertKnownNames } from './known-names.mjs';
import { checkOperationOverrides } from './operation-override-route.mjs';
import { checkedStepKeys } from './plugin-step-names.mjs';

const VALUE = 'environmentvariablevalue';
const id = (value) =>
  String(value?.id ?? value?.value ?? value ?? '')
    .toLowerCase()
    .replace(/[{}]/g, '');
function restoreSettings(section, previous, overrides) {
  const keys = Object.keys(overrides);
  return (current) => {
    const simulator = { ...current };
    const values = { ...simulator[section] };
    for (const key of keys) {
      if (Object.hasOwn(previous ?? {}, key)) values[key] = previous[key];
      else delete values[key];
    }
    if (previous || Object.keys(values).length) simulator[section] = values;
    else delete simulator[section];
    return simulator;
  };
}

const reference = (row) => id(row.environmentvariabledefinitionid ?? row._environmentvariabledefinitionid_value);

function scopedVariables(store, values) {
  const definitions = environmentVariableTable(store).definitions.filter((entry) =>
    Object.hasOwn(values, entry.schemaName),
  );
  const ids = new Set(definitions.map((entry) => entry.id));
  return (row) => Object.hasOwn(values, row.schemaname ?? row.schemaName) || ids.has(reference(row));
}

function variableProjection(store, values, scoped) {
  const restore = restoreSettings('environmentVariables', store.state.simulator.environmentVariables, values);
  const rows = cloneStateData((store.state.tables[VALUE] ?? []).filter(scoped));
  const seeds = store.state.simulator.solutionData?.seededRows?.[VALUE] ?? [];
  return (state) => {
    const simulator = restore(state.simulator);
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

function operationProjection(state, overrides) {
  const restore = restoreSettings('operations', state.simulator.operations, overrides);
  return (current) => ({ ...current, simulator: restore(current.simulator) });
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

/** The organization's outbound policy while the services of `plan` run: their rewrites come first. */
export function companionPolicy(previous, { rewrites, local }) {
  const prefixes = new Set(rewrites.map(({ from }) => from));
  return {
    ...previous,
    rewrites: [...rewrites, ...previous.rewrites.filter(({ from }) => !prefixes.has(from))],
    ...(local && { entraAuthority: 'local' }),
  };
}

function stagePolicy(host, plan, error) {
  if (!plan.local && !plan.rewrites.length) return { apply: () => {}, restore: () => {} };
  const previous = host.pluginOutbound();
  const policy = companionPolicy(previous, plan);
  return {
    apply: host.stagePluginOutbound({ pluginOutbound: policy }, error),
    restore: host.stagePluginOutbound({ pluginOutbound: previous }, error),
  };
}

// A successful administration write must not disappear when services detach. Reject the whole request
// before mutating anything, including a batch undo which touches even one service-owned rule.
function guard({ values, rules, operations, local, rewrites }, error) {
  const keys = {
    variables: new Set(Object.keys(values)),
    plugins: new Set(Object.keys(rules)),
    operations: new Set(Object.keys(operations)),
    config: new Set(local || rewrites.length ? ['pluginOutbound'] : []),
  };
  if (keys.operations.size) keys.config.add('operations');
  return (section, names) => {
    if (names.some((name) => keys[section].has(name)))
      throw error(
        'A startup profile companion service controls this setting until it stops.',
        409,
        'COMPANION_SETTING_IN_USE',
      );
  };
}

// Reset, import, presets, scenarios and SDK writes can replace settings or rows without using the
// individual administration routes. Compare only the service's slice at the store commit boundary.
function guardedState(store, { values, rules, operations }, scoped, error) {
  const names = Object.keys(values);
  const keys = Object.keys(operations);
  const select = (state) => ({
    operations: keys.map((key) => state.simulator?.operations?.[key]),
    plugins: state.plugins.filter((rule) => Object.hasOwn(rules, rule.id)),
    overrides: names.map((name) => state.simulator?.environmentVariables?.[name]),
    definitions:
      names.length &&
      (state.tables.environmentvariabledefinition ?? [])
        .filter(scoped)
        .map((row) => [reference(row), row.schemaname, row.type, row.secretstore]),
    values: names.length && (state.tables[VALUE] ?? []).filter(scoped),
  });
  const expected = cloneStateData(select(store.state));
  return (state) => {
    if (!isDeepStrictEqual(select(state), expected))
      throw error(
        'Stop the startup profile companion services before replacing their settings.',
        409,
        'COMPANION_SETTING_IN_USE',
      );
  };
}

// Who set an environment variable, for an error about it: the definition may be missing for one service of several.
const variableOwner = (apps) => (name) => {
  const services = apps.filter((app) => Object.hasOwn(app.environmentVariables ?? {}, name)).map((app) => app.name);
  return services.length ? ` of companion service ${services.join(', ')}` : '';
};

function batchEdit({ values, rules, operations, apps = [] }, store, editRuleBatch) {
  return (state) => {
    if (Object.keys(operations).length) state.simulator.operations = { ...state.simulator.operations, ...operations };
    if (Object.keys(values).length) applyEnvironmentOverrides(store, state, values, { owner: variableOwner(apps) });
    if (Object.keys(rules).length) {
      // Preserve the administrator's prior undo slot. Service teardown uses its own inverse.
      const undo = state.pluginBatchUndo;
      editRuleBatch(state, { rules });
      if (undo) state.pluginBatchUndo = undo;
      else delete state.pluginBatchUndo;
    }
  };
}

function restoration(store, { values, rules, operations }, scoped) {
  const restore = [];
  if (Object.keys(values).length) restore.push(variableProjection(store, values, scoped));
  if (Object.keys(rules).length) restore.push(ruleProjection(store.state, rules));
  if (Object.keys(operations).length) restore.push(operationProjection(store.state, operations));
  return (state) => restore.reduce((current, undo) => undo(current), state);
}

// The administration validators below do not know which service asked. Name it, and what its key was probably meant to be.
function assertKnownOverrides(apps, store, host, error) {
  const at = (app, setting) => `Companion service ${app.name}: ${setting}`;
  const check = (app, setting, kind, known, entries = app[setting]) =>
    assertKnownNames(entries, { at: at(app, setting), kind, known, error });
  for (const app of apps) {
    check(app, 'pluginRules', 'rule', () => store.state.plugins.map((rule) => rule.id));
    if (app.operations) {
      const items = host.operations();
      const named = checkedStepKeys(app.operations, pluginSteps(items), { at: at(app, 'operations'), error });
      check(app, 'operations', 'operation', () => items.map((item) => item.key), named);
    }
  }
}

const pluginSteps = (items) => items.filter((item) => item.kind === 'plugin-step');

export async function attachCompanionOverrides(plan, { store, host, saveState, editRuleBatch, error, change }) {
  assertKnownOverrides(plan.apps ?? [], store, host, error);
  if (Object.keys(plan.operations).length)
    plan.operations = checkedStepKeys(plan.operations, pluginSteps(host.operations()), {
      at: 'Companion services: operations',
      error,
    });
  const policy = stagePolicy(host, plan, error);
  const assertWritable = guard(plan, error);
  if (![plan.values, plan.rules, plan.operations].some((entries) => Object.keys(entries).length)) {
    policy.apply();
    store.companionScope = { assertWritable };
    bindCompanionCredentials(store.companionScope, plan.secretBindings, [], plan.apps);
    return () => {
      policy.restore();
      delete store.companionScope;
    };
  }
  if (Object.keys(plan.operations).length)
    checkOperationOverrides(plan.operations, host.operations, error, {
      at: 'Companion services: operations',
      clock: store.clock,
    });
  const rebase = batchEdit(plan, store, editRuleBatch);
  const state = store.snapshot(undefined, { forkTables: true });
  rebase(state);
  const scoped = Object.keys(plan.values).length ? scopedVariables(store, plan.values) : null;
  const project = restoration(store, plan, scoped);
  store.companionScope = { project, assertWritable, controlsRule: (id) => Object.hasOwn(plan.rules, id) };
  try {
    policy.apply();
    await saveState(state, { rebase });
    const definitions = plan.secretBindings?.size ? environmentVariableTable(store).definitions : [];
    bindCompanionCredentials(store.companionScope, plan.secretBindings, definitions, plan.apps);
    store.companionScope.assertState = guardedState(store, plan, scoped, error);
  } catch (error_) {
    policy.restore();
    delete store.companionScope;
    throw error_;
  }
  return () => {
    // Revoke even an in-flight CLR reader before waiting for the change queue or writing the checkpoint.
    const scope = store.companionScope;
    companionReader(scope).revoke();
    return change(async () => {
      policy.restore();
      const restore = (target) => Object.assign(target, project(target));
      const state = store.snapshot(undefined, { forkTables: true });
      restore(state);
      const { assertState } = scope;
      delete scope.assertState;
      try {
        await saveState(state, { rebase: restore });
      } finally {
        scope.assertState = assertState;
      }
      delete store.companionScope;
    });
  };
}
