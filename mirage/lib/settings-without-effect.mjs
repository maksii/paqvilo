// The values of the configuration files that change nothing: each equals the default, or the value that applies without
// it. A value is found by leaving it out and resolving the file again with the functions that a start uses, so a rule of
// a parser needs no second copy here. A value without a stated default, or one that equals a value derived from the
// machine, the state or the export (heap, ports, data model, organization row), stays unreported.
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import YAML from '../../lense/yaml-lazy.mjs';
import { savedText } from '../../lense/local-file.mjs';
import { ANALYSIS_LIMITS } from '../../lense/analysis/limits.mjs';
import { launchChoices, logSettings, runtimeOptions, startupPresetChoice } from './config-keys.mjs';
import { contentPolicyDefaults } from './content-policy-defaults.mjs';
import { COMPAT_DEFAULTS } from './local-override-settings.mjs';
import { STARTUP_TIMEOUT_DEFAULT } from './launch-settings.mjs';
import { identityProviderSettings } from './identity-provider-settings.mjs';
import { personaContextSettings } from './persona-context-settings.mjs';
import { PCF_RESOURCE_LIMIT } from './pcf-sources.mjs';
import { renderSettings } from './render-settings.mjs';
import { runtimeSettings } from './runtime-config.mjs';
import { traceSettings } from './trace-settings.mjs';

/** What applies when a resolved configuration does not hold the setting. */
const SETTING_DEFAULTS = Object.freeze({
  confinePortalPages: false,
  externalAssets: false,
  externalFrameOrigins: [],
  identityProvider: identityProviderSettings(),
  logs: logSettings(),
  personaContexts: personaContextSettings(),
  preStart: [],
  presetConfiguration: 'data-only',
  presetMode: 'always',
  render: renderSettings(),
  runtime: runtimeSettings(),
  solutionOrder: 'derived',
  sourceMaps: true,
  startupTimeout: STARTUP_TIMEOUT_DEFAULT,
  trace: traceSettings(),
  uploadedAssemblies: 'clr',
  watch: true,
});
/** The same for the members of a setting that is stated in part. */
const MEMBER_DEFAULTS = {
  compat: COMPAT_DEFAULTS,
  modelDriven: { enabled: true, trustedExtensions: false },
  pcf: { sources: [], maxResourceBytes: PCF_RESOURCE_LIMIT, liquidDatasetBinding: 'none' },
};

// Names, choices of a file and declarations by a person, and the settings with a finding of their own.
const NOT_JUDGED = new Set([
  'caution',
  'catalogue',
  'default_portal',
  'defaultPortal',
  'evidence',
  'extends',
  'id',
  'name',
  'observed',
  'project',
  'site',
  'version',
]);
// Maps from a name to an entry: without its settings an entry is still there, so it is never left out itself.
const NAMED_ENTRIES = new Set(['environments', 'organizations', 'profiles', 'sites', 'tenants']);

// A companion service runs in the folder of its file unless `cwd` names another one.
const withFolder = (service) => ({ ...service, devServer: { cwd: '.', ...service.devServer } });

const withDefaults = (settings) => {
  const filled = { ...settings };
  if (settings.companionServices) filled.companionServices = settings.companionServices.map(withFolder);
  for (const [key, value] of Object.entries(SETTING_DEFAULTS)) filled[key] ??= value;
  for (const [key, members] of Object.entries(MEMBER_DEFAULTS)) filled[key] = { ...members, ...settings[key] };
  return filled;
};

function analysisView(analysis) {
  const limits = analysis?.limits ?? {};
  // The inventory lets an archive be as large as a file, unless its own ceiling is stated.
  return { ...ANALYSIS_LIMITS, archiveBytes: limits.fileBytes ?? ANALYSIS_LIMITS.archiveBytes, ...limits };
}

function profileView(catalogue, profile) {
  const { startupProfile, ...options } = runtimeOptions({ catalogue, args: { profile } });
  // These apply through the choices below or through the options.
  const { preset, startupTimeout, nodeHeapMb, preStart, providers, ...own } = startupProfile; // NOSONAR: left out
  return {
    own: { ...own, companionServices: own.companionServices?.map(withFolder) },
    options: withDefaults(options),
    preset: startupPresetChoice({ profile }, { catalogue }).preset,
    launch: withDefaults(launchChoices({ profile }, { catalogue })),
  };
}

/** What one site of a catalogue runs with, for each of its startup profiles too. */
function siteView(site, where, resolveMirageConfig) {
  const { mirage, analysis, ...rest } = site;
  const { profiles = {}, localOverrides, ...settings } = resolveMirageConfig(mirage, where);
  return {
    ...rest,
    analysis: analysisView(analysis),
    mirage: withDefaults({ ...settings, compat: localOverrides?.compat, head: mirage?.head }),
    profiles: Object.fromEntries(
      Object.keys(profiles).map((name) => [name, profileView({ ...settings, profiles }, name)]),
    ),
  };
}

