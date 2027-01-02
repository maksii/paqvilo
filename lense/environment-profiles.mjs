// `environments.<name>.deploymentProfile` names the profile that the environment is uploaded with. Doctor and
// `init --check` report a name that neither the export nor the configuration of the site has.
import fs from 'node:fs';
import { nameChoices } from '../mirage/lib/close-matches.mjs';
import { configuredProfiles } from './analysis/settings-profile.mjs';
import { readableProject } from './analysis/project.mjs';
import { resolveConfig } from './config.mjs';

/** The name of a profile as `environments.<name>.deploymentProfile` can spell it. */
const profileName = (name) => name.replace(/\.deployment\.ya?ml$/i, '');
const EXPORTED = /(?:^|[\\/])deployment-profiles[\\/]([^\\/]+)\.deployment\.ya?ml$/i;

/** The names of the deployment profiles that the export holds itself, or null without a folder that can be read. */
function exportedProfiles(sourceDir) {
  try {
    return fs.readdirSync(sourceDir, { recursive: true }).flatMap((file) => EXPORTED.exec(file)?.[1] ?? []);
  } catch {
    return null;
  }
}

/** The configured profile that an environment names, in any letter case, where the export has no file of that name. */
export function configuredOnlyProfile(named, deploymentProfiles, sourceDir) {
  const same = (known) => known.toLowerCase() === profileName(named).toLowerCase();
  return exportedProfiles(sourceDir)?.some(same)
    ? undefined
    : Object.keys(deploymentProfiles?.profiles ?? {}).find(same);
}

/** The profiles an environment can name, or null when a source of them cannot be read: another check reports that. */
function declaredProfiles(catalogue, options) {
  let cfg;
  try {
    cfg = resolveConfig(catalogue, options, { checkSource: false });
  } catch {
    return null;
  }
  const project = readableProject(cfg);
  if (cfg.mirageConfig.project && !project) return null;
  const exported = exportedProfiles(cfg.sourceDir);
  return exported && [...new Set([...exported, ...Object.keys(configuredProfiles(cfg, project)?.profiles ?? {})])];
}

/**
 * The environments of a site that name a deployment profile nobody declares, as findings of Doctor and of Setup.
 * `options` select the sources as for resolveConfig; with `env` only that environment is checked.
 */
export function undeclaredEnvironmentProfiles(catalogue, site, options = {}) {
  return Object.entries(catalogue.sites[site].environments).flatMap(([environment, { deploymentProfile: profile }]) => {
    if (!profile || (options.env && options.env !== environment)) return [];
    const declared = declaredProfiles(catalogue, { ...options, site, env: environment });
    const name = profileName(profile);
    if (!declared || declared.some((known) => known.toLowerCase() === name.toLowerCase())) return [];
    const choices = declared.length ? ` ${nameChoices(name, declared, 'deployment profiles')}` : '';
    const message = `sites.${site}.environments.${environment}.deploymentProfile names '${profile}', but the export has no deployment-profiles/${name}.deployment.yml and the site configures no such deployment profile.${choices}`;
    return [{ code: 'ENVIRONMENT_PROFILE_UNDECLARED', severity: 'warning', environment, profile, message }];
  });
}
