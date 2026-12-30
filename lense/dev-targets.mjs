import fs from 'node:fs';
import { assertKnownOptions } from '../mirage/lib/known-options.mjs';
import { isLoopbackUrl } from '../mirage/lib/loopback-url.mjs';
import { CATALOGUE_OPTIONS, loadCatalogue, resolveDevTargets } from './config.mjs';

/** Gives a configuration the port in effect with its linked project file (projectPort). */
export async function applyProjectPort(cfg) {
  const file = cfg?.mirageConfig?.project;
  if (!file || !fs.existsSync(file)) return cfg;
  const { loadProjectConfig, projectPort } = await import('../mirage/lib/project-settings.mjs');
  const port = projectPort(await loadProjectConfig(file, { checkSources: false }), cfg.mirageConfig.port);
  if (port != null) cfg.mirageConfig.port = port;
  return cfg;
}

/** Resolve all dev origins once, before any browser or source model is created. */
export async function loadDevTargets(opts = {}, processEnv = process.env, options = {}) {
  assertKnownOptions('loadDevTargets(options)', opts, CATALOGUE_OPTIONS);
  assertKnownOptions('loadDevTargets(options, env, resolution)', options, ['checkSource', 'resolveSources']);
  const selection = resolveDevTargets(loadCatalogue(opts, processEnv), opts, options);
  // The port tells whether a loopback target is the site's own Mirage (lense/panel.mjs servedByLocalMirage). Lense does
  // not run the project, so a project file that does not load leaves the catalogue's port.
  for (const target of selection.targets)
    if (isLoopbackUrl(target.origin)) await applyProjectPort(target).catch(() => {});
  return selection;
}
