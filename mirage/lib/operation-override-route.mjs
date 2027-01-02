import { validateOperationOverrides, withField } from './operation-catalogue.mjs';
import { CASE_MESSAGES, casesOf, operationKeyProblem, shownOperationKey } from './operation-keys.mjs';
import { compileFilter } from './odata-query.mjs';
import { isStepName, stepIdOf } from './plugin-step-names.mjs';

// Why an operation cannot be configured at all, or null.
const unconfigurable = (item) => {
  if (item.configurable) return null;
  return item.kind === 'plugin-step'
    ? item.unsupported || 'This plugin registration is disabled in the export.'
    : 'This workflow has no exported portal consumer or trigger route. Add its consumer to the portal sources first.';
};

// Why a validated override cannot run for this operation, or null.
function unavailableMode(item, value) {
  if (value.mode === 'handler') {
    if (!item.registered) return 'No trusted project handler is registered for this operation.';
    return item.unsupported || null;
  }
  if (value.mode === 'clr') {
    if (!item.clrAvailable)
      return 'No explicitly trusted CLR descriptor is registered for this exact exported plugin step/type.';
    return item.unsupported || null;
  }
  if (value.mode === 'exported' && !item.definitionAvailable)
    return 'The selected sources do not include this operation definition.';
  return null;
}

// Why the cases of a step cannot run, or null: its message names no single record, a condition cannot be read, or a mode of
// one of them is not available.
function unavailableCases(item, cases, clock) {
  if (cases.length && !CASE_MESSAGES.has(String(item.message ?? '').toLowerCase()))
    return 'cases apply to steps on Create, Update, Delete, CreateMultiple and UpdateMultiple.';
  for (const [index, entry] of cases.entries()) {
    const unavailable = unavailableMode(item, entry) ?? conditionProblem(entry.when, clock);
    if (unavailable) return `cases[${index}]: ${unavailable}`;
  }
  return null;
}

function conditionProblem(when, clock) {
  if (when === undefined) return null;
  const now = clock.now();
  try {
    compileFilter(when, now);
    return null;
  } catch (error) {
    return `when cannot be read: ${error.message}`;
  }
}

// A step can be named by type, message and table too; its item has the key under which a choice is stored.
function itemOf(items, key, fail) {
  const name = key.startsWith('plugin-step:') ? key.slice('plugin-step:'.length) : null;
  if (!isStepName(name)) return items.find((item) => item.key === key);
  const steps = items.filter((item) => item.kind === 'plugin-step');
  const id = stepIdOf(name, steps, fail);
  return steps.find((item) => item.id === id);
}

// The configurable operation `key` names in the current source exports: unknown answers 404, unconfigurable 409.
function configurableItem(items, key, fail) {
  const item = itemOf(items, key, fail);
  if (!item) {
    const problem = operationKeyProblem(key);
    if (problem) throw fail(`Invalid operation key '${shownOperationKey(key)}': it ${problem}`, 404);
    throw fail('This operation is not in the current source exports.', 404);
  }
  const refused = unconfigurable(item);
  if (refused) throw fail(refused, 409);
  return item;
}

// An invalid override answers 400, a mode the operation cannot run 409.
function checkValue(item, key, value, { fail, clock }) {
  validateOperationOverrides({ [key]: value }, { pluginStep: item.kind === 'plugin-step' ? item : undefined });
  const unavailable = unavailableMode(item, value) ?? unavailableCases(item, casesOf(value), clock);
  if (unavailable) throw fail(unavailable, 409);
}

/**
 * The `operations` map of PATCH /_sim/api/config on both hosts replaces every override: each entry is refused exactly as
 * PATCH /_sim/api/operations/<key> refuses it, before the host applies the map. `at` names the setting a map comes from;
 * `clock` is the store's.
 */
export function checkOperationOverrides(overrides, operations, fail, { at, clock }) {
  validateOperationOverrides(overrides, { at });
  const items = operations();
  for (const [key, value] of Object.entries(overrides ?? {}))
    withField(at && `${at}.${key}`, () => {
      const item = configurableItem(items, key, fail);
      // This map is stored as it is, so it needs the keys themselves.
      if (item.key !== key) throw fail(`Use the key ${item.key} of this step here.`, 400);
      checkValue(item, key, value, { fail, clock });
    });
}

