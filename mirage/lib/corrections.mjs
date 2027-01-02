// The files of the setting mirage.corrections: reading them, and refusing an entry that cannot be checked. What an entry
// does to the records is in lib/corrections-apply.mjs, what the reports say about it in lib/corrections-report.mjs.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import YAML from '../../lense/yaml-lazy.mjs';
import { literalSecretRule } from '../../lense/analysis/record-rules.mjs';
import { accessSettingOfVariable, decidesAccess } from './access-facts.mjs';
import { expectedKeys, nameChoices } from './close-matches.mjs';
import {
  LOCAL_TARGETS,
  isLocalChange,
  isLocalTarget,
  localAccessChange,
  localTexts,
  readLocalChange,
} from './corrections-targets.mjs';
import { extendedProfiles } from './deployment-profiles.mjs';
import { COMPONENT_KINDS, componentIdField, kindOfTable, unprefixedField } from './portal-component-types.mjs';

const CHANGES = ['set', 'replace', 'include', 'exclude', 'active', 'create'];
const PURPOSES = ['matches-live', 'fixes-defect', 'local-only'];
const ENTRY_KEYS = [
  'id',
  'purpose',
  'profiles',
  'reason',
  'defect',
  'evidence',
  'changesAccess',
  'optional',
  'target',
  'targets',
  'field',
  'expect',
  ...CHANGES,
];
/** The table word of a Solution environment variable. */
export const VARIABLE = 'environmentVariable';
/** What the entry for one variable of `targets` can state itself, beside what it has from the entry around it. */
const MEMBER_KEYS = ['expect', 'set', 'create', 'changesAccess', 'optional'];
const VARIABLE_NAME = /^[A-Za-z][\w.-]*$/;
const TABLES = [
  ...new Set([
    ...Object.values(COMPONENT_KINDS),
    'website',
    'websitelanguage',
    'urlhistory',
    'ad',
    'poll',
    'polloption',
  ]),
];
const DEFAULT_FIELDS = {
  contentsnippet: 'value',
  sitesetting: 'value',
  webtemplate: 'source',
  webfile: 'filecontent',
  webpage: 'copy',
  [VARIABLE]: 'value',
};
const WITH_LANGUAGE = new Set(['contentsnippet', 'webpage']);
// What the importer needs before it serves a new record of a table; another table needs at least one field.
const CREATE_FIELDS = {
  contentsnippet: ['value'],
  sitesetting: ['value'],
  webtemplate: ['source'],
  sitemarker: ['pageid'],
  // Without filecontent it is a web file without content, which capture-web-files can read.
  webfile: ['partialurl', 'parentpageid'],
  webpage: ['partialurl', 'parentpageid', 'pagetemplateid'],
  weblink: ['weblinksetid'],
  redirect: ['inboundurl'],
  shortcut: ['parentpage_webpageid'],
};
// What the content page of one language needs: the rest is that of its root page.
const CONTENT_PAGE_FIELDS = ['rootwebpageid'];
// Their name is a label that several can share, so a new record with an id is told from the others by the id.
const LABELLED = new Set(['webpage', 'webfile', 'tablepermission', 'webpageaccesscontrolrule', 'websiteaccess']);
const NOT_CREATED = new Set(['website', 'websitelanguage', VARIABLE]);
const GUID = /^\{?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\}?$/i;
const RESERVED = new Set(['id', 'kind', 'constructor', 'prototype']);

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = (value) => typeof value === 'string' && value.trim() !== '';
const isScalar = (value) => ['string', 'number', 'boolean'].includes(typeof value);
const isUnique = (values) => new Set(values).size === values.length;
export const isRecordId = (value) => GUID.test(value);
export const sha256 = (value) => createHash('sha256').update(value).digest('hex');

const refuseCorrection = (message, details, cause) => {
  throw Object.assign(new Error(message, { cause }), { status: 400, code: 'InvalidCorrections', details });
};

