import { assertKnownOptions } from './known-options.mjs';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { classifySolutionPath } from './solution-documents.mjs';
import { discoverSolutionTrees, scanSolutionSources, SOLUTION_TREE_FOLDER_NAMES } from './solution-schema.mjs';
import { isCatalogFile, SOLUTION_SIDE_FOLDER_NAMES } from './solution-content-fingerprint.mjs';
import { requiredArgument } from './required-argument.mjs';
import { realPath, spellings } from './path-spellings.mjs';
import { repositoryFolder } from '../../lense/git.mjs';

const sameFolder = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

/**
 * The folder of the Git checkout that holds `directory`, or null: the one Git finds for it in this environment, as the
 * Git handling reads it from the files (lense/git.mjs repositoryFolder: from the physical folder upward to the first
 * `.git` entry that Git takes for a repository, and no further than GIT_CEILING_DIRECTORIES or the file system of the
 * folder allow). It is named in the
 * spelling `directory` was given in where one of its parents is that folder, else by its physical path.
 */
async function repositoryRoot(directory) {
  const checkout = repositoryFolder(directory);
  if (!checkout) return null;
  for (let current = directory; ; current = path.dirname(current)) {
    const physical = await fs.realpath(current).catch(() => null);
    if (physical !== null && sameFolder(physical, checkout)) return current;
    if (path.dirname(current) === current) return checkout;
  }
}

/**
 * Discover unpacked Dataverse solution repositories next to a portal source.
 *
 * Starting at the Git repository that contains the portal export (the checkout Git finds for it: a folder outside every
 * checkout, or cut off from one by GIT_CEILING_DIRECTORIES, has no neighbours to read), every sibling
 * directory that holds an unpacked solution (Other/Solution.xml at its root or one
 * level below) is a candidate root. Nothing depends on repository names. The roots
 * are returned in the derived layer order: a root that exports the full definition
 * of a table (primary key and standard system columns) precedes roots that export
 * only columns of that table; independent roots are ordered by name. A candidate whose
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
  // Independent roots keep this order: the same on every file system, without regard to case first.
  const byName = (a, b) => {
    const [left, right] = [a.name.toLowerCase(), b.name.toLowerCase()];
    if (left !== right) return left < right ? -1 : 1;
    if (a.name === b.name) return 0;
    return a.name < b.name ? -1 : 1;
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
 * set layered in derived order (definition before extension, independent roots as listed)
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

// Every folder an import reads, by its name: the metadata scan, the side files, and a YAML repository's own folders.
const RELEVANT_TREE_NAMES = new Set([
  ...SOLUTION_TREE_FOLDER_NAMES,
  ...SOLUTION_SIDE_FOLDER_NAMES,
  'solutions',
  'publishers',
]);
const SKIPPED = /(?:^|[\\/])(?:\.git|\.portalconfig|node_modules|bin|obj|\.paqvilo)(?:[\\/]|$)/i;
// A page or web file folder can have the name of a build folder, and the import reads it.
const SKIPPED_IN_PORTAL = /(?:^|[\\/])(?:\.git|node_modules|\.paqvilo)(?:[\\/]|$)/i;
const BUILD_FOLDER = /[\\/](?:bin|obj)[\\/]/i;
const PORTAL_TEXT_FILE = /\.(?:ya?ml|html?|css|js)$/i;
const PORTAL_CONFIG = /[\\/]\.portalconfig(?:[\\/](.*))?$/i;

const DATA_FILE = /\.(?:xml|json|ya?ml)$/i;
// Code component files: manifests, bundles and every file a control serves (styles, strings, images, fonts, maps).
const CONTROL_CODE_FILE = /\.(?:xml|json|map|m?js|css|resx|html?)$/i;
const CONTROL_MEDIA_FILE = /\.(?:png|jpe?g|gif|svg|webp|ico|bmp|woff2?|ttf|otf|eot)$/i;
const isControlFile = (file) => CONTROL_CODE_FILE.test(file) || CONTROL_MEDIA_FILE.test(file);
// A web resource keeps the name it has in Dataverse, often without an extension. One with an unknown extension has its
// definition beside it; a source file kept in the folder (a .ts file) has none.
const isWebResourceFile = (file) =>
  isControlFile(file) || /\.xslt?$/i.test(file) || !path.extname(file) || fsSync.existsSync(`${file}.data.xml`);
// What the importers read from a folder beside the metadata that classifySolutionPath names.
const FOLDER_FILES = {
  controls: isControlFile,
  webresources: isWebResourceFile,
  powerpagecomponents: (file) => /\.(?:xml|js|sl)$/i.test(file),
  workflows: (file) => DATA_FILE.test(file) || /\.xaml$/i.test(file),
  pluginassemblies: (file) => DATA_FILE.test(file) || /\.dll$/i.test(file),
};

/** Below a Solution folder: a file that an import reads. */
function isSolutionFile(file, segments) {
  const folder = segments[0].toLowerCase();
  if (folder === 'catalogs' || folder === 'assets') return isCatalogFile(segments.join('/'));
  if (Object.hasOwn(FOLDER_FILES, folder)) return FOLDER_FILES[folder](file);
  return DATA_FILE.test(file) || classifySolutionPath(segments.join('/')) !== null;
}

/** `Other/Solution.xml` or `solutions/<name>/solution.yml`, and the folders on the way to them. */
function leadsToManifest([folder, second, third, ...deeper], isFile) {
  if (deeper.length) return false;
  if (/^other$/i.test(folder)) return !third && (!second || /^solution\.xml$/i.test(second));
  if (!/^solutions$/i.test(folder)) return false;
  return third ? /^solution\.ya?ml$/i.test(third) : !(second && isFile);
}

