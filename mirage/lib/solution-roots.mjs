import { assertKnownOptions } from './known-options.mjs';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { discoverSolutionTrees, scanSolutionSources } from './solution-schema.mjs';
import { INVENTORY_TREE_DIRS } from './solution-inventory.mjs';
import { requiredArgument } from './required-argument.mjs';

/** The nearest folder at or above `directory` that is a Git repository, or null. */
async function repositoryRoot(directory) {
  for (let current = directory; ; current = path.dirname(current)) {
    try {
      await fs.stat(path.join(current, '.git'));
      return current;
    } catch {
      /* This ancestor is not a readable repository root; continue upward. */
    }
    if (path.dirname(current) === current) return null;
  }
}

/**
 * Discover unpacked Dataverse solution repositories next to a portal source.
 *
 * Starting at the Git repository that contains the portal export, every sibling
 * directory that holds an unpacked solution (Other/Solution.xml at its root or one
 * level below) is a candidate root. Nothing depends on repository names. The roots
 * are returned in the derived layer order: a root that exports the full definition
 * of a table (primary key and standard system columns) precedes roots that export
 * only columns of that table; independent roots keep name order. A candidate whose
 * Solution cannot be read is left out. An explicit order
 * (CLI --solution-root or project configuration) always replaces this discovery.
 */
export async function discoverSolutionRoots(
  sourceDir = requiredArgument('discoverSolutionRoots(sourceDir)', 'a portal source directory'),
  { cacheFile, diagnostics, ...unknown } = {},
) {
  assertKnownOptions('discoverSolutionRoots(sourceDir, options)', unknown, ['cacheFile', 'diagnostics']);
  const current = await repositoryRoot(path.resolve(sourceDir));
  if (!current) return [];
  const container = path.dirname(current);
  // The portal's own repository is skipped even when it is reached through another
  // spelling (junction, symbolic link or Windows 8.3 short name).
  const canonical = (dir) => fs.realpath(dir).catch(() => dir);
  const own = await canonical(current);
  let siblings;
  try {
    siblings = await fs.readdir(container, { withFileTypes: true });
  } catch {
    return [];
  }
  const roots = [];
  const byName = (a, b) => {
    if (a.name < b.name) return -1;
    if (a.name > b.name) return 1;
    return 0;
  };
  for (const entry of siblings
    .filter((e) => e.isDirectory() && !e.isSymbolicLink() && !e.name.startsWith('.'))
    .sort(byName)) {
    const candidate = path.join(container, entry.name);
    if (candidate === current || (await canonical(candidate)) === own) continue;
    if ((await discoverSolutionTrees(candidate)).length) roots.push(candidate);
  }
  if (!roots.length) return roots;
  // Programmatic discovery without an explicit project cache stays read-only.
  const scan = await scanSolutionSources(roots, { cacheFile, order: 'derived' });
  await scan.cache.save({ prune: false });
  diagnostics?.push(...scan.diagnostics.filter((d) => d.code === 'SOLUTION_ORDER_CYCLE'));
  // Nobody selected a neighbouring folder: one that supplies nothing is left out instead of refusing the start.
  const unread = scan.diagnostics.filter((d) => d.root);
  diagnostics?.push(...unread);
  if (roots.length === 1) return unread.length ? [] : roots;
  const ordered = new Set(scan.layers.map((layer) => layer.input));
  for (const { root } of unread) ordered.delete(root);
  return [...ordered];
}

// Direct inspection and standalone runtimes can skip Solution discovery entirely.
export function assertSolutionOrder(order, project) {
  if (order === undefined) return;
  if (project) throw new Error('--solution-order is supplied by the project configuration (solutionOrder).');
  if (!['derived', 'explicit'].includes(order)) throw new Error('--solution-order must be derived or explicit');
}

/**
 * Solution roots of a run, resolved alike by `serve`, `bootstrap-report` and project-less
 * tools: explicit --solution-root values, else the catalogue site's mirage
 * `solutionRoots`, else roots discovered next to the portal repository. The roots are a
 * set layered in derived order (definition before extension, independent roots by name)
 * unless the order is explicit. For either list, `--solution-order` takes precedence
 * over the catalogue site's `solutionOrder`. Discovery always derives its own order.
 */
export async function resolveSolutionRoots({
  sourceDir,
  explicitRoots,
  explicitOrder,
  catalogue,
  cacheFile,
  ...unknown
} = {}) {
  assertKnownOptions('resolveSolutionRoots(options)', unknown, [
    'sourceDir',
    'explicitRoots',
    'explicitOrder',
    'catalogue',
    'cacheFile',
  ]);
  assertSolutionOrder(explicitOrder);
  const listed = explicitRoots?.length ? explicitRoots : catalogue?.solutionRoots;
  if (listed?.length)
    return {
      roots: listed.map((root) => path.resolve(root)),
      order: (explicitOrder ?? catalogue?.solutionOrder) === 'explicit' ? 'explicit' : 'derived',
      source: explicitRoots?.length ? 'cli' : 'catalogue',
    };
  if (sourceDir === undefined)
    requiredArgument(
      'resolveSolutionRoots({ sourceDir })',
      'a portal source directory when no solution roots are given',
    );
  return { roots: await discoverSolutionRoots(sourceDir, { cacheFile }), order: 'derived', source: 'discovered' };
}

