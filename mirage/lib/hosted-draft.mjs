// The differences between a deployment profile and the hosted site as a draft: a corrections file that gives a local run
// the values of the hosted site. Nothing reads the draft until a person names it in the setting mirage.corrections. It
// holds no secret, and an entry that somebody edited stays as it is when the draft is made again.
import { isDeepStrictEqual } from 'node:util';
import YAML from '../../lense/yaml-lazy.mjs';
import { printable } from '../../lense/printable.mjs';
import { isRoleField, sha256 } from './corrections.mjs';
import { VARIABLE_TYPES } from './corrections-targets.mjs';
import { extendedProfiles } from './deployment-profiles.mjs';
import { UNCLASSIFIED } from './harmless-values.mjs';
import {
  hostedRowName,
  isDifference,
  isExportedOnly,
  isNotShown,
  localName,
  plainName,
  rowTitle,
} from './hosted-comparison.mjs';
import { FLAG_FIELDS } from './hosted-configuration.mjs';
import { DEFAULT_FIELDS, slug } from './profile-suggestions.mjs';
import { replacementSteps } from './text-difference.mjs';

const VARIABLE_KIND = 'environmentvariable';
const MAX_LITERAL = 80;
const MAX_SLUG = 60;

/** What the entry expects to find now: the value itself, or the hash of a long one. */
function expected({ kind, localText }) {
  // A variable without a value differs from one with an empty value.
  if (localText === null) return kind === VARIABLE_KIND ? null : '';
  // The word any would accept every value.
  const isShort = localText.length <= MAX_LITERAL && !localText.includes('\n') && localText !== 'any';
  return isShort ? localText : { sha256: sha256(localText) };
}

const hiddenWhy = ({ unclassified }) => (unclassified ? UNCLASSIFIED : 'secret');

/** Why nobody would take an entry for this row, or null. */
function needless(row) {
  if (row.whitespace) return 'only white space at the end of lines differs';
  if (isNotShown(row)) return 'no visible effect: the content page of this page decides what shows';
  if (row.twice) return `twice on the hosted site: ${row.twice.join(' and ')}; one of them has to go there`;
  return row.binding ? 'the value comes from an environment variable on one side only' : null;
}

/**
 * The changes of an entry for this row, or `{ left }`: why no entry can stand for it. `drafted` names the new records that
 * the draft creates, by ID.
 */
function changeOf(row, drafted) {
  const { kind, field, result, hostedText } = row;
  const why = row.plan ? null : needless(row);
  if (why) return { left: why };
  if (field === null && result === 'local-only')
    return { target: row.target, active: false, says: 'The hosted site has no such record.' };
  if (field === null) return createdRecord(row, drafted);
  if (row.secret) return { left: hiddenWhy(row) };
  if (row.roles) return roleChange(row, row.target);
  if (row.links?.why) return { left: row.links.why };
  const target = row.target;
  if (field === 'statecode')
    return {
      target,
      active: hostedText === 'active',
      says: `The record is ${hostedText} on the hosted site and ${row.localText} here.`,
    };
  if (kind === VARIABLE_KIND && !row.defined) return declaredVariable(row, target);
  if (hostedText === null && (kind === VARIABLE_KIND || !DEFAULT_FIELDS.has(kind)))
    return { left: 'the hosted site has no value, and a correction cannot remove this one' };
  return changedValue(row, target);
}

/** The smallest change that gives the hosted value: the lines that differ, else the whole. */
function changedValue(row, target) {
  const { kind, field, hostedText } = row;
  const needs = row.links?.missing ?? [];
  const place = { target, needs, ...(DEFAULT_FIELDS.get(kind) === field ? {} : { field }) };
  const replace = row.difference ? replacementSteps(row.localText, hostedText) : null;
  if (replace) return { ...place, replace, says: 'The hosted site has other lines.' };
  return {
    ...place,
    expect: expected(row),
    set: FLAG_FIELDS.has(field) ? hostedText === 'true' : (hostedText ?? ''),
    says:
      (hostedText === null ? 'The hosted site has no value here.' : 'The hosted site has another value.') +
      (needs.length ? ' It needs the entry that creates the linked record.' : ''),
  };
}

