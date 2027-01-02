// The corrections of a site or its project, for the check of the Web API field lists. The analysis reads the portal's
// source without them, because its findings are about the portal; they say what the local run already corrects.
import path from 'node:path';
import { appliedSwitch, resolveCorrectionFiles } from '../../mirage/lib/corrections-settings.mjs';
import { readCorrections, selectsProfile } from '../../mirage/lib/corrections.mjs';
import { deepMerge, mergedCorrections } from '../../mirage/lib/merge-settings.mjs';
import { observedConfig, observedForProfile } from '../../mirage/lib/project-settings.mjs';
import { CODE_TABLES } from './code-corrections.mjs';
import { correctedSiteSettings } from './corrected-site-settings.mjs';
import { correctedText } from './corrected-value.mjs';
import { analysedProject } from './project.mjs';
import { configuredProfiles, projectPortal } from './settings-profile.mjs';

/** The corrections of the site, else those of its project with the ones of the portal, else those the project inherits. */
function configuredCorrections(cfg, project) {
  const own = cfg.mirageConfig?.corrections;
  if (own || !project) return own;
  const portal = projectPortal(cfg, project);
  const declared = mergedCorrections(project.value.corrections, portal?.corrections);
  if (declared === undefined) return project.inherited?.corrections;
  return resolveCorrectionFiles(
    declared,
    project.base,
    portal?.corrections ? `portals.${portal.id}.corrections` : 'corrections',
  );
}

const isLeftOut = ({ purpose }, apply) => apply === 'none' || (apply === 'faithful' && purpose === 'fixes-defect');

/** Whether the site is observed to answer reads of a table whose field list is `*`, which others refuse. */
function readsWildcard(cfg, project, profiles, profile) {
  const inProject = (project && projectPortal(cfg, project)?.observed) ?? project?.value.observed;
  const stated =
    cfg.mirageConfig?.observed ??
    (inProject ? deepMerge(project.inherited?.observed, inProject) : project?.inherited?.observed);
  let observed = null;
  try {
    observed = observedForProfile(observedConfig(stated), profiles, profile);
  } catch {
    // A run does not start with settings that are refused, and names the reason itself.
  }
  const expiry = observed?.webApiWildcardExpiresAt;
  return observed?.webApiWildcard === 'exempt' && (expiry === undefined || Date.parse(expiry) > Date.now());
}

/**
 * What a run corrects: `{ entries, settings, code, apply, profiles, readsWildcard }`. `entries` change the value of a site
 * setting, `settings` are those and the ones that change its state or add one, and `code` those that a run applies to page
 * code. `readsWildcard(profile)` says whether the run answers reads of a table whose field list is `*`. The answer is
 * `{ entries: [], unread }` with the reason when the files are refused, and null without corrections.
 */
export async function siteCorrections(cfg) {
  const project = analysedProject(cfg);
  try {
    const configured = configuredCorrections(cfg, project);
    if (!configured?.files.length) return null;
    const profiles = configuredProfiles(cfg, project);
    const { entries } = await readCorrections(configured, { profileConfig: profiles });
    const apply = appliedSwitch(configured, null);
    const settings = entries.filter(({ target }) => target.table === 'sitesetting');
    return {
      entries: settings.filter(({ field }) => field === 'value'),
      settings: settings.filter(({ change, field }) => field === 'value' || ['active', 'create'].includes(change)),
      code: entries.filter((entry) => CODE_TABLES.has(entry.target.table) && !isLeftOut(entry, apply)),
      apply,
      profiles,
      readsWildcard: (profile) => readsWildcard(cfg, project, profiles, profile),
    };
  } catch (error) {
    return { entries: [], unread: error.message };
  }
}

export const quotedEntries = (entries) =>
  entries.map(({ id, file }) => `'${id}' (${path.basename(file)})`).join(' and ');
const names = (columns) => columns.join(' and ');

/** What a run makes of the setting `list` with `entries`, and which columns its requests still lack then. */
function corrected(entries, list) {
  const { text, statuses } = correctedText(list.value, entries, list.lookup);
  return { statuses, missing: list.lacks(text) };
}

/** Whether `entry` adds one of `columns`, or would if the source had the value that it expects. */
function isMeant(entry, list, columns) {
  const { missing } = corrected([{ ...entry, expect: {} }], list);
  return columns.some((column) => !missing.includes(column));
}

const isTargetOf =
  (list) =>
  ({ target: { record } }) =>
    record === list.setting || record.replaceAll(/[{}]/g, '').toLowerCase() === list.id;

/** The settings of a site in a run with `profile` (correctedSiteSettings); `lookup` as there. */
export function settingsOfRun(corrections, settings, profile, lookup) {
  const running = (corrections.settings ?? []).filter(
    (entry) => selectsProfile(entry, corrections.profiles, profile) && !isLeftOut(entry, corrections.apply),
  );
  return correctedSiteSettings(settings, running, lookup);
}

/**
 * What the project's corrections already do about `columns` missing in a field list, in a run with `profile`: `{ entries,
 * text }`, with `entries` only when they apply and the requests lack nothing in the list of the local run; null when none of
 * them changes the setting. `list` is `{ setting, id, value, lookup, lacks }`: `lookup` gives its value in the export or in a
 * profile, and `lacks(value)` the columns that the requests lack when the list has that value.
 */
export function coveringCorrection(corrections, list, columns, profile) {
  const ofSetting = (corrections?.entries ?? []).filter(isTargetOf(list));
  if (!ofSetting.length) return null;
  const selected = ofSetting.filter((entry) => selectsProfile(entry, corrections.profiles, profile));
  if (!selected.length) {
    const others = [...new Set(ofSetting.flatMap((entry) => entry.profiles))].join(', ');
    return {
      text: `The project's correction ${quotedEntries(ofSetting)} changes this setting only for ${others}: extend it instead of adding a second one.`,
    };
  }
  const running = selected.filter((entry) => !isLeftOut(entry, corrections.apply));
  const run = corrected(running, list);
  const used = running.filter((entry) => run.statuses.get(entry) === 'applied');
  if (used.length && !run.missing.length) {
    return {
      entries: used,
      text: `The project's correction ${quotedEntries(used)} already adds ${names(columns)} to the local run (status: applied).`,
    };
  }
  return { text: openText(selected, running, run, { corrections, list, columns }) };
}

/** Why the selected entries leave columns out of the list of this run. */
function openText(selected, running, run, { corrections, list, columns }) {
  const meant = selected.filter((entry) => isMeant(entry, list, columns));
  const all = corrected(selected, list);
  if (meant.length && running.length < selected.length && !all.missing.length)
    return `The project's correction ${quotedEntries(meant)} already adds ${names(columns)} to the local run (status: not-selected, because the project applies ${corrections.apply}).`;
  const withStatus = (status) => running.filter((entry) => run.statuses.get(entry) === status);
  const stale = withStatus('source-changed').filter((entry) => meant.includes(entry));
  if (stale.length)
    return `The project's correction ${quotedEntries(stale)} is meant to add ${names(run.missing)} to the local run, and does not (status: source-changed, because the setting has another value than it expects).`;
  const unread = [...withStatus('not-read'), ...withStatus('file-missing')];
  if (unread.length)
    return `The project's correction ${quotedEntries(unread)} changes this setting in a way that is not read here: check that it adds ${names(run.missing)}.`;
  return `The project's correction ${quotedEntries(selected)} changes this setting without ${names(run.missing)}: add it there.`;
}