/** Metadata without a Solution folder structure: an unzipped Solution, an empty root, or folders with metadata files. */
function ignoreLooseCandidate(segments, looseFolders, stats) {
  const isFile = Boolean(stats?.isFile());
  // An unzipped Solution has its two files at the root, and a Solution can still be added one level below.
  if (segments.length === 1 && isFile) return !/^(?:solution|customizations)\.xml$/i.test(segments[0]);
  if (!looseFolders.has(segments[0])) {
    if (!ignoreRootCandidate(segments, stats)) return false;
    // Metadata in a new folder, without a manifest.
    if (!RELEVANT_TREE_NAMES.has(segments[1])) return true;
  }
  return isFile && classifySolutionPath(segments.join('/')) === null;
}

function ignoreTreeCandidate(full, candidate, tree, stats, sep) {
  if (full === tree.key) return false;
  if (SKIPPED.test(full.slice(tree.key.length))) return true;
  const segments = full.slice(tree.key.length + 1).split(sep);
  if (RELEVANT_TREE_NAMES.has(segments[0])) return Boolean(stats?.isFile()) && !isSolutionFile(candidate, segments);
  return !tree.looseFolders || ignoreLooseCandidate(segments, tree.looseFolders, stats);
}

function ignoreRootCandidate(segments, stats) {
  const isFile = Boolean(stats?.isFile());
  if (segments.length === 1) return isFile;
  return !leadsToManifest(segments, isFile) && !leadsToManifest(segments.slice(1), isFile);
}

function ignorePortalCandidate(below, stats) {
  if (SKIPPED_IN_PORTAL.test(below)) return true;
  const config = PORTAL_CONFIG.exec(below);
  if (config) return config[1] !== undefined && !/^(?:[^\\/]*\.)?portallanguage\.ya?ml$/i.test(config[1]);
  return BUILD_FOLDER.test(below) && Boolean(stats?.isFile()) && !PORTAL_TEXT_FILE.test(below);
}

function solutionWatchDecision(candidate, stats, context) {
  const { key, within, excluded, written, sources, trees, rootKeys, controlKeys, sep, skipped } = context;
  const full = key(candidate);
  if (excluded.some((dir) => within(full, dir)) || written.some((test) => test(candidate))) return true;
  const controls = controlKeys.find((dir) => within(full, dir));
  if (controls) return skipped(full, controls) || (Boolean(stats?.isFile()) && !isControlFile(full));
  const source = sources.find((dir) => within(full, dir));
  if (source) return ignorePortalCandidate(full.slice(source.length), stats);
  const tree = trees.filter((item) => within(full, item.key)).sort((a, b) => b.key.length - a.key.length)[0];
  if (tree) return ignoreTreeCandidate(full, candidate, tree, stats, sep);
  const root = rootKeys.find((dir) => within(full, dir));
  if (!root || full === root) return false;
  if (skipped(full, root)) return true;
  return ignoreRootCandidate(full.slice(root.length + 1).split(sep), stats);
}

/**
 * chokidar `ignored` predicate limiting solution watching to metadata and declared runtime sources:
 * inside a known solution tree the files the imports read; elsewhere under a root only candidate solution directories
 * and their Other/Solution.xml or solutions/<name>/solution.yml (new layers); below the portal source every file the
 * importer reads.
 */
export function solutionWatchFilter({ sourceDir, roots = [], layers = [], exclude = [], controlTrees = [] }) {
  const sep = path.sep;
  const key = (value) => path.resolve(value).toLowerCase();
  // chokidar reports paths in the spelling a root was given (for example a Windows
  // 8.3 short name), while scanned layer directories are real (long) paths. Every
  // prefix is therefore matched in both spellings.
  const rootPairs = roots.map((root) => ({ given: path.resolve(root), real: realPath(root) }));
  const trees = [];
  const addTree = (dir, looseFolders) =>
    trees.push({ key: dir, looseFolders: looseFolders && new Set(looseFolders.map((name) => name.toLowerCase())) });
  for (const layer of layers.filter((item) => item.type === 'directory')) {
    for (const dir of spellings(layer.dir)) addTree(dir, layer.looseFolders);
    for (const pair of rootPairs) {
      const relative = path.relative(pair.real, path.resolve(layer.dir));
      const inside = relative !== '..' && !relative.startsWith('..' + sep) && !path.isAbsolute(relative);
      if (inside) addTree(key(path.join(pair.given, relative)), layer.looseFolders);
    }
  }
  const sources = sourceDir ? spellings(sourceDir) : [];
  const rootKeys = roots.flatMap((root) => spellings(root));
  // pcf.sources: a build output (or its project folder) where only code component files change the sources.
  const controlKeys = controlTrees.flatMap((tree) => spellings(tree));
  // Runtime output (state, caches) never triggers a source reload: a path, or a predicate such as stateOutputFilter().
  const excluded = exclude.filter((item) => typeof item === 'string' && item).flatMap((item) => spellings(item));
  const written = exclude.filter((item) => typeof item === 'function');
  const within = (full, dir) => full === dir || full.startsWith(dir + sep);
  const skipped = (full, base) => SKIPPED.test(full.slice(base.length));
  // Tool and build directories are skipped below a watched base, never because an
  // ancestor of the base carries such a name (for example a checkout under .paqvilo).
  const context = { key, within, excluded, written, sources, trees, rootKeys, controlKeys, sep, skipped };
  return (candidate, stats) => solutionWatchDecision(candidate, stats, context);
}
