// Compares what the export gives with a deployment profile with the capture of the hosted site of its environment
// (lib/hosted-configuration.mjs). It reads local files only, and its reports hold no value that could be a secret.
import path from 'node:path';
import { plural } from '../../lense/findings.mjs';
import { accessFacts, accessSettingOfVariable } from './access-facts.mjs';
import { correctedComparison } from './corrected-comparison.mjs';
import { contradictionFindings, correctionOutcomes } from './correction-outcomes.mjs';
import { isRoleField } from './corrections.mjs';
import { UNCLASSIFIED, isHarmless } from './harmless-values.mjs';
import { assertOwnWebsite, portalOrigins, readCapture, valueHash } from './hosted-capture-store.mjs';
import {
  FLAG_FIELDS,
  HOSTED_FIELDS,
  MIN_REPEATED,
  boundVariable,
  INCOMPLETE_LINKS,
  isLinkList,
  isSecretValue,
  linkedIds,
  roleIds,
} from './hosted-configuration.mjs';
import { creationPlans, grantOf } from './hosted-only-records.mjs';
import { profileOfEnvironment } from './observed-profiles.mjs';
import { PAGE_CONTENT, portalField, portalRecordId } from './portal-field.mjs';
import { correctionTargets, correctionsOf, createdTarget } from './correction-target.mjs';
import {
  cellText,
  compareDeploymentProfiles,
  isSecretRow,
  recordKey,
  rowName,
  rowTitle,
  shownValues,
} from './profile-comparison.mjs';
import { changesAccess } from './profile-suggestions.mjs';
import { tableLinks } from './record-links.mjs';
import { valueUses } from './secret-uses.mjs';
import { isSecretDefinition } from './secret-resolver.mjs';
import { textDifference } from './text-difference.mjs';

const VARIABLE_KIND = 'environmentvariable';
const DAY = 24 * 60 * 60 * 1000;
/** The age in days from which a capture is too old to be relied on. */
export const DEFAULT_MAX_AGE = 7;
const EXPORTED = 'exported:';

const lower = (value) => String(value).toLowerCase();
const languageOf = (record) => portalRecordId(portalField(record, `${record.kind}languageid`));
const isActive = (record) => Number(portalField(record, 'statecode', 0)) !== 1;
/** A text without the white space at the end of its lines and at its own end. */
const trimmedLines = (text) =>
  text
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .trimEnd();

// The kinds whose records the site finds by their name, so that two of one name and language are a mistake. Pages and files
// repeat a name below different parents, and the name of a permission or an access rule is only a label.
const FOUND_BY_NAME = new Set([
  'contentsnippet',
  'sitesetting',
  'sitemarker',
  'webtemplate',
  'pagetemplate',
  'webrole',
  'weblinkset',
  'basicform',
  'advancedform',
  'list',
]);
const isHostedActive = ({ values }) => values.statecode?.text !== 'inactive';
const nameKey = (name, language) => `${name}\0${language ?? ''}`;

/** The hosted records that no local one has, with what their name says: `twice` names all IDs of a repeated one. */
function unmatchedRecords(kind, all, { unmatched, locals }) {
  const own = all.filter((hosted) => unmatched.has(hosted) && isHostedActive(hosted));
  if (!FOUND_BY_NAME.has(kind)) return own.map((hosted) => ({ kind, hosted }));
  const active = Map.groupBy(all.filter(isHostedActive), ({ name, languageId }) => nameKey(name, languageId));
  const groups = Map.groupBy(own, ({ name, languageId }) => nameKey(name, languageId));
  return [...groups].map(([key, [hosted]]) => {
    const ids = active.get(key).map(({ id }) => id);
    const hasName = locals.some(
      (record) =>
        [record.name, record._originalName].includes(hosted.name) &&
        (!hosted.languageId || languageOf(record) === hosted.languageId),
    );
    return {
      kind,
      hosted,
      ...(ids.length > 1 ? { twice: ids.toSorted((a, b) => (a < b ? -1 : 1)) } : {}),
      ...(hasName ? { hasName } : {}),
    };
  });
}

/** Pairs the records that only their name and language connect; `unclear` gets the local ones for which several have it. */
function pairByName(kind, locals, hostedLeft, { pair, unclear }) {
  const left = Map.groupBy(hostedLeft, ({ name, languageId }) => nameKey(name, languageId));
  const alone = Map.groupBy(locals, (record) => nameKey(record.name, languageOf(record)));
  for (const [key, sameLocal] of alone) {
    const sameName = left.get(key) ?? [];
    const active = sameName.filter(isHostedActive);
    const candidates = active.length ? active : sameName;
    if (sameLocal.length === 1 && candidates.length === 1) pair(sameLocal[0], candidates[0]);
    else if (candidates.length && FOUND_BY_NAME.has(kind)) for (const record of sameLocal) unclear.add(record);
  }
}

/**
 * The hosted record of each local one: by its ID, else by the name and language that only these two have. `unclear` are the
 * local records for which several have that name.
 */
function matchedRecords(records, capture) {
  const matches = new Map();
  const unclear = new Set();
  const unmatched = new Set(Object.values(capture.records).flat());
  const pair = (record, hosted) => {
    matches.set(record, hosted);
    unmatched.delete(hosted);
  };
  const kinds = Map.groupBy(records, (record) => record.kind);
  for (const [kind, locals] of kinds) {
    const all = capture.records[kind] ?? [];
    const byId = new Map(all.map((hosted) => [hosted.id, hosted]));
    for (const record of locals) {
      const hosted = byId.get(portalRecordId(record.id));
      if (hosted) pair(record, hosted);
    }
    const isLeft = (hosted) => unmatched.has(hosted);
    const alone = locals.filter((record) => !matches.has(record));
    pairByName(kind, alone, all.filter(isLeft), { pair, unclear });
  }
  const hostedOnly = Object.entries(capture.records).flatMap(([kind, all]) =>
    unmatchedRecords(kind, all, { unmatched, locals: kinds.get(kind) ?? [] }),
  );
  return { matches, hostedOnly, unclear };
}

const present = (text, field) => {
  if (text === null || text === '') return FLAG_FIELDS.has(field) ? 'false' : null;
  return text;
};