/** Whether an entry creates the content page of one language, not a root page. */
export const createsContentPage = ({ target, create }) =>
  target.table === 'webpage' && create?.fields.isroot?.literal === false;
/** Whether an entry creates a record that only its id tells from others of its name. */
export const isToldById = ({ target, create }) => Boolean(create?.id) && LABELLED.has(target.table);
/** What a comparison needs beside the row of such an entry: `createdId`. */
export const createdIdOf = (entry) => (isToldById(entry) ? { createdId: entry.create.id } : {});

/** The ids of a correction's `profiles` that select it for `profile`: the active profile and those it extends. */
const correctionProfileIds = (profileConfig, profile) =>
  profile == null ? [] : [profile, ...extendedProfiles(profileConfig, profile)];

/** Whether an entry belongs to `profile` (null: none is active). An entry without `profiles` belongs to every one. */
export const selectsProfile = (entry, profileConfig, profile) =>
  !entry.profiles || correctionProfileIds(profileConfig, profile).some((id) => entry.profiles.includes(id));

const isOutside = (root, file) => {
  const relative = path.relative(root, file);
  return relative.startsWith('..') || path.isAbsolute(relative);
};

// A pipe is refused as no file, so opening one must not wait for its writer.
const READ_ONLY = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);

/** The real path and the bytes of a file below `root`; a link that leads out of it is refused like any other path outside. */
export async function readFileBelow(root, file, refuse, shown) {
  let real;
  try {
    real = await fs.realpath(file);
  } catch (error) {
    return refuse(`${shown} cannot be read (${error.code ?? 'error'}).`, error);
  }
  if (isOutside(await fs.realpath(root), real)) return refuse(`${shown} is outside the folder of the configuration.`);
  const handle = await fs.open(real, READ_ONLY);
  try {
    if (!(await handle.stat()).isFile()) return refuse(`${shown} is not a file.`);
    return { real, bytes: await handle.readFile() };
  } finally {
    await handle.close();
  }
}

/** The list under the one key `key` of a YAML or JSON text; `refuse` gets the message of a document that is something else. */
export function listDocument(text, file, key, refuse) {
  let document;
  try {
    document = /\.json$/i.test(file) ? JSON.parse(text.replace(/^\uFEFF/, '')) : YAML.parse(text);
  } catch (error) {
    const line = error.linePos?.[0]?.line;
    const place = line ? ` (line ${line})` : '';
    return refuse(`is not valid JSON or YAML${place}.`, error);
  }
  if (!isObject(document) || Object.keys(document).some((name) => name !== key))
    return refuse(`must be an object with the one key ${key}.`);
  if (!Array.isArray(document[key])) return refuse(`needs a list under ${key}.`);
  return document[key];
}

export function checkKeys(value, allowed, label, refuse) {
  if (!isObject(value)) refuse(`${label} must be an object.`);
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown !== undefined) refuse(`${label} has the unknown key '${unknown}'${expectedKeys(allowed)}.`);
}

function targetOf(value, refuse) {
  if (!isObject(value)) return refuse('target must name one table and its record.');
  const { language, ...tables } = value;
  const [word, ...others] = Object.keys(tables);
  if (!word || others.length) return refuse('target must name exactly one table and its record.');
  const isLocal = word === VARIABLE || isLocalTarget(word);
  const table = isLocal ? word : kindOfTable(unprefixedField(word).toLowerCase());
  if (!isLocal && !TABLES.includes(table))
    return refuse(
      `target names the unknown table '${word}'. ${nameChoices(word, [...TABLES, VARIABLE, ...LOCAL_TARGETS], 'tables')}`,
    );
  const record = tables[word];
  if (!isText(record)) return refuse(`target.${word} must be the name or the id of one record, in quotation marks.`);
  if (record.includes('*')) return refuse(`target.${word} must name one record; a wildcard is not supported.`);
  if (language === undefined) return { table, record };
  if (!WITH_LANGUAGE.has(table) || !(isText(language) || Number.isInteger(language)))
    return refuse('target.language must be the code, name or id of a language, for a contentsnippet or a webpage.');
  return { table, record, language: String(language) };
}

