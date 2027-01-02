// Applies the entries of the corrections files to the records of one import, and to the environment variables of a
// deployment profile. Each entry states what it expects to find; one that does not find it changes nothing and says why.
import { accessFacts, saysAccess } from './access-facts.mjs';
import { PAGE_CONTENT, portalField, portalRecordId } from './portal-field.mjs';
import { sourceRecordId } from './source-record-id.mjs';
import { applyConnection } from './corrections-connections.mjs';
import { correctionStage } from './corrections-targets.mjs';
import { closeMatches } from './close-matches.mjs';
import { comparableContent } from './web-file-content.mjs';
import { tableLinks, unstatedLinkTable } from './record-links.mjs';
import {
  VARIABLE,
  checkAccess,
  checkAccessResult,
  checkMissingFile,
  checkSecrets,
  checkVariableAccess,
  correctionConflict,
  createsContentPage,
  entryRefusal,
  isRecordId,
  isRoleField,
  isToldById,
  namesEverything,
  normalizedText,
  selectsProfile,
  sha256,
} from './corrections.mjs';

const isActive = (record) => Number(portalField(record, 'statecode', 0)) !== 1;
const changed = (message) => ({ status: 'source-changed', message });
const unneeded = (message, detail) => ({ status: 'not-needed', message, detail });

/** Every value as one text with plain line ends; an empty value equals an absent one. */
function comparable(value) {
  if (value == null) return '';
  return normalizedText(Array.isArray(value) ? JSON.stringify(value.map(String)) : String(value));
}
const bytesOf = (value) => (Buffer.isBuffer(value) ? value : Buffer.from(String(value ?? ''), 'utf8'));
/** Whether two values of `record` are equal. Bytes are the content of a web file: in one that is no text, line ends count. */
function same(first, second, record) {
  const values = [first, second];
  const [one, other] = values.some((value) => Buffer.isBuffer(value))
    ? values.map((value) => comparableContent(record, bytesOf(value)))
    : values.map((value) => comparable(value));
  return one === other;
}
const textOf = (value) => normalizedText(Buffer.isBuffer(value) ? value.toString('utf8') : String(value ?? ''));

function hasHash(value, hash, record) {
  const plain = Buffer.isBuffer(value)
    ? Buffer.from(comparableContent(record, value), 'latin1')
    : normalizedText(String(value ?? ''));
  return [bytesOf(value), plain].some((item) => sha256(item) === hash.toLowerCase());
}

/** Why a part of these bytes cannot be changed, or null. Other encodings would lose what UTF-8 cannot read. */
const notText = (value) =>
  Buffer.isBuffer(value) && !Buffer.from(value.toString('utf8')).equals(value)
    ? changed('The file is not UTF-8 text, so a part of it cannot be changed. Replace the whole file with set.')
    : null;

/** What a report shows of a value: bytes that are no text by their size. */
function shownValue(value) {
  if (value == null) return null;
  if (Buffer.isBuffer(value) && value.includes(0)) return `(${value.length} bytes)`;
  return Array.isArray(value) ? value.join(', ') : textOf(value);
}

/** `value` in the type of the value it replaces: a YAML text 'true' for a column that holds true. */
function typedLike(present, value) {
  if (typeof value !== 'string') return value;
  if (typeof present === 'boolean' && /^(?:true|false)$/i.test(value)) return value.toLowerCase() === 'true';
  return typeof present === 'number' && value.trim() !== '' && Number.isFinite(Number(value)) ? Number(value) : value;
}

const named = (records, name) => records.filter((record) => record.name === name || record._originalName === name);

async function languageIds(language, state) {
  const wanted = language.toLowerCase();
  return (await state.languages())
    .filter((item) => [item.id, item.name, item.code, item.lcid].some((key) => String(key).toLowerCase() === wanted))
    .map((item) => item.id);
}

async function inLanguage(records, language, field, state) {
  const ids = await languageIds(language, state);
  return records.filter((record) => ids.includes(portalRecordId(portalField(record, field))));
}

const isRootPage = (record) => portalField(record, 'isroot', true) !== false;

async function pagesFor(records, { field, target }, state) {
  if (!target.language && !PAGE_CONTENT.has(field)) return records.filter(isRootPage);
  const contents = records.filter((record) => !isRootPage(record));
  if (target.language) return inLanguage(contents, target.language, 'webpagelanguageid', state);
  return contents.length ? contents : records;
}

