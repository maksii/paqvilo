import { printable } from './mirage-identity.mjs';

// A dangling environment reference also needs a diagnostic, even if the profile map is absent.
export function hasSourceProfiles(site) {
  return Boolean(
    site.sourceProfiles || site.sourceProfile || Object.values(site.environments).some((env) => env.sourceProfile),
  );
}

// Sites without a source switch still have a single checkout to inspect. With profiles, even
// environments of the same portal can have independent files or a missing worktree.
export function reportEnvironments(site) {
  const environments = Object.keys(site.environments);
  if (environments.length && hasSourceProfiles(site)) return environments;
  return [site.defaultEnv ?? environments[0]];
}

export function sourceSelectionText(selection, phase = 'next launch') {
  const parts = [];
  for (const name of ['portal', 'solutions', 'plugins']) {
    const component = selection[name];
    if (!component) continue;
    parts.push(`${name} ${component.branch} (${component.dirty ? 'dirty' : 'clean'}) ${component.root}`);
  }
  const details = parts.length ? parts.join('; ') : 'overridden by explicit sources';
  return printable(`source profile ${selection.name} (${phase}): ${details}`);
}

/** Build evidence for explicit selections only. Ordinary Mirage builds retain their optional fallback. */
export async function selectedPluginBuilds({ sourceSelection, mirageConfig, sourceDir }) {
  const root = sourceSelection?.plugins?.root;
  if (!root) return undefined;
  const { resolveSolutionRoots } = await import('../mirage/lib/solution-roots.mjs');
  const { validateSelectedPluginBuilds } = await import('../mirage/lib/solution-metadata.mjs');
  const { roots, order } = sourceDir
    ? await resolveSolutionRoots({ sourceDir, catalogue: mirageConfig })
    : { roots: mirageConfig.solutionRoots, order: mirageConfig.solutionOrder ?? 'derived' };
  return validateSelectedPluginBuilds(roots, mirageConfig.pluginAssemblyBuilds, { root, order });
}
