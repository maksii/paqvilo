// Which actions of a flow can run. What only a failure reaches, a runAfter without Succeeded for example, is the error handling of
// the flow. What a fixed condition excludes, or stands after a Terminate, never runs.
import { actionBranches } from './flow-runtime.mjs';

const MAX_DEPTH = 16;
const FAILED = ['Failed', 'TimedOut'];
const isObject = (value) => Boolean(value) && typeof value === 'object';
const mockedFailure = (step) => step?.mode === 'mock' && FAILED.includes(step.status);

/** Collects the keys of the actions that run. With `failing` each action can also end in a failure that nobody configured. */
class Reach {
  reached = new Set();
  #steps;
  #fixed;
  #failing;
  #ending;
  /** `ending` are the types of the actions after which nothing counts any more. */
  constructor(steps, { fixed = new Map(), failing = false, ending = ['Terminate'] }) {
    this.#steps = steps;
    this.#fixed = fixed;
    this.#failing = failing;
    this.#ending = ending;
  }
  // The statuses that an action which starts can end with. A mock ends as it is told; a group also fails when a mock in it does. A
  // Terminate ends the run, so neither it nor a group that surely meets one lets anything start after it.
  #endingsOf(key, action, depth) {
    const step = this.#steps[key];
    if (step?.mode === 'disabled') return ['Skipped'];
    if (step?.mode === 'mock') return [step.status ?? 'Succeeded'];
    if (this.#ending.includes(action.type)) return [];
    const ends = this.#inside(key, action, depth);
    const fails =
      this.#failing ||
      Object.entries(this.#steps).some(([inner, choice]) => inner.startsWith(key + '/') && mockedFailure(choice));
    return [...(ends ? ['Succeeded'] : []), ...(fails ? FAILED : [])];
  }
  // Whether the actions inside an action can come to an end without a Terminate.
  #inside(key, action, depth) {
    const branches = actionBranches(action, key);
    if (this.#fixed.has(key)) {
      const taken = branches.find(([, prefix]) => prefix === this.#fixed.get(key));
      return !taken || this.walk(...taken, depth + 1);
    }
    const ends = branches.map(([map, prefix]) => this.walk(map, prefix, depth + 1));
    // Without a fixed value each branch can be the one that runs, and a list can be empty.
    if (action.type === 'Foreach') return true;
    if (action.type === 'If') return ends[0] || ends[1];
    return action.type === 'Switch' ? ends.slice(2).some(Boolean) : ends.every(Boolean);
  }
  /** Follows the actions of `map`; answers whether all of them can settle. */
  walk(map, prefix = '', depth = 0) {
    if (!isObject(map) || depth > MAX_DEPTH) return true;
    const statuses = new Map();
    const statusesOf = (name) => {
      if (statuses.has(name)) return statuses.get(name);
      // A cycle of runAfter is an error of its own.
      statuses.set(name, ['Succeeded', 'Skipped']);
      // When a dependency can end in two ways, each of them counts.
      const waits = Object.entries(map[name]?.runAfter ?? {}).map(([dependency, accepted]) => {
        const possible = Object.hasOwn(map, dependency) ? statusesOf(dependency) : ['Succeeded'];
        const met = possible.filter((status) => Array.isArray(accepted) && accepted.includes(status));
        return { starts: met.length > 0, skips: met.length < possible.length, never: !possible.length };
      });
      const key = prefix + name;
      const starts = waits.every((wait) => wait.starts);
      if (starts) this.reached.add(key);
      const endings = starts && isObject(map[name]) ? this.#endingsOf(key, map[name], depth) : [];
      const skips = waits.some((wait) => wait.skips) && !waits.some((wait) => wait.never);
      statuses.set(name, [...new Set([...endings, ...(skips ? ['Skipped'] : [])])]);
      return statuses.get(name);
    };
    return Object.keys(map)
      .map(statusesOf)
      .every((endings) => endings.length > 0);
  }
}

function reachOf(map, steps, options) {
  const reach = new Reach(steps, options);
  reach.walk(map);
  return reach.reached;
}

/**
 * The keys of the actions of `map`, at every depth, that can run while every action succeeds. `steps` are the action choices: a
 * failure that one of them mocks counts as it is configured. `fixed` are the branches that the definition decides (fixedBranches).
 */
export const happyPathActions = (map, steps = {}, fixed = new Map()) => reachOf(map, steps, { fixed });

/** The same with the actions that only a failure reaches. What is missing here never runs. */
export const runnableActions = (map, steps = {}, fixed = new Map()) => reachOf(map, steps, { fixed, failing: true });

/** The actions of the normal path that start before a Response has surely answered, with the Response itself. */
export const actionsUntilAnswer = (map, steps = {}, fixed = new Map()) =>
  reachOf(map, steps, { fixed, ending: ['Terminate', 'Response'] });

/** Whether the flow can end without a Response while every action succeeds: no branch gives one, or a Terminate can come first. */
export function endsWithoutAnswer(map, steps = {}, fixed = new Map()) {
  const reach = new Reach(steps, { fixed, ending: ['Terminate', 'Response'] });
  const settles = reach.walk(map);
  const live = (actions, prefix, depth) =>
    Object.entries(isObject(actions) && depth <= MAX_DEPTH ? actions : {}).some(([name, action]) => {
      const key = prefix + name;
      if (!isObject(action) || !reach.reached.has(key) || steps[key]?.mode === 'mock') return false;
      if (action.type === 'Terminate') return steps[key]?.mode !== 'disabled';
      return actionBranches(action, key).some(([children, inner]) => live(children, inner, depth + 1));
    });
  return settles || live(map, '', 0);
}

/** Whether the flow cannot end without a Terminate while every action succeeds. */
export const endsByTerminate = (map, steps = {}, fixed = new Map()) => !new Reach(steps, { fixed }).walk(map);

// The names of `map` that `name` runs after, directly or not.
function namesBefore(map, name) {
  const before = new Set();
  const follow = (current) => {
    for (const dependency of Object.keys(map[current]?.runAfter ?? {}))
      if (Object.hasOwn(map, dependency) && !before.has(dependency)) {
        before.add(dependency);
        follow(dependency);
      }
  };
  follow(name);
  return before;
}

// The keys of `reached` that are one of the actions `names`, or inside one.
const reachedWithin = (reached, names, isIn) =>
  [...names].flatMap((name) => [...reached].filter((key) => isIn(name)(key)));

/**
 * The actions among `reached` whose failure keeps one of the actions `answers` (keys) from running: what it runs after, with all that
 * is inside, the groups around it, what those run after, and itself. A failure beside an answer, or after it, does not change it.
 */
export function actionsBefore(map, answers, reached, prefix = '', depth = 0) {
  const path = new Set();
  if (!isObject(map) || depth > MAX_DEPTH) return path;
  const isIn = (name) => (key) => key === prefix + name || key.startsWith(`${prefix}${name}/`);
  for (const [name, action] of Object.entries(map)) {
    if (!isObject(action) || !answers.some(isIn(name))) continue;
    path.add(prefix + name);
    for (const key of reachedWithin(reached, namesBefore(map, name), isIn)) path.add(key);
    for (const [children, inner] of actionBranches(action, prefix + name))
      for (const key of actionsBefore(children, answers, reached, inner, depth + 1)) path.add(key);
  }
  return path;
}
