#!/usr/bin/env node
import { miragePaths } from './lib/source-state.mjs';
import { reportResult } from '../lense/cli-contract.mjs';
import { ownedChildOptions } from '../lense/launcher-link.mjs';
import { startedAsProgram, reportCliError } from './cli-output.mjs';
import { nameChoices, unknownPortal } from './lib/close-matches.mjs';
import { observeProcessReadiness } from './lib/process-readiness.mjs';
import { liquidErrorTexts } from './lib/render-sweep-outcomes.mjs';
import { orderedMap as mapLimit } from '../lense/async-map.mjs';
import {
  COMPONENT_KINDS as COMPONENT_TYPES,
  COMPONENT_TYPE_OF_KIND as TYPE_OF_KIND,
} from './lib/portal-component-types.mjs';
import { decodeXml } from './lib/xml-text.mjs';
import { declaredFacts } from './lib/platform-facts.mjs';
import { isLookupProperty } from './lib/dataverse-values.mjs';
/**
 * Portal matrix: one offline validation report across every portal of a Mirage project
 * (or of catalogue sites), side by side.
 *
 *   node mirage/portal-matrix.mjs --project FILE [--portal ID]... [options]
 *   node mirage/portal-matrix.mjs --sites SITE,SITE... [--repo DIR] [options]
 *
 * Stages (per portal unless noted):
 *   import     independent census of the raw export (YAML records or powerpagecomponent types)
 *              compared with the imported runtime model, kind by kind
 *   bootstrap  bootstrap-report summary: layers, tables, entity sets, permissions, routing,
 *              environment variables, Web API settings, diagnostics
 *   liquid     liquid-inventory: unsupported constructs, authored syntax errors, missing includes
 *              (classified against the raw export: absent, inactive or not resolved)
 *   webapi     webapi-inventory: unsupported request/FetchXML features, static syntax failures
 *   sweep      render-sweep on a fresh bootstrap (no rows) for the --personas
 *   scaffold   `data scaffold` rows and personas on a temporary state; its table/row/persona counts,
 *              Web API reads over the rows (anonymous and as a contact holding every exported role)
 *              and render-sweep over the rows for the --scaffold-personas (forms, lists, records)
 *   runtime    cold start, state size, admin and home status, a Web API read probe per enabled
 *              table (anonymous; also signed in with the all-roles persona selected), warm restart
 *   serve      (project only) `cli.mjs serve --project` with every portal: separate ports, state
 *              files, CSRF tokens and admin workspaces, discovery, toolkit status, clean stop
 *
 * Options:
 *   --out DIR                  matrix.json, matrix.md and <portal>/<stage>.json details
 *                              (default .paqvilo/portal-matrix/<timestamp>)
 *   --json                     print matrix.json instead of the Markdown summary
 *   --only a,b | --skip a,b    select stages
 *   --personas a,b             fresh-state sweep personas: anonymous, authenticated, all-roles
 *                              (default anonymous)
 *   --scaffold-personas a,b    scaffold sweep personas: anonymous, all-roles (default both)
 *   --scaffold-profile NAME    smoke (default) or dev
 *   --limit N, --path PREFIX   restrict the page sweeps
 *   --preset PORTAL=NAME       preset applied to that portal's fresh sweep and runtime (repeatable)
 *   --use-state                sweep a copy of the developer's state instead of a fresh bootstrap
 *   --strict                   exit 1 on stage errors, 5xx or request failures, local injection
 *                              into non-documents, JSON responses that do not parse, URLs claimed by
 *                              different records without a resolution, malformed URLs, failed serve
 *                              checks or unexplained import differences; exit 2 when a page sweep
 *                              selected no page in any portal. Liquid errors of a page are listed and do not fail:
 *                              render-sweep --strict fails on them
 *
 * Read-only for sources and developer state: nothing connects to a portal, PAC or a live
 * browser. Runtimes bind to loopback on free ports with temporary state that is removed
 * afterwards. Parse caches live in the output directory. Generic: no data pack is required.
 */
import { assertToolPaths, parseToolArgs } from './tool-options.mjs';
import { mirageToolHelp, mirageToolUsage } from './tool-registry.mjs';
import { assertProjectOutput } from './lib/project-output.mjs';
import { assertKeepsInputs, assertKeepsSources } from './lib/report-output.mjs';
import { siteInputFiles } from './lib/site-input-files.mjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import YAML from '../lense/yaml-lazy.mjs';
import { printable, printableText } from '../lense/printable.mjs';

const MIRAGE_ROOT = path.dirname(fileURLToPath(import.meta.url));
const STAGES = ['import', 'bootstrap', 'liquid', 'webapi', 'sweep', 'scaffold', 'runtime', 'serve'];
const PERSONAS = ['anonymous', 'authenticated', 'all-roles'];
const SCAFFOLD_PERSONAS = ['anonymous', 'all-roles'];
const DEFAULT_PERSONAS = ['anonymous'];

export { COMPONENT_KINDS as COMPONENT_TYPES } from './lib/portal-component-types.mjs';
const STANDARD_KIND_ALIASES = { webpagerule: 'webpageaccesscontrolrule' };
const SKIPPED_DIRECTORIES = new Set(['.git', '.portalconfig', 'node_modules']);

const sortObject = (object) =>
  Object.fromEntries(Object.entries(object).sort(([a], [b]) => Number(a > b) - Number(a < b)));
const countBy = (items, key) =>
  items.reduce((counts, item) => {
    const value = typeof key === 'function' ? key(item) : item?.[key];
    counts[value ?? 'unknown'] = (counts[value ?? 'unknown'] ?? 0) + 1;
    return counts;
  }, {});
const normalizeId = (value) =>
  String(value && typeof value === 'object' ? (value.id ?? value.Id ?? value.value ?? '') : (value ?? ''))
    .replace(/[{}]/g, '')
    .toLowerCase();
const isInactive = (value) => Number(value && typeof value === 'object' ? (value.value ?? value.Value) : value) === 1;
const xmlValue = (xml, tag) => {
  const match = new RegExp(String.raw`<${tag}\b[^>]*>([\s\S]*?)</${tag}>`).exec(xml);
  return match ? decodeXml(match[1]) : null;
};
const field = (row, name) => row?.[`adx_${name}`] ?? row?.[`mspp_${name}`] ?? row?.[name];
const exists = (file) =>
  fs.stat(file).then(
    (stat) => stat.isFile(),
    () => false,
  );
const elapsed = (started) => Math.round(performance.now() - started);

async function processEnhancedComponent(file, census, add, page) {
  const xml = await fs.readFile(file, 'utf8');
  const type = Number(/<powerpagecomponenttype>\s*(\d+)\s*</.exec(xml)?.[1]);
  const kind = COMPONENT_TYPES[type] ?? `type-${Number.isFinite(type) ? type : 'missing'}`;
  if (!COMPONENT_TYPES[type]) census.unknownTypes[type] = (census.unknownTypes[type] ?? 0) + 1;
  const inactive = isInactive(/<statecode>\s*(\d+)\s*</.exec(xml)?.[1]);
  const name = xmlValue(xml, 'name') ?? '';
  const id = /powerpagecomponentid="([^"]+)"/.exec(xml)?.[1] ?? path.basename(path.dirname(file));
  let content = {};
  try {
    content = JSON.parse(xmlValue(xml, 'content') ?? '{}') ?? {};
  } catch (error) {
    census.invalid.push({ file, message: error.message });
  }
  add(kind, { name, inactive });
  if (/<powerpagesitelanguageid>/.test(xml)) census.languageTagged[kind] = (census.languageTagged[kind] ?? 0) + 1;
  if (kind === 'webpage') page({ id, root: content.isroot !== false, inactive, rootId: content.rootwebpageid, file });
  if (kind === 'webtemplate') census.webTemplates.push({ name, active: !inactive, file });
  if (kind === 'webfile' && !inactive) {
    census.webFiles.active++;
    const attachment = xmlValue(xml, 'filecontent')?.trim();
    if (!attachment || !(await exists(path.join(path.dirname(file), 'filecontent', attachment))))
      census.webFiles.attachmentMissing.push({ name, file });
  }
}

async function processEnhancedAsset(file, census) {
  const xml = await fs.readFile(file, 'utf8');
  if (/^powerpagesites\.xml$/i.test(path.basename(file))) {
    census.website = {
      id: normalizeId(/powerpagesiteid="([^"]+)"/.exec(xml)?.[1]),
      name: xmlValue(xml, 'name'),
      dataModelVersion: xmlValue(xml, 'datamodelversion'),
    };
    return;
  }
  census.siteLanguages = { total: 0, active: 0, names: [] };
  for (const match of xml.matchAll(/<powerpagesitelanguage\b[^>]*>([\s\S]*?)<\/powerpagesitelanguage>/g)) {
    census.siteLanguages.total++;
    if (!isInactive(/<statecode>\s*(\d+)\s*</.exec(match[1])?.[1])) census.siteLanguages.active++;
    census.siteLanguages.names.push(xmlValue(match[1], 'name'));
  }
}

function processStandardRow(row, file, stem, kind, census, add, page) {
  if (!row || typeof row !== 'object') return null;
  const inactive = isInactive(row.statecode ?? row.adx_statecode);
  const name = field(row, 'name') ?? null;
  add(kind, { name, inactive });
  const shortKeys = typeof row.id === 'string' && !Object.keys(row).some((key) => key.startsWith('adx_'));
  if (shortKeys) census.shortKeyRecords++;
  if (kind === 'website') census.website = { id: normalizeId(row.adx_websiteid ?? row.id), name };
  if (kind === 'webpage')
    page({
      id: row.adx_webpageid ?? row.id,
      root: field(row, 'isroot') !== false,
      inactive,
      rootId: field(row, 'rootwebpageid'),
      file,
    });
  if (kind === 'webtemplate') census.webTemplates.push({ name: name ?? stem, active: !inactive, file });
  return { inactive, name };
}

function processStandardWebFile(row, file, stem, name, census) {
  census.webFiles.active++;
  const candidates = [row.filename, stem.replace(/\.webfile$/i, ''), name].filter(Boolean);
  if (candidates.length) return findStandardAttachment(candidates, file, name, census);
  census.webFiles.attachmentMissing.push({ name, file });
  return null;
}

async function findStandardAttachment(candidates, file, name, census) {
  let found = false;
  for (const candidate of candidates) if (await exists(path.join(path.dirname(file), String(candidate)))) found = true;
  if (!found) census.webFiles.attachmentMissing.push({ name, file });
}

/* NOSONAR */ function* processStandardFiles(root, yamlFiles, texts, census, add, page) {
  census.files = yamlFiles.length;
  if (/(?:^|[\\/])\.powerpages-site$/i.test(root)) census.dialect = 'code-site';
  for (const [index, file] of yamlFiles.entries()) {
    const stem = path.basename(file).replace(/\.ya?ml$/i, '');
    const raw = stem.split('.').at(-1).toLowerCase();
    const kind = STANDARD_KIND_ALIASES[raw] ?? raw;
    let rows;
    try {
      if (texts[index]?.error) throw texts[index].error;
      rows = YAML.parse(texts[index], { uniqueKeys: false });
    } catch (error) {
      census.invalid.push({ file, message: error.message });
      continue;
    }
    for (const row of Array.isArray(rows) ? rows : [rows]) {
      const result = processStandardRow(row, file, stem, kind, census, add, page);
      if (result && kind === 'webfile' && !result.inactive) yield { row, file, stem, name: result.name };
    }
  }
  const records = Object.values(census.kinds).reduce((sum, entry) => sum + entry.total, 0);
  if (census.shortKeyRecords && census.shortKeyRecords * 2 > records) census.dialect = 'code-site';
}

async function listFiles(root) {
  const files = [];
  const visit = async (dir) => {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => Number(a.name > b.name) - Number(a.name < b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink() || SKIPPED_DIRECTORIES.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await visit(full);
      else if (entry.isFile()) files.push(full);
    }
  };
  await visit(root);
  return files;
}

// ---- census
function emptyKind() {
  return { total: 0, active: 0, names: new Set(), activeNames: new Set() };
}

/**
 * Count the records of a portal export without the Mirage importer: PAC standard YAML
 * (one kind per `*.<kind>.yml` file, arrays or single records) or the enhanced data model
 * (`powerpagecomponent.xml` by documented component type, `Assets/powerpagesites.xml` and
 * `Assets/powerpagesitelanguages.xml`). Inactive means statecode 1.
 */
export async function exportCensus(sourceDir) {
  const root = await fs.realpath(path.resolve(sourceDir));
  const files = await listFiles(root);
  const components = files.filter((file) => path.basename(file).toLowerCase() === 'powerpagecomponent.xml');
  const census = {
    sourceDir: root,
    format: components.length ? 'enhanced' : 'standard',
    // Layout: enhanced powerpagecomponent XML, PAC YAML with adx_ keys, or a code site (.powerpages-site,
    // Microsoft's current "git format": one file per record, short keys such as id, name, isroot).
    dialect: components.length ? 'enhanced-xml' : 'pac-yaml',
    shortKeyRecords: 0,
    files: 0,
    kinds: {},
    pages: {
      roots: { total: 0, active: 0 },
      content: { total: 0, active: 0 },
      contentRoots: new Set(),
      activeRootIds: new Set(),
      activeRootFiles: new Set(),
    },
    webFiles: { active: 0, attachmentMissing: [] },
    webTemplates: [],
    siteLanguages: null,
    languageTagged: {},
    unknownTypes: {},
    invalid: [],
    website: null,
  };
  const kindEntry = (kind) => (census.kinds[kind] ??= emptyKind());
  const add = (kind, { name, inactive }) => {
    const entry = kindEntry(kind);
    entry.total++;
    if (name != null) entry.names.add(String(name));
    if (!inactive) {
      entry.active++;
      if (name != null) entry.activeNames.add(String(name));
    }
  };
  const page = ({ id, root: isRoot, inactive, rootId, file }) => {
    const bucket = isRoot ? census.pages.roots : census.pages.content;
    bucket.total++;
    if (!inactive) bucket.active++;
    if (isRoot && !inactive && id) census.pages.activeRootIds.add(normalizeId(id));
    if (isRoot && !inactive && file) census.pages.activeRootFiles.add(path.resolve(file).toLowerCase());
    if (!isRoot && !inactive && rootId) census.pages.contentRoots.add(normalizeId(rootId));
  };
  if (census.format === 'enhanced') {
    census.files = components.length;
    for (const file of components) await processEnhancedComponent(file, census, add, page);
    const assets = files.filter((file) => /^powerpagesite(?:language)?s\.xml$/i.test(path.basename(file)));
    for (const file of assets) await processEnhancedAsset(file, census);
  } else {
    const yamlFiles = files.filter(
      (file) => /\.ya?ml$/i.test(file) && !/[\\/]deployment-profiles[\\/]/i.test(path.relative(root, file)),
    );
    const texts = await mapLimit(yamlFiles, 32, (file) => fs.readFile(file, 'utf8').catch((error) => ({ error })));
    for (const attachment of processStandardFiles(root, yamlFiles, texts, census, add, page)) {
      const pending = processStandardWebFile(attachment.row, attachment.file, attachment.stem, attachment.name, census);
      if (pending) await pending; // NOSONAR: optional pending promise, awaited only when set
    }
  }
  return census;
}