/** The records that a target names. An active one goes before inactive ones of its name, as it does on the site. */
async function targetRecords(entry, state) {
  const { table, record: key, language } = entry.target;
  if (table === 'website') {
    const site = state.website();
    return [site].filter((item) => (isRecordId(key) ? portalRecordId(key) === state.websiteId() : item?.name === key));
  }
  const ofTable = state.records.filter((record) => record.kind === table);
  if (isRecordId(key)) return ofTable.filter((record) => record.id === portalRecordId(key));
  let found = named(ofTable, key);
  if (table === 'webpage') found = await pagesFor(found, entry, state);
  else if (language) found = await inLanguage(found, language, 'contentsnippetlanguageid', state);
  const active = found.filter(isActive);
  return entry.change !== 'active' && active.length === 1 ? active : found;
}

async function targetRecord(entry, state) {
  const { table, record, language } = entry.target;
  const found = await targetRecords(entry, state);
  if (found.length === 1) return { record: found[0] };
  const where = language ? ` in the language ${language}` : '';
  if (!found.length) return { message: `The export has no ${table} ${record}${where}.` };
  const choose = ['contentsnippet', 'webpage'].includes(table) ? 'its id or a language' : 'its id';
  return { message: `The export has ${found.length} records ${table} ${record}${where}; name one by ${choose}.` };
}

/** The value that `stated` means for this record, or undefined when the profile or the export has no such record. */
async function resolved(stated, { record, field }, state) {
  if (stated.content) return record.kind === 'webfile' ? stated.content : stated.content.toString('utf8');
  if (Object.hasOwn(stated, 'literal')) return stated.literal;
  const source = stated.profile === undefined ? await state.exported() : await state.profile(stated.profile);
  const kept = state.recordIn(source, record);
  return kept && source.read(kept, field);
}

const origins = ({ profile }) => (profile === undefined ? 'the export' : `the profile ${profile}`);

async function applySet(entry, record, state) {
  const { field, set, expect } = entry;
  const present = await state.read(record, field);
  const wanted = await resolved(set, { record, field }, state);
  if (wanted === undefined) return changed(`${origins(set)} does not have the record, so there is no value to take.`);
  const detail = { present: shownValue(present), wanted: shownValue(wanted) };
  if (same(present, wanted, record)) return unneeded('The source already has the wanted value.', detail);
  const holds = expect.any || (await isExpected(expect, present, { record, field }, state));
  if (Array.isArray(present) && !Array.isArray(wanted)) return { ...changed(LIST_FIELD), detail };
  if (!holds) return { ...changed('The source has neither the expected nor the wanted value.'), detail };
  await state.write(record, field, typedLike(present, wanted), entry);
  return { status: 'applied', detail };
}

async function isExpected(expect, present, place, state) {
  if (expect.sha256) return hasHash(present, expect.sha256, place.record);
  const expected = await resolved(expect, place, state);
  return expected !== undefined && same(present, expected, place.record);
}

const LIST_FIELD = 'The field holds a list, not a text. Use include or exclude to add or remove one member.';

/** Why a replace cannot change this value, or null: it would turn a list, a number or a link into a text. */
function wrongKind(present, { field }) {
  if (Array.isArray(present) || isRoleField(field)) return LIST_FIELD;
  if (present == null || typeof present === 'string' || Buffer.isBuffer(present)) return null;
  const kind = typeof present === 'object' ? 'a link to a record' : `the ${typeof present} ${present}`;
  return `The field holds ${kind}, not a text. Use set with expect.`;
}

const occurrences = (text, part) => text.split(part).length - 1;

/**
 * One step of a replace on `text`. A `with` that contains its `find` (something is added around it) is counted first, so
 * that a text which was corrected in the source is not corrected again. A text to remove that is `gone` does not tell
 * whether the source was repaired or changed in another way.
 */
function replaceStep(text, { find, with: wanted, count }) {
  const parts = wanted.includes(find) ? text.split(wanted) : [text];
  const pending = parts.reduce((sum, part) => sum + occurrences(part, find), 0);
  if (pending === 0 && wanted === '') return { state: 'gone', pending };
  const done = parts.length - 1 >= count || occurrences(text, wanted) >= count;
  if (pending === count)
    return { state: 'pending', text: parts.map((part) => part.replaceAll(find, () => wanted)).join(wanted) };
  return { state: pending === 0 && done ? 'done' : 'changed', pending };
}