// Imported metadata folders, the listed inventory folders (solution-inventory.mjs) and a YAML repository's `solutions` folder.
const RELEVANT_TREE_NAMES = new Set([
  'appmodules',
  'appmodulesitemaps',
  'sitemaps',
  'entities',
  'formulas',
  'entityrelationships',
  'other',
  'optionsets',
  'environmentvariabledefinitions',
  'controls',
  'webresources',
  'appactions',
  'workflows',
  'powerpagecomponents',
  'pluginassemblies',
  'plugintypes',
  'sdkmessageprocessingsteps',
  'sdkmessages',
  'solutions',
  ...INVENTORY_TREE_DIRS,
]);
const RELEVANT_TREE_DIRS = { test: (name) => RELEVANT_TREE_NAMES.has(String(name).toLowerCase()) };
const SKIPPED = /(?:^|[\\/])(?:\.git|\.portalconfig|node_modules|bin|obj|\.paqvilo)(?:[\\/]|$)/i;

// Code component files: manifests, bundles and every file a control serves (styles, strings, images, fonts, maps).
const CONTROL_CODE_FILE = /\.(?:xml|json|map|m?js|css|resx|html?)$/i;
const CONTROL_MEDIA_FILE = /\.(?:png|jpe?g|gif|svg|webp|ico|bmp|woff2?|ttf|otf|eot)$/i;
const CONTROL_FILE = { test: (file) => CONTROL_CODE_FILE.test(file) || CONTROL_MEDIA_FILE.test(file) };

function ignoreTreeCandidate(full, tree, stats, sep) {
  if (full === tree) return false;
  if (SKIPPED.test(full.slice(tree.length))) return true;
  const segments = full.slice(tree.length + 1).split(sep);
  if (!RELEVANT_TREE_DIRS.test(segments[0])) return true;
  if (!stats?.isFile()) return false;
  let relevantFile;
  if (/^(?:controls|webresources)$/i.test(segments[0])) relevantFile = CONTROL_FILE;
  else if (/^(?:powerpagecomponents)$/i.test(segments[0])) relevantFile = /\.(?:xml|js|sl)$/i;
  else relevantFile = /\.(?:xml|json|ya?ml)$/i;
  return !relevantFile.test(full);
}

function ignoreRootCandidate(full, root, stats, sep) {
  if (full === root) return false;
  if (SKIPPED.test(full.slice(root.length))) return true;
  const segments = full.slice(root.length + 1).split(sep);
  if (segments.length === 1) return Boolean(stats?.isFile());
  if (segments.length === 2) return !/^other$/i.test(segments[1]);
  if (segments.length === 3) return !(/^other$/i.test(segments[1]) && /^solution\.xml$/i.test(segments[2]));
  return true;
}

function solutionWatchDecision(candidate, stats, context) {
  const { key, within, excluded, written, sources, treeKeys, rootKeys, controlKeys, sep, skipped } = context;
  const full = key(candidate);
  if (excluded.some((dir) => within(full, dir)) || written.some((test) => test(candidate))) return true;
  const controls = controlKeys.find((dir) => within(full, dir));
  if (controls) return skipped(full, controls) || (Boolean(stats?.isFile()) && !CONTROL_FILE.test(full));
  const source = sources.find((dir) => within(full, dir));
  if (source) return skipped(full, source);
  const tree = treeKeys.filter((dir) => within(full, dir)).sort((a, b) => b.length - a.length)[0];
  if (tree) return ignoreTreeCandidate(full, tree, stats, sep);
  const root = rootKeys.find((dir) => within(full, dir));
  if (!root) return false;
  return ignoreRootCandidate(full, root, stats, sep);
}

/**
 * chokidar `ignored` predicate limiting solution watching to metadata and declared runtime sources:
 * inside a known solution tree Entities, Other, OptionSets, environment variables,
 * Controls and Workflows; elsewhere under a root only
 * candidate solution directories and their Other/Solution.xml (new layers).
 */
export function solutionWatchFilter({ sourceDir, roots = [], layers = [], exclude = [], controlTrees = [] }) {
  const sep = path.sep;
  const key = (value) => path.resolve(value).toLowerCase();
  // chokidar reports paths in the spelling a root was given (for example a Windows
  // 8.3 short name), while scanned layer directories are real (long) paths. Every
  // prefix is therefore matched in both spellings.
  const real = (value) => {
    try {
      return fsSync.realpathSync.native(path.resolve(value));
    } catch {
      return path.resolve(value);
    }
  };
  const spellings = (value) => [...new Set([key(value), key(real(value))])];
  const rootPairs = roots.map((root) => ({ given: path.resolve(root), real: real(root) }));
  const treeKeys = [];
  for (const layer of layers.filter((item) => item.type === 'directory')) {
    treeKeys.push(...spellings(layer.dir));
    for (const pair of rootPairs) {
      const relative = path.relative(pair.real, path.resolve(layer.dir));
      const inside = relative !== '..' && !relative.startsWith('..' + sep) && !path.isAbsolute(relative);
      if (inside) treeKeys.push(key(path.join(pair.given, relative)));
    }
  }
  const sources = sourceDir ? spellings(sourceDir) : [];
  const rootKeys = roots.flatMap(spellings);
  // pcf.sources: a build output (or its project folder) where only code component files change the sources.
  const controlKeys = controlTrees.flatMap(spellings);
  // Runtime output (state, caches) never triggers a source reload: a path, or a predicate such as stateOutputFilter().
  const excluded = exclude.filter((item) => typeof item === 'string' && item).flatMap(spellings);
  const written = exclude.filter((item) => typeof item === 'function');
  const within = (full, dir) => full === dir || full.startsWith(dir + sep);
  const skipped = (full, base) => SKIPPED.test(full.slice(base.length));
  // Tool and build directories are skipped below a watched base, never because an
  // ancestor of the base carries such a name (for example a checkout under .paqvilo).
  const context = { key, within, excluded, written, sources, treeKeys, rootKeys, controlKeys, sep, skipped };
  return (candidate, stats) => solutionWatchDecision(candidate, stats, context);
}
