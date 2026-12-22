// The heap `paqvilo mirage serve` gives its runtime. It is a start option of the Node process, so the command that
// starts the process reads it, before the runtime reads its configuration.
import { parseMirageOptions } from '../cli-options.mjs';
import { nodeHeapOption } from './launch-settings.mjs';

async function configuredHeap(args, cwd) {
  const { launchChoices } = await import('./config-keys.mjs');
  let project = null;
  if (args.project) {
    const { loadProjectConfig } = await import('./project-config.mjs');
    project = await loadProjectConfig(args.project, { checkSources: false });
    if (!args.config && !args.site) return launchChoices(args, { project }).nodeHeapMb;
  }
  const { loadCatalogue, resolveMirageConfig } = await import('../../lense/config.mjs');
  const { launchSettingsOf } = await import('./shared-organization.mjs');
  const catalogue = loadCatalogue({ ...args, cwd });
  const siteName =
    args.site ??
    catalogue.settings.values.PAQVILO_SITE ??
    catalogue.root.defaultSite ??
    Object.keys(catalogue.sites)[0];
  const site = catalogue.sites[siteName];
  const cfg = {
    siteName,
    site,
    configFile: catalogue.configFile,
    mirageConfig: resolveMirageConfig(site.mirage, catalogue),
  };
  return (await launchSettingsOf(cfg, args, project)).nodeHeapMb;
}

/** The heap in MB for these `mirage serve` arguments, or null. The runtime reports a mistake in them itself. */
export async function serveHeap(argv, cwd = process.cwd()) {
  try {
    const { values, positionals } = parseMirageOptions(argv);
    if (values.help || (positionals[0] ?? 'serve') !== 'serve') return null;
    const option = nodeHeapOption(values['node-heap']);
    if (option !== undefined) return option;
    return values.source && !values.site ? null : await configuredHeap(values, cwd);
  } catch {
    return null;
  }
}