/** A variable that no Solution here defines can be declared, unless the profile gives it another value. */
function declaredVariable({ localText, hostedText, type }, target) {
  const word = Object.keys(VARIABLE_TYPES).find((name) => VARIABLE_TYPES[name] === Number(type));
  if (localText !== null || hostedText === null || !word)
    return {
      left: 'no Solution here defines the variable, and the profile gives it a value that is not the hosted one',
    };
  return {
    target,
    create: { type: word, value: hostedText },
    says: 'The hosted environment defines this variable, and no Solution or profile here does.',
  };
}

function roleChange({ field, roles: { change, names, members, areNew } }, target) {
  if (!members) return { left: `the export has no web role for ${names}` };
  const says = change === 'include' ? 'The hosted site also assigns' : 'The hosted site does not assign';
  const needs = areNew ? members : [];
  const more = areNew ? ' It needs the entries that create them.' : '';
  return { target, field, [change]: members, says: `${says} ${names}.${more}`, needs };
}

/** An entry that creates a record which only the hosted site has (hosted-only-records.mjs). */
function createdRecord({ kind, recordId, target, plan, grants }, drafted) {
  if (plan.why) return { left: plan.why };
  const names = plan.needs.filter((id) => drafted.has(id)).map((id) => hostedRowName(drafted.get(id)));
  const says = [
    'Only the hosted site has this record.',
    ...(grants ? [`It gives ${grants}.`] : []),
    ...(names.length ? [`It needs the entries for ${names.join(', ')}.`] : []),
    ...(kind === 'webfile' ? ['Its content is not in this file: run capture-web-files once this file is named.'] : []),
  ];
  return { target, create: { id: recordId, ...plan.fields }, says: says.join(' '), needs: plan.needs };
}

// The ID of an entry ends with what the entry is about: parts of the hashes of its profile, its environment and its place.
const GENERATED_ID = /^hosted-.*-([\da-f]{4})([\da-f]{4})([\da-f]{8})$/;
const hashPart = (length, ...texts) => sha256(texts.join('\0').toLowerCase()).slice(0, length);
const profileHash = (name) => hashPart(4, name ?? '');
const profilePart = ({ profile }) => profileHash(plainName(profile));
const environmentPart = ({ environment }) => hashPart(4, environment);
const ENTRY_ROLES = [{ change: 'include' }, { change: 'include', areNew: true }, { change: 'exclude' }];

/** A record that the hosted site lacks is switched off here, as one that is inactive there. */
const changedField = ({ field, result }) => field ?? (result === 'local-only' ? 'statecode' : null);
/** The record and field that an entry for this row is about, and whether it adds or removes web roles. */
const placePart = (row) =>
  hashPart(
    8,
    row.kind,
    row.recordId ?? row.key,
    String(changedField(row)),
    ...(row.roles ? [row.roles.change, ...(row.roles.areNew ? ['new'] : [])] : []),
  );

/** The same ID for the same profile, environment, record and field in every draft, whatever else differs. */
function stableId(result, row) {
  const words = slug(`hosted-${plainName(result.profile) ?? 'export'}-${hostedRowName(row)}`).slice(0, MAX_SLUG);
  return `${words}-${profilePart(result)}${environmentPart(result)}${placePart(row)}`;
}

/** What the rows of one field say of each entry that it can have, as [place, { says: 'differs' or 'equal', row }]. */
function fieldPlaces(rows) {
  const differing = rows.filter(isDifference);
  const places = differing.map((row) => [placePart(row), { says: 'differs', row }]);
  // What could not be read can still differ.
  if (rows.some(({ result }) => result === 'not-readable')) return places;
  const [row] = rows;
  for (const roles of isRoleField(row.field) ? ENTRY_ROLES : [undefined])
    if (!differing.some((item) => item.roles?.change === roles?.change))
      places.push([placePart({ ...row, roles }), { says: 'equal', row }]);
  return places;
}