/** JSON-safe census: sets become counts. */
export function censusSummary(census) {
  return {
    format: census.format,
    dialect: census.dialect,
    shortKeyRecords: census.shortKeyRecords,
    files: census.files,
    website: census.website,
    kinds: sortObject(
      Object.fromEntries(
        Object.entries(census.kinds).map(([kind, entry]) => [
          kind,
          { total: entry.total, active: entry.active, activeNames: entry.activeNames.size },
        ]),
      ),
    ),
    pages: {
      roots: census.pages.roots,
      content: census.pages.content,
      activeRootsWithoutActiveContent: [...census.pages.activeRootIds].filter(
        (id) => !census.pages.contentRoots.has(id),
      ).length,
    },
    webFiles: { active: census.webFiles.active, attachmentMissing: census.webFiles.attachmentMissing.length },
    siteLanguages: census.siteLanguages,
    languageTagged: sortObject(census.languageTagged),
    unknownTypes: census.unknownTypes,
    invalid: census.invalid,
  };
}

// ---- import comparison
const MODELLED = {
  webpage: 'root pages with a resolved URL',
  webtemplate: 'web templates',
  contentsnippet: 'content snippets (distinct names)',
  sitesetting: 'site settings (distinct names)',
  webfile: 'web files with attachment and parent',
  pagetemplate: 'page templates',
  weblinkset: 'web link sets (distinct names)',
  weblink: 'web links reachable from a set',
  sitemarker: 'site markers',
  webrole: 'web roles',
  webpageaccesscontrolrule: 'page access rules',
  tablepermission: 'table permissions',
  websiteaccess: 'website access records',
  websitelanguage: 'website languages',
  publishingstate: 'publishing states (all, no statecode filter)',
  redirect: 'redirects (all, no statecode filter)',
  urlhistory: 'URL history rows',
  shortcut: 'shortcuts',
  basicform: 'basic forms',
  basicformmetadata: 'basic form metadata',
  list: 'lists',
  advancedform: 'advanced forms',
  advancedformstep: 'advanced form steps',
  advancedformmetadata: 'advanced form metadata',
  serverlogic: 'server logic records',
  columnpermissionprofile: 'column permission profiles (Web API column security)',
  columnpermission: 'column permissions (Web API column security)',
};
const NOT_MODELLED_NOTE = 'kept as raw records; no runtime model';

/** Compare the raw census with the imported model, kind by kind; differences carry their explanation. */
export function compareImport(census, portal) {
  const records = portal.records ?? [];
  const active = (kinds) =>
    records.filter((record) => kinds.includes(record.kind) && !isInactive(field(record, 'statecode'))).length;
  const aliases = (kind) => [kind, ...(TYPE_OF_KIND[kind] ? [`component:${TYPE_OF_KIND[kind]}`] : [])];
  const diagnostics = portal.diagnostics ?? [];
  const byCode = (code, kind) => diagnostics.filter((d) => d.code === code && (!kind || d.kind === kind)).length;
  const raw = (kind) => census.kinds[kind] ?? emptyKind();
  const linkCount = (links = []) => links.reduce((sum, link) => sum + 1 + linkCount(link.weblinks), 0);
  // Copies the importer drops: identical re-exports, and conflicting copies of one ID resolved
  // to a single copy (DUPLICATE_RECORD_RESOLVED).
  const DROPPED = new Set(['DUPLICATE_RECORD_IDENTICAL', 'DUPLICATE_RECORD_RESOLVED']);
  const dropped = (kind) => diagnostics.filter((d) => DROPPED.has(d.code) && d.kind === kind).length;
  const rows = [];
  const row = (kind, expected, imported, explained = [], note) => {
    const explainedCount = explained.reduce((sum, item) => sum + item.count, 0);
    rows.push({
      kind,
      label: MODELLED[kind] ?? kind,
      expected,
      imported,
      difference: expected - imported,
      explained: explained.filter((item) => item.count),
      unexplained: expected - imported - explainedCount,
      ...(note ? { note } : {}),
    });
  };
  const duplicates = (kind) => [
    { reason: 'duplicate copies of one ID dropped (DUPLICATE_RECORD_IDENTICAL/RESOLVED)', count: dropped(kind) },
  ];
  {
    // A dropped copy counts against root pages only when its file is an active root record.
    const rootFiles = census.pages.activeRootFiles ?? new Set();
    const droppedRoots = diagnostics.filter(
      (d) => DROPPED.has(d.code) && d.kind === 'webpage' && d.file && rootFiles.has(path.resolve(d.file).toLowerCase()),
    ).length;
    row('webpage', census.pages.roots.active, portal.pages.length, [
      { reason: 'missing parent or cycle (page-hierarchy)', count: byCode('page-hierarchy') },
      { reason: 'duplicate root copies of one ID dropped (DUPLICATE_RECORD_IDENTICAL/RESOLVED)', count: droppedRoots },
    ]);
  }
  row(
    'webtemplate',
    raw('webtemplate').active,
    new Set(Object.values(portal.templates ?? {})).size,
    duplicates('webtemplate'),
  );
  row(
    'contentsnippet',
    raw('contentsnippet').activeNames.size,
    Object.keys(portal.snippets ?? {}).length,
    [],
    `distinct names; ${active(['contentsnippet'])} active snippet records imported of ${raw('contentsnippet').active} in the export`,
  );
  row('sitesetting', raw('sitesetting').activeNames.size, Object.keys(portal.settings ?? {}).length);
  row(
    'webfile',
    raw('webfile').active,
    (portal.webFiles ?? []).length,
    [
      { reason: 'attachment or parent missing (webfile-missing)', count: byCode('webfile-missing') },
      ...duplicates('webfile'),
    ],
    census.webFiles.attachmentMissing.length
      ? `${census.webFiles.attachmentMissing.length} active web file(s) have no attachment in the export`
      : undefined,
  );
  row('pagetemplate', raw('pagetemplate').active, (portal.pageTemplates ?? []).length, duplicates('pagetemplate'));
  row('weblinkset', raw('weblinkset').activeNames.size, Object.keys(portal.weblinks ?? {}).length);
  const notes = [];
  {
    const activeSets = records.filter((r) => r.kind === 'weblinkset' && !isInactive(field(r, 'statecode')));
    const sets = new Set(activeSets.map((r) => normalizeId(r.id)));
    const links = records.filter((r) => r.kind === 'weblink' && !isInactive(field(r, 'statecode')));
    const linkIds = new Set(links.map((r) => normalizeId(r.id)));
    const setOf = (r) => normalizeId(field(r, 'weblinksetid'));
    const orphan = (r) =>
      !sets.has(setOf(r)) ||
      Boolean(field(r, 'parentweblinkid') && !linkIds.has(normalizeId(field(r, 'parentweblinkid'))));
    // Every active set is reachable by ID (portal.weblinkSets); the fallback covers models that key sets by name only.
    const reachableSets = portal.weblinkSets ?? Object.values(portal.weblinks ?? {});
    const kept = new Set(reachableSets.map((set) => normalizeId(set.id)));
    const unreachable = activeSets.filter((r) => !kept.has(normalizeId(r.id)));
    const unreachableIds = new Set(unreachable.map((r) => normalizeId(r.id)));
    row(
      'weblink',
      raw('weblink').active,
      reachableSets.reduce((sum, set) => sum + linkCount(set.weblinks), 0),
      [
        { reason: 'set or parent link inactive or missing', count: links.filter(orphan).length },
        {
          reason: `in ${unreachable.length} active set(s) shadowed by another set with the same name (${[...new Set(unreachable.map((r) => r.name))].join(', ')}); unreachable by name and by set ID`,
          count: links.filter((r) => !orphan(r) && unreachableIds.has(setOf(r))).length,
          limitation: true,
        },
        ...duplicates('weblink'),
      ],
    );
    const shared = diagnostics.filter((d) => d.code === 'WEBLINK_SET_NAME_SHARED');
    if (shared.length)
      notes.push({
        kind: 'weblinkset',
        count: shared.length,
        reason: `set(s) share a name with an earlier set (${[...new Set(shared.map((d) => d.name))].join(', ')}); lookups by name use the first, each set stays reachable by ID (WEBLINK_SET_NAME_SHARED)`,
      });
  }
  row('sitemarker', raw('sitemarker').active, (portal.siteMarkers ?? []).length, duplicates('sitemarker'));
  for (const kind of [
    'webrole',
    'webpageaccesscontrolrule',
    'tablepermission',
    'basicformmetadata',
    'advancedformstep',
    'advancedformmetadata',
  ])
    row(kind, raw(kind).active, active(aliases(kind)), duplicates(kind));
  row('websiteaccess', raw('websiteaccess').active, (portal.websiteAccess ?? []).length, duplicates('websiteaccess'));
  if (census.format === 'enhanced')
    row(
      'websitelanguage',
      census.siteLanguages?.active ?? 0,
      (portal.websiteLanguages ?? []).length,
      [],
      'enhanced: Assets/powerpagesitelanguages.xml',
    );
  else
    row(
      'websitelanguage',
      raw('websitelanguage').active,
      (portal.websiteLanguages ?? []).length,
      duplicates('websitelanguage'),
    );
  row(
    'publishingstate',
    raw('publishingstate').total,
    (portal.publishingStates ?? []).length,
    duplicates('publishingstate'),
  );
  row('redirect', raw('redirect').total, (portal.redirects ?? []).length, duplicates('redirect'));
  row(
    'urlhistory',
    raw('urlhistory').active,
    (portal.urlHistory ?? []).length,
    duplicates('urlhistory'),
    raw('urlhistory').total === 5000
      ? 'the export holds exactly 5,000 rows (one Dataverse page); it may be truncated'
      : undefined,
  );
  row('shortcut', raw('shortcut').active, (portal.shortcuts ?? []).length, duplicates('shortcut'));
  row('serverlogic', raw('serverlogic').active, (portal.serverLogics ?? []).length, duplicates('serverlogic'));
  row('basicform', raw('basicform').active, (portal.forms ?? []).length, duplicates('basicform'));
  row('list', raw('list').active, (portal.lists ?? []).length, duplicates('list'));
  row('advancedform', raw('advancedform').active, (portal.advancedForms ?? []).length, duplicates('advancedform'));
  for (const kind of ['columnpermissionprofile', 'columnpermission'])
    if (raw(kind).total) row(kind, raw(kind).active, active(aliases(kind)), duplicates(kind));
  const modelled = new Set([...Object.keys(MODELLED), 'website']);
  const notModelled = Object.entries(census.kinds)
    .filter(([kind]) => !modelled.has(kind))
    .map(([kind, entry]) => ({ kind, total: entry.total, active: entry.active, note: NOT_MODELLED_NOTE }));
  const importedKinds = countBy(records, 'kind');
  const unrecognized = Object.entries(importedKinds)
    .filter(([kind]) => kind.startsWith('component:'))
    .map(([kind, count]) => ({ kind, documented: COMPONENT_TYPES[kind.split(':')[1]] ?? null, records: count }));
  // Export hygiene: records exported twice with different content, and how the runtime resolved them.
  for (const [kind, count] of Object.entries(
    countBy(
      diagnostics.filter((d) => d.code === 'DUPLICATE_RECORD_RESOLVED'),
      'kind',
    ),
  ))
    notes.push({
      kind,
      count,
      reason: 'exported twice with different content; one copy is used (DUPLICATE_RECORD_RESOLVED names it)',
    });
  for (const [kind, count] of Object.entries(
    countBy(
      diagnostics.filter((d) => d.code === 'DUPLICATE_RECORD_CONFLICT'),
      'kind',
    ),
  ))
    notes.push({
      kind,
      count,
      reason: 'share an ID with different content (DUPLICATE_RECORD_CONFLICT); consumers treat the ID as ambiguous',
      limitation: true,
    });
  return {
    rows,
    notModelled,
    unrecognizedComponentTypes: unrecognized,
    unexplained: rows
      .filter((item) => item.unexplained !== 0)
      .map(({ kind, expected, imported, unexplained }) => ({ kind, expected, imported, unexplained })),
    // Explained losses that still change what the runtime can reach.
    limitations: [
      ...rows.flatMap((item) =>
        item.explained
          .filter((reason) => reason.limitation)
          .map((reason) => ({ kind: item.kind, count: reason.count, reason: reason.reason })),
      ),
      ...notes.filter((note) => note.limitation),
    ],
    notes: notes.filter((note) => !note.limitation),
  };
}

/**
 * URLs claimed by more than one imported page, or by more than one web file, after the runtime's
 * own path normalization (normalizePortalPath); a page and a web file collide only on the same
 * URL (pages answer paths ending with "/", web files the others). A claim the importer resolved
 * (URL_CLAIMED_TWICE: the claimant first in Dataverse ID order is served) carries `resolved`.
 * Also lists URLs with empty segments ("//").
 */
export function routeCollisions(portal, normalizePortalPath) {
  const claims = new Map();
  const claim = (kind, url, owner) => {
    if (!url) return;
    const key = `${kind}\0${normalizePortalPath(url)}`;
    if (!claims.has(key)) claims.set(key, []);
    claims.get(key).push(owner);
  };
  for (const page of portal.pages ?? [])
    claim('webpage', page.url, { kind: 'page', id: page.id, name: page.name, url: page.url });
  for (const file of portal.webFiles ?? [])
    claim('webfile', file.url, { kind: 'webfile', id: file.id, name: file.name, url: file.url });
  const resolutions = new Map(
    (portal.diagnostics ?? [])
      .filter((d) => d.code === 'URL_CLAIMED_TWICE')
      .map((d) => [`${d.kind}\0${normalizePortalPath(d.path)}`, d]),
  );
  const collisions = [];
  for (const [key, owners] of claims) {
    if (owners.length < 2) continue;
    const [kind, route] = key.split('\0');
    const resolution = resolutions.get(key);
    const served = resolution ? (owners.find((owner) => owner.id === resolution.usedId) ?? null) : null;
    collisions.push({
      route,
      kind,
      distinctRecords: new Set(owners.map((owner) => owner.id)).size,
      owners,
      resolved: resolution
        ? { rule: resolution.rule ?? null, served: served?.name ?? resolution.usedId ?? null }
        : null,
    });
  }
  // A page and a web file on exactly the same URL (case-insensitive).
  const pageUrls = new Map((portal.pages ?? []).map((page) => [String(page.url).toLowerCase(), page]));
  for (const file of portal.webFiles ?? []) {
    const page = pageUrls.get(String(file.url).toLowerCase());
    if (page)
      collisions.push({
        route: normalizePortalPath(file.url),
        kind: 'mixed',
        distinctRecords: 2,
        owners: [
          { kind: 'page', id: page.id, name: page.name, url: page.url },
          { kind: 'webfile', id: file.id, name: file.name, url: file.url },
        ],
        resolved: null,
      });
  }
  const malformed = [
    ...(portal.pages ?? []).map((page) => ({ kind: 'page', id: page.id, name: page.name, url: page.url })),
    ...(portal.webFiles ?? []).map((file) => ({ kind: 'webfile', id: file.id, name: file.name, url: file.url })),
  ].filter((owner) => /\/\//.test(owner.url ?? ''));
  return { collisions, malformed };
}

/** Missing include targets classified against the raw export. */
export function classifyMissingIncludes(names, webTemplates) {
  return names.map((name) => {
    const lower = String(name).toLowerCase();
    const matches = webTemplates.filter((template) => String(template.name ?? '').toLowerCase() === lower);
    const exact = matches.filter((template) => template.name === name);
    let classification;
    if (!matches.length) classification = 'absent-from-export';
    else if (!matches.some((template) => template.active)) classification = 'inactive-in-export';
    else classification = 'present-not-resolved';
    return {
      name,
      classification,
      ...(matches.length
        ? { exportRecords: matches.map(({ name: recordName, active, file }) => ({ name: recordName, active, file })) }
        : {}),
      ...(matches.length && !exact.length ? { caseDiffers: true } : {}),
    };
  });
}

// ---- public samples
/**
 * Public sample sites, referenced in place under a samples root (one folder per cloned
 * repository, named owner__repo). Nothing is copied. `model` is what the publisher declares
 * (PAC YAML does not mark it); `solutions` are the sample's own unpacked Solutions, relative to
 * the repository. Every listed repository is MIT licensed.
 */
const PUBLIC_SAMPLES = Object.freeze([
  // Microsoft's current code sites (".powerpages-site"); every folder of that name is a sample.
  {
    repo: 'microsoft__power-pages-samples',
    url: 'https://github.com/microsoft/power-pages-samples',
    licence: 'MIT',
    codeSites: true,
    model: 'enhanced',
  },
  {
    id: 'gov-core-portal-yaml',
    repo: 'microsoft__gov-apptemplates',
    url: 'https://github.com/microsoft/gov-apptemplates',
    licence: 'MIT',
    source: 'portals/core-portal/site',
    solutions: ['cross-module/core/src'],
    model: 'enhanced',
  },
  {
    id: 'gov-core-portal-solution',
    repo: 'microsoft__gov-apptemplates',
    url: 'https://github.com/microsoft/gov-apptemplates',
    licence: 'MIT',
    source: 'portals/core-portal/src',
    solutions: ['cross-module/core/src'],
    model: 'enhanced',
  },
  {
    id: 'contoso-real-estate',
    repo: 'microsoft__contoso-real-estate-power-platform',
    url: 'https://github.com/microsoft/contoso-real-estate-power-platform',
    licence: 'MIT',
    source: 'lense/portal/solution/ContosoRealEstatePortal/src',
    solutions: [
      'lense/core/solution/ContosoRealEstateCore/src',
      'lense/controls/solution/ContosoRealEstateCustomControls/src',
    ],
    model: 'enhanced',
  },
  {
    id: 'nonprofits-volunteer-edm',
    repo: 'microsoft__Nonprofits',
    url: 'https://github.com/microsoft/Nonprofits',
    licence: 'MIT',
    source: 'VolunteerEngagement/Portal-EDM/.powerpages-site',
    solutions: [],
    model: 'enhanced',
    note: 'its CDM and VolunteerManagement Solutions are not part of the clone',
  },
  {
    id: 'wet-boew-gcweb',
    repo: 'alfredofosu__wet-boew-power-pages-template',
    url: 'https://github.com/alfredofosu/wet-boew-power-pages-template',
    licence: 'MIT',
    source: 'enhanced-data-model/gcweb-power-pages-template',
    solutions: [],
    model: 'enhanced',
    note: 'the Solution ships only as packed zips',
  },
  {
    id: 'portals-alm-starter',
    repo: 'microsoft__power-apps-portals-alm',
    url: 'https://github.com/microsoft/power-apps-portals-alm',
    licence: 'MIT',
    source: 'portal/starter-portal',
    solutions: [],
    model: 'standard',
  },
]);

/** Folders named `.powerpages-site` below a directory (code sites), skipping dependencies. */
async function codeSiteFolders(dir, depth = 0, found = []) {
  if (depth > 9) return found;
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries.sort((a, b) => Number(a.name > b.name) - Number(a.name < b.name))) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || ['node_modules', '.git'].includes(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.name === '.powerpages-site') found.push(full);
    else await codeSiteFolders(full, depth + 1, found);
  }
  return found;
}

