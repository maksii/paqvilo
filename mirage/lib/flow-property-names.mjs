// How a workflow expression finds a property of an object by its name, and the error texts when it cannot, as recorded from
// hosted flows on 2026-12-22: letter case does not matter, with and without "?"; the exact spelling wins, else the first key of
// the object that matches. contains, setProperty, addProperty, removeProperty and sort (recorded 2026-12-23) find their key the
// same way; union, intersection and equals compare names with their case (flow-runtime.mjs, flow-collection-functions.mjs).
import { DataError } from './data-error.mjs';
import { isExactNumeric, stringifyExactJson } from './exact-numeric.mjs';

const isObject = (value) =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value) && !isExactNumeric(value);

// One character for one, as recorded: É is é, σ is ς and the Kelvin sign is k, but ß is not ss and ı is not I.
const foldedCharacter = (character) => {
  if (character === 'ı') return character;
  const upper = character.toUpperCase();
  return (upper.length === character.length ? upper : character).toLowerCase();
};
const folded = (name) =>
  /^[\x20-\x7e]*$/.test(name) ? name.toLowerCase() : Array.from(name, foldedCharacter).join('');

/** Whether two names differ at most in letter case. */
export const sameName = (a, b) => a === b || (a.length === b.length && folded(a) === folded(b));

/** The key of `object` that `name` stands for, or undefined. Only an object has keys that match in another letter case. */
export function propertyKey(object, name) {
  if (object == null) return undefined;
  if (Object.hasOwn(object, name)) return name;
  if (typeof name !== 'string' || !isObject(object)) return undefined;
  const wanted = folded(name);
  return Object.keys(object).find((key) => key.length === name.length && folded(key) === wanted);
}

const failure = (message) => new DataError(message, 400, 'LocalFlowExpression');
// JSON as these texts quote it.
const quotedJson = (value) => stringifyExactJson(value, 2).replaceAll('\n', '\r\n');

/** A property that `object` does not have, read without "?"; `expression` is the whole expression that reads it. */
export const missingPropertyFailure = (expression, name, object) =>
  isObject(object)
    ? failure(
        `The template language expression '${expression}' cannot be evaluated because property '${name}' doesn't exist, available properties are '${Object.keys(object).join(', ')}'. Please see https://aka.ms/logicexpressions for usage details.`,
      )
    : failure('Flow expression property is absent.');

/** addProperty() of a property that the object has. `sealed` is the message of a run that keeps values secret. */
export function knownPropertyFailure(name, object) {
  const message = (value) =>
    `The template language function 'addProperty' expects the property to not exist in the object. Unable to add property '${name}' to '${value}' as it already exists.`;
  return Object.assign(failure(message(quotedJson(object))), { sealed: message('(hidden)') });
}

/** The failure of a Select whose map, or of a Filter array whose condition, could not be evaluated for an item, with the
 * `reason` of the expression. Both have this text (recorded 2026-12-22 and 2026-12-23). */
export const itemFailure = (action, select, reason) =>
  new DataError(
    `The execution of template action '${action}' failed: The evaluation of 'query' action 'where' expression '${typeof select === 'string' ? select : quotedJson(select)}' failed: '${reason}'.`,
    400,
    'InvalidTemplate',
  );
