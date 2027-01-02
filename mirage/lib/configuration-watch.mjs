// Whether the configuration files still say what a runtime was started with, so that status can ask for a restart. The
// options of the command line stay as they were; the catalogue and the project file, each with its personal file,
// are read again. The settings as they act decide (started-configuration.mjs), as for a start and for Setup. Of the settings
// as the files state them, only the names of the changed ones leave this module.
import { loadCatalogue } from '../../lense/config.mjs';
import { runtimeSources } from '../../lense/setup/source-profiles.mjs';
import { extendedProfiles } from './deployment-profiles.mjs';
import { loadProjectConfig } from './project-settings.mjs';
import { startedDigest, startedProject, startedSite } from './started-configuration.mjs';

// Settings of the launcher alone: a running runtime does not depend on them. A service holds the builds it names.
const LAUNCH_ONLY = new Set(['dotnetBuilds', 'preStart', 'startupTimeout', 'profiles', 'browser']);

/** A changed parent is named as well: resolved profiles keep the ones they extend where JSON does not see it. */
const withParents = (config) => ({
  ...config,
  extends: Object.keys(config.profiles).map((id) => [id, extendedProfiles(config, id)]),
});

const comparable = (key, given) => {
  const value = key === 'deploymentProfiles' && given?.profiles ? withParents(given) : given;
  if (value instanceof RegExp) return String(value);
  if (value instanceof Set) return [...value];
  if (value instanceof Map) return [...value.entries()];
  if (value && typeof value === 'object' && !Array.isArray(value))
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : Number(a > b))));
  return value;
};

function settingsOf(values) {
  return Object.fromEntries(
    Object.entries(values)
      .filter(([key, value]) => !LAUNCH_ONLY.has(key) && value !== undefined)
      .map(([key, value]) => [key, JSON.stringify({ [key]: value }, comparable)]),
  );
}

/** The settings of the site as its catalogue states them, by name. */
function statedSite(catalogue, site, selection, { environment, origin, members }) {
  const { site: entry, mirage, sourceSelection } = runtimeSources(catalogue, site, selection);
  const profile = mirage.profiles?.[selection.startupProfileName];
  const { preStart, startupTimeout, ...startupProfile } = profile ?? {}; // NOSONAR: launcher settings are left out
  return settingsOf({
    ...mirage,
    // The resolved profile already carries the services it inherits or replaces.
    companionServices: profile ? undefined : mirage.companionServices,
    source: entry.sourceDir,
    sourceProfile: sourceSelection?.name,
    startupProfile: profile ? startupProfile : undefined,
    environments: { environment, origin },
    organization: members?.length ? members : undefined,
  });
}

function statedProject(project) {
  const { diagnostics, configFile, localFile, ...settings } = project; // NOSONAR: findings and file names are no setting
  return settingsOf(settings);
}

// checkSources: false reads no source folder: only the configuration is compared.
const readProject = ({ args }) => (args.project ? loadProjectConfig(args.project, { checkSources: false }) : null);

function readCatalogue({ args, cwd, site }) {
  if (!site) return null;
  const catalogue = loadCatalogue({
    config: args.config,
    repo: args.repo,
    source: args.source,
    project: args.project,
    cwd,
  });
  const entry = catalogue.sites[site];
  if (!entry) throw new Error('The started site is no longer configured.');
  if (args.profile && !Object.hasOwn(entry.mirage?.profiles ?? {}, args.profile))
    throw new Error('The started profile is no longer configured.');
  return catalogue;
}

/** `{ digest, stated }` of the files: what decides, and the settings by name in each of them. */
function startedWith({ catalogue, project }, { site, selection }) {
  const form = catalogue ? startedSite(catalogue, site, { project, selection }) : startedProject(project);
  return {
    digest: startedDigest(form),
    stated: [
      ...(catalogue ? [statedSite(catalogue, site, selection, form)] : []),
      ...(project ? [statedProject(project)] : []),
      // The files can stay as they are while a program that the runtime holds was built again.
      { dotnetBuilds: JSON.stringify(form.identity.companionBuilds) },
    ],
  };
}

const changedNames = (before, after) =>
  [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((name) => before[name] !== after[name]);

async function changesSince(read, started) {
  let now;
  try {
    now = await read();
  } catch {
    return { changed: true, loadable: false, settings: [] };
  }
  if (now.digest === started.digest) return { changed: false, settings: [] };
  const names = new Set(started.stated.flatMap((settings, index) => changedNames(settings, now.stated[index])));
  return { changed: true, settings: [...names].sort((a, b) => a.localeCompare(b)) };
}

/** A file that the start did not read, such as the catalogue of a site name without one, is null. */
const ifReadable = async (read) => {
  try {
    return await read();
  } catch {
    return null;
  }
};

/**
 * The check of one start: resolves to `{ changed, settings }`, and to `loadable: false` when the files can no longer be
 * read (a restart would be refused). Null when the start read no configuration file.
 * @param {{ args: Record<string, any>, cwd: string, site?: string|null, selection?: Record<string, any> }} options
 */
export async function watchConfiguration({ args, cwd, site = null, selection }) {
  // The arguments as typed at start: the command changes them later.
  const given = { args: { ...args }, cwd, site };
  const sources = selection ?? {
    explicitSourceProfile: args['source-profile'],
    explicitSource: args.source,
    customOrigin: Boolean(args.origin),
  };
  given.selection = { ...sources, env: sources.env ?? args.env, startupProfileName: args.profile };
  const readers = { catalogue: readCatalogue, project: readProject };
  for (const [name, read] of Object.entries(readers)) if (!(await ifReadable(() => read(given)))) delete readers[name];
  const read = async () =>
    startedWith(
      { catalogue: await readers.catalogue?.(given), project: (await readers.project?.(given)) ?? null },
      given,
    );
  const started = Object.keys(readers).length ? await ifReadable(read) : null;
  if (!started) return null;
  let pending = null;
  // Requests that arrive together share one reading of the files.
  return () => (pending ??= changesSince(read, started).finally(() => (pending = null)));
}