/** The places that the rows of one record speak about. A record that both sides have needs no entry that creates it. */
function recordPlaces(rows) {
  const places = [...Map.groupBy(rows, changedField).values()].flatMap(fieldPlaces);
  if (!rows.some(({ field, result }) => field !== null && result !== 'not-readable')) return places;
  const [row] = rows;
  const { kind, recordId } = row;
  const ids = new Set([recordId, ...rows.map(({ hosted }) => hosted?.id)].filter(Boolean));
  return [...places, ...[...ids].map((id) => [placePart({ kind, recordId: id, field: null }), { says: 'equal', row }])];
}

/**
 * What a run says of each entry that a draft of this profile and environment can hold, by its place: `{ says, row }`. It
 * says nothing of a record or field that it did not compare or could not read.
 */
function comparedPlaces({ rows: all }) {
  const records = Map.groupBy(all, ({ kind, recordId, key }) => [kind, recordId ?? key].join('\0'));
  return new Map([...records.values()].flatMap(recordPlaces));
}

/** The parts of a generated ID, or null: `about` is all that it says. */
function partsOfId(id) {
  const [, profile, environment, place] = GENERATED_ID.exec(id) ?? [];
  return place ? { id, profile, environment, place, about: profile + environment + place } : null;
}

const TELLS_NOT_APART = 'a correction names a profile and no environment';
const invalid = (message) => Object.assign(new Error(message), { code: 'invalid_argument' });

/** Refuses a draft with entries of one profile for several environments: each would also change the run for the others. */
function assertOneEnvironment(results, ids) {
  for (const own of Map.groupBy(results, ({ profile }) => profile).values())
    if (own.length > 1)
      throw invalid(
        `No draft: ${own.map(({ environment }) => environment).join(' and ')} are all compared with ${localName(own[0].profile)}, and ${TELLS_NOT_APART}. Draft one of them with --env.`,
      );
  for (const result of results) {
    const other = ids
      .map(partsOfId)
      .find((parts) => parts?.profile === profilePart(result) && parts.environment !== environmentPart(result));
    if (other)
      throw invalid(
        `No draft: the file has the entry ${other.id} for ${localName(result.profile)} and another environment than ${result.environment}, and ${TELLS_NOT_APART}. Name another file, and use only one of them.`,
      );
  }
}

/** Refuses a profile file of the export that a corrections file cannot name: with profiles in the catalogue, only those. */
function assertNameable(results, profileConfig) {
  const unknown = results.find(({ profile }) => isExportedOnly(profile));
  if (unknown && Object.keys(profileConfig.profiles).length)
    throw invalid(
      `No draft: ${localName(unknown.profile)} is a profile file of the export that deploymentProfiles does not name, so no correction can name it, and one without a profile would change every start. Add it to deploymentProfiles.profiles.`,
    );
}

/**
 * The entries for one compared profile: `entries` ({ entry, access, result, place, row }), and `left`: the differences that no entry states
 * ({ name, why }), with `secret` for those that a person fills in from their own vault and `unclassified` for those whose
 * value is hidden because nothing proves it harmless.
 */
function draftEntries(result, { evidence }) {
  const { profile, environment, rows, capture } = result;
  const entries = [];
  const left = [];
  const local = localName(profile);
  const open = rows.filter((item) => isDifference(item) && !item.correction);
  const drafted = new Map(open.filter(({ plan }) => plan && !plan.why).map((row) => [row.recordId, row]));
  for (const row of open) {
    const { left: why, says, target, needs = [], ...change } = changeOf(row, drafted);
    if (why) {
      left.push({ name: rowTitle(row), why, secret: why === 'secret', unclassified: why === UNCLASSIFIED });
      continue;
    }
    const { access, unrepaired } = row;
    const replaces = unrepaired ? ` Delete the correction ${unrepaired.id} when this one is kept.` : '';
    entries.push({
      result,
      row,
      place: placePart(row),
      access,
      name: hostedRowName(row),
      creates: row.plan ? row.recordId : null,
      needs,
      entry: {
        id: stableId(result, row),
        purpose: 'matches-live',
        ...(profile === null ? {} : { profiles: [plainName(profile)] }),
        reason: `Generated, not reviewed. ${hostedRowName(row)}: ${says}${replaces} Compared: ${local} and the hosted environment ${environment}.`,
        evidence: `${evidence}, captured ${capture.capturedAt}`,
        ...(access ? { changesAccess: true } : {}),
        target,
        ...change,
      },
    });
  }
  return { entries: inOrder(entries), left };
}