const FLAG_TEXT = /^(?:true|false)$/i;
// The settings that the platform itself reads, by their documented names. It takes true and True for the same flag.
const PLATFORM_SETTING = new RegExp(
  [
    '^(?:webapi|search|authentication|serverlogic|knowledgemanagement|customersupport|multilanguage|summarization)/',
    '^(?:header|footer)/outputcache/enabled$',
    '^http/content-security-policy/enabled$',
    '^site/(?:bootstrapv5enabled|enable|disable|filemanagement/|signin/)',
    '^profile/(?:forcesignup|show)',
  ].join('|'),
  'i',
);
/**
 * Whether two values of a setting are the same flag although their letters differ. The platform reads its own settings so.
 * Any other setting can be compared as a text in Liquid, but YAML reads a `True` without quotes as a flag, so the export
 * does not tell its letters.
 */
function isSameFlag({ kind, key, field, record }, local, hosted) {
  if (kind !== 'sitesetting' || field !== 'value' || !FLAG_TEXT.test(local) || lower(local) !== lower(hosted))
    return false;
  const own = record?._profileFields ?? {};
  const stated = Object.hasOwn(own, field) ? own[field] : record && portalField(record, field);
  return typeof stated === 'boolean' || PLATFORM_SETTING.test(key);
}

/** The result of two values: `{ result, secret, hostedText, whitespace }`. */
function assessed(row, localText, hosted, hash) {
  const { kind, key, field } = row;
  const local = present(localText, field);
  const hostedText = hosted?.secret ? null : present(hosted?.text ?? null, field);
  const secret =
    Boolean(row.secret || (hosted?.secret && !hosted.unclassified)) ||
    [local, hostedText].some((value) => isSecretValue(kind, key, field, value, row.usedFor)) ||
    [local, hostedText].some((value) => row.repeats?.('secret', value));
  // The local side is printed beside the hosted one, so the same has to be proven for it.
  const isOpen = (value) =>
    Boolean(value) && (row.isPlain ? !row.isPlain(value) : Boolean(row.repeats?.('unclassified', value)));
  const unclassified = !secret && Boolean(hosted?.unclassified || [local, hostedText].some(isOpen));
  const known = {
    secret: secret || unclassified,
    ...(unclassified ? { unclassified: true } : {}),
    local,
    hostedText,
  };
  const hasHosted = Boolean(hosted?.secret) || hostedText !== null;
  if (!hasHosted && local === null) return { ...known, result: 'equal' };
  if (!hasHosted) return { ...known, result: 'local-only' };
  if (local === null) return { ...known, result: 'hosted-only' };
  if (hosted?.secret && !hash) return { ...known, result: 'not-readable', why: OTHER_KEY };
  const isEqual = hosted?.secret
    ? hash(local) === hosted.hash
    : local === hostedText || isSameFlag(row, local, hostedText);
  if (isEqual) return { ...known, result: 'equal' };
  const whitespace = !known.secret && trimmedLines(local) === trimmedLines(hostedText);
  return { ...known, result: 'differs', ...(whitespace ? { whitespace } : {}) };
}

function cellsOf(row, { local, hostedText, secret, unclassified, result }) {
  const shown = shownValues(row);
  const cell = (value, exists) => {
    if (!exists) return { state: 'missing' };
    if (unclassified) return { state: 'hidden' };
    return secret ? { state: 'secret' } : shown(value);
  };
  const hasHosted = result === 'equal' ? local !== null : result !== 'local-only';
  return { local: cell(local, local !== null), hosted: cell(hostedText, hasHosted) };
}

const UNCLEAR = 'several records have this name, and no ID tells which of them belong together';
const NONE_CAPTURED = 'the capture has none of this kind: the hosted site has none, or the person may not read them';
const NOT_LISTED =
  'the capture does not have it, and the signed-in person may not read every record of this kind, so the hosted site can have it';
const VALUE_UNREAD =
  'the signed-in person may not read every value of a variable, and the capture has none for this one';
const OTHER_KEY =
  'the key with which the capture hides values (hash.key) is missing or another one now, so take a new capture';

/**
 * Why a record of this kind that the capture lacks can be on the hosted site all the same, or null. Dataverse leaves out
 * the rows that a person may not read and says nothing; the capture names the kinds that it has in full.
 */
function missingWhy({ completeKinds, records, variables }, kind) {
  if (completeKinds.includes(kind)) return null;
  const all = kind === VARIABLE_KIND ? variables.found : records[kind];
  return all.length ? NOT_LISTED : NONE_CAPTURED;
}

/** Why no record of a kind can be compared, or null; `uncaptured` when the capture was never asked for it. */
function unreadableKind(capture, kind) {
  const { records, notReadable } = capture;
  if (records[kind]) {
    const text = records[kind].length ? null : missingWhy(capture, kind);
    return text && { text };
  }
  return notReadable[kind]
    ? { text: notReadable[kind] }
    : { text: 'the capture does not hold this kind of record', uncaptured: true };
}

/** The row of a record that is active on one side only. */
const stateRow = (row, localText, hostedText, hosted) => ({
  ...row,
  field: 'statecode',
  result: 'differs',
  secret: false,
  localText,
  hostedText,
  cells: { local: { state: 'shown', value: localText }, hosted: { state: 'shown', value: hostedText } },
  hosted,
});

/** The rows of a record that the capture lacks; `own` is what the rows of the local record have in common. */
function rowsWithoutHosted(own, { isOn, bothOff, skipped }, why) {
  if (why) return skipped(why);
  return [isOn ? { ...own, ...whole('local-only') } : bothOff];
}

