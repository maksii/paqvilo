// What in a flow fails whenever it is evaluated, because its definition alone decides it: item() outside a loop, an action, variable
// or parameter that does not exist, a malformed expression, a fixed value of the wrong kind, a list over the iteration limit. The
// run's own functions answer, on what the definition fixes (flow-fixed-values.mjs).
import { FLOW_ACTIONS, LOCAL_ITERATIONS, assertIterations } from './flow-actions.mjs';
import { waitDue } from './flow-dates.mjs';
import { branchOf, fixedEvaluation } from './flow-fixed-values.mjs';
import { validateFlowInput } from './flow-input-schema.mjs';
import { judgedAction } from './flow-judging.mjs';
import {
  actionBranches,
  assertChangedInPlace,
  assertVariableValue,
  changedNumber,
  controlValue,
  emptyVariable,
  evaluateCondition,
  evaluatedInputs,
  resolveFlowValue,
  surelyEvaluated,
  responseOf,
  terminalStatus,
} from './flow-runtime.mjs';

// What a data operation evaluates once, and what it evaluates for each item.
const ITEM_PARTS = {
  Select: ({ from, select }) => [from, select],
  Query: ({ from, where }) => [from, where],
  Table: ({ from, columns }) => [from, Array.isArray(columns) ? columns.map((column) => column?.value) : []],
  Join: ({ from, joinWith }) => [[from, joinWith], []],
  ParseJson: ({ content }) => [content, []],
};
const limitFailure = (fixed, placed, { min }) =>
  fixed.failure(() => assertIterations(placed.action.type, min, LOCAL_ITERATIONS));
const turnOf = (state, name) => (item) =>
  Object.create(state, { items: { value: [...state.items, Object.defineProperty({ name }, 'value', item)] } });
// What fails for every item, whatever the item is.
function* itemFailures(fixed, { name, action }, state) {
  if (!Object.hasOwn(ITEM_PARTS, action.type)) return;
  const [, each] = ITEM_PARTS[action.type](action.inputs ?? {});
  yield* fixed.valueFailures(each, turnOf(state, name)({ get: () => state.input }));
}
function* dataOperationFailures(fixed, placed, state, list) {
  const { name, action } = placed;
  const [once] = ITEM_PARTS[action.type](action.inputs ?? {});
  yield* fixed.valueFailures(once, state);
  if (action.type !== 'ParseJson') {
    yield limitFailure(fixed, placed, list);
    // An empty list evaluates nothing for an item.
    if (list.min > 0) yield* itemFailures(fixed, placed, state);
  }
  const turn = turnOf(state, name);
  let current = state;
  const resolve = (value) => resolveFlowValue(value, current);
  yield fixed.failure(() =>
    FLOW_ACTIONS[action.type](action, {
      name,
      resolve,
      resolveItem: resolve,
      maxIterations: LOCAL_ITERATIONS,
      validate: validateFlowInput,
      each: (values, run) =>
        values.map((value) => {
          current = turn({ value });
          return run(value);
        }),
    }),
  );
}

const controlFailures = (expressionOf, evaluateIt) =>
  function* (fixed, { name, action }, state) {
    const expression = expressionOf(action);
    yield* fixed.valueFailures(surelyEvaluated(expression), state);
    yield fixed.failure(() => controlValue(action, name, expression, evaluateIt(expression, state)));
  };
const conditionFailures = controlFailures(({ expression }) => expression, evaluateCondition);
// An action that hands its resolved inputs to `take`, which refuses them.
const inputFailures = (take) =>
  function* (fixed, { name, action }, state) {
    yield* fixed.valueFailures(action.inputs, state);
    yield fixed.failure(() => take(resolveFlowValue(action.inputs ?? {}, state), name));
  };
