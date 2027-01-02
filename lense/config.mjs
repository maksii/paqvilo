import { assertKnownOptions } from '../mirage/lib/known-options.mjs';
import { requiredArgument } from '../mirage/lib/required-argument.mjs';
import { identityProviderSettings, identityProviderAssets } from '../mirage/lib/identity-provider-settings.mjs';
// Configuration, from the most general to the most specific:
//
//   paqvilo.config.yml        the team's catalogue: every portal, its source folder, its
//                              environments, and how sources map to the site        (committed)
//   paqvilo.config.local.yml  optional personal additions in the same format       (git-ignored)
//   .env                       personal choices: which site/environment, browser... (git-ignored)
//   PAQVILO_* environment variables of the shell
//   command line options
//
// Later ones win. Nothing in lense/ needs to change to add a portal or an environment.
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import YAML from './yaml-lazy.mjs';
import { resolveLocalOverrides } from '../mirage/lib/local-override-settings.mjs';
import { detectFormat, portalSourceDir, unsupportedSourceLayout } from './portal-model.mjs';
import { savedText } from './local-file.mjs';
import { validateDebuggerMode } from './browser-profile.mjs';
import { paqviloCommand } from './command-hint.mjs';
import { recordedStamp } from './file-cache.mjs';
import { fileProblem } from './file-failure.mjs';
import { mapPluginSources, selectProfile, sourceProfileName } from './source-profiles.mjs';
import { chosenWorktreeSources, mainCheckoutHint, mainCheckoutText, sourceFinder } from './source-worktree.mjs';
export { sourceProfileName } from './source-profiles.mjs';
import {
  validateCatalogue,
  normalizeCatalogue,
  tenantSite,
  httpUrl,
  validateCdpUrl,
  startPath,
  debugPort,
  browserProfile,
  browserProfileDirectory,
  browserUserDataDir,
} from './config-schema.mjs';
import {
  BROWSER_CHANNELS,
  BROWSER_DEFAULTS,
  selectsBrowserProfile,
  withoutReplacedBrowser,
} from './browser-settings.mjs';
import { nameChoices } from '../mirage/lib/close-matches.mjs';
import { deepMerge, mergedMirage, mergedSite } from '../mirage/lib/merge-settings.mjs';
export { deepMerge } from '../mirage/lib/merge-settings.mjs';
import { checkProfileProviders, resolveCatalogueSettings, solutionRootPath } from '../mirage/lib/config-keys.mjs';
import { refuseRemovedProjectKeys } from '../mirage/lib/removed-project-keys.mjs';
import { checkProfileParents, inheritProfile } from '../mirage/lib/startup-profiles.mjs';
// The contract setting parsers alone: reading a catalogue loads no provider runtime (mirage/lib/settings-contracts.mjs).
import '../mirage/lib/settings-contracts.mjs';

// What loadCatalogue, loadConfig, loadDevTargets and resolveCatalogue read of their options: each takes the options of one
// command line, and the catalogue is only the first step of resolving them.
export const CATALOGUE_OPTIONS = Object.freeze([
  'config',
  'cwd',
  'repo',
  'site',
  'env',
  'url',
  'portals',
  'source',
  'source-profile',
  'solution-root',
  'project',
  'scope',
  'path',
  'baseline',
  'browser',
  'browser-profile',
  'headed',
  'headless',
  'profile',
  'profile-directory',
  'user-data-dir',
  'cdp-url',
  'debug-port',
]);

/** The catalogue options among the parsed options of a command, which has others of its own. */
export const catalogueOptions = (values) =>
  Object.fromEntries(
    CATALOGUE_OPTIONS.filter((name) => Object.hasOwn(values, name)).map((name) => [name, values[name]]),
  );

/** Where resolveMirageConfig resolves the relative paths of a catalogue's sites. */
export const catalogueFolders = ({ configDir, sourceRoot }) => ({ configDir, sourceRoot });

/** The command that lists the catalogue's sites and environments, as the user runs it here. */
const listCommand = (configFile, opts) =>
  paqviloCommand(['lense', 'list'], { script: 'list', config: configFile, cwd: opts.cwd });

/** A deliberate configuration error with a stable `code`; scripts match on it and analyze reports it. */
const configurationError = (message, code = 'configuration_error') => Object.assign(new Error(message), { code });

/** The codes of the errors above and of the existing ones that analyze reports with their own message. */
export const CONFIGURATION_ERROR_CODES = new Set([
  'CONFIG_NOT_FOUND',
  'configuration_error',
  'invalid_argument',
  'mirage_only_site',
  'source_not_configured',
  'source_unsupported_layout',
  'source_not_portal_extract',
]);

/**
 * @typedef {object} RouteRule
 * @property {string} url glob on the URL path (`*` = one segment, `**` = any depth)
 * @property {string} [file] local file, relative to the site source
 * @property {string} [dir] local folder the `**` part is resolved in, relative to the site source
 * @property {boolean} [passthrough] keep serving this URL from the online site
 *
 * @typedef {object} SiteConfig
 * @property {string} source
 * @property {string} [defaultEnv]
 * @property {Record<string, {url: string, baseline?: string, scope?: string, startPath?: string, caution?: boolean, deploymentProfile?: string}>} environments
 * @property {string} startPath
 * @property {{enabled: boolean, exclude: string[]}} webFiles
 * @property {{enabled: boolean, kinds: string[], minSimilarity: number, injectMissingPageBlocks: boolean}} inline
 * @property {{enabled: boolean, kinds: string[], baseline: string}} markup
 * @property {'all'|'changed'} scope
 * @property {RouteRule[]} routes
 * @property {{project?: string|null, solutionRoots?: string[], dataPacks?: Array<string|{id?: string, module: string}>, port?: number|null, preset?: string|null}|null} [mirage]
 *   local Mirage runtime settings; see resolveMirageConfig
 */

export const TOOL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SITE_DEFAULTS = {
  startPath: '/',
  webFiles: { enabled: true, exclude: [] },
  inline: {
    enabled: true,
    kinds: ['page-js', 'page-css', 'basic-form-js', 'advanced-form-step-js', 'list-js'],
    minSimilarity: 0.5,
    injectMissingPageBlocks: true,
  },
  markup: {
    enabled: true,
    kinds: ['web-template', 'content-snippet', 'page-copy', 'page-summary', 'metadata-markup'],
    baseline: 'HEAD',
  },
  scope: 'all',
  routes: [],
};

const ROOT_DEFAULTS = {
  portals: 'selected',
  agent: { enabled: true },
  browser: BROWSER_DEFAULTS,
  liveReload: true,
  panel: true,
  editor: 'code',
  sourceMaps: true,
};

/** Settings a developer can put in .env (or the shell). Shown by `paqvilo list --settings`. */
export const ENV_SETTINGS = {
  PAQVILO_REPO: 'portal checkout/worktree root; shared relative site sources resolve below it (CLI: --repo)',
  PAQVILO_SOURCE_ROOT: 'alias for PAQVILO_REPO, which wins if both are set in the same place',
  PAQVILO_WORKTREE_SOURCES:
    "'main-checkout' = in a linked git worktree, use the sources of the main checkout for configured folders that do not exist",
  PAQVILO_AGENT: 'false = disable the authenticated local agent API for the dedicated dev browser',
  PAQVILO_PORTALS:
    "'all' = configured origins in one browser; 'selected' = one origin; default comes from the catalogue",
  PAQVILO_SITE: 'site (portal) to work on',
  PAQVILO_ENV: 'environment of that site',
  PAQVILO_URL: 'site URL to use instead of a configured environment',
  PAQVILO_SOURCE: 'extract folder to use instead of the configured one',
  PAQVILO_SCOPE: "'all' or 'changed'",
  PAQVILO_BASELINE: 'git ref that stands for what is deployed',
  PAQVILO_START_PATH: 'optional first tab only; navigation and new tabs are always overlaid automatically',
  PAQVILO_BROWSER: "'msedge', 'chrome' or 'chromium'",
  PAQVILO_HEADLESS: 'true = no browser window',
  PAQVILO_DEBUG_PORT: 'debugger port, 0 = off',
  PAQVILO_CDP_URL: 'attach to a browser you started yourself',
  PAQVILO_BYPASS_CSP: 'true = explicitly bypass Content-Security-Policy in this dev browser (default false)',
  PAQVILO_PROFILE_DIR: 'where browser profiles are kept',
  PAQVILO_PROFILE:
    'named toolkit browser profile, case-insensitive (letters, numbers, underscores or hyphens; up to 64 characters)',
  PAQVILO_USER_DATA_DIR: 'explicit existing browser user-data root (relative to the catalogue directory)',
  PAQVILO_PROFILE_DIRECTORY: 'profile folder inside PAQVILO_USER_DATA_DIR, such as Default or Profile 1',
  PAQVILO_LIVE_RELOAD: 'false = do not reload tabs on save',
  PAQVILO_PANEL: 'false = no dev panel on the page',
  PAQVILO_EDITOR: "command that opens a file from the dev panel as '<command> -g file:line' (default: code)",
  PAQVILO_SOURCE_MAPS: 'false = serve scripts without debugger support',
};

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** How messages name a file: relative to the working directory when it is inside it, else its full path. */
function shownFile(file, cwd) {
  const relative = path.relative(cwd, file);
  return relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative : file;
}