/** The rows of one local record with its hosted one. */
function recordRows(
  rows,
  { profile, hosted, isUnclear, contentOf, capture, roles, uses, plainFor, repeats, ...given },
) {
  const { hash, localId } = given;
  const [{ record, kind }] = rows;
  const localOf = (row) => (profile === null ? row.values.export : row.values.profiles.get(profile));
  // The record as the profile leaves it, where the profile has it.
  const ownOf = (row) => (profile === null ? null : row.records.get(profile)) ?? record;
  const basis = (row) => ({
    key: row.key,
    kind,
    ...(row.recordId ? { recordId: row.recordId } : {}),
    ...(row.language ? { language: row.language } : {}),
    field: row.field,
    ...(row.secret ? { secret: true } : {}),
    usedFor: usedFor(row, uses),
    isPlain: plainFor(row),
    repeats,
    record: ownOf(row),
    from: profile === null ? 'export' : row.from.get(profile),
    file: ownOf(row)._profileSourceFiles?.[row.field] ?? ownOf(row)._file ?? null,
  });
  const state = rows.find(({ field }) => field === 'statecode') ?? rows[0];
  const skipped = (why) => rows.map((row) => ({ ...basis(row), result: 'not-readable', why }));
  if (profile !== null && state.absentFrom.has(profile))
    return hosted?.values.statecode?.text === 'active' ? [{ ...basis(state), ...whole('hosted-only'), hosted }] : [];
  const unreadable = unreadableKind(capture, kind);
  if (unreadable) return skipped(unreadable.text);
  const own = basis(state);
  const localState = state.field === 'statecode' ? localOf(state) : stateOf(own.record);
  const bothOff = { ...own, ...whole('equal'), field: 'statecode', localText: 'inactive' };
  const isOn = localState === 'active';
  if (isUnclear) return isOn ? skipped(UNCLEAR) : [];
  if (!hosted) return rowsWithoutHosted(own, { isOn, bothOff, skipped }, missingWhy(capture, kind));
  const hostedState = hosted.values.statecode?.text ?? 'active';
  if (localState !== hostedState) return [stateRow(own, localState, hostedState, hosted)];
  if (!isOn) return [{ ...bothOff, hostedText: 'inactive', hosted }];
  return rows.flatMap((row) =>
    isRoleField(row.field) && Object.hasOwn(hosted.values, row.field)
      ? roleRows(basis(row), hosted, roles)
      : valueRow({ ...basis(row), ...hiddenBy(row, contentOf) }, localOf(row), { hosted, hash, localId }),
  );
}

/** The root pages that have an active content page here, each with one of these pages. */
function contentPages(groups, profile) {
  const pages = groups
    .filter(([{ kind }]) => kind === 'webpage')
    .map(([{ record, records }]) => (profile === null ? record : records.get(profile)))
    .filter((record) => record && isActive(record) && portalField(record, 'rootwebpageid'));
  return new Map(pages.map((record) => [portalRecordId(portalField(record, 'rootwebpageid')), record]));
}
/** The content page that a field of its root page is hidden by. A title of the root page shows when that has none. */
function hiddenBy({ kind, field, recordId }, contentOf) {
  const content = kind === 'webpage' && PAGE_CONTENT.has(field) ? contentOf.get(portalRecordId(recordId)) : null;
  if (!content || (field === 'title' && !content.name && !portalField(content, 'title'))) return {};
  return { hiddenBy: content.id };
}

const stateOf = (record) => (isActive(record) ? 'active' : 'inactive');
const whole = (result) => ({ field: null, result, secret: false, localText: null, hostedText: null, cells: null });

/**
 * The web roles of this profile and of the capture: `localId` gives the local ID of a hosted role, or undefined, and
 * `nameOf` the name of a role by either ID. `memberOf` is how a correction names it: by its ID when others share the name.
 */
function roleNames(groups, { matches, capture }) {
  const locals = groups.map(([{ record }]) => record).filter(({ kind }) => kind === 'webrole');
  const byId = new Map(locals.map((record) => [portalRecordId(record.id), record]));
  const localIds = new Map(locals.map((record) => [matches.get(record)?.id, portalRecordId(record.id)]));
  const hostedNames = new Map((capture.records.webrole ?? []).map(({ id, name }) => [id, name]));
  const named = Map.groupBy(locals, ({ name }) => lower(name));
  return {
    localId: (id) => localIds.get(id) ?? (byId.has(id) ? id : undefined),
    isLocal: (id) => byId.has(id),
    nameOf: (id) => byId.get(id)?.name || hostedNames.get(id) || id,
    memberOf(id) {
      const { name } = byId.get(id);
      return name && isActive(byId.get(id)) && named.get(lower(name)).length === 1 ? name : id;
    },
  };
}

/** One row for the roles that only one side assigns, apart for those that a correction cannot name; else an equal one. */
function roleRows(row, hosted, { localId, isLocal, nameOf, memberOf }) {
  const local = roleIds(portalField(row.record, row.field));
  const { text: hostedIds, incomplete } = hosted.values[row.field];
  const onHosted = hostedIds.split(',').filter(Boolean);
  const known = onHosted.map((id) => localId(id) ?? id);
  const only = (result, change, ids) => {
    if (!ids.length) return [];
    const text = ids.map(nameOf).toSorted().join(', ');
    const shown = { state: 'shown', value: text };
    const missing = { state: 'missing' };
    const isHosted = result === 'hosted-only';
    return {
      ...row,
      result,
      secret: false,
      hosted,
      roles: { change, ids, nameOf, names: text, members: ids.every(isLocal) ? ids.map(memberOf).toSorted() : null },
      localText: isHosted ? null : text,
      hostedText: isHosted ? text : null,
      cells: { local: isHosted ? missing : shown, hosted: isHosted ? shown : missing },
    };
  };
  const added = known.filter((id) => !local.includes(id));
  // What an incomplete list lacks proves nothing.
  const extra = incomplete ? [] : local.filter((id) => !known.includes(id));
  const rows = [true, false].flatMap((isKnown) => [
    ...[
      only(
        'hosted-only',
        'include',
        added.filter((id) => isLocal(id) === isKnown),
      ),
    ].flat(),
    ...[
      only(
        'local-only',
        'exclude',
        extra.filter((id) => isLocal(id) === isKnown),
      ),
    ].flat(),
  ]);
  if (incomplete) rows.push({ ...row, result: 'not-readable', why: INCOMPLETE_LINKS[incomplete] });
  return rows.length ? rows : [{ ...row, result: 'equal' }];
}

const GUID = String.raw`[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}`;
const LINKS = new RegExp(String.raw`^(?:${GUID}|\["${GUID}"(?:,"${GUID}")*\])$`, 'i');

/**
 * The hosted value of a field that links to records, with the ID that each has here: a record can have another ID on the
 * hosted site. `missing` are the IDs of those that are not here. Null for any other value.
 */
function linksHere({ kind, field }, { text } = {}, localId) {
  const table = tableLinks(kind)[field];
  if (!table || !LINKS.test(text ?? '')) return null;
  const links = linkedIds(text).map((id) => ({ id, here: localId(table, id) }));
  const ids = links.map(({ id, here }) => here ?? id);
  return {
    table,
    ids: new Set(ids),
    missing: links.filter(({ here }) => !here).map(({ id }) => id),
    text: text.startsWith('[') ? JSON.stringify(ids) : ids[0],
  };
}

