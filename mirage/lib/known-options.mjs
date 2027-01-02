// The one check of an options object at a public function: a misspelt name is refused instead of being ignored.
import { closeMatches } from './close-matches.mjs';

/** Options of `runAcceptance` flows and `observeContext` that were removed, with the sentence that refuses each. */
export const REMOVED_ACCEPTANCE_OPTIONS = {
  allowQuickViewReloads:
    'remove allowQuickViewReloads, because a quick view that a page script changes while it loads now passes by default, as on a hosted page.',
};

/**
 * Refuses every key of `options` that `allowed` (an array or a Set of names) does not list, with a TypeError naming
 * the call, the unknown name, the nearest accepted name and all accepted names. Call it first in the function, before
 * anything is read, written or started. Returns `options`; `undefined` passes, because the argument is optional.
 *
 * Only the names are shown, never a value: an option can hold a token. Symbol keys pass, so toolkit modules hand each
 * other private options under a symbol instead of a documented-looking name. A name of `removed` is refused with its
 * own sentence.
 */
export function assertKnownOptions(call, options, allowed, removed = {}) {
  if (options === undefined) return options;
  if (options === null || typeof options !== 'object' || Array.isArray(options))
    throw new TypeError(`${call} takes an options object.`);
  const names = [...allowed];
  // Filters may also be the parsed query of an address.
  const given = options instanceof URLSearchParams ? [...new Set(options.keys())] : Object.keys(options);
  const gone = given.find((key) => Object.hasOwn(removed, key));
  if (gone !== undefined) throw new TypeError(`${call}: ${removed[gone]}`);
  const unknown = given.filter((key) => !names.includes(key));
  if (!unknown.length) return options;
  const described = unknown.map((key) => {
    const [nearest] = closeMatches(key, names);
    return nearest === undefined ? `'${key}'` : `'${key}' (did you mean '${nearest}'?)`;
  });
  const accepted = names.length ? `It accepts: ${names.join(', ')}.` : 'It accepts no options.';
  throw new TypeError(`${call} does not know the option ${described.join(', ')}. ${accepted}`);
}
