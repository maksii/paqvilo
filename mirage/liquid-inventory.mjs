#!/usr/bin/env node
import { reportResult } from '../lense/cli-contract.mjs';
import { startedAsProgram, reportCliError } from './cli-output.mjs';
import { assertKeepsInputs, assertReportOutput } from './lib/report-output.mjs';
import { siteInputFiles } from './lib/site-input-files.mjs';
import { assertProjectOutput } from './lib/project-output.mjs';
import { assertToolPaths, parseToolArgs, inventoryInputs } from './tool-options.mjs';
import { mirageToolHelp, mirageToolUsage } from './tool-registry.mjs';
/**
 * Liquid inventory for an exported Power Pages site (PAC standard YAML or enhanced data model).
 *
 *   node mirage/liquid-inventory.mjs --portal <dir> [--json] [--out FILE]
 *        [--include-inactive] [--sources] [--strict]
 *
 * Every source the Mirage renders through Liquid is scanned: web templates, page copy,
 * page custom JavaScript/CSS, content snippets and basic form, list and advanced form step
 * custom JavaScript (all languages). Tags, filters, objects and first-level object properties
 * are counted and checked against the Mirage renderer itself: registered tags and filters,
 * the global objects of a page context, include/extends resolution and a nil probe of the
 * documented properties of closed objects (request, sitemap, forloop, tablerowloop and the
 * drop properties of page, website and user).
 *
 * `unsupported` lists only constructs Power Pages provides that the renderer lacks. Syntax
 * errors (which Power Pages reports the same way), unresolved includes and variables that are
 * never defined (nil on both platforms) are reported separately. Read-only: nothing is written
 * unless --out is given.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  correctedField,
  correctedNote,
  importForInventory,
  inventoryStateLines,
  inventoryStateNote,
  isProfiledField,
} from './lib/inventory-source.mjs';
import { createPortalRenderer } from './lib/liquid.mjs';
import { Block, Variable } from './lib/liquid-engine.mjs';
import { liquidCodeEnd } from './lib/text-scanning.mjs';
import { findingSummary, sortFindings, summaryLines } from '../lense/findings.mjs';
import { printableText } from '../lense/printable.mjs';

const WORD = String.raw`\p{L}\p{Mn}\p{Nd}\p{Pc}`;
const TAG_NAME = new RegExp(String.raw`^\s*([${WORD}]+)\s*([\s\S]*)$`, 'u');
const FRAGMENTS = /"[^"]*"|'[^']*'|(?:[^\s,|:'"]|"[^"]*"|'[^']*')+|[|,:]/gu; // NOSONAR: regex kept: a rewrite would change matches or captures
const PATH_PARTS = new RegExp(String.raw`\[[^\]]+\]|[${WORD}-]+\??`, 'gu');
const IDENTIFIER_START = /^[\p{L}_]/u;
const RANGE_ENVELOPE = /^\(\S+\)$/;
const QUOTED = /^(["'])([\s\S]*)\1$/;
const LITERALS = new Set(['true', 'false', 'nil', 'null', 'empty', 'blank']);
/** Condition operators (DotLiquid Condition.Operators, case-insensitive) and tag keywords. */
const KEYWORDS = new Set([
  'and',
  'or',
  'contains',
  'startswith',
  'endswith',
  'haskey',
  'hasvalue',
  'in',
  'with',
  'for',
  'reversed',
  'by',
]);
const INTERMEDIATE_TAGS = new Set(['else', 'elsif', 'elseif', 'when']);

/** Global objects Power Pages documents ("Available Liquid objects"). */
const DOCUMENTED_GLOBALS = new Set([
  'ads',
  'blogs',
  'entities',
  'events',
  'forums',
  'knowledge',
  'now',
  'page',
  'params',
  'polls',
  'request',
  'settings',
  'sitemap',
  'sitemarkers',
  'snippets',
  'user',
  'weblinks',
  'website',
]);
/** Tags Power Pages documents (conditional, iteration, variable, template and Dataverse tags). */
const DOCUMENTED_TAGS = new Set([
  'assign',
  'block',
  'capture',
  'case',
  'chart',
  'codecomponent',
  'comment',
  'cycle',
  'editable',
  'entityform',
  'entitylist',
  'entityview',
  'extends',
  'fetchxml',
  'for',
  'if',
  'include',
  'log',
  'powerbi',
  'raw',
  'searchindex',
  'substitution',
  'tablerow',
  'unless',
  'webform',
]);
/** Filters Power Pages documents ("Available Liquid filters"). */
const DOCUMENTED_FILTERS = new Set([
  'add_query',
  'append',
  'base',
  'batch',
  'boolean',
  'capitalize',
  'ceil',
  'concat',
  'current_sort',
  'date',
  'date_add_days',
  'date_add_hours',
  'date_add_minutes',
  'date_add_months',
  'date_add_seconds',
  'date_add_years',
  'date_to_iso8601',
  'date_to_rfc822',
  'decimal',
  'default',
  'divided_by',
  'downcase',
  'escape',
  'except',
  'file_size',
  'first',
  'floor',
  'group_by',
  'h',
  'has_role',
  'host',
  'html_safe_escape',
  'integer',
  'join',
  'last',
  'liquid',
  'metafilters',
  'minus',
  'modulo',
  'newline_to_br',
  'order_by',
  'path',
  'path_and_query',
  'plus',
  'port',
  'prepend',
  'random',
  'remove',
  'remove_first',
  'remove_query',
  'replace',
  'replace_first',
  'reverse_sort',
  'round',
  'scheme',
  'select',
  'shuffle',
  'size',
  'skip',
  'split',
  'string',
  'strip_html',
  'strip_newlines',
  'take',
  'text_to_html',
  'then_by',
  'times',
  'truncate',
  'truncate_words',
  'upcase',
  'url_escape',
  'where',
  'xml_escape',
]);
/** Objects that exist only inside the tag that provides them. */
const CONTEXTUAL_OBJECTS = {
  forloop: 'for',
  tablerowloop: 'tablerow',
  entitylist: 'entitylist',
  entityview: 'entityview',
  searchindex: 'searchindex',
};
/**
 * Documented properties of objects whose members are a closed set, plus the drop properties
 * of the entity objects (their remaining members are Dataverse attributes).
 */