const isSameSet = (a, b) => a.size === b.size && a.isSubsetOf(b);

/** The row of a field that links to other records on the hosted site. */
function linkRow(row, localText, { ids, text, table, missing }, { hosted, hash }) {
  if (LINKS.test(localText ?? '') && isSameSet(new Set(linkedIds(localText)), ids))
    return { ...row, result: 'equal', hosted };
  return { ...withValues(row, localText, { text }, hash, { hosted }), links: { table, missing } };
}

function valueRow(row, localText, { hosted, hash, localId }) {
  if (row.field === 'filecontent')
    return {
      ...row,
      result: 'not-readable',
      why: 'a capture does not read the content of web files',
      uncaptured: true,
    };
  if (!Object.hasOwn(hosted.values, row.field) && isLinkList(row.field))
    return { ...row, result: 'not-readable', why: 'the organisation did not give the capture these links' };
  if (!Object.hasOwn(hosted.values, row.field))
    return {
      ...row,
      result: 'not-readable',
      why: 'the capture was taken without this field; take a new one',
      uncaptured: true,
    };
  if (row.kind === 'sitesetting' && row.field === 'value') {
    const local = boundVariable(row.record);
    // The variable has a row of its own.
    if (local && lower(local) === lower(hosted.variable ?? '')) return { ...row, result: 'equal', variable: local };
    if (local || hosted.variable)
      return {
        ...row,
        ...whole('differs'),
        field: row.field,
        hosted,
        binding: { local: local ?? null, hosted: hosted.variable ?? null },
      };
  }
  const links = linksHere(row, hosted.values[row.field] ?? undefined, localId);
  if (links) return linkRow(row, localText, links, { hosted, hash });
  return withValues(row, localText, hosted.values[row.field], hash, { hosted });
}

function withValues(row, localText, value, hash, extra = {}) {
  const { local, hostedText, ...assessment } = assessed(row, localText, value, hash);
  const cells = cellsOf(row, { local, hostedText, ...assessment });
  // A variable or a setting stays a letter in the output, as in compare-profiles.
  const isReadable =
    assessment.result === 'differs' &&
    !assessment.secret &&
    !assessment.whitespace &&
    !isNamedValue(row.kind, row.field);
  const difference = isReadable ? textDifference(local, hostedText) : null;
  return { ...row, ...assessment, localText, hostedText, cells, ...(difference ? { difference } : {}), ...extra };
}

function variableRows(rows, { profile, capture, hash, boundSettings, uses, plainFor, repeats }) {
  const { asked, found } = capture.variables;
  const known = new Set(asked.map(lower));
  const hosted = new Map(found.map((variable) => [lower(variable.name), variable]));
  const compared = rows.map((row) => {
    const { key, defined, secret, accessSetting } = row;
    const from = profile === null ? 'export' : row.from.get(profile);
    const used = usedFor(row, uses);
    const facts = { defined, from, secret, usedFor: used, accessSetting, repeats };
    const basis = { key, kind: VARIABLE_KIND, field: 'value', ...facts };
    const refused = capture.notReadable[VARIABLE_KIND];
    if (!refused && !known.has(lower(key)))
      return {
        ...basis,
        result: 'not-readable',
        why: 'the capture was taken without this variable; take a new one',
        uncaptured: true,
      };
    const own = hosted.get(lower(key));
    const why = refused ?? (own ? own.valueUnread && VALUE_UNREAD : missingWhy(capture, VARIABLE_KIND));
    if (why) return { ...basis, result: 'not-readable', why };
    const local = profile === null ? row.values.export : row.values.profiles.get(profile);
    const { value = null, type } = own ?? {};
    return withValues({ ...basis, isPlain: plainFor(basis) }, local, value, hash, { type });
  });
  const local = new Set(rows.map(({ key }) => lower(key)));
  const others = found
    .filter(({ name, value, valueUnread }) => value && !valueUnread && !local.has(lower(name)))
    .map(({ name, value, type }) => {
      const accessSetting = accessSettingOfVariable(boundSettings, name);
      const own = { defined: false, from: 'export', accessSetting, repeats };
      const basis = { key: name, kind: VARIABLE_KIND, field: 'value', ...own };
      const isPlain = plainFor(basis);
      return withValues({ ...basis, usedFor: usedFor(basis, uses), isPlain }, null, value, hash, { type });
    });
  return [...compared, ...others];
}

/** What each variable and setting is used for, by the sources here and the bindings of the hosted site. */
const usesWith = (capture, known) =>
  valueUses([], {
    known,
    bindings: (capture.records.sitesetting ?? []).flatMap(({ name, variable }) => (variable ? [[name, variable]] : [])),
    secrets: capture.variables.found.filter(isSecretDefinition).map(({ name }) => name),
  });
const isNamedValue = (kind, field) => kind === VARIABLE_KIND || (kind === 'sitesetting' && field === 'value');
const usedFor = ({ kind, key, field }, uses) => (isNamedValue(kind, field) ? uses.get(lower(key)) : undefined);
/** Judges the text of a variable or a setting as the capture did; undefined for any other field, which has no name to mark. */
function plainJudge({ capture, recordIds, plainValues }) {
  const proven = new Map(Object.entries(capture.proven ?? {}));
  const columnNames = new Set(capture.columnNames);
  const marked = new Set(plainValues.map(lower));
  const ids = new Set([...recordIds, ...Object.values(capture.records).flatMap((all) => all.map(({ id }) => id))]);
  return ({ kind, key, field }) =>
    isNamedValue(kind, field)
      ? (value) =>
          marked.has(lower(key)) || isHarmless({ kind, name: key }, value, { proven, recordIds: ids, columnNames })
      : undefined;
}

/**
 * Whether a text holds a value of a variable or a setting here that is a secret, or that nothing proves harmless, as
 * `(reason, text)`. The capture knows those of the hosted site only.
 */
function repeatedSecrets(rows, { uses, plainFor }) {
  const repeated = { secret: new Set(), unclassified: new Set() };
  for (const row of rows.filter(({ kind, field }) => isNamedValue(kind, field))) {
    const isPlain = plainFor(row);
    for (const value of new Set([row.values.export, ...row.values.profiles.values()])) {
      if (!value || value.length < MIN_REPEATED) continue;
      if (isSecretRow(row, value) || isSecretValue(row.kind, row.key, row.field, value, usedFor(row, uses)))
        repeated.secret.add(value);
      else if (!isPlain(value)) repeated.unclassified.add(value);
    }
  }
  return (reason, text) => Boolean(text) && [...repeated[reason]].some((value) => text.includes(value));
}