// Applies `changes` (key to override, null to reset) through the host: `apply(next, commit)` gets the whole next override
// map; `commit()` stores only the changed keys as a transaction on the live state (`initial()` creates a missing
// simulator section).
function applyChanges(changes, { store, initial, apply }) {
  const withChanges = (overrides) => {
    const next = { ...overrides };
    for (const [key, value] of changes)
      if (value === null) delete next[key];
      else next[key] = value;
    return next;
  };
  return apply(withChanges(store.state.simulator?.operations), () =>
    store.transact(() => {
      store.state.simulator ??= initial();
      store.state.simulator.operations = withChanges(store.state.simulator.operations);
    }),
  );
}

/**
 * PATCH or DELETE /_sim/api/operations/<key> on both hosts (mirage/docs/operations.md): validates one operation's
 * override against the current source exports and applies it. `fail(message, status)` builds the host's error. Answers
 * the operation list after the change.
 */
export async function changeOperationOverride({ key, method, readBody, operations, fail, ...host }) {
  const item = configurableItem(operations(), key, fail);
  let value = null;
  if (method !== 'DELETE') {
    value = await readBody();
    checkValue(item, key, value, { fail, clock: host.store.clock });
  }
  await applyChanges(new Map([[item.key, value]]), host);
  return { items: operations() };
}

// The steps the `uploadedAssemblies` setting decides for: a pack handler and a service endpoint keep precedence over it.
const uploadedAssemblyStep = (item) =>
  item.kind === 'plugin-step' &&
  Boolean(item.uploadedAssemblyId && item.typeName) &&
  !item.serviceEndpointId &&
  !item.registered;
const UPLOADED_MODES = new Set(['clr', 'placeholder', 'default']);
const plainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function checkBulkPatch(patch, fail) {
  const { operations, uploadedAssemblies, ...unknown } = patch;
  if (Object.keys(unknown).length || (operations === undefined && uploadedAssemblies === undefined))
    throw fail('Send operations, uploadedAssemblies or both.', 400);
  if (operations !== undefined && (!plainObject(operations) || !Object.keys(operations).length))
    throw fail('operations must be a nonempty object of overrides by operation key.', 400);
  if (uploadedAssemblies !== undefined && !UPLOADED_MODES.has(uploadedAssemblies))
    throw fail('uploadedAssemblies must be clr, placeholder or default.', 400);
}

// The changes of every uploaded-assembly step for one choice, and the steps that cannot take it.
function uploadedAssemblyChanges(items, choice) {
  const changes = new Map(),
    skipped = [];
  for (const item of items.filter(uploadedAssemblyStep)) {
    const value = choice === 'default' ? null : { mode: choice };
    const reason = unconfigurable(item) ?? (value && unavailableMode(item, value));
    if (reason) skipped.push({ key: item.key, reason });
    else changes.set(item.key, value);
  }
  return { changes, skipped };
}

/**
 * PATCH /_sim/api/operations on both hosts: several overrides in one change. `operations` maps an operation key to its
 * override or null (reset); one refused entry refuses them all. `uploadedAssemblies` chooses the mode of every step that
 * runs an uploaded assembly and skips the steps that cannot take it; an entry in `operations` wins over it. Overrides
 * not named are kept. Answers a receipt instead of the operation list.
 */
export async function changeOperationOverrides({ readBody, operations, fail, ...host }) {
  const patch = await readBody();
  checkBulkPatch(patch, fail);
  const items = operations();
  const { changes, skipped } = patch.uploadedAssemblies
    ? uploadedAssemblyChanges(items, patch.uploadedAssemblies)
    : { changes: new Map(), skipped: [] };
  for (const [key, value] of Object.entries(patch.operations ?? {})) {
    const item = configurableItem(items, key, fail);
    if (value !== null) checkValue(item, key, value, { fail, clock: host.store.clock });
    changes.set(item.key, value);
  }
  host.store.companionScope?.assertWritable('operations', [...changes.keys()]);
  if (changes.size) await applyChanges(changes, host);
  const applied = operations().filter((item) => changes.has(item.key));
  return { ok: true, applied: applied.map(({ key, mode }) => ({ key, mode })), skipped };
}