async function sampleSourceEntries(sample, repo) {
  if (!sample.codeSites) return [{ id: sample.id, source: sample.source, solutions: sample.solutions ?? [] }];
  return (await codeSiteFolders(repo)).map((dir) => {
    const relative = path.relative(repo, dir).replaceAll('\\', '/');
    // samples/spa/<group>/<name>/<variant>/.powerpages-site -> pps-<group>-<name>-<variant>
    const id = `pps-${relative
      .replace(/\/?\.powerpages-site$/, '')
      .replace(/^(?:samples|templates)\/spa\//, '')
      .replace(/\/(?:variants|website-code)\b/g, '')
      .replace(/[^a-z0-9]+/gi, '-')
      .replace(/^-|-$/g, '')
      .toLowerCase()}`;
    // Templates ship their Dataverse Solution beside the variants: templates/spa/<t>/solutions.
    const template = /^templates\/spa\/([^/]+)\//.exec(relative);
    return { id, source: relative, solutions: template ? [`templates/spa/${template[1]}/solutions`] : [] };
  });
}

async function addSampleTarget(sample, repo, entry, isDirectory, missing, targets) {
  const sourceDir = path.join(repo, entry.source);
  if (!(await isDirectory(sourceDir))) {
    missing.push({ id: entry.id, repo: sample.repo, reason: `${entry.source} is not in the clone` });
    return;
  }
  const solutionRoots = [];
  for (const solution of entry.solutions)
    if (await isDirectory(path.join(repo, solution))) solutionRoots.push(path.join(repo, solution));
  targets.push({
    id: entry.id,
    label: `${sample.repo}/${entry.source}`,
    sourceDir,
    solutionRoots,
    // No Solution of its own: an empty root keeps sibling discovery from layering unrelated clones.
    isolateSolutions: true,
    solutions: [],
    solutionOrder: 'derived',
    origin: null,
    reference: null,
    deploymentProfile: undefined,
    environmentVariables: {},
    lcid: 1033,
    simulatorOptions: { solutionOrder: 'derived' },
    sweepOptions: { source: sourceDir, portal: entry.id, solutionRoots: [...solutionRoots] },
    sample: {
      repo: sample.repo,
      url: sample.url,
      licence: sample.licence,
      declaredModel: sample.model,
      ...(sample.note ? { note: sample.note } : {}),
    },
  });
}

/** The public samples present under `root`, with their Solution roots; missing clones are listed, not fatal. */
async function publicSampleTargets(root, samples = PUBLIC_SAMPLES) {
  const base = path.resolve(root);
  const isDirectory = (dir) =>
    fs.stat(dir).then(
      (stat) => stat.isDirectory(),
      () => false,
    );
  const targets = [];
  const missing = [];
  for (const sample of samples) {
    const repo = path.join(base, sample.repo);
    if (!(await isDirectory(repo))) {
      missing.push({ id: sample.id ?? sample.repo, repo: sample.repo, reason: 'not cloned' });
      continue;
    }
    const entries = sample.codeSites
      ? await sampleSourceEntries(sample, repo)
      : [{ id: sample.id, source: sample.source, solutions: sample.solutions ?? [] }];
    for (const entry of entries) await addSampleTarget(sample, repo, entry, isDirectory, missing, targets);
  }
  return { targets, missing };
}

// ---- targets
/** Resolve the portals under test from a project file, catalogue sites or a public samples root. */
async function resolveSampleTargets(options) {
  const { targets, missing } = await publicSampleTargets(options.samples);
  const selected = options.portals?.length ? targets.filter((target) => options.portals.includes(target.id)) : targets;
  for (const id of options.portals ?? [])
    if (!targets.some((target) => target.id === id))
      throw new Error(`Sample '${id}' is not present under ${path.resolve(options.samples)}`);
  const known = [...targets, ...missing].map((target) => target.id);
  return { mode: 'samples', project: null, targets: selected, missing, known };
}

async function resolveProjectTargets(options) {
  const { loadProjectConfig, projectOrigin, projectSummary } = await import('./lib/project-config.mjs');
  const project = await loadProjectConfig(options.project);
  const selected = options.portals?.length ? options.portals : project.portals.map((portal) => portal.id);
  for (const id of selected) if (!project.portals.some((portal) => portal.id === id)) throw unknownPortal(project, id);
  return {
    mode: 'project',
    project,
    known: project.portals.map((portal) => portal.id),
    targets: project.portals
      .filter((portal) => selected.includes(portal.id))
      .map((portal) => ({
        id: portal.id,
        label: `${path.basename(project.configFile)}#${portal.id}`,
        sourceDir: portal.sourceDir,
        solutionRoots: portal.solutionRoots ?? [],
        solutions: portal.solutions ?? [],
        solutionOrder: project.solutionOrder ?? 'explicit',
        origin: projectOrigin(project, portal),
        reference: portal.reference ?? project.defaultReference?.id ?? null,
        deploymentProfile: portal.deploymentProfile ?? undefined,
        deploymentProfiles: portal.deploymentProfiles,
        corrections: portal.corrections,
        environmentVariables: project.environmentVariables ?? {},
        lcid: project.lcid ?? 1033,
        simulatorOptions: {
          project: projectSummary(project, portal.id),
          projectRoot: path.dirname(project.configFile),
          modelDriven: project.modelDriven,
          dataverse: project.dataverse,
          simulation: project.simulation,
          platform: portal.platform,
          observed: portal.observed,
          ...declaredFacts(portal),
          contentPolicyDefaults: portal,
          deploymentProfiles: portal.deploymentProfiles,
          corrections: portal.corrections,
          solutionOrder: project.solutionOrder,
          environmentVariables: project.environmentVariables,
        },
        sweepOptions: { project: project.configFile, portal: portal.id },
      })),
  };
}

/* NOSONAR */ async function resolveSiteTargets(options) {
  if (options.catalogueSites)
    options.sites = Object.keys(
      (await (await import('../lense/config.mjs')).loadCatalogue({ config: options.config })).sites, // NOSONAR: await kept: the value may be a thenable and timing matters
    );
  if (!options.sites?.length) throw new Error('Select portals with --project FILE or --sites a,b');
  const { loadCatalogue, loadConfig } = await import('../lense/config.mjs');
  const { discoverSolutionRoots } = await import('./lib/solution-roots.mjs');
  const targets = [];
  for (const site of options.sites) {
    const cfg = await loadConfig({
      site,
      ...(options.config ? { config: options.config } : {}),
      ...(options.env?.[site] ? { env: options.env[site] } : {}),
      ...(options.repo ? { repo: options.repo } : {}),
    });
    const catalogued = cfg.mirageConfig?.solutionRoots ?? [];
    // Bind the same site context as project consumers. Only runtime stages load it;
    // source-only inventory stages deliberately remain independent diagnostics.
    let boundContext;
    const createRuntime = async (settings) => {
      boundContext ??= (await import('./lib/mirage-context.mjs')).createMirageContext({
        config: cfg.configFile,
        site: cfg.siteName,
        env: cfg.envName,
        repo: cfg.sourceRoot,
      });
      return (await boundContext).createSimulator({
        stateFile: settings.stateFile,
        watch: settings.watch,
        port: settings.port,
      });
    };
    targets.push({
      id: cfg.siteName,
      label: `${cfg.siteName}/${cfg.envName}`,
      // What names the files that a report must not replace.
      settings: [{ configFile: cfg.configFile }, cfg.mirageConfig],
      sourceDir: cfg.sourceDir,
      solutionRoots: catalogued.length ? catalogued : await discoverSolutionRoots(cfg.sourceDir),
      solutionRootsSource: catalogued.length ? 'catalogue' : 'discovery',
      solutions: [],
      solutionOrder: 'explicit',
      origin: cfg.origin ?? null,
      reference: cfg.envName,
      deploymentProfile: undefined,
      deploymentProfiles: cfg.mirageConfig?.deploymentProfiles,
      corrections: cfg.mirageConfig?.corrections,
      environmentVariables: cfg.mirageConfig?.environmentVariables ?? {},
      lcid: 1033,
      simulatorOptions: {
        platform: cfg.mirageConfig?.platform,
        deploymentProfiles: cfg.mirageConfig?.deploymentProfiles,
        corrections: cfg.mirageConfig?.corrections,
        environmentVariables: cfg.mirageConfig?.environmentVariables,
      },
      createRuntime,
      sweepOptions: {
        site: cfg.siteName,
        env: cfg.envName,
        ...(options.config ? { config: options.config } : {}),
        ...(options.repo ? { repo: options.repo } : {}),
      },
    });
  }
  const { sites } = loadCatalogue({ config: options.config });
  return { mode: 'sites', project: null, targets, known: Object.keys(sites) };
}

/**
 * Refuses a preset or an environment given for a portal that does not exist: no stage would use it, so the run would
 * report on other data than was asked for. One of a portal this run leaves out is allowed: a command line can serve
 * several selections.
 */
function assertAssignedPortals(options, { mode, project, known }) {
  const refuseUnknown = (flag, assigned) => {
    for (const id of Object.keys(assigned ?? {})) {
      if (known.includes(id)) continue;
      if (project) throw unknownPortal(project, id);
      const [kind, label] = mode === 'samples' ? ['sample', 'samples'] : ['site', 'sites'];
      throw new Error(`${flag} names the unknown ${kind} '${id}'. ${nameChoices(id, known, label)}`);
    }
  };
  refuseUnknown('--preset', options.presets);
  if (mode === 'sites') refuseUnknown('--env', options.env);
  else if (Object.keys(options.env ?? {}).length)
    throw new Error('--env selects the environment of a catalogue site; a project or sample has none.');
}

export async function resolveTargets(options) {
  if (options.samples) return await resolveSampleTargets(options);
  if (options.project) return await resolveProjectTargets(options);
  return await resolveSiteTargets(options);
}

// ---- stages
/** The portal of a target with its deployment profile and corrections, as its runtime reads it. */
async function targetPortal(target) {
  const { resolveDeploymentProfiles, loadPortalProfile } = await import('./lib/deployment-profiles.mjs');
  const { importProfiledPortal } = await import('./lib/profiled-portal.mjs');
  const active = await loadPortalProfile({
    ...target,
    deploymentProfiles: resolveDeploymentProfiles(target.deploymentProfiles),
  });
  return importProfiledPortal(target.sourceDir, active, { lcid: target.lcid, profileName: target.deploymentProfile });
}

async function importStage(target, context) {
  const { normalizePortalPath } = await import('./lib/importer.mjs');
  let started = performance.now();
  const census = await exportCensus(target.sourceDir);
  const censusMs = elapsed(started);
  started = performance.now();
  const portal = await targetPortal(target);
  const importMs = elapsed(started);
  context.census = census;
  context.portal = portal;
  const comparison = compareImport(census, portal);
  const routes = routeCollisions(portal, normalizePortalPath);
  const pagesWithoutCopy = portal.pages.filter(
    (page) =>
      !(portal.records ?? []).some(
        (record) => record.kind === 'webpage' && normalizeId(field(record, 'rootwebpageid')) === page.id,
      ),
  ).length;
  return {
    format: portal.format,
    dialect: census.dialect,
    website: {
      id: normalizeId(portal.website?.id ?? field(portal.website, 'websiteid')),
      name: portal.website?.name ?? field(portal.website, 'name') ?? null,
    },
    language: portal.language
      ? { id: portal.language.id, code: portal.language.code ?? null, lcid: portal.language.lcid ?? null }
      : null,
    census: censusSummary(census),
    counts: {
      pages: portal.pages.length,
      pagesWithoutContentCopy: pagesWithoutCopy,
      templates: new Set(Object.values(portal.templates ?? {})).size,
      snippets: Object.keys(portal.snippets ?? {}).length,
      settings: Object.keys(portal.settings ?? {}).length,
      webFiles: portal.webFiles.length,
      forms: portal.forms.length,
      lists: portal.lists.length,
      advancedForms: (portal.advancedForms ?? []).length,
      redirects: portal.redirects.length,
      urlHistory: portal.urlHistory.length,
      shortcuts: portal.shortcuts.length,
      websiteLanguages: portal.websiteLanguages.length,
      records: portal.records.length,
      recordsWithoutId: portal.records.filter((record) => !record.id).length,
    },
    comparison,
    routes,
    diagnostics: sortObject(countBy(portal.diagnostics ?? [], 'code')),
    diagnosticSamples: (portal.diagnostics ?? [])
      .slice(0, 50)
      .map(({ code, kind, id, file, message, pageId }) => ({ code, kind, id, pageId, file, message })),
    censusMs,
    importMs,
  };
}