function fieldName(value, label, refuse) {
  const field = typeof value === 'string' ? unprefixedField(value.toLowerCase()) : '';
  if (unprefixedField(field) !== field) return refuse(`${label} has two prefixes.`);
  if (field === 'statecode') return refuse(`${label} cannot be statecode: use active.`);
  if (!/^[a-z]\w*$/.test(field) || RESERVED.has(field)) return refuse(`${label} must be the name of a column.`);
  return field;
}

function fieldOf(entry, change, target, refuse) {
  if (entry.field !== undefined && ['active', 'create'].includes(change))
    return refuse(`field does not go with ${change}.`);
  if (change === 'active') return 'statecode';
  if (change === 'create') return null;
  if (entry.field === undefined)
    return DEFAULT_FIELDS[target.table] ?? refuse(`field is required for the table ${target.table}.`);
  if (target.table === VARIABLE) return refuse('field does not go with an environment variable.');
  const field = fieldName(entry.field, 'field', refuse);
  if (field === `${target.table}id` || field === componentIdField(target.table))
    return refuse('field cannot be the id of the record.');
  return field;
}

const ANY_TARGETS = 'a portal record, an environment variable or a connection reference';

/**
 * Refuses `expect: any` where it is not meant: only a local-only entry goes without a guard, because the other purposes
 * say something about the source. A flow, a plug-in step and an application user need their value.
 */
function checkAnyExpect(entry, change, { table }, refuse) {
  if (change !== 'set' || entry.expect !== 'any') return;
  if (isLocalTarget(table) && table !== 'connectionReference')
    refuse(
      `expect: any goes with ${ANY_TARGETS}, not with ${table}.` +
        (table === 'flow' ? ' For the text any write expect: { json: any }.' : ''),
    );
  if (entry.purpose !== 'local-only')
    refuse(
      `expect: any goes with purpose: local-only alone. State the value that the source has now; for the text any write expect: { sha256: ${sha256('any')} }.`,
    );
}

const BORROWED = {
  file: isText,
  profile: isText,
  export: (value) => value === true,
  sha256: (value) => typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value),
};

/** A stated value: `{ literal }`, or `{ file }`, `{ profile }`, `{ export }`, `{ sha256 }` as the entry gives it, or `{ any }`. */
function valueOf(value, label, forms, refuse) {
  if (value === 'any' && forms.includes('any')) return { any: true };
  if (isScalar(value) || (value === null && forms.includes('null'))) return { literal: value };
  if (forms.includes('file') && isObject(value) && Object.hasOwn(value, 'file') && Object.hasOwn(value, 'sha256')) {
    checkKeys(value, ['file', 'sha256'], label, refuse);
    if (!isText(value.file)) return refuse(`${label}.file must be a path.`);
    if (!BORROWED.sha256(value.sha256)) return refuse(`${label}.sha256 must have 64 hexadecimal digits.`);
    // Keep expect: { sha256 } (the value in the export) distinct from a check of the file itself.
    return { file: value.file, fileHash: value.sha256.toLowerCase() };
  }
  const [form, ...others] = Object.keys(isObject(value) ? value : {});
  if (others.length || !forms.includes(form) || !BORROWED[form]?.(value[form])) {
    const objects = forms.filter((name) => !['null', 'any'].includes(name)).map((name) => `{ ${name}: … }`);
    return refuse([`${label} must be a text, a number, true or false`, ...objects].join(', or ') + '.');
  }
  return { [form]: value[form] };
}