/** A step that replaces what lies between two texts. Either of them can only be found once, `after` first. */
function betweenStep(text, { after, before, with: wanted }) {
  for (const [name, part] of Object.entries({ after, before })) {
    const count = occurrences(text, part);
    if (count !== 1)
      return { state: 'changed', message: `${name} occurs ${count} times in the source instead of once.` };
  }
  const start = text.indexOf(after) + after.length;
  const end = text.indexOf(before);
  if (end < start) return { state: 'changed', message: 'before does not follow after in the source.' };
  const present = text.slice(start, end);
  if (present === wanted) return { state: 'done', present };
  return { state: 'pending', present, text: text.slice(0, start) + wanted + text.slice(end) };
}

function replaceStepOf(text, step, index) {
  const result = step.after === undefined ? replaceStep(text, step) : betweenStep(text, step);
  if (result.state !== 'changed') return result;
  const found = `find occurs ${result.pending} times in the source instead of ${step.count}.`;
  return { ...result, message: `replace[${index}].${result.message ?? found}` };
}

/** All steps on a text: the text after them, the states and the parts they found, or why one of them does not fit. */
function replaceSteps(present, steps) {
  let text = present;
  const states = new Set();
  const found = [];
  for (const [index, step] of steps.entries()) {
    const result = replaceStepOf(text, step, index);
    if (result.state === 'changed') return { refused: changed(result.message) };
    states.add(result.state);
    found.push(result.present ?? step.find);
    text = result.text ?? text;
  }
  return { text, states, found };
}

/** The result of steps that change nothing, or null when all of them are to be applied. */
function withoutChange(states) {
  if (states.has('pending'))
    return states.size > 1 ? changed('The source has some of the replacements and lacks others.') : null;
  return states.has('done')
    ? unneeded('The source already has the wanted text.')
    : changed('The source no longer has the text to remove: it was repaired, or changed otherwise.');
}

/**
 * The steps of a replace on a text: `{ status, text }` for one that they change, else the status and why. The detail
 * shows what each step found and wanted.
 */
export function replacedText(present, steps) {
  const { refused, text, states, found } = replaceSteps(present, steps);
  if (refused) return refused;
  const detail = {
    present: found.join('\n…\n'),
    wanted: steps.map((step) => step.with).join('\n…\n'),
    find: steps[0].find ?? steps[0].after,
  };
  const unchanged = withoutChange(states);
  return unchanged ? { ...unchanged, detail } : { status: 'applied', detail, text };
}

/** Whether a text has what the steps want already: none of them would change it. */
export function replacesNothing(text, steps) {
  const { refused, states } = replaceSteps(normalizedText(text), steps);
  return !refused && !states.has('pending');
}

async function applyReplace(entry, record, state) {
  const present = await state.read(record, entry.field);
  const noText = wrongKind(present, entry);
  const refused = noText ? changed(noText) : notText(present);
  if (refused) return refused;
  const original = Buffer.isBuffer(present) ? present.toString('utf8') : String(present ?? '');
  const { text, ...result } = replacedText(textOf(present), entry.replace);
  if (result.status !== 'applied') return result;
  const written = /\r\n/.test(original) && !/(?:^|[^\r])\n/.test(original) ? text.replaceAll('\n', '\r\n') : text;
  await state.write(record, entry.field, Buffer.isBuffer(present) ? Buffer.from(written) : written, entry);
  return result;
}

const roleIdOf = (item) => portalRecordId(item?.adx_webroleid ?? item?.mspp_webroleid ?? item);

/** The active web roles of `records` that an entry names, or why one of them is not a single one. */
export function namedRoles(names, { records }) {
  const roles = records.filter((record) => record.kind === 'webrole');
  const found = [];
  for (const name of names) {
    const matching = isRecordId(name)
      ? roles.filter((role) => role.id === portalRecordId(name))
      : named(roles, name).filter(isActive);
    if (matching.length !== 1)
      return { message: `The export has ${matching.length || 'no'} web role${matching.length ? 's' : ''} ${name}.` };
    found.push(matching[0]);
  }
  return { roles: found };
}

