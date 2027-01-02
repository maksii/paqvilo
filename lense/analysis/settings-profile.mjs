// The site settings that a deployment profile changes, for the checks that read them over those of the export. The profile's
// Pages files are read as data: a module, which would run project code, is named as not read. The files with environment
// variables are read for the literal credentials in them.
import fs from 'node:fs';
import path from 'node:path';
import YAML from '../yaml-lazy.mjs';
import { readLocalFileSync, stripByteOrderMark } from '../local-file.mjs';
import { nameChoices } from '../../mirage/lib/close-matches.mjs';
import { resolveDeploymentProfiles } from '../../mirage/lib/deployment-profiles.mjs';
import { profileOfEnvironment } from '../../mirage/lib/observed-profiles.mjs';
import { ANALYSIS_LIMITS } from './limits.mjs';
import { projectPortalPath } from './project.mjs';

const bareName = (key) =>
  String(key)
    .toLowerCase()
    .replace(/^(?:adx_|mspp_)/, '');

function profileText(file) {
  if (!fs.statSync(file).isFile()) throw new Error('A deployment profile must be a file');
  return stripByteOrderMark(readLocalFileSync(file, { maxBytes: ANALYSIS_LIMITS.fileBytes, encoding: 'utf8' }));
}

function settingPatches(file) {
  const text = profileText(file);
  const tables = /\.json$/i.test(file) ? JSON.parse(text) : YAML.parse(text);
  const rows = Object.entries(tables ?? {}).filter(([table]) => bareName(table) === 'sitesetting');
  return rows
    .flatMap(([, list]) => list)
    .map((row) => {
      const fields = Object.fromEntries(Object.entries(row).map(([key, value]) => [bareName(key), value]));
      const id = String(fields.sitesettingid ?? fields.id ?? '');
      return { id: id.replaceAll(/[{}]/g, '').toLowerCase(), name: String(fields.name ?? ''), fields };
    });
}

/** The portal of a local project (`{ value, base }`) that the configuration analyses: the one of its source, else the only one. */
export function projectPortal(cfg, { value, base }) {
  const portals = (Array.isArray(value.portals) ? value.portals : []).filter(Boolean);
  return (
    portals.find((portal) => {
      const source = projectPortalPath(portal);
      return typeof source === 'string' && path.resolve(base, source) === cfg.sourceDir;
    }) ?? (portals.length === 1 ? portals[0] : null)
  );
}

/** The deployment profiles of a site: its own, else those that its project gives the portal, else those it inherits. */
export function configuredProfiles(cfg, project) {
  const own = cfg.mirageConfig?.deploymentProfiles;
  if (own?.profiles) return own;
  const portal = project && projectPortal(cfg, project);
  const declared = portal?.deploymentProfiles ?? project?.value.deploymentProfiles;
  if (declared === undefined) return project?.inherited?.deploymentProfiles ?? null;
  if (!declared) return null;
  const sourceDir = path.resolve(project.base, projectPortalPath(portal) ?? '.');
  return resolveDeploymentProfiles(declared, project.base, { sourceDir, sourceRoot: project.base });
}

/** Whether a text is a file with the values of environment variables, and nothing else that only mentions them. */
function holdsVariableValues(file, text) {
  if (!text.includes('EnvironmentVariables')) return false;
  const rows = (/\.json$/i.test(file) ? JSON.parse(text) : YAML.parse(text, { maxAliasCount: 0 }))
    ?.EnvironmentVariables;
  return Array.isArray(rows) && rows.length > 0 && rows.every((row) => typeof row?.SchemaName === 'string');
}

/** The files with values beside `named` ones that no profile names, such as those of an environment without a profile. */
function unnamedValueFiles(named) {
  const isUnnamed = (file) => {
    try {
      return !named.has(file) && holdsVariableValues(file, profileText(file));
    } catch {
      return false;
    }
  };
  const folders = new Set([...named].map((file) => path.dirname(file)));
  return [...folders].flatMap((folder) => {
    const entries = fs.existsSync(folder) ? fs.readdirSync(folder, { withFileTypes: true }) : [];
    return entries
      .filter((entry) => entry.isFile() && /\.(?:json|ya?ml)$/i.test(entry.name))
      .map(({ name }) => path.join(folder, name))
      .filter(isUnnamed);
  });
}

/**
 * The files with environment variables of all deployment profiles and those beside them, which an analysis reads for
 * literal credentials: `{ file, path, text }` with the path from the folder of the configuration; `text` is null for a file
 * of a profile that cannot be read.
 */
export function profileSettingsFiles(cfg, project) {
  const profiles = Object.values(configuredProfiles(cfg, project)?.profiles ?? {});
  const files = new Set(profiles.flatMap(({ environmentVariables }) => environmentVariables ?? []));
  return [...files, ...unnamedValueFiles(files)].map((file) => {
    const shown = path.relative(cfg.configDir, file).replaceAll('\\', '/');
    try {
      return { file: shown, path: fs.realpathSync.native(file), text: profileText(file) };
    } catch {
      return { file: shown, path: file, text: null };
    }
  });
}

/** The site settings that one configured profile changes: `{ settings, unread }`, with the files that could not be read. */
export function profileSettings(profiles, profile) {
  const settings = [];
  const unread = [];
  // A resolved profile holds the files of the profiles it extends before its own.
  const files = profiles.enabled?.pages === false ? [] : [profiles.profiles[profile].pages ?? []].flat();
  for (const file of files) {
    try {
      if (/\.mjs$/i.test(file)) throw new Error('A module is not run by the analysis');
      settings.push(...settingPatches(file));
    } catch {
      unread.push(path.basename(file));
    }
  }
  return { settings, unread };
}

/**
 * The site settings of the selected profile: `{ profile, settings, unread }`, or null without a profile. The profile is
 * `requested`, else the one named after the environment, else the default. `project` is the local project file's
 * `{ value, base }`.
 */
export function settingsProfile(cfg, project, requested) {
  const profiles = configuredProfiles(cfg, project);
  const known = Object.keys(profiles?.profiles ?? {});
  if (requested !== undefined && !known.includes(requested))
    throw Object.assign(
      new Error(
        `Unknown deployment profile "${requested}". ${known.length ? nameChoices(requested, known, 'deployment profiles') : 'The site configures none.'}`,
      ),
      { code: 'invalid_argument' },
    );
  const profile =
    requested ??
    profileOfEnvironment(profiles, cfg.envName ?? project?.inherited?.environment) ??
    profiles?.default ??
    null;
  return profile === null ? null : { profile, ...profileSettings(profiles, profile) };
}