async function bootstrapStage(target, context) {
  const { bootstrapReport } = await import('./bootstrap-report.mjs');
  const report = await bootstrapReport({
    label: target.label,
    sourceDir: target.sourceDir,
    solutionRoots: target.solutionRoots,
    order: target.solutionOrder,
    deploymentProfile: target.deploymentProfile,
    deploymentProfiles: target.deploymentProfiles,
    corrections: target.corrections,
    origin: target.origin,
    environmentVariables: target.environmentVariables,
    lcid: target.lcid,
    cacheFile: path.join(context.cacheDir, target.id, 'solution-sources.json'),
  });
  const s = report.summary;
  // Where the tables this portal uses are defined: root/solution of the full definition, else the
  // last partial layer, else the documented catalogue or relationship origin.
  const rootOf = (dir) => {
    const owner = target.solutionRoots.find((root) => {
      const relative = path.relative(path.resolve(root), path.resolve(dir ?? ''));
      return !relative.startsWith('..') && !path.isAbsolute(relative);
    });
    return owner ? path.basename(owner) : null;
  };
  const layerRoot = new Map((report.inputs.layers ?? []).map((layer) => [layer.solution, rootOf(layer.dir)]));
  const definedBy = (table) => {
    const full = table.layers.find((layer) => layer.fullDefinition);
    const layer = full ?? table.layers.at(-1);
    if (layer) return `${layerRoot.get(layer.solution) ?? '?'}/${layer.solution}${full ? '' : ' (partial)'}`;
    return `no layer (${table.origin ?? table.entitySetSource ?? 'unknown'})`;
  };
  const portalTables = report.tables.filter((table) => table.portalUse.length);
  const permission = (mode) => {
    const p = report.permissions[mode];
    return { enabled: p.enabled, total: p.total, byScope: p.byScope, disabledByCode: p.disabledByCode };
  };
  context.details.bootstrap = {
    inputs: report.inputs,
    summary: s,
    tableSources: portalTables.map((table) => ({
      table: table.logicalName,
      portalUse: table.portalUse,
      definedBy: definedBy(table),
      entitySetSource: table.entitySetSource,
      schemaComplete: table.schemaComplete,
    })),
    portalTablesWithoutDefinition: report.portalTablesWithoutDefinition.map(({ logicalName, portalUse, mapping }) => ({
      logicalName,
      portalUse,
      entitySet: mapping?.entitySet ?? null,
    })),
    apiOracle: report.apiOracle,
    permissions: { configured: report.permissions.configured, exported: report.permissions.exported },
    webRoles: report.webRoles,
    pageRules: report.pageRules,
    websiteLanguages: report.websiteLanguages,
    redirects: report.redirects,
    shortcuts: report.shortcuts,
    environmentVariables: report.environmentVariables.map(({ schemaName, value, defaultValue, type, source }) => ({
      schemaName,
      hasValue: value !== undefined,
      hasDefault: defaultValue !== undefined,
      type,
      source,
    })),
    webApiSettings: report.webApiSettings,
    diagnostics: report.diagnostics.map(({ code, origin, message, table, entity, file, id, name }) => ({
      code,
      origin,
      message,
      table,
      entity,
      file,
      id,
      name,
    })),
  };
  return {
    layers: report.inputs.layers.length,
    layerOrder: report.inputs.rootOrder,
    firstLayer: report.inputs.layers[0]?.solution ?? null,
    lastLayer: report.inputs.layers.at(-1)?.solution ?? null,
    tables: s.tables,
    completeTables: s.completeTables,
    portalTables: s.portalTables,
    portalTableSources: sortObject(countBy(portalTables, definedBy)),
    portalTablesWithoutDefinition: report.portalTablesWithoutDefinition.map(
      (table) => `${table.logicalName}[${table.portalUse.join('/')}]`,
    ),
    apiOracle: s.apiOracle,
    apiUnresolved: report.apiOracle.filter((entry) => entry.status === 'unresolved').map((entry) => entry.entitySet),
    relationships: s.relationships,
    lookups: s.lookups,
    formsResolved: s.formsResolved,
    listsResolved: s.listsResolved,
    advancedFormsResolved: s.advancedFormsResolved,
    permissionsConfigured: permission('configured'),
    permissionsExported: permission('exported'),
    webRoles: s.webRoles,
    authenticatedUsersRoles: report.webRoles.filter((role) => role.authenticated).map((role) => role.name),
    anonymousUsersRoles: report.webRoles.filter((role) => role.anonymous).map((role) => role.name),
    pageRules: s.pageRules,
    publishingStates: report.publishingStates.map(
      (state) => `${state.name}${state.isVisible ? ' (visible)' : ''}${state.active ? '' : ' [inactive]'}`,
    ),
    websiteLanguages: report.websiteLanguages.map(
      (language) => `${language.name}${language.isDefault ? ' (default)' : ''}`,
    ),
    redirects: s.redirects,
    urlHistory: s.urlHistory,
    shortcuts: s.shortcuts,
    environmentVariables: s.environmentVariables,
    environmentVariablesWithValues: s.environmentVariablesWithValues,
    webApiTables: s.webApiTables,
    webApiTablesComplete: report.webApiSettings.filter(
      (entry) => String(entry.enabled).toLowerCase() === 'true' && entry.schemaComplete,
    ).length,
    webApiTablesIncomplete: report.webApiSettings
      .filter((entry) => String(entry.enabled).toLowerCase() === 'true' && !entry.schemaComplete)
      .map((entry) => entry.table),
    diagnostics: s.diagnostics,
    timings: s.timings,
  };
}

async function liquidStage(target, context) {
  const { inventoryPortal } = await import('./liquid-inventory.mjs');
  context.portal ??= await targetPortal(target);
  context.census ??= await exportCensus(target.sourceDir);
  const inventory = await inventoryPortal(context.portal);
  const count = (list, status) => list.filter((entry) => entry.status === status).length;
  const missing = classifyMissingIncludes(inventory.missingIncludes ?? [], context.census.webTemplates).map((entry) => {
    const include = (inventory.includes ?? []).find((item) => item.name === entry.name);
    return { ...entry, uses: include?.count ?? null, examples: (include?.examples ?? []).slice(0, 5) };
  });
  context.details.liquid = inventory;
  return {
    sources: inventory.sources.total,
    sourcesByKind: inventory.sources.byKind,
    tags: {
      distinct: inventory.tags.length,
      uses: inventory.totals.tags,
      unsupported: count(inventory.tags, 'unsupported'),
      unknown: count(inventory.tags, 'unknown'),
    },
    filters: {
      distinct: inventory.filters.length,
      uses: inventory.totals.filters,
      unsupported: count(inventory.filters, 'unsupported'),
      unknown: count(inventory.filters, 'unknown'),
    },
    objects: {
      distinct: inventory.objects.length,
      undefined: inventory.undefinedObjects.length,
      unsupported: count(inventory.objects, 'unsupported'),
    },
    properties: { distinct: inventory.properties.length, unsupported: count(inventory.properties, 'unsupported') },
    unsupported: inventory.unsupported.map(({ kind, name, count: uses, examples }) => ({
      kind,
      name,
      uses,
      examples: (examples ?? []).slice(0, 3),
    })),
    syntaxErrors: inventory.syntaxErrors.map(({ source, file, message }) => ({
      source,
      file,
      message: String(message).replace(/\s+/g, ' ').slice(0, 300),
    })),
    missingIncludes: missing,
    unknownTags: inventory.unknownTags,
    unknownFilters: inventory.unknownFilters,
    undefinedObjects: inventory.undefinedObjects.slice(0, 40),
  };
}

async function webapiStage(target, context) {
  const { inventoryWebApi } = await import('./webapi-inventory.mjs');
  const { resolveDeploymentProfiles } = await import('./lib/deployment-profiles.mjs');
  // The state that the other stages read.
  const report = await inventoryWebApi(target.sourceDir, {
    profiles: resolveDeploymentProfiles(target.deploymentProfiles),
    corrections: target.corrections,
    requested: target.deploymentProfile,
    solutionRoots: target.solutionRoots,
    platform: target.simulatorOptions?.platform,
  });
  context.details.webapi = report;
  return {
    sources: report.sourceCount,
    requestExpressions: report.webApi.requestExpressions,
    entitySets: Object.keys(report.webApi.entitySets ?? {}).length,
    settings: report.webApi.settings,
    fetchXml: { analysed: report.fetchXml.blocksAnalysed, parsed: report.fetchXml.parsed },
    features: report.supportMatrix.length,
    unsupported: report.unsupported.map(({ feature, uses, note }) => ({ feature, uses, ...(note ? { note } : {}) })),
    staticSyntaxFailures: report.syntaxFailures.staticFailures.map(({ kind, name, file, option, error }) => ({
      kind,
      name,
      file,
      option,
      error: String(error).slice(0, 300),
    })),
    dynamicOnlyFailures: report.syntaxFailures.dynamicOnly,
    unknownEntitySets: report.solution?.unknownEntitySets ?? null,
  };
}

/** Compact one render-sweep run (the renderSweep report shape, with a fallback for the single-run shape). */
function compactSweepRun(run) {
  const liquidErrorPages = (run.liquidErrorPages ?? []).map((url) => {
    const result = (run.results ?? []).find((entry) => entry.url === url);
    const messages = [...new Set(liquidErrorTexts(result ?? {}))];
    return { url, messages: messages.slice(0, 3) };
  });
  return {
    persona: run.persona ?? 'anonymous',
    note: run.personaNote ?? null,
    state: run.state ?? null,
    identity: run.identity ?? null,
    pages: run.pages,
    requests: run.requests,
    byStatus: run.byStatus,
    liquidErrorPages,
    liquidDiagnosticCounts: run.liquidDiagnosticCounts ?? {},
    injectedNonDocuments: run.injectedNonDocuments ?? [],
    invalidJsonResponses: run.invalidJsonResponses ?? [],
    failures: run.failures ?? [],
    durationMs: run.durationMs ?? null,
  };
}

async function sweepStage(target, context) {
  const personas = context.personas;
  if (!personas.length) return { skipped: 'no persona selected' };
  const { renderSweep } = await import('./render-sweep.mjs');
  // render-sweep runs anonymous+authenticated as "both" and all three as "all"; other subsets run one by one.
  const set = new Set(personas);
  let selections = [...set];
  if (set.size === 3) selections = ['all'];
  else if (set.size === 2 && set.has('anonymous') && set.has('authenticated')) selections = ['both'];
  const reports = [];
  for (const persona of selections)
    reports.push(
      await renderSweep({
        ...target.sweepOptions,
        solutionRoots: target.sweepOptions.solutionRoots ?? [],
        persona,
        ...(context.useState ? {} : { state: path.join(context.tmp, 'fresh-state', target.id, 'state.json') }),
        ...(context.presets[target.id] ? { preset: context.presets[target.id] } : {}),
        ...(context.limit ? { limit: context.limit } : {}),
        ...(context.pathPrefix ? { pathPrefix: context.pathPrefix } : {}),
      }),
    );
  const runs = reports.flatMap((report) => (Array.isArray(report.runs) ? report.runs : [report]));
  context.details.sweep = { ...reports[0], runs };
  return { runs: runs.map(compactSweepRun) };
}