const holdsSecret = (kind, { name, values }, { uses, repeats }) =>
  Object.entries(values).some(
    ([field, value]) =>
      (value?.secret && !value.unclassified) ||
      repeats('secret', value?.text) ||
      isSecretValue(kind, name, field, value?.text, usedFor({ kind, key: name, field }, uses)),
  );

const holdsUnclassified = (kind, { name, values }, { plainFor, repeats }) =>
  Object.entries(values).some(([field, value]) => {
    if (!value?.text) return Boolean(value?.unclassified);
    const isPlain = plainFor({ kind, key: name, field });
    return isPlain ? !isPlain(value.text) : repeats('unclassified', value.text);
  });

/** Whether a hosted setting gives no value, which is the same as no such setting. */
const isEmptySetting = (kind, { variable, values }) =>
  kind === 'sitesetting' && !variable && !values.value?.secret && !values.value?.text;

const hostedRow = ({ kind, hosted, twice, hasName }, { languages, ...known }) => ({
  key: hosted.name || hosted.id,
  kind,
  recordId: hosted.id,
  ...(hosted.languageId ? { language: languages.get(hosted.languageId) ?? hosted.languageId } : {}),
  ...whole(isEmptySetting(kind, hosted) && !twice ? 'equal' : 'hosted-only'),
  ...(twice ? { twice } : {}),
  ...(hasName ? { hasName } : {}),
  holdsSecret: holdsSecret(kind, hosted, known),
  unclassified: holdsUnclassified(kind, hosted, known),
  hosted,
});

/** The record as it is once the difference is closed: with the hosted value, or switched on or off. */
function closedRecord({ record, field, hostedText }) {
  if (field === null || field === 'statecode')
    return { ...record, statecode: field === null || hostedText === 'inactive' ? 1 : 0 };
  const own = new Set([`adx_${field}`, `mspp_${field}`]);
  return { ...Object.fromEntries(Object.entries(record).filter(([name]) => !own.has(name))), [field]: hostedText };
}

/**
 * Whether closing the difference changes who may read or write, as the corrections decide it: they compare what the whole
 * record says about access, and an ordinary field can be a part of that, such as one of a list with an OData feed.
 */
const isAccessChange = (row) =>
  changesAccess({ ...row, field: row.field ?? '' }) ||
  Boolean(row.record && accessFacts(row.kind, row.record) !== accessFacts(row.kind, closedRecord(row)));

const placeOf = ({ kind, recordId, key, field }) => [kind, lower(recordId ?? key), field].join('\0');

/**
 * Marks the differences that a run with the corrections does not have: `corrected` are the rows of the same comparison
 * after them. Only an entry that applied can have closed one. A row that an entry was meant for and that stays gets
 * `unrepaired`. Returns the differences that show only once a record has the state of the hosted one.
 */
function markCorrections(differences, corrected, entries) {
  const left = Map.groupBy(corrected.filter(isDifference), placeOf);
  const staysOpen = (row) =>
    (left.get(placeOf(row)) ?? []).some(
      ({ roles }) =>
        !row.roles || (roles?.change === row.roles.change && roles.ids.some((id) => row.roles.ids.includes(id))),
    );
  const uncovered = [];
  for (const row of differences) {
    const own = correctionsOf(row, entries);
    const applied = own.find(({ status }) => status === 'applied');
    if (!own.length) continue;
    if (!applied || staysOpen(row)) {
      const { id, status } = applied ?? own[0];
      row.unrepaired = { id, status };
      continue;
    }
    row.correction = applied.id;
    if (row.field !== null && row.field !== 'statecode') continue;
    const isSame = ({ kind, recordId, hosted }) =>
      kind === row.kind && (hosted ?? recordId) === (row.hosted ?? row.recordId);
    uncovered.push(...corrected.filter((item) => isDifference(item) && isSame(item)));
  }
  return uncovered;
}

const CODES = {
  differs: 'HOSTED_VALUE_DIFFERS',
  'local-only': 'HOSTED_VALUE_MISSING',
  'hosted-only': 'HOSTED_VALUE_ONLY_HOSTED',
};
const RECORD_CODES = { 'local-only': 'HOSTED_RECORD_MISSING', 'hosted-only': 'HOSTED_RECORD_ONLY_HOSTED' };

function codeOf(row) {
  if (isNotShown(row)) return 'HOSTED_VALUE_NOT_SHOWN';
  if (row.twice) return 'HOSTED_RECORD_TWICE';
  if (row.whitespace) return 'HOSTED_WHITESPACE_DIFFERS';
  if (row.field === null && !row.binding) return RECORD_CODES[row.result];
  return row.field === 'statecode' ? 'HOSTED_STATE_DIFFERS' : CODES[row.result];
}

/** The name of a row for an id and the order of a report; a row about a whole record has no field. */
export function hostedRowName(row) {
  if (row.field !== null) return rowName(row);
  const language = row.language ? ` [${row.language}]` : '';
  return `${row.kind} ${row.key}${language}`;
}

/** What a row says, without a value that is not to be shown. */
export function hostedRowText(row, local) {
  const repaired = row.correction ? ` (corrected locally by ${row.correction})` : '';
  return differenceText(row, local) + repaired + (row.unrepaired ? ` (${unrepairedText(row.unrepaired)})` : '');
}

/** Why a correction of what a row compares does not close the difference. */
export const unrepairedText = ({ id, status }) =>
  status === 'applied'
    ? `the correction ${id} gives another value than the hosted one`
    : `the correction ${id} is not applied: ${status}`;

const NOT_SHOWN = 'no visible effect, because the content page of this page decides what shows';

function differenceText(row, local) {
  if (row.twice) return `twice on the hosted site: ${row.twice.join(' and ')}`;
  if (row.hasName) return `${local} has this name on a record with another ID`;
  if (row.binding) {
    const source = (variable) => (variable ? `the variable ${variable}` : 'a value of its own');
    return `${local} takes ${source(row.binding.local)}, the hosted site ${source(row.binding.hosted)}`;
  }
  if (row.roles) return `only ${row.result === 'local-only' ? local : 'the hosted site'} assigns ${row.roles.names}`;
  if (row.field === null)
    return row.result === 'local-only' ? 'the hosted site has no such record' : `${local} has no such record`;
  if (row.whitespace) return 'only white space at the end of lines differs';
  const why = row.unclassified ? ` (${UNCLASSIFIED})` : '';
  const effect = isNotShown(row) ? ` (${NOT_SHOWN})` : '';
  return `${local} ${cellText(row.cells.local)}, hosted ${cellText(row.cells.hosted)}${why}${effect}`;
}

