// What the definition of a flow decides before it runs: which of its expressions give a fixed value, which branch of a condition is
// taken, how many items a list has. The run's own functions evaluate, on a state that holds what the definition fixes. An evaluation
// that reads anything else stays open: only the run can tell.
import { DataError } from './data-error.mjs';
import { isExactNumeric } from './exact-numeric.mjs';
import { judgedAction } from './flow-judging.mjs';
import { sameName } from './flow-property-names.mjs';
import { runnableActions } from './flow-reachability.mjs';
import {
  actionBranches,
  assertVariableValue,
  controlValue,
  emptyVariable,
  evaluate,
  evaluateCondition,
  expressionSources,
  flowScopes,
  parseFlowExpression,
  resolveFlowValue,
  switchCase,
  valueStrings,
  variableType,
  withDeclaredRunAfter,
} from './flow-runtime.mjs';

export const isExpression = (value) =>
  typeof value === 'string' && !value.startsWith('@@') && (value.startsWith('@') || value.includes('@{'));
/** Whether only the run knows all of a value. An escaped @ counts as one: its text is not the one that is written. */
export function holdsExpression(value) {
  if (value && typeof value === 'object') return Object.values(value).some(holdsExpression);
  return typeof value === 'string' && (value.startsWith('@') || value.includes('@{') || value.includes('@@{'));
}
/** The syntax tree of a value that is one expression, or null for a text, an interpolated one and a malformed expression. */
export function wholeExpression(value) {
  if (!isExpression(value) || !value.startsWith('@') || value.startsWith('@{')) return null;
  try {
    return parseFlowExpression(value.slice(1));
  } catch {
    return null;
  }
}

/** Whether the host of a connector action is the Dataverse connector. */
export const isDataverseHost = (host) => String(host?.apiId ?? '').endsWith('/shared_commondataserviceforapps');

const MAX_DEPTH = 16;
// How far one Compose is followed to the next.
const MAX_COMPOSES = 4;
const exactly = (count) => ({ min: count, max: count });
const TOP_LEVEL = { prefix: '', depth: 0, loops: [], unset: [], done: [] };
const entriesOf = (map) =>
  Object.entries(map ?? {}).filter(([, action]) => action && typeof action === 'object' && !Array.isArray(action));

/** An object that has these names; a read of one of their values calls `read` with the name. */
const namesOnly = (names, read) =>
  Object.defineProperties(
    {},
    Object.fromEntries([...names].map((name) => [name, { enumerable: true, get: () => read(name) }])),
  );

const CHANGES = new Set([
  'SetVariable',
  'IncrementVariable',
  'DecrementVariable',
  'AppendToArrayVariable',
  'AppendToStringVariable',
]);

// The path of names that a chain of properties reads from the outputs of an action, as { name, path }, or null.
function outputPath(node) {
  if (node?.kind === 'property') {
    const inner = node.key.kind === 'literal' ? outputPath(node.object) : null;
    return inner && { ...inner, path: [...inner.path, ...String(node.key.value).toLowerCase().split('/')] };
  }
  const reads = { outputs: [], body: ['body'] },
    called = node?.kind === 'call' ? node.name.toLowerCase() : '';
  return Object.hasOwn(reads, called) ? { name: String(node.args[0]?.value), path: reads[called] } : null;
}

// The names of an action and of all actions inside it.
function namesInside(name, action, depth = 0) {
  if (depth > MAX_DEPTH) return [name];
  const inner = actionBranches(action, name).flatMap(([map]) => entriesOf(map));
  return [name, ...inner.flatMap(([child, value]) => namesInside(child, value, depth + 1))];
}

// The names of the actions of `map` that run after `name`, directly or not, and of those inside them.
function namesAfter(map, name) {
  const later = new Set([name]);
  let size;
  do {
    size = later.size;
    for (const [other, { runAfter }] of entriesOf(map))
      if (Object.keys(runAfter ?? {}).some((dependency) => later.has(dependency))) later.add(other);
  } while (later.size > size);
  later.delete(name);
  return [...later].flatMap((other) => namesInside(other, map[other]));
}