const MISSING = new Set(['ENOENT', 'ENOTDIR']);

// One command reads its catalogue from several places: its configuration, the sites that map a project, the runtimes
// recorded for it, the scope of a hint. Within a command (withCatalogueReads) a configuration file is read once for as
// long as it is the same file with the same size and times, the same text is parsed once, and the stored spelling of a
// path is looked up once. A file that is missing, or is no file, is read as without a command.
//
// Nothing is kept outside a command or after it: a process that keeps running (a dev session, a served runtime, the
// setup workspace) reads anew, and so does what a command started and left running.
const commandReads = new AsyncLocalStorage();
const NO_FILE = Symbol('no file');

/**
 * Runs `work` as one command and resolves to its result. A command inside another shares what the outer one read.
 *
 * With `firstAnswers` the command also keeps the first answer to what it asks again and never changes itself: it
 * selects and reports with the configuration it began with. What is kept, and what is not:
 * - The catalogue as loaded (its file, the personal file, .env and the environment given): once for each working
 *   directory, options and environment; every caller gets a copy of its own (loadCatalogue).
 * - What a path is on disk (its real path, and whether two existing paths are one): once for each existing path
 *   (command-answers.mjs). A path that does not exist is looked at every time.
 * - Whatever else a caller keeps under a name of its own (firstAnswersOf), by the same rule: only what the command does
 *   not write, and never what it is asked to report as it is now. Ownership records, discovery files, running
 *   processes and answers of runtimes are read every time.
 * What another program changes while the command runs is seen by the next command.
 * @template T
 * @param {() => T | Promise<T>} work
 * @param {{firstAnswers?: boolean}} [kept]
 * @returns {Promise<T>}
 */
export async function withCatalogueReads(work, { firstAnswers = false } = {}) {
  if (commandReads.getStore()?.open) return work();
  const command = { open: true, reads: new Map(), spellings: new Map(), answers: firstAnswers ? new Map() : null };
  try {
    return await commandReads.run(command, work);
  } finally {
    command.open = false;
  }
}
function catalogueMemo(part) {
  const command = commandReads.getStore();
  return command?.open ? command[part] : null;
}
/**
 * The first answers the command keeps under `name`, by what was asked; null outside a command that keeps them
 * (withCatalogueReads).
 * @param {string} name
 * @returns {Map<unknown, any> | null}
 */
export function firstAnswersOf(name) {
  const answers = catalogueMemo('answers');
  if (!answers) return null;
  let kept = answers.get(name);
  if (!kept) {
    kept = new Map();
    answers.set(name, kept);
  }
  return kept;
}

/**
 * The read of `file` this command remembers, for the file as it is now; null outside a command or for what is no file,
 * and NO_FILE when nothing has that name (a read would find nothing either).
 */
function readOfThisCommand(file) {
  const reads = catalogueMemo('reads');
  if (!reads) return null;
  let stat = null;
  try {
    stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  } catch {
    // What cannot be looked at is read, and refused, as without a command.
  }
  if (!stat?.isFile()) {
    reads.delete(file);
    return stat === undefined ? NO_FILE : null;
  }
  // A file written a moment ago can be written again without a change of its size or times: its stamp then equals no
  // other, and it is read every time (file-cache.mjs).
  const stamp = recordedStamp(stat, `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`);
  let read = reads.get(file);
  if (!read) {
    read = {};
    reads.set(file, read);
  }
  if (read.stamp !== stamp) {
    read.stamp = stamp;
    read.text = undefined;
  }
  return read;
}

/**
 * The text of a configuration file, or null when it does not exist. A project may supply a bounded reader (`readText`),
 * whose size and identity refusals pass unchanged. A folder is told by its kind, after the read failed: Windows refuses
 * to open one with the code of a missing permission.
 */
function readConfigurationText(file, readText, cwd) {
  const refused = (code) => configurationError(`${shownFile(file, cwd)} ${fileProblem(code)}.`);
  const read = readText ? null : readOfThisCommand(file);
  if (read === NO_FILE) return null;
  if (read?.text !== undefined) return read.text;
  try {
    const text = readText?.(file) ?? fs.readFileSync(file, 'utf8');
    if (read) read.text = text;
    return text;
  } catch (error) {
    let folder;
    try {
      folder = fs.statSync(file).isDirectory();
    } catch (error_) {
      if (MISSING.has(error_.code)) return null;
      throw refused(error_.code);
    }
    if (folder) throw refused('EISDIR');
    throw readText ? error : refused(error.code);
  }
}

function readYamlFile(file, readText, cwd) {
  const text = readConfigurationText(file, readText, cwd);
  if (text === null) return null;
  // The same text has the same document, whenever it was read; every caller gets a document of its own.
  const read = readText ? null : catalogueMemo('reads')?.get(file);
  if (read?.parsed === text) return structuredClone(read.document);
  let document;
  try {
    document = YAML.parse(text, { merge: true }) ?? {};
  } catch (err) {
    // YAML errors quote file contents (a value may be a token), so only the reason code and position are exposed, as
    // for a Mirage project file (mirage/lib/project-settings.mjs), and the cause is not chained.
    const at = err.linePos?.[0];
    const where = [err.code ?? 'YAMLParseError', at && `at line ${at.line}, column ${at.col}`]
      .filter(Boolean)
      .join(' ');
    throw configurationError(`${shownFile(file, cwd)} is not valid YAML (${where}). Fix the file.`);
  }
  if (read)
    try {
      read.document = structuredClone(document);
      read.parsed = text;
    } catch {
      // A value that cannot be copied is parsed for each caller.
      read.parsed = undefined;
    }
  return document;
}

// Set by the toolkit for the processes it starts (preStart commands, companion services, dev servers, guarded .NET and
// Functions hosts). Such a process may read the catalogue or run the CLI with the environment it got.
export const CHILD_VARIABLES = [
  'PAQVILO_PROCESS_MARKER',
  'PAQVILO_LEFT_GROUPS',
  'PAQVILO_WATCHDOG_NODE',
  'PAQVILO_WATCHDOG_FILE',
  'PAQVILO_STAGE_MARKER',
  'PAQVILO_LAUNCHER',
  'PAQVILO_OUTBOUND_REWRITES',
  'PAQVILO_OUTBOUND_REPORT',
  'PAQVILO_FUNCTIONS_SERVICES',
  'PAQVILO_FUNCTIONS_SERVICE_BUS',
  'PAQVILO_SERVICE_CLIENT_ORIGIN',
  'PAQVILO_START_TOKEN_MATCH',
  'PAQVILO_VAULT_FILE',
];