function catalogueView(
  files,
  { configDir, sourceRoot },
  { layeredCatalogue, mergedCatalogueSite, resolveMirageConfig },
) {
  const root = layeredCatalogue(...files);
  const { sites = {}, organizations = {}, defaults, ...rest } = root; // NOSONAR: `defaults` is viewed below, through a site without settings
  const where = { configDir, sourceRoot };
  const view = (name, raw) => siteView(mergedCatalogueSite(name, raw, root, configDir), where, resolveMirageConfig);
  return {
    root: { sourceRoot: '.', ...rest },
    // A site without settings of its own: `defaults` and an organization also apply to sites that are added later.
    defaults: view('', {}),
    organizations: Object.entries(organizations).map(([id, { portals }]) => [id, portals, view(portals[0], {})]),
    sites: Object.fromEntries(Object.entries(sites).map(([name, raw]) => [name, view(name, raw ?? {})])),
  };
}

function projectView(raw, resolved) {
  const { diagnostics, configFile, ...settings } = resolved; // NOSONAR: not settings
  const policy = contentPolicyDefaults(raw);
  const inherit = ['platform', 'deploymentProfiles', 'sourceMaps'];
  return {
    ...withDefaults({ ...settings, ...policy }),
    portals: settings.portals.map((portal) =>
      withDefaults({ ...portal, ...Object.fromEntries(inherit.map((key) => [key, portal[key] ?? settings[key]])) }),
    ),
    // A setting that every portal of today replaces still applies to the next one.
    shared: raw.deploymentProfiles ?? null,
  };
}

// The value of a merge key (<<) is a symbol.
const nameOf = ({ key }) => String(key?.source ?? key?.value ?? key);
const shown = ([first, ...names]) =>
  first + names.map((name) => (typeof name === 'number' ? `[${name}]` : `.${name}`)).join('');

// An empty list, map or key is a place to fill in: it states no value.
const statesNothing = (node) =>
  YAML.isCollection(node)
    ? node.items.every((item) => statesNothing(YAML.isPair(item) ? item.value : item))
    : node === null || (YAML.isScalar(node) && node.value === null);

/** Removes a pair, and the maps that hold nothing else. Answers how to put them back, or null for a named entry. */
function leaveOut(chain) {
  const removed = [];
  const restore = () => {
    for (const { map, pair, index } of removed.toReversed()) map.items.splice(index, 0, pair);
  };
  for (let at = chain.length - 1; at >= 0; at -= 1) {
    const { map, pair, entry } = chain[at];
    if (entry && at < chain.length - 1) {
      restore();
      return null;
    }
    const index = map.items.indexOf(pair);
    map.items.splice(index, 1);
    removed.push({ map, pair, index });
    if (map.items.length || at === 0) break;
  }
  return restore;
}

/** The settings of one document that can all be deleted together, in the order of the file, without those of `elsewhere`. */
async function withoutEffectIn({ document, lines }, view, elsewhere) {
  const found = [];
  const viewed = async () => {
    try {
      return await view(document.toJS() ?? {});
    } catch {
      return null; // The file is refused without the value, so the value is needed.
    }
  };
  const before = await viewed();
  if (before === null) return found;

  async function visit(node, names, chain) {
    if (YAML.isSeq(node)) {
      for (const [index, item] of node.items.entries())
        if (YAML.isMap(item)) await visit(item, [...names, index], [{ map: null, entry: true }]);
      return;
    }
    if (!YAML.isMap(node)) return;
    // A judged pair can leave the list.
    for (const pair of node.items.slice()) await judge(node, pair, names, chain);
  }

  async function judge(map, pair, names, chain) {
    const name = nameOf(pair);
    const place = [...names, name];
    const entry = NAMED_ENTRIES.has(names.at(-1));
    const steps = [...chain, { map, pair, entry }];
    if (statesNothing(pair.value) || ((NOT_JUDGED.has(name) || elsewhere.has(name)) && !entry)) return;
    if (!entry && !NAMED_ENTRIES.has(name)) {
      const restore = leaveOut(steps);
      if (restore) {
        if (isDeepStrictEqual(await viewed(), before)) {
          const { line, col } = lines.linePos(pair.key.range[0]);
          found.push({ setting: shown(place), line, column: col });
          return;
        }
        restore();
      }
    }
    await visit(pair.value, place, steps);
  }

  await visit(document.contents, [], []);
  return found.sort((a, b) => a.line - b.line || a.column - b.column);
}

function finding(file, settings) {
  const listed = settings.map(({ setting, line }) => `${setting} (line ${line})`).join(', ');
  const one = settings.length === 1;
  const what = one ? 'a value that applies' : `${settings.length} values that apply`;
  return {
    code: 'SETTING_WITHOUT_EFFECT',
    severity: 'info',
    file,
    settings,
    message: `${path.basename(file)} states ${what} anyway, as the default or by inheritance: ${listed}. Delete ${one ? 'it' : 'them'} to keep the file short; nothing changes.`,
  };
}