async function api(simulator, route, { method = 'GET', body } = {}) {
  // A runtime made by target.createRuntime may name no token on its handle: its state does.
  const csrf = simulator.csrf ?? simulator.state({ summary: true }).csrf;
  const response = await fetch(`${simulator.url}/__sim/api${route}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-sim-csrf': csrf },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(120_000),
  });
  const payload = await response.json().catch(() => ({}));
  return { status: response.status, payload };
}

/**
 * Create a local contact holding every exported web role except Anonymous Users (the coverage
 * persona render-sweep calls all-roles) and sign it in. Returns the role names, the contact and
 * the Cookie header of its paqvilo-mirage-auth session (simulator.signIn, else the session API).
 */
async function signInAllRolesPersona(simulator) {
  const personas = await api(simulator, '/personas');
  const named = (name) =>
    String(name ?? '')
      .trim()
      .toLowerCase();
  const roles = (personas.payload.webRoles ?? []).filter(
    (role) => !role.anonymous && named(role.name) !== 'anonymous users',
  );
  const create = () =>
    api(simulator, '/personas', {
      method: 'POST',
      body: { firstname: 'Portal', lastname: 'Matrix', roleIds: roles.map((role) => role.id) },
    });
  let created = await create();
  if (created.status === 409 && created.payload?.error?.code === 'CONTACT_UNMAPPED') {
    await simulator.applyPreset('empty-local');
    created = await create();
  }
  if (created.status >= 300)
    throw new Error(
      `persona HTTP ${created.status}: ${created.payload?.error?.message ?? created.payload?.message ?? 'unknown error'}`,
    );
  const contactId =
    created.payload.contact?.contactid ??
    Object.values(created.payload.contact ?? {}).find(
      (value) => typeof value === 'string' && /^[0-9a-f-]{36}$/i.test(value),
    );
  if (typeof simulator.signIn === 'function') {
    const session = simulator.signIn(contactId);
    return {
      roles: roles.map((role) => role.name),
      contactId,
      signedInRoles: session.identity?.roles ?? [],
      cookie: session.cookieHeader,
    };
  }
  const session = await api(simulator, '/session/sign-in', { method: 'POST', body: { contactId } });
  if (session.status !== 200 || !session.payload?.signedIn)
    throw new Error(
      `sign-in HTTP ${session.status}: ${session.payload?.error?.message ?? 'the persona did not sign in'}`,
    );
  const cookie =
    session.payload.cookie?.name && session.payload.cookie?.value
      ? `${session.payload.cookie.name}=${session.payload.cookie.value}`
      : null;
  if (!cookie) throw new Error('sign-in returned no session cookie');
  return { roles: roles.map((role) => role.name), contactId, signedInRoles: session.payload.roles ?? [], cookie };
}

/** The column a probe may name: the primary key when Webapi/<table>/fields lists it or *, else the first listed one. */
function probeColumn(settings, table, mapping) {
  const { idColumn, fields } = mapping;
  const name = Object.keys(settings).find((key) => key.toLowerCase() === `webapi/${table}/fields`);
  const listed = String(settings[name] ?? '')
    .split(',')
    .map((column) => column.trim())
    .filter(Boolean);
  if (listed.some((column) => column === '*' || column === idColumn)) return idColumn;
  // The Web API names a lookup by its _<name>_value property.
  return listed.find((column) => !isLookupProperty(mapping, column, fields?.[column])) ?? idColumn;
}

/**
 * GET /_api/<entity set>?$select=<listed column>&$top=1 for every table whose Webapi/<table>/enabled
 * setting is true (a column outside Webapi/<table>/fields, the primary key too, answers 403 90040101),
 * as a same-origin script request (webapi.safeAjax) of a browser, signed in when `cookie` is given.
 */
async function probeWebApi(simulator, { cookie = null } = {}) {
  const settings = simulator.portal.settings ?? {};
  const tables = Object.entries(settings)
    .filter(([name, value]) => /^Webapi\/[^/]+\/enabled$/i.test(name) && String(value).trim().toLowerCase() === 'true')
    .map(([name]) => name.split('/')[1].toLowerCase())
    .sort((a, b) => Number(a > b) - Number(a < b));
  const headers = {
    accept: 'application/json',
    'sec-fetch-site': 'same-origin',
    'sec-fetch-mode': 'cors',
    'sec-fetch-dest': 'empty',
    ...(cookie ? { cookie } : {}),
  };
  const results = [];
  for (const table of new Set(tables)) {
    let entitySet, column;
    try {
      const mapping = simulator.store.resolveMapping(table);
      ({ entitySet } = mapping);
      column = probeColumn(settings, table, mapping);
    } catch (error) {
      results.push({ table, entitySet: null, status: null, error: `no mapping: ${error.code ?? error.message}` });
      continue;
    }
    try {
      const response = await fetch(`${simulator.url}/_api/${entitySet}?$select=${encodeURIComponent(column)}&$top=1`, {
        headers,
        // A private site's redirect to its sign-in is the answer: the sign-in page's 200 is no read of the table.
        redirect: 'manual',
        signal: AbortSignal.timeout(60_000),
      });
      const payload = await response.json().catch(() => null);
      results.push({
        table,
        entitySet,
        status: response.status,
        ...(response.ok
          ? { rows: Array.isArray(payload?.value) ? payload.value.length : null }
          : { error: payload?.error?.code ?? payload?.error?.message ?? null }),
      });
    } catch (error) {
      results.push({ table, entitySet, status: 0, error: error.message });
    }
  }
  return { tables: results.length, byStatus: countBy(results, (result) => result.status ?? 'unmapped'), results };
}

async function fileSize(file) {
  try {
    return (await fs.stat(file)).size;
  } catch {
    return null;
  }
}

/** Cold start, state size, admin and home status, Web API probes, close and warm restart of one portal. */
async function runtimeStage(target, context) {
  const { createSimulator } = await import('./server.mjs');
  const directory = await fs.mkdtemp(path.join(context.tmp, `runtime-${target.id}-`));
  const stateFile = path.join(directory, 'state.json');
  const options = {
    sourceDir: target.sourceDir,
    stateFile,
    origin: target.origin ?? undefined,
    solutionRoots: target.solutionRoots,
    deploymentProfile: target.deploymentProfile,
    watch: false,
    port: 0,
    ...target.simulatorOptions,
  };
  const result = {};
  let simulator;
  try {
    let started = performance.now();
    simulator = await (target.createRuntime ?? createSimulator)(options);
    result.coldStartMs = elapsed(started);
    result.stateBytesAfterStart = await fileSize(stateFile);
    const summary = simulator.state({ summary: true });
    result.bootstrapTimings = summary.status?.bootstrap?.timings ?? null;
    result.layers = summary.status?.bootstrap?.layers?.length ?? null;
    const status = await fetch(`${simulator.url}/__sim/api/status`).then((response) => response.json());
    result.status = {
      site: status.site,
      format: status.format,
      pageCount: status.pageCount,
      diagnostics: status.diagnostics?.total ?? null,
    };
    result.admin = (await fetch(simulator.adminUrl)).status;
    result.home = (
      await fetch(`${simulator.url}/`, { headers: { 'sec-fetch-site': 'none' }, redirect: 'manual' })
    ).status;
    const preset = context.presets[target.id];
    if (preset) {
      started = performance.now();
      await simulator.applyPreset(preset);
      result.preset = { id: preset, applyMs: elapsed(started), stateBytes: await fileSize(stateFile) };
    }
    // Data binding: every Webapi-enabled table anonymously and,
    // with the all-roles persona selected, as that signed-in contact.
    try {
      result.webApiProbe = { identity: 'anonymous', ...(await probeWebApi(simulator)) };
    } catch (error) {
      result.webApiProbe = { identity: 'anonymous', error: error.message };
    }
    if (context.personas.includes('all-roles')) {
      try {
        const session = await signInAllRolesPersona(simulator);
        result.webApiProbeAllRoles = {
          identity: 'all-roles',
          roles: session.signedInRoles,
          ...(await probeWebApi(simulator, { cookie: session.cookie })),
        };
      } catch (error) {
        result.webApiProbeAllRoles = { identity: 'all-roles', error: error.message };
      }
    }
    started = performance.now();
    await simulator.close();
    simulator = null;
    result.closeMs = elapsed(started);
    result.stateBytesAfterRun = await fileSize(stateFile);
    started = performance.now();
    simulator = await (target.createRuntime ?? createSimulator)(options);
    result.warmStartMs = elapsed(started);
    result.warmBootstrapTimings = simulator.state({ summary: true }).status?.bootstrap?.timings ?? null;
    await simulator.close();
    simulator = null;
  } finally {
    await simulator?.close().catch(() => {});
    await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
  }
  return result;
}

/**
 * One scaffold persona contact (the one holding an Authenticated Users role, else the first) gets
 * every exported web role except Anonymous Users and becomes the state's configured identity, so
 * render-sweep's `configured` persona signs in as it over the scaffolded rows (its `all-roles`
 * persona would apply the empty-local preset and drop them).
 */
async function configureCoverageContact(stateFile, portal) {
  const { DataStore } = await import('./lib/data.mjs');
  const { portalWebRoles } = await import('./lib/permissions.mjs');
  const store = await new DataStore({ file: stateFile }).init();
  const state = store.snapshot();
  const roles = portalWebRoles(portal).filter(
    (role) =>
      !role.anonymous &&
      String(role.name ?? '')
        .trim()
        .toLowerCase() !== 'anonymous users',
  );
  state.simulator ??= {};
  const memberships = state.simulator.contactRoles ?? [];
  const contacts = [...new Set(memberships.map((entry) => normalizeId(entry.contactId)))].sort(
    (a, b) => Number(a > b) - Number(a < b),
  );
  if (!contacts.length) return { contactId: null, roles: [], note: 'the scaffold created no persona contact' };
  const authenticated = new Set(
    roles
      .filter((role) => role.authenticated || String(role.name).trim().toLowerCase() === 'authenticated users')
      .map((role) => normalizeId(role.id)),
  );
  const contactId =
    contacts.find((id) =>
      memberships.some((entry) => normalizeId(entry.contactId) === id && authenticated.has(normalizeId(entry.roleId))),
    ) ?? contacts[0];
  const held = new Set(
    memberships.filter((entry) => normalizeId(entry.contactId) === contactId).map((entry) => normalizeId(entry.roleId)),
  );
  state.simulator.contactRoles = [
    ...memberships,
    ...roles.filter((role) => !held.has(normalizeId(role.id))).map((role) => ({ contactId, roleId: role.id })),
  ];
  state.simulator.identity = { id: contactId, contactId, roleSource: 'memberships', roles: [] };
  await store.replaceState(state, { expectedSnapshot: JSON.stringify(store.snapshot()) });
  return { contactId, roles: roles.map((role) => role.name) };
}

const COMPONENT_TAG = /\{%-?\s*(entityform|webform|entitylist)\b/gi;
const STATIC_INCLUDE = /\{%-?\s*include\s+(['"])([^'"]+)\1/g;
const COMPONENT_KIND = { entityform: 'basicform', webform: 'advancedform', entitylist: 'list' };

function scanComponentSource(source, kinds, seen, byName, queue) {
  for (const match of source.matchAll(COMPONENT_TAG)) kinds.add(COMPONENT_KIND[match[1].toLowerCase()]);
  for (const match of source.matchAll(STATIC_INCLUDE)) {
    const name = match[2].toLowerCase();
    if (seen.has(name)) continue;
    seen.add(name);
    if (byName.get(name)?.source) queue.push(byName.get(name).source);
  }
}

/**
 * Basic forms, advanced forms and lists a page renders: its own form/list fields and the
 * entityform, webform and entitylist tags of its page template's web template, its copy and
 * their statically included web templates.
 */
export function pageComponentKinds(portal, page) {
  const kinds = new Set();
  if (page.formId) kinds.add('basicform');
  if (page.advancedFormId) kinds.add('advancedform');
  if (page.listId) kinds.add('list');
  const byName = new Map();
  for (const template of Object.values(portal.templates ?? {}))
    if (template?.name) byName.set(template.name.toLowerCase(), template);
  const pageTemplate = (portal.pageTemplates ?? []).find((candidate) => candidate.id === page.pageTemplateId);
  const queue = [portal.templates?.[pageTemplate?.webTemplateId]?.source, page.html].filter(Boolean);
  const seen = new Set();
  for (let index = 0; index < queue.length && index < 200; index++)
    scanComponentSource(queue[index], kinds, seen, byName, queue);
  return kinds;
}

/** Form, list and record-bound requests of sweep results: how many, and with which status codes. */
export function componentRequests(results, portal) {
  const kinds = new Map((portal?.pages ?? []).map((page) => [page.id, pageComponentKinds(portal, page)]));
  const group = (filter) => {
    const selected = results.filter(filter);
    return { requests: selected.length, byStatus: countBy(selected, 'status') };
  };
  const has = (result, kind) => kinds.get(result.pageId)?.has(kind) ?? false;
  return {
    basicFormPages: group((result) => has(result, 'basicform')),
    advancedFormPages: group((result) => has(result, 'advancedform')),
    listPages: group((result) => has(result, 'list')),
    recordRequests: group((result) => Boolean(result.derivedRecord)),
    componentDiagnostics: sortObject(
      countBy(
        results.flatMap((result) =>
          (result.otherDiagnostics ?? []).filter((code) =>
            /^(?:COMPONENT_|ADVANCEDFORM_|SYSTEMFORM_|SYSTEMVIEW_|LIST_|FORM_|LOOKUP_)/.test(String(code)),
          ),
        ),
        (code) => code,
      ),
    ),
  };
}

/**
 * Generic data: `data scaffold` (lib/scaffold-data.mjs) on a temporary state, its table/row/persona
 * counts, a runtime on that state (start time, size, Web API reads anonymously and as the coverage
 * contact) and render-sweep's anonymous and configured personas over the scaffolded rows.
 */
async function scaffoldStage(target, context) {
  const { scaffoldDataCommand } = await import('./lib/data-generation.mjs');
  const { createSimulator } = await import('./server.mjs');
  const { renderSweep } = await import('./render-sweep.mjs');
  context.portal ??= await targetPortal(target);
  const directory = path.join(context.tmp, 'scaffold', target.id);
  await fs.mkdir(directory, { recursive: true });
  const stateFile = path.join(directory, 'state.json');
  let started = performance.now();
  const generated = await scaffoldDataCommand({
    profile: context.scaffoldProfile,
    state: stateFile,
    source: target.sourceDir,
    solutionRoots: target.solutionRoots,
  });
  const report = generated.report ?? {};
  const result = {
    profile: generated.profile,
    scaffoldMs: generated.elapsedMs ?? elapsed(started),
    referencedTables: report.referencedTables ?? null,
    referencedWithoutMetadata: report.referencedWithoutMetadata ?? [],
    linkTablesWithoutKey: report.linkTablesWithoutKey ?? [],
    generatedTables: report.generatedTables ?? null,
    rows: report.rows ?? null,
    personas: report.personas ?? null,
    memberships: generated.addedMemberships ?? null,
    sources: report.sources ?? {},
    addedForRequiredLookups: report.addedForRequiredLookups ?? [],
    unresolvedRequiredLookups: report.unresolvedRequiredLookups ?? [],
    stateBytes: await fileSize(stateFile),
  };
  result.coverage = await configureCoverageContact(stateFile, context.portal);
  // Data binding over scaffolded rows (a copy, so the sweeps below start from the same state).
  const runtimeState = path.join(directory, 'runtime', 'state.json');
  await fs.mkdir(path.dirname(runtimeState), { recursive: true });
  await fs.copyFile(stateFile, runtimeState);
  let simulator;
  try {
    started = performance.now();
    simulator = await (target.createRuntime ?? createSimulator)({
      sourceDir: target.sourceDir,
      stateFile: runtimeState,
      origin: target.origin ?? undefined,
      solutionRoots: target.solutionRoots,
      deploymentProfile: target.deploymentProfile,
      watch: false,
      port: 0,
      ...target.simulatorOptions,
    });
    result.startMs = elapsed(started);
    result.webApiProbe = { identity: 'anonymous', ...(await probeWebApi(simulator)) };
    if (result.coverage.contactId && typeof simulator.signIn === 'function') {
      const session = simulator.signIn(result.coverage.contactId);
      result.webApiProbeCoverage = {
        identity: 'coverage contact',
        roles: session.identity?.roles ?? [],
        ...(await probeWebApi(simulator, { cookie: session.cookieHeader })),
      };
    }
  } catch (error) {
    result.runtimeError = error.message;
  } finally {
    await simulator?.close().catch(() => {});
  }
  const runs = [];
  for (const persona of context.scaffoldPersonas) {
    const sweep = await renderSweep({
      ...target.sweepOptions,
      solutionRoots: target.sweepOptions.solutionRoots ?? [],
      persona: persona === 'all-roles' ? 'configured' : persona,
      state: stateFile,
      ...(context.limit ? { limit: context.limit } : {}),
      ...(context.pathPrefix ? { pathPrefix: context.pathPrefix } : {}),
    }).catch((error) => {
      if (error.code !== 'PERSONA_CONTACT_UNAVAILABLE') throw error;
      throw new Error(
        `scaffold persona '${persona}' cannot sign in: coverage contact ${result.coverage.contactId} is not an active ` +
          "local contact in the sweep's state (a startup preset with presetMode always replaces the scaffolded rows). " +
          "Set the site's presetMode to bootstrap, or pass --scaffold-personas anonymous.",
      );
    });
    for (const run of sweep.runs ?? []) runs.push({ ...run, persona: `scaffold ${persona}` });
  }
  context.details.scaffold = {
    generated,
    coverage: result.coverage,
    webApiProbe: result.webApiProbe,
    webApiProbeCoverage: result.webApiProbeCoverage,
    runs,
  };
  result.runs = runs.map((run) => ({
    ...compactSweepRun(run),
    components: componentRequests(run.results ?? [], context.portal),
  }));
  return result;
}

/** Acquire one owned serve child and its exit observation; callers own readiness, reporting and cleanup. */
function acquireServeProcess(projectFile) {
  const child = spawn(
    process.execPath,
    [path.join(MIRAGE_ROOT, 'cli.mjs'), 'serve', '--project', projectFile, '--port', '0', '--no-watch'],
    {
      cwd: MIRAGE_ROOT,
      ...ownedChildOptions('pipe'),
      windowsHide: true,
    },
  );
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  return { child, exited };
}

/** Spawn `cli.mjs serve --project FILE --port 0 --no-watch` and wait for the printed portal list. */
async function serveOnce(projectFile, timeoutMs) {
  const started = performance.now();
  const { child, exited } = acquireServeProcess(projectFile);
  try {
    const ready = await observeProcessReadiness(child, { timeoutMs }).promise;
    return { child, exited, ready, startMs: elapsed(started) };
  } catch (error) {
    try {
      await stopServe({ child, exited }, timeoutMs);
    } catch (cleanupError) {
      error.cleanupError = cleanupError;
    }
    throw error;
  }
}

/** Graceful stop (a `stop` line on stdin): the wait is the child's exit, forced only at the stage's serve deadline. */
async function stopServe({ child, exited }, timeoutMs) {
  if (child.exitCode != null) return { graceful: true, exitCode: child.exitCode };
  if (!child.pid) return { graceful: false, exitCode: null };
  if (child.stdin.writable && !child.stdin.destroyed) child.stdin.write('stop\n');
  let timer;
  const stopped = await Promise.race([
    exited,
    new Promise((resolve) => (timer = setTimeout(() => resolve(null), timeoutMs))),
  ]);
  clearTimeout(timer);
  if (!stopped) {
    child.kill();
    await exited;
  }
  return { graceful: Boolean(stopped), exitCode: stopped?.code ?? null };
}

/** Start every project portal with `cli.mjs serve --project` (temporary copy of the project) and check isolation. */
// NOSONAR: preserve owned-child cleanup and async lifecycle ordering.
async function /* NOSONAR */ serveStage(resolved, context) {
  const project = resolved.project;
  const directory = await fs.mkdtemp(path.join(context.tmp, 'serve-'));
  const stateDirectory = path.join(directory, 'state');
  // Without the corrections: their files must be in the folder of the project file, and this copy is elsewhere.
  const copy = {
    version: 2,
    defaultPortal: project.defaultPortal,
    lcid: project.lcid,
    watch: false,
    solutionOrder: project.solutionOrder,
    stateDirectory,
    portals: project.portals.map((portal) => ({
      id: portal.id,
      path: portal.sourceDir,
      ...(portal.origin ? { origin: portal.origin } : {}),
      ...(portal.reference ? { reference: portal.reference } : {}),
      ...(portal.deploymentProfile ? { deploymentProfile: portal.deploymentProfile } : {}),
      ...(portal.deploymentProfiles ? { deploymentProfiles: portal.deploymentProfiles } : {}),
      solutions: portal.solutions,
    })),
    solutions: project.solutions.map((solution) => ({ id: solution.id, path: solution.root })),
    references: project.references.map(({ id, origin, name, environment, default: isDefault }) => ({
      id,
      origin,
      ...(name ? { name } : {}),
      ...(environment ? { environment } : {}),
      default: isDefault,
    })),
    dataPacks: project.dataPacks.map(({ id, module }) => ({ id, module })),
    environmentVariables: project.environmentVariables,
  };
  const projectFile = path.join(directory, 'mirage.project.json');
  await fs.writeFile(projectFile, JSON.stringify(copy, null, 2));
  const checks = [];
  const check = (name, passed, detail) =>
    checks.push({ name, passed: Boolean(passed), ...(detail === undefined ? {} : { detail }) });
  const started = performance.now();
  const { child, exited } = acquireServeProcess(projectFile);
  const result = { projectCopy: projectFile, portals: [], checks };
  try {
    const ready = await observeProcessReadiness(child, { timeoutMs: context.serveTimeoutMs }).promise;
    result.startMs = elapsed(started);
    result.discovery = ready.discovery ?? null;
    const portals = ready.portals ?? [];
    check(
      'one runtime per configured portal',
      portals.length === project.portals.length,
      `${portals.length}/${project.portals.length}`,
    );
    check(
      'distinct loopback ports',
      new Set(portals.map((portal) => new URL(portal.url).port)).size === portals.length,
    );
    check(
      'distinct state files',
      new Set(portals.map((portal) => path.resolve(portal.stateFile).toLowerCase())).size === portals.length,
    );
    check(
      'state files under stateDirectory/<portal>/state.json',
      portals.every(
        (portal) =>
          path.resolve(portal.stateFile).toLowerCase() ===
          path.join(stateDirectory, portal.id, 'state.json').toLowerCase(),
      ),
    );
    const csrfTokens = [];
    for (const portal of portals) {
      const entry = {
        id: portal.id,
        url: portal.url,
        stateFile: portal.stateFile,
        stateBytes: await fileSize(portal.stateFile),
      };
      try {
        // The runtime reported ready: these reads wait for its answer within the stage's serve deadline.
        const answered = AbortSignal.timeout(context.serveTimeoutMs);
        const status = await fetch(`${portal.url}/__sim/api/status`, { signal: answered }).then((response) =>
          response.json(),
        );
        csrfTokens.push(status.csrf);
        const state = await fetch(`${portal.url}/__sim/api/state?summary=1`, { signal: answered }).then((response) =>
          response.json(),
        );
        entry.site = status.site;
        entry.format = status.format;
        entry.pageCount = status.pageCount;
        entry.projectPortal = state.status?.project?.portal ?? null;
        entry.sourceDir = status.sourceDir;
        entry.admin = (await fetch(`${portal.url}/_sim/`)).status;
        entry.legacyAdmin = (await fetch(portal.adminUrl)).status;
        entry.home = (await fetch(`${portal.url}/`, { redirect: 'manual' })).status;
      } catch (error) {
        entry.error = error.message;
      }
      result.portals.push(entry);
    }
    check(
      'every runtime reports its own project portal',
      result.portals.every((entry) => entry.projectPortal === entry.id),
    );
    check(
      'every runtime serves its own export',
      result.portals.every((entry) => {
        const configured = project.portals.find((portal) => portal.id === entry.id);
        return (
          configured &&
          entry.sourceDir &&
          path.resolve(entry.sourceDir).toLowerCase() === path.resolve(configured.sourceDir).toLowerCase()
        );
      }),
    );
    check(
      'admin workspace answers on every origin (/_sim/ and /__sim/)',
      result.portals.every((entry) => entry.admin === 200 && entry.legacyAdmin === 200),
    );
    check(
      'distinct CSRF tokens (separate admin sessions)',
      csrfTokens.length === portals.length && new Set(csrfTokens).size === csrfTokens.length,
    );
    let discovery = null;
    try {
      discovery = JSON.parse(await fs.readFile(ready.discovery, 'utf8'));
    } catch {
      /* Partial or missing JSON remains pending or fails the explicit check below. */
    }
    check(
      'discovery file lists every portal',
      (discovery?.portals ?? []).length === portals.length,
      ready.discovery ?? null,
    );
    try {
      const { mirageStatus } = await import('../lense/mirage-status.mjs');
      const paths = miragePaths(null, { project: projectFile });
      // The child reported its portals after writing the discovery file with every runtime listening, so one status
      // lists them all. Its probes wait for each runtime's answer within this stage's own deadline, not the toolkit's
      // interactive one.
      const sessions = (
        await mirageStatus(paths, { signal: AbortSignal.timeout(context.serveTimeoutMs), probeTimeout: null })
      ).filter((session) => session.pid === child.pid);
      result.toolkitStatus = sessions.map(({ portal, url, ready: isReady, owned, stateFile }) => ({
        portal,
        url,
        ready: isReady,
        owned,
        stateFile,
      }));
      check(
        'toolkit `mirage status` lists every portal as ready',
        sessions.length === portals.length && sessions.every((session) => session.ready),
        `${sessions.length} session(s), owned: ${[...new Set(sessions.map((session) => session.owned))].join('/')}`,
      );
    } catch (error) {
      check('toolkit `mirage status` lists every portal as ready', false, error.message);
    }
  } catch (error) {
    result.error = error.message;
  } finally {
    const stopStarted = performance.now();
    result.stop = { ...(await stopServe({ child, exited }, context.serveTimeoutMs)), ms: elapsed(stopStarted) };
    check('clean stop removes the discovery file', result.discovery ? !(await exists(result.discovery)) : false);
    // Warm restart: the same state directory, now with each portal's state and Solution parse cache.
    if (!result.error)
      try {
        const warm = await serveOnce(projectFile, context.serveTimeoutMs);
        result.warmStartMs = warm.startMs;
        check(
          'warm restart starts every portal',
          (warm.ready.portals ?? []).length === project.portals.length,
          `${((warm.startMs ?? 0) / 1000).toFixed(1)} s`,
        );
        await stopServe(warm, context.serveTimeoutMs);
      } catch (error) {
        check('warm restart starts every portal', false, error.message);
      }
    await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
  }
  return result;
}

// ---- orchestration
function selectMatrixStages(options) {
  for (const stage of [...(options.only ?? []), ...(options.skip ?? [])])
    if (!STAGES.includes(stage)) throw new Error(`Unknown stage '${stage}'; use ${STAGES.join(', ')}`);
  const stages = new Set(options.only?.length ? options.only : STAGES);
  for (const stage of options.skip ?? []) stages.delete(stage);
  if (!stages.size) throw new Error('No stage selected: --only and --skip leave nothing to run.');
  const personas = options.personas?.length ? options.personas : DEFAULT_PERSONAS;
  for (const persona of personas)
    if (!PERSONAS.includes(persona)) throw new Error(`Unknown persona '${persona}'; use ${PERSONAS.join(', ')}`);
  const scaffoldPersonas = options.scaffoldPersonas?.length ? options.scaffoldPersonas : SCAFFOLD_PERSONAS;
  for (const persona of scaffoldPersonas)
    if (!SCAFFOLD_PERSONAS.includes(persona))
      throw new Error(`Unknown scaffold persona '${persona}'; use ${SCAFFOLD_PERSONAS.join(', ')}`);
  const scaffoldProfile = options.scaffoldProfile ?? 'smoke';
  if (!['smoke', 'dev'].includes(scaffoldProfile)) throw new Error('--scaffold-profile must be smoke or dev');
  return { stages, personas, scaffoldPersonas, scaffoldProfile };
}

function matrixInput(resolved, options) {
  if (resolved.mode === 'project')
    return {
      project: resolved.project.configFile,
      version: resolved.project.version,
      solutionOrder: resolved.project.solutionOrder,
      solutions: resolved.project.solutions.map(({ id, root }) => ({ id, root })),
      references: resolved.project.references.map(({ id, origin, environment }) => ({ id, origin, environment })),
    };
  if (resolved.mode === 'samples') return { samples: path.resolve(options.samples), missing: resolved.missing };
  return { sites: resolved.targets.map((target) => target.label) };
}

/** Refuses an --out where a report would replace a file that the run reads. */
async function assertMatrixOutputs(out, { project, targets }, { project: projectFile, config }) {
  const settings = targets.flatMap((target) => [target, ...(target.settings ?? [])]);
  const inputs = [projectFile, config, ...(await siteInputFiles(project, ...settings))];
  const stages = STAGES.filter((stage) => stage !== 'serve');
  const outputs = [
    'matrix.json',
    'matrix.md',
    ...targets.flatMap(({ id }) => stages.map((stage) => `${id}/${stage}.json`)),
  ].map((name) => path.join(out, name));
  await assertKeepsInputs(outputs, inputs);
  await assertKeepsSources(
    outputs,
    targets.flatMap(({ sourceDir, solutionRoots }) => [sourceDir, ...solutionRoots]),
  );
}

/** Run the selected stages for every portal and return the matrix object. */
/* NOSONAR */ export async function portalMatrix(options = {}) {
  const started = performance.now();
  const { stages, personas, scaffoldPersonas, scaffoldProfile } = selectMatrixStages(options);
  const resolved = await resolveTargets(options);
  assertAssignedPortals(options, resolved);
  const out = options.out ? path.resolve(options.out) : null;
  if (out) await assertMatrixOutputs(out, resolved, options);
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'pp-portal-matrix-'));
  const log = options.log ?? ((line) => process.stderr.write(`[portal-matrix] ${line}\n`));
  const cacheDir = out ? path.join(out, 'cache') : path.join(tmp, 'cache');
  // Targets without Solutions of their own (public samples) get an empty root: every tool then
  // skips sibling discovery, which would layer unrelated neighbouring clones into them.
  const noSolutions = path.join(tmp, 'no-solutions');
  for (const target of resolved.targets)
    if (target.isolateSolutions && !target.solutionRoots.length) {
      await fs.mkdir(noSolutions, { recursive: true });
      target.solutionRoots = [noSolutions];
      target.sweepOptions.solutionRoots = [noSolutions];
      target.solutionRootsSource = 'none (empty placeholder root)';
    }
  const input = matrixInput(resolved, options);
  const matrix = {
    generatedAt: new Date().toISOString(),
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    input,
    stages: STAGES.filter((stage) => stages.has(stage) && (stage !== 'serve' || resolved.mode === 'project')),
    personas,
    ...(stages.has('scaffold') ? { scaffoldPersonas, scaffoldProfile } : {}),
    sweepScope: {
      limit: options.limit ?? null,
      pathPrefix: options.pathPrefix ?? null,
      state: options.useState ? 'copy of developer state' : 'fresh bootstrap',
    },
    portals: [],
  };
  try {
    for (const target of resolved.targets) {
      const entry = {
        id: target.id,
        label: target.label,
        sourceDir: target.sourceDir,
        solutionRoots: target.solutionRoots,
        ...(target.solutionRootsSource ? { solutionRootsSource: target.solutionRootsSource } : {}),
        solutionOrder: target.solutionOrder,
        origin: target.origin,
        reference: target.reference,
        ...(target.sample ? { sample: target.sample } : {}),
        errors: [],
      };
      const context = {
        tmp,
        cacheDir,
        personas,
        scaffoldPersonas,
        scaffoldProfile,
        presets: options.presets ?? {},
        limit: options.limit,
        pathPrefix: options.pathPrefix,
        useState: options.useState,
        details: {},
        entry,
      };
      const runners = {
        import: importStage,
        bootstrap: bootstrapStage,
        liquid: liquidStage,
        webapi: webapiStage,
        sweep: sweepStage,
        scaffold: scaffoldStage,
        runtime: runtimeStage,
      };
      for (const stage of STAGES.filter((name) => name !== 'serve' && stages.has(name))) {
        const stageStarted = performance.now();
        log(`${target.id}: ${stage}…`);
        try {
          context.entry[stage] = await runners[stage](target, context);
        } catch (error) {
          context.entry[stage] = { error: error.message };
          context.entry.errors.push({ stage, message: error.message });
        }
        context.entry[stage].ms = elapsed(stageStarted);
        const errorNote = context.entry[stage].error ? ` (error: ${context.entry[stage].error})` : '';
        log(`${target.id}: ${stage} ${(context.entry[stage].ms / 1000).toFixed(1)} s${errorNote}`);
        if (out) {
          // Details: the full tool report where one exists (bootstrap, liquid, webapi, sweep), else the matrix entry.
          await fs.mkdir(path.join(out, target.id), { recursive: true });
          const detail =
            stage === 'runtime'
              ? { ...context.entry.runtime, ...context.details.runtime }
              : (context.details[stage] ?? context.entry[stage]);
          await fs.writeFile(path.join(out, target.id, `${stage}.json`), JSON.stringify(detail, null, 2));
        }
      }
      matrix.portals.push(entry);
    }
    if (stages.has('serve') && resolved.mode === 'project') {
      log('project: serve…');
      const serveStarted = performance.now();
      try {
        matrix.serve = await serveStage(resolved, { tmp, serveTimeoutMs: options.serveTimeoutMs ?? 600_000 });
      } catch (error) {
        matrix.serve = { error: error.message, checks: [] };
      }
      matrix.serve.ms = elapsed(serveStarted);
      log(`project: serve ${(matrix.serve.ms / 1000).toFixed(1)} s`);
    }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
  matrix.durationMs = elapsed(started);
  matrix.problems = matrixProblems(matrix);
  const withoutPages = stagesWithoutPages(matrix);
  if (withoutPages.length) matrix.stagesWithoutPages = withoutPages;
  if (out) {
    await fs.mkdir(out, { recursive: true });
    await fs.writeFile(path.join(out, 'matrix.json'), JSON.stringify(matrix, null, 2));
    await fs.writeFile(path.join(out, 'matrix.md'), formatMatrix(matrix));
  }
  return matrix;
}

const routeOwnerLabel = (owner) => `${owner.kind} '${owner.name}' (${owner.url})`;

function addImportProblems(portal, problems) {
  for (const error of portal.errors)
    problems.push({ portal: portal.id, stage: error.stage, problem: `stage failed: ${error.message}` });
  for (const item of portal.import?.comparison?.unexplained ?? []) {
    const difference = item.unexplained > 0 ? `${item.unexplained} missing` : `${-item.unexplained} extra`;
    problems.push({
      portal: portal.id,
      stage: 'import',
      problem: `${item.kind}: export ${item.expected}, imported ${item.imported} (${difference}, unexplained)`,
    });
  }
  for (const item of portal.import?.routes?.collisions ?? [])
    if (item.distinctRecords > 1 && !item.resolved)
      problems.push({
        portal: portal.id,
        stage: 'import',
        problem: `route ${item.route} is claimed by ${item.owners.map(routeOwnerLabel).join(' and ')}`,
      });
  for (const item of portal.import?.routes?.malformed ?? [])
    problems.push({
      portal: portal.id,
      stage: 'import',
      problem: `${item.kind} '${item.name}' has the malformed URL ${item.url}`,
    });
}

function addRunProblems(portal, stage, runs, problems) {
  for (const run of runs) {
    for (const failure of run.failures ?? []) {
      const reason = failure.failure ?? `HTTP ${failure.status}`;
      problems.push({ portal: portal.id, stage, problem: `${run.persona}: ${failure.url} ${reason}` });
    }
    for (const injected of run.injectedNonDocuments ?? [])
      problems.push({
        portal: portal.id,
        stage,
        problem: `${run.persona}: local runtime injected into non-document ${injected.url}`,
      });
    for (const invalid of run.invalidJsonResponses ?? [])
      problems.push({
        portal: portal.id,
        stage,
        problem: `${run.persona}: ${invalid.url} sends JSON that does not parse: ${invalid.error}`,
      });
  }
}

function addPortalProblems(portal, problems) {
  addImportProblems(portal, problems);
  addRunProblems(portal, 'sweep', portal.sweep?.runs ?? [], problems);
  addRunProblems(portal, 'scaffold', portal.scaffold?.runs ?? [], problems);
  if (portal.scaffold?.runtimeError)
    problems.push({
      portal: portal.id,
      stage: 'scaffold',
      problem: `runtime on scaffolded state: ${portal.scaffold.runtimeError}`,
    });
}

/**
 * The page sweeps that selected no page in any portal, so they checked nothing. A sweep that failed in a portal is a
 * problem of its own and is not judged here.
 */
function stagesWithoutPages(matrix) {
  return ['sweep', 'scaffold'].filter((stage) => {
    if (!matrix.stages.includes(stage) || matrix.portals.some((portal) => portal[stage]?.error)) return false;
    const runs = matrix.portals.flatMap((portal) => portal[stage]?.runs ?? []);
    return runs.length > 0 && runs.every((run) => !run.pages);
  });
}

/** Problems that fail --strict. */
export function matrixProblems(matrix) {
  const problems = [];
  for (const portal of matrix.portals) addPortalProblems(portal, problems);
  for (const item of matrix.serve?.checks ?? [])
    if (!item.passed) {
      const detail = item.detail ? ` (${item.detail})` : '';
      problems.push({
        portal: 'project',
        stage: 'serve',
        problem: `${item.name}${detail}`,
      });
    }
  if (matrix.serve?.error) problems.push({ portal: 'project', stage: 'serve', problem: matrix.serve.error });
  return problems;
}

// ---- Markdown
const cell = (value) =>
  value === undefined || value === null || value === ''
    ? '–'
    : String(value)
        // Markdown text (terminal and matrix.md): a Markdown backslash escape, readable as plain text, not an HTML entity.
        .replace(/[&<>\\|`[\]]/g, (char) => `\\${char}`)
        .replace(/\r?\n/g, ' ');
