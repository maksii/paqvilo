// A registered plug-in step can be named by what it is registered for, `<plug-in type>/<message>/<table>`, wherever a
// project may give its GUID: a GUID says nothing to a reader. The table is `none` for a step without one. Letter case
// does not matter.
import { isDeepStrictEqual } from 'node:util';

const PREFIX = 'plugin-step:';
const NAME = /^[^\s/]+\/[^\s/]+\/[^\s/]+$/;

export const isStepName = (text) => typeof text === 'string' && NAME.test(text);
/** Whether an operation key names a step by type, message and table. */
export const isNamedKey = (key) => key.startsWith(PREFIX) && isStepName(key.slice(PREFIX.length));

/** The name of a registered step, or null for a step that has none (a web hook, or a type that the sources lack). */
export function stepNameOf({ typeName, message, entity }) {
  const type = String(typeName ?? '')
    .split(',', 1)[0]
    .trim();
  const name = `${type}/${message ?? ''}/${entity || 'none'}`;
  return isStepName(name) ? name : null;
}

/** The registered steps that `name` means. */
export function stepsNamed(name, steps) {
  const wanted = name.toLowerCase();
  return steps.filter((step) => stepNameOf(step)?.toLowerCase() === wanted);
}

/** Why `name` cannot be used when it means these several steps. */
const ambiguousStepName = (name, steps) =>
  `The name '${name}' means ${steps.length} registered plug-in steps: ` +
  steps.map(({ id, name: label, stage }) => `${id} (${label ?? 'no name'}, stage ${stage ?? 'unknown'})`).join(', ') +
  '. Name the one you mean by its id.';

/** The id of the step that `name` means, null when none has it. `fail(message, status)` builds the error for several. */
export function stepIdOf(name, steps, fail) {
  const found = stepsNamed(name, steps);
  if (found.length > 1) throw fail(ambiguousStepName(name, found), 409);
  return found[0]?.id ?? null;
}

/**
 * `entries`, a map of operation keys, with each step name replaced by the key of its step. A name without a step stays,
 * so that the checks of unknown keys report it. `refuse(key, message)` gets a name of several steps and two different
 * entries for one step; without it such a name is left out.
 */
export function withStepKeys(entries, steps, refuse = () => {}) {
  if (!entries || !Object.keys(entries).some((key) => isNamedKey(key))) return entries;
  const resolved = Object.fromEntries(Object.entries(entries).filter(([key]) => !isNamedKey(key)));
  for (const [key, value] of Object.entries(entries)) {
    if (!isNamedKey(key)) continue;
    const found = stepsNamed(key.slice(PREFIX.length), steps);
    if (found.length > 1) {
      refuse(key, ambiguousStepName(key, found));
      continue;
    }
    const target = found.length ? PREFIX + found[0].id : key;
    if (Object.hasOwn(resolved, target) && !isDeepStrictEqual(resolved[target], value))
      refuse(key, `'${key}' and '${target}' are the same plug-in step with different settings. Keep one of them.`);
    else resolved[target] = value;
  }
  return resolved;
}

/** The same, refusing with `error(message, status)`; `at` names the setting. */
export const checkedStepKeys = (entries, steps, { at, error }) =>
  withStepKeys(entries, steps, (_key, message) => {
    throw error(`${at}: ${message}`, 409);
  });