// Read directly by tools, scripts, Mirage and Code Apps, so they are not catalogue settings.
const TOOL_VARIABLES = new Set([
  ...CHILD_VARIABLES,
  'PAQVILO_DEBUG',
  'PAQVILO_KEEP_TEMP',
  'PAQVILO_XRM_SDK',
  'PAQVILO_CLR_RUNTIME',
  'PAQVILO_PAC_EXECUTABLE',
  'PAQVILO_GIT_EXECUTABLE',
  'PAQVILO_TOOL_CACHE',
  'PAQVILO_MIRAGE_URL',
  // The instance name a Mirage runtime reports (mirage/lib/runtime-identity.mjs).
  'PAQVILO_MIRAGE_NAME',
  'PAQVILO_CODE_APP',
  'PAQVILO_ACTIVITY_SCREENSHOTS',
  'PAQVILO_EVIDENCE_DIR',
  'PAQVILO_MIRAGE_ADMIN_EVIDENCE',
  'PAQVILO_MIRAGE_EVIDENCE_DIR',
  'PAQVILO_REVIEW_SCOPE',
  'PAQVILO_UI_SCREENSHOTS',
  // The Docker image's entrypoint and the compose file (docs/docker.md); compose reads them from the same .env.
  'PAQVILO_CONTAINER_IMAGE',
  'PAQVILO_CONTAINER_PORT_FIRST',
  'PAQVILO_CONTAINER_PORT_LAST',
  'PAQVILO_CONTAINER_RELAY_PORTS',
  'PAQVILO_CONTAINER_RELAY_LOG',
]);

/**
 * The variables of a .env file. In double quotes the format reads \n as a line break. No setting holds one: it is a
 * Windows path such as "D:\new site", so both characters are kept. A real line break in a quoted value stays one.
 */
function readEnvFile(file, readText) {
  const saved = readConfigurationText(file, readText, process.cwd()) ?? '';
  let text;
  try {
    text = savedText(saved, file);
  } catch (error) {
    throw configurationError(error.message);
  }
  // A NUL character parts the two for the parser; savedText lets none of the file's own through.
  const variables = parseEnv(text.replaceAll(String.raw`\n`, '\\\0n'));
  return Object.fromEntries(Object.entries(variables).map(([key, value]) => [key, value.replaceAll('\0', '')]));
}

/** The .env next to the config file, with the shell's PAQVILO_* variables laid over it. */
export function readEnvSettings(configDir, processEnv = process.env, readText) {
  const file = path.join(configDir, '.env');
  const fromFile = readEnvFile(file, readText);
  const out = {};
  const origin = {};
  for (const [source, vars] of [
    ['.env', fromFile],
    ['shell', processEnv],
  ]) {
    for (const [key, value] of Object.entries(vars)) {
      if (!key.startsWith('PAQVILO_') || value === undefined || String(value).trim() === '') continue;
      if (TOOL_VARIABLES.has(key)) continue;
      // Profile identity/path spelling is significant. In particular, trimming a quoted
      // directory ending in a space could silently select a different existing profile.
      out[key] = ['PAQVILO_PROFILE', 'PAQVILO_USER_DATA_DIR', 'PAQVILO_PROFILE_DIRECTORY'].includes(key)
        ? String(value)
        : String(value).trim();
      origin[key] = source;
    }
  }
  return { values: out, origin, file };
}

function bool(value, name) {
  if (/^(?:1|true|yes|on)$/i.test(value)) return true;
  if (/^(?:0|false|no|off)$/i.test(value)) return false;
  throw configurationError(`${name} must be true or false, not "${value}"`);
}

function siteFromSettings(sites, siteName) {
  let site = sites[siteName];
  if (site == null) {
    site = {};
    sites[siteName] = site;
  }
  return site;
}

/** How a site name is written in its variables: upper case, with "-" written as "_". */
const envSegment = (siteName) => siteName.toUpperCase().replaceAll('-', '_');

/** The segment and environment (null for a source) of PAQVILO_<SEGMENT>_SOURCE or PAQVILO_<SEGMENT>_ENV_<NAME>. */
function parseSiteVariable(key) {
  const source = /^PAQVILO_([A-Z0-9_]+)_SOURCE$/.exec(key);
  if (source) return { segment: source[1], environment: null };
  const environment = /^PAQVILO_([A-Z0-9_]+?)_ENV_([A-Z0-9_]+)$/.exec(key);
  return environment ? { segment: environment[1], environment: environment[2] } : null;
}

/** The declared site a segment names; only a segment that names no declared site names a new one. */
function siteForSegment(segment, declared) {
  const matches = declared.filter((name) => envSegment(name) === segment);
  if (matches.length > 1)
    throw configurationError(
      `${segment} matches more than one site (${matches.join(', ')}), so PAQVILO_${segment}_* is ambiguous`,
    );
  return matches[0] ?? segment.toLowerCase();
}

function addSiteVariable(sites, siteName, variable, value) {
  const site = siteFromSettings(sites, siteName);
  if (variable.environment === null) {
    site.source = value;
    return;
  }
  if (site.environments == null) site.environments = {};
  site.environments[variable.environment.toLowerCase().replaceAll('_', '-')] = { url: value };
}

/**
 * Sites and environments declared through variables, so a developer can add a sandbox or point a
 * site at another checkout without touching the shared catalogue:
 *   PAQVILO_<SITE>_SOURCE=<folder>        PAQVILO_<SITE>_ENV_<NAME>=<url>
 * <SITE> is a declared site's name in upper case with "_" for "-"; only an unmatched name adds a site.
 */
function sitesFromEnv(values, declared) {
  const sites = Object.create(null);
  const known = new Set(Object.keys(ENV_SETTINGS));
  for (const [key, value] of Object.entries(values)) {
    if (known.has(key)) continue;
    const variable = parseSiteVariable(key);
    if (!variable)
      throw configurationError(
        `Unknown setting ${key}. Known: ${[...known].join(', ')}, PAQVILO_<SITE>_SOURCE, PAQVILO_<SITE>_ENV_<NAME>`,
      );
    addSiteVariable(sites, siteForSegment(variable.segment, declared), variable, value);
  }
  return sites;
}

/** A site over `defaults` and the settings of its organization or tenant. */
export function mergedCatalogueSite(name, raw, root, configDir = '') {
  const defaults = deepMerge(SITE_DEFAULTS, root.defaults ?? {});
  for (const [id, definition] of Object.entries(root.organizations ?? {})) {
    const { portals, stateFile, ...settings } = definition;
    if (!portals.includes(name)) continue;
    defaults.organization = { id, portals, ...(stateFile ? { stateFile: path.resolve(configDir, stateFile) } : {}) };
    defaults.mirage = mergedMirage(defaults.mirage ?? {}, settings);
  }
  return tenantSite(name, mergedSite(defaults, raw), root, (member) =>
    mergedMirage(root.defaults?.mirage ?? {}, root.sites[member]?.mirage ?? {}),
  );
}

function resolvedCatalogueSite(name, raw, root, settings, sourceRoot, configDir) {
  if (!isPlainObject(raw)) return null;
  const site = mergedCatalogueSite(name, raw, root, configDir);
  site.environments = Object.fromEntries(
    Object.entries(site.environments ?? {})
      // "example-site: https://..." is short for "example-site: { url: https://... }"
      .map(([env, value]) => [env, typeof value === 'string' ? { url: value } : value])
      .filter(([, value]) => isPlainObject(value) && value.url),
  );
  // Named personal overrides retain their existing catalogue-relative path semantics.
  const personalSource = settings.values[`PAQVILO_${envSegment(name)}_SOURCE`];
  if (site.source) {
    const sourceBase = personalSource ? configDir : sourceRoot;
    site.sourceDir = path.resolve(sourceBase, site.source);
  } else site.sourceDir = null;
  return site;
}

function catalogueFieldOrigin(name, field, local) {
  return local?.sites?.[name]?.mirage?.[field] !== undefined || local?.defaults?.mirage?.[field] !== undefined
    ? 'local config'
    : 'catalogue';
}

function catalogueSiteSourceOrigin(name, settings, local) {
  if (settings.values[`PAQVILO_${envSegment(name)}_SOURCE`])
    return settings.origin[`PAQVILO_${envSegment(name)}_SOURCE`];
  if (local?.sites?.[name]?.source !== undefined) return 'local config';
  return 'catalogue';
}

// Shell settings win across aliases. Keep the original variable when both are given at the same level.
export function sourceRootVariable({ origin, values }) {
  return origin.PAQVILO_REPO === 'shell' || (values.PAQVILO_REPO && origin.PAQVILO_SOURCE_ROOT !== 'shell')
    ? 'PAQVILO_REPO'
    : 'PAQVILO_SOURCE_ROOT';
}