const statuses = (byStatus) =>
  byStatus && Object.keys(byStatus).length
    ? Object.entries(byStatus)
        .sort(([a], [b]) => Number(a) - Number(b))
        .map(([status, count]) => `${status}×${count}`)
        .join(' ')
    : '–';
const pairs = (object) =>
  object && Object.keys(object).length
    ? Object.entries(object)
        .map(([key, value]) => `${key} ${value}`)
        .join(', ')
    : '–';
const seconds = (ms) => (Number.isFinite(ms) ? `${(ms / 1000).toFixed(1)} s` : '–');
const bytes = (value) => {
  if (!Number.isFinite(value)) return '–';
  if (value >= 1048576) return `${(value / 1048576).toFixed(1)} MB`;
  return `${(value / 1024).toFixed(0)} KB`;
};
const collisionStatus = (item) => {
  if (item.resolved) return ` ✓ (${item.resolved.rule}: ${item.resolved.served})`;
  return item.distinctRecords > 1 ? ' ⚠' : ' (same ID)';
};

function table(header, rows) {
  return [
    `| ${header.map((value) => (value ? cell(value) : ' ')).join(' | ')} |`,
    `| ${header.map(() => '---').join(' | ')} |`,
    ...rows.map((row) => `| ${row.map(cell).join(' | ')} |`),
  ].join('\n');
}