const DOCUMENTED_PROPERTIES = {
  request: ['params', 'path', 'path_and_query', 'query', 'url'],
  sitemap: ['current', 'root'],
  forloop: ['first', 'index', 'index0', 'last', 'length', 'rindex', 'rindex0'],
  tablerowloop: [
    'col',
    'col0',
    'col_first',
    'col_last',
    'first',
    'index',
    'index0',
    'last',
    'length',
    'rindex',
    'rindex0',
  ],
  page: ['breadcrumbs', 'children', 'id', 'parent', 'title', 'url', 'logical_name'],
  website: [
    'id',
    'logical_name',
    'sign_in_url',
    'sign_in_url_substitution',
    'sign_out_url',
    'sign_out_url_substitution',
  ],
  user: ['id', 'logical_name', 'roles'],
};
const CLOSED_OBJECTS = new Set(['request', 'sitemap', 'forloop', 'tablerowloop']);
const ENTITY_OBJECTS = new Set(['page', 'website', 'user']);
const DICTIONARY_OBJECTS = new Set(['settings', 'snippets', 'sitemarkers', 'weblinks', 'entities', 'params', 'resx']);

/** Record kinds and the fields the Mirage renders through Liquid. */
const SOURCE_FIELDS = {
  webtemplate: [['web-template', 'source.html', 'source']],
  webpage: [
    ['page-copy', 'copy.html', 'copy'],
    ['page-javascript', 'custom_javascript.js', 'customjavascript'],
    ['page-css', 'custom_css.css', 'customcss'],
  ],
  contentsnippet: [['content-snippet', 'value.html', 'value']],
  basicform: [['basic-form-javascript', 'custom_javascript.js', 'customjavascript']],
  list: [['list-javascript', 'custom_javascript.js', 'customjavascript']],
  advancedformstep: [['advanced-form-step-javascript', 'custom_javascript.js', 'customjavascript']],
};

const fieldOf = (record, name) => record[`adx_${name}`] ?? record[`mspp_${name}`] ?? record[name];

/** Localized enhanced values are JSON arrays of { LCID, Value }; every language is scanned. */
function localizedValues(value) {
  if (typeof value !== 'string') return value == null ? [] : [{ lcid: null, text: String(value) }];
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed) && parsed.some((entry) => entry && 'LCID' in entry))
      return parsed.map((entry) => ({ lcid: Number(entry.LCID), text: String(entry?.Value ?? '') }));
  } catch {
    /* Keep the authored fallback when optional source evidence is unavailable. */
  }
  return [{ lcid: null, text: value }];
}

/** The texts of a field. YAML layouts (PAC YAML and .powerpages-site) keep them in side files. */
async function fieldTexts(record, suffix, fieldName) {
  const file = isProfiledField(record, fieldName) ? null : yamlSourceFile(record, suffix);
  if (file) {
    try {
      return [{ lcid: null, text: await fs.readFile(file, 'utf8'), file }];
    } catch {
      /* Keep the authored fallback when optional source evidence is unavailable. */
    }
  }
  return localizedValues(fieldOf(record, fieldName)).map((entry) => ({ ...entry, file: record._file }));
}

/** Collect Liquid-bearing sources from imported portal records. */
async function collectSources(portal, { includeInactive = false } = {}) {
  const sources = [];
  let inactive = 0;
  for (const record of portal.records ?? []) {
    const info = sourceRecordInfo(record, includeInactive);
    if (!info) continue;
    inactive += Number(!info.isActive);
    const { isActive } = info;
    for (const [kind, suffix, fieldName] of sourceFieldsToCollect(info)) {
      const values = await fieldTexts(record, suffix, fieldName);
      const corrected = correctedField(record, fieldName);
      sources.push(
        ...sourcesForValues(values, record, kind, isActive, portal).map((source) => ({ ...source, ...corrected })),
      );
    }
  }
  return { sources, inactive };
}