function catalogueProvenance(sites, opts, settings, local, rootKey) {
  let sourceRootOrigin;
  if (opts.repo !== undefined) sourceRootOrigin = 'command line';
  else if (settings.values[rootKey]) sourceRootOrigin = settings.origin[rootKey];
  else if (local?.sourceRoot !== undefined) sourceRootOrigin = 'local config';
  else sourceRootOrigin = 'catalogue';
  return {
    sourceRoot: sourceRootOrigin,
    sites: Object.fromEntries(
      Object.keys(sites).map((name) => [
        name,
        {
          sourceDir: catalogueSiteSourceOrigin(name, settings, local),
          solutionRoots: catalogueFieldOrigin(name, 'solutionRoots', local),
          port: catalogueFieldOrigin(name, 'port', local),
          stateFile: catalogueFieldOrigin(name, 'project', local),
        },
      ]),
    ),
  };
}

/** The toolkit's sample catalogue: the site defaults of a --source run in a folder without a catalogue. */
const SAMPLE_CATALOGUE = path.join(TOOL_ROOT, 'paqvilo.config.yml');

/**
 * The one-line CONFIG_NOT_FOUND refusal of a catalogue that does not exist: an explicit --config file, or the working
 * directory's paqvilo.config.yml, with the selectors the command accepts instead (`alternatives`).
 */
export function catalogueNotFound(file, { explicit = false, alternatives = '--config <catalogue>' } = {}) {
  // An explicit file is named as the direct Mirage commands name a missing --config or --project file.
  const message = explicit
    ? `--config file not found: ${file}. Pass an existing file.`
    : `No catalogue: ${file} does not exist. Run in the folder that holds paqvilo.config.yml, or pass ${alternatives}.`;
  return Object.assign(new Error(message), { code: 'CONFIG_NOT_FOUND' });
}

/**
 * The path with the letter case its folders store. macOS and Windows open any spelling; the paths a catalogue leads to are
 * compared with those of a running session. Links stay as given.
 */
function storedCase(file) {
  if (process.platform === 'linux') return file;
  const spellings = catalogueMemo('spellings');
  const known = spellings?.get(file);
  if (known !== undefined && fs.existsSync(known)) return known;
  const { root } = path.parse(file);
  let stored = root;
  for (const name of file.slice(root.length).split(path.sep)) {
    let real = name;
    try {
      real = path.basename(fs.realpathSync.native(path.join(stored, name)));
    } catch {
      // A name that does not exist stays as typed.
    }
    stored = path.join(stored, real.toLowerCase() === name.toLowerCase() ? real : name);
  }
  if (!fs.existsSync(stored)) return file;
  // Only an existing path is remembered: one that is created later gets the spelling it is stored with.
  spellings?.set(file, stored);
  return stored;
}

/**
 * Reads the catalogue (all sites and environments) without selecting one: --config, else `cwd`/paqvilo.config.yml;
 * without either only a --source or --project selection without --site runs, on the sample catalogue's site defaults.
 * An option it does not know is refused.
 * @param {{config?: string, cwd?: string, source?: string, project?: string, site?: string, includeLocal?: boolean}} opts
 *   `cwd` is the working directory relative paths resolve against; `includeLocal: false` leaves
 *   paqvilo.config.local.yml out (`.env` and PAQVILO_ variables still apply)
 */
export function loadCatalogue(opts = {}, processEnv = process.env, readText) {
  assertKnownOptions('loadCatalogue(options)', opts, [...CATALOGUE_OPTIONS, 'includeLocal']);
  if (opts.includeLocal !== undefined && typeof opts.includeLocal !== 'boolean')
    throw configurationError('loadCatalogue(options).includeLocal must be true or false');
  // A command that keeps its first answers loads a catalogue once; a reader of the caller's own is asked every time.
  const kept = readText ? null : firstAnswersOf('catalogues');
  if (!kept) return readCatalogue(opts, processEnv, readText);
  const asked = JSON.stringify([process.cwd(), opts, processEnv]);
  if (!kept.has(asked)) kept.set(asked, readCatalogue(opts, processEnv));
  const catalogue = kept.get(asked);
  return withDocuments(structuredClone(catalogue), structuredClone(catalogue.documents));
}

/**
 * The catalogue with each file as it is written (`documents`), for what asks which of the two holds a setting. It is no
 * part of what the files resolve to, so a comparison or a listing of the catalogue leaves it out.
 */
const withDocuments = (catalogue, documents) => Object.defineProperty(catalogue, 'documents', { value: documents });

/** The source root, and with `worktreeSources: main-checkout` what is to be noted about the main checkout. */
function chosenSourceRoot(configuredRoot, { repo, root, settings, configDir }) {
  const chosen = chosenWorktreeSources(settings.values, root.worktreeSources);
  // --repo and its environment equivalents name the checkout to read, including its missing sources.
  if (repo !== undefined || chosen !== 'main-checkout')
    return { sourceRoot: configuredRoot, chosen, mainCheckout: null };
  const finder = sourceFinder(configDir, chosen);
  return { sourceRoot: finder.find(configuredRoot), chosen, mainCheckout: { root: finder.used, sites: {} } };
}

/** Puts the sources of the main checkout in the `sites` that lack their own, and notes them in `mainCheckout`. */
function useMainCheckout(sites, mainCheckout, places) {
  for (const [name, site] of Object.entries(sites)) {
    if (site.sourceProfiles) continue;
    const found = withMainCheckout(site, places);
    sites[name] = found.site;
    mainCheckout.sites[name] = found.used;
  }
}

function readCatalogue(opts, processEnv, readText) {
  const cwd = path.resolve(opts.cwd ?? process.cwd());
  // Without a catalogue only a --source or Mirage --project run (no --site) borrows the sample's site defaults; anything
  // else is refused.
  let configFile = storedCase(opts.config ? path.resolve(opts.config) : path.join(cwd, 'paqvilo.config.yml'));
  if (!opts.config && !fs.existsSync(configFile)) {
    if (!(opts.source || opts.project) || opts.site) throw catalogueNotFound(configFile);
    configFile = SAMPLE_CATALOGUE;
  }
  const base = readYamlFile(configFile, readText, cwd);
  if (!base) throw catalogueNotFound(configFile, { explicit: true });
  // The sample is never a project folder: its .env, personal config and state belong to the working directory.
  const configDir = path.relative(configFile, SAMPLE_CATALOGUE) === '' ? cwd : path.dirname(configFile);
  const localFile = path.join(configDir, 'paqvilo.config.local.yml');
  const local = opts.includeLocal === false ? null : readYamlFile(localFile, readText, cwd);
  const settings = readEnvSettings(configDir, processEnv, readText);
  const root = fileCatalogueRoot(base, local ?? {}, settings.values, {
    base: shownFile(configFile, cwd),
    local: shownFile(localFile, cwd),
  });

  const rootKey = sourceRootVariable(settings);
  const repo = opts.repo ?? settings.values[rootKey];
  const sourceRootSetting = repo ?? root.sourceRoot ?? '.';
  // eslint-disable-next-line no-control-regex -- Control-character matching is deliberate validation or redaction at this boundary.
  if (typeof sourceRootSetting !== 'string' || !sourceRootSetting.trim() || /[\x00-\x1f\x7f]/.test(sourceRootSetting))
    throw configurationError('Portal repository root must be a non-empty path without control characters');
  const configuredRoot = path.resolve(
    opts.repo !== undefined ? (opts.cwd ?? process.cwd()) : configDir,
    sourceRootSetting,
  );
  const { sourceRoot, chosen, mainCheckout } = chosenSourceRoot(configuredRoot, { repo, root, settings, configDir });

  const sites = {};
  for (const [name, raw] of Object.entries(root.sites ?? {})) {
    const site = resolvedCatalogueSite(name, raw, root, settings, sourceRoot, configDir);
    if (site) sites[name] = site;
  }
  if (mainCheckout) useMainCheckout(sites, mainCheckout, { configDir, sourceRoot, worktreeSources: chosen });
  const provenance = catalogueProvenance(sites, opts, settings, local, rootKey);
  const catalogue = {
    configFile,
    configDir,
    sourceRoot,
    root,
    sites,
    settings,
    provenance,
    ...(mainCheckout ? { worktreeSources: chosen, mainCheckout } : {}),
  };
  return withDocuments(catalogue, { shared: base, personal: local ?? {} });
}

/**
 * catalogueRoot of the read files; a refusal starts with the file that causes it: the catalogue when it is refused alone,
 * else the personal file. One that needs neither comes from a PAQVILO_ variable, which its message names.
 */