function* initialFailures(fixed, placed) {
  for (const { variable, state, resolve } of fixed.initializers(placed)) {
    yield* fixed.valueFailures(variable.value, state);
    yield fixed.failure(resolve);
  }
}
// The value of a variable in place is open, but not its type, which the empty value of that type stands for. An unknown type already
// fails the action that initializes the variable.
function* changeFailures(fixed, { action }, state) {
  const { name, value } = action.inputs ?? {};
  yield* fixed.valueFailures(value, state);
  const variable = Object.hasOwn(state.variables, name) ? fixed.variable(name) : undefined;
  const empty = variable && fixed.answer(() => emptyVariable(variable.type));
  if (empty === null) return;
  if (action.type !== 'SetVariable') {
    const prior = empty?.value;
    yield fixed.failure(() => assertChangedInPlace(action, prior, prior));
    yield fixed.failure(() => {
      const added = resolveFlowValue(value ?? 1, state);
      assertChangedInPlace(action, prior, added);
      // The sum with the empty value has the type of every sum: a whole number stays one only when a whole number is added.
      if (typeof prior === 'number') assertVariableValue(variable, changedNumber(action, variable, prior, added), name);
    });
  } else {
    if (!variable) yield fixed.failure(() => assertVariableValue(variable, null, name));
    yield fixed.failure(() => assertVariableValue(variable, resolveFlowValue(value, state), name));
  }
}
const foreachFailures = controlFailures(({ foreach }) => foreach, resolveFlowValue);
const FAILURES = {
  If: conditionFailures,
  Until: conditionFailures,
  Switch: controlFailures(({ expression }) => expression, resolveFlowValue),
  *Foreach(fixed, placed, state, list) {
    yield* foreachFailures(fixed, placed, state);
    yield limitFailure(fixed, placed, list);
  },
  // Its actions are judged by themselves.
  Scope: () => [],
  ChangeSet: () => [],
  InitializeVariable: initialFailures,
  SetVariable: changeFailures,
  IncrementVariable: changeFailures,
  DecrementVariable: changeFailures,
  AppendToArrayVariable: changeFailures,
  AppendToStringVariable: changeFailures,
  Response: inputFailures(responseOf),
  Terminate: inputFailures(terminalStatus),
  Wait: inputFailures((inputs, name) => waitDue(inputs, 0, name)),
  ...Object.fromEntries(Object.keys(ITEM_PARTS).map((type) => [type, dataOperationFailures])),
};
const callFailures = (fixed, { action }, state) => fixed.valueFailures(evaluatedInputs(action), state);

function firstFailure(failures) {
  for (const message of failures) if (message) return message;
  return null;
}

// The list of this particular turn. An inner Foreach can take its items from an enclosing loop.
function turnList(fixed, placed, state) {
  const { type, foreach, inputs } = placed.action;
  if (type !== 'Foreach' && (type === 'ParseJson' || !Object.hasOwn(ITEM_PARTS, type))) return null;
  const source = type === 'Foreach' ? foreach : inputs?.from;
  const known = fixed.answer(() => resolveFlowValue(source, state));
  if (!known) return fixed.items(source, placed);
  const values = Array.isArray(known.value) ? known.value : [];
  return { min: values.length, max: values.length, values };
}

// What the list of an action has to be for the action to run, when only the run knows how many items it has.
function listCondition(fixed, placed, state, { min, max }) {
  const reason = min === 0 && max > 0 ? firstFailure(itemFailures(fixed, placed, state)) : null;
  if (reason) return `its list is empty: for an item it fails: ${reason}`;
  return max > LOCAL_ITERATIONS ? `its list has at most ${LOCAL_ITERATIONS} items, the local iteration limit.` : null;
}

// Retain the whole stack of named items, as the run does. Bound the number of turns per action by the run's
// default action budget so nested lists cannot multiply the work at each depth.
const MAX_TURNS = 2000;
function addTurns(next, placed, frame, state, list) {
  if (!list.max || list.min > LOCAL_ITERATIONS || next.length >= MAX_TURNS) return;
  const { name, key } = placed;
  if (frame.items && list.values) {
    for (const value of list.values) {
      next.push({ items: [...frame.items, { name, value }], open: frame.open });
      if (next.length >= MAX_TURNS) break;
    }
    return;
  }
  // An open list gets one representative turn. Its own item is unknown, but an outer item can still be fixed.
  const unknown = Object.defineProperty({ name }, 'value', { get: () => state.input });
  const open = list.min ? frame.open : { key, max: list.max };
  next.push({ items: frame.items && [...frame.items, unknown], open });
}

function stateInTurn(fixed, placed, { items }) {
  const state = fixed.stateOf(placed);
  return items?.length ? Object.create(state, { items: { value: items } }) : state;
}

// A fixed If or Switch admits only the turns that take its branch. When only the run can choose, a fixed
// item cannot establish a failure on either path. For open loops report the condition of reaching that path.
function passTurns(fixed, placed, turns, frames) {
  const { action, key } = placed;
  const chooses = ['If', 'Switch'].includes(action.type);
  const selected =
    chooses && Map.groupBy(frames, (frame) => branchOf(fixed, placed, stateInTurn(fixed, placed, frame)));
  const uncertain =
    selected &&
    (selected.get(null) ?? []).map(({ items, open }) =>
      open ? { items, open: { ...open, guarded: true } } : { items: null },
    );
  for (const [children, prefix] of actionBranches(action, key)) {
    if (children) turns.set(prefix, selected ? [...(selected.get(prefix) ?? []), ...uncertain] : frames);
  }
}

