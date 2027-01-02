// Which values of variables and site settings a capture may keep as text. The default is the keyed hash: a value stays
// readable only when its form, the platform setting it fills, or a page that prints it proves that it is no secret.
import fs from 'node:fs/promises';
import path from 'node:path';

/** What a report says of a value that is no known secret and not proven harmless either. */
export const UNCLASSIFIED = 'kept as a hash because its use could not be classified';

const lower = (value) => String(value ?? '').toLowerCase();
const escaped = (text) => text.replaceAll(/[.*+?^${}()|[\]\\/]/g, String.raw`\$&`);

/** The names that the settings of a catalogue site and of its project mark as plain. */
export const plainNamesOf = (...settings) => [...new Set(settings.flatMap((each) => each?.plainValues ?? []))];

const FLAG = /^(?:true|false|yes|no|on|off)$/i;
const SMALL_NUMBER = /^-?\d{1,3}$/;
const GUID = /^\{?([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\}?$/i;

// An address can be a credential itself: a receiver of messages has a generated part in its host or its path. So each part
// has to read like a name. Generated text has few vowels, or many letters that are rare in words.
const MAX_PART = 24;
const MAX_WORDS = 3;
const MAX_DIGITS = 2;
const MAX_WORD = 16;
const MAX_ABBREVIATION = 4;
const WORD = /^([A-Za-z]?[a-z]*)(\d*)$/;
const IP_ADDRESS = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const count = (text, form) => text.match(form)?.length ?? 0;

/** Whether letters read like a word: 30 to 70% vowels, no four vowels or consonants in a row, one rare letter at most. */
function readsLikeWord(letters) {
  const text = lower(letters).replaceAll(/(.)\1/g, '$1');
  const vowels = count(text, /[aeiouy]/g) / text.length;
  const hasRun = /[aeiouy]{4}|[^aeiouy]{4}/.test(text);
  return letters.length <= MAX_WORD && vowels >= 0.3 && vowels <= 0.7 && !hasRun && count(text, /[jkqvwxz]/g) <= 1;
}

/**
 * Whether a label of a host or a part of a path reads like a name: up to three words, one of which can be an abbreviation
 * of up to four letters, and two digits in all, which end a word, as in v2 or orders-api-01.
 */
function readsLikeName(part) {
  const words = part.split(/[-_.]/).map((word) => WORD.exec(word));
  if (part.length > MAX_PART || words.length > MAX_WORDS || !words.every(Boolean) || !words[0][1]) return false;
  const odd = words.filter(([word, letters]) => !word || (letters && !readsLikeWord(letters)));
  const isShort = odd.every(([word, letters]) => word && letters.length <= MAX_ABBREVIATION);
  return isShort && odd.length <= 1 && count(part, /\d/g) <= MAX_DIGITS;
}

/**
 * An address that says where a service is and nothing else: no credentials, query or fragment, and only names in its host
 * and path. The text itself is read, as a parsed address no longer holds what /../ removes. `isId` also takes an ID there.
 */
function isPlainAddress(value, { isId = false } = {}) {
  const [, host, route = ''] = /^https?:\/\/([^\s/:?#@\\]+)(?::\d{1,5})?(\/[^\s?#@\\]*)?$/i.exec(value) ?? [];
  if (!host) return false;
  return (
    (IP_ADDRESS.test(host) || host.split('.').every(readsLikeName)) &&
    route.split('/').every((part) => !part || readsLikeName(part) || (isId && GUID.test(part)))
  );
}

// Site settings with a documented meaning that is no secret, each with the form of its values. The name alone proves nothing:
// somebody can paste a secret into the wrong setting. A switch needs no entry, as yes and no are harmless anywhere.
const SIGN_IN = '^authentication/(?:openidconnect|openauth|saml2|wsfederation)/[^/]+/';
const FILES = '^site/filemanagement/';
// Days and a time of day; 24:00:00 is a documented default.
const TIME_SPAN = /^(?:\d{1,3}\.)?(?:[01]\d|2[0-4]):[0-5]\d:[0-5]\d$/;
const listOf = (takes) => (value) => value.split(/[,;]/).every((each) => takes(each.trim()));
const matches = (form) => (value) => form.test(value);
/** A column name: after the prefix of a publisher, no more digits than names such as address1_line1 have. */
const isColumnName = (text) =>
  /^[a-z][a-z\d_]{0,63}$/.test(text) && count(text.replace(/^[a-z][a-z\d]{1,7}_/, ''), /\d/g) <= 4;
/** What a column list holds: a name, `*`, or the property `_<name>_value` by which OData reads a lookup column. */
const isColumn = (text, columnNames) =>
  text === '*' || isColumnName(/^_(.+)_value$/.exec(text)?.[1] ?? text) || Boolean(columnNames?.has(text));
// The parts of a .NET date format. Each stands once and apart from the next one, so no other text can be written with them.
const DATE_PARTS = new Set('d dd ddd dddd M MM MMM MMMM yy yyyy h hh H HH m mm s ss t tt'.split(' '));
function isDateFormat(value) {
  const parts = value.split(/, |[/.: -]/);
  return parts.length <= 8 && new Set(parts).size === parts.length && parts.every((part) => DATE_PARTS.has(part));
}
/** A list of columns. An empty place, as after a last comma, names nothing. */
const isColumnList = (value, { columnNames } = {}) =>
  listOf((each) => !each || isColumn(each, columnNames))(value) && /[a-z*]/.test(value);
// Labels with tables of the platform, such as Content:adx_webpage,adx_webfile;Blogs:adx_blog.
const SEARCH_LABEL = /^[A-Z][a-z]{2,15}(?: [A-Za-z][a-z]{1,15}){0,2}$/;
const PLATFORM_TABLE = /^(?:adx_[a-z]{3,40}|annotation|incident|knowledgearticle)$/;
const isSearchGroup = (group) => {
  const [label, tables, ...more] = group.split(':');
  return (
    !more.length && SEARCH_LABEL.test(label) && Boolean(tables?.split(',').every((name) => PLATFORM_TABLE.test(name)))
  );
};
const isSearchGroups = (value) => value.replace(/;$/, '').split(';').every(isSearchGroup);
const PLATFORM = [
  [String.raw`^webapi/\w+/fields$`, isColumnList],
  ['^search/(?:filters|recordtypefacetsentities)$', isSearchGroups],
  // The documented default. Any other text can be anything.
  ['^knowledgemanagement/notesfilter$', matches(/^\*WEB\*$/)],
  [
    '^http/access-control-allow-headers$',
    listOf(matches(/^(?:\*|accept|authorization|content-type|origin|x-requested-with)$/i)),
  ],
  // Headers that every visitor receives.
  ['^http/content-security-policy(?:-report-only)?$', matches(/(?:^|;)\s*(?:[a-z]+-){1,3}(?:src|ancestors)\s/i)],
  ['^http/x-frame-options$', matches(/^(?:deny|sameorigin)$/i)],
  ['^http/x-content-type-options$', matches(/^nosniff$/i)],
  ['^http/strict-transport-security$', matches(/^max-age=\d{1,10}(?:;\s*(?:includesubdomains|preload)){0,2};?$/i)],
  [String.raw`^http/samesite/[\w-]+$`, matches(/^(?:none|lax|strict)$/i)],
  ['^http/access-control-allow-origin$', (value) => value === '*' || isPlainAddress(value)],
  ['^http/access-control-allow-methods$', listOf(matches(/^(?:\*|get|head|post|put|patch|delete|options|merge)$/i))],
  ['^authentication/applicationcookie/securitystampvalidator/validateinterval$', matches(TIME_SPAN)],
  [
    '^authentication/(?:loginthrottling/(?:ipaddresstimeout|maxattemptstimelimit)|usermanager/defaultaccountlockout)timespan$',
    matches(TIME_SPAN),
  ],
  ['^datetime/(?:date|time|datetime)format$', isDateFormat],
  // Whole thousands of characters: another number of this length can be a PIN in the wrong setting.
  ['^summarization/data/contentsizelimit$', matches(/^[1-9]\d{0,3}000$/)],
  // The public side of a sign-in, which the browser of every visitor sends.
  [`${SIGN_IN}clientid$`, matches(GUID)],
  [`${SIGN_IN}(?:authority|metadataaddress)$`, (value) => isPlainAddress(value, { isId: true })],
  [`${SIGN_IN}(?:postlogout)?redirecturi$`, (value) => isPlainAddress(value)],
  [`${SIGN_IN}scope$`, matches(/^(?:(?:openid|profile|email|offline_access)(?:\s+|$))+$/)],
  [`${SIGN_IN}responsetype$`, matches(/^(?:(?:code|id_token|token)(?:\s+|$))+$/)],
  [`${FILES}(?:maxfilesize|downloadchunksizeinkb)$`, matches(/^\d{1,10}$/)],
  [`${FILES}downloadsasuriexpirytimespan$`, matches(TIME_SPAN)],
  [
    `${FILES}supportedmimetype$`,
    listOf(matches(/^(?:\*|application|audio|font|image|text|video)\/[a-z\d.+*-]{1,80}$/i)),
  ],
  [`${FILES}supportedfiletype$`, listOf(matches(/^\.[a-z\d]{1,5}$/i))],
].map(([name, takes]) => ({ name: new RegExp(name, 'i'), takes }));
const platformSetting = (name) => PLATFORM.find((each) => each.name.test(name));
const isPlatformValue = (name, value, known) => Boolean(platformSetting(name)?.takes(value, known));

/** Whether a value is harmless whatever uses it: a flag, a number too short to protect, a known record ID, a plain address. */
function isHarmlessText(value, recordIds) {
  if (FLAG.test(value) || SMALL_NUMBER.test(value) || isPlainAddress(value)) return true;
  const id = GUID.exec(value)?.[1];
  return Boolean(id && recordIds?.has(lower(id)));
}

const isAddress = (value) => /^[a-z][a-z\d+.-]*:/i.test(value) || /[?#@\\]|\/\//.test(value);

/**
 * Whether the value of a variable or a setting may be kept as text, when nothing says that it is a secret. `proven` is the
 * result of provenNames and `columnNames` that of casedColumnNames. An address is judged by its own text: a harmless link can hold a key.
 */
export function isHarmless({ kind, name }, value, { proven, recordIds, columnNames }) {
  if (isHarmlessText(value, recordIds)) return true;
  if (kind === 'sitesetting' && isPlatformValue(name, value, { columnNames })) return true;
  const proof = proven.get(lower(name));
  if (!proof) return false;
  return proof.shown
    ? !isAddress(value)
    : proof.fills.every((setting) => isPlatformValue(setting, value, { columnNames }));
}

// Where a site or a Solution defines a name. Such a mention is no use, when it stands where a name does.
const DEFINES = [
  /(?:sitesetting|environmentvariable|deployment-profiles).*\.(?:ya?ml|json|xml)$/i,
  /(?:^|[\\/])(?:solution|customizations)\.xml$/i,
];
const DEFINED_NAME = [
  /[\s<{,"'](?:adx_|mspp_)?(?:name|envvar_?schema|schemaname)["']?\s{0,8}[:=]\s{0,8}["']?$/i,
  /[\s<{,"'](?:default|description)["']?\s{0,8}[:=]\s{0,8}["']?$/i,
];
const MARKUP = /\.(?:html?|liquid)$/i;
const ARCHIVE = /\.(?:zip|msapp|nupkg|cab|gz|7z)$/i;
const MAX_FILE = 64 * 1024 * 1024;
const MAX_BEFORE = 120;

// Code that asks for a name it computes, or for all settings or variables: then no search can find every use.
const COMPUTED = [
  /\bsettings\s{0,8}\[\s{0,8}[^'"\s]/i,
  /\bin\s+settings\b/i,
  /(?:adx_|mspp_)sitesettings?\b|\benvironmentvariable(?:definition|value)s?\b/i,
];
const GETTER = /\b(?:sitesetting|environmentvariable)\s{0,8}\.\s{0,8}get\b/gi;
const WITH_NAME = /^\s{0,8}\(\s{0,8}(?:'[^'\n]{0,256}'|"[^"\n]{0,256}")\s{0,8}\)/;
const isComputed = (text) =>
  COMPUTED.some((form) => form.test(text)) ||
  [...text.matchAll(GETTER)].some(({ 0: call, index }) => !WITH_NAME.test(text.slice(index + call.length)));

const FILTERS = String.raw`(?:\s*\|\s*(?:escape|downcase|upcase|strip|default\s*:\s*(?:'[^'{}]*'|"[^"{}]*")))*`;
const settingOf = (name) => String.raw`settings\s*\[\s*(['"])${escaped(name)}\1\s*\]`;
const outputOf = (name) => new RegExp(String.raw`^\{\{-?\s*${settingOf(name)}${FILTERS}\s*-?\}\}$`, 'i');
// A check whether a value is set, or is a fixed word, prints nothing. It passes the value to nobody and proves nothing.
const testOf = (name) =>
  new RegExp(
    String.raw`^\{%-?\s*(?:if|elsif|unless)\s+${settingOf(name)}(?:\s*[!=]=\s*(?:'[^'{}]*'|"[^"{}]*"|true|false|nil|blank|\d+))?\s*-?%\}$`,
    'i',
  );

/** The Liquid tag around a place in a text, with where it starts, or null. */
function liquidTag(text, index) {
  const start = Math.max(text.lastIndexOf('{{', index), text.lastIndexOf('{%', index));
  if (start < 0) return null;
  const close = text[start + 1] === '{' ? '}}' : '%}';
  const end = text.indexOf(close, start);
  return end < index ? null : { start, text: text.slice(start, end + close.length) };
}

const VISIBLE = new Set('h1 h2 h3 h4 h5 h6 p span li label button strong em td th small div title'.split(' '));
const ELEMENT = /^<(\w+)(?:\s+class\s*=\s*"[^"]*")?\s*>$/;
const PLAIN_ATTRIBUTE = /\s(?:href|src|title|alt|placeholder|aria-label|class)=(?:"[^"?#@]{0,1000}|'[^'?#@]{0,1000})$/i;
// What stands in these is code, or no part of what a visitor reads.
const HIDING = [
  ['<!--', '-->'],
  ...['script', 'style', 'template', 'noscript', 'textarea'].map((tag) => [`<${tag}`, `</${tag}`]),
];
const WORDS = /^[\p{L}\s,.!]*$/u;

/** Whether what Liquid writes at this place is a label that every visitor reads, or the path of a link. */
function isShown(text, start) {
  // The comparisons of a Liquid tag are no markup.
  const before = text.slice(0, start).replaceAll(/\{[{%][^{}]*[%}]\}/g, (tag) => ' '.repeat(tag.length));
  const opened = before.lastIndexOf('<');
  const closed = before.lastIndexOf('>');
  const markup = before.toLowerCase();
  if (HIDING.some(([begin, end]) => markup.lastIndexOf(begin) > markup.lastIndexOf(end))) return false;
  if (opened > closed) return PLAIN_ATTRIBUTE.test(before.slice(opened));
  const element = ELEMENT.exec(before.slice(Math.max(opened, 0), closed + 1))?.[1];
  return VISIBLE.has(lower(element)) && WORDS.test(before.slice(closed + 1));
}

const SKIPPED_TO = new Map([
  ['comment', /\{%-?\s*endcomment\s*-?%\}/gi],
  ['raw', /\{%-?\s*endraw\s*-?%\}/gi],
]);
/** Where the text that Liquid skips from this tag on ends, or null for a tag that runs. */
function skippedTo(text, { tag, rest, next }) {
  if (!tag && rest.startsWith('#')) return next;
  const end = SKIPPED_TO.get(tag);
  if (!end) return null;
  end.lastIndex = next;
  return end.exec(text) ? end.lastIndex : null;
}

/**
 * The Liquid tags of a text, and the text with blanks for what Liquid does not run: comments, raw text and inline comments.
 * All places stay the same. A comment without an end is a tag like any other.
 */
function readLiquid(text) {
  const tags = [];
  const parts = [];
  let from = 0;
  let index = text.indexOf('{%');
  while (index >= 0) {
    const close = text.indexOf('%}', index + 2);
    if (close < 0) break;
    const body = text
      .slice(index + 2, close)
      .replace(/^-/, '')
      .trim();
    const [name] = /^\w*/.exec(body);
    const found = { tag: lower(name), rest: body.slice(name.length), index, next: close + 2 };
    const end = skippedTo(text, found);
    if (end === null) tags.push(found);
    else {
      parts.push(text.slice(from, index), ' '.repeat(end - index));
      from = end;
    }
    index = text.indexOf('{%', end ?? found.next);
  }
  return { tags, text: parts.join('') + text.slice(from) };
}

const BRANCH = /^(?:else|elsif|elseif|when)$/;
// The check that a setting has a value: its name, and what can follow it.
const CHECKED = /^\s*settings\s*\[\s*(?:'([^'"{}]*)'|"([^'"{}]*)")\s*\](.*)$/is;
const HAS_VALUE = /^\s*(?:!=\s*(?:nil|blank|empty|''|"")\s*)?-?$/i;
// No name of a setting in a check holds a brace.
const EVERYBODY = '{*}';
/** For whom a tag leaves its content: everybody, or the name of a setting that only has to have a value, or '' for nobody. */
function audienceOf(tag, rest) {
  if (tag === 'block') return EVERYBODY;
  const [, single, double, condition] = (tag === 'if' && CHECKED.exec(rest)) || [];
  return HAS_VALUE.test(condition) ? lower(single ?? double) : '';
}

/**
 * Whether every visitor gets what a text with these Liquid tags prints of a setting, as a function of the place and the
 * name. A layout block and a check that this setting has a value leave it so. Content of any other tag, such as a check of
 * the user or of another setting, a later branch or a loop, can be for some people only or for nobody. Tags that do not
 * match leave no such place.
 */
function publicPlaces(tags) {
  const blocks = new Set(tags.flatMap(({ tag }) => (tag.startsWith('end') ? tag.slice(3) : [])));
  for (const tag of ['if', 'unless', 'case', 'for', 'comment', 'raw']) blocks.add(tag);
  const open = [];
  const changes = [{ index: 0, audiences: [] }];
  for (const { tag, rest, index } of tags) {
    if (tag.startsWith('end')) {
      if (open.pop()?.tag !== tag.slice(3)) return () => false;
    } else if (blocks.has(tag)) open.push({ tag, audience: audienceOf(tag, rest) });
    else if (BRANCH.test(tag) && open.length) open.at(-1).audience = '';
    changes.push({ index, audiences: open.map(({ audience }) => audience) });
  }
  if (open.length) return () => false;
  return (place, name) =>
    changes
      .findLast(({ index }) => index <= place)
      .audiences.every((audience) => audience === EVERYBODY || audience === lower(name));
}

/** What a place in markup says of the name there: 'shown', 'tested', which proves nothing, or 'open'. */
function markupUse(text, index, name, isPublic) {
  const tag = liquidTag(text, index);
  if (!tag) return 'open';
  if (testOf(name).test(tag.text)) return 'tested';
  return outputOf(name).test(tag.text) && isPublic(tag.start, name) && isShown(text, tag.start) ? 'shown' : 'open';
}

/** Collects what texts say about the names: `open` holds those with a use that is not known to be harmless. */
class NameUses {
  constructor(names) {
    this.open = new Set();
    this.isComplete = true;
    const longestFirst = [...new Set(names.filter(Boolean).map(lower))].toSorted((a, b) => b.length - a.length);
    this.pattern = longestFirst.length ? new RegExp(longestFirst.map((name) => escaped(name)).join('|'), 'gi') : null;
  }
  #each(text, judge) {
    if (!this.pattern) return;
    for (const { 0: name, index } of text.matchAll(this.pattern)) {
      const found = judge(name, index);
      if (found) found.add(lower(name));
    }
  }
  /** Code, a value or any other text in which a name has no place that is known to be harmless. */
  addCode(text) {
    if (isComputed(text)) this.isComplete = false;
    this.#each(text, () => this.open);
  }
  /** The same for markup. Answers the names that it prints, which proves something only when a page writes this text. */
  addMarkup(source) {
    if (isComputed(source)) this.isComplete = false;
    const { text, tags } = readLiquid(source);
    const isPublic = publicPlaces(tags);
    // What is captured can be written anywhere later.
    const isCaptured = /\{%-?\s*capture\b/i.test(text);
    const shown = new Set();
    const found = { shown: isCaptured ? this.open : shown, tested: null, open: this.open };
    this.#each(text, (name, index) => found[markupUse(text, index, name, isPublic)]);
    return shown;
  }
  addDefinitions(text) {
    this.#each(text, (name, index) => {
      const before = ` ${text.slice(Math.max(0, index - MAX_BEFORE), index)}`;
      const isName = DEFINED_NAME.some((form) => form.test(before));
      return isName && /^(?:["'\s<]|$)/.test(text.slice(index + name.length)) ? null : this.open;
    });
  }
}

async function* filesBelow(folder) {
  for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
    const file = path.join(folder, entry.name);
    if (entry.isDirectory() && entry.name !== '.git') yield* filesBelow(file);
    else if (!entry.isDirectory()) yield { file, isFile: entry.isFile() };
  }
}

/** The text of a file, or null for one that is too large. Size and content come from one open file. */
async function textOf(file) {
  const handle = await fs.open(file);
  try {
    if ((await handle.stat()).size > MAX_FILE) return null;
    // An assembly keeps its texts with a zero byte after each letter.
    return (await handle.readFile('utf8')).replaceAll('\0', '');
  } finally {
    await handle.close();
  }
}

/** Reads every file below `folder`. What cannot be read, such as a link or an archive, can hold any use. */
async function addFolder(uses, folder) {
  for await (const { file, isFile } of filesBelow(folder)) {
    const text = isFile && !ARCHIVE.test(file) ? await textOf(file) : null;
    if (text === null) uses.isComplete = false;
    else if (DEFINES.some((form) => form.test(path.relative(folder, file)))) uses.addDefinitions(text);
    else if (MARKUP.test(file)) uses.addMarkup(text);
    else uses.addCode(text);
    if (!uses.isComplete) return;
  }
}

// A navigation property is spelled with its capital letters, and generated text can look the same. So such a name counts only
// where a source uses it as one: bound, expanded or linked in a request, or declared by a Solution.
const CASED = String.raw`([A-Za-z]\w{1,127})`;
const COLUMN_USES = [
  String.raw`(?<!\w)${CASED}@odata\.bind`,
  String.raw`\$expand=${CASED}`,
  String.raw`,\s{0,8}${CASED}\(\$`,
  String.raw`\/${CASED}(?:\([^()\s]{0,200}\))?\/\$ref`,
  `<Referenc(?:ing|ed)EntityNavigationPropertyName>${CASED}<`,
  String.raw`<attribute\s+PhysicalName="${CASED}"`,
  String.raw`<EntityRelationship\s+Name="${CASED}"`,
].map((form) => new RegExp(form, 'g'));
const isCasedName = (name) => /[A-Z]/.test(name) && name.includes('_') && count(name, /\d/g) <= 4;
const NAMING_FILE = /\.(?:html?|liquid|[cm]?[jt]sx?|json|xml|ya?ml)$/i;

/** The names with capital letters that the files below `folders` and the `texts` use as columns or navigation properties. */
export async function casedColumnNames({ folders = [], texts = [] }) {
  const names = new Set();
  const add = (text) => {
    for (const form of COLUMN_USES) for (const [, name] of text.matchAll(form)) if (isCasedName(name)) names.add(name);
  };
  for (const text of texts) add(text);
  for (const folder of folders)
    try {
      for await (const { file, isFile } of filesBelow(folder))
        if (isFile && NAMING_FILE.test(file)) add((await textOf(file)) ?? '');
    } catch {
      // What cannot be read names nothing, and its names stay hashes.
    }
  return names;
}

/** The groups of names that share a value: a variable with every setting that takes its value from it. */
function groupsOf(names, bindings) {
  const groups = new Map(names.map((name) => [lower(name), new Set([lower(name)])]));
  for (const pair of bindings) {
    const merged = new Set(pair.flatMap((name) => [...(groups.get(lower(name)) ?? [lower(name)])]));
    for (const name of merged) groups.set(name, merged);
  }
  return groups;
}

/**
 * The variables and settings whose uses are all known and prove something, as a map of the name in lower case to
 * `{ shown, fills }`: whether a page prints the value for every visitor, and the platform settings that take it, whose form
 * the value then needs. A name with any other use is left out. `folders` are the sources, where a use can only count against
 * a name, `markup` ({ place, text }) and `code` the texts of the hosted site, and `bindings` pairs of a setting and its
 * variable. `renderedOf` answers those of some places whose text a page of the site writes; a label elsewhere proves nothing.
 * Nor does a source that cannot be read in full.
 */
export async function provenNames({ names, bindings = [], folders = [], markup = [], code = [], renderedOf }) {
  const all = [...names, ...bindings.flat()];
  const uses = new NameUses(all);
  const printed = markup.map(({ place, text }) => ({ place, names: uses.addMarkup(text) }));
  for (const text of code) uses.addCode(text);
  try {
    for (const folder of folders) if (uses.isComplete) await addFolder(uses, folder);
  } catch {
    uses.isComplete = false;
  }
  if (!uses.isComplete) return new Map();
  const printing = printed.filter((each) => [...each.names].some((name) => !uses.open.has(name)));
  const rendered = printing.length ? renderedOf(printing.map(({ place }) => place)) : new Set();
  const shownNames = new Set(printing.filter(({ place }) => rendered.has(place)).flatMap((each) => [...each.names]));
  const filled = new Set(bindings.map(([setting]) => lower(setting)).filter(platformSetting));
  return new Map(
    [...groupsOf(all, bindings)]
      .filter(([, group]) => ![...group].some((name) => uses.open.has(name)))
      .map(([name, group]) => [
        name,
        {
          shown: [...group].some((each) => shownNames.has(each)),
          fills: [...group].filter((each) => filled.has(each)),
        },
      ])
      .filter(([, { shown, fills }]) => shown || fills.length),
  );
}