function rowFinding(row, { local, profile, environment }) {
  const { key, kind, language, field, correction, unrepaired } = row;
  return {
    severity: correction || row.whitespace || isNotShown(row) ? 'info' : 'warning',
    code: codeOf(row),
    key,
    kind,
    ...(language ? { language } : {}),
    ...(field ? { field } : {}),
    ...(row.recordId ? { recordId: row.recordId } : {}),
    ...(row.twice ? { twice: row.twice } : {}),
    target: row.target,
    profile,
    environment,
    ...(correction ? { correction } : {}),
    ...(unrepaired ? { unrepaired } : {}),
    message: `${rowTitle(row)}: ${hostedRowText(row, local)}.`,
  };
}

/** One finding for each kind of record and reason that could not be compared. */
const unreadableFindings = (rows, { profile, environment }) =>
  [...Map.groupBy(rows, ({ kind, why }) => `${kind}\0${why}`).values()].map((group) => ({
    severity: 'info',
    code: 'HOSTED_VALUE_NOT_READABLE',
    key: group[0].kind,
    kind: group[0].kind,
    count: group.length,
    profile,
    environment,
    message: `${group[0].kind}: ${plural(group.length, 'value')} not compared: ${group[0].why}.`,
  }));

export { rowTitle } from './profile-comparison.mjs';
/** The name of a profile without the mark of one that only the export has, or null. */
export const plainName = (profile) => profile?.replace(EXPORTED, '') ?? null;
export const localName = (profile) => plainName(profile) ?? 'the export';
export const isExportedOnly = (profile) => Boolean(profile?.startsWith(EXPORTED));
export const isDifference = ({ result }) => ['differs', 'local-only', 'hosted-only'].includes(result);
/** Whether a difference is on a root page whose content page is shown instead. */
export const isNotShown = (row) => Boolean(row.hiddenBy) && isDifference(row);
const byName = (a, b) => hostedRowName(a).localeCompare(hostedRowName(b), 'en');

/**
 * The rows of one profile (null: the export alone) and the capture of one environment, and in `context` what
 * correction-outcomes.mjs reads of them.
 */
function comparedSides(comparison, { profile, capture, hash, plainValues }) {
  const isVariable = ({ kind }) => kind === VARIABLE_KIND;
  const groups = [
    ...Map.groupBy(
      comparison.rows.filter((row) => !isVariable(row)),
      ({ record }) => record,
    ).values(),
  ];
  const compared = groups.map(([{ record }]) => record);
  const known = new Set(compared.map((record) => recordKey(record)));
  // An exported record of which no field is compared is on both sides too.
  const { matches, hostedOnly, unclear } = matchedRecords(
    [...compared, ...comparison.exportedRecords.filter((record) => !known.has(recordKey(record)))],
    capture,
  );
  const roles = roleNames(groups, { matches, capture });
  const uses = usesWith(capture, comparison.uses);
  const recordIds = comparison.rows.flatMap(({ recordId }) => (recordId ? [lower(recordId)] : []));
  const plainFor = plainJudge({ capture, recordIds, plainValues });
  const repeats = repeatedSecrets(comparison.rows, { uses, plainFor });
  const names = recordNames([...matches.keys()], comparison, { matches, capture });
  const given = { profile, capture, hash, uses, plainFor, repeats, localId: names.localId };
  const shared = { ...given, roles, contentOf: contentPages(groups, profile) };
  const rows = [
    ...groups.flatMap((group) => {
      const [{ record }] = group;
      return recordRows(group, { ...shared, hosted: matches.get(record), isUnclear: unclear.has(record) });
    }),
    ...hostedOnly.map((item) => hostedRow(item, { languages: comparison.languages, uses, plainFor, repeats })),
    ...variableRows(comparison.rows.filter(isVariable), { ...given, boundSettings: comparison.boundSettings }),
  ];
  const hostedByKey = new Map([...matches].map(([record, hosted]) => [recordKey(record), hosted]));
  const unclearKeys = new Set([...unclear].map((record) => recordKey(record)));
  const defined = new Set(capture.variables.found.map(({ name }) => lower(name)));
  const context = {
    ...names,
    unreadable: (kind) => unreadableKind(capture, kind),
    missingWhy: (kind) => missingWhy(capture, kind),
    hostedOf: (record) => ({
      hosted: hostedByKey.get(recordKey(record)),
      unclear: unclearKeys.has(recordKey(record)) ? UNCLEAR : null,
    }),
    compareField: (row, hosted) =>
      valueRow({ ...row, usedFor: usedFor(row, uses), isPlain: plainFor(row), repeats }, row.values.export, {
        hosted,
        hash,
        localId: names.localId,
      }),
    localRole: roles.localId,
    variables: new Map(rows.filter(isVariable).map((row) => [lower(row.key), row])),
    isDefined: (name) => defined.has(lower(name)),
  };
  return { rows, context };
}

/**
 * The records of both sides by table and ID: `localId` gives the local ID of a hosted record, or null, and `nameOf` its
 * name or else its ID. Of a kind that no capture holds, such as a publishing state, the ID is the same on both sides.
 */
function recordNames(matched, { exportedRecords, languages }, { matches, capture }) {
  const keyOf = (table, id) => `${table}\0${id}`;
  const localIds = new Map();
  const names = new Map();
  for (const [kind, all] of Object.entries(capture.records))
    for (const { id, name } of all) names.set(keyOf(kind, id), name);
  for (const record of [...exportedRecords, ...matched]) {
    const id = portalRecordId(record.id);
    for (const known of [id, matches.get(record)?.id].filter(Boolean)) {
      localIds.set(keyOf(record.kind, known), id);
      names.set(keyOf(record.kind, known), record.name);
    }
  }
  return {
    localId: (table, id) =>
      localIds.get(keyOf(table, id)) ?? (table === 'websitelanguage' && languages.has(id) ? id : null),
    nameOf: (table, id) => names.get(keyOf(table, id)) || id,
    hasLanguage: (id) => languages.has(id),
  };
}

const isHostedRecord = (row) => row.result === 'hosted-only' && row.field === null;

