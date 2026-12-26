import { throwIfAborted } from './start-signal.mjs';
import { standardTableDef } from './dataverse-standard.mjs';
import { stripTrailingCharacter } from './text-scanning.mjs';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { materializeRecordSource, projectRecordSource, recordSourceOf } from './record-sources.mjs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { solutionRootKind } from '../solution-root-path.mjs';
import {
  solutionContentFingerprint,
  solutionLayerFiles,
  solutionSideFileHashes,
} from './solution-content-fingerprint.mjs';
import {
  inflateSolutionZipMember,
  SCAN_ARCHIVE_BYTES,
  validateSolutionZipDirectory,
} from './dataverse-solution-assets.mjs';
import { metadataNumeric } from './exact-numeric.mjs';
import {
  parseSolutionXml,
  descendants,
  child,
  childText,
  descriptionsOf,
  labelsOf,
  pickLabel,
  serializeXml,
} from './solution-xml.mjs';
import { classifyYamlPath, yamlNode, yamlEntityNode, yamlComponentNode, YAML_ROOTS } from './solution-yaml.mjs';
import { parseAnalysisLimits } from '../../lense/analysis/limits.mjs';
import { EncodingError, savedText, stripByteOrderMark } from '../../lense/local-file.mjs';
import { SolutionFileCache, fileStamp, mapLimit } from './solution-cache.mjs';
import { parsePluginDocument } from './exported-plugins.mjs';
import { hasStepConstructorSettings, copyStepConstructorSettings } from './plugin-constructor-configuration.mjs';
import { DataError } from './data-error.mjs';
import { parseAppDefinitions, embeddedAppComponents, parseDashboards } from './model-driven/solution.mjs';
import { solutionDocumentComponents } from './dataverse-solution-components.mjs';
import { processesIn, processesOf } from './solution-process-files.mjs';
import { managedMark } from './solution-managed-source.mjs';
import YAML from 'yaml';
import { parseSolutionFormulaDocument, solutionFormulaResolver } from './solution-formulas.mjs';
import {
  INVENTORY_TREE_DIRS,
  CANVAS_MSAPP_LIMIT,
  TEXT_LIMIT,
  classifyInventoryPath,
  inventoryFacts,
  inventoryEntry,
  missingDependencies,
  connectionReferenceFacts,
  mergeInventory,
  mergeCanvasLayers,
  inventoryCode,
  inventoryNote,
  canvasMsappRecord,
  inventoryRecord,
  COMPONENT_BY_TYPE,
  securityDefinitions,
} from './solution-inventory.mjs';
import {
  standardTable,
  standardOptionSet,
  standardRelationships,
  customIntersectSetName,
  pluralizeEntitySetName,
  IMPLICIT_SYSTEM_COLUMNS,
  STANDARD_LOOKUP_TARGETS,
} from './solution-standard.mjs';

/** Bump when parsed facts change shape so cached results are never reused. */
export const SCHEMA_PARSER_ID = 'schema@36';
// Cache JSON and shared structuredClone results deliberately contain no
// constructor text. Rehydrate just that execution input from the local source;
// public facts and their cached metadata remain unchanged.
const needsPluginConstructorSettings = (facts) =>
  facts?.plugins?.steps?.some((step) => !hasStepConstructorSettings(step));
const restorePluginConstructorSettings = (facts, text) => {
  const parsed = new Map(parsePluginDocument(text).steps.map((step) => [step.id, step]));
  for (const step of facts.plugins.steps) {
    const source = parsed.get(step.id);
    if (!source) throw new Error('Cached plug-in registration no longer matches its source.');
    copyStepConstructorSettings(source, step);
  }
};
const readPluginConstructorSource = async (file, expectedHash) => {
  const bytes = await fs.readFile(file);
  if (createHash('sha256').update(bytes).digest('hex') !== expectedHash)
    throw new DataError(
      'Solution source changed while restoring private plug-in constructor configuration.',
      409,
      'LocalPluginSourceChanged',
    );
  return bytes;
};
const IO_CONCURRENCY = 24;
// Listing a folder and a stat hold no file open between turns. Many at once need few turns of a runtime that also answers
// requests while it reloads.
const LOOKUP_CONCURRENCY = 1024;
const XML_LIMIT = 128 * 1024 * 1024;
const SKIP_DIRS = new Set(['.git', 'node_modules', 'bin', 'obj', '.paqvilo']);
// Directories of an unpacked solution tree that carry table metadata.
// Inventory folders (solution-inventory.mjs) are listed, not imported.
export const SOLUTION_TREE_FOLDER_NAMES = Object.freeze([
  'appmodules',
  'appmodulesitemaps',
  'sitemaps',
  'workflows',
  'entities',
  'formulas',
  'entityrelationships',
  'other',
  'optionsets',
  'environmentvariabledefinitions',
  'pluginassemblies',
  'plugintypes',
  'sdkmessageprocessingsteps',
  'sdkmessages',
  'webresources',
  ...INVENTORY_TREE_DIRS,
]);
const TREE_DIRS = new RegExp(`^(?:${SOLUTION_TREE_FOLDER_NAMES.join('|')})$`, 'i');
// Every standard Dataverse table owns these columns; a definition that exports its
// primary key and all of them is a full table export rather than a column patch.
const STANDARD_COLUMNS = ['createdon', 'createdby', 'modifiedon', 'modifiedby', 'statecode', 'statuscode'];

const norm = (value) =>
  String(value ?? '')
    .trim()
    .toLowerCase();
const valid = (name) => /^[a-z]\w*$/i.test(String(name ?? ''));
const bit = (value) => {
  if (value === '1') return true;
  if (value === '0') return false;
  return undefined;
};
// Entity flags written as 1/0 or True/False (HasRelatedNotes).
const flag = (value) => {
  const parsed = bit(value);
  if (parsed !== undefined) return parsed;
  if (/^true$/i.test(value ?? '')) return true;
  if (/^false$/i.test(value ?? '')) return false;
  return undefined;
};
const num = (value) => {
  if (value == null || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
};
const compact = (object) =>
  Object.fromEntries(
    Object.entries(object).filter(([, value]) => value !== undefined && value !== null && value !== ''),
  );
const compare = (a, b) => {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
};
const deepText = (node, name) => childText(node, name) ?? descendants(node, name)[0]?.text.trim();

/** Classify a path inside a solution tree (or loose metadata directory). */
export function classifySolutionPath(relative) {
  const parts = String(relative).replaceAll('\\', '/').split('/');
  const lower = parts.map((part) => part.toLowerCase());
  const file = lower.at(-1),
    parent = lower.at(-2);
  const xml = file.endsWith('.xml');
  const { app, workflow, plugin, form, view } = inspectSolutionPath(parts, lower, file, xml);
  if (app) return { kind: 'app' };
  if (workflow) return { kind: 'workflow' };
  if (plugin) return { kind: 'plugin' };
  return classifyRemainingSolutionPath(parts, lower, file, parent, xml, form, view);
}

function inspectSolutionPath(parts, lower, file, xml) {
  let app = false,
    workflow = false,
    plugin = false,
    form,
    view;
  // Inspect segments once: repeated directory names in an invalid long path
  // cannot cause a suffix regex to retry the entire remaining path.
  for (let index = 0; index < lower.length - 1; index++) {
    const folder = lower[index];
    const descendantXml = xml && (index < lower.length - 2 || file.length > 4);
    if (descendantXml) ({ app, workflow, plugin } = inspectXmlFolder(folder, { app, workflow, plugin }));
    ({ form, view } = inspectEntityFolder(parts, lower, index, folder, file, xml, { form, view }));
  }
  return { app, workflow, plugin, form, view };
}

function inspectXmlFolder(folder, flags) {
  if (folder === 'appmodules' || folder === 'appmodulesitemaps' || folder === 'sitemaps') flags.app = true;
  if (folder === 'workflows') flags.workflow = true;
  if (
    folder === 'pluginassemblies' ||
    folder === 'plugintypes' ||
    folder === 'sdkmessageprocessingsteps' ||
    folder === 'sdkmessages'
  )
    flags.plugin = true;
  return flags;
}

function inspectEntityFolder(parts, lower, index, folder, file, xml, names) {
  if (
    folder === 'entities' &&
    parts[index + 1] &&
    index + 3 < lower.length &&
    xml &&
    (index + 3 < lower.length - 1 || file.length > 4)
  ) {
    if (lower[index + 2] === 'formxml') names.form ??= parts[index + 1];
    if (lower[index + 2] === 'savedqueries') names.view ??= parts[index + 1];
  }
  return names;
}

function classifyRemainingSolutionPath(parts, lower, file, parent, xml, form, view) {
  return (
    classifyMetadataPath(parts, lower, file, parent, xml, form, view) ??
    classifyEnvironmentPath(parts, lower, file) ??
    classifyInventoryPath(parts, lower)
  );
}

function classifyMetadataPath(parts, lower, file, parent, xml, form, view) {
  return (
    classifyEntityMetadataPath(parts, lower, file, parent, xml, form, view) ??
    classifyOtherMetadataPath(parts, file, parent, xml)
  );
}

function classifyEntityMetadataPath(parts, lower, file, parent, xml, form, view) {
  if (parent === 'formulas' && /\.(?:ya?ml|xaml)$/i.test(file) && (parts.length === 2 || lower.at(-4) === 'entities'))
    return { kind: 'formula', formulaFile: parts.at(-1), ...(parts.length > 2 ? { entityDir: parts.at(-3) } : {}) };
  if (lower.at(-3) === 'entities' && parts.at(-2) && file === 'entity.xml')
    return { kind: 'entity', entityDir: parts.at(-2) };
  if (form !== undefined) return { kind: 'form', entityDir: form };
  if (view !== undefined) return { kind: 'view', entityDir: view };
}

function classifyOtherMetadataPath(parts, file, parent, xml) {
  if (parent === 'optionsets' && xml && file.length > 4) return { kind: 'optionset' };
  if ((parent === 'relationships' && xml && file.length > 4) || file === 'relationships.xml')
    return { kind: 'relationships' };
  // SolutionPackager keeps this one part of customizations.xml, every profile included, in a file of its own.
  if (file === 'customizations.xml' || (parent === 'other' && file === 'fieldsecurityprofiles.xml'))
    return { kind: 'customizations' };
  if ((parent === 'other' || parts.length === 1) && file === 'solution.xml') return { kind: 'solution' };
  // An unpacked web resource: its definition next to the file. The file itself is read when its content is asked for.
  if (file.endsWith('.data.xml') && parts.some((part) => part.toLowerCase() === 'webresources'))
    return { kind: 'webresource' };
}

function classifyEnvironmentPath(parts, lower, file) {
  // As `pac solution pack` writes the values of a YAML repository.
  if (lower.at(-4) === 'environmentvariabledefinitions' && /^environmentvariablevalues?\.xml$/.test(file))
    return { kind: 'envvalue', envDir: parts.at(-3) };
  if (lower.at(-3) === 'environmentvariabledefinitions' && parts.at(-2)) {
    if (file === 'environmentvariabledefinition.xml') return { kind: 'envdef', envDir: parts.at(-2) };
    if (
      [
        'environmentvariablevalue.json',
        'environmentvariablevalues.json',
        'environmentvariablevalue.xml',
        'environmentvariablevalues.xml',
      ].includes(file)
    )
      return { kind: 'envvalue', envDir: parts.at(-2) };
  }
  // The YAML source-control format names the values file environment_variable_values.json:
  // https://learn.microsoft.com/power-platform/alm/solution-source-control-yaml-format#component-type-support
  if (file === 'environment_variable_values.json' && lower.length > 1)
    return { kind: 'envvalue', envDir: parts.at(-2) };
}
const SCHEMA_KINDS = new Set([
  'app',
  'form',
  'view',
  'workflow',
  'entity',
  'formula',
  'relationships',
  'customizations',
  'optionset',
  'solution',
  'envdef',
  'envvalue',
  'xml',
  'plugin',
  'webresource',
  'inventory',
]);

async function manifestOf(dir) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  // Sorted, so a case-sensitive file system with two spellings resolves the same one on every listing.
  const other = entries
    .sort((a, b) => compare(a.name, b.name))
    .find((e) => e.isDirectory() && !e.isSymbolicLink() && /^other$/i.test(e.name));
  if (!other) return null;
  try {
    const files = await fs.readdir(path.join(dir, other.name), { withFileTypes: true });
    const solution = files
      .sort((a, b) => compare(a.name, b.name))
      .find((e) => e.isFile() && /^solution\.xml$/i.test(e.name));
    return solution ? path.join(dir, other.name, solution.name) : null;
  } catch {
    return null;
  }
}

/**
 * The YAML source-control format (Dataverse Git integration, `pac solution clone`): `solutions/<name>/solution.yml`
 * below the repository root. Detection follows SolutionPackager's rule:
 * https://learn.microsoft.com/power-platform/alm/solution-source-control-yaml-format#format-auto-detection
 */
async function yamlManifestsOf(dir) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const folder = entries
    .sort((a, b) => compare(a.name, b.name))
    .find((e) => e.isDirectory() && !e.isSymbolicLink() && /^solutions$/i.test(e.name));
  if (!folder) return [];
  const manifests = [];
  let solutions;
  try {
    solutions = await fs.readdir(path.join(dir, folder.name), { withFileTypes: true });
  } catch {
    return [];
  }
  for (const solution of solutions
    .filter((e) => e.isDirectory() && !e.isSymbolicLink())
    .sort((a, b) => compare(a.name, b.name))) {
    let files;
    try {
      files = await fs.readdir(path.join(dir, folder.name, solution.name), { withFileTypes: true });
    } catch {
      continue;
    }
    const manifest = files
      .sort((a, b) => compare(a.name, b.name))
      .find((e) => e.isFile() && /^solution\.ya?ml$/i.test(e.name));
    if (manifest)
      manifests.push({ name: solution.name, file: path.join(dir, folder.name, solution.name, manifest.name) });
  }
  return manifests;
}

// The solution.yml facts with its rootcomponents.yml and missingdependencies.yml, read as one SolutionManifest node by the
// XML↔YAML element rule (solution-yaml.mjs), so root components and missing dependencies feed the same inventory and graph
// rows as Solution.xml. UniqueName falls back to the folder name. An unparsable file is SOLUTION_YAML_INVALID.
async function yamlSolutionFacts(manifest, diagnostics = []) {
  const folder = path.dirname(manifest.file);
  const read = async (name, root) => {
    let text;
    try {
      text = await fs.readFile(path.join(folder, name), 'utf8');
    } catch (error) {
      // The other files are optional; the manifest was listed.
      if (error.code !== 'ENOENT' || name === path.basename(manifest.file))
        diagnostics.push({
          code: 'SOLUTION_YAML_INVALID',
          severity: 'error',
          source: path.join(folder, name),
          message: error.message,
        });
      return null;
    }
    try {
      return yamlNode(text, root);
    } catch (error) {
      diagnostics.push({
        code: 'SOLUTION_YAML_INVALID',
        severity: 'error',
        source: path.join(folder, name),
        message: error.message.split('\n')[0],
      });
      return null;
    }
  };
  const root = await read(path.basename(manifest.file), 'SolutionManifest');
  const document = descendants(root ?? { children: [] }, 'SolutionManifest')[0] ?? root;
  const extra = [
    await read('rootcomponents.yml', 'RootComponents'),
    await read('missingdependencies.yml', 'MissingDependencies'),
  ].filter(Boolean);
  const children = [];
  if (document) {
    if (document.name === 'SolutionManifest') children.push(...document.children);
    else children.push(document);
  }
  const node = {
    name: 'SolutionManifest',
    attrs: {},
    children: [...children, ...extra],
    text: '',
  };
  // The solution names its publisher; publishers/<name>/publisher.yml describes it.
  const named = childText(child(node, 'Publisher'), 'UniqueName');
  const publisher = /^\w+$/.test(named ?? '')
    ? await read(path.join('../../publishers', named, 'publisher.yml'), 'Publisher')
    : null;
  if (publisher?.children.length)
    node.children = [...node.children.filter((item) => item.name !== 'Publisher'), publisher];
  const facts = solutionFacts(node);
  const deep = (name) => descendants(node, name)[0]?.text.trim() || undefined;
  return compact({
    ...facts,
    uniqueName: facts.uniqueName ?? deep('UniqueName') ?? manifest.name,
    version: facts.version ?? deep('Version'),
  });
}