function fileCatalogueRoot(base, local, settings, files) {
  try {
    return catalogueRoot(base, local, settings);
  } catch (error) {
    const refused = (...layers) => {
      try {
        catalogueRoot(...layers);
        return false;
      } catch (error_) {
        return error_.message === error.message;
      }
    };
    const layered = refused(base, local) ? files.local : null;
    const file = refused(base) ? files.base : layered;
    if (file) error.message = `${file}: ${error.message}`;
    throw error;
  }
}

/** The root of a catalogue: the defaults, the shared file and the personal file over each other. */
export const layeredCatalogue = (base, local = {}) =>
  deepMerge(
    deepMerge(ROOT_DEFAULTS, normalizeCatalogue(base, 'catalogue')),
    normalizeCatalogue(local, 'personal config'),
  );

/** Shared parsing/validation for file loading and setup edits; never executes project modules. */
export function catalogueRoot(base, local = {}, settings = {}) {
  let root = layeredCatalogue(base, local);
  root = deepMerge(root, { sites: sitesFromEnv(settings, Object.keys(root.sites ?? {})) });
  validateCatalogue(root);
  for (const [name, raw] of Object.entries(root.sites ?? {})) {
    if (!isPlainObject(raw)) continue;
    const { mirage } = mergedCatalogueSite(name, raw, root);
    checkProfileParents(mirage?.profiles, `sites.${name}.mirage.profiles`);
    checkProfileParents(mirage?.deploymentProfiles?.profiles, `sites.${name}.mirage.deploymentProfiles.profiles`);
    checkProfileProviders(mirage, `sites.${name}.mirage`);
  }
  return root;
}

/**
 * A site whose Mirage runtime is standalone (model-driven, dataverse-api) and that names no portal export and no environment:
 * it runs only as a local Mirage (mirage dev/start --site), never as a Lense target, so it needs neither.
 */
export const mirageOnlySite = (site) =>
  !site?.source &&
  !Object.keys(site?.environments ?? {}).length &&
  typeof site?.mirage?.runtime?.kind === 'string' &&
  site.mirage.runtime.kind !== 'power-pages';

export function isExtract(dir) {
  return detectFormat(dir) !== null;
}

/**
 * Absolute Mirage settings of a site: `project` and `dataPacks` modules resolve from the catalogue
 * folder, `solutionRoots` from the portal checkout root (like `source`). Nothing is read or checked
 * here; the mirage and doctor commands report missing files.
 * @param {object|null|undefined} raw the site's `mirage` mapping merged over `defaults.mirage`
 * @param {{configDir: string, sourceRoot: string}} where
 */
export function resolveMirageConfig(
  raw,
  { configDir, sourceRoot, sourceDir = sourceRoot, analysis, ...unknown } = requiredArgument(
    'resolveMirageConfig(raw, where)',
    'where: an object with the catalogue folder (configDir) and the portal checkout root (sourceRoot)',
  ),
) {
  assertKnownOptions('resolveMirageConfig(raw, where)', unknown, ['configDir', 'sourceRoot', 'sourceDir', 'analysis']);
  const value = isPlainObject(raw) ? raw : {};
  if (value.presetConfiguration !== undefined && !['data-only', 'apply'].includes(value.presetConfiguration))
    throw configurationError('mirage.presetConfiguration must be data-only or apply');
  if (value.presetMode !== undefined && !['bootstrap', 'always'].includes(value.presetMode))
    throw configurationError('mirage.presetMode must be bootstrap or always');
  if (value.identityProvider !== undefined)
    identityProviderAssets(identityProviderSettings(value.identityProvider), configDir);
  // Every key resolves through its row in mirage/lib/config-keys.mjs; compat and head become localOverrides.
  return {
    ...resolveCatalogueSettings(value, { configDir, sourceRoot, sourceDir }),
    ...(analysis?.limits ? { analysisLimits: analysis.limits } : {}),
    ...(value.selectedPluginRoot ? { selectedPluginRoot: value.selectedPluginRoot } : {}),
    ...(value.compat !== undefined || value.head !== undefined
      ? { localOverrides: resolveLocalOverrides(value, configDir) }
      : {}),
  };
}

/**
 * Resolves one site + environment into the settings a session runs with.
 * @param {{config?: string, site?: string, env?: string, url?: string, source?: string, scope?: string,
 *          baseline?: string, path?: string, headless?: boolean, 'debug-port'?: string}} opts command line options
 * `browser` in the last argument holds the browser settings of a Mirage project file, which lie over the catalogue's.
 */
export async function loadConfig(
  opts = {},
  processEnv = process.env,
  { checkSource = true, resolveSources = true, mirageLaunch = false, browser, ...unknown } = {},
) {
  assertKnownOptions('loadConfig(options, env, resolution)', unknown, ['checkSource', 'resolveSources']);
  assertKnownOptions('loadConfig(options)', opts, CATALOGUE_OPTIONS);
  return resolveConfig(loadCatalogue(opts, processEnv), opts, { checkSource, resolveSources, mirageLaunch, browser });
}

/**
 * `site` with the folders of the main checkout for its missing portal, Solution and C# sources, where `worktreeSources` says
 * so, and in `used` which ones those are.
 */
function withMainCheckout(site, { configDir, sourceRoot, worktreeSources: choice }) {
  const finder = sourceFinder(configDir, choice);
  const sourceDir = site.sourceDir && finder.find(site.sourceDir);
  const roots = site.mirage?.solutionRoots?.map((root) =>
    finder.find(path.resolve(sourceRoot, solutionRootPath(root))),
  );
  const sources = site.mirage?.pluginAssemblySources;
  const plugins = sources && mapPluginSources(sources, (folder) => finder.find(path.resolve(sourceRoot, folder)));
  if (!finder.used.length) return { site, used: [] };
  const selected = { ...site, sourceDir };
  if (roots || plugins)
    selected.mirage = {
      ...site.mirage,
      ...(roots && { solutionRoots: roots }),
      ...(plugins && { pluginAssemblySources: plugins }),
    };
  return { site: selected, used: finder.used };
}

/** The selection of a site, with `mainCheckoutSources` for the reports: its sources that come from the main checkout. */
function withMainCheckoutSources(catalogue, siteName, selected, opts) {
  const { mainCheckout } = catalogue;
  if (!mainCheckout) return selected;
  // A source profile names its folders only when it is selected.
  const { site, used } = withMainCheckout(selected.site, catalogue);
  // --source stands for the portal folder of the configuration; `mirage` commands also pass on the resolved one that way.
  const given = opts.source && path.resolve(opts.cwd ?? process.cwd(), opts.source);
  const isRead = ({ to }) => !given || to !== site.sourceDir || to === given;
  const all = [...mainCheckout.root, ...(mainCheckout.sites[siteName] ?? []), ...used].filter(isRead);
  return all.length ? { ...selected, site, mainCheckoutSources: all } : selected;
}

/** Resolve only the selected site. Missing worktrees elsewhere must not block startup. */
export function resolveSiteSources(catalogue, siteName, envName, opts = {}) {
  const site = catalogue.sites[siteName];
  const settings = catalogue.settings.values;
  const personal = settings[`PAQVILO_${envSegment(siteName)}_SOURCE`] ?? (!opts.site && settings.PAQVILO_SOURCE);
  try {
    const name = sourceProfileName(site, envName, opts);
    return withMainCheckoutSources(catalogue, siteName, selectProfile(catalogue, site, name, opts, personal), opts);
  } catch (error) {
    throw configurationError(`Site "${siteName}"${envName ? ' @ ' + envName : ''}: ${error.message}`);
  }
}

/** The refusal of a site the catalogue does not configure, with the ones it does and the command that lists them. */
export const unknownSiteError = (siteName, { configFile, sites }, opts = {}, code = 'invalid_argument') =>
  Object.assign(
    new Error(
      `Unknown site "${siteName}". Known sites: ${Object.keys(sites).join(', ')}. Run "${listCommand(configFile, opts)}" to see them.`,
    ),
    { code },
  );