/**
 * Adds to each record that only the hosted site has how a correction creates it (`plan`) and what it gives (`grants`), to
 * the web roles that only the hosted site assigns their IDs, when a correction can create those that the export lacks, and
 * to a link to a record that the export lacks `why` no correction can state it, unless one can create that record.
 */
function planCreations(rows, context) {
  const created = rows.filter(isHostedRecord);
  const plans = creationPlans(created, context);
  for (const row of created) {
    const plan = plans.get(row.recordId);
    const grants = grantOf(row, context);
    Object.assign(row, { plan, isContentPage: plan.fields?.isroot === false }, grants && { grants });
  }
  const isPlanned = (id) => plans.has(id) && !plans.get(id).why;
  for (const { result, roles } of rows)
    if (result === 'hosted-only' && roles && !roles.members && roles.ids.every(isPlanned))
      Object.assign(roles, { members: roles.ids, areNew: true });
  for (const { links } of rows) {
    const broken = links?.missing.find((id) => !isPlanned(id));
    if (broken)
      links.why = `it names the ${links.table} ${context.nameOf(links.table, broken)}, which the export does not have`;
  }
}

/**
 * The rows, counts and findings of one profile and the capture of one environment. `run` is the same comparison after the
 * corrections of the site with the row of each correction for this profile (corrected-comparison.mjs), or null.
 * `corrections` has the outcome of each one that claims to match the hosted site (correction-outcomes.mjs).
 */
function compareWithCapture(comparison, { environment, run, ...given }) {
  const { profile } = given;
  const { rows, context } = comparedSides(comparison, given);
  const corrected = run && comparedSides(run.comparison, given);
  if (run) rows.push(...markCorrections(rows.filter(isDifference), corrected.rows, run.entries));
  const corrections = run ? correctionOutcomes(run.entries, corrected.context) : [];
  planCreations(rows, context);
  const targetOf = correctionTargets(rows, comparison);
  for (const row of rows.filter(isDifference)) {
    row.target = row.result === 'hosted-only' && row.field === null ? createdTarget(row) : targetOf(row);
    row.access = row.plan?.access ?? isAccessChange(row);
  }
  rows.sort(byName);
  const local = localName(profile);
  const place = { local, profile, environment };
  const differences = rows.filter(isDifference);
  const unreadable = rows.filter(({ result }) => result === 'not-readable');
  return {
    rows,
    corrections,
    findings: [
      ...differences.map((row) => rowFinding(row, place)),
      ...contradictionFindings(corrections, place),
      ...unreadableFindings(unreadable, place),
    ],
    counts: rowCounts(rows),
  };
}

/** How many of these rows are equal, differ or could not be read. */
export function rowCounts(rows) {
  const differences = rows.filter(isDifference);
  const count = (result) => rows.filter((row) => row.result === result).length;
  return {
    compared: rows.length - count('not-readable'),
    equal: count('equal'),
    differs: count('differs'),
    localOnly: count('local-only'),
    hostedOnly: count('hosted-only'),
    notReadable: count('not-readable'),
    corrected: differences.filter(({ correction }) => correction).length,
    open: differences.filter((row) => !row.correction && !row.whitespace && !isNotShown(row)).length,
  };
}

/**
 * The profile of an environment: the one its `deploymentProfile` names, else the configured one of its name, else the
 * file of the export that `deploymentProfile` names (`exported:<name>`); undefined when it has none.
 */
export function environmentProfile(profileConfig, name, { deploymentProfile } = {}) {
  const named = deploymentProfile?.replace(/\.deployment\.ya?ml$/i, '');
  const declared = named && profileOfEnvironment(profileConfig, named);
  if (declared) return declared;
  const own = profileOfEnvironment(profileConfig, name);
  if (own) return own;
  if (named) return `${EXPORTED}${named}`;
  // Without any profile there is still the export to compare.
  return Object.keys(profileConfig.profiles).length ? undefined : null;
}

/** Each profile of the site with its environments, and each environment that has a profile. */
export function hostedTargets(profileConfig, environments) {
  const targets = Object.entries(environments)
    .map(([environment, settings]) => ({
      environment,
      profile: environmentProfile(profileConfig, environment, settings),
    }))
    .filter(({ profile }) => profile !== undefined);
  const paired = new Set(targets.map(({ profile }) => profile));
  const alone = Object.keys(profileConfig.profiles).filter((id) => !paired.has(id));
  return [...targets, ...alone.map((profile) => ({ profile, environment: null }))];
}

/** The variables that compare-profiles reports as having no value with this profile; here they are only named. */
const undefinedOf = ({ findings }, profile) =>
  findings
    .filter(({ code, profiles }) => code === 'ENVIRONMENT_VARIABLE_UNDEFINED' && profiles.includes(profile))
    .map(({ key }) => key)
    .toSorted();

const ageText = (days) => `${Math.floor(days)} ${Math.floor(days) === 1 ? 'day' : 'days'} old`;

function captureFacts({ capturedAt, organisation, dataModel, identity, website, file }, { maxAge, now }) {
  const ageDays = Math.max(0, (now - Date.parse(capturedAt)) / DAY);
  return {
    capturedAt,
    ageDays: Math.floor(ageDays),
    age: ageText(ageDays),
    stale: ageDays > maxAge,
    organisation,
    dataModel,
    website,
    identity,
    file,
  };
}

const isCompared = (comparison, profile) =>
  profile === null || comparison.profiles.some(({ id, compared }) => id === profile && compared);

/** The capture of an environment of the selected site, or null. */
const captureOf = (cfg, environment) =>
  environment === null
    ? null
    : readCapture(cfg.stateDir, { site: cfg.siteName, environment, portal: portalOrigins(cfg)[environment] });

/** The comparison after the corrections, with those that are for this profile. */
function correctedRun(comparison, { id, ...options }) {
  const exportedName = id?.startsWith(EXPORTED) ? id.slice(EXPORTED.length) : undefined;
  return correctedComparison(comparison, { ...options, id, exportedName, fields: HOSTED_FIELDS });
}

const blocked = (target, severity, code, message) => ({
  ...target,
  compared: false,
  rows: [],
  counts: null,
  findings: [
    { severity, code, key: target.environment ?? localName(target.profile), kind: 'environment', ...target, message },
  ],
});

