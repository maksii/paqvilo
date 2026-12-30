import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

/** Where Mirage processes announce themselves and where the toolkit records the ones it started. */
export function miragePaths(cfg = null, args = {}) {
  let directory;
  if (args.config) directory = path.dirname(path.resolve(args.config));
  else if (args.project) directory = path.dirname(path.resolve(args.project));
  else directory = process.cwd();
  const stateDir = cfg?.stateDir ?? path.join(directory, '.paqvilo');
  return {
    discoveryRoot: path.join(stateDir, 'simulator'),
    ownershipFile: path.join(stateDir, 'mirage', 'sessions.json'),
    logRoot: path.join(stateDir, 'mirage', 'logs'),
  };
}

// Windows names one file in any letter case: a drive path takes the case the disk has, a missing one stays as written.
function onDisk(_key, value) {
  if (process.platform !== 'win32' || typeof value !== 'string' || !/^[a-z]:[\\/]/i.test(value)) return value;
  try {
    const real = fs.realpathSync.native(value);
    return real.toLowerCase() === value.toLowerCase() ? real : value;
  } catch {
    return value;
  }
}

const hash = (text) => createHash('sha256').update(text).digest('hex').slice(0, 24);

// Saved rows stay in a folder named by the binding. Earlier versions hashed the paths as they were written, so a
// folder they made under that name is still the one of this spelling.
function savedBinding(cfg, binding) {
  const written = hash(JSON.stringify(binding));
  const onDiskKey = hash(JSON.stringify(binding, onDisk));
  if (written === onDiskKey || !cfg.stateDir) return onDiskKey;
  const root = path.join(cfg.stateDir, 'simulator');
  const saved = [root, path.join(root, 'organizations')].some((folder) =>
    fs.existsSync(path.join(folder, cfg.siteName, 'sources', written)),
  );
  return saved ? written : onDiskKey;
}

// Ownership and discovery stay in the catalogue's simulator directory. A source switch must not
// carry persisted rows or a live connection to another environment or checkout. A commit or edit
// in the same branch, on the other hand, is an ordinary reload of that working copy.
export function sourceBinding(cfg, roots = cfg.mirageConfig?.solutionRoots ?? []) {
  const selected = cfg.sourceSelection;
  if (!selected) return null;
  roots ??= [];
  const components = ['portal', 'solutions', 'plugins'].map((key) => {
    const component = selected[key];
    return component && [component.root, component.branch];
  });
  const binding = [
    cfg.configFile,
    cfg.siteName,
    cfg.envName,
    cfg.runtime?.kind ?? 'power-pages',
    cfg.origin,
    selected.name,
    components,
    cfg.sourceDir,
    cfg.mirageConfig?.solutionOrder ?? 'derived',
    cfg.mirageConfig?.solutionOrder === 'explicit'
      ? roots
      : [...roots].sort((left, right) => left.localeCompare(right, 'en')),
    cfg.mirageConfig?.pluginAssemblyBuilds,
  ];
  return savedBinding(cfg, binding);
}

// Some helper runtimes deliberately consume a subset of catalogue settings. Forward
// trusted replacement builds only when a source profile explicitly selected them.
export function selectedPluginSettings(settings) {
  if (!settings?.selectedPluginRoot) return {};
  return { selectedPluginRoot: settings.selectedPluginRoot, pluginAssemblyBuilds: settings.pluginAssemblyBuilds };
}

export function catalogueStateFile(stateRoot, cfg, roots) {
  const group = cfg.site?.organization;
  if (group?.stateFile) return group.stateFile;
  // A change of first tab must not fork a shared checkpoint. Only the organization's Solution and
  // plug-in selections change its data source; retain the full per-site binding for launch checks.
  if (group) {
    const selection = cfg.sourceSelection;
    const binding =
      selection?.solutions || selection?.plugins
        ? sourceBinding(
            {
              ...cfg,
              siteName: group.id,
              envName: null,
              origin: null,
              sourceDir: null,
              sourceSelection: { solutions: selection.solutions, plugins: selection.plugins },
            },
            roots,
          )
        : null;
    return path.join(stateRoot, 'organizations', group.id, ...(binding ? ['sources', binding] : []), 'state.json');
  }
  const key = sourceBinding(cfg, roots);
  return path.join(stateRoot, cfg.siteName, ...(key ? ['sources', key] : []), 'state.json');
}