function replacements(value, refuse) {
  if (!Array.isArray(value) || !value.length) return refuse('replace must be a list of { find, with }.');
  return value.map((step, index) => {
    const label = `replace[${index}]`;
    if (isObject(step) && (Object.hasOwn(step, 'after') || Object.hasOwn(step, 'before')))
      return replacementBetween(step, label, refuse);
    checkKeys(step, ['find', 'with', 'count'], label, refuse);
    const { find, with: wanted, count = 1 } = step;
    if (typeof find !== 'string' || !find) return refuse(`${label}.find must be the text to replace.`);
    if (typeof wanted !== 'string') return refuse(`${label}.with must be a text; use '' to remove what was found.`);
    if (normalizedText(find) === normalizedText(wanted)) return refuse(`${label} replaces a text by itself.`);
    if (!Number.isInteger(count) || count < 1) return refuse(`${label}.count must be a whole number from 1.`);
    return { find: normalizedText(find), with: normalizedText(wanted), count };
  });
}

/** A step that replaces what lies between two texts, whatever it is; both of them stay. */
function replacementBetween(step, label, refuse) {
  checkKeys(step, ['after', 'before', 'with'], label, refuse);
  for (const key of ['after', 'before'])
    if (typeof step[key] !== 'string' || !step[key].trim())
      return refuse(`${label} needs after and before: the texts that enclose what is replaced.`);
  if (typeof step.with !== 'string')
    return refuse(`${label}.with must be a text; use '' to remove what lies between the two texts.`);
  const [after, before, wanted] = [step.after, step.before, step.with].map(normalizedText);
  if (wanted.includes(after) || wanted.includes(before))
    return refuse(`${label}.with contains after or before; each of them must occur once in the source.`);
  return { after, before, with: wanted };
}

/** Whether a field links web roles: its members are records, which an entry names by id or by name. */
export const isRoleField = (field) => /webrole/.test(field ?? '');

function listedItems(value, change, field, refuse) {
  const valid = Array.isArray(value) && value.length && isUnique(value) && value.every((item) => isText(item));
  if (isRoleField(field)) {
    if (!valid || value.includes('*'))
      return refuse(`${change} must be a list of distinct web roles, each by its name or id.`);
  } else if (!valid || value.some((item) => /[\s,*]/.test(item)))
    return refuse(`${change} must be a list of distinct names, each without spaces, commas and wildcards.`);
  return value;
}

const createdValueOf = (content, label, refuse) =>
  Array.isArray(content) && content.every(isScalar) ? { literal: content } : valueOf(content, label, ['file'], refuse);

function createdFields(value, target, refuse) {
  const { table, record } = target;
  if (NOT_CREATED.has(table)) return refuse(`create does not go with the table ${table}.`);
  if (isRecordId(record))
    return refuse('create needs the name of the new record in target; put its id into create.id.');
  if (!isObject(value)) return refuse('create must be an object with the fields of the new record.');
  const { id, ...given } = value;
  if (id !== undefined && !(typeof id === 'string' && isRecordId(id))) return refuse('create.id must be a GUID.');
  const fields = {};
  for (const [key, content] of Object.entries(given)) {
    const field = fieldName(key, `create.${key}`, refuse);
    if (field === 'name') return refuse('create.name is the name in target.');
    fields[field] = createdValueOf(content, `create.${key}`, refuse);
  }
  const isContent = createsContentPage({ target, create: { fields } });
  const needed = isContent ? CONTENT_PAGE_FIELDS : (CREATE_FIELDS[table] ?? []);
  const missing = needed.filter((field) => !Object.hasOwn(fields, field));
  if (missing.length) return refuse(`create needs ${missing.join(', ')} for a ${table}.`);
  if (isContent && !target.language) return refuse('create needs target.language for the content page of a webpage.');
  if (!Object.keys(fields).length) return refuse('create needs at least one field.');
  return { id: id?.replace(/[{}]/g, '').toLowerCase(), fields };
}