const CHANGES = ['target', 'field', 'expect', 'set', 'replace', 'include', 'exclude', 'active', 'create'];
/** What an entry changes, as the file has it: without its texts and its profiles. */
const changeIn = (entry) => {
  const stated = YAML.parse(YAML.stringify(entry));
  return Object.fromEntries([...CHANGES, 'changesAccess'].map((key) => [key, stated[key] ?? null]));
};
const isSameChange = (a, b) => isDeepStrictEqual(changeIn(a), changeIn(b));

/** Whether an entry for the profile `name` (null: every one) also applies with the profile `other`. */
const appliesTo = (name, other, profileConfig) =>
  other !== name && (name === null || extendedProfiles(profileConfig, other).includes(name));

/** The value that an entry for this row finds here; a record that the hosted site lacks is active. */
const localValue = ({ field, localText }) => (field === null ? 'active' : (localText ?? ''));

/**
 * Why an entry would be wrong with the profile of another compared pair that it also applies to, or null. `seen` is what
 * that run says of the same place (comparedPlaces), `own` its entry for it; undefined when the run does not tell.
 */
function harmIn({ entry, row }, { completeKinds, rows }, seen, own) {
  if (seen?.says === 'differs') {
    if (seen.row.correction) return `has the correction ${seen.row.correction} for this`;
    return own && isSameChange(own.entry, entry) ? null : 'needs another value';
  }
  if (seen) {
    const isFound = Object.hasOwn(entry, 'set') || Object.hasOwn(entry, 'active');
    // An entry does nothing where it does not find the value that it expects.
    const isIdle = isFound && seen.row.localText !== undefined && localValue(seen.row) !== localValue(row);
    return isIdle ? null : 'has what its hosted site has without it';
  }
  const unread = rows.some(({ kind, recordId, result }) => {
    return result === 'not-readable' && kind === row.kind && recordId === row.recordId;
  });
  if (!entry.create || unread || !completeKinds.includes(row.kind)) return undefined;
  return 'has a hosted site without this record';
}

/**
 * `conflict(item, entries)`: why a drafted entry cannot stand in the file beside those of it (`drafted`) and the `entries`
 * that are taken already, or null. An entry for a profile also applies to the profiles that extend it, and two entries
 * that change one field for one profile are refused. `isMade(item, entries)` says whether another entry has its place, and
 * `uncheckedFor(item)` names the profiles that the entry applies to and that this run did not compare for it.
 */
function profileConflicts(drafts, { results, profileConfig, drafted }) {
  const generated = drafts.flatMap(({ entries }) => entries);
  const placesOf = new Map(results.map((result) => [result, comparedPlaces(result)]));
  const nameOf = ({ profile }) => plainName(profile);
  const names = [...new Set([...Object.keys(profileConfig.profiles), ...results.map(nameOf)])].filter(Boolean);
  const isRelated = (a, b) => appliesTo(a, b, profileConfig) || appliesTo(b, a, profileConfig);
  const inFile = ({ place: wanted, result }) => {
    const related = new Set([null, ...names].filter((name) => isRelated(nameOf(result), name)).map(profileHash));
    return drafted.find(({ place, profile }) => place === wanted && related.has(profile));
  };
  const taken = ({ place, result }, entries) =>
    entries.find((other) => other.place === place && isRelated(nameOf(other.result), nameOf(result)));
  /** The harm in each profile that the entry also applies to, as [name, harm]. */
  const harms = (item) =>
    names
      .filter((name) => appliesTo(nameOf(item.result), name, profileConfig))
      .map((name) => {
        const result = results.find((other) => nameOf(other) === name);
        const own = generated.find((other) => other.result === result && other.place === item.place);
        return [name, result && harmIn(item, result, placesOf.get(result).get(item.place), own)];
      });
  return {
    isMade: (item, entries) => Boolean(inFile(item) ?? taken(item, entries)),
    uncheckedFor: (item) =>
      harms(item)
        .filter(([, harm]) => harm === undefined)
        .map(([name]) => name),
    conflict(item, entries) {
      const local = localName(item.result.profile);
      const held = inFile(item);
      if (held) return `the entry ${held.id} of this file changes it already, also for ${local}`;
      const above = taken(item, entries);
      if (above) return `the entry ${above.entry.id} also applies to ${local}`;
      const [name, harm] = harms(item).find(([, found]) => found) ?? [];
      return harm
        ? `an entry for ${local} also applies to ${name}, which ${harm}; give the value in the profile files`
        : null;
    },
  };
}