function openCondition({ key, guarded, max }, action, reason, conditions) {
  const limit = max > LOCAL_ITERATIONS ? `its list has at most ${LOCAL_ITERATIONS} items and ` : '';
  const when = guarded
    ? `${limit}no item reaches action ${action}`
    : `its list is empty: action ${action} fails when reached`;
  conditions.set(key, `${when}: ${reason}`);
}

/** Judges an action in one turn of its loops into `found`. Returns false when it fails whatever the other turns do. */
function judgeTurn(fixed, placed, frame, normalPath, { failures, conditions, next }) {
  const { key, action } = placed;
  const failuresOf = Object.hasOwn(FAILURES, action.type) ? FAILURES[action.type] : callFailures;
  const state = stateInTurn(fixed, placed, frame);
  const list = turnList(fixed, placed, state);
  const reason = firstFailure(failuresOf(fixed, placed, state, list));
  if (reason) {
    if (frame.open && normalPath?.has(key)) {
      openCondition(frame.open, key, reason, conditions);
      return true;
    }
    failures.push({ action: key, message: `Action ${key} fails when it runs: ${reason}` });
    return false;
  }
  const condition = list && listCondition(fixed, placed, state, list);
  if (condition) conditions.set(key, condition);
  if (action.type === 'Foreach') addTurns(next, placed, frame, state, list);
  return true;
}

/**
 * What the definition alone decides of the actions that run, each as [{ action, message }]: `failures` for those that fail whenever
 * they run, and `conditions` for those that run only while their list, which the run builds, is not too long or is empty. `steps`
 * are the action choices of the flow. Only a failure on the normal path can require the list of a loop to be empty.
 */
export function judgeFixedActions(exported, steps = {}, normalPath) {
  const fixed = fixedEvaluation(exported, steps);
  const turns = new Map([['', [{ items: [] }]]]);
  const failures = [],
    conditions = new Map();
  for (const placed of fixed.placed) {
    const { key, action, prefix } = placed;
    judgedAction(key, () => {
      const frames = turns.get(prefix) ?? [];
      const next = [];
      for (const frame of frames)
        if (!judgeTurn(fixed, placed, frame, normalPath, { failures, conditions, next })) break;
      if (action.type === 'Foreach') turns.set(key + '/', next);
      else passTurns(fixed, placed, turns, frames);
    });
  }
  return {
    failures,
    conditions: Array.from(conditions, ([action, text]) => ({
      action,
      message: `Action ${action} runs while ${text}`,
    })),
  };
}

const conditionsOf = (definition) =>
  [Object.values(definition?.triggers ?? {})[0]?.conditions ?? []].flat().map((condition) => condition?.expression);

/** Why the conditions of the trigger let no call start a run, or null. */
export function fixedConditionFailure(definition) {
  const fixed = fixedEvaluation(definition);
  const expressions = conditionsOf(definition);
  const reason = firstFailure(fixed.valueFailures(expressions, fixed.triggerState()));
  if (reason) return `The trigger starts no run, because its condition fails: ${reason}`;
  const untrue = expressions.find((expression) => {
    const met = fixed.answer(() => resolveFlowValue(expression, fixed.triggerState()));
    return met && met.value !== true;
  });
  return untrue === undefined ? null : `The trigger starts no run, because its condition ${untrue} is never true.`;
}

/** Whether only the call that starts the flow decides its trigger conditions. */
export function hasOpenCondition(definition) {
  const fixed = fixedEvaluation(definition);
  return conditionsOf(definition).some(
    (expression) => !fixed.answer(() => resolveFlowValue(expression, fixed.triggerState())),
  );
}

const STATUSES = {
  Response: (inputs, state) => Number(resolveFlowValue(inputs?.statusCode ?? 200, state)),
  Terminate: (inputs, state) => resolveFlowValue(inputs?.runStatus, state),
};
/**
 * The actions of `type` that run, a Response or a Terminate, by key, with the status that the definition gives each, or null for one
 * that the run decides.
 */
export function endStatuses(exported, steps, type) {
  const fixed = fixedEvaluation(exported, steps);
  return new Map(
    fixed.placed
      .filter(({ action }) => action.type === type)
      .map((placed) => {
        const status = fixed.answer(() => STATUSES[type](placed.action.inputs, fixed.stateOf(placed)));
        return [placed.key, status?.value ?? null];
      }),
  );
}