// The names of the actions that have surely succeeded when the action `name` with this `key` has: itself, and all in a Scope whose
// actions each wait for the success of the others. A mocked or disabled one can let the others be skipped.
function succeededWith(name, action, key, steps, depth = 0) {
  const inner = entriesOf(action.actions);
  const strict = inner.every(
    ([child, { runAfter }]) =>
      !['mock', 'disabled'].includes(steps[`${key}/${child}`]?.mode) &&
      Object.values(runAfter ?? {}).every((accepted) => [accepted].flat().join() === 'Succeeded'),
  );
  if (action.type !== 'Scope' || steps[key] || !strict || depth > MAX_DEPTH) return [name];
  return [name, ...inner.flatMap(([child, value]) => succeededWith(child, value, `${key}/${child}`, steps, depth + 1))];
}

// For each action of `map` the names of those that have surely succeeded when it starts. An action that accepts Skipped of another
// one tells nothing about it.
function succeededBefore(map, steps, prefix) {
  const known = new Map();
  const before = (name) => {
    if (known.has(name)) return known.get(name);
    const done = new Set();
    // A cycle of runAfter is an error of its own.
    known.set(name, done);
    for (const [dependency, accepted] of Object.entries(map[name]?.runAfter ?? {})) {
      if (!Array.isArray(accepted) || accepted.includes('Skipped') || !Object.hasOwn(map, dependency)) continue;
      for (const earlier of before(dependency)) done.add(earlier);
      if (accepted.join() === 'Succeeded' && map[dependency])
        for (const earlier of succeededWith(dependency, map[dependency], prefix + dependency, steps)) done.add(earlier);
    }
    return done;
  };
  return before;
}

/**
 * The actions that run, at every depth, each with the loops around it, with `done`: the actions that have surely succeeded when it
 * starts, and with `unset`: those that cannot have a result yet. In a loop an earlier turn can have left one, so the order inside a
 * loop tells nothing for `unset`.
 */
function* placedActions(map, steps, place) {
  if (place.depth > MAX_DEPTH) return;
  const before = succeededBefore(map, steps, place.prefix);
  for (const [name, action] of entriesOf(map)) {
    const key = place.prefix + name;
    if (['mock', 'disabled'].includes(steps[key]?.mode)) continue;
    const around = place.loops.length ? place.unset : [...place.unset, name, ...namesAfter(map, name)];
    // An Until reads its condition after a turn, when the actions inside it have run.
    const inside = place.loops.length || action.type === 'Until' ? [] : namesInside(name, action);
    const done = new Set([...place.done, ...before(name)]);
    yield { key, name, action, prefix: place.prefix, loops: place.loops, done, unset: new Set([...around, ...inside]) };
    const loops = ['Foreach', 'Until'].includes(action.type)
      ? [...place.loops, { name, key, type: action.type }]
      : place.loops;
    for (const [children, prefix] of actionBranches(action, key))
      yield* placedActions(children, steps, { prefix, depth: place.depth + 1, loops, unset: around, done });
  }
}

// The parameters of the definition. A value that a configuration can set, or that is a secret, is not fixed.
function parametersOf(definition, read) {
  const entries = Object.entries(definition?.parameters ?? {}),
    isOpen = (spec) => Boolean(spec?.metadata?.schemaName) || /^secure/i.test(spec?.type ?? ''),
    fixed = entries.filter(([, spec]) => !isOpen(spec) && Object.hasOwn(spec ?? {}, 'defaultValue'));
  return Object.assign(
    namesOnly(
      entries.filter(([, spec]) => isOpen(spec)).map(([name]) => name),
      read,
    ),
    Object.fromEntries(fixed.map(([name, spec]) => [name, spec.defaultValue])),
  );
}

