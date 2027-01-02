// A profile selects already checked-out files. The catalogue, extension modules and
// credentials keep their original anchors, even when a selected worktree contains copies.
import fs from 'node:fs';
import path from 'node:path';
import { realLocalPath } from './local-file.mjs';
import { containedSourcePath, resolveSourceWorktree } from './source-worktree.mjs';
import { portalSourceDir } from './portal-model.mjs';

export function sourceProfileName(site, envName, opts = {}) {
  if (opts.project && opts['source-profile'] && opts['source-profile'] !== 'default')
    throw new Error(
      'Choose --project for project-file paths or --source-profile for a catalogue site. They cannot be combined.',
    );
  if (opts.project) return null;
  const environment = !opts.url && Object.hasOwn(site.environments ?? {}, envName) ? site.environments[envName] : null;
  const name = opts['source-profile'] ?? environment?.sourceProfile ?? site.sourceProfile;
  return name == null || name === 'default' ? null : name;
}

function selectedPath(selection, original, label) {
  const relative = path.isAbsolute(original) ? relativeToRepo(selection.repo, original) : null;
  return containedSourcePath(selection.root, relative ?? original, label);
}

function selectPortal(site, worktree, label) {
  if (!site.source) throw new Error(`${label} requires a site source folder.`);
  const sourceDir = selectedPath(worktree, site.source, label);
  // A code site's effective export may itself be a link.
  const portal = portalSourceDir(sourceDir);
  if (portal !== sourceDir) containedSourcePath(worktree.root, path.relative(worktree.root, portal), label);
  site.sourceDir = sourceDir;
}

// Git reports canonical checkout paths. Match an alias of the repo itself but leave the suffix
// (including missing directories or links) for validation in the selected worktree.
function relativeToRepo(repo, original) {
  const relative = path.relative(repo, original);
  if (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) return relative;
  for (let at = original; at !== path.dirname(at); at = path.dirname(at)) {
    if (fs.existsSync(at) && path.relative(repo, realLocalPath(at)) === '') return path.relative(at, original);
  }
  return null;
}

function selectSolutions(site, worktree, label, { sourceRoot }) {
  if (!site.mirage?.solutionRoots?.length) throw new Error(`${label} requires a non-empty mirage.solutionRoots list.`);
  const solutionRoots = site.mirage.solutionRoots.map((root) => {
    // A sibling path starts at the configured checkout. Rebase it only if it lands inside the selected repo.
    const original = /^\.\.(?:[\\/]|$)/.test(root) ? path.resolve(sourceRoot, root) : root;
    return selectedPath(worktree, original, label);
  });
  site.mirage = { ...site.mirage, solutionRoots };
}

function selectPlugins(site, worktree, label, { configDir }) {
  const builds = site.mirage?.pluginAssemblyBuilds;
  if (!builds)
    throw new Error(
      `${label} requires a trusted mirage.pluginAssemblyBuilds directory. Debug sources do not select DLLs.`,
    );
  const original = path.resolve(configDir, builds);
  // A profile may relocate an existing trust decision only within the same repository.
  const relative = relativeToRepo(worktree.repo, original) ?? original;
  containedSourcePath(worktree.repo, relative, label);
  const pluginAssemblyBuilds = containedSourcePath(worktree.root, relative, label);
  site.mirage = { ...site.mirage, pluginAssemblyBuilds, selectedPluginRoot: worktree.root };
}

const selectComponent = { portal: selectPortal, solutions: selectSolutions, plugins: selectPlugins };

/** Only sourceRoot entries follow a checkout. Plain paths keep their anchor at the configuration file. */
export function mapPluginSources(sources, resolve) {
  const relocate = (entry) => (typeof entry === 'string' ? entry : resolve(entry.sourceRoot));
  const relocateAll = (entries) => (Array.isArray(entries) ? entries.map(relocate) : relocate(entries));
  const { folders, exclude } = sources;
  return folders
    ? { ...sources, folders: relocateAll(folders), ...(exclude && { exclude: relocateAll(exclude) }) }
    : relocateAll(sources);
}

// The same repo can have separate selected branches for builds, Solutions and the portal.
// Prefer the selected build's checkout when the source belongs to more than one.
function selectPluginSources(site, sourceRoot, selection) {
  const sources = site.mirage?.pluginAssemblySources;
  if (!sources) return;
  const { plugins, solutions, portal } = selection;
  const selected = [plugins, solutions, portal].filter(Boolean);
  const pluginAssemblySources = mapPluginSources(sources, (folder) => {
    const original = path.resolve(sourceRoot, folder);
    for (const worktree of selected) {
      const relative = relativeToRepo(worktree.repo, original);
      if (relative != null) return containedSourcePath(worktree.root, relative, 'mirage.pluginAssemblySources');
    }
    // Parallel sets of sibling repositories can use the same ../Solution/src layout in each checkout.
    const anchor = portal ?? solutions ?? plugins;
    return path.resolve(anchor?.root ?? sourceRoot, folder);
  });
  site.mirage = { ...site.mirage, pluginAssemblySources };
}

export function selectProfile(catalogue, original, name, opts, personalSource) {
  const { configDir, sourceRoot } = catalogue;
  if (name == null) return { site: original, sourceRoot };
  if (!Object.hasOwn(original.sourceProfiles ?? {}, name))
    throw new Error(
      `Unknown source profile "${name}". Choose ${[...Object.keys(original.sourceProfiles ?? {}), 'default'].join(', ')}.`,
    );
  if (original.mirage?.project)
    throw new Error(
      `Source profile "${name}" cannot override mirage.project. Select --project explicitly or use --source-profile default.`,
    );
  const profile = original.sourceProfiles[name];
  const site = { ...original };
  const sourceSelection = { name };
  // Use one snapshot per checkout selection within this launch, never across launches.
  const worktrees = catalogue.worktrees ?? new Map();
  for (const [component, spec] of Object.entries(profile)) {
    if (component === 'portal' && (opts.source || personalSource)) continue;
    if (component === 'solutions' && opts['solution-root']?.length) continue;
    const label = `sourceProfiles.${name}.${component}`;
    const key = JSON.stringify([spec.repo, spec.branch, spec.worktree]);
    if (!worktrees.has(key)) worktrees.set(key, resolveSourceWorktree(spec, { configDir, sourceRoot, label }));
    const worktree = worktrees.get(key);
    selectComponent[component](site, worktree, label, catalogue);
    sourceSelection[component] = { ...worktree };
  }
  selectPluginSources(site, sourceRoot, sourceSelection);
  return { site, sourceRoot, sourceSelection };
}