function sourceRecordInfo(record, includeInactive) {
  const fields = SOURCE_FIELDS[record.kind];
  if (!fields) return null;
  const isActive = Number(fieldOf(record, 'statecode') ?? record.statecode ?? 0) !== 1;
  return { fields, isActive, skip: !isActive && !includeInactive };
}

function sourceFieldsToCollect(info) {
  return info.skip ? [] : info.fields;
}

function yamlSourceFile(record, suffix) {
  if (!record._file || !/\.ya?ml$/i.test(record._file)) return null;
  return `${record._file.replace(/\.ya?ml$/i, '')}.${suffix}`;
}

function sourcesForValues(values, record, kind, isActive, portal) {
  const sources = [];
  for (const { lcid, text, file } of values) {
    if (!text || (!text.includes('{{') && !text.includes('{%'))) continue;
    sources.push({
      kind,
      name: record.name ?? record.id,
      id: record.id,
      lcid,
      active: isActive,
      file: file ? path.relative(portal.sourceDir, file) : null,
      text,
    });
  }
  return sources;
}

/** Position-aware token scan that ends each tag and output where the DotLiquid tokenizer of a hosted site does. */
export function scanTokens(source, rawTags) {
  const text = String(source ?? '');
  const tokens = [];
  const start = /\{\{|\{%/g;
  let position = 0;
  for (;;) {
    start.lastIndex = position;
    const match = start.exec(text);
    if (!match) break;
    const parsed = readLiquidToken(text, match);
    tokens.push(parsed.token);
    position = parsed.position;
    if (parsed.token.type === 'tag' && parsed.token.closed) {
      const next = rawTagEnd(text, parsed.token.markup, position, rawTags);
      if (next === null) break;
      position = next;
    }
  }
  return tokens;
}

function readLiquidToken(text, match) {
  const isTag = match[0] === '{%';
  const end = liquidCodeEnd(text, match.index + 2, isTag);
  const i = end < 0 ? text.length : end;
  const closed = end >= 0 && text.startsWith(isTag ? '%}' : '}}', end - 2);
  const markup = text
    .slice(match.index + 2, end < 0 ? i : i - 2)
    .replace(/^-/, '')
    .replace(/-$/, '');
  return { token: { type: isTag ? 'tag' : 'output', offset: match.index, markup, closed }, position: i };
}

function rawTagEnd(text, markup, position, rawTags) {
  const name = TAG_NAME.exec(markup)?.[1];
  if (!name || !rawTags.has(name)) return position;
  const end = new RegExp(String.raw`\{%-?\s*end${name}\s*-?%\}`, 'g');
  end.lastIndex = position;
  const found = end.exec(text);
  return found ? found.index : null;
}

/** Variable paths referenced by an expression (filter names and named-argument keys excluded). */
export function expressionPaths(expression) {
  const fragments = String(expression ?? '').match(FRAGMENTS) ?? [];
  const paths = [];
  for (let i = 0; i < fragments.length; i++) {
    const fragment = fragments[i];
    if (fragment === '|' || fragment === ',' || fragment === ':') continue;
    if (fragments[i - 1] === '|') continue; // filter name
    if (fragments[i + 1] === ':') continue; // named argument key
    paths.push(...fragmentPaths(fragment));
  }
  return paths;
}

function fragmentPaths(fragment) {
  const range = rangeParts(fragment);
  if (range) return [...fragmentPaths(range[0]), ...fragmentPaths(range[1])];
  if (QUOTED.test(fragment) || /^[+-]?\d/.test(fragment)) return [];
  if (!IDENTIFIER_START.test(fragment) && !fragment.startsWith('[')) return [];
  const parts = fragment.match(PATH_PARTS) ?? [];
  if (!parts.length) return [];
  const nested = [];
  const keys = parts.map((part) => {
    if (!part.startsWith('[')) return part.replace(/\?$/, '');
    const inner = part.slice(1, -1).trim();
    const quoted = QUOTED.exec(inner);
    if (quoted) return quoted[2];
    if (/^[+-]?\d+$/.test(inner)) return Number(inner);
    nested.push(...expressionPaths(inner));
    return null;
  });
  const root = keys[0];
  if (typeof root !== 'string' || LITERALS.has(root.toLowerCase()) || KEYWORDS.has(root.toLowerCase())) return nested;
  // Variable names are case-insensitive (Adxstudio InvariantCultureNamingConvention: OrdinalIgnoreCase).
  return [
    {
      root: root.toLowerCase(),
      member: typeof keys[1] === 'string' ? keys[1] : null,
      dynamicMember: keys.length > 1 && keys[1] === null,
    },
    ...nested,
  ];
}

function rangeParts(fragment) {
  if (!RANGE_ENVELOPE.test(fragment)) return null;
  const body = fragment.slice(1, fragment.lastIndexOf(')'));
  // The old first greedy capture selected the last separator with a nonempty right operand.
  const separator = body.lastIndexOf('..', body.length - 3);
  return separator < 1 ? null : [body.slice(0, separator), body.slice(separator + 2)];
}

/** Attribute names (`name: value`) of a tag's markup. */
function attributeNames(markup) {
  const fragments = String(markup ?? '').match(FRAGMENTS) ?? [];
  return fragments.filter((fragment, i) => fragments[i + 1] === ':' && IDENTIFIER_START.test(fragment));
}

/** Analyse one tag: definitions it creates, paths it reads, include targets and filters. */
function analyseTag(name, markup) {
  const result = { definitions: [], paths: [], include: null, filters: [] };
  switch (name) {
    case 'assign':
      analyseAssignment(markup, result);
      break;
    case 'capture':
    case 'increment':
    case 'decrement':
    case 'fetchxml':
      analyseDefinition(markup, result);
      break;
    case 'for':
    case 'tablerow':
      analyseIteration(markup, result);
      break;
    case 'include':
    case 'extends':
      analyseInclude(name, markup, result);
      break;
    case 'else': // DotLiquid ignores else markup ({% else if x %} is a plain else)
    case 'block':
    case 'endblock':
    case 'raw':
    case 'comment':
    case 'literal':
    case 'substitution':
      break;
    case 'editable': {
      result.paths.push(...expressionPaths(markup));
      break;
    }
    default:
      result.paths.push(...expressionPaths(markup));
  }
  return result;
}

function analyseAssignment(markup, result) {
  const match = /^\s*([^=\s]+)\s*=\s*([\s\S]*)$/.exec(markup); // NOSONAR: regex kept: linear on bounded input, a rewrite would change matches
  if (!match) return;
  result.definitions.push(match[1]);
  const variable = new Variable(match[2]);
  if (variable.name != null) result.paths.push(...fragmentPaths(variable.name));
  for (const filter of variable.filters) {
    result.filters.push(filter.name);
    for (const arg of filter.args) result.paths.push(...fragmentPaths(arg));
  }
}

function analyseDefinition(markup, result) {
  const variable = /^\s*([^\s]+)/.exec(markup)?.[1];
  if (variable) result.definitions.push(variable.replace(QUOTED, '$2'));
}

function analyseIteration(markup, result) {
  const match = /^\s*([^\s]+)\s+in\s+([\s\S]*)$/.exec(markup); // NOSONAR: regex kept: linear on bounded input, a rewrite would change matches
  if (!match) return;
  result.definitions.push(match[1]);
  result.paths.push(...expressionPaths(match[2]));
}

function analyseInclude(name, markup, result) {
  const fragments = String(markup).match(FRAGMENTS) ?? [];
  const target = fragments[0];
  if (target) {
    const quoted = QUOTED.exec(target);
    result.include = quoted ? { name: quoted[2], dynamic: false } : { name: target, dynamic: true };
    if (!quoted) result.paths.push(...fragmentPaths(target));
  }
  if (name !== 'include') return;
  result.definitions.push(...attributeNames(markup));
  result.paths.push(...expressionPaths(fragments.slice(1).join(' ')));
}

function lineAt(lineStarts, offset) {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (lineStarts[mid] <= offset) low = mid;
    else high = mid - 1;
  }
  return low + 1;
}

class Counter {
  constructor() {
    this.entries = new Map();
  }
  add(name, location) {
    let entry = this.entries.get(name);
    if (!entry) {
      entry = { name, count: 0, sources: new Set(), examples: [] };
      this.entries.set(name, entry);
    }
    entry.count++;
    entry.sources.add(location.source);
    if (entry.examples.length < 3 && !entry.examples.some((example) => example.source === location.source))
      entry.examples.push(location);
  }
  list(extra = () => ({})) {
    return [...this.entries.values()]
      .sort((a, b) => b.count - a.count || String(a.name).localeCompare(String(b.name)))
      .map((entry) => ({
        name: entry.name,
        count: entry.count,
        sources: entry.sources.size,
        examples: entry.examples,
        ...extra(entry),
      }));
  }
}

/** Probe which documented properties the renderer resolves to a non-nil value. */
async function probeProperties(renderer, portal, references) {
  const page = portal.pages.find((candidate) => candidate.parentId) ?? portal.pages[0];
  const results = {};
  if (!page) return results;
  const contextFor = () =>
    renderer.contextForPage(page, `${page.url}?inventory=1`, {
      user: {
        id: '00000000-0000-0000-0000-000000000001',
        contactid: '00000000-0000-0000-0000-000000000001',
        fullname: 'Inventory probe',
        roles: ['Authenticated Users'],
      },
    });
  for (const reference of references) {
    const [root, member] = reference.split('.');
    const test = `{% if ${root}.${member} == nil %}N{% else %}Y{% endif %}`;
    let template = test;
    if (root === 'forloop') template = `{% for inventory_item in (1..2) %}${test}{% endfor %}`;
    else if (root === 'tablerowloop') template = `{% tablerow inventory_item in (1..2) %}${test}{% endtablerow %}`;
    try {
      results[reference] = /Y/.test(await renderer.renderString(template, contextFor()));
    } catch {
      results[reference] = false;
    }
  }
  return results;
}

/** Build the inventory of an imported portal model. */
export async function inventoryPortal(portal, { includeInactive = false, includeSources = false } = {}) {
  const renderer = createPortalRenderer(portal);
  const { engine } = renderer;
  const rawTags = engine.rawTags;
  const structural = new Set(INTERMEDIATE_TAGS);
  for (const [name, type] of engine.tags) if (type.prototype instanceof Block) structural.add(`end${name}`);
  let globals = [];
  try {
    const page = portal.pages[0] ?? { id: 'inventory', url: '/', title: 'Inventory', name: 'Inventory' };
    globals = Object.keys(renderer.contextForPage(page)).filter((key) => !key.startsWith('__'));
  } catch {
    /* Keep the authored fallback when optional source evidence is unavailable. */
  }
  const globalSet = new Set(globals.map((name) => name.toLowerCase()));

  const { sources, inactive } = await collectSources(portal, { includeInactive });
  const tags = new Counter();
  const filters = new Counter();
  const objects = new Counter();
  const properties = new Counter();
  const includes = new Counter();
  const definitions = new Set();
  const syntaxErrors = [];
  const byKind = {};
  const sourceSummaries = [];
  const analysisContext = {
    engine,
    rawTags,
    tags,
    filters,
    objects,
    properties,
    includes,
    definitions,
    syntaxErrors,
    byKind,
  };
  for (const source of sources)
    sourceSummaries.push(...analyseInventorySource(source, analysisContext, includeSources));
  // Contextual objects defined by tags in use.
  const tagNames = new Set(tags.entries.keys());
  const objectStatus = (name) => inventoryObjectStatus(name, globalSet, tagNames, definitions);
  // Properties: probe documented members of closed and entity objects.
  const probeTargets = inventoryProbeTargets(properties, objectStatus, globalSet);
  const probed = await probeProperties(renderer, portal, probeTargets);
  const propertyStatus = (name) => inventoryPropertyStatus(name, objectStatus, probed);
  const includeList = [];
  for (const entry of includes.list())
    includeList.push({ ...entry, resolution: await inventoryIncludeStatus(entry, engine, portal) });

  // A tag the engine lacks is a parse error ("Unknown tag") on both platforms unless Power Pages
  // documents it. A filter the engine lacks returns its input unchanged on both platforms
  // (DotLiquid Context.Invoke) unless Power Pages documents it.
  const tagList = tags.list((entry) => tagInventoryStatus(entry, engine, structural));
  const filterList = filters.list((entry) => filterInventoryStatus(entry, engine));
  const objectList = objects.list((entry) => ({ status: objectStatus(entry.name) }));
  const propertyList = properties.list((entry) => ({ status: propertyStatus(entry.name) }));
  const unsupported = [
    ...tagList.filter((entry) => entry.status === 'unsupported').map((entry) => ({ kind: 'tag', ...entry })),
    ...filterList.filter((entry) => entry.status === 'unsupported').map((entry) => ({ kind: 'filter', ...entry })),
    ...objectList.filter((entry) => entry.status === 'unsupported').map((entry) => ({ kind: 'object', ...entry })),
    ...propertyList.filter((entry) => entry.status === 'unsupported').map((entry) => ({ kind: 'property', ...entry })),
  ].map(({ kind, name, count, sources: sourceCount, examples }) => ({
    kind,
    name,
    count,
    sources: sourceCount,
    examples,
  }));
  return {
    portal: portal.sourceDir,
    format: portal.format,
    renderer: { tags: engine.tags.size, filters: engine.filters.size, globals },
    sources: { total: sources.length, inactiveRecords: inactive, inactiveIncluded: includeInactive, byKind },
    totals: {
      tags: tagList.reduce((sum, entry) => sum + entry.count, 0),
      filters: filterList.reduce((sum, entry) => sum + entry.count, 0),
      objects: objectList.reduce((sum, entry) => sum + entry.count, 0),
    },
    tags: tagList,
    filters: filterList,
    objects: objectList,
    properties: propertyList,
    includes: includeList,
    syntaxErrors: sortFindings(syntaxErrors),
    undefinedObjects: objectList.filter((entry) => entry.status === 'undefined').map((entry) => entry.name),
    unknownTags: tagList.filter((entry) => entry.status === 'unknown').map((entry) => entry.name),
    unknownFilters: filterList.filter((entry) => entry.status === 'unknown').map((entry) => entry.name),
    missingIncludes: includeList.filter((entry) => entry.resolution === 'missing').map((entry) => entry.name),
    unsupported,
    ...(includeSources ? { sourceList: sourceSummaries } : {}),
  };
}

function addInventoryPaths(paths, location, objects, properties) {
  for (const reference of paths) {
    objects.add(reference.root, location);
    if (reference.member) properties.add(`${reference.root}.${reference.member}`, location);
  }
}

function analyseInventorySource(source, context, includeSources) {
  const { engine, rawTags, tags, filters, objects, properties, includes, definitions, syntaxErrors, byKind } = context;
  byKind[source.kind] = (byKind[source.kind] ?? 0) + 1;
  const corrected = source.correctedBy === undefined ? {} : { correctedBy: source.correctedBy };
  const lcidSuffix = source.lcid ? `[${source.lcid}]` : '';
  const label = `${source.kind}:${source.name}${lcidSuffix}`;
  const lineStarts = [0];
  for (let i = 0; i < source.text.length; i++) if (source.text[i] === '\n') lineStarts.push(i + 1);
  try {
    engine.parse(source.text);
  } catch (error) {
    syntaxErrors.push({ source: label, file: source.file, message: error.message, ...corrected });
  }
  const tokens = scanTokens(source.text, rawTags);
  let tagCount = 0;
  let outputCount = 0;
  for (const token of tokens) {
    const location = { source: label, file: source.file, line: lineAt(lineStarts, token.offset), ...corrected };
    if (token.type === 'output') {
      outputCount++;
      analyseOutputToken(token, location, filters, objects, properties);
      continue;
    }
    tagCount++;
    analyseTagToken(token, location, { tags, filters, objects, properties, includes, definitions });
  }
  if (!includeSources) return [];
  return [
    { source: label, file: source.file, active: source.active, tags: tagCount, outputs: outputCount, ...corrected },
  ];
}

function analyseOutputToken(token, location, filters, objects, properties) {
  const variable = new Variable(token.markup);
  if (variable.name != null) addInventoryPaths(fragmentPaths(variable.name), location, objects, properties);
  for (const filter of variable.filters) {
    filters.add(filter.name, location);
    for (const arg of filter.args) addInventoryPaths(fragmentPaths(arg), location, objects, properties);
  }
}

function analyseTagToken(token, location, context) {
  const { tags, filters, objects, properties, includes, definitions } = context;
  const parsed = TAG_NAME.exec(token.markup);
  if (!parsed) return;
  const [, name, markup] = parsed;
  tags.add(name, location);
  const analysis = analyseTag(name, markup);
  for (const definition of analysis.definitions) definitions.add(definition.toLowerCase());
  for (const filter of analysis.filters) filters.add(filter, location);
  addInventoryPaths(analysis.paths, location, objects, properties);
  if (analysis.include)
    includes.add(analysis.include.dynamic ? `{${analysis.include.name}}` : analysis.include.name, location);
}

function inventoryObjectStatus(name, globalSet, tagNames, definitions) {
  if (globalSet.has(name)) return 'global';
  if (CONTEXTUAL_OBJECTS[name]) return tagNames.has(CONTEXTUAL_OBJECTS[name]) ? 'contextual' : 'undefined';
  if (definitions.has(name)) return 'local';
  if (DOCUMENTED_GLOBALS.has(name)) return 'unsupported';
  return 'undefined';
}

function inventoryPropertyStatus(name, objectStatus, probed) {
  const [root, member] = name.split('.');
  const rootStatus = objectStatus(root);
  if (rootStatus === 'local' || rootStatus === 'undefined') return rootStatus;
  if (rootStatus === 'unsupported') return 'unsupported-object';
  if (['entitylist', 'entityview', 'searchindex'].includes(root)) return 'component';
  if (DICTIONARY_OBJECTS.has(root)) return 'key';
  const documented = DOCUMENTED_PROPERTIES[root]?.includes(member.toLowerCase());
  if (Object.hasOwn(probed, name)) {
    if (probed[name]) return documented ? 'supported' : 'supported-undocumented';
    return documented ? 'unsupported' : 'nil';
  }
  if (ENTITY_OBJECTS.has(root)) return 'attribute';
  return 'unchecked';
}

function inventoryProbeTargets(properties, objectStatus, globalSet) {
  const targets = [];
  for (const name of properties.entries.keys()) {
    const [root, member] = name.split('.');
    if (objectStatus(root) === 'local' && !globalSet.has(root)) continue;
    if (DOCUMENTED_PROPERTIES[root]?.includes(member.toLowerCase()) || CLOSED_OBJECTS.has(root)) targets.push(name);
  }
  return targets;
}

async function inventoryIncludeStatus(entry, engine, portal) {
  if (entry.name.startsWith('{')) return 'dynamic';
  const codes = [];
  const probeContext = { diagnostic: (code) => codes.push(code) };
  const resolved = await engine.loadTemplateSource(entry.name, probeContext);
  if (codes.includes('liquid-template-not-found')) return 'missing';
  if (codes.includes('liquid-managed-template-source')) return 'runtime-managed';
  const record = Object.values(portal.templates ?? {}).find(
    (t) => String(t?.name ?? '').toLowerCase() === entry.name.toLowerCase(),
  );
  return record && resolved === record.source ? 'web-template' : 'runtime';
}

function tagInventoryStatus(entry, engine, structural) {
  let status = 'unknown';
  if (engine.tags.has(entry.name)) status = 'supported';
  else if (structural.has(entry.name)) status = 'structural';
  else if (DOCUMENTED_TAGS.has(entry.name)) status = 'unsupported';
  return { status };
}

function filterInventoryStatus(entry, engine) {
  let status = 'unknown';
  if (engine.filters.has(entry.name)) status = 'supported';
  else if (DOCUMENTED_FILTERS.has(entry.name)) status = 'unsupported';
  return { status };
}

/** What each kind of finding of the inventory means, worst first. */
const FINDING_KINDS = {
  syntaxError: ['error', 'LIQUID_SYNTAX_ERROR'],
  unknownTag: ['error', 'LIQUID_TAG_UNKNOWN'],
  unsupported: ['error', 'LIQUID_UNSUPPORTED'],
  missingInclude: ['warning', 'LIQUID_INCLUDE_MISSING'],
  unknownFilter: ['warning', 'LIQUID_FILTER_UNKNOWN'],
  undefinedObject: ['hint', 'LIQUID_OBJECT_UNDEFINED'],
};
const PRINTED_SYNTAX_ERRORS = 20;
/** What to do about a filter that templates use although Power Pages does not have it. */
const UNKNOWN_FILTER_ADVICE = new Map([
  ['json', '. Power Pages has no json filter: write quotation marks and escapes in the template'],
  ['percent', ". Power Pages has no percent filter: write format: 'P0'"],
]);
const unknownFilterAdvice = (name) => UNKNOWN_FILTER_ADVICE.get(name) ?? '';

/** The findings of an inventory; those about a name carry the first place that uses it. */
function inventoryFindings(report) {
  const finding = (kind, message, { source, line } = {}) => {
    const [severity, code] = FINDING_KINDS[kind];
    return { severity, code, message, source, line };
  };
  const named = (kind, names, entries, text, advice = () => '') =>
    names.map((name) => {
      const entry = entries.find((item) => item.name === name);
      return finding(kind, `${text}: ${name} x${entry.count}${advice(name)}`, entry.examples[0]);
    });
  return sortFindings([
    ...report.syntaxErrors.map((error) => finding('syntaxError', error.message, error)),
    ...named('unknownTag', report.unknownTags, report.tags, 'Unknown tag'),
    ...report.unsupported.map((entry) =>
      finding('unsupported', `Unsupported ${entry.kind}: ${entry.name} x${entry.count}`, entry.examples[0]),
    ),
    ...named('missingInclude', report.missingIncludes, report.includes, 'Missing include'),
    ...named('unknownFilter', report.unknownFilters, report.filters, 'Unknown filter', unknownFilterAdvice),
    ...named('undefinedObject', report.undefinedObjects, report.objects, 'Undefined root'),
  ]);
}

/** What --summary keeps of an inventory: the totals, and the findings as counts and errors. */
const summarizedInventory = (report) => ({
  portal: report.portal,
  format: report.format,
  deploymentProfile: report.deploymentProfile,
  corrections: report.corrections,
  sources: report.sources,
  note: report.note,
  totals: report.totals,
  findingSummary: findingSummary(inventoryFindings(report)),
});

const usesText = (entry) => {
  const places = entry.examples
    .map((example) => `${example.source}:${example.line}${correctedNote(example)}`)
    .join(', ');
  return `${entry.name} x${entry.count} (${places})`;
};

/** The findings in the order of their severity: errors, warnings, then names that are nil on both platforms. */
function findingLines(report) {
  const { syntaxErrors, unknownTags, unsupported, missingIncludes, unknownFilters, undefinedObjects } = report;
  const lines = [`Syntax errors: ${syntaxErrors.length}`];
  for (const error of syntaxErrors.slice(0, PRINTED_SYNTAX_ERRORS)) {
    const message = error.message.replace(/\s+/g, ' ');
    const shown = message.length > 200 ? `${message.slice(0, 200)}...` : message;
    lines.push(`  ${error.source}${correctedNote(error)}: ${shown}`);
  }
  if (syntaxErrors.length > PRINTED_SYNTAX_ERRORS)
    lines.push(`  ${syntaxErrors.length - PRINTED_SYNTAX_ERRORS} more: see --json`);
  if (unknownTags.length) lines.push(`Unknown tags (parse errors on both platforms): ${unknownTags.join(', ')}`);
  lines.push(`Unsupported: ${unsupported.length ? '' : 'none'}`);
  for (const entry of unsupported) lines.push(`  ${entry.kind} ${usesText(entry)}`);
  if (missingIncludes.length) lines.push(`Missing includes: ${missingIncludes.join(', ')}`);
  for (const name of unknownFilters) {
    const entry = report.filters.find((filter) => filter.name === name);
    lines.push(
      `Unknown filter (input returned unchanged on both platforms): ${usesText(entry)}${unknownFilterAdvice(name)}`,
    );
  }
  if (undefinedObjects.length) lines.push(`Undefined roots (nil on both platforms): ${undefinedObjects.join(', ')}`);
  return lines;
}

function summarize(report) {
  const lines = [];
  const count = (list, status) => list.filter((entry) => entry.status === status).length;
  lines.push(`Liquid inventory: ${report.portal} (${report.format})`, ...inventoryStateLines(report));
  /* NOSONAR: reviewed, a rewrite would not preserve behaviour */ lines.push(
    `Sources: ${report.sources.total} Liquid-bearing (${Object.entries(report.sources.byKind)
      .map(([kind, n]) => `${kind} ${n}`)
      .join(
        ', ',
      )}); inactive records ${report.sources.inactiveIncluded ? 'included' : 'skipped'}: ${report.sources.inactiveRecords}`,
    `Renderer: ${report.renderer.tags} tags, ${report.renderer.filters} filters, globals ${report.renderer.globals.join(', ')}`,
    `Tags: ${report.tags.length} distinct, ${report.totals.tags} uses (${count(report.tags, 'unsupported')} unsupported, ${count(report.tags, 'unknown')} unknown)`,
    `Filters: ${report.filters.length} distinct, ${report.totals.filters} uses (${count(report.filters, 'unsupported')} unsupported, ${count(report.filters, 'unknown')} unknown)`,
    `Objects: ${report.objects.length} distinct roots, ${report.totals.objects} references (global ${count(report.objects, 'global')}, contextual ${count(report.objects, 'contextual')}, local ${count(report.objects, 'local')}, undefined ${count(report.objects, 'undefined')}, unsupported ${count(report.objects, 'unsupported')})`,
    `Properties: ${report.properties.length} distinct first-level members (${count(report.properties, 'unsupported')} unsupported)`,
    `Includes: ${report.includes.length} distinct targets (${report.missingIncludes.length} missing)`,
  );
  return [...lines, ...findingLines(report)].join('\n');
}

const summaryText = (summary) =>
  [
    `Liquid inventory: ${summary.portal} (${summary.format}), ${summary.sources.total} Liquid sources`,
    ...inventoryStateLines(summary),
    summary.note,
    ...summaryLines(summary.findingSummary),
  ].join('\n');

async function main(argv = process.argv.slice(2)) {
  const options = parseToolArgs('liquid-inventory', argv);
  if (options.help) {
    console.log(mirageToolHelp('liquid-inventory').trimEnd());
    return 0;
  }
  if (!(options.portal || options.config || options.site)) throw new Error(mirageToolUsage('liquid-inventory'));
  assertToolPaths('liquid-inventory', options);
  const inputs = await inventoryInputs(options);
  if (options.out) {
    await assertReportOutput(options.out, {
      sourceRoots: [inputs.sourceDir, ...inputs.solutionRoots],
      inputFiles: [inputs.configFile, options.config],
    });
    const { profiles: deploymentProfiles, corrections } = inputs.state;
    await assertKeepsInputs(
      options.out,
      await siteInputFiles({
        configFile: inputs.configFile,
        project: inputs.project,
        deploymentProfiles,
        corrections,
      }),
    );
    assertProjectOutput(path.resolve(options.out));
  }
  const { portal, ...state } = await importForInventory(inputs.sourceDir, inputs.state);
  const inventory = await inventoryPortal(portal, {
    ...options,
    includeInactive: options['include-inactive'],
    includeSources: options.sources,
  });
  const report = { ...inventory, ...state, note: inventoryStateNote(state) };
  const exitCode = options.strict && report.unsupported.length ? 1 : 0;
  const json = JSON.stringify(reportResult(report, exitCode === 0), null, 2);
  if (options.out) {
    await fs.mkdir(path.dirname(path.resolve(options.out)), { recursive: true });
    await fs.writeFile(options.out, json);
  }
  if (options.summary) {
    const short = summarizedInventory(report);
    console.log(
      options.json ? JSON.stringify(reportResult(short, exitCode === 0), null, 2) : printableText(summaryText(short)),
    );
  } else console.log(options.json ? json : printableText(`${summarize(report)}\n${report.note}`));
  return exitCode;
}

if (startedAsProgram(import.meta.url))
  /* NOSONAR: module-level promise chain must not block evaluation */ main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      reportCliError(error);
      process.exitCode = 2;
    },
  );