// The component paths a YAML solution's solutioncomponents.yml lists (`- Path: entities/x_item`, or `'@path': /entities/x_item` as
// Dataverse Git integration writes it), lower case, without slashes
// at the ends; empty when the file is absent. A file that cannot be used is an error: without it, the solution would hold
// the components of every other solution in the repository.
async function yamlComponentPaths(manifest) {
  const source = path.join(path.dirname(manifest.file), 'solutioncomponents.yml');
  let document;
  try {
    document = YAML.parse(await fs.readFile(source, 'utf8'), { maxAliasCount: 100 });
    if (!document || typeof document !== 'object') throw new Error('The file holds no list of component paths.');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    const message = error.message.split('\n')[0];
    throw new DataError(`${source} cannot be used: ${message}`, 409, 'SOLUTION_YAML_INVALID', {
      diagnostics: [{ code: 'SOLUTION_YAML_INVALID', severity: 'error', source, message }],
    });
  }
  const paths = [];
  const visit = (value, depth = 0) => {
    if (!value || typeof value !== 'object' || depth > 6) return;
    for (const [key, item] of Object.entries(value)) {
      if (/^@?path$/i.test(key) && typeof item === 'string')
        paths.push(stripTrailingCharacter(item.replaceAll('\\', '/').replace(/^\/+/, ''), '/').toLowerCase());
      else visit(item, depth + 1);
    }
  };
  visit(document);
  return paths.filter(Boolean);
}

/**
 * Whether a YAML solution ({ file }) holds a repository path (lower case, relative to the repository). A list that cannot
 * be used is SOLUTION_YAML_INVALID.
 */
export async function yamlMembership(solution) {
  const paths = await yamlComponentPaths(solution);
  // A listed path names a component folder or a component file without its extension (optionsets/x_status).
  const stem = (relative) => relative.replace(/\.[^./]+$/, '');
  return (relative) =>
    !paths.length ||
    paths.some((entry) => relative === entry || stem(relative) === entry || relative.startsWith(`${entry}/`));
}

// The YAML component documents of one layer as schema documents: one Customizations.xml-shaped <Entity> per table folder and
// one document per option set or relationship file, parsed by parseSchemaDocument; other documents are kept. A YAML file that
// names no component is SOLUTION_YAML_COMPONENT_NOT_IMPORTED (status unsupported).
// ponytail: the assembled table document is reparsed on every scan (its parts are cached); cache it by its parts' hashes if
// YAML repositories grow large enough for that to matter.
function yamlDocuments(documents, diagnostics) {
  const kept = [],
    tables = new Map();
  const notImported = (doc) =>
    diagnostics.push({
      code: 'SOLUTION_YAML_COMPONENT_NOT_IMPORTED',
      severity: 'error',
      status: 'unsupported',
      source: doc.file,
      part: doc.part,
      message: `The YAML ${doc.part} file names no ${YAML_ROOTS[doc.part]} the schema reads, so it is not imported.`,
    });
  const parsed = (file, node, info) => {
    const xml = serializeXml(node);
    try {
      return {
        file,
        kind: info.kind,
        facts: parseSchemaDocument(xml, { ...info, path: file }),
        hash: createHash('sha256').update(xml).digest('hex'),
      };
    } catch (error) {
      diagnostics.push({ code: 'SOLUTION_YAML_INVALID', severity: 'error', source: file, message: error.message });
      return null;
    }
  };
  const state = { kept, tables, parsed, notImported };
  for (const doc of documents) addYamlDocument(doc, state);
  for (const table of tables.values()) addYamlTable(table, state);
  return kept;
}

function addYamlDocument(doc, { kept, tables, parsed, notImported }) {
  if (doc.kind !== 'yaml') {
    kept.push(doc);
    return;
  }
  if (doc.entityDir) {
    const key = doc.entityDir.toLowerCase();
    if (!tables.has(key)) tables.set(key, { dir: doc.entityDir, parts: [] });
    tables.get(key).parts.push(doc);
    return;
  }
  if (doc.envDir) {
    const result = parsed(doc.file, doc.node, { kind: doc.part, envDir: doc.envDir });
    if (result) kept.push(result);
    return;
  }
  const node = yamlComponentNode(doc.part, structuredClone(doc.node));
  const result = node && parsed(doc.file, node, { kind: doc.part === 'optionset' ? 'optionset' : 'relationships' });
  if (result) kept.push(result);
  else if (!node) notImported(doc);
}

function addYamlTable({ dir, parts }, { kept, parsed, notImported }) {
  const { node, unread } = yamlEntityNode(
    dir,
    parts.map((part) => ({ part: part.part, node: structuredClone(part.node), formType: part.formType })),
  );
  for (const { index } of unread) notImported(parts[index]);
  const folder = parts[0].file.replace(/([\\/]entities[\\/][^\\/]+)[\\/].*$/i, '$1');
  const result = parsed(folder, node, { kind: 'entity', entityDir: dir });
  if (result) kept.push(result);
}

/** The Solution rooted at this directory, without searching its children. */
export async function solutionTreeAt(dir) {
  const own = await manifestOf(dir);
  if (own) return { dir, manifest: own };
  const yaml = await yamlManifestsOf(dir);
  return yaml.length ? { dir, manifest: yaml[0].file, format: 'yaml', solutions: yaml } : null;
}

/**
 * Unpacked solution trees at `dir` or one level below it: classic trees have Other/Solution.xml; YAML source-control
 * repositories have solutions/<name>/solution.yml and return `{ format: 'yaml', solutions }`.
 */
export async function discoverSolutionTrees(dir) {
  const own = await solutionTreeAt(dir);
  if (own) return [own];
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const trees = [];
  for (const entry of entries
    .filter((e) => e.isDirectory() && !e.isSymbolicLink() && !SKIP_DIRS.has(e.name))
    .sort((a, b) => compare(a.name, b.name))) {
    const tree = await solutionTreeAt(path.join(dir, entry.name));
    if (tree) trees.push(tree);
  }
  return trees;
}

// Setup can reject a folder only when it has ruled out both unpacked trees and loose metadata.
// A partial scan of a large tree is inconclusive. The full import remains authoritative. A ZIP or metadata file is read.
export async function hasSolutionMetadata(dir, maxFolders = 256) {
  if (solutionRootKind(dir) === 'file') return !(await scanSolutionSources([dir])).diagnostics.some((d) => d.root);
  if ((await discoverSolutionTrees(dir)).length) return true;
  const queue = [dir];
  for (let i = 0; i < queue.length; i++) {
    if (i >= maxFolders) return null;
    const entries = await fs.readdir(queue[i], { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isSymbolicLink() || SKIP_DIRS.has(entry.name)) continue;
      const file = path.join(queue[i], entry.name);
      if (entry.isDirectory()) queue.push(file);
      else if (entry.isFile() && classifySolutionPath(path.relative(dir, file))) return true;
    }
  }
  return false;
}

async function walkFiles(dir, accept = () => true, failures = []) {
  const files = [];
  let level = [dir];
  while (level.length) {
    const next = [];
    await mapLimit(level, LOOKUP_CONCURRENCY, async (current) => {
      let entries;
      try {
        entries = await fs.readdir(current, { withFileTypes: true });
      } catch (error) {
        failures.push({
          code: 'SOLUTION_FOLDER_READ_FAILED',
          severity: 'error',
          source: current,
          message: error.message,
        });
        return;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink() || SKIP_DIRS.has(entry.name)) continue;
        const file = path.join(current, entry.name);
        if (entry.isDirectory()) {
          if (current !== dir || accept(entry.name)) next.push(file);
        } else if (entry.isFile()) files.push(file);
      }
    });
    level = next;
  }
  return files.sort(compare);
}

// ---- Parsing (pure; results are JSON-serializable and cached per file)

function optionSetFacts(node) {
  return compact({
    name: node.attrs.Name,
    type: norm(childText(node, 'OptionSetType')) || undefined,
    isGlobal: bit(childText(node, 'IsGlobal')),
    introducedVersion: childText(node, 'IntroducedVersion') || undefined,
    isCustomizable: flag(childText(node, 'IsCustomizable')),
    displayLabels: labelsOf(child(node, 'displaynames')),
    descriptionLabels: descriptionsOf(node),
    options: descendants(node, 'option').map((o) => ({
      ...compact({
        value: Number(o.attrs.value),
        labels: labelsOf(o),
        color: o.attrs.Color,
        descriptionLabels: descriptionsOf(o),
        isHidden: flag(o.attrs.IsHidden),
      }),
      ...(Object.hasOwn(o.attrs, 'ExternalValue') ? { externalValue: o.attrs.ExternalValue } : {}),
    })),
    states: descendants(node, 'state').map((o) =>
      compact({
        value: Number(o.attrs.value),
        labels: labelsOf(o),
        defaultStatus: num(o.attrs.defaultstatus),
        invariantName: o.attrs.invariantname,
      }),
    ),
    statuses: descendants(node, 'status').map((o) =>
      compact({ value: Number(o.attrs.value), labels: labelsOf(o), state: num(o.attrs.state) }),
    ),
  });
}

const BEHAVIOR = { 1: 'UserLocal', 2: 'DateOnly', 3: 'TimeZoneIndependent' };

function attributeFacts(node) {
  const t = (name) => childText(node, name);
  const name = norm(t('LogicalName') ?? t('Name') ?? node.attrs.PhysicalName);
  if (!valid(name)) return null;
  const optionSet = child(node, 'optionset');
  const displayMask = t('DisplayMask');
  const type = norm(t('Type')) || 'nvarchar';
  return compact({
    name,
    schemaName: node.attrs.PhysicalName ?? t('Name'),
    type,
    // A file or image column exports its MaxSizeInKB as MaxValue.
    maxSizeInKB: type === 'file' || type === 'image' ? num(t('MaxValue')) : undefined,
    requiredLevel: norm(t('RequiredLevel')) || undefined,
    displayMask,
    isPrimaryName: /(?:^|\|)PrimaryName(?:\||$)/i.test(displayMask ?? '') || undefined,
    validForCreate: bit(t('ValidForCreateApi')),
    validForUpdate: bit(t('ValidForUpdateApi')),
    validForRead: bit(t('ValidForReadApi')),
    isSecured: bit(t('IsSecured')),
    isCustomField: bit(t('IsCustomField')),
    isLogical: bit(t('IsLogical')),
    maxLength: num(t('MaxLength')),
    precision: num(t('Accuracy')),
    precisionSource: num(t('AccuracySource')),
    minValue: metadataNumeric(t('MinValue')),
    maxValue: metadataNumeric(t('MaxValue')),
    format: t('Format') || undefined,
    dateTimeBehavior: BEHAVIOR[t('Behavior')],
    autoNumberFormat: t('AutoNumberFormat') || undefined,
    appDefaultValue: t('AppDefaultValue'),
    attributeOf: norm(t('AttributeOf')) || undefined,
    lookupStyle: t('LookupStyle'),
    labels: labelsOf(child(node, 'displaynames')),
    descriptionLabels: descriptionsOf(node),
    // Platform metadata the native services echo as AttributeMetadata.
    imeMode: norm(t('ImeMode')) || undefined,
    introducedVersion: t('IntroducedVersion') || undefined,
    isAuditEnabled: bit(t('IsAuditEnabled')),
    isCustomizable: bit(t('IsCustomizable')),
    isRenameable: bit(t('IsRenameable')),
    canModifySearchSettings: bit(t('CanModifySearchSettings')),
    canModifyRequirementLevelSettings: bit(t('CanModifyRequirementLevelSettings')),
    canModifyAdditionalSettings: bit(t('CanModifyAdditionalSettings')),
    canModifyGlobalFilterSettings: bit(t('CanModifyGlobalFilterSettings')),
    canModifyIsSortableSettings: bit(t('CanModifyIsSortableSettings')),
    canChangeDateTimeBehavior: bit(t('CanChangeDateTimeBehavior')),
    sourceType: num(t('SourceType')),
    isGlobalFilterEnabled: bit(t('IsGlobalFilterEnabled')),
    isSortableEnabled: bit(t('IsSortableEnabled')),
    isDataSourceSecret: bit(t('IsDataSourceSecret')),
    isSearchable: bit(t('IsSearchable')),
    isFilterable: bit(t('IsFilterable')),
    isRetrievable: bit(t('IsRetrievable')),
    isLocalizable: bit(t('IsLocalizable')),
    databaseLength: num(t('Length')),
    formulaDefinition: t('FormulaDefinition') || undefined,
    formulaDefinitionFileName: t('FormulaDefinitionFileName') || undefined,
    optionSetName: t('OptionSetName'),
    optionSet: optionSet ? optionSetFacts(optionSet) : undefined,
  });
}

// Only the table default desktop grid describes the main list. Form/subgrid PCFs
// have their own configuration and must not change a table list's paging mode.
function tableGridFacts(node) {
  const configs = child(node, 'CustomControlDefaultConfigs');
  for (const control of descendants(configs, 'customControl')) {
    if (!control.attrs.name || control.attrs.formFactor !== '0') continue;
    if (control.attrs.name !== 'Microsoft.PowerApps.PowerAppsOneGrid') return { control: control.attrs.name };
    const value = childText(child(control, 'parameters'), 'EnablePagination');
    let pagination;
    if (value === undefined || value === 'no') pagination = false;
    else if (value === 'yes') pagination = true;
    return compact({
      control: control.attrs.name,
      pagination,
    });
  }
}
/**
 * The SchemaName of a table: the entity Name of the export, also when it is in lower case (compared 2026-12-26 with the
 * definitions of an organization: 465 of its 661 custom tables have one in lower case, and a privilege is named after it, as
 * prvReadx_order). An export can write a standard table in lower case too, whose SchemaName the standard catalogue knows.
 */
const tableSchemaName = (name, logical) =>
  /[A-Z]/.test(name) || (name.includes('_') && !standardTableDef(logical)) ? name : undefined;
