// The local corrections of a site (mirage/lib/corrections.mjs) are for Mirage. A page that Lense shows on the hosted site
// is the site's own with the developer's files, so none of them applies there, and the session says so.
import { readCorrections } from '../mirage/lib/corrections.mjs';
import { loadProjectConfig } from '../mirage/lib/project-settings.mjs';

export const hostedCorrectionsText = (configured) =>
  `${configured} local ${configured === 1 ? 'correction is' : 'corrections are'} configured. They are for Mirage only: Lense applies none on a hosted site`;

async function configuredCorrections({ corrections, project }, sourceDir) {
  if (corrections || !project) return corrections;
  const { portals } = await loadProjectConfig(project);
  return portals.find((portal) => portal.sourceDir.toLowerCase() === sourceDir?.toLowerCase())?.corrections;
}

/** What the session of a hosted site says about the local corrections of the site; null when it has none. */
export async function hostedCorrections(cfg) {
  if (cfg.mirage || !cfg.mirageConfig) return null;
  try {
    const corrections = await configuredCorrections(cfg.mirageConfig, cfg.sourceDir);
    if (!corrections?.files.length) return null;
    const configured = (await readCorrections(corrections)).entries.length;
    return { configured, applied: 0, message: hostedCorrectionsText(configured) };
  } catch (error) {
    // Doctor and Mirage refuse these files. The hosted site does not need them.
    return { configured: null, applied: 0, message: `The local corrections cannot be read: ${error.message}` };
  }
}
