// The running runtime of a catalogue site that serves no portal. connectRuntime() finds a portal's runtime by its source
// folder; a standalone runtime has none, so it is found by the site its identity document names.
import { catalogueOptions, loadCatalogue } from '../../lense/config.mjs';
import { discoveries } from '../../lense/mirage-status.mjs';
import { miragePaths } from './source-state.mjs';
import { identifyMirage } from '../../lense/mirage-identity.mjs';
import { standaloneCatalogueConfiguration } from '../../lense/standalone-mirage.mjs';

const selectedSite = ({ settings, root, sites }, site) =>
  site ?? settings.values.PAQVILO_SITE ?? root.defaultSite ?? Object.keys(sites)[0];

/** The origin of the running standalone runtime of the selected catalogue site; undefined for a site with a portal. */
export async function standaloneSiteOrigin(selection) {
  const catalogue = loadCatalogue(catalogueOptions(selection));
  const name = selectedSite(catalogue, selection.site);
  const kind = catalogue.sites[name]?.mirage?.runtime?.kind;
  if (!kind || kind === 'power-pages') return undefined;
  const paths = miragePaths(standaloneCatalogueConfiguration(catalogue, name, selection, { resolveSources: false }));
  const recorded = (await discoveries(paths, { probe: false })).map(({ url }) => url);
  const answers = await Promise.all([...new Set(recorded)].map((url) => identifyMirage(url)));
  const serving = answers.filter(({ identity }) => identity?.runtime.site === name).map(({ origin }) => origin);
  if (serving.length > 1)
    throw new Error(`Multiple runtimes serve the site ${name} (${serving.join(', ')}); pass --origin.`);
  if (!serving.length)
    throw new Error(
      `No running runtime discovered for the site ${name}; start it with paqvilo mirage start --site ${name} or pass --origin.`,
    );
  return serving[0];
}

/** The tenant of the selected catalogue site, `{ id, sites, authority }`; null for a site without one. */
export function tenantOf(selection) {
  const catalogue = loadCatalogue(catalogueOptions(selection));
  return catalogue.sites[selectedSite(catalogue, selection.site)]?.tenant ?? null;
}