function entityFacts(node, info) {
  const entityInfo = child(node, 'EntityInfo');
  const header = child(entityInfo, 'entity') ?? entityInfo;
  const logical = norm(
    header?.attrs?.Name || childText(node, 'Name') || childText(node, 'LogicalName') || info.entityDir,
  );
  if (!valid(logical)) return null;
  const h = (name) => childText(header, name);
  const attributes = (child(header, 'attributes')?.children ?? [])
    .filter((item) => item.name === 'attribute')
    .map(attributeFacts)
    .filter(Boolean);
  // Alternate keys (<EntityKeys>): unique column sets, addressable as set(column='value').
  const keys = (child(header, 'EntityKeys')?.children ?? [])
    .filter((item) => item.name === 'EntityKey')
    .map((key) => {
      const schemaName = childText(key, 'Name');
      const name = norm(childText(key, 'LogicalName') || schemaName);
      const columns = (child(key, 'EntityKeyAttributes')?.children ?? [])
        .filter((item) => item.name === 'AttributeName')
        .map((item) => norm(item.text));
      if (!valid(name) || !columns.length || !columns.every(valid)) return null;
      return compact({ name, schemaName, attributes: columns, labels: labelsOf(child(key, 'displaynames')) });
    })
    .filter(Boolean);
  const names = new Set(attributes.map((a) => a.name));
  const primaryKey = attributes.find((a) => a.type === 'primarykey')?.name;
  const primaryName = attributes.find((a) => a.isPrimaryName)?.name;
  const isVirtual = () => {
    if (h('TableType')) return /^virtual$/i.test(h('TableType'));
    if (h('DataSourceId')) return true;
    return undefined;
  };
  return compact({
    logicalName: logical,
    grid: tableGridFacts(node),
    schemaName: tableSchemaName(String(header?.attrs?.Name ?? '').trim(), logical),
    entitySetName: valid(h('EntitySetName')) ? h('EntitySetName') : undefined,
    logicalCollectionName: valid(h('LogicalCollectionName') ?? h('CollectionName'))
      ? (h('LogicalCollectionName') ?? h('CollectionName'))
      : undefined,
    primaryIdAttribute: norm(h('PrimaryIdAttribute')) || primaryKey,
    primaryNameAttribute: norm(h('PrimaryNameAttribute')) || primaryName,
    ownership: h('OwnershipTypeMask'),
    tableType: h('TableType') || undefined,
    dataSourceId: h('DataSourceId') ? norm(h('DataSourceId')).replace(/[{}]/g, '') : undefined,
    dataProviderId: h('DataProviderId') ? norm(h('DataProviderId')).replace(/[{}]/g, '') : undefined,
    changeTrackingEnabled: flag(h('ChangeTrackingEnabled')),
    isOptimisticConcurrencyEnabled: flag(h('IsOptimisticConcurrencyEnabled')),
    isAuditEnabled: flag(h('IsAuditEnabled')),
    isCustomizable: flag(h('IsCustomizable')),
    isActivity: bit(h('IsActivity')),
    // Document management (SharePoint document locations) enabled for the table.
    documentManagement: bit(h('IsDocumentManagementEnabled')),
    // Notes (annotations) enabled for the table.
    relatedNotes: flag(h('HasRelatedNotes')),
    isIntersect: bit(h('IsIntersect')),
    labels: labelsOf(child(header, 'LocalizedNames')),
    collectionLabels: labelsOf(child(header, 'LocalizedCollectionNames')),
    descriptionLabels: descriptionsOf(header),
    // Virtual tables (a data source, e.g. SharePoint through the virtual connector) have
    // no standard system columns: their definition is complete with the primary key.
    isVirtual: isVirtual(),
    // A table a solution includes unmodified exports no columns (<entity unmodified="1">).
    unmodified: header?.attrs?.unmodified === '1' && !attributes.length ? true : undefined,
    fullDefinition:
      Boolean(primaryKey) &&
      (Boolean(h('DataSourceId')) ||
        /^virtual$/i.test(h('TableType') ?? '') ||
        STANDARD_COLUMNS.every((column) => names.has(column))),
    attributes,
    keys: keys.length ? keys : undefined,
  });
}

/*
 * A multi-table lookup has one single-valued navigation property per target table (Learn,
 * webapi/web-api-navigation-properties#multi-table-lookups). The Note table reference names
 * every annotation.objectid navigation objectid_<table> (objectid_contact, objectid_chat ...)
 * and the knowledgearticle, mspp_website and adx_portalcomment references name
 * sharepointdocumentlocation.regardingobjectid ones regardingobjectid_<table>. Solution
 * exports of these relationships can omit EntityRelationshipRoles; they then get that name
 * instead of the lookup's schema name, which every target table would share (ObjectId).
 */
const MULTI_TABLE_NAVIGATION = new Map([
  ['annotation.objectid', 'objectid'],
  ['sharepointdocumentlocation.regardingobjectid', 'regardingobjectid'],
]);
const multiTableNavigation = (relationship) => {
  const prefix = MULTI_TABLE_NAVIGATION.get(`${relationship.referencingEntity}.${relationship.referencingAttribute}`);
  return prefix ? `${prefix}_${relationship.referencedEntity}` : undefined;
};

function relationshipFacts(node) {
  const schemaName = node.attrs.Name;
  if (!valid(schemaName) || !node.children.length) return null;
  const t = (name) => deepText(node, name);
  const type = norm(t('EntityRelationshipType'));
  const common = compact({
    introducedVersion: childText(node, 'IntroducedVersion'),
    isCustomizable: flag(childText(node, 'IsCustomizable')),
    isManaged: flag(childText(node, 'IsManaged')),
    isCustomRelationship: flag(childText(node, 'IsCustomRelationship')),
    isValidForAdvancedFind: flag(childText(node, 'IsValidForAdvancedFind')),
    relationshipBehavior: num(childText(node, 'RelationshipBehavior')),
    securityTypes: childText(node, 'SecurityTypes'),
  });
  const menu = (role) => {
    const labels = Object.fromEntries(
      (child(role, 'CustomLabels')?.children ?? [])
        .filter((label) => label.name === 'CustomLabel' && label.attrs.description !== undefined)
        .map((label) => [label.attrs.languagecode, label.attrs.description]),
    );
    const facts = compact({
      behavior: childText(role, 'NavPaneDisplayOption'),
      group: childText(role, 'NavPaneArea'),
      order: num(childText(role, 'NavPaneOrder')),
      ...(Object.keys(labels).length ? { labels } : {}),
      isCustomizable: flag(childText(role, 'IsCustomizable')),
    });
    if (!Object.keys(facts).length) return undefined;
    // Exported menu configuration follows the relationship's explicit
    // customizability unless the role declares a more specific value.
    if (facts.isCustomizable === undefined && common.isCustomizable !== undefined)
      facts.isCustomizable = common.isCustomizable;
    return facts;
  };
  const roles = (child(node, 'EntityRelationshipRoles')?.children ?? [])
    .filter((item) => item.name === 'EntityRelationshipRole')
    .map((role) =>
      compact({
        roleType: childText(role, 'RelationshipRoleType'),
        ordinal: childText(role, 'AssociationRoleOrdinal'),
        navigation: childText(role, 'NavigationPropertyName'),
        entity: norm(childText(role, 'EntityName')) || undefined,
        attribute: norm(childText(role, 'IntersectAttribute')) || undefined,
        menu: menu(role),
      }),
    );
  if (type === 'onetomany') {
    const referencingAttributeSchemaName = t('ReferencingAttributeName') || t('ReferencingAttribute');
    // The relationship's cascade configuration as the Solution XML states it (CascadeType
    // names: Cascade, Active, UserOwned, NoCascade, RemoveLink, Restrict). Solution exports
    // carry Assign, Delete, Archive, Reparent, Share, Unshare and RollupView; Merge is not
    // exported. The data store enforces delete (lib/data.mjs).
    // The export spells the CascadeType Active as ActiveOnly (native, hosted export 2026-11-26: a relationship created with
    // Assign "Active" exported <CascadeAssign>ActiveOnly</CascadeAssign>, and the metadata Web API answers "Active"), so it
    // is read as Active, the name the cascades and the metadata API use.
    const action = (name) => {
      const value = t(name) || undefined;
      return value === 'ActiveOnly' ? 'Active' : value;
    };
    const cascade = compact({
      assign: action('CascadeAssign'),
      delete: action('CascadeDelete'),
      archive: action('CascadeArchive'),
      reparent: action('CascadeReparent'),
      share: action('CascadeShare'),
      unshare: action('CascadeUnshare'),
      rollupView: action('CascadeRollupView'),
    });
    const facts = compact({
      ...common,
      schemaName,
      type: 'one-to-many',
      referencingEntity: norm(t('ReferencingEntityName') || t('ReferencingEntity')),
      referencedEntity: norm(t('ReferencedEntityName') || t('ReferencedEntity')),
      referencingAttribute: norm(referencingAttributeSchemaName),
      referencingAttributeSchemaName,
      referencedAttribute: norm(t('ReferencedAttributeName') || t('ReferencedAttribute')) || undefined,
      referencingNavigation: roles.find((r) => r.roleType === '1')?.navigation,
      referencedNavigation: roles.find((r) => r.roleType === '0')?.navigation,
      isHierarchical: bit(t('IsHierarchical')),
      cascade: Object.keys(cascade).length ? cascade : undefined,
      associatedMenu:
        roles.find((role) => role.roleType === '1')?.menu ?? roles.find((role) => role.roleType === '0')?.menu,
    });
    return valid(facts.referencingEntity) && valid(facts.referencedEntity) && valid(facts.referencingAttribute)
      ? facts
      : null;
  }
  if (type === 'manytomany') {
    const byOrdinal = (ordinal, index) => roles.find((r) => r.ordinal === String(ordinal)) ?? roles[index];
    const first = byOrdinal(1, 0),
      second = byOrdinal(2, 1);
    const facts = compact({
      ...common,
      schemaName,
      type: 'many-to-many',
      intersectEntity: norm(t('IntersectEntityName')),
      entity1: norm(t('FirstEntityName') || t('Entity1Name') || t('Entity1LogicalName') || first?.entity),
      entity2: norm(t('SecondEntityName') || t('Entity2Name') || t('Entity2LogicalName') || second?.entity),
      attribute1:
        norm(t('Entity1IntersectAttribute') || t('FirstEntityIntersectAttribute') || first?.attribute) || undefined,
      attribute2:
        norm(t('Entity2IntersectAttribute') || t('SecondEntityIntersectAttribute') || second?.attribute) || undefined,
      navigation1: first?.navigation,
      navigation2: second?.navigation,
      menu1: first?.menu,
      menu2: second?.menu,
    });
    return valid(facts.intersectEntity) && valid(facts.entity1) && valid(facts.entity2) ? facts : null;
  }
  return null;
}

function solutionFacts(root) {
  const manifest = child(root, 'SolutionManifest') ?? root;
  const publisher = child(manifest, 'Publisher');
  // Display names by language code: the solution's own LocalizedNames, not the publisher's nested ones.
  const names = (node) => {
    const list = child(node, 'LocalizedNames');
    return list ? labelsOf(list) : undefined;
  };
  return compact({
    uniqueName: childText(manifest, 'UniqueName'),
    names: names(manifest),
    version: childText(manifest, 'Version'),
    managed: childText(manifest, 'Managed'),
    publisherUniqueName: childText(publisher, 'UniqueName'),
    publisherNames: names(publisher),
    publisherPrefix: childText(publisher, 'CustomizationPrefix'),
    publisherOptionValuePrefix: num(childText(publisher, 'CustomizationOptionValuePrefix')),
    rootComponents: descendants(manifest, 'RootComponent').map((c) =>
      compact({
        type: num(c.attrs.type),
        schemaName: c.attrs.schemaName,
        id: c.attrs.id,
        behavior: num(c.attrs.behavior),
      }),
    ),
    missingDependencies: missingDependencies(manifest),
  });
}

function envDefinitionFacts(root, envDir) {
  const t = (name) => childText(root, name);
  return compact({
    schemaName: root.attrs.schemaname ?? envDir,
    labels: labelsOf(child(root, 'displayname')),
    defaultDisplayName: child(root, 'displayname')?.attrs.default,
    descriptionLabels: labelsOf(child(root, 'description')),
    type: num(t('type')),
    defaultValue: t('defaultvalue'),
    isRequired: bit(t('isrequired')),
    secretStore: num(t('secretstore')),
    valueSchema: t('valueschema'),
    introducedVersion: t('introducedversion'),
  });
}