/** Adds or removes members of a list of web roles; the other members keep their form and order. */
async function applyRoles(entry, record, state) {
  const stored = (await state.read(record, entry.field)) ?? [];
  const present = [stored].flat().filter((item) => item !== '');
  const { roles, message } = namedRoles(entry.include ?? entry.exclude, state);
  if (message) return changed(message);
  const ids = roles.map((role) => role.id);
  const has = new Set(present.map(roleIdOf));
  const wanted = entry.include
    ? [...present, ...ids.filter((id) => !has.has(id))]
    : present.filter((item) => !ids.includes(roleIdOf(item)));
  const nameOf = (item) =>
    state.records.find((role) => role.kind === 'webrole' && role.id === roleIdOf(item))?.name ?? roleIdOf(item);
  const detail = { present: present.map(nameOf).join(', '), wanted: wanted.map(nameOf).join(', ') };
  if (wanted.length === present.length)
    return unneeded(entry.include ? 'The record already has every role.' : 'The record has none of the roles.', detail);
  await state.write(record, entry.field, wanted, entry);
  return { status: 'applied', detail };
}

async function applyExclude(entry, record, state) {
  if (isRoleField(entry.field)) return applyRoles(entry, record, state);
  const present = await state.read(record, entry.field);
  const refused = notText(present);
  if (refused) return refused;
  const isList = Array.isArray(present);
  const items = (isList ? present.map(String) : textOf(present).split(',')).map((item) => item.trim()).filter(Boolean);
  const wanted = items.filter((item) => !entry.exclude.includes(item));
  const detail = { present: shownValue(present), wanted: wanted.join(', ') };
  if (namesEverything(shownValue(present)))
    return { ...changed('The list names everything (*); set it to the wanted names.'), detail };
  if (wanted.length === items.length) return unneeded('The list has none of the items.', detail);
  // x_name,* without x_name would be the wildcard itself.
  if (namesEverything(detail.wanted))
    return { ...changed('Only * would be left, which names everything; set the list to the wanted names.'), detail };
  const separator = /,\s/.test(textOf(present)) ? ', ' : ',';
  const kept = isList ? present.filter((item) => wanted.includes(String(item).trim())) : wanted.join(separator);
  await state.write(record, entry.field, kept, entry);
  return { status: 'applied', detail };
}

async function applyInclude(entry, record, state) {
  if (isRoleField(entry.field)) return applyRoles(entry, record, state);
  const present = await state.read(record, entry.field);
  const refused = notText(present);
  if (refused) return refused;
  const isList = Array.isArray(present);
  const items = (isList ? present.map(String) : textOf(present).split(',')).map((item) => item.trim()).filter(Boolean);
  const missing = entry.include.filter((item) => !items.includes(item));
  const wanted = [...items, ...missing];
  const detail = { present: shownValue(present), wanted: wanted.join(', ') };
  if (namesEverything(shownValue(present))) return unneeded('The list already names everything (*).', detail);
  if (!missing.length) return unneeded('The list already has every item.', detail);
  const separator = /,\s/.test(textOf(present)) ? ', ' : ',';
  await state.write(record, entry.field, isList ? [...present, ...missing] : wanted.join(separator), entry);
  return { status: 'applied', detail };
}

async function applyActive(entry, record, state) {
  const word = (active) => (active ? 'active' : 'inactive');
  const detail = { present: word(isActive(record)), wanted: word(entry.active) };
  if (isActive(record) === entry.active) return unneeded(`The record is already ${detail.wanted}.`, detail);
  await state.write(record, 'statecode', entry.active ? 0 : 1, entry);
  return { status: 'applied', detail };
}

const APPLY = {
  set: applySet,
  replace: applyReplace,
  include: applyInclude,
  exclude: applyExclude,
  active: applyActive,
};

const linkOf = (record, field) => portalRecordId(portalField(record, field));
const pathPart = (value) =>
  String(value ?? '')
    .replace(/^\/+/, '')
    .toLowerCase();

/** Whether a page or web file has the address of the new one. */
function isInPlaceOf(record, { create: { fields } }) {
  if (!['webpage', 'webfile'].includes(record.kind)) return false;
  return (
    pathPart(portalField(record, 'partialurl')) === pathPart(fields.partialurl.literal) &&
    linkOf(record, 'parentpageid') === portalRecordId(fields.parentpageid.literal)
  );
}

