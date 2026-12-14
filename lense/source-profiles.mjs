// A profile selects already checked-out files. The catalogue, extension modules and
// credentials keep their original anchors, even when a selected worktree contains copies.
import path from 'node:path';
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
  const relative = path.isAbsolute(original) ? path.relative(selection.repo, original) : original;
  return containedSourcePath(selection.root, relative, label);
}

function selectPortal(site, worktree, label) {
  if (!site.source) throw new Error(`${label} requires a site source folder.`);
  const sourceDir = selectedPath(worktree, site.source, label);
  // A code site's effective export may itself be a link.
  const portal = portalSourceDir(sourceDir);
  if (portal !== sourceDir) containedSourcePath(worktree.root, path.relative(worktree.root, portal), label);
  site.sourceDir = sourceDir;
}

function selectSolutions(site, worktree, label) {
  if (!site.mirage?.solutionRoots?.length) throw new Error(`${label} requires a non-empty mirage.solutionRoots list.`);
  const solutionRoots = site.mirage.solutionRoots.map((root) => selectedPath(worktree, root, label));
  site.mirage = { ...site.mirage, solutionRoots };
}

function selectPlugins(site, worktree, label, configDir) {
  const builds = site.mirage?.pluginAssemblyBuilds;
  if (!builds)
    throw new Error(
      `${label} requires a trusted mirage.pluginAssemblyBuilds directory. Debug sources do not select DLLs.`,
    );
  const original = path.resolve(configDir, builds);
  // A profile may relocate an existing trust decision only within the same repository.
  const relative = path.relative(worktree.repo, original);
  containedSourcePath(worktree.repo, relative, label);
  const pluginAssemblyBuilds = containedSourcePath(worktree.root, relative, label);
  site.mirage = { ...site.mirage, pluginAssemblyBuilds, selectedPluginRoot: worktree.root };
}

const selectComponent = { portal: selectPortal, solutions: selectSolutions, plugins: selectPlugins };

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
    selectComponent[component](site, worktree, label, configDir);
    sourceSelection[component] = { ...worktree };
  }
  return { site, sourceRoot, sourceSelection };
}
