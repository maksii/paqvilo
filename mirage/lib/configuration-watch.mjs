// Whether the configuration files still say what a runtime was started with, so that status can ask for a restart. The
// options of the command line stay as they were; the catalogue and the project file, each with its personal file,
// are read again. Settings are compared, never reported: only the names of the changed ones leave this module.
import { loadCatalogue, resolveMirageConfig } from '../../lense/config.mjs';
import { runtimeSources } from '../../lense/setup/source-profiles.mjs';
import { loadProjectConfig } from './project-settings.mjs';

// Settings of the launcher alone: a running runtime does not depend on them.
const LAUNCH_ONLY = new Set(['preStart', 'startupTimeout', 'profiles', 'browser']);

const comparable = (_key, value) => {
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
      .map(([key, value]) => [key, JSON.stringify(value, comparable)]),
  );
}

function catalogueSettings({ args, cwd, site, selection }) {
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
  return {
    ...siteSettings(catalogue, site, args.profile, selection),
    ...organizationSettings(catalogue, site, args.profile),
  };
}

// A single runtime owns every portal of its shared organization. Setup and status must compare the same siblings.
export function organizationSettings(catalogue, site, profileName) {
  const organization = catalogue.sites[site].organization;
  if (!organization) return {};
  const siblings = organization.portals
    .filter((name) => name !== site)
    .map((name) => siteSettings(catalogue, name, profileName));
  return settingsOf({ organization: { ...organization, siblings } });
}

function siteSettings(catalogue, name, profileName, selection) {
  const entry = catalogue.sites[name];
  const resolved = entry.sourceProfiles ? runtimeSources(catalogue, name, selection) : null;
  const mirage =
    resolved?.mirage ??
    resolveMirageConfig(entry.mirage, {
      analysis: entry.analysis,
      configDir: catalogue.configDir,
      sourceRoot: catalogue.sourceRoot,
      ...(entry.sourceDir ? { sourceDir: entry.sourceDir } : {}),
    });
  const profile = profileName ? mirage.profiles?.[profileName] : undefined;
  const { preStart, startupTimeout, ...startupProfile } = profile ?? {}; // NOSONAR: launcher settings are left out
  return settingsOf({
    ...mirage,
    // The resolved profile already carries the services it inherits or replaces.
    companionServices: profile ? undefined : mirage.companionServices,
    source: resolved?.site.sourceDir ?? entry.sourceDir,
    sourceProfile: resolved?.sourceSelection?.name,
    startupProfile: profile ? startupProfile : undefined,
  });
}

async function projectSettingsOf(args) {
  // checkSources: false reads no source folder: only the configuration is compared.
  const project = await loadProjectConfig(args.project, { checkSources: false });
  const { diagnostics, configFile, localFile, ...settings } = project; // NOSONAR: findings and file names are no setting
  return settingsOf(settings);
}

// The files a start reads, each read on its own.
function configurationReaders({ args, cwd, site, selection }) {
  return [
    ...(site ? [() => catalogueSettings({ args, cwd, site, selection })] : []),
    ...(args.project ? [() => projectSettingsOf(args)] : []),
  ];
}

const changedNames = (before, after) =>
  [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((name) => before[name] !== after[name]);

async function changesSince(started) {
  const names = new Set();
  for (const { read, settings } of started) {
    let now;
    try {
      now = await read();
    } catch {
      return { changed: true, loadable: false, settings: [] };
    }
    for (const name of changedNames(settings, now)) names.add(name);
  }
  return { changed: names.size > 0, settings: [...names].sort((a, b) => a.localeCompare(b)) };
}

/**
 * The check of one start: resolves to `{ changed, settings }`, and to `loadable: false` when the files can no longer be
 * read (a restart would be refused). Null when the start read no configuration file.
 * @param {{ args: Record<string, any>, cwd: string, site?: string|null, selection?: Record<string, any> }} options
 */
export async function watchConfiguration({ args, cwd, site = null, selection }) {
  const started = [];
  const sources = selection ?? {
    env: args.env,
    explicitSourceProfile: args['source-profile'],
    explicitSource: args.source,
    customOrigin: Boolean(args.origin),
  };
  // The arguments as typed at start: the command changes them later.
  for (const read of configurationReaders({ args: { ...args }, cwd, site, selection: sources })) {
    try {
      started.push({ read, settings: await read() });
    } catch {
      /* a file this start did not read, such as a site name without a catalogue */
    }
  }
  if (!started.length) return null;
  let pending = null;
  // Requests that arrive together share one reading of the files.
  return () => (pending ??= changesSince(started).finally(() => (pending = null)));
}