const collisionSuffix = (item) => {
  if (item.resolved) return `; the runtime serves ${item.resolved.served} (${item.resolved.rule}, URL_CLAIMED_TWICE)`;
  if (item.distinctRecords > 1) return '';
  return ' (one record ID exported twice)';
};

function appendRunFindings(portal, run, findings) {
  for (const page of run.liquidErrorPages ?? [])
    findings.push(`- **${portal.id}** ${run.persona}: ${page.url} — ${page.messages.join(' | ')}`);
  for (const failure of run.failures ?? []) {
    const reason = failure.failure ?? `HTTP ${failure.status}`;
    findings.push(`- **${portal.id}** ${run.persona}: ${failure.url} — ${reason}`);
  }
}

/* NOSONAR */ function appendPortalFindings(portal, findings) {
  for (const row of portal.import?.comparison?.rows ?? [])
    if (row.unexplained !== 0) {
      const note = row.note ? ` (${row.note})` : '';
      findings.push(
        `- **${portal.id}** import: ${row.label} — export ${row.expected}, imported ${row.imported}${note}`,
      );
    }
  for (const item of portal.import?.comparison?.unrecognizedComponentTypes ?? []) {
    const documented = item.documented ? ` (${item.documented})` : '';
    findings.push(
      `- **${portal.id}** import: ${item.records} record(s) of ${item.kind}${documented} are not recognised by the importer`,
    );
  }
  for (const item of portal.import?.routes?.collisions ?? [])
    findings.push(
      `- **${portal.id}** routing: ${item.route} is claimed by ${item.owners.map(routeOwnerLabel).join(' and ')}${collisionSuffix(item)}`,
    );
  for (const item of portal.import?.routes?.malformed ?? [])
    findings.push(`- **${portal.id}** routing: ${item.kind} '${item.name}' has the malformed URL ${item.url}`);
  for (const item of portal.import?.comparison?.notes ?? [])
    findings.push(`- **${portal.id}** import note: ${item.count} ${item.kind} record(s) ${item.reason}`);
  for (const item of portal.import?.comparison?.limitations ?? [])
    findings.push(`- **${portal.id}** import limitation: ${item.count} ${item.kind} record(s) ${item.reason}`);
  for (const item of portal.liquid?.missingIncludes ?? [])
    findings.push(`- **${portal.id}** Liquid: include '${item.name}' is ${item.classification.replaceAll('-', ' ')}`);
  for (const item of portal.liquid?.syntaxErrors ?? [])
    findings.push(`- **${portal.id}** Liquid syntax error in ${item.source}: ${item.message}`);
  for (const run of [...(portal.sweep?.runs ?? []), ...(portal.scaffold?.runs ?? [])])
    appendRunFindings(portal, run, findings);
  for (const error of portal.errors) findings.push(`- **${portal.id}** ${error.stage} stage failed: ${error.message}`);
}

function appendMatrixFindings(matrix, portals, lines) {
  const findings = [];
  for (const stage of matrix.stagesWithoutPages ?? [])
    findings.push(`- **every portal** ${stage}: no page was selected, so no page was checked`);
  for (const portal of portals) appendPortalFindings(portal, findings);
  for (const item of matrix.serve?.checks ?? [])
    if (!item.passed) {
      const detail = item.detail ? ` (${item.detail})` : '';
      findings.push(`- **project** serve: ${item.name} failed${detail}`);
    }
  lines.push(findings.length ? findings.join('\n') : 'None.', '');
}