function changeOf(entry, target, refuse) {
  const stated = CHANGES.filter((name) => Object.hasOwn(entry, name));
  if (stated.length !== 1) return refuse(`needs exactly one of ${CHANGES.join(', ')}.`);
  const [change] = stated;
  if (change !== 'set' && Object.hasOwn(entry, 'expect')) return refuse(`expect does not go with ${change}.`);
  checkAnyExpect(entry, change, target, refuse);
  if (isLocalChange(target.table, change) || isLocalTarget(target.table))
    return readLocalChange(entry, change, target, { refuse, checkKeys, valueOf, replacements, isScalar, isRecordId });
  if (target.table === VARIABLE && change !== 'set')
    return refuse(`an environment variable takes set or create, not ${change}.`);
  if (change === 'set') {
    if (!Object.hasOwn(entry, 'expect')) return refuse('set needs expect: the value that the source has now.');
    return {
      change,
      set: valueOf(entry.set, 'set', ['file', 'profile', 'export'], refuse),
      expect: valueOf(entry.expect, 'expect', ['any', 'null', 'file', 'profile', 'export', 'sha256'], refuse),
    };
  }
  if (change === 'replace') return { change, replace: replacements(entry.replace, refuse) };
  if (change === 'include' || change === 'exclude') {
    const field = fieldOf(entry, change, target, refuse);
    return { change, [change]: listedItems(entry[change], change, field, refuse) };
  }
  if (change === 'create') return { change, create: createdFields(entry.create, target, refuse) };
  if (typeof entry.active !== 'boolean') return refuse('active must be true or false.');
  return { change, active: entry.active };
}

function checkExplanation(entry, refuse) {
  if (!PURPOSES.includes(entry.purpose)) refuse(`purpose must be ${PURPOSES.join(', ')}.`);
  if (!isText(entry.reason)) refuse('needs a reason.');
  for (const key of ['defect', 'evidence'])
    if (entry[key] !== undefined && !isText(entry[key]) && !Number.isInteger(entry[key]))
      refuse(`${key} must be a text, a link or a number.`);
  if (entry.purpose === 'fixes-defect' && entry.defect === undefined)
    refuse('needs defect: the link or number under which the owners of the portal know it.');
  if (entry.purpose === 'matches-live' && entry.evidence === undefined)
    refuse('needs evidence: where and when it was seen on the hosted site.');
  for (const key of ['changesAccess', 'optional'])
    if (!['undefined', 'boolean'].includes(typeof entry[key])) refuse(`${key} must be true or false.`);
  if (entry.optional && entry.changesAccess)
    refuse('optional does not go with changesAccess: a run without the file would silently have another access.');
}

function profilesOf(value, configured, refuse) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.length || !value.every(isText) || !isUnique(value))
    return refuse('profiles must be a list of distinct profile ids.');
  if (configured.length)
    for (const id of value)
      if (!configured.includes(id))
        return refuse(`profiles names '${id}'. ${nameChoices(id, configured, 'deployment profiles')}`);
  return value;
}

/**
 * The entries of `raw` as `{ stated, group }`: itself, or with `targets` one for each environment variable, with the id
 * `<id>:<variable>`. A list gives all of them the same change; in a map each states what is its own, over what the entry
 * states for all.
 */
function entriesOf(raw, refuse) {
  if (!isObject(raw) || !Object.hasOwn(raw, 'targets')) return [{ stated: raw }];
  const { targets, ...shared } = raw;
  if (Object.hasOwn(raw, 'target')) refuse('needs target or targets, not both.');
  if (!isObject(targets) || Object.keys(targets).join() !== VARIABLE)
    return refuse(`targets takes ${VARIABLE} alone; write one entry for each other record.`);
  const variables = targets[VARIABLE];
  const members = isObject(variables) ? variables : {};
  const names = Array.isArray(variables) ? variables : Object.keys(members);
  if (!names.length || !names.every((name) => typeof name === 'string' && VARIABLE_NAME.test(name)))
    return refuse(`targets.${VARIABLE} must be a list of schema names, or a map of them with what each one states.`);
  if (!isUnique(names.map((name) => name.toLowerCase()))) return refuse(`targets.${VARIABLE} names a variable twice.`);
  return names.map((name) => ({
    group: raw.id,
    stated: {
      ...shared,
      ...memberOf(members[name] ?? null, name, shared, refuse),
      id: `${raw.id}:${name}`,
      target: { [VARIABLE]: name },
    },
  }));
}

