// Suggestions for a name that does not exist: which of the known names it was probably meant to be.

import { editDistance } from '../tool-registry.mjs';

const MAX_NAME = 200;

/** Up to three of `names` that differ from `name` in at most a third of its characters (at least two), nearest first. */
export function closeMatches(name, names) {
  const fold = (value) => String(value).slice(0, MAX_NAME).toLowerCase();
  const wanted = fold(name);
  const limit = Math.max(2, Math.floor(wanted.length / 3));
  return [...names]
    .map((candidate) => ({ candidate, edits: editDistance(wanted, fold(candidate)) }))
    .filter(({ edits }) => edits <= limit)
    .sort((a, b) => a.edits - b.edits)
    .slice(0, 3)
    .map(({ candidate }) => candidate);
}

const MAX_LISTED = 20;

/** What to use instead of the unknown `name`: its close matches, then the `label` (a plural) there are. */
export function nameChoices(name, names, label) {
  const known = [...new Set(names)];
  if (!known.length) return `No ${label} are configured.`;
  const matches = closeMatches(name, known);
  const rest = known.length - MAX_LISTED;
  const listed = known.slice(0, MAX_LISTED).join(', ') + (rest > 0 ? ` and ${rest} more` : '');
  const close = matches.length ? `Close matches: ${matches.join(', ')}. ` : '';
  return `${close}Available ${label}: ${listed}.`;
}