function envValueFacts(text, kind, envDir) {
  const rows = [];
  if (/^\s*[{[]/.test(text)) {
    const json = JSON.parse(text);
    const container = json?.environmentvariablevalues ?? json;
    const values = container?.environmentvariablevalue ?? container;
    for (const row of Array.isArray(values) ? values : [values])
      if (row && typeof row === 'object')
        rows.push(
          compact({
            schemaName: row.schemaname ?? envDir,
            valueId: norm(row['@environmentvariablevalueid'] ?? row.environmentvariablevalueid) || undefined,
            value: row.value == null ? undefined : String(row.value),
          }),
        );
    return rows;
  }
  const root = parseSolutionXml(text);
  const values = root.name === 'environmentvariablevalue' ? [root] : descendants(root, 'environmentvariablevalue');
  for (const node of values)
    rows.push(
      compact({
        schemaName: node.attrs.schemaname ?? envDir,
        valueId: norm(node.attrs.environmentvariablevalueid) || undefined,
        value: childText(node, 'value') ?? undefined,
      }),
    );
  return rows;
}

const documentText = (text) => (typeof text === 'string' ? stripByteOrderMark(text) : text);
/** Parse one solution document into schema facts. */
export function parseSchemaDocument(text, info = {}) {
  // Every reader below takes the content alone; the JSON of a connector or an environment variable value needs it.
  text = documentText(text);
  const facts = { entities: [], relationships: [], optionSets: [], envDefinitions: [], envValues: [] };
  if (info.kind === 'formula') {
    facts.formulaDefinitions = parseSolutionFormulaDocument(text, info);
    return facts;
  }
  if (info.kind === 'inventory') {
    // Component files are listed, never imported: no table, form or row comes from them.
    if (typeof text === 'string' && /\.xml$/i.test(info.path ?? info.name ?? '') && /<!DOCTYPE|<!ENTITY/i.test(text))
      throw new Error('XML external declarations are not supported');
    facts.inventory = inventoryEntry(String(info.path ?? info.name ?? '').replaceAll('\\', '/'), {
      size: info.size ?? null,
      text: typeof text === 'string' ? text : null,
      component: info.component,
      componentName: info.componentName,
      textLimit: info.textLimit,
    });
    facts.connectionReferences = connectionReferenceFacts(facts.inventory);
    // Unpacked Dashboards/*.xml feed the model-driven dashboard host (model-driven/solution.mjs parseDashboards).
    if (info.component === 'dashboard' && typeof text === 'string' && /\.xml$/i.test(info.path ?? info.name ?? '')) {
      const dashboards = parseDashboards(parseSolutionXml(text, { recover: true }));
      if (dashboards.length) facts.dashboards = dashboards;
    }
    return facts;
  }
  if (info.kind === 'envvalue') {
    facts.envValues = envValueFacts(savedText(text, info.path ?? info.name), info.kind, info.envDir);
    return facts;
  }
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new Error('XML external declarations are not supported');
  return parseXmlSchemaFacts(text, info, facts);
}

/**
 * `{ facts }` of one document of a Solution ZIP. A component file refused as UTF-16 has none and gives its refusal in
 * `refused`; the rest of the archive stays usable.
 */
export function parseZipDocument(text, info) {
  try {
    return { facts: parseSchemaDocument(text, info) };
  } catch (error) {
    if (!(error instanceof EncodingError)) throw error;
    return { facts: {}, refused: error.message };
  }
}

function parseXmlSchemaFacts(text, info, facts) {
  const root = parseSolutionXml(text, { recover: true });
  Object.assign(facts, parseAppDefinitions(root));
  facts.appComponents = embeddedAppComponents(root, { entity: info.entityDir });
  facts.recordComponents = solutionDocumentComponents(root, {
    ...info,
    name: info.name ?? info.path ?? '',
    entityDir: info.entityDir,
  });
  if (
    /<(?:PluginAssembly|PluginType|SdkMessageProcessingStep|SdkMessage)[\s>]/i.test(text) ||
    (root.name === 'Workflow' && /<Category>\s*3\s*<\/Category>/.test(text) && /<SdkMessageId>/.test(text))
  )
    facts.plugins = parsePluginDocument(text);
  const processes = processesIn(root, info.path ?? info.name);
  if (processes.length) facts.processes = processes;
  if (root.recovered) facts.recovered = root.recovered;
  if (info.kind === 'solution' || (root.name === 'ImportExportXml' && child(root, 'SolutionManifest')))
    facts.solution = solutionFacts(root);
  const inventory = inventoryFacts(root, info);
  if (inventory.length) {
    facts.inventory = inventory;
    const references = connectionReferenceFacts(inventory);
    if (references.length) facts.connectionReferences = references;
  }
  if (info.kind === 'envdef' || root.name === 'environmentvariabledefinition') {
    facts.envDefinitions.push(envDefinitionFacts(root, info.envDir));
    return facts;
  }
  return parseXmlDocumentCollections(root, info, facts);
}

function parseXmlDocumentCollections(root, info, facts) {
  const entityNodes = root.name === 'Entity' ? [root] : descendants(root, 'Entity');
  for (const node of entityNodes) {
    const entity = entityFacts(node, info);
    if (entity) facts.entities.push(entity);
  }
  for (const node of root.name === 'EntityRelationship' ? [root] : descendants(root, 'EntityRelationship')) {
    const relationship = relationshipFacts(node);
    if (relationship) facts.relationships.push(relationship);
  }
  const globalSets =
    root.name === 'optionset'
      ? [root]
      : (child(root, 'optionsets')?.children ?? []).filter((n) => n.name === 'optionset');
  for (const node of globalSets) if (node.attrs.Name) facts.optionSets.push(optionSetFacts(node));
  const imageConfigs = attributeImageConfigs(root);
  if (imageConfigs.length) facts.imageConfigs = imageConfigs;
  return facts;
}

// customizations.xml <AttributeImageConfigs>: an image column's CanStoreFullImage, exported apart from its attribute.
function attributeImageConfigs(root) {
  return descendants(root, 'AttributeImageConfig')
    .map((node) => ({
      entity: norm(childText(node, 'parententitylogicalname')),
      attribute: norm(childText(node, 'attributelogicalname')),
      canStoreFullImage: childText(node, 'canstorefullimage')?.trim() === '1',
    }))
    .filter((config) => valid(config.entity) && valid(config.attribute));
}

// ---- ZIP (in memory; no archive path is written to disk)

// The entries the scan keeps; the others are skipped unread, so only traversal and header checks apply to them.
const isKeptZipEntry = (name) => {
  const classified = classifySolutionPath(name);
  return Boolean(classified && (SCHEMA_KINDS.has(classified.kind) || ['form', 'view'].includes(classified.kind)));
};

/**
 * Walks the central directory through the shared asset-reader checks before any payload is inflated: entry count, declared
 * sizes against the budget, offsets inside the archive and no shared local header. Refusals throw SolutionArchiveError.
 * A local header whose content disagrees with its directory fails only the payload that needs it: an XML document throws,
 * and a binary inventory payload reports its failure when it is read. The archive ceiling is SCAN_ARCHIVE_BYTES.
 */
export function readSolutionZip(buffer) {
  const { bytes, members } = validateSolutionZipDirectory(buffer, {
    archiveBytes: SCAN_ARCHIVE_BYTES,
    deferLocalHeaders: true,
    strictNames: isKeptZipEntry,
  });
  const documents = [];
  for (const member of members) {
    const document = readSolutionZipEntry(bytes, member);
    if (document) documents.push(document);
  }
  return documents;
}

function readSolutionZipEntry(bytes, member) {
  const classified = classifySolutionPath(member.name);
  if (!classified || (!SCHEMA_KINDS.has(classified.kind) && !['form', 'view'].includes(classified.kind))) return null;
  if (
    classified.kind === 'inventory' &&
    (!/\.(?:xml|json|ya?ml)$/i.test(member.name) || member.info.unpacked > XML_LIMIT)
  )
    return inventoryZipEntry(bytes, member, classified);
  if (member.error) throw member.error;
  return xmlZipEntry(bytes, member, classified);
}

function inventoryZipEntry(bytes, member, classified) {
  // Binary inventory payloads (.msapp) and oversized component files keep name and size; `read()` inflates on demand.
  return {
    name: member.name,
    size: member.info.unpacked,
    ...classified,
    read: (limit = CANVAS_MSAPP_LIMIT) => {
      if (member.info.unpacked > limit) throw new Error('Solution archive entry exceeds its read limit.');
      if (member.error) throw member.error;
      return inflateSolutionZipMember(bytes, member, { maxBytes: limit });
    },
  };
}

function xmlZipEntry(bytes, member, classified) {
  if (member.info.unpacked > XML_LIMIT) throw new Error('Invalid or oversized solution XML entry.');
  const xml = inflateSolutionZipMember(bytes, member, { maxBytes: XML_LIMIT, verifyCrc: false }).toString('utf8');
  return { name: member.name, xml, ...classified };
}

// ---- Scan: inputs -> layers -> parsed schema documents (cached)

/**
 * Discover and parse the schema-relevant files of the selected solution roots.
 * `order: "explicit"` keeps the root order and orders solution trees inside each
 * root by definition-before-extension; `order: "derived"` applies that rule across
 * all roots (used for automatically discovered roots).
 */
/* NOSONAR */ export async function scanSolutionSources(
  roots = [],
  { cache, cacheFile, order = 'explicit', previous, analysisLimits = {}, signal } = {},
) {
  const limits = parseAnalysisLimits(analysisLimits);
  const textLimit = limits.fileBytes ?? TEXT_LIMIT;
  const msappLimit = limits.archiveBytes ?? Math.max(CANVAS_MSAPP_LIMIT, textLimit);
  // A changed budget invalidates the entire previous scan and any cached parses affected by that budget.
  const inventoryBudget = `${textLimit}:${msappLimit}`;
  const inventoryParser = SCHEMA_PARSER_ID + ':inventory:' + inventoryBudget;
  if (typeof roots === 'string') roots = [roots];
  cache ??= await SolutionFileCache.open(cacheFile ?? null);
  const diagnostics = [];
  const layers = [];
  const inputs = [];
  for (const [inputIndex, root] of roots.filter(Boolean).entries()) {
    throwIfAborted(signal);
    let absolute = path.resolve(root);
    let stat;
    try {
      absolute = await fs.realpath(absolute);
      stat = await fs.stat(absolute);
    } catch (error) {
      inputs.push({ input: absolute, type: 'missing' });
      diagnostics.push({
        code: 'SOLUTION_ROOT_READ_FAILED',
        severity: 'error',
        source: absolute,
        message: error.message,
      });
      continue;
    }
    if (stat.isDirectory()) {
      const trees = await discoverSolutionTrees(absolute);
      const input = { input: absolute, type: 'directory', trees: [] };
      inputs.push(input);
      if (!trees.length) trees.push({ dir: absolute, manifest: null, loose: true });
      for (const tree of trees) {
        const yaml = tree.format === 'yaml';
        const files = (
          await walkFiles(tree.dir, tree.loose ? () => true : (name) => TREE_DIRS.test(name), diagnostics)
        ).flatMap((file) => {
          const relative = path.relative(tree.dir, file);
          const classified = (yaml && classifyYamlPath(relative)) || classifySolutionPath(relative);
          return classified
            ? [
                {
                  path: file,
                  ...classified,
                  ...(yaml ? { relative: relative.replaceAll('\\', '/').toLowerCase() } : {}),
                },
              ]
            : [];
        });
        if (!yaml) {
          input.trees.push(layers.length);
          layers.push({
            inputIndex,
            input: absolute,
            dir: tree.dir,
            manifestFile: tree.manifest,
            loose: Boolean(tree.loose),
            type: 'directory',
            files,
          });
          continue;
        }
        // A YAML repository: one layer per solution, holding the component paths its solutioncomponents.yml lists (Learn:
        // "solutioncomponents.yml in each solution controls which component paths belong to that solution"); a solution
        // without that list holds every component folder.
        for (const solution of tree.solutions) {
          const member = await yamlMembership(solution).catch((error) => {
            diagnostics.push(...error.details.diagnostics);
            return () => false;
          });
          input.trees.push(layers.length);
          layers.push({
            inputIndex,
            input: absolute,
            dir: tree.dir,
            manifestFile: solution.file,
            loose: false,
            type: 'directory',
            format: 'yaml',
            yamlSolutions: [solution],
            files: files.filter((file) => member(file.relative)).map((file) => ({ ...file })),
          });
        }
      }
      continue;
    }
    if (/\.zip$/i.test(absolute)) {
      inputs.push({ input: absolute, type: 'zip', trees: [layers.length] });
      layers.push({
        inputIndex,
        input: absolute,
        dir: absolute,
        type: 'zip',
        files: [{ path: absolute, kind: 'zip' }],
      });
      continue;
    }
    if (/\.xml$/i.test(absolute)) {
      inputs.push({ input: absolute, type: 'xml', trees: [layers.length] });
      layers.push({
        inputIndex,
        input: absolute,
        dir: path.dirname(absolute),
        type: 'xml',
        files: [{ path: absolute, kind: classifySolutionPath(path.basename(absolute))?.kind ?? 'xml' }],
      });
      continue;
    }
    inputs.push({ input: absolute, type: 'unsupported' });
    diagnostics.push({
      code: 'SOLUTION_ROOT_UNSUPPORTED',
      severity: 'error',
      source: absolute,
      message: 'Use an unpacked solution directory, XML metadata or solution ZIP.',
    });
  }
  // Stat every candidate once; parsed results are reused for unchanged files.
  const allFiles = layers.flatMap((layer) => layer.files);
  await mapLimit(allFiles, LOOKUP_CONCURRENCY, async (file) => {
    try {
      const stamp = await fileStamp(file.path);
      file.stamp = stamp.stamp;
      file.size = stamp.size;
    } catch (error) {
      file.error = error.message;
    }
  });
  // Reuse only after rediscovering the complete inventory and validating every
  // file identity. Additions, deletions, root/order changes and errors invalidate.
  const inventory = (value) =>
    JSON.stringify(
      value.map((layer) => [
        layer.inputIndex,
        layer.input,
        layer.dir,
        layer.type,
        layer.manifestFile,
        layer.files.map((file) => [file.path, file.kind, file.stamp, file.error]),
      ]),
    );
  // Inventory diagnostics describe listed components, not a read failure, so they do not prevent reuse.
  if (
    previous?.order === order &&
    previous.inventoryBudget === inventoryBudget &&
    !diagnostics.length &&
    !previous.diagnostics.some((d) => !d.inventory) &&
    JSON.stringify(inputs) === JSON.stringify(previous.inputs) &&
    inventory(layers) ===
      inventory([...previous.layers].sort((a, b) => a.inputIndex - b.inputIndex || a.discoveryIndex - b.discoveryIndex))
  )
    return previous;
  layers.forEach((layer, discoveryIndex) => {
    layer.discoveryIndex = discoveryIndex;
  });
  /* NOSONAR: single-pass routine, splitting it would change shared state */ const parseFile = async (file) => {
    if (file.error) {
      diagnostics.push({ code: 'SOLUTION_XML_READ_FAILED', severity: 'error', source: file.path, message: file.error });
      return [];
    }
    if (file.kind === 'inventory' && /\.msapp$/i.test(file.path)) {
      if (file.size > msappLimit)
        return [
          {
            file: file.path,
            kind: file.kind,
            facts: {
              inventory: [
                await canvasMsappRecord(null, { name: file.componentName, size: file.size, limit: msappLimit }),
              ],
            },
            hash: `size:${file.size}`,
          },
        ];
      try {
        const { value, hash } = await cache.parse(
          file.path,
          inventoryParser + ':msapp',
          async (bytes) => ({
            inventory: [
              await canvasMsappRecord(bytes, { name: file.componentName, size: bytes.length, limit: msappLimit }),
            ],
          }),
          { stamp: file.stamp, size: file.size },
          { binary: true },
        );
        return [{ file: file.path, kind: file.kind, facts: value, hash }];
      } catch (error) {
        diagnostics.push({
          code: 'SOLUTION_INVENTORY_READ_FAILED',
          severity: 'error',
          source: file.path,
          message: error.message,
        });
        return [];
      }
    }
    if (file.kind === 'inventory' && file.size > XML_LIMIT)
      return [{ file: file.path, kind: file.kind, facts: parseSchemaDocument(null, file), hash: `size:${file.size}` }];
    if (file.size > XML_LIMIT && file.kind !== 'zip') {
      diagnostics.push({
        code: 'SOLUTION_XML_TOO_LARGE',
        severity: 'error',
        source: file.path,
        message: 'XML file exceeds the metadata size limit.',
      });
      return [];
    }
    try {
      // A YAML component file is cached as its XML node; the table folder is assembled per layer below.
      if (file.kind === 'yaml') {
        const { value, hash } = await cache.parse(
          file.path,
          SCHEMA_PARSER_ID + ':yaml',
          (text) => yamlNode(text, YAML_ROOTS[file.part]),
          { stamp: file.stamp, size: file.size },
        );
        return [
          {
            file: file.path,
            kind: file.kind,
            part: file.part,
            entityDir: file.entityDir,
            envDir: file.envDir,
            formType: file.formType,
            node: value,
            hash,
          },
        ];
      }
      if (file.kind === 'zip') {
        const { value, hash } = await cache.parse(
          file.path,
          inventoryParser + ':zip',
          /* NOSONAR: single-pass routine, splitting it would change shared state */ async (buffer) => {
            const parsed = [];
            for (const entry of readSolutionZip(buffer)) {
              if (entry.read) {
                // A canvas app payload is inflated only within the canvas size limit.
                const msapp = /\.msapp$/i.test(entry.name);
                let bytes = null,
                  failure = null;
                try {
                  bytes = msapp && entry.size <= msappLimit ? entry.read(msappLimit) : null;
                } catch (error) {
                  failure = error;
                }
                // A corrupted payload stays listed by name and size; the cached record carries the read failure.
                let facts;
                if (failure)
                  facts = {
                    inventory: [
                      inventoryRecord({
                        component: 'canvasapp',
                        name: entry.componentName,
                        msapp: { size: entry.size },
                        diagnostics: [
                          { code: 'SOLUTION_INVENTORY_READ_FAILED', severity: 'error', message: failure.message },
                        ],
                      }),
                    ],
                  };
                else if (msapp)
                  facts = {
                    inventory: [
                      await canvasMsappRecord(bytes, {
                        name: entry.componentName,
                        size: entry.size,
                        limit: msappLimit,
                      }),
                    ],
                  };
                else facts = parseSchemaDocument(null, entry);
                parsed.push({
                  name: entry.name,
                  kind: entry.kind,
                  facts,
                  hash: bytes ? createHash('sha256').update(bytes).digest('hex') : `size:${entry.size}`,
                });
                continue;
              }
              parsed.push({
                name: entry.name,
                kind: entry.kind,
                ...parseZipDocument(entry.xml, { ...entry, size: Buffer.byteLength(entry.xml), textLimit }),
                hash: createHash('sha256').update(entry.xml).digest('hex'),
              });
            }
            return parsed;
          },
          { stamp: file.stamp, size: file.size },
          { binary: true },
        );
        if (value.some((entry) => needsPluginConstructorSettings(entry.facts))) {
          const entries = new Map(
            readSolutionZip(await readPluginConstructorSource(file.path, hash)).map((entry) => [entry.name, entry]),
          );
          for (const entry of value)
            if (needsPluginConstructorSettings(entry.facts))
              restorePluginConstructorSettings(entry.facts, entries.get(entry.name)?.xml);
        }
        for (const { name, kind, refused } of value)
          if (refused)
            diagnostics.push({
              code: solutionReadErrorCode(kind),
              severity: 'error',
              source: `${file.path}!/${name}`,
              message: refused,
            });
        return value
          .filter((entry) => !entry.refused)
          .map((entry) => ({
            file: `${file.path}!/${entry.name}`,
            kind: entry.kind,
            facts: entry.facts,
            hash: entry.hash ?? hash,
          }));
      }
      const { value, hash } = await cache.parse(
        file.path,
        file.kind === 'inventory' ? inventoryParser : SCHEMA_PARSER_ID,
        (text) => parseSchemaDocument(text, { ...file, textLimit }),
        { stamp: file.stamp, size: file.size },
      );
      if (needsPluginConstructorSettings(value))
        restorePluginConstructorSettings(value, (await readPluginConstructorSource(file.path, hash)).toString('utf8'));
      return [{ file: file.path, kind: file.kind, facts: value, hash }];
    } catch (error) {
      const errorCode = solutionReadErrorCode(file.kind);
      diagnostics.push({
        code: errorCode,
        severity: 'error',
        source: file.path,
        // A YAML parser message quotes the offending lines: only its first line (position) is reported.
        message: file.kind === 'yaml' ? error.message.split('\n')[0] : error.message,
      });
      return [];
    }
  };
  const schemaFiles = allFiles.filter(
    (file) => SCHEMA_KINDS.has(file.kind) || file.kind === 'zip' || file.kind === 'yaml',
  );
  const parsed = await mapLimit(schemaFiles, IO_CONCURRENCY, parseFile);
  const byFile = new Map(schemaFiles.map((file, index) => [file, parsed[index]]));
  for (const layer of layers) {
    layer.documents = layer.files.flatMap((file) => byFile.get(file) ?? []);
    if (layer.format === 'yaml') layer.documents = yamlDocuments(layer.documents, diagnostics);
    const manifest = layer.documents.find((doc) => doc.facts.solution)?.facts.solution;
    if (manifest) layer.solution = manifest;
    else if (layer.format === 'yaml') layer.solution = await yamlSolutionFacts(layer.yamlSolutions[0], diagnostics);
    layer.name = layer.solution?.uniqueName ?? path.basename(layer.dir);
  }
  markUnreadRoots(inputs, layers, diagnostics);
  const ordered = orderSolutionLayers(layers, { order, diagnostics });
  ordered.forEach((layer, index) => (layer.index = index));
  const effectiveInventory = mergeCanvasLayers(ordered.flatMap((layer) => layerInventory(layer, diagnostics)));
  const canvas = effectiveInventory.filter((record) => record.component === 'canvasapp');
  // A metadata-only layer may rely on another selected layer's executable
  // payload. Diagnose the effective app rather than contradicting its host.
  removeResolvedCanvasDiagnostics(diagnostics, canvas);
  for (const layer of ordered) {
    const records = canvas.filter((record) => record.layer === layer.index && record.level === 'inventory');
    if (records.length)
      diagnostics.push({
        code: 'SOLUTION_CANVAS_INVENTORY',
        inventory: true,
        component: 'canvasapp',
        layer: layer.name,
        count: records.length,
        names: records.slice(0, 20).map((record) => record.name),
        message: `${records.length} canvasapp component(s) are listed as inventory; their executable source is not available.`,
      });
  }
  return {
    inputs,
    layers: ordered,
    diagnostics,
    cache,
    order,
    inventory: effectiveInventory,
    inventoryBudget,
  };
}

function removeResolvedCanvasDiagnostics(diagnostics, canvas) {
  for (let index = diagnostics.length - 1; index >= 0; index--) {
    const diagnostic = diagnostics[index];
    if (
      diagnostic.code === 'SOLUTION_CANVAS_INVENTORY' ||
      (diagnostic.code === 'SOLUTION_CANVAS_MSAPP_MISSING' &&
        canvas.some((record) => record.name === diagnostic.name && record.msapp))
    )
      diagnostics.splice(index, 1);
  }
}

function solutionReadErrorCode(kind) {
  if (kind === 'formula') return 'SOLUTION_FORMULA_INVALID';
  if (kind === 'envvalue') return 'SOLUTION_ENVVAR_INVALID';
  if (kind === 'yaml') return 'SOLUTION_YAML_INVALID';
  return 'SOLUTION_XML_INVALID';
}

/** The scan without the Solutions an organization uninstalled (uninstalledSources): their layers and inventory are left out. */
export function withoutSolutions(scan, names = []) {
  const removed = new Set(
    scan.layers.filter((layer) => names.includes(String(layer.name).toLowerCase())).map((layer) => layer.index),
  );
  if (!removed.size) return scan;
  return {
    ...scan,
    layers: scan.layers.filter((layer) => !removed.has(layer.index)),
    inventory: scan.inventory?.filter((record) => !removed.has(record.layer)),
  };
}

/** Unique names (lower case) of the managed Solution sources that were uninstalled; their files stay, unread. */
export const uninstalledSources = (state) => state.dataverse?.uninstalledSources ?? [];

/** Whether `file` is `root`, lies in that folder or is an entry of that ZIP (`<zip>!/<entry>`). */
const samePathOrBelow = (file, root) =>
  file === root || String(file).startsWith(root + path.sep) || String(file).startsWith(`${root}!/`);

/** Whether a layer brought anything: metadata, a readable manifest, or files the runtime reads outside the scan. */
function layerSupplies(layer, diagnostics) {
  if (layer.documents.length) return true;
  // A YAML Solution without components is one when its solution.yml was read.
  if (layer.format === 'yaml' && !diagnostics.some((d) => d.severity === 'error' && d.source === layer.manifestFile))
    return true;
  try {
    return solutionLayerFiles(layer).length > 0;
  } catch {
    // An archive that cannot be opened supplies nothing; its finding says why.
    return false;
  }
}

/**
 * The finding that explains why a selected root supplied nothing carries the path of that `root`: the error met below it
 * (an absent path, a folder without read permission, a corrupt ZIP, a malformed manifest), or the warning
 * SOLUTION_ROOT_EMPTY when it was read and holds no Solution yet.
 */
function markUnreadRoots(inputs, layers, diagnostics) {
  inputs.forEach(({ input, type }, inputIndex) => {
    if (layers.some((layer) => layer.inputIndex === inputIndex && layerSupplies(layer, diagnostics))) return;
    const [cause] = diagnostics
      .filter((d) => d.severity === 'error' && !d.inventory && !d.root && samePathOrBelow(d.source, input))
      .sort((a, b) => compare(a.source, b.source));
    if (cause) cause.root = input;
    else
      diagnostics.push({
        code: 'SOLUTION_ROOT_EMPTY',
        severity: 'warning',
        source: input,
        root: input,
        message:
          type === 'directory'
            ? `The directory holds no Solution: ${input} has no Other/Solution.xml, solutions/*/solution.yml or metadata XML (name a Solution ZIP by its own path).`
            : `The file holds no Solution part: ${input}.`,
      });
  });
}

const failedLoad = (d) => d.severity === 'error' || Boolean(d.root);

/** The scan findings a status and preflight show: what failed to load, and each root that holds no Solution. */
export const loaderFindings = (scan) => (scan?.diagnostics ?? []).filter((d) => failedLoad(d) && !d.inventory);

/** The selected roots that were read and hold no Solution; the runtime starts without them. */
export const emptyRoots = (scan) =>
  (scan?.diagnostics ?? []).filter((d) => d.root && d.severity !== 'error').map((d) => d.root);

/**
 * Refuses a scan with a root that could not be read, naming each path: the runtime would otherwise start without its
 * tables. A root that was read and is empty starts. Hosts call it for their first scan; a later scan is judged by
 * assertReloadableScan. Reports skip it and list the finding.
 */
export function assertReadableRoots(scan) {
  const failed = scan.diagnostics.filter((d) => d.root && d.severity === 'error');
  if (!failed.length) return;
  const reasons = failed.map((d) =>
    (d.message.includes(d.source) ? d.message : `${d.source}: ${d.message}`).replace(/\.$/, ''),
  );
  throw new DataError(
    `Solution root cannot be read: ${reasons.join('; ')}. Correct the configured Solution folders.`,
    400,
    failed[0].code,
    { diagnostics: failed.map(({ code, source, message }) => ({ code, source, message })) },
  );
}

/**
 * The reload guard both hosts call before any state changes: a scan with a failure the last accepted scan did not have (a
 * root renamed, unreadable or emptied mid-checkout, malformed XML) is rejected, so registrations, portal and
 * metadata stay as they were. Startup accepts other findings (malformed XML), which do not block later reloads, unless such
 * a finding is now all that is left of a root.
 */
export function assertReloadableScan(previous, next) {
  if (!previous || !next) return;
  const key = (d) => `${d.code}|${d.source ?? ''}|${d.layer ?? ''}|${d.name ?? ''}|${d.root ?? ''}`;
  const known = new Set(previous.diagnostics.filter(failedLoad).map(key));
  const added = next.diagnostics.filter((d) => failedLoad(d) && !known.has(key(d)));
  if (added.length)
    throw new DataError(
      'Source reload rejected: ' + added.map((d) => (d.code + ' ' + (d.source ?? d.name ?? '')).trim()).join('; '),
      409,
      'SOURCE_RELOAD_REJECTED',
      { diagnostics: added.map(({ code, source, message }) => ({ code, source, message })) },
    );
}

/**
 * The inventory records of one ordered layer (one per component and name; see solution-inventory.mjs), stamped with
 * the layer and its format, plus Solution.xml root components without a source and missing dependencies. Pushes one
 * diagnostic per inventory-level component kind (`inventory: true`).
 */
function layerInventory(layer, diagnostics) {
  const format = layer.format ?? 'xml';
  const records = mergeInventory(
    layer.documents.flatMap((doc) =>
      (doc.facts.inventory ?? []).map((record) => ({
        ...record,
        solution: layer.name,
        layer: layer.index,
        source: doc.file,
        format,
      })),
    ),
  );
  const find = (type, schemaName, id) => {
    const component = COMPONENT_BY_TYPE[type];
    const key = id ? norm(id).replace(/[{}]/g, '') : null;
    return records.find(
      (record) =>
        (!component || record.component === component) &&
        ((key && record.id === key) || (schemaName && record.name.toLowerCase() === norm(schemaName))),
    );
  };
  addLayerRootComponents(layer, records, find, format);
  addMissingInventoryDependencies(layer, records, find);
  reportLayerInventory(layer, records, diagnostics);
  return records;
}

function addLayerRootComponents(layer, records, find, format) {
  for (const root of layer.solution?.rootComponents ?? []) {
    const component = COMPONENT_BY_TYPE[root.type];
    if (
      !component ||
      ['table', 'environmentvariable', 'webresource', 'customcontrol'].includes(component) ||
      !(root.schemaName ?? root.id)
    )
      continue;
    const existing = find(root.type, root.schemaName, root.id);
    if (existing) existing.root = true;
    else
      records.push({
        ...inventoryRecord({
          component,
          id: root.id,
          name: root.schemaName ?? root.id,
          solution: layer.name,
          layer: layer.index,
          source: layer.manifestFile ?? layer.dir,
          format,
        }),
        root: true,
        sourceMissing: true,
      });
  }
}

function addMissingInventoryDependencies(layer, records, find) {
  for (const { required, dependent } of layer.solution?.missingDependencies ?? []) {
    const record = dependent && find(dependent.type, dependent.schemaName, dependent.id);
    if (record)
      record.dependencies.push({
        component: COMPONENT_BY_TYPE[required.type] ?? `type:${required.type}`,
        name: required.schemaName ?? required.id ?? '',
        missing: true,
      });
  }
}

function reportLayerInventory(layer, records, diagnostics) {
  reportEmptyYamlLayer(layer, records, diagnostics);
  reportInventoryKinds(layer, records, diagnostics);
  reportInventoryRecords(layer, records, diagnostics);
}

function reportEmptyYamlLayer(layer, records, diagnostics) {
  // A YAML solution whose component folders load nothing (no table, option set, relationship, environment variable,
  // connection reference, app or listed component) would run as an empty organization: it blocks strict preflight.
  const FACTS = [
    'entities',
    'relationships',
    'optionSets',
    'envDefinitions',
    'envValues',
    'connectionReferences',
    'apps',
    'appMaps',
  ];
  if (
    layer.format === 'yaml' &&
    !records.length &&
    !layer.documents.some((doc) => doc.facts?.plugins || FACTS.some((key) => doc.facts?.[key]?.length))
  )
    diagnostics.push({
      code: 'SOLUTION_YAML_EMPTY',
      severity: 'error',
      status: 'missing',
      layer: layer.name,
      source: layer.manifestFile ?? layer.dir,
      message: `The YAML solution ${layer.name} loads no component from its folders; check solutioncomponents.yml and the component folders.`,
    });
}

function reportInventoryKinds(layer, records, diagnostics) {
  const kinds = new Map();
  for (const record of records)
    if (record.level === 'inventory')
      kinds.set(record.component, [...(kinds.get(record.component) ?? []), record.name]);
  for (const [component, names] of kinds)
    diagnostics.push({
      code: inventoryCode(component),
      inventory: true,
      component,
      layer: layer.name,
      count: names.length,
      names: names.slice(0, 20),
      message: `${names.length} ${component} component(s) are listed as inventory; Paqvilo does not host or execute them.${inventoryNote(component)}`,
    });
}

function reportInventoryRecords(layer, records, diagnostics) {
  for (const record of records) {
    if (record.component === 'canvasapp' && !record.msapp && !record.sourceMissing)
      diagnostics.push({
        code: 'SOLUTION_CANVAS_MSAPP_MISSING',
        inventory: true,
        layer: layer.name,
        name: record.name,
        message: 'The Solution declares a canvas app without its .msapp file.',
      });
    for (const diagnostic of record.diagnostics ?? [])
      diagnostics.push({ ...diagnostic, inventory: true, layer: layer.name, name: record.name });
  }
}

/**
 * Definition-before-extension: a layer that exports the full definition of a table
 * (primary key plus the standard system columns) precedes layers that export only
 * columns or a shell of that table. Independent roots keep their listed order, and
 * independent Solutions inside one root are ordered by name.
 */
function orderSolutionLayers(layers, { order = 'explicit', diagnostics = [] } = {}) {
  const definitionsOf = (members) => {
    const full = new Set(),
      partial = new Set();
    for (const layer of members)
      for (const doc of layer.documents ?? [])
        for (const entity of doc.facts.entities ?? []) (entity.fullDefinition ? full : partial).add(entity.logicalName);
    for (const name of full) partial.delete(name);
    return { full, partial };
  };
  // Stable topological sort; `tie` orders independent nodes, cycles fall back to it.
  const sort = (nodes, definitions, tie, describe, tieName) => {
    const before = new Map(nodes.map((node) => [node, new Set()]));
    for (const a of nodes)
      for (const b of nodes)
        if (a !== b && [...definitions.get(a).full].some((name) => definitions.get(b).partial.has(name)))
          before.get(b).add(a);
    const placed = [];
    const done = new Set();
    while (placed.length < nodes.length) {
      const ready = nodes
        .filter((node) => !done.has(node) && [...before.get(node)].every((dep) => done.has(dep)))
        .sort(tie);
      let next = ready[0];
      if (next === undefined) {
        next = nodes.filter((node) => !done.has(node)).sort(tie)[0];
        diagnostics.push({
          code: 'SOLUTION_ORDER_CYCLE',
          layer: describe(next),
          message: `Solution layers define and extend each other's tables; the remaining layers keep ${tieName} order.`,
        });
      }
      done.add(next);
      placed.push(next);
    }
    return placed;
  };
  const inputs = [...new Set(layers.map((layer) => layer.inputIndex))].sort((a, b) => a - b);
  const membersOf = (input) => layers.filter((layer) => layer.inputIndex === input);
  const inputOrder =
    order === 'derived'
      ? sort(
          inputs,
          new Map(inputs.map((input) => [input, definitionsOf(membersOf(input))])),
          (a, b) => a - b,
          (input) => membersOf(input)[0].input,
          'the listed',
        )
      : inputs;
  const result = [];
  for (const input of inputOrder) {
    const members = membersOf(input);
    result.push(
      ...sort(
        members,
        new Map(members.map((layer) => [layer, definitionsOf([layer])])),
        (a, b) => compare(a.name.toLowerCase(), b.name.toLowerCase()) || compare(a.dir, b.dir),
        (layer) => layer.dir,
        'name',
      ),
    );
  }
  return result;
}

// ---- Merge layers into one schema

// Documented columns read by portal code (Microsoft Dataverse table reference pages).
const ENVIRONMENT_TABLE_COLUMNS = {
  environmentvariabledefinition: [
    'environmentvariabledefinitionid:primarykey',
    'schemaname:nvarchar:100',
    'displayname:nvarchar:100',
    'description:memo:2000',
    'defaultvalue:memo:2000',
    'type:picklist',
    'isrequired:bit',
    'secretstore:picklist',
    'valueschema:memo:2000',
    'statecode:state',
    'statuscode:status',
  ],
  environmentvariablevalue: [
    'environmentvariablevalueid:primarykey',
    'environmentvariabledefinitionid:lookup',
    'schemaname:nvarchar:100',
    'value:memo:2000',
    'statecode:state',
    'statuscode:status',
  ],
};

const SIMPLE_TYPES = {
  memo: 'textarea',
  ntext: 'textarea',
  bit: 'boolean',
  boolean: 'boolean',
  picklist: 'number',
  state: 'number',
  status: 'number',
  int: 'number',
  decimal: 'number',
  float: 'number',
  money: 'number',
  datetime: 'date',
  lookup: 'lookup',
  customer: 'lookup',
  owner: 'lookup',
};

// Metadata without a Solution folder structure (an unzipped Solution, an empty root): the top-level folders it was read
// from, for the source watcher. Undefined for an unpacked Solution, whose folders are known.
const looseFolders = (layer) =>
  layer.loose
    ? [
        ...new Set(
          layer.files
            .map((file) => path.relative(layer.dir, file.path).split(path.sep))
            .filter((parts) => parts.length > 1)
            .map(([folder]) => folder),
        ),
      ]
    : undefined;

/** Combine ordered layers: later layers replace earlier column definitions and table properties they export. */
// The modules whose code builds a schema from scanned facts: a stored schema is reused only by the same code.
const SCHEMA_BUILDERS = [
  'solution-schema.mjs',
  'solution-standard.mjs',
  'solution-inventory.mjs',
  'solution-process-files.mjs',
  'solution-formulas.mjs',
  'solution-xml.mjs',
  'exact-numeric.mjs',
];
let schemaBuilderDigest;
const builderDigest = () => {
  if (schemaBuilderDigest) return schemaBuilderDigest;
  const hash = createHash('sha256').update(SCHEMA_PARSER_ID);
  for (const name of SCHEMA_BUILDERS) hash.update('\0').update(readFileSync(new URL(name, import.meta.url)));
  schemaBuilderDigest = hash.digest('hex');
  return schemaBuilderDigest;
};
// Everything buildSolutionSchema reads besides the side files of contentFingerprint: the scan order, diagnostics and
// inventory, each layer's identity, and each document's identity and content hash. Parsed facts are a function of a
// document's bytes (hash), its classification and SCHEMA_PARSER_ID, so they are covered without being serialized.
const schemaInputKey = (scan, lcid) => {
  const hash = createHash('sha256').update(JSON.stringify([builderDigest(), lcid, scan.order ?? null]));
  hash.update(JSON.stringify(scan.diagnostics ?? [])).update(JSON.stringify(scan.inventory ?? []));
  for (const layer of scan.layers) {
    const { files = [], documents = [], ...identity } = layer;
    hash.update(JSON.stringify([identity, files.length]));
    for (const document of documents) {
      for (const key of Object.keys(document)) if (key !== 'facts') hash.update(JSON.stringify([key, document[key]]));
      hash.update('\0');
    }
  }
  return 'schema:' + hash.digest('hex');
};
// Stored parts: the root with empty maps, then one part per table, relationship and option set.
const SPLIT_SCHEMA_MAPS = ['tables', 'relationships', 'optionSets'];
const splitSchema = (schema) => {
  const root = { ...schema };
  for (const key of SPLIT_SCHEMA_MAPS) root[key] = {};
  return [
    root,
    ...SPLIT_SCHEMA_MAPS.flatMap((key) => Object.entries(schema[key]).map(([name, value]) => [key, name, value])),
  ];
};
const joinSchema = ([root, ...parts]) => {
  for (const [key, name, value] of parts) root[key][name] = value;
  return root;
};

/** The merged schema of a scan. With a persistent scan cache an unchanged scan reuses its stored schema across
 * restarts (keyed by schemaInputKey); contentFingerprint is always recomputed, as side files are outside the scan.
 * `sideHashes`: solutionSideFileHashes of the same layers, shared with the other importers of one load. */
export function buildSolutionSchema(
  scan,
  { lcid = 1033, sideHashes = solutionSideFileHashes(scan.layers, scan.cache) } = {},
) {
  const schema = scan.cache?.file
    ? scan.cache.deriveValue(schemaInputKey(scan, lcid), () => compileSolutionSchema(scan, { lcid }), {
        split: splitSchema,
        join: joinSchema,
      })
    : compileSolutionSchema(scan, { lcid });
  schema.contentFingerprint = solutionContentFingerprint(scan.layers, { lcid, sideHashes });
  return schema;
}

function compileSolutionSchema(scan, { lcid }) {
  const diagnostics = [...(scan.diagnostics ?? [])];
  const tables = {};
  const relationships = {};
  const optionSets = {};
  const envDefinitions = {};
  const envValues = {};
  const connectionReferences = {};
  const imageConfigs = {};
  const fingerprint = createHash('sha256');
  const ensureTable = (name, origin) =>
    (tables[name] ??= {
      logicalName: name,
      attributes: {},
      labels: {},
      collectionLabels: {},
      sources: [],
      layers: [],
      origin,
    });
  for (const layer of scan.layers) {
    const resolveFormula = solutionFormulaResolver(layer.documents, diagnostics);
    for (const doc of layer.documents) {
      fingerprint
        .update(doc.file)
        .update('\0')
        .update(doc.hash ?? '')
        .update('\0');
      const { facts } = doc;
      if (facts.recovered)
        diagnostics.push({
          code: 'SOLUTION_XML_RECOVERED',
          source: doc.file,
          count: facts.recovered,
          message:
            'The XML has unbalanced elements; unclosed elements were closed at their parent so metadata could be read. Correct the source file.',
        });
      mergeSolutionDocument(layer, doc, resolveFormula, {
        diagnostics,
        ensureTable,
        relationships,
        optionSets,
        envDefinitions,
        envValues,
        connectionReferences,
        imageConfigs,
      });
    }
  }
  for (const [key, canStoreFullImage] of Object.entries(imageConfigs)) {
    const [entity, attribute] = key.split('.');
    const column = tables[entity]?.attributes?.[attribute];
    if (column?.type === 'image') column.canStoreFullImage = canStoreFullImage;
  }
  addEnvironmentTables(envDefinitions, ensureTable);
  const standardCount = addStandardRelationships(scan, tables, relationships);
  // Notes: enabling them on a table (HasRelatedNotes) creates the one-to-many relationship
  // <table>_Annotations from the table to annotation.objectid (navigation objectid_<table>),
  // the relationship that notes table permissions name (adx_parentrelationship); exports omit it.
  const annotationCount = addInferredTableRelationships(tables, relationships, {
    enabled: 'relatedNotes',
    suffix: '_Annotations',
    referencingEntity: 'annotation',
    referencingAttribute: 'objectid',
    navigationPrefix: 'objectid_',
    sourceField: 'relatedNotesFile',
    marker: 'relatedNotes',
  });
  // Document management: enabling it on a table (IsDocumentManagementEnabled) creates two system
  // one-to-many relationships from the table: <table>_SharePointDocumentLocations to
  // sharepointdocumentlocation.regardingobjectid, as the Learn table references show for knowledgearticle,
  // mspp_website and adx_portalcomment, and <table>_SharePointDocuments to sharepointdocument.regardingobjectid.
  // Both navigate as regardingobjectid_<table> and cascade Assign, Delete, Merge, Reparent, Share and Unshare, not
  // Archive or RollupView (hosted session F7, 2026-11-27, relationships-1795734331127.json: IsCustomRelationship false,
  // RelationshipBehavior 0). Tables that already have such a relationship keep theirs.
  const documentCascade = {
    assign: 'Cascade',
    delete: 'Cascade',
    archive: 'NoCascade',
    merge: 'Cascade',
    reparent: 'Cascade',
    share: 'Cascade',
    unshare: 'Cascade',
    rollupView: 'NoCascade',
  };
  const documentRelationship = (suffix, referencingEntity) => ({
    enabled: 'documentManagement',
    suffix,
    referencingEntity,
    referencingAttribute: 'regardingobjectid',
    navigationPrefix: 'regardingobjectid_',
    sourceField: 'documentManagementFile',
    marker: 'documentManagement',
    // The regarding column is a multi-table lookup: a value names its table, and a bare id names no record of this one.
    facts: { cascade: documentCascade, isCustomRelationship: false, polymorphic: true },
  });
  const documentLocationCount = addInferredTableRelationships(
    tables,
    relationships,
    documentRelationship('_SharePointDocumentLocations', 'sharepointdocumentlocation'),
  );
  const documentCount = addInferredTableRelationships(
    tables,
    relationships,
    documentRelationship('_SharePointDocuments', 'sharepointdocument'),
  );
  registerRelationshipTables(relationships, ensureTable);
  resolveTableIdentities(tables);
  resolveRelationshipDefaults(relationships, tables, diagnostics);
  const targets = relationshipTargets(relationships);
  const environmentVariables = environmentVariableFacts(envDefinitions, envValues, diagnostics, lcid);
  return {
    lcid,
    layers: scan.layers.map((layer) =>
      compact({
        index: layer.index,
        input: layer.input,
        dir: layer.dir,
        type: layer.type,
        format: layer.format,
        looseFolders: looseFolders(layer),
        manifestFile: layer.format === 'yaml' ? layer.manifestFile : undefined,
        solution: layer.name,
        // The manifest's identity, for the solution and publisher rows a loaded organization lists.
        manifest: Boolean(layer.solution?.uniqueName),
        names: layer.solution?.names,
        version: layer.solution?.version,
        managed: layer.solution?.managed,
        publisherUniqueName: layer.solution?.publisherUniqueName,
        publisherNames: layer.solution?.publisherNames,
        publisherPrefix: layer.solution?.publisherPrefix,
        publisherOptionValuePrefix: layer.solution?.publisherOptionValuePrefix,
        rootComponents: layer.solution?.rootComponents,
        processes: processesOf(layer),
        files: layer.files.length,
        documents: layer.documents.length,
      }),
    ),
    order: scan.order,
    tables,
    relationships,
    optionSets,
    environmentVariables,
    connectionReferences: Object.values(connectionReferences).sort((a, b) =>
      compare(norm(a.logicalName), norm(b.logicalName)),
    ),
    targets: Object.fromEntries(
      Object.entries(targets).map(([key, set]) => [
        key,
        [...set].sort(/* NOSONAR: preserve default string coercion */),
      ]),
    ),
    diagnostics,
    standardRelationships: standardCount,
    documentLocationRelationships: documentLocationCount,
    documentRelationships: documentCount,
    annotationRelationships: annotationCount,
    fingerprint: fingerprint.digest('hex'),
    // Set by buildSolutionSchema, which is the only caller: a fingerprint computed here would be overwritten there.
    contentFingerprint: null,
    ...securityDefinitions(scan.inventory ?? [], {
      managed: new Set(
        scan.layers.filter((l) => String(l.solution?.managed) === '1').map((l) => String(l.name).toLowerCase()),
      ),
    }),
  };
}

function addEnvironmentTables(envDefinitions, ensureTable) {
  if (!Object.keys(envDefinitions).length) return;
  for (const [name, columns] of Object.entries(ENVIRONMENT_TABLE_COLUMNS)) {
    const table = ensureTable(name, 'dataverse-reference');
    const reference = standardTable(name).reference;
    if (!table.sources.includes(reference)) table.sources.push(reference);
    for (const column of columns) {
      const [attribute, type, maxLength] = column.split(':');
      table.attributes[attribute] ??= compact({
        name: attribute,
        type,
        maxLength: num(maxLength),
        labels: {},
        source: reference,
        sources: [reference],
      });
    }
  }
}

function addStandardRelationships(scan, tables, relationships) {
  let count = 0;
  if (scan.layers.length)
    for (const relationship of standardRelationships()) {
      const key = relationship.schemaName.toLowerCase();
      const sides =
        relationship.type === 'one-to-many'
          ? [relationship.referencingEntity, relationship.referencedEntity]
          : [relationship.entity1, relationship.entity2];
      if (!relationships[key] && sides.some((side) => tables[side])) {
        relationships[key] = { ...relationship, sources: [relationship.source] };
        count++;
      }
    }
  return count;
}

function addInferredTableRelationships(tables, relationships, config) {
  let count = 0;
  for (const table of Object.values(tables)) {
    if (table[config.enabled] !== true) continue;
    const schemaName = `${table.logicalName}${config.suffix}`;
    const existing = Object.values(relationships).some(
      (relationship) =>
        relationship.type === 'one-to-many' &&
        relationship.referencingEntity === config.referencingEntity &&
        relationship.referencingAttribute === config.referencingAttribute &&
        relationship.referencedEntity === table.logicalName,
    );
    if (existing || relationships[schemaName.toLowerCase()]) continue;
    relationships[schemaName.toLowerCase()] = {
      schemaName,
      type: 'one-to-many',
      referencingEntity: config.referencingEntity,
      referencedEntity: table.logicalName,
      referencingAttribute: config.referencingAttribute,
      referencingNavigation: `${config.navigationPrefix}${table.logicalName}`,
      referencedNavigation: schemaName,
      source: table[config.sourceField],
      sources: [table[config.sourceField]],
      [config.marker]: true,
      ...(config.facts ? structuredClone(config.facts) : {}),
    };
    count++;
  }
  return count;
}

function registerRelationshipTables(relationships, ensureTable) {
  for (const relationship of Object.values(relationships)) {
    if (relationship.type === 'one-to-many') {
      ensureTable(relationship.referencingEntity, 'relationship');
      ensureTable(relationship.referencedEntity, 'relationship');
    } else {
      ensureTable(relationship.entity1, 'relationship');
      ensureTable(relationship.entity2, 'relationship');
      ensureTable(relationship.intersectEntity, 'intersect').isIntersect = true;
    }
  }
}

function resolveTableIdentities(tables) {
  for (const table of Object.values(tables)) resolveTableIdentity(table);
}

function resolveTableIdentity(table) {
  const standard = standardTable(table.logicalName);
  resolveEntitySet(table, standard);
  resolvePrimaryId(table, standard);
  resolvePrimaryName(table, standard);
  table.schemaComplete = Boolean(table.completeFile);
  table.completeness = table.schemaComplete
    ? {
        complete: true,
        source: table.completeFile,
        reason: table.isVirtual
          ? 'A selected layer exports this virtual table with its primary key; virtual tables have no standard system columns.'
          : 'A selected layer exports the primary key and every standard system column of this table.',
      }
    : { complete: false, reason: tableCompletenessReason(table) };
}

function resolveEntitySet(table, standard) {
  const intersectSet = table.isIntersect && customIntersectSetName(table.logicalName);
  if (table.entitySet) table.entitySetSource = 'solution';
  else if (table.logicalCollectionName) {
    table.entitySet = table.logicalCollectionName;
    table.entitySetSource = 'solution-collection-name';
  } else if (standard) {
    table.entitySet = standard.entitySet;
    table.entitySetSource = 'dataverse-reference';
    table.entitySetReference = standard.reference;
  } else if (intersectSet) {
    table.entitySet = intersectSet;
    table.entitySetSource = 'intersect';
  } else {
    table.entitySet = pluralizeEntitySetName(table.logicalName);
    table.entitySetSource = 'pluralized';
  }
}

function resolvePrimaryId(table, standard) {
  if (table.primaryIdAttribute) table.primaryIdSource = 'solution';
  else if (standard) {
    table.primaryIdAttribute = standard.primaryIdAttribute;
    table.primaryIdSource = 'dataverse-reference';
  } else if (table.isActivity) {
    table.primaryIdAttribute = 'activityid';
    table.primaryIdSource = 'solution-activity';
  } else {
    table.primaryIdAttribute = table.logicalName + 'id';
    table.primaryIdSource = 'convention';
  }
}

function resolvePrimaryName(table, standard) {
  if (table.primaryNameAttribute) table.primaryNameSource = 'solution';
  else if (standard?.primaryNameAttribute) {
    table.primaryNameAttribute = standard.primaryNameAttribute;
    table.primaryNameSource = 'dataverse-reference';
  }
}

function tableCompletenessReason(table) {
  if (!table.layers.length)
    return "No selected layer exports this table's definition; it is known only from relationships.";
  if (table.layers.every((entry) => entry.unmodified))
    return 'The selected layers include this table unmodified, without its columns; its columns are unknown locally.';
  return "The selected layers export only part of this table's columns (no layer contains the primary key and all standard system columns).";
}

function resolveRelationshipDefaults(relationships, tables, diagnostics) {
  for (const relationship of Object.values(relationships)) {
    if (relationship.type === 'one-to-many') resolveOneToManyDefaults(relationship, tables);
    else resolveManyToManyDefaults(relationship, tables, diagnostics);
  }
}

function resolveOneToManyDefaults(relationship, tables) {
  relationship.referencedAttribute ??= tables[relationship.referencedEntity].primaryIdAttribute;
  relationship.referencingNavigation ??=
    multiTableNavigation(relationship) ??
    relationship.referencingAttributeSchemaName ??
    relationship.referencingAttribute;
  relationship.referencedNavigation ??= relationship.schemaName;
}

function resolveManyToManyDefaults(relationship, tables, diagnostics) {
  const self = relationship.entity1 === relationship.entity2;
  if (!relationship.attribute1 || !relationship.attribute2) {
    if (self)
      diagnostics.push({
        code: 'SOLUTION_SELF_INTERSECTION_INFERRED',
        entity: relationship.entity1,
        source: relationship.source,
        relationship: relationship.schemaName,
        message:
          'Self-reference intersection columns use the idone/idtwo convention because this XML omits explicit attributes; verify against source FetchXML or live metadata.',
      });
    relationship.intersectAttributesInferred = true;
  }
  const pk1 = tables[relationship.entity1].primaryIdAttribute,
    pk2 = tables[relationship.entity2].primaryIdAttribute;
  relationship.attribute1 ??= self ? pk1 + 'one' : pk1;
  relationship.attribute2 ??= self ? pk2 + 'two' : pk2;
  relationship.navigation1 ??= relationship.schemaName;
  relationship.navigation2 ??= relationship.schemaName;
  const intersect = tables[relationship.intersectEntity];
  for (const [attribute, target] of [
    [relationship.attribute1, relationship.entity1],
    [relationship.attribute2, relationship.entity2],
  ])
    intersect.attributes[attribute] ??= {
      name: attribute,
      type: 'uniqueidentifier',
      requiredLevel: 'systemrequired',
      labels: {},
      intersectTarget: target,
      source: relationship.source,
      sources: [relationship.source],
    };
}

function relationshipTargets(relationships) {
  const targets = {};
  for (const relationship of Object.values(relationships)) {
    if (relationship.type !== 'one-to-many') continue;
    const key = relationship.referencingEntity + '/' + relationship.referencingAttribute;
    if (!targets[key]) targets[key] = new Set();
    targets[key].add(relationship.referencedEntity);
  }
  return targets;
}

/** The variables of the merged definitions and values (by lower-case schema name), with the labels of `lcid`. */
export function environmentVariableFacts(envDefinitions, envValues, diagnostics, lcid) {
  const variables = Object.values(envDefinitions)
    .sort((a, b) => compare(norm(a.schemaName), norm(b.schemaName)))
    .map((definition) => {
      const value = envValues[norm(definition.schemaName)];
      return compact({
        schemaName: definition.schemaName,
        displayName: pickLabel(definition.labels, lcid) ?? definition.defaultDisplayName,
        description: pickLabel(definition.descriptionLabels, lcid),
        type: definition.type,
        defaultValue: definition.defaultValue,
        isRequired: definition.isRequired,
        secretStore: definition.secretStore,
        valueSchema: definition.valueSchema,
        source: definition.source,
        managed: definition.managed,
        value: value?.value,
        valueId: value?.valueId,
        valueSource: value?.source,
        valueManaged: value?.managed,
      });
    });
  for (const [name, value] of Object.entries(envValues))
    if (!envDefinitions[name])
      diagnostics.push({
        code: 'SOLUTION_ENVVAR_VALUE_ORPHANED',
        source: value.source,
        schemaName: value.schemaName,
        message: 'An exported environment variable value has no definition in the selected layers.',
      });
  return variables;
}

function mergeSolutionDocument(layer, doc, resolveFormula, state) {
  const { facts } = doc;
  for (const entity of facts.entities ?? []) mergeEntityFacts(entity, layer, doc, resolveFormula, state);
  for (const relationship of facts.relationships ?? []) {
    const key = relationship.schemaName.toLowerCase();
    const previous = state.relationships[key];
    state.relationships[key] = {
      ...relationship,
      source: doc.file,
      sources: [...(previous?.sources ?? []), doc.file],
    };
  }
  for (const optionSet of facts.optionSets ?? []) {
    const earlier = state.optionSets[norm(optionSet.name)];
    const sources = earlier ? { sources: [...(earlier.sources ?? [earlier.source]), doc.file] } : {};
    state.optionSets[norm(optionSet.name)] = {
      ...mergeLayerOptionSet(earlier, optionSet),
      source: doc.file,
      ...sources,
      ...managedMark(layer, earlier),
    };
  }
  const placeOf = (earlier) => ({ source: doc.file, layer: layer.index, ...managedMark(layer, earlier) });
  for (const definition of facts.envDefinitions ?? []) {
    const key = norm(definition.schemaName);
    state.envDefinitions[key] = { ...definition, ...placeOf(state.envDefinitions[key]) };
  }
  for (const value of facts.envValues ?? []) {
    const key = norm(value.schemaName);
    state.envValues[key] = { ...value, ...placeOf(state.envValues[key]) };
  }
  // Solution connection references (Customizations.xml <connectionreferences>, YAML connectionreferences/): the later
  // layer replaces the fields it exports. Deployment profiles bind their connection ids (solution-data.mjs).
  for (const config of facts.imageConfigs ?? [])
    state.imageConfigs[`${config.entity}.${config.attribute}`] = config.canStoreFullImage;
  for (const reference of facts.connectionReferences ?? []) {
    const key = norm(reference.logicalName);
    state.connectionReferences[key] = {
      ...state.connectionReferences[key],
      ...reference,
      ...placeOf(state.connectionReferences[key]),
    };
  }
}

function mergeEntityFacts(entity, layer, doc, resolveFormula, { ensureTable, diagnostics }) {
  const table = ensureTable(entity.logicalName, 'solution');
  table.origin = 'solution';
  if (!table.sources.includes(doc.file)) table.sources.push(doc.file);
  table.layers.push({
    layer: layer.index,
    solution: layer.name,
    file: doc.file,
    fullDefinition: Boolean(entity.fullDefinition),
    attributes: entity.attributes.length,
    ...(entity.unmodified ? { unmodified: true } : {}),
  });
  mergeEntityNames(table, entity, doc, diagnostics);
  mergeEntityProperties(table, entity, doc.file);
  Object.assign(table.labels, entity.labels);
  Object.assign(table.collectionLabels, entity.collectionLabels);
  if (Object.keys(entity.descriptionLabels ?? {}).length)
    table.descriptionLabels = { ...table.descriptionLabels, ...entity.descriptionLabels };
  if (entity.fullDefinition && !table.completeFile) table.completeFile = doc.file;
  mergeEntityAttributes(table, entity, doc.file, resolveFormula);
  mergeEntityKeys(table, entity, doc.file);
}

function mergeEntityNames(table, entity, doc, diagnostics) {
  if (entity.schemaName) table.schemaName = entity.schemaName;
  if (entity.entitySetName) {
    if (table.entitySet && table.entitySet !== entity.entitySetName)
      diagnostics.push({
        code: 'SOLUTION_MAPPING_OVERRIDE',
        entity: entity.logicalName,
        source: doc.file,
        previous: table.entitySet,
        message: 'A later metadata layer changes the entity set name.',
      });
    table.entitySet = entity.entitySetName;
    table.entitySetFile = doc.file;
  }
  if (entity.logicalCollectionName) table.logicalCollectionName = entity.logicalCollectionName;
  if (entity.primaryIdAttribute) {
    table.primaryIdAttribute = entity.primaryIdAttribute;
    table.primaryIdFile = doc.file;
  }
  if (entity.primaryNameAttribute) {
    table.primaryNameAttribute = entity.primaryNameAttribute;
    table.primaryNameFile = doc.file;
  }
}

function mergeEntityProperties(table, entity, file) {
  if (entity.ownership) table.ownership = entity.ownership;
  if (entity.tableType !== undefined) table.tableType = entity.tableType;
  if (entity.grid !== undefined) table.grid = entity.grid;
  if (entity.dataSourceId !== undefined) table.dataSourceId = entity.dataSourceId;
  if (entity.dataProviderId !== undefined) table.dataProviderId = entity.dataProviderId;
  if (entity.changeTrackingEnabled !== undefined) table.changeTrackingEnabled = entity.changeTrackingEnabled;
  if (entity.isOptimisticConcurrencyEnabled !== undefined)
    table.isOptimisticConcurrencyEnabled = entity.isOptimisticConcurrencyEnabled;
  if (entity.isAuditEnabled !== undefined) table.isAuditEnabled = entity.isAuditEnabled;
  if (entity.isCustomizable !== undefined) table.isCustomizable = entity.isCustomizable;
  if (entity.isActivity !== undefined) table.isActivity = entity.isActivity;
  if (entity.documentManagement !== undefined) {
    table.documentManagement = entity.documentManagement;
    table.documentManagementFile = file;
  }
  if (entity.relatedNotes !== undefined) {
    table.relatedNotes = entity.relatedNotes;
    table.relatedNotesFile = file;
  }
  if (entity.isIntersect) table.isIntersect = true;
  if (entity.isVirtual !== undefined) table.isVirtual = entity.isVirtual;
}

function mergeEntityAttributes(table, entity, file, resolveFormula) {
  for (const attribute of entity.attributes) {
    const resolved = resolveFormula(entity.logicalName, attribute, file);
    if (resolved.formulaDefinitionSource && !table.sources.includes(resolved.formulaDefinitionSource))
      table.sources.push(resolved.formulaDefinitionSource);
    const previous = table.attributes[attribute.name];
    const optionSet =
      previous?.optionSet && resolved.optionSet ? mergeLayerOptionSet(previous.optionSet, resolved.optionSet) : null;
    table.attributes[attribute.name] = {
      ...resolved,
      ...(optionSet ? { optionSet } : {}),
      source: file,
      sources: [
        ...new Set([
          ...(previous?.sources ?? []),
          file,
          ...(resolved.formulaDefinitionSource ? [resolved.formulaDefinitionSource] : []),
        ]),
      ],
    };
  }
}

/**
 * A later layer's copy of an option set (global, or a column's local one) over the earlier layers: Dataverse keeps every
 * option an imported solution defines and does not remove options another solution introduced
 * (https://learn.microsoft.com/power-platform/alm/how-managed-solutions-merged#merge-choice-columns-options). Options,
 * states and statuses are merged by value: the later layer's definition of a value replaces the earlier one and keeps
 * the later order; a value only an earlier layer defines stays after the value that preceded it there.
 */
function mergeLayerOptionSet(earlier, later) {
  if (!earlier) return later;
  const merged = { ...later };
  for (const key of ['options', 'states', 'statuses']) {
    const values = mergeLayerOptions(earlier[key], later[key]);
    if (values) merged[key] = values;
  }
  return merged;
}

function mergeLayerOptions(earlier = [], later = []) {
  if (!earlier.length) return later.length ? later : undefined;
  const result = [...later];
  let anchor = -1;
  for (const option of earlier) {
    const index = result.findIndex((entry) => entry.value === option.value);
    if (index >= 0) anchor = index;
    else result.splice(++anchor, 0, option);
  }
  return result;
}

function mergeEntityKeys(table, entity, file) {
  // A later layer replaces the keys it exports again; other keys stay.
  for (const key of entity.keys ?? []) {
    table.keys ??= {};
    const previous = table.keys[key.name];
    table.keys[key.name] = { ...key, source: file, sources: [...(previous?.sources ?? []), file] };
  }
}

/**
 * Exported column facts behind the platform's AttributeMetadata (entity-grid-data echoes
 * them per record): the column's own properties and its local or global option set.
 */
function columnMetadataFacts(tableName, attribute, globalSet) {
  if (attribute.implicit || attribute.intersectTarget) return undefined;
  const {
    source: _s, // NOSONAR: binding is excluded from the rest object or is a placeholder
    sources: _ss, // NOSONAR: binding is excluded from the rest object or is a placeholder
    name: _n, // NOSONAR: binding is excluded from the rest object or is a placeholder
    formulaDefinitionSource: _fs, // NOSONAR: binding is excluded from the rest object or is a placeholder
    formulaDefinitionFileName: _ff, // NOSONAR: binding is excluded from the rest object or is a placeholder
    optionSet,
    ...facts
  } = attribute;
  const set =
    optionSet ??
    (globalSet && !globalSet.dynamic ? (({ source: _gs, sourceKind: _k, ...rest }) => rest)(globalSet) : undefined);
  return { ...facts, ...(set ? { optionSet: set } : {}), customTable: !standardTable(tableName) };
}

/** Field definition used by forms, the Web API policy and persisted mapping metadata. */
export function fieldDefinition(
  schema,
  tableName,
  attribute,
  { lcid = schema.lcid ?? 1033, provenance = true, diagnostics } = {},
) {
  const table = schema.tables[tableName];
  const labelText = (labels, fallback) => pickLabel(labels, lcid) ?? fallback;
  const { states, statuses, options } = fieldOptions(attribute, labelText);
  const globalSet = attribute.optionSetName
    ? (schema.optionSets[norm(attribute.optionSetName)] ?? standardOptionSet(attribute.optionSetName))
    : null;
  appendGlobalOptions(options, globalSet, labelText, attribute);
  if (attribute.optionSetName && !options.length && !globalSet?.dynamic)
    diagnostics?.push({
      code: 'SOLUTION_OPTIONSET_UNRESOLVED',
      file: attribute.source,
      entity: tableName,
      field: attribute.name,
      optionSetName: attribute.optionSetName,
      message: `Global option set ${attribute.optionSetName} is not available in the selected solution roots.`,
    });
  const type = !options.length && globalSet?.dynamic ? 'entityname' : (attribute.type ?? 'nvarchar');
  const lookupTargets = lookupTargetsFor(schema, tableName, attribute, type);
  const appDefault = attribute.appDefaultValue;
  const defaultValue = fieldDefault(type, appDefault);
  const optionSetType = fieldOptionSetType(attribute, globalSet);
  return {
    name: attribute.name,
    ...(attribute.validForCreate !== undefined ? { validForCreate: attribute.validForCreate } : {}),
    ...(attribute.validForUpdate !== undefined ? { validForUpdate: attribute.validForUpdate } : {}),
    label: labelText(attribute.labels, attribute.name),
    dataverseType: type,
    ...fieldOptionNameFacts(attribute, globalSet),
    ...(states.length ? { states } : {}),
    ...(statuses.length ? { statuses } : {}),
    type: SIMPLE_TYPES[type] ?? 'text',
    required: ['required', 'systemrequired', 'applicationrequired'].includes(attribute.requiredLevel),
    maxLength: attribute.maxLength || undefined,
    ...(options.length || ['picklist', 'state', 'status'].includes(type) ? { options } : {}),
    ...compact({
      schemaName: attribute.schemaName,
      requiredLevel: attribute.requiredLevel,
      validForRead: attribute.validForRead,
      precision: attribute.precision,
      precisionSource: attribute.precisionSource,
      minValue: attribute.minValue,
      maxValue: attribute.maxValue,
      format: attribute.format,
      dateTimeBehavior: attribute.dateTimeBehavior,
      autoNumberFormat: attribute.autoNumberFormat,
      isSecured: attribute.isSecured || undefined,
      canStoreFullImage: attribute.canStoreFullImage,
      defaultValue,
      optionSetType,
      targets: lookupTargets,
      isPrimaryId: table?.primaryIdAttribute === attribute.name || undefined,
      isPrimaryName: table?.primaryNameAttribute === attribute.name || undefined,
      attributeOf: attribute.attributeOf,
      implicit: attribute.implicit,
      ...(provenance ? fieldProvenanceFacts(tableName, attribute, globalSet) : {}),
    }),
  };
}

function fieldOptionNameFacts(attribute, globalSet) {
  if (!attribute.optionSetName) return {};
  return {
    optionSetName: attribute.optionSetName,
    optionSetSource: globalSet?.source,
    ...(globalSet?.sourceKind ? { optionSetSourceKind: globalSet.sourceKind } : {}),
    ...(!attribute.optionSet?.options?.length && globalSet?.open ? { optionSetOpen: true } : {}),
    ...(globalSet?.dynamic ? { optionSetDynamic: true } : {}),
  };
}

function fieldProvenanceFacts(tableName, attribute, globalSet) {
  return {
    source: attribute.source,
    sources: attribute.sources?.length > 1 ? attribute.sources : undefined,
    columnMetadata: columnMetadataFacts(tableName, attribute, globalSet),
  };
}

// A choices (multi-select) option's labels in every exported language when it has more than one: the choices control's
// option metadata lists each of them (hosted F2: LocalizedLabels carry the 1033 and 1031 labels).
const languageLabels = (attribute, labels) =>
  /^multiselect/i.test(attribute.type ?? '') && Object.keys(labels ?? {}).length > 1 ? { labels: { ...labels } } : {};

function fieldOptions(attribute, labelText) {
  const states = (attribute.optionSet?.states ?? []).map((o) => ({
    value: o.value,
    label: labelText(o.labels, String(o.value)),
    defaultStatus: o.defaultStatus,
    invariantName: o.invariantName,
  }));
  const statuses = (attribute.optionSet?.statuses ?? []).map((o) => ({
    value: o.value,
    label: labelText(o.labels, String(o.value)),
    state: o.state,
  }));
  const options = (attribute.optionSet?.options ?? [])
    .map((o) => ({
      value: o.value,
      label: labelText(o.labels, String(o.value)),
      ...languageLabels(attribute, o.labels),
    }))
    .concat(states, statuses);
  return { states, statuses, options };
}

function appendGlobalOptions(options, globalSet, labelText, attribute) {
  if (!options.length && globalSet)
    options.push(
      ...(globalSet.options ?? []).map((o) => ({
        value: o.value,
        label: labelText(o.labels, String(o.value)),
        ...languageLabels(attribute, o.labels),
      })),
    );
}

function lookupTargetsFor(schema, tableName, attribute, type) {
  const sourceLookupTargets =
    schema.targets[tableName + '/' + attribute.name] ??
    (attribute.intersectTarget ? [attribute.intersectTarget] : undefined) ??
    (['lookup', 'owner'].includes(type) ? STANDARD_LOOKUP_TARGETS[attribute.name] : undefined);
  // Solution relationships can name the abstract owner table. Owner columns
  // resolve to the concrete user/team targets, unlike ordinary lookup columns.
  return type === 'owner' && sourceLookupTargets?.includes('owner')
    ? [
        ...new Set(
          sourceLookupTargets.flatMap((target) => (target === 'owner' ? STANDARD_LOOKUP_TARGETS.ownerid : [target])),
        ),
      ]
    : sourceLookupTargets;
}

/* NOSONAR: mixed return values are part of the contract */ function fieldDefault(type, appDefault) {
  if (['bit', 'boolean'].includes(type) && /^[01]$/.test(appDefault ?? '')) return appDefault === '1';
  if (
    ['picklist', 'multiselectpicklist', 'state', 'status'].includes(type) &&
    /^-?\d+$/.test(appDefault ?? '') &&
    appDefault !== '-1'
  )
    return Number(appDefault);
}

function fieldOptionSetType(attribute, globalSet) {
  if (attribute.optionSet)
    return { bit: 'boolean', state: 'state', status: 'status' }[attribute.optionSet.type] ?? 'local';
  if (globalSet || attribute.optionSetName) return 'global';
}

function addDeclaredPrimaryFields(fields, table, options) {
  // A selected layer may extend a base table without repeating the base
  // attribute definitions. Its declared primary columns still exist. Keep
  // these narrow declarations distinct from a complete inferred schema.
  for (const [name, dataverseType, source] of [
    [table.primaryIdAttribute, 'primarykey', table.primaryIdSource],
    [table.primaryNameAttribute, 'nvarchar', table.primaryNameSource],
  ])
    if (name && source && source !== 'convention')
      fields[name] ??= {
        name,
        dataverseType,
        ...(options.provenance === false ? {} : { source: `${source}-primary-declaration` }),
      };
}

/** All field definitions of a table, adding Dataverse columns never written to solution XML when the table is complete. */
export function tableFields(schema, tableName, options = {}) {
  const table = schema.tables[tableName];
  if (!table) return {};
  const fields = {};
  for (const attribute of Object.values(table.attributes))
    fields[attribute.name] = fieldDefinition(schema, tableName, attribute, options);
  addDeclaredPrimaryFields(fields, table, options);
  // Implicit Dataverse columns (versionnumber) exist on stored tables, not on virtual ones.
  if (table.schemaComplete && !table.isVirtual)
    for (const [name, column] of Object.entries(IMPLICIT_SYSTEM_COLUMNS))
      fields[name] ??= options.provenance === false ? (({ source, ...rest }) => rest)(column) : { ...column };
  return fields;
}

/**
 * The column values Dataverse fills on create when a row omits them: the two-option and choice
 * AppDefaultValue of the table's columns. The create pipeline (DataStore.createRecord through the
 * solution mapping's recordDefaults) and seeded rows (seedRecordDefaults) share this table.
 */
export function tableColumnDefaults(attributes) {
  const defaults = {};
  for (const a of Object.values(attributes ?? {})) {
    const raw = a.appDefaultValue;
    if (['bit', 'boolean'].includes(a.type) && /^[01]$/.test(raw ?? '')) defaults[a.name] = raw === '1';
    else if (a.type === 'picklist' && /^-?\d+$/.test(raw ?? '') && raw !== '-1') defaults[a.name] = Number(raw);
  }
  return defaults;
}

const isoSecond = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
/**
 * Rows a data pack or preset seeds bypass the create pipeline; give them what Dataverse sets on
 * create: `createdon`/`modifiedon` (the seeding time) on tables that export them, the column
 * default of omitted Yes/No and choice columns (AppDefaultValue), a state with its default status
 * reason, and autonumber values ({SEQNUM:n} from seed 1000 in row order; `sequences` receives the
 * next value per `table.column`, the DataStore's autoNumberSequences). A store gives its own `stamp`. Explicit values
 * (including null) are kept. Returns new row arrays.
 */
function seedRecordDefaults(
  tables,
  schema,
  { now = Date.now(), stamp = isoSecond(now), sequences = {}, owned = false } = {},
) {
  if (!schema?.tables || !tables) return tables;
  const out = {};
  for (const [name, rows] of Object.entries(tables)) {
    const attributes = schema.tables[name]?.attributes;
    if (!attributes || (!Array.isArray(rows) && !recordSourceOf(rows))) {
      out[name] = rows;
      continue;
    }
    const defaults = Object.entries(tableColumnDefaults(attributes));
    // Historical seed rows get deterministic sequence numbers only; random/time components are assigned on create.
    const autonumbers = Object.values(attributes).filter(
      (a) =>
        /\{SEQNUM:\d+\}/.test(a.autoNumberFormat ?? '') && !/\{(?:RANDSTRING|DATETIMEUTC):/.test(a.autoNumberFormat),
    );
    const states = attributes.statecode?.optionSet?.states ?? [];
    if (
      owned &&
      !defaults.length &&
      !autonumbers.length &&
      !states.length &&
      !attributes.createdon &&
      !attributes.modifiedon
    ) {
      out[name] = rows;
      continue;
    }
    // A stream stays one, so that its rows are read once. The numbers of the sequences are due when this returns.
    const seeded = recordSourceOf(rows) && !autonumbers.length ? projectRecordSource : materializeRecordSource;
    out[name] = seeded(rows, (row) =>
      seedRecordDefaultRow(row, { owned, defaults, states, attributes, autonumbers, name, sequences, stamp }),
    );
  }
  return out;
}

function seedRecordDefaultRow(row, { owned, defaults, states, attributes, autonumbers, name, sequences, stamp }) {
  if (!row || typeof row !== 'object') return row;
  let next = owned ? row : { ...row };
  next = applySeedColumnDefaults(next, row, defaults);
  next = applySeedStateDefaults(next, row, states, attributes);
  next = applySeedAutonumbers(next, row, autonumbers, name, sequences);
  next = applySeedTimestampDefaults(next, row, attributes, stamp);
  return next;
}

function assignSeedValue(current, original, key, value) {
  if (current === original) current = { ...original };
  current[key] = value;
  return current;
}

function applySeedColumnDefaults(next, original, defaults) {
  for (const [column, value] of defaults)
    if (!Object.hasOwn(next, column)) next = assignSeedValue(next, original, column, value);
  return next;
}

function applySeedStateDefaults(next, original, states, attributes) {
  if (states.length && !Object.hasOwn(next, 'statecode')) next = assignSeedValue(next, original, 'statecode', 0);
  const statusOf = (state) => states.find((entry) => entry.value === Number(state))?.defaultStatus;
  if (
    states.length &&
    attributes.statuscode &&
    !Object.hasOwn(next, 'statuscode') &&
    statusOf(next.statecode) !== undefined
  )
    next = assignSeedValue(next, original, 'statuscode', statusOf(next.statecode));
  return next;
}

function applySeedAutonumbers(next, original, autonumbers, name, sequences) {
  for (const attribute of autonumbers) {
    if (next[attribute.name] != null && next[attribute.name] !== '') continue;
    const key = `${name}.${attribute.name}`;
    const value = Number(sequences[key] ?? 1000);
    sequences[key] = value + 1;
    next = assignSeedValue(
      next,
      original,
      attribute.name,
      attribute.autoNumberFormat.replace(/\{SEQNUM:(\d+)\}/g, (_all, width) =>
        String(value).padStart(Number(width), '0'),
      ),
    );
  }
  return next;
}

function applySeedTimestampDefaults(next, original, attributes, stamp) {
  if (attributes.createdon && !Object.hasOwn(next, 'createdon'))
    next = assignSeedValue(next, original, 'createdon', stamp);
  if (attributes.modifiedon && !Object.hasOwn(next, 'modifiedon'))
    next = assignSeedValue(next, original, 'modifiedon', next.createdon ?? stamp);
  return next;
}

/** A preset body with seeded tables; autonumber counters continue in its settings. */
export function seedPresetBody(body, schema, options = {}) {
  if (!body?.tables || !schema?.tables) return body;
  const sequences = { ...body.settings?.autoNumberSequences };
  const tables = seedRecordDefaults(body.tables, schema, { ...options, sequences });
  return {
    ...body,
    tables,
    ...(Object.keys(sequences).length ? { settings: { ...body.settings, autoNumberSequences: sequences } } : {}),
  };
}