/**
 * The records a new one would double: those of its name, of its language and, for a link, of its set. A record that its ID
 * tells from others of its name doubles the one that says the same, and the page or file at its address.
 */
async function existingRecords(entry, state) {
  const { table, record: name, language } = entry.target;
  // Two hosted records can say the same, so one that another entry made is not the one that the export has.
  const isCounted = (record) => !(record._created && isToldById(entry));
  const ofTable = state.records.filter((record) => record.kind === table && isCounted(record));
  if (createsContentPage(entry)) {
    const root = portalRecordId(entry.create.fields.rootwebpageid.literal);
    const contents = ofTable.filter((record) => !isRootPage(record) && linkOf(record, 'rootwebpageid') === root);
    return inLanguage(contents, language, 'webpagelanguageid', state);
  }
  const found = named(ofTable, name).filter((record) => table !== 'webpage' || isRootPage(record));
  if (isToldById(entry)) {
    for (const record of found) if (await hasFields(record, entry, state)) return [record];
    return ofTable.filter((record) => isActive(record) && isRootPage(record) && isInPlaceOf(record, entry));
  }
  if (table === 'webpage') return found;
  if (table === 'weblink') {
    const set = portalRecordId(entry.create.fields.weblinksetid.literal);
    return found.filter((record) => portalRecordId(portalField(record, 'weblinksetid')) === set);
  }
  return language ? inLanguage(found, language, 'contentsnippetlanguageid', state) : found;
}

const sortedRoleIds = (list) =>
  [list ?? []]
    .flat()
    .map((item) => roleIdOf(item))
    .toSorted((a, b) => String(a).localeCompare(String(b)));

async function hasFields(record, entry, state) {
  if (!isActive(record)) return false;
  for (const [field, stated] of Object.entries(entry.create.fields)) {
    const present = await state.read(record, field);
    if (isRoleField(field)) {
      const [own, wanted] = [present, stated.literal].map((list) => sortedRoleIds(list));
      if (!same(own, wanted)) return false;
    } else {
      const own = isRecordId(String(present)) ? portalRecordId(present) : present;
      if (!same(own, createdValue(record, stated), record)) return false;
    }
  }
  return true;
}

function createdValue(record, { content, literal }) {
  if (content) return record.kind === 'webfile' ? content : content.toString('utf8');
  return typeof literal === 'string' && isRecordId(literal) ? portalRecordId(literal) : literal;
}

/** The links of a new record as `{ field, table, value }`, one for each record that it names. */
const statedLinks = ({ target, create }, { linkTable }) =>
  Object.entries(create.fields).flatMap(([field, { content, literal }]) => {
    const table = linkTable(target.table, field);
    const values = table ? [literal ?? content?.toString('utf8') ?? []].flat().map(String) : [];
    return values.filter((value) => value.trim()).map((value) => ({ field, table, value }));
  });

/** The records of a table that a link can name; the website is no record of the list. */
const linkableRecords = (table, state) =>
  table === 'website'
    ? [{ id: state.websiteId(), name: state.website()?.name }]
    : state.records.filter((record) => record.kind === table);

/** Why a new record cannot be made: it names another one by something that is no ID. Or null. */
function namedLink(entry, state) {
  const link = statedLinks(entry, state).find(({ value }) => !isRecordId(value));
  if (!link) return null;
  const { field, table, value } = link;
  // A link to a page names its root page, not the text in one language.
  const ofTable = linkableRecords(table, state).filter(isRootPage);
  const shown = (list) => list.map(({ id, name }) => `${name} (${id})`).join(', ');
  const found = named(ofTable, value);
  const close = closeMatches(
    value,
    ofTable.map(({ name }) => name),
  );
  const near = ofTable.filter(({ name }) => close.includes(name));
  let choices = `The run has no ${table} ${value}.`;
  if (found.length) choices = `The run has ${shown(found)}.`;
  else if (near.length) choices += ` Close matches: ${shown(near)}.`;
  return `create.${field} takes the ID of a ${table}, not '${value}'. ${choices}`;
}

