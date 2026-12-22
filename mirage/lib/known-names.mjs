// One error for a setting that names a rule or operation the runtime does not have.
import { closeMatches } from './close-matches.mjs';

/** Refuses the first key of `entries` that `known()` does not list. `at` says who set the entries and in which setting. */
export function assertKnownNames(entries, { at, kind, known, error }) {
  const keys = Object.keys(entries ?? {});
  if (!keys.length) return;
  const names = known();
  const unknown = keys.find((key) => !names.includes(key));
  if (unknown === undefined) return;
  const matches = closeMatches(unknown, names);
  const hint = matches.length ? ` Close matches: ${matches.join(', ')}.` : '';
  throw error(`${at} names an unknown ${kind} '${unknown}'.${hint}`, 404);
}