function selectedConfigSite(catalogue, opts, initial) {
  const { configFile, root, sites, settings } = catalogue,
    s = settings.values;
  const portals = opts.portals ?? s.PAQVILO_PORTALS ?? root.portals;
  if (!['selected', 'all'].includes(portals))
    throw configurationError(`portals must be 'selected' or 'all', not "${portals}"`);
  const names = Object.keys(sites);
  if (!names.length) throw configurationError(`No sites in ${path.basename(configFile)}. Add one under "sites:".`);
  const siteName = opts.site ?? s.PAQVILO_SITE ?? root.defaultSite ?? names[0];
  const site = Object.hasOwn(sites, siteName) ? sites[siteName] : null;
  if (!site)
    throw unknownSiteError(
      siteName,
      catalogue,
      opts,
      initial && opts.site !== undefined ? 'invalid_argument' : 'configuration_error',
    );
  let siteFrom;
  if (opts.site) siteFrom = 'command line';
  else if (s.PAQVILO_SITE) siteFrom = settings.origin.PAQVILO_SITE;
  else siteFrom = path.basename(configFile);
  if (mirageOnlySite(site))
    throw Object.assign(
      new Error(
        `Site "${siteName}" is a ${site.mirage.runtime.kind} Mirage site without a portal: it is not a Lense target. Start it with "${paqviloCommand(['mirage', 'dev'], { config: configFile, cwd: opts.cwd, extra: ['--site', siteName] })}".`,
      ),
      { code: 'mirage_only_site' },
    );
  return { portals, siteName, site, siteFrom };
}

function chooseConfigEnvironment(siteName, site, opts, settings, configFile, root) {
  const s = settings.values,
    envNames = Object.keys(site.environments),
    url = opts.url ?? (!opts.site && !opts.env ? s.PAQVILO_URL : undefined),
    notes = [];
  let envName;
  let envFrom;
  let implicit = false;
  if (s.PAQVILO_URL && !url)
    notes.push('PAQVILO_URL is ignored because --site or --env explicitly selects a catalogue environment');
  if (url) {
    envName = 'custom';
    envFrom = opts.url ? 'command line' : settings.origin.PAQVILO_URL;
  } else if (opts.env) {
    envName = opts.env;
    envFrom = 'command line';
  } else if (s.PAQVILO_ENV && (!opts.site || opts.site === s.PAQVILO_SITE)) {
    envName = s.PAQVILO_ENV;
    envFrom = settings.origin.PAQVILO_ENV;
  } else {
    envName = site.defaultEnv ?? envNames[0];
    envFrom = path.basename(configFile);
    implicit = true;
    // The remembered environment was chosen for another site. Even if this site has one of the
    // same name, "--site x" alone should not silently land on, say, its TEST.
    if (s.PAQVILO_ENV)
      notes.push(
        `PAQVILO_ENV=${s.PAQVILO_ENV} was chosen for site "${s.PAQVILO_SITE ?? root.defaultSite}"; for "${siteName}" its default "${envName}" is used (add --env to choose)`,
      );
  }
  return { envNames, url, envName, envFrom, implicit, notes };
}

/** What a runtime records: an origin given on its own is no environment, and `implicit` marks one that nobody named. */
const recordedEnvironment = ({ url, envName, implicit }) => ({ name: url ? null : envName, implicit });

const environmentOf = (siteName, site, settings, opts) =>
  Object.keys(site.environments ?? {}).length
    ? chooseConfigEnvironment(siteName, site, { site: siteName, ...opts }, settings, '', {})
    : { envName: null, implicit: false };

/** The environment a catalogue view would open for a site without an explicit choice. */
export const sourceEnvironment = (siteName, site, settings, opts = {}) =>
  environmentOf(siteName, site, settings, opts).envName;

/** The same environment as `{ name, implicit }`. */
export const launchedEnvironment = (siteName, site, settings, opts = {}) =>
  recordedEnvironment(environmentOf(siteName, site, settings, opts));

/**
 * The catalogue site that a Mirage project file in the folder `base` takes its settings from, for the runtimes and for the
 * analysis: `{ catalogue, name, site, environment }`, or null when the project names no catalogue. `environment` is the one
 * that a check of the site selects by itself. `options(configFile)` gives further catalogue options; `readText` is as for
 * loadCatalogue.
 */
export function inheritedCatalogueSite(
  project,
  base,
  { processEnv = process.env, readText, options = () => ({}) } = {},
) {
  refuseRemovedProjectKeys(project);
  if (project.extends === undefined) return null;
  const link = project.extends;
  if (typeof link !== 'string' || !link.trim() || /^(?:[a-z][a-z+.-]*:\/\/|[\\/]{2})/i.test(link.trim()))
    throw new Error('The extends key of a project must be a local file path');
  const config = path.resolve(base, link);
  const catalogue = loadCatalogue({ config, ...options(config) }, processEnv, readText);
  const { root, settings, sites } = catalogue;
  const name = project.site ?? settings.values.PAQVILO_SITE ?? root.defaultSite ?? Object.keys(sites)[0];
  if (typeof name !== 'string' || !Object.hasOwn(sites, name))
    throw new Error(
      `Unknown site '${name}' in project catalogue ${catalogue.configFile}. ${nameChoices(name, Object.keys(sites), 'sites')}`,
    );
  const environment = sourceEnvironment(name, sites[name], settings) ?? 'local';
  return { catalogue, name, site: sites[name], environment };
}

/** The text of the error for a site that has no environment to select: which key to add, and where. */
export const noEnvironments = (siteName, configFile) =>
  `Site "${siteName}" has no environments. Add one under sites.${siteName}.environments in ${configFile}.`;

function selectedConfigEnvironment(siteName, site, opts, settings, configFile, root, initial) {
  const { envNames, url, envName, envFrom, implicit, notes } = chooseConfigEnvironment(
    siteName,
    site,
    opts,
    settings,
    configFile,
    root,
  );
  let env;
  if (url) env = { url };
  else if (Object.hasOwn(site.environments, envName)) env = site.environments[envName];
  else env = null;
  if (!env?.url)
    throw Object.assign(
      new Error(
        !envNames.length
          ? noEnvironments(siteName, configFile)
          : `Unknown environment "${envName}" for site "${siteName}". Known: ${envNames.join(', ')}. Run "${listCommand(configFile, opts)}" to see them.`,
      ),
      { code: initial && opts.env !== undefined ? 'invalid_argument' : 'configuration_error' },
    );
  return { envName, env, envFrom, implicit, notes, url };
}

/** A folder that may not be listed fails as that, not as one with the wrong layout. */
function assertListable(dir) {
  try {
    fs.readdirSync(dir);
  } catch (error) {
    if (error.code === 'EACCES' || error.code === 'EPERM') throw error;
  }
}

function selectedConfigSource(siteName, site, opts, settings, configDir, { validSources, checkSource, notes }) {
  const s = settings.values,
    sourceSetting = opts.source ?? (!opts.site ? s.PAQVILO_SOURCE : undefined);
  if (s.PAQVILO_SOURCE && !sourceSetting)
    notes.push(
      'PAQVILO_SOURCE is ignored because --site explicitly selects the catalogue source (use --source to override it)',
    );
  // A code-site project folder is read through its .powerpages-site/ folder (short-key YAML).
  let configuredSourceDir;
  if (sourceSetting) {
    const baseDirectory = opts.source ? (opts.cwd ?? process.cwd()) : configDir;
    configuredSourceDir = path.resolve(baseDirectory, sourceSetting);
  } else configuredSourceDir = site.sourceDir;
  const sourceDir = portalSourceDir(configuredSourceDir);
  if (!sourceDir)
    throw configurationError(`Site "${siteName}" has no "source" folder configured`, 'source_not_configured');
  if (checkSource && !validSources.has(sourceDir))
    assertPortalExtract(sourceDir, `source of site "${siteName}"`, siteName, opts.source ? null : configDir);
  if (checkSource) validSources.add(sourceDir);
  return sourceDir;
}