/** The IDs that an entry names: in the links and lists of a new record, and the web roles that it adds. */
const namedIds = ({ create, include }) =>
  [...Object.values(create?.fields ?? {}).flatMap(({ literal }) => literal ?? []), ...(include ?? [])]
    .filter((value) => typeof value === 'string' && isRecordId(value))
    .map((value) => portalRecordId(value));

/** The links of a new record to what the run does not have. */
const missingLinks = (entry, state) =>
  statedLinks(entry, state).filter(
    ({ table, value }) => !linkableRecords(table, state).some(({ id }) => id === portalRecordId(value)),
  );

/** What a new record names and neither the run has nor an entry that waits for this one makes, as a text, or null. */
async function missingLink(entry, state) {
  for (const { field, table, value } of missingLinks(entry, state))
    if (!(await state.isPending(table, portalRecordId(value))))
      return `The run has no ${table} ${value}, which create.${field} names.`;
  return null;
}

/** What decides about a new record apart from the IDs that it names: `{ result }` when it is not made, else its language. */
async function newRecordPlan(entry, state) {
  const { table, language } = entry.target;
  const { fields } = entry.create;
  const id = entry.create.id ?? sourceRecordId(table, `correction:${entry.id}`);
  const [languageId, ...others] = language ? await languageIds(language, state) : [];
  if (language && (!languageId || others.length))
    return { result: { status: 'target-missing', message: `The site has no single language ${language}.` } };
  const unresolved = namedLink(entry, state);
  if (unresolved) return { result: { status: 'target-missing', message: unresolved } };
  const wanted = Object.entries(fields)
    .map(([field, { content, literal }]) => `${field}: ${shownValue(content ?? literal)}`)
    .join('\n');
  const existing = [
    ...new Set([...(await existingRecords(entry, state)), ...state.records.filter((record) => record.id === id)]),
  ];
  if (existing.length) {
    const [record] = existing;
    const detail = { present: `${table} ${record.name}`, wanted };
    if (existing.length === 1 && (await hasFields(record, entry, state)))
      return { result: { ...unneeded('The export now has the record.', detail), record } };
    return {
      result: { ...changed('The export has a record of this name or id with other values.'), detail, record },
    };
  }
  return { id, languageId, wanted };
}

// The links to the record that a new one stands below.
const ABOVE = new Set(['parentpageid', 'parententitypermission', 'parentweblinkid', 'rootwebpageid']);

/** Whether a new record stands below itself: the records of `open` above it lead back to it. */
function isBelowItself(id, open, state) {
  const above = (key) =>
    (open.has(key) ? statedLinks(open.get(key), state) : [])
      .filter(({ field }) => ABOVE.has(field))
      .map(({ value }) => portalRecordId(value));
  const found = new Set(above(id));
  for (const key of found) for (const next of above(key)) found.add(next);
  return found.has(id);
}

/**
 * The IDs of the new records that will be made, of those in `creates`, whose links can name each other (a step and the one
 * before it): each of their links leads to a record of the run or to another one of them, and none is its own parent.
 */
async function plannedIds(creates, state) {
  const open = new Map();
  for (const [id, entry] of creates)
    if (!entry.missingFile && !(await newRecordPlan(entry, state)).result) open.set(id, entry);
  const loops = [...open.keys()].filter((id) => isBelowItself(id, open, state));
  for (const id of loops) open.delete(id);
  const isPlanned = ({ table, value }) => open.get(portalRecordId(value))?.target.table === table;
  for (let size = -1; size !== open.size;) {
    size = open.size;
    for (const [id, entry] of open) if (!missingLinks(entry, state).every(isPlanned)) open.delete(id);
  }
  return open;
}

async function applyCreate(entry, state) {
  const { table, record: name } = entry.target;
  const { fields } = entry.create;
  const { result, id, languageId, wanted } = await newRecordPlan(entry, state);
  if (result) return result;
  const missing = await missingLink(entry, state);
  if (missing) return { status: 'target-missing', message: missing };
  const record = state.create(table, id, name, entry);
  await state.write(record, 'name', name, entry);
  if (languageId)
    await state.write(
      record,
      table === 'webpage' ? 'webpagelanguageid' : 'contentsnippetlanguageid',
      languageId,
      entry,
    );
  for (const [field, stated] of Object.entries(fields))
    await state.write(record, field, createdValue(record, stated), entry);
  return { status: 'applied', detail: { present: null, wanted }, record };
}