/**
 * The drafted entries that the file does not have and can hold (profileConflicts), each with `alsoFor`, the profiles that
 * it applies to unchecked, and `left` with the reason for the others.
 */
function fittingEntries(drafts, given) {
  const { profileConfig, drafted } = given;
  const { conflict, isMade, uncheckedFor } = profileConflicts(drafts, given);
  const kept = new Set(drafted.map(({ about }) => about));
  const entries = [];
  const left = [];
  // A profile goes before those that extend it, as its entry can be theirs too.
  const depth = ({ profile }) => (profile === null ? -1 : extendedProfiles(profileConfig, profile).length);
  for (const draft of drafts.toSorted((a, b) => depth(a.result) - depth(b.result))) {
    const lost = new Set();
    // A new record stands before the entries that name it.
    for (const item of draft.entries.filter(({ entry }) => !kept.has(partsOfId(entry.id).about))) {
      const isBroken = item.needs.some((id) => lost.has(id));
      const why = isBroken ? 'it names a new record whose entry is left out' : conflict(item, entries);
      if (!why) {
        entries.push({ ...item, alsoFor: uncheckedFor(item) });
        continue;
      }
      left.push({ name: rowTitle(item.row), why, secret: false, unclassified: false });
      if (item.creates && !isMade(item, entries)) lost.add(item.creates);
    }
  }
  return { entries, left };
}

/** The entries of the file for a difference of this run whose change is not the one that the run would write. */
function changedSince(earlier, { drafted, drafts, placesOf }) {
  const generated = new Map(
    drafts.flatMap(({ entries }) => entries).map((item) => [partsOfId(item.entry.id).about, item.entry]),
  );
  const isOther = ({ id, about }) => {
    const { says, row } = placesOf.get(about) ?? {};
    // A correction in use gives this one its hosted value.
    if (says !== 'differs' || row.correction) return false;
    const own = generated.get(about);
    const present = earlier.entries.find((entry) => String(entry?.id) === id);
    return !own || !isSameChange(own, present);
  };
  return drafted.filter(isOther).map(({ id }) => id);
}

/**
 * The entries with each new record before those that name it: a role before its links, a page before those below it. What
 * the hosted site lacks goes first, as a new page can have the address of one that is switched off.
 */
function inOrder(entries) {
  const creating = new Map(entries.filter(({ creates }) => creates).map((item) => [item.creates, item]));
  const ordered = new Set();
  const add = (item) => {
    if (ordered.has(item)) return;
    for (const id of item.needs) if (creating.has(id)) add(creating.get(id));
    ordered.add(item);
  };
  const isOff = ({ entry }) => entry.active === false;
  for (const item of [...entries.filter(isOff), ...entries]) add(item);
  return [...ordered];
}

const HEADER = [
  'DRAFT, generated by paqvilo mirage compare-hosted. Nothing applies it.',
  'Each entry gives a local run the value that the hosted site had when it was captured.',
  'Review: read every entry, correct its reason, and delete those that are not wanted. The hosted value can be the wrong one.',
  'Use: name this file in the setting mirage.corrections (corrections in a project file), then run paqvilo mirage corrections.',
  'The profile and the portal source stay unchanged. The --report of compare-hosted lists what their owner would change.',
  'Made again, the draft keeps every entry whose id it has already, edited or not, and adds the new ones.',
];

