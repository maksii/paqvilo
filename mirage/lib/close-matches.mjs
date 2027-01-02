// Suggestions for a name that does not exist: which of the known names it was probably meant to be.

import { editDistance } from '../../lense/cli-contract.mjs';
import { closestPersonaKeys } from './persona-search.mjs';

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

/**
 * What to use instead of the unknown `name`: its close matches, then the `label` (a plural) there are. `close` is the
 * word for the matches.
 */
export function nameChoices(name, names, label, { close: heading = 'Close matches' } = {}) {
  const known = [...new Set(names)];
  if (!known.length) return `No ${label} are configured.`;
  const matches = closeMatches(name, known);
  const rest = known.length - MAX_LISTED;
  const listed = known.slice(0, MAX_LISTED).join(', ') + (rest > 0 ? ` and ${rest} more` : '');
  const close = matches.length ? `${heading}: ${matches.join(', ')}. ` : '';
  return `${close}Available ${label}: ${listed}.`;
}

/** The refusal of a startup profile (`--profile`) the selected site does not define, with the ones it does. */
export const unknownProfile = (name, profiles, hint = '') =>
  new Error(
    `Unknown Mirage startup profile ${JSON.stringify(name)}. ${nameChoices(name, Object.keys(profiles ?? {}), 'startup profiles')}${hint}`,
  );

/** The refusal of a site the catalogue does not configure for Mirage, with the ones it does. */
export const unknownSite = (name, sites) =>
  new Error(`Unknown Mirage configuration '${name}'. ${nameChoices(name, Object.keys(sites ?? {}), 'sites')}`);

/** The refusal of a portal `id` that the project does not configure, with the ones it does. */
export const unknownPortal = (project, id) =>
  new Error(
    `Portal '${id}' is not configured in ${project.configFile}. ${nameChoices(
      id,
      project.portals.map((portal) => portal.id),
      'portals',
    )}`,
  );

/** The persona keys to use instead of the unknown `key`, of `personas`: the closest first, and never hundreds. */
export const personaChoices = (key, personas) =>
  nameChoices(key, closestPersonaKeys(key, personas, personas.length), 'personas', { close: 'Closest keys' });

/**
 * The end of the refusal of an unknown key: the keys that are accepted there. Of a list too long to print, give the
 * unknown `name` and `listedAt`, which says where all of them are: then only the nearest keys are named.
 */
export function expectedKeys(keys, { name, listedAt } = {}) {
  const known = [...keys];
  if (listedAt) {
    const matches = closeMatches(name, known);
    const close = matches.length ? `; close matches: ${matches.join(', ')}` : '';
    return `${close}. ${listedAt}`;
  }
  return known.length ? `; expected ${known.join(', ')}` : '; expected no keys';
}