/** Evaluates with the run's functions and tells which evaluations fail whatever the run holds. */
class FixedEvaluation {
  #open = false;
  #definition;
  #actions;
  #variables;
  #scopes;
  #placed;
  #states = new Map();
  #results = new Map();
  #never;
  /** `never` are the keys of the actions that never run, as far as they are known. */
  constructor(exported, steps = {}, never = new Set()) {
    this.#never = never;
    const definition = withDeclaredRunAfter(exported);
    this.#definition = definition;
    this.#placed = [...placedActions(definition?.actions, steps, TOP_LEVEL)];
    this.#actions = entriesOf(definition?.actions).flatMap(([name, action]) => namesInside(name, action));
    this.#variables = entriesOf(definition?.actions)
      .filter(([name, { type }]) => type === 'InitializeVariable' && !['mock', 'disabled'].includes(steps[name]?.mode))
      .flatMap(([initializer, { inputs }]) =>
        [inputs?.variables ?? []]
          .flat()
          .map((variable, position) => ({ initializer, position, name: variable?.name, type: variable?.type })),
      );
    this.#scopes = flowScopes(definition);
  }
  // What `compute` gives while another evaluation goes on, as { value }, or null when it fails or only the run can tell.
  #aside(compute) {
    const open = this.#open;
    const answer = this.answer(compute);
    this.#open = open;
    return answer;
  }
  // The one action of this name that runs.
  #named(name) {
    const named = this.#placed.filter((placed) => sameName(placed.name, name));
    return named.length === 1 ? named[0] : null;
  }
  // The run declares a variable with null before reading its value. Each later initializer can see the earlier ones.
  *initializers(placed) {
    const before = this.stateOf(placed);
    const variables = Object.defineProperties({}, Object.getOwnPropertyDescriptors(before.variables));
    const state = Object.create(before, { variables: { value: variables } });
    for (const variable of placed.action.inputs?.variables ?? []) {
      const { name } = variable,
        type = variableType(variable.type);
      Object.defineProperty(variables, name, { value: { type, value: null }, enumerable: true, configurable: true });
      const resolve = () => {
        const empty = emptyVariable(variable.type);
        if (!Object.hasOwn(variable, 'value')) return { type, value: empty };
        const value = resolveFlowValue(variable.value, state);
        assertVariableValue(variable, value, name);
        return { type, value };
      };
      const result = this.#aside(resolve);
      yield { variable, state, resolve, result };
      Object.defineProperty(variables, name, { get: result ? () => result.value : this.#read });
    }
  }
  // The result of an action that has surely succeeded before the reader, or null for an open one.
  #resultFor(reader, name) {
    const placed = reader.done.has(name) ? this.#named(name) : null;
    if (!placed) return null;
    if (!this.#results.has(placed)) {
      // An action that reads its own result has none.
      this.#results.set(placed, null);
      const state = () => this.stateOf(placed);
      const compute = {
        Compose: () => ({
          status: 'Succeeded',
          outputs: resolveFlowValue(placed.action.inputs ?? null, state()),
          code: 'OK',
        }),
        InitializeVariable: () => Array.from(this.initializers(placed), ({ result }) => result),
        SetVariable: () => {
          const { name, value: input } = placed.action.inputs;
          const variable = this.variable(name);
          const value = resolveFlowValue(input, state());
          assertVariableValue(variable, value, name);
          return { type: variableType(variable.type), value };
        },
      }[placed.action.type];
      this.#results.set(placed, compute ? this.#aside(compute) : null);
    }
    return this.#results.get(placed);
  }
  // A variable keeps its initial value unless written. Follow a single assignment known to have succeeded outside a loop.
  #variableFor(reader, name) {
    const changes = this.#placed.filter(
      ({ key, name: writer, action }) =>
        CHANGES.has(action.type) &&
        !this.#never.has(key) &&
        !reader.unset.has(writer) &&
        sameName(String(action.inputs?.name), name),
    );
    if (changes.length) {
      const [writer] = changes;
      if (changes.length !== 1 || writer.action.type !== 'SetVariable' || writer.loops.length) return null;
      return this.#resultFor(reader, writer.name);
    }
    const { initializer, position } = this.variable(name);
    return this.#resultFor(reader, initializer)?.value[position];
  }
  // A Compose that never runs is skipped, and gives no outputs.
  #composeFor(reader, name) {
    const placed = this.#named(name);
    if (placed?.action.type !== 'Compose') return null;
    if (!this.#never.has(placed.key)) return this.#resultFor(reader, name);
    return { value: Object.assign(namesOnly(['code', 'error'], this.#read), { status: 'Skipped' }) };
  }
  #read = () => {
    this.#open = true;
    throw new DataError('Only the run knows this value.', 400, 'LocalFlowExpression');
  };
  /** What the run holds when a trigger condition is read. */
  triggerState() {
    return this.#state({ variables: {}, results: {}, items: [], flow: undefined });
  }
  /** The actions that run, as placedActions gives them. */
  get placed() {
    return this.#placed;
  }
  stateOf(placed) {
    if (!this.#states.has(placed)) this.#states.set(placed, this.#stateOf(placed));
    return this.#states.get(placed);
  }
  #stateOf(reader) {
    const { loops, unset } = reader,
      read = this.#read,
      orRead = (find) => (name) => {
        const known = find(name);
        return known ? known.value : read();
      },
      named = (type) => loops.filter((loop) => loop.type === type).map(({ name }) => name),
      flow = Object.defineProperty(
        namesOnly(['name', 'runId', 'displayName', 'environmentName', 'trigger'], read),
        'scopes',
        {
          value: this.#scopes,
        },
      );
    return this.#state({
      variables: namesOnly(
        this.#variables.filter(({ initializer }) => !unset.has(initializer)).map(({ name }) => name),
        orRead((name) => this.#variableFor(reader, name)),
      ),
      results: namesOnly(
        this.#actions.filter((name) => !unset.has(name)),
        orRead((name) => this.#composeFor(reader, name)),
      ),
      items: named('Foreach').map((name) => Object.defineProperty({ name }, 'value', { get: read })),
      indexes: namesOnly(named('Until'), read),
      flow,
    });
  }
  #state(known) {
    const open = namesOnly(['input', 'clock', 'ids', 'draws'], this.#read);
    return Object.defineProperties(open, {
      ...Object.getOwnPropertyDescriptors({ parameters: parametersOf(this.#definition, this.#read), ...known }),
    });
  }
  variable(name) {
    return this.#variables.find((variable) => variable.name === name);
  }
  /** Why `run` fails whenever it is called, or null when it works or only the run can tell. */
  failure(run) {
    this.#open = false;
    try {
      run();
      return null;
    } catch (error) {
      return this.#open ? null : error.message;
    }
  }
  /** What `run` answers, as { value }, or null when it fails or only the run can tell. */
  answer(run) {
    this.#open = false;
    try {
      const value = run();
      return this.#open ? null : { value };
    } catch {
      return null;
    }
  }
  // The action of this type whose outputs `value` reads at `path`, and nothing else, for the action `reader`. One in a branch that
  // the reader is not in may not have run.
  #resultOf(value, type, path, reader) {
    const read = outputPath(wholeExpression(value));
    if (read?.path.join('/') !== path) return null;
    const placed = this.#named(read.name);
    if (placed?.action.type !== type) return null;
    const isAround = reader.key.startsWith(placed.key.slice(0, -placed.name.length));
    return isAround || reader.done.has(placed.name) ? placed : null;
  }
  // The most rows that a List rows action answers, which a fixed $top limits, also with pagination.
  #mostRows(listed) {
    const { host, parameters } = listed.action.inputs ?? {};
    if (!isDataverseHost(host) || host.operationId !== 'ListRecords') return Infinity;
    const top = this.known(parameters?.$top ?? null, listed);
    return /^\d+$/.test(String(top)) ? Number(top) : Infinity;
  }
  /** How many items the list `value` of an action can have, as { min, max }. What is no list has none. */
  items(value, placed, depth = 0) {
    if (Array.isArray(value)) return exactly(value.length);
    const known = this.answer(() => resolveFlowValue(value, this.stateOf(placed)));
    if (known) return exactly(Array.isArray(known.value) ? known.value.length : 0);
    const node = wholeExpression(value);
    if (node?.kind === 'call' && node.name.toLowerCase() === 'createarray') return exactly(node.args.length);
    if (depth < MAX_DEPTH) {
      const composed = this.#resultOf(value, 'Compose', '', placed);
      if (composed) return this.items(composed.action.inputs, composed, depth + 1);
      const mapped = this.#resultOf(value, 'Select', 'body', placed);
      if (mapped) return this.items(mapped.action.inputs?.from, mapped, depth + 1);
      const kept = this.#resultOf(value, 'Query', 'body', placed);
      if (kept) return { ...this.items(kept.action.inputs?.from, kept, depth + 1), min: 0 };
      const listed = this.#resultOf(value, 'OpenApiConnection', 'body/value', placed);
      if (listed) return { min: 0, max: this.#mostRows(listed) };
    }
    return { min: 0, max: Infinity };
  }
  /** `value` with each expression in it that the definition decides in place of its text; what a Compose holds is read there. */
  known(value, placed, depth = 0) {
    if (Array.isArray(value)) return value.map((item) => this.known(item, placed, depth));
    if (value && typeof value === 'object' && !isExactNumeric(value))
      return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, this.known(item, placed, depth)]));
    if (!isExpression(value)) return value;
    const answer = this.answer(() => resolveFlowValue(value, this.stateOf(placed)));
    if (answer) return holdsExpression(answer.value) ? value : (answer.value ?? null);
    const composed = depth < MAX_COMPOSES ? this.#resultOf(value, 'Compose', '', placed) : null;
    return composed ? this.known(composed.action.inputs ?? null, composed, depth + 1) : value;
  }
  // Every part of an expression is evaluated, so one that fails by itself fails the whole of it.
  *#partFailures(node, state) {
    yield this.failure(() => evaluate(node, state));
    const parts = { call: node.args, property: [node.object, node.key] }[node.kind] ?? [];
    for (const part of parts) yield* this.#partFailures(part, state);
  }
  /** Why the expressions in `value` fail. */
  *valueFailures(value, state) {
    for (const text of valueStrings(value)) {
      yield this.failure(() => resolveFlowValue(text, state));
      for (const source of expressionSources(text)) {
        let node = null;
        yield this.failure(() => {
          node = parseFlowExpression(source.slice(1));
        });
        if (node) yield* this.#partFailures(node, state);
      }
    }
  }
}