function memberOf(value, name, shared, refuse) {
  if (value === null) return {};
  checkKeys(value, MEMBER_KEYS, `targets.${VARIABLE}.${name}`, refuse);
  return isObject(value.create) && isObject(shared.create)
    ? { ...value, create: { ...shared.create, ...value.create } }
    : value;
}

function readEntry(raw, { file, group, configured, refuse }) {
  checkKeys(raw, ENTRY_KEYS, 'the entry', refuse);
  checkExplanation(raw, refuse);
  const target = targetOf(raw.target, refuse);
  const change = changeOf(raw, target, refuse);
  const field = change.field === undefined ? fieldOf(raw, change.change, target, refuse) : change.field;
  if (raw.optional && !statedValues(change).some((value) => value.file !== undefined))
    refuse('optional goes with an entry that names a file, such as set: { file: … }.');
  return {
    id: raw.id,
    ...(group === undefined ? {} : { group }),
    purpose: raw.purpose,
    reason: raw.reason.trim(),
    ...(raw.defect === undefined ? {} : { defect: String(raw.defect) }),
    ...(raw.evidence === undefined ? {} : { evidence: String(raw.evidence) }),
    profiles: profilesOf(raw.profiles, configured, refuse),
    changesAccess: raw.changesAccess === true,
    ...(raw.optional ? { optional: true } : {}),
    file,
    target,
    ...change,
    field,
  };
}

const refuseAccess = (refuse, why = '') =>
  refuse(`changes who may read or write${why}. State changesAccess: true after checking that this is meant.`);

const statedName = ({ set }) => set?.content?.toString('utf8') ?? set?.literal ?? '';

/**
 * Refuses an entry whose target or field decides access and that does not say so; `name` is the record's own once it is
 * known. What the change made of the record is checked after it (corrections-apply.mjs).
 */
export function checkAccess(entry, name, refuse = entryRefusal(entry)) {
  if (entry.changesAccess) return;
  const { table } = entry.target;
  if (isLocalChange(table, entry.change)) {
    const why = localAccessChange(entry);
    if (why) refuse(`${why}. State changesAccess: true after checking that this is meant.`);
    return;
  }
  const isNew = entry.change === 'create';
  const fields = isNew ? Object.keys(entry.create.fields) : [entry.field];
  const names = [name, ...(entry.field === 'name' ? [String(statedName(entry))] : [])];
  if (names.some((item) => decidesAccess(table, item, fields, { isNew }))) refuseAccess(refuse);
}

/** Refuses an entry after which a record says something else about access, without the entry saying so. */
export function checkAccessResult(entry, before, after) {
  if (!entry.changesAccess && before !== after) refuseAccess(entryRefusal(entry));
}

/**
 * Refuses an entry whose file is missing when the file could change access: `isAccess` says whether the field it would
 * change does on the record that was found. Nobody would see it before the file is there.
 */
export function checkMissingFile(entry, isAccess) {
  if (isAccess) refuseAccess(entryRefusal(entry));
}

/** Refuses a variable entry of a run when a setting that decides access takes its value from the variable. */
export function checkVariableAccess(entry, bindings) {
  const setting = entry.changesAccess ? undefined : accessSettingOfVariable(bindings, entry.target.record);
  if (setting) refuseAccess(entryRefusal(entry), `: the setting ${setting} takes its value from this variable`);
}

const statedValues = ({ set, expect, create }) => [set, expect, ...Object.values(create?.fields ?? {})].filter(Boolean);