async function read(file) {
  let source;
  try {
    source = savedText(await fs.readFile(file, 'utf8'), file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const lines = new YAML.LineCounter();
  return { file, lines, document: YAML.parseDocument(source, { merge: true, lineCounter: lines }) };
}

/** The findings of a shared file and the personal file beside it. The shared one is judged alone: others use it so. */
async function findingsOf(shared, personal, view, elsewhere) {
  const base = shared.document.toJS() ?? {};
  const files = [[shared, (value) => view(value)], ...(personal ? [[personal, (value) => view(base, value)]] : [])];
  const findings = [];
  for (const [file, viewOf] of files) {
    const settings = await withoutEffectIn(file, viewOf, elsewhere);
    if (settings.length) findings.push(finding(file.file, settings));
  }
  return findings;
}

// A site and its project file can state one setting, and one of them wins (config-keys.mjs runtimeOptions). Without the
// winner the value of the other file applies, so a setting that both state is not judged. These are the names that the
// other files state, with their personal files.
const settingNames = (settings) => Object.keys(settings ?? {});
const settingsIn = (files) => files.filter(Boolean).map(({ document }) => document.toJS() ?? {});
const readCatalogue = ({ configFile, configDir }) =>
  Promise.all([read(configFile), read(path.join(configDir, 'paqvilo.config.local.yml'))]);
async function readProject(file) {
  const { readProjectLocal } = await import('./project-config.mjs');
  const local = await readProjectLocal(file);
  return [await read(file), local && (await read(local.file))];
}
/** The Mirage settings of a catalogue, each level apart. */
const mirageSettings = ({ defaults, organizations, sites }) => [
  defaults?.mirage,
  ...Object.values(organizations ?? {}).map(({ portals, ...settings }) => settings), // NOSONAR: `portals` names its sites
  ...Object.values(sites ?? {}).map((site) => site?.mirage),
];
/** The settings of a project, those of each portal apart. */
const projectSettings = (raw) => [raw, ...(Array.isArray(raw.portals) ? raw.portals : [])];

/** The project files that the sites of a catalogue name. */
const namedProjects = (files, configDir) =>
  settingsIn(files)
    .flatMap(mirageSettings)
    .filter((settings) => typeof settings?.project === 'string')
    .map((settings) => path.resolve(configDir, settings.project));

/**
 * The catalogue in the folder `cwd`, or in that of the project file, when one of its sites names this project file: for a
 * command that selects the project alone.
 */
async function catalogueNaming(project, cwd) {
  if (!cwd) return null;
  return (await catalogueIn(cwd, project)) ?? catalogueIn(path.dirname(path.resolve(project.configFile)), project);
}
async function catalogueIn(folder, { configFile }) {
  try {
    const { loadCatalogue } = await import('../../lense/config.mjs');
    const catalogue = loadCatalogue({ cwd: folder });
    const projects = namedProjects(await readCatalogue(catalogue), catalogue.configDir);
    return projects.includes(path.resolve(configFile)) ? catalogue : null;
  } catch {
    return null; // The folder has no catalogue, or one that this command does not read.
  }
}

async function catalogueFindings({ configFile, configDir, sourceRoot }, { project }) {
  // A start without a catalogue borrows the sample of the toolkit, which is not the user's file.
  if (path.dirname(configFile) !== configDir) return [];
  const functions = await import('../../lense/config.mjs');
  const [shared, personal] = await readCatalogue({ configFile, configDir });
  if (!shared) return [];
  // Each site can name a project file, not only the selected one.
  const projects = namedProjects([shared, personal], configDir);
  if (project?.configFile) projects.push(path.resolve(project.configFile));
  const files = (await Promise.all([...new Set(projects)].map(readProject))).flat();
  const elsewhere = new Set(settingsIn(files).flatMap(projectSettings).flatMap(settingNames));
  const view = (...files) => catalogueView(files, { configDir, sourceRoot }, functions);
  return findingsOf(shared, personal, view, elsewhere);
}

async function projectFindings({ configFile, localFile }, { catalogue: selected, cwd }) {
  const { projectResolver } = await import('./project-config.mjs');
  const shared = await read(configFile);
  if (!shared) return [];
  const resolve = projectResolver(configFile, localFile);
  const view = async (...files) => {
    const { raw, resolved } = await resolve(...files);
    return projectView(raw, resolved);
  };
  const catalogue = selected?.configFile ? selected : await catalogueNaming({ configFile }, cwd);
  const files = catalogue ? await readCatalogue(catalogue) : [];
  const elsewhere = new Set(settingsIn(files).flatMap(mirageSettings).flatMap(settingNames));
  return findingsOf(shared, localFile ? await read(localFile) : null, view, elsewhere);
}

/**
 * One information finding for each configuration file with values that change nothing: of `catalogue`, the loaded
 * configuration of a site (configFile, configDir, sourceRoot), and of `project`, a loaded project file. A file that
 * cannot be judged has no finding: the start reports what is wrong with it. Without `catalogue`, the one in the folder
 * `cwd` tells which settings of the project replace those of a site.
 */
export async function settingsWithoutEffect({ catalogue = null, project = null, cwd = null } = {}) {
  const findings = [];
  for (const [given, find] of [
    [catalogue, catalogueFindings],
    [project, projectFindings],
  ])
    if (given?.configFile)
      try {
        findings.push(...(await find(given, { catalogue, project, cwd })));
      } catch {
        /* not readable as a start reads it */
      }
  return findings;
}