const TAKEN = {
  If: (fixed, { key, name, action }, state) => {
    const met = fixed.answer(() =>
      controlValue(action, name, action.expression, evaluateCondition(action.expression, state)),
    );
    return met && (met.value ? `${key}/` : `${key}/else/`);
  },
  Switch: (fixed, { key, name, action }, state) => {
    const found = fixed.answer(() =>
      switchCase(action, controlValue(action, name, action.expression, resolveFlowValue(action.expression, state))),
    );
    return found && (found.value ? `${key}/case:${found.value[0]}/` : `${key}/default/`);
  },
  Foreach: (fixed, placed) => {
    const { min, max } = fixed.items(placed.action.foreach, placed);
    if (max === 0) return '';
    return min > 0 ? `${placed.key}/` : null;
  },
};
/** The branch selected by a control action, also for one known turn of a loop. Null leaves the choice to the run. */
export const branchOf = (fixed, placed, state) => TAKEN[placed.action.type](fixed, placed, state);

function branchesOf(fixed) {
  return new Map(
    fixed.placed
      .filter(({ action }) => Object.hasOwn(TAKEN, action.type))
      .map((placed) => [placed.key, judgedAction(placed.key, () => branchOf(fixed, placed, fixed.stateOf(placed)))])
      .filter(([, taken]) => taken !== null),
  );
}

/**
 * What the definition decides, as { fixed, branches }: the evaluation, and the branches that are taken: for the key of an If, a Switch
 * or a Foreach the key prefix of the actions that run, or '' when none of them does. An action that is not listed is open. What an
 * excluded branch would change or give can decide another condition, so this goes on until no further action is excluded.
 */
function decided(exported, steps = {}) {
  const actions = withDeclaredRunAfter(exported)?.actions;
  let never = new Set();
  for (;;) {
    const fixed = new FixedEvaluation(exported, steps, never);
    const branches = branchesOf(fixed);
    const runnable = runnableActions(actions, steps, branches);
    const excluded = new Set(fixed.placed.map(({ key }) => key).filter((key) => !runnable.has(key)));
    if (excluded.size <= never.size) return { fixed, branches };
    never = excluded;
  }
}
export const fixedEvaluation = (exported, steps) => decided(exported, steps).fixed;
export const fixedBranches = (exported, steps) => decided(exported, steps).branches;