/** Refuses a source folder that is no portal export. `owner` says what the folder is; `siteName` names its settings. */
export function assertPortalExtract(sourceDir, owner, siteName, configDir = null) {
  if (!fs.existsSync(sourceDir)) {
    const hint = configDir ? mainCheckoutHint(configDir, sourceDir, `sourceRoot or sites.${siteName}.source`) : '';
    throw configurationError(
      `"${sourceDir}" (${owner}) does not exist: create or clone the portal export there, or point the site's source (sites.${siteName}.source, sourceRoot or --source) at an existing export${hint}`,
      'source_not_portal_extract',
    );
  }
  if (isExtract(sourceDir)) return;
  assertListable(sourceDir);
  // A layout the toolkit cannot read is named, so it is never treated as an empty portal.
  const layout = unsupportedSourceLayout(sourceDir);
  if (layout)
    throw configurationError(
      `"${sourceDir}" (${owner}) is ${layout.label}, which the toolkit does not treat as a portal: use a PAC YAML export, a .powerpages-site export or the site's unpacked Solution (powerpagecomponents/)`,
      'source_unsupported_layout',
    );
  throw configurationError(
    `"${sourceDir}" (${owner}) does not look like a portal extract: it has no web-files/, web-pages/ or powerpagecomponents/ folder`,
    'source_not_portal_extract',
  );
}

/**
 * Refuses an existing --source folder that no catalogue belongs to and that is no portal export, as a configured source
 * is refused. A code-site project folder is checked by its .powerpages-site/ folder.
 */
export function assertGivenPortalSource(source) {
  assertPortalExtract(portalSourceDir(path.resolve(source)), '--source');
}

function resolvedConfigSite(site, opts, settings, env, initial) {
  const s = settings.values,
    scope = opts.scope ?? s.PAQVILO_SCOPE ?? env.scope ?? site.scope;
  if (!['all', 'changed'].includes(scope)) throw configurationError(`scope must be 'all' or 'changed', not "${scope}"`);
  const resolvedSite = {
    ...structuredClone(site),
    scope,
    startPath: (initial ? (opts.path ?? s.PAQVILO_START_PATH) : undefined) ?? env.startPath ?? site.startPath,
    markup: { ...site.markup, baseline: opts.baseline ?? s.PAQVILO_BASELINE ?? env.baseline ?? site.markup.baseline },
  };
  startPath(resolvedSite.startPath);
  if (
    typeof resolvedSite.markup.baseline !== 'string' ||
    !resolvedSite.markup.baseline.trim() ||
    // eslint-disable-next-line no-control-regex -- Control-character matching is deliberate validation or redaction at this boundary.
    /[\x00-\x1f]/.test(resolvedSite.markup.baseline)
  )
    throw configurationError('baseline must be a non-empty git ref');
  return resolvedSite;
}

const mainCheckoutNotes = ({ mainCheckoutSources = [] }) =>
  mainCheckoutSources.map((source) => mainCheckoutText(source));

export function resolveConfig(
  catalogue,
  opts,
  {
    initial = true,
    validSources = new Set(),
    checkSource = true,
    resolveSources = true,
    devTargets = false,
    // `mirage dev` and `start`: --profile names a startup profile of the site before a browser profile.
    mirageLaunch = false,
    browser: projectBrowser,
  } = {},
) {
  const { configFile, configDir, root, settings } = catalogue;
  const s = settings.values;
  const { portals, siteName, site: declared, siteFrom } = selectedConfigSite(catalogue, opts, initial);
  const { envName, env, envFrom, implicit, notes, url } = selectedConfigEnvironment(
    siteName,
    declared,
    opts,
    settings,
    configFile,
    root,
    initial,
  );
  if (devTargets && portals === 'all' && env.caution && !root.includeCaution && !opts.env) return null;
  const origin = httpUrl(env.url, `URL for site "${siteName}", environment "${envName}"`).origin;
  const { site, ...selection } = resolveSources
    ? resolveSiteSources(catalogue, siteName, envName, { ...opts, url })
    : { site: declared };
  notes.push(...mainCheckoutNotes(selection));
  const sourceDir = selectedConfigSource(siteName, site, opts, settings, configDir, {
    validSources,
    checkSource,
    notes,
  });
  const resolvedSite = resolvedConfigSite(site, opts, settings, env, initial);

  // A declared Mirage startup profile is independent of the persistent browser profile.
  // --browser-profile names the browser profile, so --profile beside it can only be a startup profile.
  const team = mirageLaunch && opts.profile && Object.hasOwn(site.mirage?.profiles ?? {}, opts.profile);
  const startupProfile = team || (mirageLaunch && opts['browser-profile'] !== undefined);
  const browser = browserSettings({
    browser: root.browser,
    project: projectBrowser,
    options: startupProfile ? { ...opts, profile: undefined } : opts,
    settings: s,
    configDir,
  });
  if (team && !opts.path)
    resolvedSite.startPath =
      inheritProfile(site.mirage.profiles, opts.profile, `sites.${siteName}.mirage.profiles`).startPath ||
      resolvedSite.startPath;

  return {
    configFile,
    configDir,
    sourceRoot: catalogue.sourceRoot,
    ...(url && site.sourceProfiles ? { customOrigin: true } : {}),
    ...selection,
    siteName,
    envName,
    environmentChoice: recordedEnvironment({ url, envName, implicit }),
    origin,
    sourceDir,
    portals,
    site: resolvedSite,
    // a real system with real users' data: the summary and the dev panel say so
    caution: Boolean(env.caution),
    /** the export's Pages deployment profile this environment is uploaded with (live inspection baseline), or null */
    environmentDeploymentProfile: env.deploymentProfile ?? null,
    /** the branches that the source checkouts of this environment should be on (mirage/lib/expected-branches.mjs) */
    ...(env.expectedBranch === undefined ? {} : { expectedBranch: env.expectedBranch }),
    browser,
    agent: { enabled: s.PAQVILO_AGENT ? bool(s.PAQVILO_AGENT, 'PAQVILO_AGENT') : root.agent.enabled },
    liveReload: s.PAQVILO_LIVE_RELOAD ? bool(s.PAQVILO_LIVE_RELOAD, 'PAQVILO_LIVE_RELOAD') : root.liveReload,
    panel: s.PAQVILO_PANEL ? bool(s.PAQVILO_PANEL, 'PAQVILO_PANEL') : root.panel,
    editor: s.PAQVILO_EDITOR ?? root.editor,
    sourceMaps: s.PAQVILO_SOURCE_MAPS ? bool(s.PAQVILO_SOURCE_MAPS, 'PAQVILO_SOURCE_MAPS') : root.sourceMaps,
    stateDir: path.join(configDir, '.paqvilo'),
    /** local Mirage runtime settings (`sites.<id>.mirage` over `defaults.mirage`), absolute */
    mirageConfig: resolveMirageConfig(site.mirage, {
      configDir,
      sourceRoot: catalogue.sourceRoot,
      sourceDir,
      analysis: site.analysis,
    }),
    /** where the choice of site and environment came from, for the summary */
    chosen: { site: siteFrom, env: envFrom },
    notes,
  };
}

function validatePortalsAllOptions(opts, catalogue) {
  if ((opts.portals ?? catalogue.settings.values.PAQVILO_PORTALS ?? catalogue.root.portals) !== 'all') return;
  const s = catalogue.settings.values;
  const conflicts = [
    opts.url !== undefined && '--url',
    opts.source !== undefined && '--source',
    s.PAQVILO_URL && 'PAQVILO_URL',
    s.PAQVILO_SOURCE && 'PAQVILO_SOURCE',
  ].filter(Boolean);
  if (conflicts.length)
    throw configurationError(
      `portals=all cannot be combined with ${conflicts.join(', ')}. Configure each portal with sites or PAQVILO_<SITE>_SOURCE / PAQVILO_<SITE>_ENV_<NAME>, or use --portals selected.`,
    );
}

function resolveInitialDevTarget(catalogue, opts, options) {
  try {
    return resolveConfig(catalogue, opts, options);
  } catch (error) {
    // portals=all covers the portal sites; a Mirage-only default site does not select a Lense target.
    if (
      error.code !== 'mirage_only_site' ||
      opts.site !== undefined ||
      (opts.portals ?? catalogue.settings.values.PAQVILO_PORTALS ?? catalogue.root.portals) !== 'all'
    )
      throw error;
    return null;
  }
}

function addEnvironmentTarget(catalogue, opts, initial, options, targets, byOrigin, { site, env }) {
  // Excluded REAL DATA targets must not require a checkout. A one-off override
  // applies only to the selected environment, not to every other origin.
  if (
    catalogue.sites[site].environments[env].caution &&
    !catalogue.root.includeCaution &&
    !(site === initial?.siteName && opts.env === env)
  )
    return;
  const target =
    site === initial?.siteName && env === initial?.envName
      ? initial
      : resolveConfig(
          catalogue,
          { ...opts, site, env, 'source-profile': undefined },
          { ...options, initial: false, checkSource: false },
        );
  if (target !== initial) target.chosen = { site: 'configured portal coverage', env: 'configured portal coverage' };
  const previous = byOrigin.get(target.origin);
  if (previous)
    throw configurationError(
      `Duplicate portal origin ${target.origin}: "${previous.siteName} @ ${previous.envName}" and "${site} @ ${env}". Each origin must identify exactly one portal/environment in portals=all.`,
    );
  byOrigin.set(target.origin, target);
  targets.push(target);
}

