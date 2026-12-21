import path from 'node:path';
import { createHash } from 'node:crypto';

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
  return createHash('sha256').update(JSON.stringify(binding)).digest('hex').slice(0, 24);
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