/**
 * Compares each of `targets` ({ profile, environment }) with the capture of its environment. A target without an
 * environment, a capture or a readable profile is reported and never counts as equal. `inputs` are those of
 * compareDeploymentProfiles, `cfg` is the selected site of the catalogue and `plainValues` the names that a person marked as
 * no secret; `strict` makes a missing capture an error, as for a target that somebody named, and `undefinedIn` names
 * the variables that have no value with the profile.
 */
export async function compareHosted(
  { cfg, profileConfig, inputs, corrections, targets, plainValues = [] },
  { maxAge = DEFAULT_MAX_AGE, strict = false, undefinedIn = false, now = Date.now() } = {},
) {
  const { stateDir, siteName: site } = cfg;
  const reads = targets.map((target) => ({ target, capture: captureOf(cfg, target.environment) }));
  const profiles = [...new Set(reads.filter(({ capture }) => capture).map(({ target }) => target.profile))];
  const exported = profiles.some((id) => id?.startsWith(EXPORTED));
  const hasProfiles = Object.keys(profileConfig.profiles).length > 0;
  // Without the export every hosted record would look like one that only the hosted site has.
  if (profiles.length && !inputs.sourceDir)
    throw new Error('This site has no portal export, so there is nothing to compare a capture with.');
  const comparison = profiles.length
    ? await compareDeploymentProfiles(profileConfig, inputs, {
        // A site without profiles has nothing to choose from.
        ids: hasProfiles ? profiles.filter((id) => id !== null && !id.startsWith(EXPORTED)) : undefined,
        undefinedIn,
        exported,
        // The export is what a run has where a section of the profiles is off.
        allSections: true,
        fields: HOSTED_FIELDS,
      })
    : null;
  for (const { capture } of reads) if (capture) assertOwnWebsite(capture, comparison.websiteId);
  const key = valueHash(stateDir);
  const runs = new Map();
  if (corrections?.files.length)
    for (const id of profiles.filter((name) => isCompared(comparison, name)))
      runs.set(id, await correctedRun(comparison, { id, profileConfig, corrections, inputs }));
  return reads.map(({ target, capture }) => {
    const { profile, environment } = target;
    const local = localName(profile);
    if (environment === null)
      return blocked(
        target,
        'info',
        'HOSTED_ENVIRONMENT_MISSING',
        `No environment of the site has the profile ${local}, so it is compared with nothing. Name one with --env.`,
      );
    if (!capture)
      return blocked(
        target,
        strict ? 'error' : 'warning',
        'HOSTED_CAPTURE_MISSING',
        `${environment} was never captured, so ${local} is compared with nothing. Run paqvilo mirage capture-configuration --site ${site} --env ${environment}.`,
      );
    const facts = captureFacts(capture, { maxAge, now });
    const read = profile === null ? { compared: true } : comparison.profiles.find(({ id }) => id === profile);
    if (!read?.compared)
      return {
        ...blocked(
          target,
          'error',
          'HOSTED_PROFILE_NOT_READ',
          `${local} is not compared: ${read?.error ?? read?.reason ?? 'the export has no such profile file'}.`,
        ),
        capture: facts,
      };
    const run = runs.get(profile) ?? null;
    // A hash that another key made says nothing.
    const hash = key?.id === capture.hashKey ? key.hash : null;
    const result = compareWithCapture(comparison, { profile, environment, capture, hash, run, plainValues });
    if (facts.stale)
      result.findings.unshift({
        severity: 'error',
        code: 'HOSTED_CAPTURE_STALE',
        key: environment,
        kind: 'environment',
        profile,
        environment,
        message: `The capture of ${environment} is ${facts.age}, more than ${maxAge} allowed. The hosted site may have changed: take a new one.`,
      });
    const undefinedVariables = undefinedOf(comparison, profile);
    const { completeKinds } = capture;
    return { ...target, compared: true, capture: facts, completeKinds, undefinedVariables, ...result };
  });
}

const reviewFacts = (row) => ({
  ...(row.twice ? { twice: row.twice } : {}),
  ...(isNotShown(row) ? { hiddenBy: row.hiddenBy } : {}),
  ...(row.difference ? { difference: row.difference } : {}),
  ...(row.grants ? { grants: row.grants } : {}),
});

/** The comparison without a value that is not to be shown, as --json prints it. */
export const hostedReport = (results) =>
  results.map(({ rows, completeKinds: _completeKinds, ...result }) => ({
    ...result,
    rows: rows.map(
      ({ key, kind, recordId, language, field, target, result, whitespace, why, binding, cells, ...row }) => ({
        key,
        kind,
        ...(recordId ? { recordId } : {}),
        ...(language ? { language } : {}),
        ...(field ? { field } : {}),
        ...(target ? { target } : {}),
        result,
        ...(whitespace ? { whitespace } : {}),
        ...reviewFacts({ result, ...row }),
        ...(why ? { why } : {}),
        ...(binding ? { binding } : {}),
        ...(row.correction ? { correction: row.correction } : {}),
        ...(row.unrepaired ? { unrepaired: row.unrepaired } : {}),
        ...(row.unclassified && cells ? { unclassified: true } : {}),
        ...(cells ? { local: cells.local, hosted: cells.hosted } : {}),
      }),
    ),
  }));

/** What `lense doctor` says: each environment with a profile, the age of its capture and the number of differences. */
export async function hostedSummary(
  cfg,
  { profileConfig, inputs, corrections, plainValues },
  { now = Date.now() } = {},
) {
  const config = profileConfig ?? { profiles: {} };
  const targets = hostedTargets(config, cfg.site.environments).filter(({ environment }) => environment !== null);
  const hasProfile = targets.some(({ profile }) => profile !== null);
  if (!hasProfile && !targets.some(({ environment }) => captureOf(cfg, environment))) return null;
  const results = await compareHosted(
    { cfg, profileConfig: config, inputs, corrections, plainValues, targets },
    { now },
  );
  return {
    captures: results.map(({ environment, profile, compared, capture, counts, findings }) => ({
      environment,
      profile,
      compared,
      ...(capture ? { capturedAt: capture.capturedAt, age: capture.age, stale: capture.stale } : {}),
      ...(counts ? { differences: counts.open, corrected: counts.corrected } : {}),
      ...(!compared && capture ? { reason: findings[0].message } : {}),
    })),
  };
}

/** The path of a capture as reports and evidence name it: from the folder of the catalogue. */
export const captureName = (file, stateDir) => path.relative(path.dirname(stateDir), file).replaceAll('\\', '/');
