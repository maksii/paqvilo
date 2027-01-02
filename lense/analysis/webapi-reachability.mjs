// Whether the page code of a PP-API-006 finding can run at all: a function or a key of an object that nothing names, or a
// content snippet, web template or script web file that nothing in the sources names. The analysis builds no reference graph
// of its own, so this module looks for the name. A mention counts as a use, also one in a string; without a sure answer
// nothing is marked.
import { componentPayload } from '../portal-model.mjs';
import { replaceHtmlComments, replaceLiquidComments } from '../../mirage/lib/text-scanning.mjs';
import { ComposedNames } from './composed-names.mjs';
import { KeyHelpers } from './key-helpers.mjs';
import { assignment, ScriptScan, trailingRun, wordPattern } from './script-scan.mjs';
import { SentText } from './sent-text.mjs';
import { isUsedAtOnce, runsWithValue } from './script-evaluation.mjs';
import { textValue } from './record-rules.mjs';

const CONTENT = { contentsnippet: 'content-snippet', webtemplate: 'web-template', webfile: 'web-file' };
const SIDECAR = { contentsnippet: '.value.html', webtemplate: '.source.html' };
// Snippets that the platform's own pages and page shell read, by the first part of their names or by the whole name.
const PLATFORM_PARTS = new Set(
  (
    'account profile header head footer search link links socialshare polls ads forum forums blog blogs idea ideas issue ' +
    'issues case cases product products event events knowledgearticle knowledgearticles page error captcha webform webforms ' +
    'entityform entityforms entitylist entitylists customerservice helpdesk conversation'
  ).split(' '),
);
const PLATFORM_NAMES = new Set([
  'browser title suffix',
  'tracking code',
  'navbar left',
  'navbar right',
  'mobile header',
  'related links navigation heading',
  'child link list group heading',
]);
function isPlatformSnippet(name) {
  const lower = name.toLowerCase();
  const part = lower.split('/')[0].replaceAll(/\s/g, '');
  return PLATFORM_NAMES.has(lower) || PLATFORM_PARTS.has(part) || part.startsWith('cookie');
}
// A name of other characters can be written escaped somewhere, which a search would miss.
const PLAIN_NAME = /^[\w ./()-]{3,}$/;
// Lookups whose name is not written there. The include parameter snippet_name is: its value stands at the include.
const DYNAMIC = {
  contentsnippet: [
    /\bsnippets\s*\[(?!\s*(?:["']|snippet_name\s*\]))/i,
    /\bsnippet_name\s*:(?!\s*["'])/i,
    /\beditable\s+snippets\s(?!\s*(?:["'.[]|snippet_name\b))/i,
  ],
  webtemplate: [/\{%-?\s*(?:include|extends|render)\s(?!\s*["'])/i],
};
// Objects under these names are read by a module loader or by the language.
const FOREIGN_CONTAINER = new Set(['exports', 'prototype', 'default']);
const METHOD = /^(?:async\b)?[\s*]*([A-Za-z_$][\w$]*)\s*\(/;
const KEY = /^(["']?)([A-Za-z_$][\w$]*)\1\s*:/;
const FUNCTION_VALUE = /^(?:async\s+)?(function\b|\([^()]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/;
const DECLARATION = /\bfunction\b[\s*]*([A-Za-z_$][\w$]*)\s*\(/g;
const VARIABLE = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=(?![=>])\s*/g;

const blank = (text) => text.replaceAll(/[^\r\n]/g, ' ');
const id = (value) => textValue(value?.id ?? value).toLowerCase();
const recordId = (record) => id(record.fields.id ?? record.fields[`${record.kind}id`]);
const withoutComments = (text) => replaceLiquidComments(replaceHtmlComments(text, blank), blank);
function withoutLiquid(text) {
  const parts = [];
  let cursor = 0;
  for (const { 0: open, index } of text.matchAll(/\{[{%]/g)) {
    if (index < cursor) continue;
    const close = text.indexOf(open === '{{' ? '}}' : '%}', index + 2);
    if (close < 0 || /[\r\n]/.test(text.slice(index, close))) continue;
    parts.push(text.slice(cursor, index), ' '.repeat(close + 2 - index));
    cursor = close + 2;
  }
  return parts.join('') + text.slice(cursor);
}
// A template or snippet that is itself script, which another one puts into its script element.
const SCRIPT_STARTS = [
  /^(?:\/[/*]|["']use strict|\{)/,
  /^\(\s*(?:async\s*)?(?:function|\()/,
  /^(?:var|let|const|function|async|if|try)\b\s*[\w$({[]/,
  /^[A-Za-z_$][\w$.]*\s*=/,
];
function isScript({ kind, text }) {
  if (kind !== 'html') return kind === 'js';
  if (/<script\b/i.test(text)) return true;
  const start = withoutLiquid(withoutComments(text)).trimStart();
  return SCRIPT_STARTS.some((pattern) => pattern.test(start));
}

/** Whether a function starts a statement at `index`; one inside an expression has a use that its name does not show. */
function startsStatement(scan, index) {
  const before = scan.code.slice(0, index);
  const code = before
    .trimEnd()
    .replace(/\basync$/, '')
    .trimEnd();
  if (!code || /[;{}]$/.test(code)) return true;
  if (/<script\b[^<]*>$/i.test(scan.text.slice(Math.max(0, code.length - 500), code.length))) return true;
  return before.slice(code.length).includes('\n') && /[\w$)\]'"`]$/.test(code);
}

/** The end of the value that starts at `start`, at the latest at the line break after it. */
function lineValueEnd(scan, start) {
  const around = scan.around(start);
  let end = scan.code.indexOf('\n', start);
  while (end >= 0 && scan.around(end) !== around) end = scan.code.indexOf('\n', end + 1);
  return scan.expressionEnd(start, end < 0 ? scan.code.length : end);
}

function bodyAfter(scan, parameters) {
  const close = scan.pairAt(parameters)?.close;
  if (close === undefined) return null;
  const open = close + 1 + /^\s*/.exec(scan.code.slice(close + 1, close + 200))[0].length;
  return scan.code[open] === '{' ? scan.pairAt(open) : null;
}

/** The span of the function that is the value at `start`: `{ start, end }`, or null for another value. */
function functionValue(scan, start) {
  const match = FUNCTION_VALUE.exec(scan.code.slice(start, start + 500));
  if (!match) return null;
  const after = start + match[0].length;
  if (match[1] === 'function') {
    const open = scan.code.indexOf('(', after);
    const body = open < 0 ? null : bodyAfter(scan, open);
    // A function that is called where it stands runs, whoever names the variable.
    return body && !isUsedAtOnce(scan, body.close + 1) ? { start, end: body.close } : null;
  }
  const first = after + /^\s*/.exec(scan.code.slice(after, after + 200))[0].length;
  const block = scan.code[first] === '{' ? scan.pairAt(first) : null;
  return { start, end: block ? block.close : lineValueEnd(scan, first) };
}

/** The functions that a source declares by name: `{ name, at, start, end }`, the name's place and the span from the
 * parameters, whose default values run with the body, to its end. */
function namedFunctions(scan) {
  const found = [];
  const add = (name, at, start, end) => found.push({ name, at, start, end });
  for (const match of scan.code.matchAll(DECLARATION)) {
    const parameters = match.index + match[0].length - 1;
    const body = startsStatement(scan, match.index) && bodyAfter(scan, parameters);
    if (body) add(match[1], match.index + match[0].lastIndexOf(match[1]), parameters, body.close);
  }
  for (const match of scan.code.matchAll(VARIABLE)) {
    // `export const` gives the name to other modules.
    if (/\bexport$/.test(scan.code.slice(Math.max(0, match.index - 20), match.index).trimEnd())) continue;
    const body = functionValue(scan, match.index + match[0].length);
    if (body) add(match[1], match.index + match[0].lastIndexOf(match[1]), body.start, body.end);
  }
  return found;
}

/**
 * The names that lead to an object literal: `Shop.orders = { list: {` gives list and orders. Null for an object that is not
 * kept under a name, such as an argument; `[null]` ends the names of a source that is one object, which its includer names.
 */
function containers(scan, pair) {
  const names = [];
  for (let object = pair; ;) {
    const before = scan.text.slice(Math.max(0, object.open - 300), object.open);
    if (!object.parent && !before.trim()) return [...names, null];
    const { name, sign } = assignment(before) ?? {};
    if (!name || FOREIGN_CONTAINER.has(name)) return null;
    names.push(name);
    if (sign === '=') return names;
    object = object.parent;
    if (object?.kind !== '{') return null;
  }
}

/** The entries of the objects that are kept under a name, as namedFunctions gives functions, with `containers` and the
 * place of a `value` that is no function. */
function namedMembers(scan) {
  return scan.pairs.flatMap((pair) => {
    if (pair.kind !== '{') return [];
    const names = containers(scan, pair);
    if (!names) return [];
    return scan.parts(pair).flatMap(({ start, end }) => {
      const text = scan.text.slice(start, end);
      const method = METHOD.exec(text);
      const match = method ?? KEY.exec(text);
      if (!match) return [];
      const name = method ? match[1] : match[2];
      const value = end - text.slice(match[0].length).trimStart().length;
      const callable = Boolean(method) || functionValue(scan, value) !== null;
      const at = start + match[0].lastIndexOf(name);
      return [{ name, at, start, end, containers: names, callable, value: callable ? null : value }];
    });
  });
}

/**
 * What a script does with an object at a mention of its name: 'read' one entry by its name, 'other' for a definition or a
 * test, 'whole' when it hands on the object, or the variable that holds it from there on.
 */
function useOf(code, index, name) {
  const after = code.slice(index + name.length, index + name.length + 60).trimStart();
  if (/^\??\.\s*[\w$]/.test(after) || /^(?:\?\.)?\[\s*(["'])\s*\1\s*\]/.test(after)) return 'read';
  // The ? of r?.[key] and r?.() is no condition; that of r ?.5 : 1 is.
  if (/^(?:=(?![=>])|:|&&|\?(?!\?|\.(?!\d))|[!=]==?)/.test(after)) return 'other';
  const path = code.slice(Math.max(0, index - 200), index);
  const before = path.slice(0, path.length - trailingRun(path, /[\w$.?]/).length).trimEnd();
  if (after.startsWith('||') && /[!=]$/.test(before)) return 'other';
  if (after.startsWith(')') && /(?:\btypeof\s*\(|!|\bif\s*\()$/.test(before)) return 'other';
  const alias = assignment(before);
  const declares = alias?.sign === '=' && /\b(?:const|let|var)$/.test(alias.before);
  const ends = /^(?:;|$)/.test(after) || /^\s*\n/.test(code.slice(index + name.length, index + name.length + 60));
  return declares && ends ? alias.name : 'whole';
}

/** One searchable text of the sources, with the content record it belongs to, if it is one that must be named to be used. */
class Source {
  constructor(text, { unit = null, content = null } = {}) {
    Object.assign(this, { raw: text, unit, content });
  }

  /** The text without comments: a call that is commented out is no use. Offsets stay those of the source. */
  get text() {
    if (this.shown === undefined) {
      this.shown = this.scan ? this.scan.text : withoutComments(this.raw);
    }
    return this.shown;
  }

  /** The text without strings and Liquid. */
  get code() {
    this.masked ??= withoutLiquid(this.scan ? this.scan.code : this.text);
    return this.masked;
  }

  get scan() {
    if (this.scanned === undefined)
      this.scanned = this.unit && isScript(this.unit) ? new ScriptScan(this.raw, this.unit.kind) : null;
    return this.scanned;
  }

  get functions() {
    this.declared ??= this.scan ? [...namedFunctions(this.scan), ...namedMembers(this.scan)] : [];
    return this.declared;
  }

  /**
   * The innermost named function or object entry that the code at a place waits for. What runs as an object is made, such
   * as the request in `{ totals: fetch(url) }`, does not wait for the entry to be read.
   */
  functionAt(offset) {
    return this.functions
      .filter(({ start, end }) => offset >= start && offset <= end)
      .toSorted((a, b) => b.start - a.start)
      .find(({ value = null }) => value === null || offset < value || !runsWithValue(this.scan, value, offset));
  }
}

const isWebFileRecord = ({ file, text }) =>
  /(?:^|[./])webfile\.ya?ml$/i.test(file) ||
  (/(?:^|\/)powerpagecomponent\.xml$/i.test(file) && /<powerpagecomponenttype>\s*3\s*</i.test(text));

/** The script web files: `{ kind, names }` by file, read from the metadata beside each. */
function webFiles({ units, inputs }) {
  const metadata = new Map(inputs.filter(isWebFileRecord).map(({ file, text }) => [file, text]));
  const files = new Map();
  for (const { file, field, kind } of units) {
    if (field || kind !== 'js') continue;
    const component = file.replace(/(?:^|(?<=\/))filecontent\/[^/]+$/i, 'powerpagecomponent.xml');
    const beside = [`${file}.webfile.yml`, `${file}.webfile.yaml`, component].find((name) => metadata.has(name));
    if (!beside) continue;
    const text = metadata.get(beside);
    const url =
      beside === component
        ? componentPayload(text).value?.partialurl
        : /^[ \t]*(?:adx_|mspp_)?partialurl:(.*)$/im.exec(text)?.[1].trim();
    const names = [file.slice(file.lastIndexOf('/') + 1), textValue(url).replaceAll(/^["']|["']$/g, '')];
    files.set(file, {
      kind: 'webfile',
      name: names[1] || names[0],
      names: [...new Set(names.filter(Boolean))],
      ids: [],
    });
  }
  return files;
}

/** The snippets and web templates, by the record and by the file that holds their source. */
function contentRecords(records) {
  const byRecord = new Map(),
    byFile = new Map();
  const perFile = Map.groupBy(records, ({ file }) => file);
  for (const record of records) {
    if (!Object.hasOwn(SIDECAR, record.kind)) continue;
    const name = textValue(record.fields.name);
    const content = { kind: record.kind, name, names: [name], ids: [recordId(record)].filter(Boolean) };
    byRecord.set(record, content);
    byFile.set(record.file.replace(/\.ya?ml$/i, SIDECAR[record.kind]), content);
    if (perFile.get(record.file).length === 1) byFile.set(record.file, content);
    else if (content.ids.length) byFile.set(`${record.file}\0${content.ids[0]}`, content);
  }
  return { byRecord, byFile };
}

/** The searchable texts of an inventory: its content, the other fields of its records and the metadata that is no record. */
function collectSources(input) {
  const files = webFiles(input);
  const { byRecord, byFile } = contentRecords(input.records);
  const contentOf = (unit) =>
    files.get(unit.file) ??
    byFile.get(unit.field ? `${unit.file}\0${id(unit.recordId)}` : unit.file) ??
    byFile.get(unit.file);
  const units = new Map(
    input.units.map((unit) => [unit, new Source(unit.text, { unit, content: contentOf(unit) ?? null })]),
  );
  const known = new Set([...input.units, ...input.records].map(({ file }) => file));
  const own = new Set(['name', 'id', 'webtemplateid', 'contentsnippetid', 'source', 'value']);
  const fields = input.records
    .filter(({ kind }) => kind !== 'webfile')
    .map((record) => {
      const content = byRecord.get(record) ?? null;
      const values = Object.entries(record.fields).filter(([key]) => !content || !own.has(key));
      const text = values
        .map(([, value]) => (typeof value === 'string' ? value : (JSON.stringify(value) ?? '')))
        .join('\n');
      return new Source(text, { content });
    });
  const other = input.inputs
    .filter((item) => !known.has(item.file) && !isWebFileRecord(item))
    // The component list of a Solution names everything it holds.
    .filter(({ file }) => !/(?:^|\/)(?:solution|customizations)\.xml$/i.test(file))
    .map(({ text }) => new Source(text));
  return { units, sources: [...units.values(), ...fields, ...other] };
}

const escaped = (name) => name.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);

class References {
  constructor(input) {
    Object.assign(this, collectSources(input));
    this.found = new Map();
    this.helpers = new KeyHelpers([...this.units.values()]);
  }

  /** Whether a kind of content is looked up by a name that the sources only put together at run time. */
  isDynamic(kind) {
    this.dynamic ??= new Map();
    if (!this.dynamic.has(kind))
      this.dynamic.set(
        kind,
        Boolean(DYNAMIC[kind]) && this.sources.some(({ text }) => DYNAMIC[kind].some((pattern) => pattern.test(text))),
      );
    return this.dynamic.get(kind);
  }

  /** Why the use of a content record cannot be told, or null. */
  undecided({ kind, name, names }) {
    if (this.isDynamic(kind)) return true;
    return !names.every((item) => PLAIN_NAME.test(item)) || (kind === 'contentsnippet' && isPlatformSnippet(name));
  }

  /** A function whose name can be put together, such as window['load' + name] or load{{ name }}(). */
  isComposed(name) {
    this.composed ??= new ComposedNames(this.sources);
    return this.composed.has(name);
  }

  /** The places that name a snippet outside its own text, and whether each is `snippets['…']`. */
  *snippetMentions({ kind, name }) {
    const mention = new RegExp(String.raw`(snippets\s*\[\s*["'])?${escaped(name)}(?:["']\s*\])?`, 'gi');
    for (const source of this.sources) {
      if (source.content?.kind === kind && source.content.name === name) continue;
      for (const { 0: all, 1: lookup, index } of source.text.matchAll(mention))
        yield { source, index, isLookup: Boolean(lookup) && all.endsWith(']') };
    }
  }

  /** Where the text of a request goes when no request uses it as its address: 'flow', 'data' or null. */
  sentTo(unit, request) {
    this.sent ??= new SentText(this);
    return this.sent.target(unit, request);
  }

  /** The places that name a function or a content record: what holds each, null for a place that is always in use. */
  users(node) {
    const key = node.kind === 'function' ? `function ${node.name}` : node;
    if (!this.found.has(key)) this.found.set(key, node.kind === 'function' ? this.callers(node) : this.includers(node));
    return this.found.get(key);
  }

  callers({ name }) {
    const pattern = wordPattern(name);
    const users = new Set();
    for (const source of this.sources) {
      if (!source.raw.includes(name)) continue;
      const declared = new Set(source.functions.filter((item) => item.name === name).map(({ at }) => at));
      for (const { index } of source.text.matchAll(pattern))
        if (!declared.has(index)) users.add(this.holder(source, index));
    }
    return [...users];
  }

  includers(content) {
    const stems = content.kind === 'webfile' ? content.names.map((name) => name.replace(/(?:\.min)?\.\w+$/, '')) : [];
    const names = [...content.names, ...stems, ...content.ids].filter((name) => name.length > 2);
    const pattern = new RegExp(names.map(escaped).join('|'), 'gi');
    const users = new Set();
    for (const source of this.sources) {
      // The own text of the record, also of its other languages, does not put it on a page.
      if (source.content && source.content.kind === content.kind && source.content.name === content.name) continue;
      for (const { index } of source.text.matchAll(pattern)) users.add(this.holder(source, index));
    }
    return [...users];
  }

  holder(source, offset) {
    const inside = source.functionAt(offset);
    return inside ? this.functionNode(inside, source.content) : source.content;
  }

  /** One node for each name: which of two functions of one name a call means is not told apart. */
  functionNode({ name, containers: names = [] }, content) {
    this.nodes ??= new Map();
    if (!this.nodes.has(name)) this.nodes.set(name, { kind: 'function', name, containers: new Set() });
    const node = this.nodes.get(name);
    for (const item of names) node.containers.add(item ?? content);
    return node;
  }

  /**
   * Whether an object can be read as a whole, for example passed on or walked through: then a key is in use without its name.
   * `container` is the name that holds the object, or the content record that is the object.
   */
  isPassedOn(container) {
    this.passed ??= new Map();
    if (!this.passed.has(container))
      this.passed.set(container, typeof container === 'string' ? this.leaks(container) : this.isInserted(container));
    return this.passed.get(container);
  }

  leaks(name) {
    const names = new Set([name]);
    let read = false;
    for (const item of names) {
      if (this.helpers.handsOut(item)) return true;
      for (const { source, index } of this.mentions(item)) {
        const use = this.objectUse(source, index, item);
        if (use === 'whole') return true;
        if (use === 'read') read = true;
        // const orders = Shop.orders; holds the same object under one more name.
        else if (use !== 'other') names.add(use);
        if (/^["']\]/.test(source.text.slice(index + item.length, index + item.length + 2))) return true;
      }
    }
    // Without a single read the object is made for something outside the sources.
    return !read;
  }

  /** useOf for a mention, where a call that reads one written entry through a helper is a read as well. */
  objectUse(source, index, name) {
    if (this.helpers.isParameter(source, index, name)) return 'other';
    const use = useOf(source.code, index, name);
    return use === 'whole' && this.helpers.readsByName(source, index, name) ? 'read' : use;
  }

  /** Every place of a name in the scripts and the markup, outside strings and Liquid. */
  *mentions(name) {
    for (const source of this.sources) {
      if (!source.unit || !source.raw.includes(name)) continue;
      const { text } = source;
      for (const { index } of text.matchAll(wordPattern(name)))
        if (
          source.code.startsWith(name, index) ||
          /^["']\]/.test(text.slice(index + name.length, index + name.length + 2))
        )
          yield { source, index };
    }
  }

  /** Whether a snippet that is one object goes anywhere but into `name: {{ snippets['…'] }}` or `name = …`. */
  isInserted(content) {
    if (content?.kind !== 'contentsnippet') return true;
    const lookup = new RegExp(String.raw`snippets\s*\[\s*["']${escaped(content.name)}["']\s*\]`, 'gi');
    const mention = new RegExp(escaped(content.name), 'gi');
    let holders = 0;
    for (const source of this.sources) {
      if (source.content?.kind === content.kind && source.content.name === content.name) continue;
      const { text } = source;
      const places = [...text.matchAll(lookup)];
      if (places.length !== [...text.matchAll(mention)].length) return true;
      for (const { index } of places) {
        const before = text.slice(Math.max(0, index - 200), index).trimEnd();
        const holder = /\{\{-?$/.test(before) ? assignment(before.replace(/\{\{-?$/, '')) : null;
        if (!holder || this.isPassedOn(holder.name)) return true;
        holders++;
      }
    }
    return holders === 0;
  }

  /** Whether a function or key can be reached without its name standing anywhere. */
  isOpen({ name, containers: names }) {
    return this.isComposed(name) || [...names].some((item) => this.isPassedOn(item));
  }

  /** Whether something that is always in use leads to a node, through whatever names it. */
  isUsed(node) {
    const seen = new Set([node]);
    for (const item of seen) {
      if (item === null) return true;
      if (item.kind === 'function' ? this.isOpen(item) : this.undecided(item)) return true;
      for (const user of this.users(item)) seen.add(user);
    }
    return false;
  }

  /** What of a finding's place nothing uses: `{ kind, name }` or null. */
  unused(unit, offset) {
    const source = this.units.get(unit);
    if (!source) return null;
    if (source.content && !this.isUsed(source.content))
      return { kind: CONTENT[source.content.kind], name: source.content.name };
    const inside = source.functionAt(offset);
    if (!inside || this.isUsed(this.functionNode(inside, source.content))) return null;
    return { kind: inside.callable === false ? 'object-key' : 'function', name: inside.name };
  }
}

const WHY = {
  function: (name) => `nothing in the sources calls the function ${name}`,
  'object-key': (name) => `nothing in the sources reads the key ${name}`,
  'content-snippet': (name) => `nothing in the sources names the content snippet ${name}`,
  'web-template': (name) => `nothing in the sources includes the web template ${name}`,
  'web-file': (name) => `nothing in the sources loads the web file ${name}`,
};

/** A file that the inventory did not read can hold the missing use. */
function unreadFile({ inputs, skipped, syntax }) {
  const read = new Set([...inputs, ...syntax].map(({ file }) => file));
  return skipped.some(({ file }) => !read.has(file));
}

/** Why nothing uses the code: the text that a message ends with. */
export const unreachableText = (unused) =>
  `Not reachable: ${[...new Set(unused.map(({ kind, name }) => WHY[kind](name)))].join(', and ')}.`;

/**
 * Tells which PP-API-006 findings lie in code that nothing uses. `unused(unit, offset)` answers what nothing uses there,
 * `{ kind, name }`, or null without a sure answer. `count(unused)` counts a finding with what `unused` gave for it.
 * `sentTo(unit, request)` tells where the text of a request goes that is only sent as data. `coverage()` says what was
 * counted and what the analysis has no references for.
 */
export function webApiReachability(input) {
  const counts = {};
  const incomplete = unreadFile(input);
  let references = null,
    examined = 0;
  return {
    unused(unit, offset) {
      if (incomplete) return null;
      references ??= new References(input);
      return references.unused(unit, offset);
    },
    sentTo(unit, request) {
      if (incomplete) return null;
      references ??= new References(input);
      return references.sentTo(unit, request);
    },
    count(unused) {
      examined++;
      if (unused) counts[unused.kind] = (counts[unused.kind] ?? 0) + 1;
    },
    coverage: () => ({
      findings: examined,
      unreachable: Object.values(counts).reduce((sum, number) => sum + number, 0),
      byKind: counts,
      checkedKinds: ['function', 'object-key', ...Object.values(CONTENT)],
      notCheckedKinds: [
        'web-page',
        'basic-form',
        'advanced-form-step',
        'list',
        ...(references ? Object.keys(DYNAMIC).filter((kind) => references.isDynamic(kind)) : []).map(
          (kind) => CONTENT[kind],
        ),
      ],
      reason: incomplete ? 'sources-not-read' : null,
    }),
  };
}