const referencedFile = (entry, name) => path.resolve(path.dirname(entry.file), name);
/** The absolute paths of the files that an entry reads, whether they exist or not. */
export const correctionFiles = (entry) => [
  ...new Set(statedValues(entry).flatMap(({ file }) => (file === undefined ? [] : referencedFile(entry, file)))),
];

/** Every text that the entry itself or a file it names holds. */
const ownTexts = (entry) => [
  ...statedValues(entry).map(({ content, literal }) => content?.toString('utf8') ?? String(literal ?? '')),
  ...(entry.replace ?? []).flatMap((step) => [step.find ?? '', step.with]),
  ...(isLocalChange(entry.target.table, entry.change) ? localTexts(entry) : []),
];

/** Refuses a secret that is written into an entry; `name` is the record's own once it is known. */
export function checkSecrets(entry, name, refuse = entryRefusal(entry)) {
  const setting = entry.target.table === 'sitesetting' ? name : '';
  for (const text of ownTexts(entry)) {
    const rule = literalSecretRule(setting, text);
    if (rule) refuse(`holds a secret as text (${rule}). Use the secrets setting.`);
  }
}

export const entryRefusal = (entry) => (message, cause) =>
  refuseCorrection(`Correction '${entry.id}' (${path.basename(entry.file)}): ${message}`, { id: entry.id }, cause);

/**
 * Reads the files that an entry names, from the folder of the file that declares it. An `optional` entry notes the first
 * one that does not exist as `missingFile`: it then changes nothing, and what it could change is checked all the same.
 */
async function readReferences(entry, root, refuse) {
  for (const value of statedValues(entry)) {
    if (value.file === undefined) continue;
    const file = referencedFile(entry, value.file);
    if (entry.optional && (await isMissing(file))) {
      if (isOutside(await fs.realpath(root), file))
        refuse(`file ${value.file} is outside the folder of the configuration.`);
      entry.missingFile ??= { name: value.file, path: file };
      continue;
    }
    const { real, bytes } = await readFileBelow(root, file, refuse, `file ${value.file}`);
    if (value.fileHash && sha256(bytes) !== value.fileHash)
      refuse(`file ${value.file} does not match its sha256. Check the download and its source.`);
    value.path = real;
    value.content = bytes;
  }
}

const isMissing = (file) =>
  fs.stat(file).then(
    () => false,
    ({ code }) => code === 'ENOENT',
  );

const targetKey = (entry) => {
  const { table, record, language } = entry.target;
  const id = isToldById(entry) ? entry.create.id : null;
  return JSON.stringify([table, record.toLowerCase(), language ?? null, id]);
};

/** Why two entries for one record cannot both apply, or null. */
export function correctionConflict(first, second) {
  if ([first, second].some(({ change }) => change === 'create')) return 'one of them creates the record';
  if (first.target.table === 'flow' && first.field !== second.field) {
    const isNested = [`${first.field}/`, `${second.field}/`].some((parent, index) =>
      [second, first][index].field.startsWith(parent),
    );
    return isNested ? 'one changes a value inside the value of the other' : null;
  }
  if (first.field !== second.field) return null;
  const opposed = [first, second].find((entry) => entry.exclude);
  const added = new Set([first, second].flatMap((entry) => entry.include ?? []).map((item) => item.toLowerCase()));
  if (opposed?.exclude.some((item) => added.has(item.toLowerCase()))) return 'one adds what the other removes';
  return [first, second].some(({ change }) => ['set', 'active'].includes(change)) ? `both change ${first.field}` : null;
}

function refuseConflicts(entries, profileConfig, configured) {
  const profiles = configured.length ? configured : entries.flatMap((entry) => entry.profiles ?? []);
  for (const profile of [null, ...new Set(profiles)]) {
    const selected = entries.filter((entry) => selectsProfile(entry, profileConfig, profile));
    for (const group of Map.groupBy(selected, targetKey).values()) refuseConflictingPair(group);
  }
}