const boundVariable = (record, field) =>
  record.kind === 'sitesetting' && field === 'value' && Number(portalField(record, 'source', 0)) === 1
    ? (portalField(record, 'envvar_schema') ?? 'an environment variable')
    : null;

/** Entries can name one record in two ways, by name and by id; only here is it known that they meet. */
function refuseSharedField(entry, record, touched) {
  const earlier = touched.get(record) ?? [];
  touched.set(record, [...earlier, entry]);
  for (const other of earlier) {
    const conflict = correctionConflict(other, entry);
    if (conflict) entryRefusal(entry)(`conflicts with '${other.id}': ${conflict}.`);
  }
}

const withoutFile = ({ missingFile }) => ({
  status: 'file-missing',
  message: `The file ${missingFile.name} does not exist.`,
});

async function applyEntry(entry, state, touched) {
  if (entry.missingFile && entry.change === 'create') return withoutFile(entry);
  if (entry.change === 'create') {
    const result = await applyCreate(entry, state);
    // Another entry may change the page that has the address of a new one.
    if (result.record && (result.status === 'applied' || !isToldById(entry)))
      refuseSharedField(entry, result.record, touched);
    if (result.status === 'applied')
      checkAccessResult(entry, '', accessFacts(entry.target.table, result.record, { isNew: true }));
    return { ...result, origin: result.status === 'applied' ? null : (result.record?._file ?? null) };
  }
  const { record, message } = await targetRecord(entry, state);
  if (!record) return { status: 'target-missing', message };
  checkAccess(entry, String(record.name ?? ''));
  checkSecrets(entry, String(record.name ?? ''));
  refuseSharedField(entry, record, touched);
  if (entry.missingFile) {
    checkMissingFile(entry, saysAccess(entry.target.table, record, entry.field));
    return { ...withoutFile(entry), record };
  }
  const variable = boundVariable(record, entry.field);
  if (variable)
    return { ...changed(`The setting takes its value from ${variable}; correct that environment variable.`), record };
  const origin = await state.origin(record, entry.field);
  const before = accessFacts(entry.target.table, record);
  const result = await APPLY[entry.change](entry, record, state);
  if (result.status === 'applied') checkAccessResult(entry, before, accessFacts(entry.target.table, record));
  return { ...result, record, origin };
}

/** Why an entry takes no part in this run, or null. */
export function notSelected(entry, { apply, profile, profileConfig }) {
  if (apply === 'none') return 'Corrections are switched off for this run.';
  if (!selectsProfile(entry, profileConfig, profile)) {
    const active = profile == null ? 'no profile is active' : `${profile} is active`;
    return `It is for ${entry.profiles.join(', ')}; ${active}.`;
  }
  if (apply === 'faithful' && entry.purpose === 'fixes-defect')
    return 'A faithful run keeps the defects of the hosted site.';
  return null;
}

export function resultRow(entry, { status, message, detail, record, origin }) {
  const { id, purpose, reason, defect, evidence, profiles, change, field, target, file } = entry;
  return {
    id,
    ...(entry.group === undefined ? {} : { group: entry.group }),
    status,
    ...(message ? { message } : {}),
    purpose,
    reason,
    ...(defect === undefined ? {} : { defect }),
    ...(evidence === undefined ? {} : { evidence }),
    ...(profiles ? { profiles } : {}),
    changesAccess: entry.changesAccess,
    change,
    target,
    ...(field ? { field } : {}),
    record: record ? { id: record.id ?? null, name: record.name ?? null } : null,
    file,
    sourceFile: origin ?? null,
    detail: detail ?? null,
  };
}