function collectAllDevTargets(catalogue, opts, initial, options) {
  const targets = [],
    byOrigin = new Map();
  for (const [site, entry] of Object.entries(catalogue.sites)) {
    if (mirageOnlySite(entry)) continue;
    const environments = Object.keys(entry.environments);
    if (!environments.length) throw configurationError(noEnvironments(site, catalogue.configFile));
    for (const env of environments)
      addEnvironmentTarget(catalogue, opts, initial, options, targets, byOrigin, { site, env });
  }
  return targets;
}

function chooseAllDevInitial(catalogue, initial, targets) {
  if (!targets.includes(initial)) initial = targets[0];
  // Every site is a Mirage-only site: a valid catalogue with no Lense target (list succeeds and names them; dev refuses).
  const mirageOnly = Object.entries(catalogue.sites)
    .filter(([, entry]) => mirageOnlySite(entry))
    .map(([site]) => site);
  if (!initial && mirageOnly.length === Object.keys(catalogue.sites).length && mirageOnly.length)
    throw Object.assign(
      new Error(
        `Every configured site is a Mirage site without a portal (${mirageOnly.join(', ')}): there is no Lense target. Start one with "${paqviloCommand(['mirage', 'dev'], { config: catalogue.configFile, extra: ['--site', '<site>'] })}".`,
      ),
      { code: 'mirage_only_site' },
    );
  if (!initial)
    throw configurationError(
      'No non-caution targets are configured; select an environment explicitly or set includeCaution: true.',
    );
  return initial;
}

export function resolveDevTargets(input, opts, { resolveSources = true, checkSource = true } = {}) {
  const catalogue = { worktrees: new Map(), ...input };
  validatePortalsAllOptions(opts, catalogue);
  const options = { validSources: new Set(), resolveSources, checkSource, devTargets: true };
  let initial = resolveInitialDevTarget(catalogue, opts, options);
  if (!initial && opts['source-profile'] !== undefined)
    throw configurationError(
      'Select a portal with --site and --env before overriding its --source-profile in portals=all.',
    );
  if (initial?.portals === 'selected') return { mode: 'selected', initial, targets: [initial] };
  const targets = collectAllDevTargets(catalogue, opts, initial, options);
  initial = chooseAllDevInitial(catalogue, initial, targets);
  return { mode: 'all', initial, targets };
}

function resolveBrowserProfilePaths(browser, opts, configDir) {
  if (browser.profile !== null) {
    browserProfile(browser.profile);
    browser.profile = browser.profile.toLowerCase();
  }
  if (browser.userDataDir !== null) {
    browserUserDataDir(browser.userDataDir);
    browser.userDataDir = path.resolve(
      opts['user-data-dir'] !== undefined ? process.cwd() : configDir,
      browser.userDataDir,
    );
  }
  if (browser.profileDirectory !== null) browserProfileDirectory(browser.profileDirectory);
}

function setBrowserChannel(browser, opts, settings) {
  browser.channel = opts.browser ?? settings.PAQVILO_BROWSER ?? browser.channel;
  if (!BROWSER_CHANNELS.includes(browser.channel))
    throw configurationError(`browser must be 'msedge', 'chrome' or 'chromium', not "${browser.channel}"`);
}

function setBrowserMode(browser, opts, settings) {
  if (settings.PAQVILO_HEADLESS) browser.headless = bool(settings.PAQVILO_HEADLESS, 'PAQVILO_HEADLESS');
  if (opts.headless) browser.headless = true;
  if (opts.headed) browser.headless = false;
  if (opts.headless && opts.headed) throw configurationError('--headless and --headed cannot be used together');
}

function validateBrowserProfileCombination(browser) {
  if (browser.profile !== null && browser.userDataDir !== null)
    throw configurationError(
      'browser.profile (--profile / PAQVILO_PROFILE) cannot be combined with browser.userDataDir (--user-data-dir / PAQVILO_USER_DATA_DIR); choose a named toolkit profile or an existing browser root',
    );
  if (browser.profileDirectory !== null && browser.userDataDir === null && !browser.cdpUrl)
    throw configurationError(
      'browser.profileDirectory (--profile-directory / PAQVILO_PROFILE_DIRECTORY) requires browser.userDataDir (--user-data-dir / PAQVILO_USER_DATA_DIR) to launch that profile, or browser.cdpUrl (--cdp-url / PAQVILO_CDP_URL) to use it in an attached browser',
    );
  if (browser.cdpUrl && [browser.profile, browser.userDataDir].some((value) => value !== null))
    throw configurationError(
      'browser.cdpUrl (--cdp-url / PAQVILO_CDP_URL) cannot be combined with browser.profile or browser.userDataDir; an attached browser already owns its user-data directory. browser.profileDirectory (--profile-directory) selects one of its open profiles',
    );
}

function resolveBrowserDebugPort(browser, opts, settings) {
  const port = opts['debug-port'] ?? settings.PAQVILO_DEBUG_PORT;
  if (port != null) {
    if (!/^\d+$/.test(String(port))) throw configurationError(`debug port must be a number, not "${port}"`);
    browser.debugPort = Number(port) || null;
  }
  browser.debugPort = debugPort(browser.debugPort);
}

/** The catalogue's browser settings with those of a project file over them, as far as no option or variable replaces them. */
function layeredBrowser(catalogue, project, opts, s) {
  const browser = deepMerge(withoutReplacedBrowser(catalogue, project), project ?? undefined);
  if (!selectsBrowserProfile(project)) return browser;
  return withoutReplacedBrowser(browser, {
    profile: opts['browser-profile'] ?? opts.profile ?? s.PAQVILO_PROFILE,
    userDataDir: opts['user-data-dir'] ?? s.PAQVILO_USER_DATA_DIR,
    cdpUrl: opts['cdp-url'] ?? s.PAQVILO_CDP_URL,
  });
}

/**
 * Browser selection independent of a portal/site catalogue, shared by standalone Mirage. `project` is the `browser`
 * mapping of a project file.
 */
export function browserSettings({
  browser: input,
  project = null,
  options: opts = {},
  settings: s = {},
  configDir = process.cwd(),
} = {}) {
  const browser = { ...layeredBrowser(input ?? BROWSER_DEFAULTS, project, opts, s) };
  setBrowserChannel(browser, opts, s);
  setBrowserMode(browser, opts, s);
  browser.cdpUrl = opts['cdp-url'] ?? s.PAQVILO_CDP_URL ?? browser.cdpUrl;
  if (s.PAQVILO_BYPASS_CSP) browser.bypassCSP = bool(s.PAQVILO_BYPASS_CSP, 'PAQVILO_BYPASS_CSP');
  if (s.PAQVILO_PROFILE_DIR) browser.profileDir = s.PAQVILO_PROFILE_DIR;
  if (opts.profile !== undefined && opts['browser-profile'] !== undefined)
    throw configurationError(
      '--profile and --browser-profile both name the toolkit browser profile here; pass one of them. Beside --browser-profile, --profile selects the startup profile of a Power Pages site in mirage dev.',
    );
  browser.profile = opts['browser-profile'] ?? opts.profile ?? s.PAQVILO_PROFILE ?? browser.profile;
  browser.userDataDir = opts['user-data-dir'] ?? s.PAQVILO_USER_DATA_DIR ?? browser.userDataDir;
  browser.profileDirectory = opts['profile-directory'] ?? s.PAQVILO_PROFILE_DIRECTORY ?? browser.profileDirectory;
  resolveBrowserProfilePaths(browser, opts, configDir);
  validateBrowserProfileCombination(browser);
  resolveBrowserDebugPort(browser, opts, s);
  if (browser.cdpUrl) validateCdpUrl(browser.cdpUrl);
  validateDebuggerMode(browser.cdpUrl, browser.debugPort);
  return browser;
}