function refuseConflictingPair(group) {
  for (const [index, entry] of group.entries())
    for (const earlier of group.slice(0, index)) {
      const conflict = correctionConflict(earlier, entry);
      if (conflict) entryRefusal(entry)(`conflicts with '${earlier.id}': ${conflict}.`);
    }
}

function checkBorrowedProfiles(entry, profileConfig, configured, refuse) {
  if (!profileConfig) return;
  for (const { profile } of statedValues(entry))
    if (profile !== undefined && !configured.includes(profile))
      refuse(`takes a value from the profile '${profile}'. ${nameChoices(profile, configured, 'deployment profiles')}`);
}

async function readFileEntries(file, { root, profileConfig, configured }) {
  const name = path.basename(file);
  const refuseFile = (message, cause) => refuseCorrection(`Corrections file ${name} ${message}`, { file: name }, cause);
  const { real, bytes } = await readFileBelow(
    root,
    file,
    (message, cause) => refuseCorrection(message, { file: name }, cause),
    `Corrections file ${name}`,
  );
  const text = bytes.toString('utf8');
  const entries = [];
  const ids = [];
  for (const [index, raw] of listDocument(text, file, 'corrections', refuseFile).entries()) {
    const id = isObject(raw) ? raw.id : undefined;
    if (typeof id !== 'string' || !/^[A-Za-z0-9][\w.-]*$/.test(id))
      refuseFile(`entry ${index + 1} needs an id of letters, digits, dots, hyphens and underscores.`);
    ids.push({ id, file });
    for (const { stated, group } of entriesOf(raw, entryRefusal({ id, file }))) {
      const refuse = entryRefusal({ id: stated.id, file });
      const entry = readEntry(stated, { file: real, group, configured, refuse });
      checkBorrowedProfiles(entry, profileConfig, configured, refuse);
      await readReferences(entry, root, refuse);
      checkAccess(entry, entry.target.record, refuse);
      checkSecrets(entry, entry.target.record, refuse);
      entries.push(entry);
    }
  }
  return { file: real, revision: sha256(text), entries, ids };
}

/**
 * Reads and checks the corrections files of a configuration (`resolveCorrections`): `{ entries, files, revisions }`.
 * `files` are the files themselves and those they name; `revisions` maps each of them to the hash of its content, and an
 * optional one that is missing to null. Throws `InvalidCorrections` for the first entry that is refused. With
 * `profileConfig` (`resolveDeploymentProfiles`), an entry that names a profile the configuration does not have is refused
 * too.
 */
export async function readCorrections({ files, root }, { profileConfig } = {}) {
  const configured = Object.keys(profileConfig?.profiles ?? {});
  const read = [];
  for (const file of files) read.push(await readFileEntries(file, { root, profileConfig, configured }));
  const entries = read.flatMap((item) => item.entries);
  const seen = new Set();
  for (const stated of read.flatMap((item) => item.ids)) {
    if (seen.has(stated.id)) entryRefusal(stated)('the id is used twice.');
    seen.add(stated.id);
  }
  refuseConflicts(entries, profileConfig, configured);
  const revisions = new Map(read.map(({ file, revision }) => [file, revision]));
  for (const value of entries.flatMap(statedValues)) if (value.path) revisions.set(value.path, sha256(value.content));
  // A file that is not there is watched too, so that the entry applies as soon as it is.
  for (const { missingFile } of entries) if (missingFile) revisions.set(missingFile.path, null);
  return { entries, files: [...revisions.keys()], revisions };
}

/** A text with the line ends of every checkout, so that a guard written on one machine holds on another. */
export const normalizedText = (text) => text.replaceAll('\r\n', '\n');

/** Whether a comma-separated list is the wildcard. Beside other items a star names nothing (webapi-policy.mjs). */
export const namesEverything = (list) => String(list ?? '').trim() === '*';