function leftLine({ name, why, secret, unclassified }) {
  if (secret)
    return `FILL IN from your own vault: ${name}: <secret>. Use the secrets setting or an ignored profile file, never this file.`;
  if (unclassified)
    return `FILL IN yourself: ${name}: <value>, ${why}. When it is no secret, name it in mirage.plainValues and capture again.`;
  return `Left out: ${name} (${why}).`;
}

/** The comment above an entry that needs a decision, or null. */
function warnings({ access, alsoFor }) {
  const lines = [
    ...(access ? [' CHANGES WHO MAY READ OR WRITE: keep it only when that is meant.'] : []),
    ...(alsoFor.length ? [` ALSO APPLIES TO ${alsoFor.join(', ')}, which was not compared for this.`] : []),
  ];
  return lines.length ? lines.join('\n') : null;
}

function parsedDraft(text) {
  const document = YAML.parseDocument(text);
  const entries = document.errors.length ? null : document.toJS()?.corrections;
  if (!Array.isArray(entries) || Object.keys(document.toJS()).length !== 1)
    throw invalid('--draft names a file that is no corrections file. Name a new file, or the draft of an earlier run.');
  return { document, entries };
}

/**
 * The draft for these compared profiles as `{ text, added, kept, changed, resolved, left, access, alsoFor }`. `existing` is
 * the text of an earlier draft: its entries stay as they are, `kept` names those whose difference this run found too,
 * `changed` those of them that this run would write in another way, and `resolved` those whose record and field it found
 * equal. `alsoFor` names the profiles that an added entry applies to and that this run did not compare. A new draft starts
 * with `schemaComment`, which tells an editor its schema. `text` is null when an earlier draft needs no change.
 */
export function hostedDraft(results, { existing = null, evidenceOf, schemaComment = null, profileConfig }) {
  assertNameable(results, profileConfig);
  const earlier = existing === null ? null : parsedDraft(existing);
  const ids = (earlier?.entries ?? []).map((entry) => String(entry?.id));
  assertOneEnvironment(results, ids);
  const drafts = results.map((result) => ({
    result,
    ...draftEntries(result, { evidence: evidenceOf(result) }),
  }));
  const drafted = ids.map(partsOfId).filter(Boolean);
  const { entries: added, left: unfit } = fittingEntries(drafts, { results, profileConfig, drafted });
  const left = [...drafts.flatMap((draft) => draft.left), ...unfit];
  const placesOf = new Map(
    results.flatMap((result) => {
      const own = profilePart(result) + environmentPart(result);
      return [...comparedPlaces(result)].map(([place, seen]) => [own + place, seen]);
    }),
  );
  const thatAre = (says) => drafted.filter(({ about }) => placesOf.get(about)?.says === says).map(({ id }) => id);
  const summary = {
    added: added.map(({ entry }) => entry.id),
    kept: thatAre('differs'),
    changed: earlier ? changedSince(earlier, { drafted, drafts, placesOf }) : [],
    resolved: thatAre('equal'),
    left,
    access: added.filter(({ access }) => access).map(({ entry, name }) => ({ id: entry.id, name })),
    alsoFor: added
      .filter(({ alsoFor }) => alsoFor.length)
      .map(({ entry, name, alsoFor }) => ({ id: entry.id, name, profiles: alsoFor })),
  };
  if (earlier && !added.length) return { text: null, ...summary };
  const document = earlier?.document ?? new YAML.Document({ corrections: [] });
  if (!earlier)
    document.commentBefore = [
      ...(schemaComment ? [schemaComment] : []),
      ...[...HEADER, ...left.map(leftLine)].map((line) => ` ${printable(line)}`),
    ].join('\n');
  const list = document.get('corrections');
  list.flow = false;
  for (const item of added) {
    const node = document.createNode(item.entry);
    node.commentBefore = warnings(item);
    list.add(node);
  }
  const text = document.toString({ lineWidth: 0 });
  if (earlier && !isDeepStrictEqual(YAML.parse(text).corrections.slice(0, earlier.entries.length), earlier.entries))
    throw new Error('The earlier draft cannot be extended without changing it. Name a new file.');
  return { text, ...summary };
}