/** Markdown summary: one column per portal, then findings. */
/* NOSONAR: single-pass routine, splitting it would change shared state */ export function formatMatrix(matrix) {
  const portals = matrix.portals;
  const ids = portals.map((portal) => portal.id);
  const lines = [];
  const add = (...text) => lines.push(...text);
  const metric = (label, get) => [
    label,
    ...portals.map((portal) => {
      try {
        return get(portal);
      } catch {
        return '–';
      }
    }),
  ];
  // Rows of one stage: a failed or skipped stage shows as such instead of partial values.
  const stageMetric = (stage) => (label, get) =>
    metric(label, (portal) => {
      if (!portal[stage]) return '–';
      if (portal[stage].error) return `error: ${portal[stage].error}`;
      return get(portal);
    });
  add(`# Portal matrix`, '');
  add(`Generated ${matrix.generatedAt} on ${matrix.platform} (Node ${matrix.node}) in ${seconds(matrix.durationMs)}.`);
  add(
    matrix.input.project
      ? `Project: \`${matrix.input.project}\` (version ${matrix.input.version}, solution order ${matrix.input.solutionOrder}).`
      : `Catalogue sites: ${matrix.input.sites.join(', ')}.`,
  );
  const scaffoldNote = matrix.scaffoldPersonas ? `; scaffold personas: ${matrix.scaffoldPersonas.join(', ')}` : '';
  const limitNote = matrix.sweepScope.limit ? `, limit ${matrix.sweepScope.limit}` : '';
  const pathNote = matrix.sweepScope.pathPrefix ? `, path ${matrix.sweepScope.pathPrefix}` : '';
  add(
    `Stages: ${matrix.stages.join(', ')}; fresh-state personas: ${matrix.personas.join(', ')}${scaffoldNote}; sweep state: ${matrix.sweepScope.state}${limitNote}${pathNote}.`,
    '',
  );
  add(
    table(
      ['', ...ids],
      [
        metric('format', (p) => p.import?.format ?? p.runtime?.status?.format),
        metric('website', (p) => p.import?.website?.name ?? p.runtime?.status?.site),
        metric('source', (p) => p.sourceDir),
        metric('reference origin', (p) => p.origin),
        metric('solution layers', (p) => {
          if (p.bootstrap?.layers != null)
            return `${p.bootstrap.layers} (${p.bootstrap.layerOrder}; ${p.bootstrap.firstLayer} … ${p.bootstrap.lastLayer})`;
          return p.solutionRoots.length ? `${p.solutionRoots.length} root(s)` : 'none';
        }),
      ],
    ),
    '',
  );
  if (matrix.stages.includes('import')) {
    add('## Import (raw export census vs imported model)', '');
    const kinds = [
      ...new Set(portals.flatMap((portal) => (portal.import?.comparison?.rows ?? []).map((row) => row.kind))),
    ];
    add(
      table(
        ['kind (imported/export)', ...ids],
        [
          ...kinds.map((kind) => [
            kind,
            ...portals.map((portal) => {
              const row = portal.import?.comparison?.rows.find((item) => item.kind === kind);
              if (!row) return '–';
              let flag = '';
              if (row.unexplained !== 0) flag = ' ⚠';
              else if (row.difference) flag = ' ✓';
              return `${row.imported}/${row.expected}${flag}`;
            }),
          ]),
          stageMetric('import')(
            'not modelled',
            (p) =>
              (p.import?.comparison?.notModelled ?? [])
                .map((item) => `${item.kind} ${item.active}/${item.total}`)
                .join(', ') || 'none',
          ),
          stageMetric('import')(
            'unrecognized component types',
            (p) =>
              (p.import?.comparison?.unrecognizedComponentTypes ?? [])
                .map((item) => {
                  const documented = item.documented ? ` (${item.documented})` : '';
                  return `${item.kind}${documented} ×${item.records}`;
                })
                .join(', ') || 'none',
          ),
          stageMetric('import')('route collisions / malformed URLs', (p) => {
            const collisions =
              (p.import.routes?.collisions ?? [])
                .map((item) => `${item.route} ×${item.owners.length}${collisionStatus(item)}`)
                .join(', ') || 'none';
            const malformed = (p.import.routes?.malformed ?? []).map((item) => item.url).join(', ') || 'none';
            return `${collisions} / ${malformed}`;
          }),
          stageMetric('import')('import diagnostics', (p) => pairs(p.import?.diagnostics)),
          stageMetric('import')(
            'census / import time',
            (p) => `${p.import?.censusMs ?? '–'} / ${p.import?.importMs ?? '–'} ms`,
          ),
        ],
      ),
      '',
    );
    add(
      '`imported/export`: active export records (all records for publishing states and redirects, distinct names for settings and link sets). ✓ = difference fully explained by diagnostics; ⚠ = unexplained difference.',
      '',
    );
  }
  if (matrix.stages.includes('bootstrap')) {
    add('## Bootstrap', '');
    add(
      table(
        ['', ...ids],
        [
          stageMetric('bootstrap')('tables (complete)', (p) => `${p.bootstrap.tables} (${p.bootstrap.completeTables})`),
          stageMetric('bootstrap')(
            'portal tables / without definition',
            (p) => `${p.bootstrap.portalTables} / ${p.bootstrap.portalTablesWithoutDefinition.length}`,
          ),
          stageMetric('bootstrap')('portal tables defined by (root/solution)', (p) =>
            Object.entries(p.bootstrap.portalTableSources ?? {})
              .sort(([, a], [, b]) => b - a)
              .map(([source, count]) => `${source} ${count}`)
              .join(', '),
          ),
          stageMetric('bootstrap')(
            'tables without definition',
            (p) => p.bootstrap.portalTablesWithoutDefinition.join(', ') || 'none',
          ),
          stageMetric('bootstrap')(
            '/_api oracle',
            (p) =>
              pairs(p.bootstrap.apiOracle) +
              (p.bootstrap.apiUnresolved.length ? ` (unresolved: ${p.bootstrap.apiUnresolved.join(', ')})` : ''),
          ),
          stageMetric('bootstrap')(
            'portal lookups resolved',
            (p) => `${p.bootstrap.lookups.resolved}/${p.bootstrap.lookups.total}`,
          ),
          stageMetric('bootstrap')(
            'forms / lists / advanced forms resolved',
            (p) => `${p.bootstrap.formsResolved} / ${p.bootstrap.listsResolved} / ${p.bootstrap.advancedFormsResolved}`,
          ),
          stageMetric('bootstrap')(
            'form tab fallbacks / ambiguous form names',
            (p) =>
              `${p.bootstrap.diagnostics.SYSTEMFORM_TAB_FALLBACK ?? 0} / ${p.bootstrap.diagnostics.SYSTEMFORM_NAME_AMBIGUOUS ?? 0}`,
          ),
          stageMetric('bootstrap')(
            'permissions enabled (exported)',
            (p) => `${p.bootstrap.permissionsExported.enabled}/${p.bootstrap.permissionsExported.total}`,
          ),
          stageMetric('bootstrap')('disabled by code', (p) => pairs(p.bootstrap.permissionsExported.disabledByCode)),
          stageMetric('bootstrap')(
            'web roles (Authenticated Users flag)',
            (p) => `${p.bootstrap.webRoles} (${p.bootstrap.authenticatedUsersRoles.join(', ') || 'none'})`,
          ),
          stageMetric('bootstrap')('page rules', (p) => p.bootstrap.pageRules),
          stageMetric('bootstrap')('publishing states', (p) => p.bootstrap.publishingStates.join(', ')),
          stageMetric('bootstrap')('website languages', (p) => p.bootstrap.websiteLanguages.join(', ') || 'none'),
          stageMetric('bootstrap')(
            'redirects / URL history / shortcuts',
            (p) => `${p.bootstrap.redirects} / ${p.bootstrap.urlHistory} / ${p.bootstrap.shortcuts}`,
          ),
          stageMetric('bootstrap')(
            'environment variables (with values)',
            (p) => `${p.bootstrap.environmentVariables} (${p.bootstrap.environmentVariablesWithValues})`,
          ),
          stageMetric('bootstrap')(
            'Web API tables (complete metadata)',
            (p) => `${p.bootstrap.webApiTables} (${p.bootstrap.webApiTablesComplete})`,
          ),
          stageMetric('bootstrap')('bootstrap diagnostics', (p) => pairs(p.bootstrap.diagnostics)),
          stageMetric('bootstrap')(
            'timings',
            (p) =>
              `portal ${p.bootstrap.timings.portalMs} ms, solutions ${p.bootstrap.timings.solutionsMs} ms (cache ${p.bootstrap.timings.cache?.hits ?? 0}/${(p.bootstrap.timings.cache?.hits ?? 0) + (p.bootstrap.timings.cache?.misses ?? 0)}), model ${p.bootstrap.timings.modelMs} ms`,
          ),
        ],
      ),
      '',
    );
  }
  if (matrix.stages.includes('liquid')) {
    add('## Liquid inventory', '');
    add(
      table(
        ['', ...ids],
        [
          stageMetric('liquid')('Liquid sources', (p) => p.liquid.sources),
          stageMetric('liquid')(
            'tags (unsupported/unknown)',
            (p) =>
              `${p.liquid.tags.distinct} distinct, ${p.liquid.tags.uses} uses (${p.liquid.tags.unsupported}/${p.liquid.tags.unknown})`,
          ),
          stageMetric('liquid')(
            'filters (unsupported/unknown)',
            (p) =>
              `${p.liquid.filters.distinct} distinct, ${p.liquid.filters.uses} uses (${p.liquid.filters.unsupported}/${p.liquid.filters.unknown})`,
          ),
          stageMetric('liquid')('unsupported constructs', (p) =>
            p.liquid.unsupported.length
              ? p.liquid.unsupported.map((item) => `${item.kind} ${item.name} ×${item.uses}`).join(', ')
              : '0',
          ),
          stageMetric('liquid')('authored syntax errors', (p) => p.liquid.syntaxErrors.length),
          stageMetric('liquid')('missing includes', (p) =>
            p.liquid.missingIncludes.length
              ? p.liquid.missingIncludes.map((item) => `${item.name} (${item.classification})`).join(', ')
              : '0',
          ),
          stageMetric('liquid')('unknown filters', (p) => p.liquid.unknownFilters.join(', ') || 'none'),
          stageMetric('liquid')('undefined roots', (p) => p.liquid.objects.undefined),
        ],
      ),
      '',
    );
  }
  if (matrix.stages.includes('webapi')) {
    add('## Web API and FetchXML inventory', '');
    add(
      table(
        ['', ...ids],
        [
          stageMetric('webapi')(
            '/_api expressions / entity sets',
            (p) => `${p.webapi.requestExpressions} / ${p.webapi.entitySets}`,
          ),
          stageMetric('webapi')(
            'FetchXML blocks (parsed)',
            (p) => `${p.webapi.fetchXml.analysed} (${p.webapi.fetchXml.parsed})`,
          ),
          stageMetric('webapi')('enabled tables', (p) => p.webapi.settings.enabledTables),
          stageMetric('webapi')('unsupported features', (p) =>
            p.webapi.unsupported.length
              ? p.webapi.unsupported.map((item) => `${item.feature} ×${item.uses}`).join(', ')
              : '0',
          ),
          stageMetric('webapi')(
            'static syntax failures / dynamic-only',
            (p) => `${p.webapi.staticSyntaxFailures.length} / ${p.webapi.dynamicOnlyFailures}`,
          ),
          stageMetric('webapi')('unknown entity sets', (p) => (p.webapi.unknownEntitySets ?? []).join(', ') || 'none'),
          stageMetric('webapi')('wildcard Webapi fields', (p) => (p.webapi.settings.wildcardFields ?? []).length),
        ],
      ),
      '',
    );
  }
  if (matrix.stages.includes('sweep')) {
    add('## Render sweeps', '');
    const runsOf = (portal) => portal.sweep?.runs ?? [];
    const personas = [...new Set(portals.flatMap((portal) => runsOf(portal).map((run) => run.persona)))];
    const rows = [];
    for (const persona of personas) {
      const run = (portal) => runsOf(portal).find((item) => item.persona === persona);
      rows.push(
        metric(`${persona}: requests`, (p) => {
          const item = run(p);
          if (item?.error) return `error: ${item.error}`;
          return item ? `${item.requests} (${item.pages} pages)` : '–';
        }),
        metric(`${persona}: status codes`, (p) => statuses(run(p)?.byStatus)),
        metric(`${persona}: Liquid error pages`, (p) => (run(p) ? (run(p).liquidErrorPages?.length ?? '–') : '–')),
        metric(`${persona}: Liquid diagnostics`, (p) => pairs(run(p)?.liquidDiagnosticCounts)),
        metric(`${persona}: 5xx / failures / injected`, (p) =>
          run(p) ? `${run(p).failures?.length ?? 0} / ${run(p).injectedNonDocuments?.length ?? 0}` : '–',
        ),
        metric(`${persona}: identity`, (p) => {
          const item = run(p);
          if (!item) return '–';
          return (
            item.note ??
            (item.identity?.authenticated ? `contact, ${item.identity.roles?.length ?? 0} role(s)` : 'anonymous')
          );
        }),
        metric(`${persona}: duration`, (p) => seconds(run(p)?.durationMs)),
      );
    }
    add(table(['', ...ids], rows), '');
  }
  if (matrix.stages.includes('scaffold')) {
    add(
      `## Scaffold data (\`data scaffold --profile ${matrix.scaffoldProfile ?? 'smoke'}\`) and data-backed sweeps`,
      '',
    );
    const scaffoldMetric = stageMetric('scaffold');
    const rows = [
      scaffoldMetric(
        'referenced tables / generated tables',
        (p) => `${p.scaffold.referencedTables} / ${p.scaffold.generatedTables}`,
      ),
      scaffoldMetric(
        'rows / personas / memberships',
        (p) => `${p.scaffold.rows} / ${p.scaffold.personas} / ${p.scaffold.memberships}`,
      ),
      scaffoldMetric('referenced without metadata', (p) => p.scaffold.referencedWithoutMetadata.join(', ') || 'none'),
      scaffoldMetric('link tables without a stated key', (p) => p.scaffold.linkTablesWithoutKey.join(', ') || 'none'),
      scaffoldMetric('unresolved required lookups', (p) => (p.scaffold.unresolvedRequiredLookups ?? []).length),
      scaffoldMetric(
        'scaffold time / state size',
        (p) => `${seconds(p.scaffold.scaffoldMs)} / ${bytes(p.scaffold.stateBytes)}`,
      ),
      scaffoldMetric('coverage contact roles', (p) =>
        p.scaffold.coverage?.contactId ? p.scaffold.coverage.roles.length : (p.scaffold.coverage?.note ?? '–'),
      ),
      scaffoldMetric('runtime start on scaffolded state', (p) =>
        p.scaffold.runtimeError ? `error: ${p.scaffold.runtimeError}` : seconds(p.scaffold.startMs),
      ),
      scaffoldMetric(
        'Web API reads, anonymous',
        (p) =>
          `${statuses(p.scaffold.webApiProbe?.byStatus)}; rows in ${(p.scaffold.webApiProbe?.results ?? []).filter((r) => r.rows > 0).length}`,
      ),
      scaffoldMetric('Web API reads, coverage contact', (p) =>
        p.scaffold.webApiProbeCoverage
          ? `${statuses(p.scaffold.webApiProbeCoverage.byStatus)}; rows in ${p.scaffold.webApiProbeCoverage.results.filter((r) => r.rows > 0).length}`
          : '–',
      ),
    ];
    const personas = [...new Set(portals.flatMap((portal) => (portal.scaffold?.runs ?? []).map((run) => run.persona)))];
    for (const persona of personas) {
      const run = (p) => (p.scaffold?.runs ?? []).find((item) => item.persona === persona);
      const group = (p, key) =>
        run(p)?.components?.[key]?.requests
          ? `${run(p).components[key].requests}: ${statuses(run(p).components[key].byStatus)}`
          : '0';
      rows.push(
        metric(`${persona}: requests / status codes`, (p) =>
          run(p) ? `${run(p).requests}: ${statuses(run(p).byStatus)}` : '–',
        ),
        metric(`${persona}: identity`, (p) => {
          const item = run(p);
          if (!item) return '–';
          return (
            item.note ??
            (item.identity?.authenticated ? `contact, ${item.identity.roles?.length ?? 0} role(s)` : 'anonymous')
          );
        }),
        metric(`${persona}: record (?id=) requests`, (p) => (run(p) ? group(p, 'recordRequests') : '–')),
        metric(`${persona}: basic / advanced form pages`, (p) =>
          run(p) ? `${group(p, 'basicFormPages')} | ${group(p, 'advancedFormPages')}` : '–',
        ),
        metric(`${persona}: list pages`, (p) => (run(p) ? group(p, 'listPages') : '–')),
        metric(`${persona}: component diagnostics`, (p) => pairs(run(p)?.components?.componentDiagnostics)),
        metric(`${persona}: Liquid error pages / 5xx`, (p) =>
          run(p) ? `${run(p).liquidErrorPages.length} / ${run(p).failures.length}` : '–',
        ),
      );
    }
    add(table(['', ...ids], rows), '');
  }
  if (matrix.stages.includes('runtime')) {
    add('## Runtime start, state and data binding', '');
    add(
      table(
        ['', ...ids],
        [
          stageMetric('runtime')('cold start (fresh state, no parse cache)', (p) => seconds(p.runtime.coldStartMs)),
          stageMetric('runtime')('of which solutions', (p) => seconds(p.runtime.bootstrapTimings?.solutionsMs)),
          stageMetric('runtime')('warm restart (state + cache)', (p) => seconds(p.runtime.warmStartMs)),
          stageMetric('runtime')(
            'state file after start / after run',
            (p) => `${bytes(p.runtime.stateBytesAfterStart)} / ${bytes(p.runtime.stateBytesAfterRun)}`,
          ),
          stageMetric('runtime')(
            'pages / runtime diagnostics',
            (p) => `${p.runtime.status?.pageCount} / ${p.runtime.status?.diagnostics}`,
          ),
          stageMetric('runtime')('admin / home', (p) => `${p.runtime.admin} / ${p.runtime.home}`),
          stageMetric('runtime')('Web API probe, anonymous', (p) =>
            p.runtime.webApiProbe?.error
              ? `error: ${p.runtime.webApiProbe.error}`
              : `${p.runtime.webApiProbe?.tables} tables: ${statuses(p.runtime.webApiProbe?.byStatus)}`,
          ),
          stageMetric('runtime')('Web API probe, all-roles session', (p) => {
            const probe = p.runtime.webApiProbeAllRoles;
            if (!probe) return '–';
            if (probe.error) return `error: ${probe.error}`;
            return `${probe.tables} tables: ${statuses(probe.byStatus)}`;
          }),
        ],
      ),
      '',
    );
  }
  if (matrix.serve) {
    add('## Multi-portal serve (`cli.mjs serve --project`)', '');
    const warmNote = matrix.serve.warmStartMs
      ? `, warm (same state directory) in ${seconds(matrix.serve.warmStartMs)}`
      : '';
    const errorNote = matrix.serve.error ? ` Error: ${matrix.serve.error}` : '';
    add(
      `Started cold in ${seconds(matrix.serve.startMs)}${warmNote}; stopped ${matrix.serve.stop?.graceful ? 'gracefully' : 'forcibly'} in ${seconds(matrix.serve.stop?.ms)}.${errorNote}`,
      '',
    );
    add(
      table(
        ['portal', 'url', 'site', 'pages', 'state', 'admin', 'home'],
        (matrix.serve.portals ?? []).map((entry) => [
          entry.id,
          entry.url,
          entry.site,
          entry.pageCount,
          `${entry.stateFile} (${bytes(entry.stateBytes)})`,
          entry.admin,
          entry.home,
        ]),
      ),
      '',
    );
    add(
      table(
        ['check', 'result'],
        matrix.serve.checks.map((item) => {
          const detail = item.detail ? ` (${item.detail})` : '';
          return [item.name, `${item.passed ? 'pass' : 'FAIL'}${detail}`];
        }),
      ),
      '',
    );
  }
  add('## Findings', '');
  appendMatrixFindings(matrix, portals, lines);
  add('## What this proves', '');
  add(
    'Offline facts about local sources and the local runtime only: what the importer and bootstrap derive, which constructs the Liquid and Web API implementations lack, which pages, forms and lists render, redirect or fail for synthetic personas over empty, scaffolded or preset data, how long runtimes take to start and whether project portals stay isolated. It does not prove parity with an environment, which layer is deployed, real data access, client-side behaviour after page load or behaviour that depends on records the scaffold does not generate.',
    '',
  );
  return lines.join('\n');
}

// ---- CLI
export function parseArgs(argv) {
  const args = parseToolArgs('portal-matrix', argv);
  const list = (value) =>
    value
      ?.split(',')
      .map((item) => item.trim())
      .filter(Boolean);
  const assignments = (values, flag) =>
    Object.fromEntries(
      (values ?? []).map((value) => {
        const separator = value.indexOf('=');
        if (separator < 1 || separator === value.length - 1)
          throw new Error(`${flag} takes ${flag === '--env' ? 'SITE=ENV' : 'PORTAL=NAME'}`);
        return [value.slice(0, separator), value.slice(separator + 1)];
      }),
    );
  const options = {
    ...args,
    portals: (args.portal ?? []).flatMap(list),
    presets: assignments(args.preset, '--preset'),
    env: assignments(args.env, '--env'),
    sites: list(args.sites),
    only: list(args.only),
    skip: list(args.skip),
    personas: list(args.personas),
    scaffoldPersonas: list(args['scaffold-personas']),
    scaffoldProfile: args['scaffold-profile'],
    pathPrefix: args.path,
    useState: args['use-state'] ?? false,
    json: args.json ?? false,
    strict: args.strict ?? false,
  };
  if (args.limit != null) {
    options.limit = Number(args.limit);
    if (!/^\d+$/.test(args.limit) || !Number.isSafeInteger(options.limit) || options.limit < 1)
      throw new Error('--limit must be a positive integer');
  }
  if (options.config && !options.project && !options.samples && !options.sites) {
    // --config alone selects every site in that catalogue.
    options.catalogueSites = true;
  }
  if ([options.project, options.sites, options.samples].filter(Boolean).length > 1)
    throw new Error('Use one of --project, --sites or --samples.');
  if (options.portals.length && !options.project && !options.samples)
    throw new Error('--portal selects portals of --project or samples of --samples.');
  return options;
}

async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  // Input files are checked after the option conflicts parseArgs reports (parseArgs stays a pure option parser).
  if (!options.help) assertToolPaths('portal-matrix', options);
  if (options.help) {
    console.log(mirageToolHelp('portal-matrix').trimEnd());
    return 0;
  }
  if (!options.project && !options.sites && !options.samples && !options.config)
    throw new Error(mirageToolUsage('portal-matrix'));
  options.out ??= path.join(
    options.config || options.project ? path.dirname(path.resolve(options.config ?? options.project)) : process.cwd(),
    '.paqvilo',
    'portal-matrix',
    new Date().toISOString().replace(/[:.]/g, '-'),
  );
  assertProjectOutput(options.out);
  const matrix = await portalMatrix(options);
  const withoutPages = matrix.stagesWithoutPages ?? [];
  const exitCode = matrixExitCode(matrix, options);
  console.log(
    options.json
      ? JSON.stringify(reportResult(matrix, exitCode === 0), null, 2)
      : printableText(`${formatMatrix(matrix)}\nWritten: ${path.join(path.resolve(options.out), 'matrix.md')}`),
  );
  if (matrix.problems.length)
    console.error(
      `[portal-matrix] ${matrix.problems.length} problem(s), listed under Findings and in problems` +
        `${options.strict ? '' : ' (--strict exits 1 on them)'}:\n` +
        matrix.problems.map((item) => printable(`  ${item.portal} ${item.stage}: ${item.problem}`)).join('\n'),
    );
  if (withoutPages.length)
    console.error(
      `portal-matrix${options.strict ? ' --strict' : ''} selected no page in ${withoutPages.join(' and ')}: ` +
        'check --path, --limit and the site or source.',
    );
  return exitCode;
}

/** With --strict 2 when a page sweep selected no page and 1 on problems, as render-sweep does; else 0. */
function matrixExitCode(matrix, options) {
  if (!options.strict) return 0;
  if (matrix.stagesWithoutPages?.length) return 2;
  return matrix.problems.length ? 1 : 0;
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