/** The entries of `plan` on the records of an import; `source` reads and writes them (importer.mjs). One row for each. */
export async function applyCorrections(plan, source) {
  const rows = new Map();
  const touched = new Map();
  const entries = plan.entries.filter((item) => correctionStage(item) === 'portal');
  const creates = new Map(
    entries.filter((entry) => entry.create?.id && !notSelected(entry, plan)).map((entry) => [entry.create.id, entry]),
  );
  let planned = null;
  // Two new records can name each other. The one that is made first then names one that is not there yet.
  const isPending = async (table, id) => {
    const entry = creates.get(id);
    if (entry?.target.table !== table || rows.get(entry) !== null) return false;
    planned ??= await plannedIds(creates, state);
    return planned.has(id);
  };
  const exported = new Map();
  // Each column is looked up in the export once, before the run creates records.
  const linkTable = (kind, field) => {
    const key = `${kind}.${field}`;
    if (!exported.has(key))
      exported.set(key, tableLinks(kind)[field] ?? unstatedLinkTable(kind, field, source.records));
    return exported.get(key);
  };
  const state = { ...source, isPending, linkTable };
  // A record is created before the entry that names it, wherever the two stand.
  const apply = async (entry) => {
    if (rows.has(entry)) return;
    rows.set(entry, null);
    const message = notSelected(entry, plan);
    if (!message) for (const id of namedIds(entry)) if (creates.has(id)) await apply(creates.get(id));
    const result = message ? { status: 'not-selected', message } : await applyEntry(entry, state, touched);
    rows.set(entry, resultRow(entry, result));
  };
  for (const entry of entries) await apply(entry);
  return entries.map((entry) => rows.get(entry));
}

const valueNamed = (values, name) =>
  Object.entries(values ?? {}).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];

function variableValue(stated, definition, plan) {
  if (Object.hasOwn(stated, 'literal')) return stated.literal;
  if (stated.content) return stated.content.toString('utf8');
  const profiled =
    stated.profile && valueNamed(plan.borrowed.get(stated.profile).environmentVariables, definition.schemaName);
  return profiled ?? definition.value ?? definition.defaultValue ?? null;
}

function applyVariable(entry, values, definitions, plan) {
  if (entry.missingFile) return withoutFile(entry);
  const name = entry.target.record;
  const definition = definitions.find((item) => item.schemaName.toLowerCase() === name.toLowerCase());
  if (!definition)
    return { status: 'target-missing', message: `No Solution defines the environment variable ${name}.` };
  const record = { id: null, name: definition.schemaName };
  const stated = valueNamed(values, name) ?? definition.value ?? null;
  const present = stated ?? definition.defaultValue ?? null;
  const wanted = variableValue(entry.set, definition, plan);
  const detail = { present: shownValue(present), wanted: shownValue(wanted) };
  const origin = definition.valueSource ?? definition.source ?? null;
  const found = { record, detail, origin };
  if (wanted === null) return { ...changed(`${origins(entry.set)} has no value for the variable.`), ...found };
  if (present !== null && same(present, wanted))
    return { ...unneeded('The variable already has the wanted value.'), ...found };
  const { expect } = entry;
  const holds = () => {
    if (expect.any) return true;
    if (expect.sha256) return present !== null && hasHash(present, expect.sha256);
    const expected = variableValue(expect, definition, plan);
    return expected === null ? stated === null : present !== null && same(present, expected);
  };
  if (!holds()) return { ...changed('The variable has neither the expected nor the wanted value.'), ...found };
  for (const key of Object.keys(values)) if (key.toLowerCase() === name.toLowerCase()) delete values[key];
  values[definition.schemaName] = String(wanted);
  return { status: 'applied', ...found };
}

/**
 * The entries of `plan` for environment variables and connection references on the values of the active deployment
 * profile: `{ environmentVariables, connectionReferences, rows }`. `definitions` are the Solution's variables; a value is
 * never given to one that no Solution defines.
 */
export function applyVariableCorrections(plan, active, definitions) {
  const values = { ...active.environmentVariables };
  const connections = [...(active.connectionReferences ?? [])];
  const rows = plan.entries
    .filter((entry) => correctionStage(entry) === 'variables')
    .map((entry) => {
      const message = notSelected(entry, plan);
      if (message) return resultRow(entry, { status: 'not-selected', message });
      const result =
        entry.target.table === VARIABLE
          ? applyVariable(entry, values, definitions, plan)
          : applyConnection(entry, connections, plan);
      return resultRow(entry, result);
    });
  return { environmentVariables: values, connectionReferences: connections, rows };
}

/**
 * Refuses the variable entries of this run that decide access without saying so. `bindings` are the settings of a portal
 * that take their value from a variable (importPortal `settingEnvironmentVariables`), so it runs once the portal is known.
 */
export function checkVariableCorrections(plan, bindings) {
  for (const entry of plan.entries)
    if (entry.target.table === VARIABLE && !notSelected(entry, plan)) checkVariableAccess(entry, bindings);
}
