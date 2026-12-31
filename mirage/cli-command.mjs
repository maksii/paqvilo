import fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { runtimePort } from './lib/runtime-port.mjs';
import { configEvidenceFindings } from './lib/config-evidence.mjs';
import { runtimeSettings } from './lib/runtime-config.mjs';
import { simulationSettings } from './lib/simulation-settings.mjs';
import {
  MIRAGE_COMMANDS,
  MIRAGE_CORE_COMMANDS,
  MIRAGE_DATA_USAGE,
  MIRAGE_LIFECYCLE,
  mirageToolOverview,
  unknownMirageCommand,
} from './tool-registry.mjs';
import { HELP_JSON_LINE } from './tool-help.mjs';
import { DATA_ACTION_REFUSED } from './tool-options.mjs';
import {
  MIRAGE_COMMAND_OPTIONS,
  assertInputPaths,
  assertSourceSelection,
  assertValueChoices,
  checkMirageSyntax,
  parseMirageOptions,
} from './cli-options.mjs';
export { MIRAGE_COMMAND_OPTIONS };
import { nodeHeapOption, setupLaunchFlags } from './lib/launch-settings.mjs';
import {
  failureCode,
  helpText,
  inspectionErrors,
  jsonRequested,
  reportResult,
  stateReport,
} from '../lense/cli-contract.mjs';
import { findingSummary, plural, sortFindings, summaryLines } from '../lense/findings.mjs';
import { printableText } from '../lense/printable.mjs';
import { failedMirageCommand } from './cli-output.mjs';
import { unknownPortal, unknownSite } from './lib/close-matches.mjs';

// A command this entry does not run: a toolkit Mirage command (init, dev, trace, ...) runs through paqvilo mirage.
const unknownCommandError = (command) =>
  MIRAGE_COMMANDS.includes(command)
    ? Object.assign(
        new Error(
          `Unknown command: ${command} for mirage/cli.mjs, which runs ${MIRAGE_CORE_COMMANDS.join(', ')}. Run paqvilo mirage ${command}.`,
        ),
        { code: 'unknown_command' },
      )
    : unknownMirageCommand(command);

// What a command runs with, loaded once its arguments are accepted: help, an unknown command and a refused command line
// answer without it (test/mirage-command-loading.test.mjs).
let holdShutdownSignals, registerRuntimeShutdown, shutdownRequest, lockHost;
let assertPortalSource, SolutionFileCache, shareSolutionParses, assertSigningKeyFiles;
let catalogueStateFile, sourceBinding, selectedPluginSettings, additionalPortalOptions, portalEntryOptions;
let readJsonOption, RUNNING, OWN_STATE_FOLDER;
// These modules are part of this command line, as when it imported them with itself: one that does not load is a
// broken installation and ends the process with the loader's error, not a command refused for what it was given.
const brokenInstallation = new WeakSet();
const loadCommandRuntime = () =>
  importCommandRuntime().catch((error) => {
    // Remembered beside the error, which Node.js prints with every property it has.
    if (Object(error) === error) brokenInstallation.add(error);
    throw error;
  });
const importCommandRuntime = async () => {
  ({ holdShutdownSignals, registerRuntimeShutdown, shutdownRequest } = await import('./lib/runtime-shutdown.mjs'));
  ({ lockHost } = await import('../lense/process-identity.mjs'));
  ({ assertPortalSource } = await import('./lib/source-dialect.mjs'));
  ({ SolutionFileCache, shareSolutionParses } = await import('./lib/solution-cache.mjs'));
  ({ assertSigningKeyFiles } = await import('./lib/auth-token.mjs'));
  ({ catalogueStateFile, sourceBinding, selectedPluginSettings } = await import('./lib/source-state.mjs'));
  ({ additionalPortalOptions, portalEntryOptions } = await import('./lib/shared-organization.mjs'));
  ({ readJsonOption } = await import('./lib/path-options.mjs'));
  ({ RUNNING } = await import('./lib/running-summary.mjs'));
  ({ OWN_STATE_FOLDER } = await import('./lib/state-file-claim.mjs'));
};

// Loaded on first use: the server's module graph takes seconds to load, and data, verify and help never start it.
const createSimulator = async (options) => {
  const started = performance.now();
  options.onStartup?.({ phase: 'runtime-module-load', elapsedMs: 0 });
  const runtime = await import('./server.mjs');
  options.onStartup?.({ phase: 'runtime-module-ready', elapsedMs: Math.round(performance.now() - started) });
  return runtime.createSimulator(options);
};
/** Whether the project file itself names this state file, also when the launcher passes it on as --state. */
const stateFolderOption = (project, portalId, stateFile) => ({
  [OWN_STATE_FOLDER]: Boolean(project?.stateFile) && projectStateFile(project, portalId) === stateFile,
});
// The administration entry /_sim/ on the runtime's admin origin: the Power Pages handle reports it as /__sim/.
const adminEntryOf = (simulator) => new URL('/_sim/', simulator.adminUrl).href;
// Validate settings before importing a command's runtime. project-settings registers the setting parsers,
// while project-config also loads the Solution importer and registers providers for pack discovery.
let resolveSolutionRoots;
let loadProjectConfig, projectOrigin, projectPort, projectStateFile, projectSummary;
let resolveDeploymentProfiles, deploymentProfilesSummary;
let runtimeOptions, configuredSettingKeys, startupPresetChoice, replacedPresetMode, commandLinePreset;
let settingsWithoutEffect;
const loadCommandSettings = async () => {
  ({ resolveSolutionRoots } = await import('./lib/solution-roots.mjs'));
  ({ loadProjectConfig, projectOrigin, projectPort, projectStateFile, projectSummary } =
    await import('./lib/project-settings.mjs'));
  ({ resolveDeploymentProfiles, deploymentProfilesSummary } = await import('./lib/deployment-profiles.mjs'));
  ({ runtimeOptions, configuredSettingKeys, startupPresetChoice, replacedPresetMode, commandLinePreset } =
    await import('./lib/config-keys.mjs'));
  ({ settingsWithoutEffect } = await import('./lib/settings-without-effect.mjs'));
};
const valueOptions = new Set([
  'source',
  'runtime',
  'simulation',
  'repo',
  'source-profile',
  'config',
  'site',
  'env',
  'port',
  'state',
  'state-dir',
  'origin',
  'cdp',
  'dataverse-port',
  'preset',
  'preset-mode',
  'refresh-dataset',
  'path',
  'stylesheet',
  'parent-snippet',
  'child-snippet',
  'output',
  'local',
  'solution-root',
  'solution-order',
  'project',
  'portal',
  'deployment-profile',
  'pack',
  'pack-module',
  'profile',
  'seed',
  'rows',
  'out',
  'count',
  'scenario',
  'data-model',
  'node-heap',
]);

// Each option of the direct commands: its value placeholder ('' for a flag) and what it does. Help is generated from
// this table and MIRAGE_COMMAND_OPTIONS, so it lists exactly what the parser accepts.
const OPTION_HELP = Object.freeze({
  source: ['DIR', 'Exported portal source directory.'],
  config: ['FILE', 'Toolkit catalogue for --site.'],
  site: ['ID', 'Catalogue site.'],
  env: ['ID', "Catalogue environment (default: the site's defaultEnv)."],
  repo: ['DIR', 'Portal checkout (instead of PAQVILO_REPO).'],
  'source-profile': ['NAME', 'Use a named local source profile for this launch, or default to bypass profiles.'],
  project: ['FILE', 'Mirage project file.'],
  portal: ['ID', 'Portal of --project (default: its defaultPortal).'],
  'solution-root': ['DIR', 'Unpacked Solution folder or Solution ZIP (repeatable).'],
  'solution-order': [
    'derived|explicit',
    'Dependency order, then the listed order (derived, default), or only the listed order (explicit).',
  ],
  'data-model': ['standard|enhanced', 'Data model of a YAML source (a .powerpages-site export defaults to enhanced).'],
  runtime: ['power-pages|model-driven|dataverse-api', 'Runtime kind.'],
  simulation: ['dry-run|simulation|deep', 'Simulation level.'],
  port: ['PORT', "Listening port (default: the project file's port, else the site's mirage.port, else 8787)."],
  state: [
    'FILE',
    'Runtime state file (data generate and scaffold read it and write the result back to it unless an output file is named; scaffold creates it from the portal when it does not exist).',
  ],
  'state-dir': [
    'DIR',
    'Local state and evidence directory (default: .paqvilo beside --config or --project, else here).',
  ],
  origin: ['HTTPS_ORIGIN', 'Live portal origin for reference reads.'],
  cdp: ['URL', 'DevTools endpoint of the intended connected browser.'],
  preset: [
    'NAME',
    "Data preset (serve defaults to the project's or catalogue site's preset; other commands apply it only when passed).",
  ],
  'preset-mode': ['bootstrap|always', 'When the startup preset applies.'],
  'refresh-dataset': [
    'ID',
    'Replace this applied startup dataset by what its pack now provides, local edits of it included (repeatable).',
  ],
  'refresh-rules': [
    '',
    'Replace the rules of the applied data preset by those of the loaded pack, local edits included.',
  ],
  'apply-configuration': ['', "Apply the selected data preset's configuration."],
  'deployment-profile': ['NAME', 'Legacy exported Pages deployment profile.'],
  'pack-module': ['PATH', 'Trusted data pack module (repeatable).'],
  path: ['/PAGE/', 'Portal-relative page path (default /).'],
  output: ['FILE', 'Rendered page file.'],
  stylesheet: ['PATH', 'Live stylesheet to capture (repeatable).'],
  'parent-snippet': ['NAME', 'Content snippet that renders the child.'],
  'child-snippet': ['NAME', 'Content snippet rendered by the parent.'],
  'no-watch': ['', 'Do not reload on source changes.'],
  'allow-live-writes': [
    '',
    'Permit live create, update and delete requests; the /_sim/ live writes switch still decides (off by default).',
  ],
  'node-heap': [
    'MB',
    "Heap limit of the runtime's Node process (default: mirage.nodeHeapMb, else NODE_OPTIONS or Node's own limit). It applies when paqvilo mirage serve starts the process.",
  ],
  'start-token': ['TOKEN', 'Set by the toolkit command that starts and records this runtime.'],
  scenario: ['FILE', 'Scenario JSON { id, requires: [...] } that scopes blocking.'],
  strict: ['', 'Block on every unsatisfied requirement.'],
  summary: ['', 'preflight: print only the counts, the blocking requirements and the errors.'],
  pack: ['PACK_ID', 'Data pack whose rows generate merges into the state (generate only).'],
  'dataverse-enabled': ['', 'Enable the local Dataverse API.'],
  'dataverse-port': ['PORT', 'Enable the local Dataverse API on this port (0 chooses a free port).'],
  profile: ['NAME', 'Catalogue startup profile for serve and preflight, generation profile for data.'],
  seed: ['S', 'Random seed: generate passes it to the pack, scaffold uses it for its rows.'],
  rows: ['N', 'Rows scaffold generates per table (scaffold only).'],
  out: [
    'FILE',
    'State file generate or scaffold writes the merged state to (default: --state, updated in place); the JSON report goes to standard output.',
  ],
  count: ['NAME=N', 'Rows the pack generates for one of its tables (generate only; repeatable).'],
  'materialize-persona-memberships': [
    '',
    "Also write the pack's persona web-role memberships into the state (generate only; needs the portal source).",
  ],
  json: ['', 'JSON output.'],
});
// What each direct command does, its usage and, where docs/cli.md documents them, its exit codes.
const COMMAND_HELP = Object.freeze({
  serve: {
    purpose: 'Serve a portal, project or standalone runtime locally.',
    usage: [
      'paqvilo mirage serve [--site SITE --env ENV] [--repo PATH]',
      'paqvilo mirage serve --source PATH --port 8787',
      'paqvilo mirage serve --project mirage.project.yml [--portal PORTAL_ID] --port 8787',
    ],
    exit: 'JSON readiness report; --json also makes errors JSON; failure 1.',
  },
  inspect: {
    purpose: 'Print the bootstrap report of a project or portal source (JSON, with or without --json).',
    usage: [
      'paqvilo mirage inspect --project mirage.project.yml --json',
      'paqvilo mirage inspect --source PATH --json',
    ],
    exit: 'failure 1.',
  },
  render: {
    purpose: 'Render one portal page to a file.',
    usage: ['paqvilo mirage render --source PATH --path /PAGE/ --output .paqvilo/page.html'],
  },
  'capture-stylesheets': {
    purpose: 'Capture live stylesheets through the intended connected browser into the local asset cache.',
    usage: [
      'paqvilo mirage capture-stylesheets --site SITE --env ENV --cdp http://127.0.0.1:PORT --stylesheet /styles/theme.css',
    ],
  },
  'capture-snippet-composition': {
    purpose: 'Capture how a live parent snippet composes a child snippet, through the intended connected browser.',
    usage: [
      'paqvilo mirage capture-snippet-composition --site SITE --env ENV --cdp http://127.0.0.1:PORT --path /PAGE/ --parent-snippet NAME --child-snippet NAME',
    ],
  },
  data: {
    purpose: 'Generate pack data or scaffold sample data into a state file (JSON report).',
    usage: MIRAGE_DATA_USAGE.split('\n').map((line) => line.replace(/^ {2}/, '')),
    exit: 'failure 1.',
  },
  preflight: {
    purpose: 'Report the runtime requirements a configuration satisfies and which of them block.',
    usage: [
      'paqvilo mirage preflight (--project FILE [--portal ID] | --config FILE --site ID [--env ID] | --source DIR [--solution-root DIR ...]) [--runtime KIND] [--preset ID] [--profile ID] [--state FILE] [--scenario FILE] [--strict] [--summary] [--json]',
    ],
    exit: '0 nothing blocking in scope; 1 blocking requirement(s); 2 invocation or configuration error.',
  },
});
function profileHelp(command, action) {
  if (command !== 'data') return 'Catalogue startup profile.';
  if (action === 'generate') return 'Generation profile (default deep).';
  if (action === 'scaffold') return 'Scaffold profile (smoke or dev, default smoke).';
  return 'Generation profile (generate defaults to deep, scaffold to smoke).';
}

/** One help line per option: --name VALUE, then what it does. */
const mirageOptionLines = (names, command, action) =>
  names
    .map((name) => {
      const [value, text] = OPTION_HELP[name];
      const flag = value ? `--${name} ${value}` : `--${name}`;
      return `  ${flag}  ${name === 'profile' && command ? profileHelp(command, action) : text}`;
    })
    .join('\n');
/** The usage lines of one data action: its own command line, without that of the other action. */
function dataActionUsage(usage, action) {
  let other = false;
  return usage.filter((line) => {
    const named = /^paqvilo mirage data (\S+)/.exec(line)?.[1];
    // The portal options below the command lines belong to both actions.
    if (named || /^ +portal for /.test(line)) other = Boolean(named) && named !== action;
    return !other;
  });
}
/** The help of one direct Mirage command, or of one data action, from COMMAND_HELP and the options it accepts. */
function mirageCommandHelp(command, action) {
  const refused = command === 'data' ? DATA_ACTION_REFUSED[action] : undefined;
  const { purpose, exit } = COMMAND_HELP[command];
  const usage = refused ? dataActionUsage(COMMAND_HELP[command].usage, action) : COMMAND_HELP[command].usage;
  return [
    `paqvilo mirage ${command}: ${purpose}`,
    '',
    'Usage:',
    ...usage.map((line) => `  ${line}`),
    '',
    'Options:',
    mirageOptionLines(
      MIRAGE_COMMAND_OPTIONS[command].filter((name) => !refused?.includes(name)),
      command,
      action,
    ),
    ...(MIRAGE_COMMAND_OPTIONS[command].includes('json') ? [] : [HELP_JSON_LINE]),
    '  -h, --help  Show this help.',
    ...(exit ? ['', `Exit status: ${exit}`] : []),
  ].join('\n');
}

// Keep explicit path overrides separate from a named selection in every entry point.
function launchSources(args) {
  // Only a toolkit-launched runtime receives an internal handoff. The origin
  // distinguishes an explicit URL from a literal environment named "custom".
  if (!args['start-token'] && !args.site) return {};
  if (!process.env.MIRAGE_SETUP_RUNTIME) return {};
  try {
    return JSON.parse(process.env.MIRAGE_SETUP_RUNTIME) ?? {};
  } catch {
    return {};
  }
}

const sourceOptionsFor = (args, cwd) => ({
  url: launchSources(args).sourceOrigin,
  site: args.site,
  env: args.env,
  cwd,
  source: args.source,
  repo: args.repo,
  config: args.config,
  project: args.project,
  'solution-root': args['solution-root'],
  'source-profile': args['source-profile'],
});

function groupReport(simulator, cfg, members, state) {
  if (!members.length) return {};
  const describe = (sim, id, sourceDir) => ({
    id,
    sourceDir,
    ...state,
    url: sim.url,
    adminUrl: adminEntryOf(sim),
    appsUrl: sim.appsUrl,
    identityProvider: { origin: sim.identityProvider.origin, port: sim.identityProvider.port },
    running: sim[RUNNING]?.(),
  });
  return {
    organization: cfg.site.organization.id,
    portals: [
      describe(simulator, cfg.siteName, cfg.sourceDir),
      ...members.map((entry, index) => describe(simulator.additionalPortals[index], entry.setup.site, entry.sourceDir)),
    ],
  };
}

function standaloneStateFile(stateDir, project, cfg, roots, runtime) {
  const simulator = path.join(stateDir, 'simulator');
  if (project) return projectStateFile(project, 'organization', path.join(simulator, 'projects'));
  if (cfg?.sourceSelection) return catalogueStateFile(simulator, cfg, roots);
  return path.join(simulator, runtime.kind, 'state.json');
}

// Direct commands can replace the reference origin or Solution order without
// changing the named environment. State and discovery must reflect those inputs.
function effectiveSelection(cfg, args) {
  if (!cfg?.site?.sourceProfiles) return cfg;
  return {
    ...cfg,
    implicitSite: !args.site,
    origin: args.origin ? new URL(args.origin).origin : cfg.origin,
    mirageConfig: { ...cfg.mirageConfig, solutionOrder: args['solution-order'] ?? cfg.mirageConfig.solutionOrder },
  };
}

function setupSourceSelection(cfg, args) {
  // The launcher records which flags the user actually supplied. Its generated
  // --source and --source-profile arguments must not pin a later Setup restart.
  if (process.env.MIRAGE_SETUP_RUNTIME || !cfg?.site?.sourceProfiles) return {};
  return {
    env: cfg.envName,
    sourceProfile: cfg.sourceSelection?.name,
    explicitSourceProfile: args['source-profile'],
    implicitSite: cfg.implicitSite,
    customOrigin: Boolean(cfg.customOrigin),
    explicitSource: args.source,
    explicitRepo: args.repo,
  };
}

function setupCommand(args) {
  return {
    ...(process.env.MIRAGE_SETUP_RUNTIME ? {} : { command: 'mirage serve' }),
    ...setupLaunchFlags({ ...args, portals: launchSources(args).portals }),
  };
}

function setupOptions(args, project, cfg) {
  const config = args.config ?? (!project && cfg?.configFile);
  if (config)
    return {
      config: path.resolve(config),
      site: args.site ?? cfg?.siteName,
      ...setupSourceSelection(cfg, args),
      ...setupCommand(args),
    };
  if (project) return { project: project.configFile, ...setupCommand(args) };
}

function sourceReport(cfg, solutionRoots) {
  return cfg?.sourceSelection
    ? { site: cfg.siteName, env: cfg.envName, sourceSelection: cfg.sourceSelection, solutionRoots }
    : {};
}

function startedSources(cfg, roots, simulator) {
  if (!cfg?.sourceSelection) return {};
  return {
    ...sourceReport(cfg, roots),
    sourceBinding: sourceBinding(cfg, roots),
    ...(cfg.mirageConfig.selectedPluginRoot ? { pluginBuilds: simulator.selectedPluginBuilds() } : {}),
  };
}

/** The files an inspected project was read from. */
const projectFiles = ({ configFile, localFile }) => ({ configFile, ...(localFile ? { localFile } : {}) });

/** The selected Solution roots a started runtime found empty and its configuration warnings, for its start report. */
function sourceWarnings(simulator) {
  const { emptySolutionRoots, warnings } = simulator[RUNNING]?.() ?? {};
  return { ...(emptySolutionRoots ? { emptySolutionRoots } : {}), ...(warnings ? { warnings } : {}) };
}

async function inspectedSources(cfg, roots, order) {
  const report = sourceReport(cfg, roots);
  const settings = cfg?.mirageConfig;
  if (settings?.selectedPluginRoot) {
    const { validateSelectedPluginBuilds } = await import('./lib/solution-metadata.mjs');
    report.pluginBuilds = await validateSelectedPluginBuilds(roots, settings.pluginAssemblyBuilds, {
      order,
      root: settings.selectedPluginRoot,
    });
  }
  return report;
}

// The parent chose the state file before starting us. Recheck that it still belongs
// to this checkout if a catalogue or a worktree changed during handoff.
function verifyChildBinding(args, cfg, roots) {
  const expected = launchSources(args).sourceBinding;
  if (expected && (!cfg || expected !== sourceBinding(cfg, roots)))
    throw new Error('The selected sources changed while Mirage was starting. Check the catalogue and start again.');
}

/** The key files of the sites that a catalogue start runs, as a project file is checked when it loads. */
async function assertSiteSigningKeys(cfg, siteMirage, members, { sourceDir, solutionRoots }) {
  const sources = [sourceDir, ...members.map((member) => member.sourceDir), ...solutionRoots];
  for (const { site, implicitGrant } of [
    { site: cfg?.siteName, implicitGrant: siteMirage?.implicitGrant },
    ...members.map(({ setup, implicitGrant }) => ({ site: setup.site, implicitGrant })),
  ])
    await assertSigningKeyFiles(implicitGrant, sources, `sites.${site}.mirage.implicitGrant`);
}

/**
 * The runtime options, solution roots, startup-preset catalogue and selected catalogue site (one that the command line
 * leaves out included) that preflight checks, resolved as serve resolves them.
 */
async function preflightScope(args, { cwd, project, profileMirage, runtime }) {
  let options;
  let presetCatalogue = profileMirage;
  let site;
  if (runtime.kind !== 'power-pages') {
    if (args.source || args.portal)
      throw new Error('Standalone runtimes select a project or solution roots without a portal or source.');
    options = {
      ...runtimeOptions({ project, catalogue: profileMirage }),
      ...selectedPluginSettings(profileMirage),
      solutionRoots: project?.solutionRoots ?? args['solution-root'] ?? profileMirage?.solutionRoots ?? [],
      solutionOrder: project?.solutionOrder ?? args['solution-order'] ?? profileMirage?.solutionOrder,
    };
  } else if (project) {
    const portal = project.portals.find((p) => p.id === (args.portal ?? project.defaultPortal));
    options = {
      ...runtimeOptions({ project, portal }),
      sourceDir: portal.sourceDir,
      solutionRoots: portal.solutionRoots,
      solutionOrder: project.solutionOrder,
      dataModel: portal.dataModel ?? undefined,
      deploymentProfile: portal.deploymentProfile ?? undefined,
    };
  } else {
    const cfg = await selectedSite(args, cwd);
    site = cfg;
    // args.source is already an absolute, normalised path: the parser resolves every path argument against cwd.
    const sourceDir = args.source ?? cfg.sourceDir,
      siteMirage = cfg?.mirageConfig ?? null;
    const roots = await resolveSolutionRoots({
      sourceDir,
      explicitRoots: args['solution-root'],
      explicitOrder: args['solution-order'],
      catalogue: siteMirage,
    });
    options = {
      ...runtimeOptions({ catalogue: siteMirage, args: args.profile ? { profile: args.profile } : {} }),
      ...selectedPluginSettings(siteMirage),
      sourceDir,
      solutionRoots: roots.roots,
      solutionOrder: roots.order,
      dataModel: args['data-model'] ?? siteMirage?.dataModel ?? undefined,
    };
    presetCatalogue = siteMirage;
    const members = await additionalPortalOptions(cfg, args, cwd);
    await assertSiteSigningKeys(cfg, siteMirage, members, options);
  }
  return { options, presetCatalogue, site };
}

/** The scenario of preflight, named as the invocation spelled it in the report; null without --scenario. */
async function readScenario(args, givenScenario) {
  if (!args.scenario) return null;
  const value = await readJsonOption('scenario', args.scenario);
  // A refused scenario names the option and the file it came from; the message never quotes the file's values.
  const { scenarioSettings } = await import('./lib/capability-report.mjs');
  try {
    scenarioSettings(value);
  } catch (error) {
    throw new Error(`--scenario file ${args.scenario} is not a valid scenario: ${error.message}.`, { cause: error });
  }
  return { ...value, file: givenScenario };
}

// Shown at every severity: findings about the saved state against the loaded packs (lib/pack-state.mjs), and settings
// that change nothing (lib/observed-settings.mjs, lib/config-evidence.mjs, lib/settings-without-effect.mjs).
const LISTED_CODES = new Set([
  'DATASET_DRIFT',
  'DATASET_VERSION_UNAVAILABLE',
  'PACK_RULES_DRIFT',
  'PACK_RULES_FOLLOWED',
  'PACK_RULES_UNAVAILABLE',
  'PRESET_DRIFT',
  'PRESET_VERSION_UNAVAILABLE',
  'OBSERVED_VALUE_FORMER_DEFAULT',
  'OBSERVED_VALUE_REDUNDANT',
  'CONFIG_EVIDENCE_UNUSED',
  'PRESET_MODE_REPLACED_BY_PROFILE',
  'SETTING_WITHOUT_EFFECT',
  'DATAVERSE_PUBLIC_ORIGINS',
  'DATAVERSE_PUBLIC_AUTHORITY',
  'DATAVERSE_PUBLIC_GRAPH',
  'DATAVERSE_TRUSTED_AUTHORITY',
  'DATAVERSE_AUTHORITY_FOR',
  'DATAVERSE_READ_WORKERS',
]);

/** What the text of a preflight report names: unsatisfied requirements and findings no requirement line explains. */
function preflightFindings({ requirements, diagnostics }) {
  const explained = new Set(requirements.map((row) => row.message));
  const note = (message) => (message ? ` - ${message}` : '');
  return sortFindings([
    ...requirements
      .filter((row) => row.inScope && row.status !== 'satisfied')
      .map((row) => ({
        severity: row.blocking ? 'error' : 'warning',
        code: `${row.kind}-${row.status}`,
        message: `${row.status} ${row.id}${note(row.message)}`,
        shown: `${row.blocking ? 'BLOCKING ' : ''}${row.status} ${row.id}${note(row.message)}`,
      })),
    ...diagnostics
      .filter(
        (item) =>
          (['warning', 'error'].includes(item.severity) || LISTED_CODES.has(item.code)) && !explained.has(item.message),
      )
      .map((item) => ({
        severity: item.severity,
        code: item.code,
        message: item.message,
        shown: `${item.severity} ${item.code}${note(item.message)}`,
      })),
  ]);
}

// What --summary leaves out of the document: counts take their place.
const PREFLIGHT_LISTS = new Set(['requirements', 'modules', 'diagnostics', 'sources']);

const preflightHeading = ({ runtime, summary }) =>
  `Preflight (${runtime.kind}): ${plural(summary.total, 'requirement')}, ${summary.satisfied} satisfied, ${summary.blocking} blocking.`;

/**
 * Prints a preflight report: the document with --json, else one line for each requirement in scope that is not satisfied
 * and for each warning, error or listed finding no requirement line explains. --summary leaves the counts and errors.
 */
function printPreflight(report, { json, summary, ok }, out) {
  const findings = preflightFindings(report);
  const print = (document) => out(JSON.stringify(reportResult(document, ok), null, 2));
  if (summary) {
    const counted = Object.entries(report).filter(([name]) => !PREFLIGHT_LISTS.has(name));
    const short = {
      ...Object.fromEntries(counted),
      layers: report.sources.layers.length,
      findingSummary: findingSummary(findings),
    };
    if (json) print(short);
    else out(printableText([preflightHeading(report), ...summaryLines(short.findingSummary)].join('\n')));
  } else if (json) print({ ...report, diagnostics: sortFindings(report.diagnostics) });
  else out(printableText([preflightHeading(report), ...findings.map((finding) => `  ${finding.shown}`)].join('\n')));
}

/** The state file a start with these arguments uses, as serve finds it. */
function preflightStateFile(args, { stateDir, project, siteSettings, runtime, roots }) {
  if (args.state) {
    // Without --portal, serve runs every portal of the project; the preflight is the default portal's.
    const portal = args.portal ? null : project?.portals?.find(({ id }) => id === project.defaultPortal);
    return portal ? portalStateFile(args.state, project, portal) : path.resolve(args.state);
  }
  if (runtime.kind !== 'power-pages')
    return path.resolve(standaloneStateFile(stateDir, project, siteSettings, roots, runtime));
  const simulator = path.join(stateDir, 'simulator');
  if (project) return projectStateFile(project, args.portal ?? project.defaultPortal, path.join(simulator, 'projects'));
  if (siteSettings?.sourceSelection || siteSettings?.site?.organization)
    return catalogueStateFile(simulator, siteSettings, roots);
  return path.join(simulator, args.site ?? siteSettings?.siteName ?? 'default', 'state.json');
}

/** The catalogue site serve selects for these arguments: --site, or the default site without --source. null when none. */
async function selectedSite(args, cwd) {
  if (args.source && !args.site) return null;
  const { loadConfig } = await import('../lense/config.mjs');
  return effectiveSelection(await loadConfig(sourceOptionsFor(args, cwd)), args);
}

/**
 * The state file of --state for one portal of a project whose portals all run. A single portal uses the file as given,
 * as `mirage start` does. Several portals each keep their own state directory (cache/, assets/ and evidence/ live next to
 * the state file): DIR/FILE becomes DIR/<portal>/FILE.
 */
function portalStateFile(file, project, portal) {
  if (project.portals.length === 1) return path.resolve(file);
  const state = path.parse(path.resolve(file));
  return path.join(state.dir, portal.id, state.base);
}

/**
 * Lets everything inspect and preflight read parse each Solution file once, and not at all when a start of the same site
 * or project has stored its parsed result beside its state. The stored file is only read. The caller closes the share.
 */
async function shareStoredParses(args, context) {
  const { cwd, project, runtime } = context;
  const site = project || runtime.kind !== 'power-pages' ? context.siteSettings : await selectedSite(args, cwd);
  const roots = project?.solutionRoots ?? args['solution-root'] ?? site?.mirageConfig?.solutionRoots ?? [];
  // A start that searches for the Solutions stores what it parsed under the site, before it knows which sources it binds.
  const siteSettings = roots.length || runtime.kind !== 'power-pages' ? site : site && { siteName: site.siteName };
  const folder = path.dirname(preflightStateFile(args, { ...context, siteSettings, roots }));
  const file = path.join(folder, 'cache', 'solution-sources.json');
  return shareSolutionParses(await SolutionFileCache.open(file, { readOnly: true }));
}

/** The one-time refreshes a serve was asked for (createSimulator refreshDatasets and refreshRules). */
const refreshOptions = (args) => ({
  refreshDatasets: args['refresh-dataset'] ?? [],
  refreshRules: args['refresh-rules'] === true,
});

/** The check status runs to ask for a restart (lib/configuration-watch.mjs), for a runtime that keeps serving. */
async function configurationCheckFor(command, args, cwd, site) {
  if (command !== 'serve') return null;
  const { watchConfiguration } = await import('./lib/configuration-watch.mjs');
  // The launcher passes resolved sources to its child. Only explicit overrides stay pinned on a restart.
  const selection = process.env.MIRAGE_SETUP_RUNTIME ? launchSources(args) : undefined;
  return watchConfiguration({ args, cwd, site: site ?? null, selection });
}

/**
 * Findings about the configuration files themselves, those of the selected catalogue site and of the project: values that
 * change nothing, and for a start (`mirage`: the resolved settings of the site) one that the selected profile replaces.
 */
const configurationFindings = async ({ catalogue, project, mirage, cwd }, args) => [
  ...(await settingsWithoutEffect({ catalogue, project, cwd })),
  ...replacedPresetMode(args, { project, catalogue: mirage }),
];

/**
 * All findings about the configuration files that inspect lists: the evidence texts of the site (`mirage`), those a
 * loaded project file has, and the values that change nothing. A start and preflight add the first two themselves.
 */
const inspectedConfiguration = async ({ catalogue, project, mirage, cwd }) => [
  ...configEvidenceFindings(mirage),
  ...(project?.diagnostics ?? []),
  ...(await configurationFindings({ catalogue, project, cwd })),
];

/**
 * The options of the configuration that preflight and inspect check, resolved as serve resolves them, with the
 * catalogue settings of the site they are of, and that site's configuration.
 */
async function checkedScope(args, context) {
  const { cwd, project, profileMirage, runtime, simulation } = context;
  const { options, presetCatalogue, site } = await preflightScope(args, { cwd, project, profileMirage, runtime });
  const siteSettings = site === undefined ? context.siteSettings : site;
  const startup = startupPresetChoice(args, { project, catalogue: presetCatalogue });
  const checked = {
    ...options,
    runtime,
    simulation,
    project: project && projectSummary(project),
    lcid: project?.lcid,
    dataPacks: [...(options.dataPacks ?? []), ...(args['pack-module'] ?? []).map((module) => ({ module }))],
    preset: startup.preset,
    presetMode: startup.presetMode,
    stateFile: preflightStateFile(args, { ...context, siteSettings, roots: options.solutionRoots }),
  };
  return { options: checked, catalogue: presetCatalogue, site };
}

/**
 * Refuses, before inspect prints, the settings and startup preset that preflight and serve refuse, and a default persona
 * of a startup profile that no selected portal declares. Answers the warnings about the other default personas.
 */
async function checkInspected(args, context) {
  const { checkConfiguration } = await import('./lib/preflight.mjs');
  const { project, runtime } = context;
  const portals =
    project && runtime.kind === 'power-pages'
      ? project.portals.map(({ id }) => id).filter((id) => !args.portal || id === args.portal)
      : [null];
  const found = [];
  for (const portal of portals) {
    const selection = portal ? { ...args, portal } : args;
    const scope = await checkedScope(selection, context);
    const loaded = await checkConfiguration(scope.options);
    if (runtime.kind === 'power-pages')
      found.push(...(await missingStartupPersonas(selection, context, scope, loaded)));
  }
  return startupPersonaFindings(found, portals.length, project?.defaultPortal);
}

/** The packs and preset library a start of the checked portal loads: a project's packs and the catalogue site's. */
async function startPacks(args, { project }, { options, catalogue }, loaded) {
  if (!project) return loaded;
  const { discoverPacks, presetLibrary } = await import('./lib/preset-registry.mjs');
  const { portal, sources } = loaded;
  const packs = await discoverPacks({
    project: projectSummary(project, args.portal),
    portal,
    explicit: [...(catalogue?.dataPacks ?? []), ...options.dataPacks],
  });
  let library;
  const presets = () => (library ??= presetLibrary({ portal, metadata: sources.solutionData, packs }));
  return { ...loaded, packs, presets };
}

/**
 * The startup profiles of the site whose defaultPersona no persona catalogue of the checked portal's start declares, as
 * far as the sources tell offline (lib/startup-persona.mjs).
 */
async function missingStartupPersonas(args, context, scope, loaded) {
  const { options, catalogue, site } = scope;
  const profiles = Object.entries(catalogue?.profiles ?? {}).filter(([, profile]) => profile.defaultPersona);
  if (!profiles.length) return [];
  const [{ startupPersonaLookup }, { runWithPackRegistries }] = await Promise.all([
    import('./lib/startup-persona.mjs'),
    import('./lib/extensions.mjs'),
  ]);
  const { packs, portal, sources, presets } = await startPacks(args, context, scope, loaded);
  const missingPersona = startupPersonaLookup({
    packs,
    portal,
    metadata: sources.solutionData,
    presets,
    stateFile: options.stateFile,
    simulation: context.simulation,
  });
  const found = [];
  for (const [profile, { defaultPersona: key, datasets }] of profiles) {
    const { preset, presetMode } = startupPresetChoice({ ...args, profile }, { ...context, catalogue });
    const missing = await runWithPackRegistries(packs.registries, () =>
      missingPersona(key, { preset, presetMode, datasets }),
    );
    if (!missing) continue;
    const shared = await sharedPersonaSources(site, { ...args, profile }, context.cwd);
    const unread = [...missing.unread, ...shared];
    found.push({ profile, key, portal: args.portal, personas: missing.personas, unread });
  }
  return found;
}

/**
 * Refuses, in the words of a start, the first profile whose persona every checked portal lacks. A persona that only some
 * portals lack, or that cannot be told offline, is a warning that names its portal.
 */
async function startupPersonaFindings(found, portals, defaultPortal) {
  if (!found.length) return [];
  const [{ unknownPersona }, { profileField }] = await Promise.all([
    import('./lib/startup-persona.mjs'),
    import('./lib/operation-defaults.mjs'),
  ]);
  return [...new Set(found.map(({ profile }) => profile))].flatMap((profile) => {
    const own = found.filter((item) => item.profile === profile);
    const refused = own.filter((item) => !item.unread.length);
    const field = profileField(profile, 'defaultPersona');
    if (refused.length === portals) {
      const { key, personas } = refused.find((item) => item.portal === defaultPortal) ?? refused[0];
      throw Object.assign(new Error(`${field}: ${unknownPersona(key, personas)}`), { code: 'configuration_error' });
    }
    return own.map(({ key, portal, personas, unread }) => {
      const where = portal ? `${field}: portal ${portal}` : field;
      return {
        ...(unread.length
          ? {
              code: 'STARTUP_PERSONA_UNCHECKED',
              message: `${where}: persona "${key}" cannot be checked offline: ${unread.join('; ')}. A start of the profile checks it.`,
            }
          : {
              code: 'STARTUP_PERSONA_UNKNOWN_IN_PORTAL',
              message: `${where}: ${unknownPersona(key, personas)} A start of the profile that runs this portal is refused.`,
            }),
        severity: 'warning',
        profile,
        ...(portal ? { portal } : {}),
      };
    });
  });
}

/** What other sites of a shared organization add to the personas of its state under the same profile. */
async function sharedPersonaSources(site, args, cwd) {
  const members = await additionalPortalOptions(site, args, cwd);
  return members.some((member) => member.startupProfile?.datasets?.length)
    ? ['other sites of its shared organization add datasets']
    : [];
}

/** One portal and its Solutions as a project portal is loaded: what inspect reports for --source and a catalogue site. */
async function loadInspectedPortal(sourceDir, { config, siteMirage, args, ...source }) {
  const { bootstrapProject } = await import('./lib/project-config.mjs');
  const { roots, order } = await resolveSolutionRoots({
    sourceDir,
    explicitRoots: args['solution-root'],
    explicitOrder: args['solution-order'],
    catalogue: siteMirage,
  });
  const { pluginAssemblyBuilds, pluginAssemblySources } = runtimeOptions({ catalogue: siteMirage });
  const {
    portals: [loaded],
  } = await bootstrapProject({
    pluginAssemblyBuilds,
    pluginAssemblySources,
    ...selectedPluginSettings(siteMirage),
    analysisLimits: siteMirage?.analysisLimits,
    solutionRoots: roots,
    solutionOrder: order,
    portals: [{ ...source, sourceDir }],
  });
  return { ...loaded, sources: await inspectedSources(config, roots, order) };
}

/**
 * The metadata findings of a loaded portal that inspect reports, with the verdict on each plug-in step that preflight
 * gives it, the table permissions below an inactive one, the FetchXML of its sources that the portal does not run as
 * written, and the visitor text that it prints without encoding. `settings` selects the configuration (lib/plugin-step-report.mjs hostInputs).
 */
async function inspectedMetadata({ portal, metadata, solutionData }, args, runtime, settings) {
  const { hostInputs, resolvedOperations, withStepsNotRun } = await import('./lib/plugin-step-report.mjs');
  const { operations, sourceFindings, diagnostics } = await resolvedOperations({
    ...hostInputs(args, settings),
    sources: { metadata, solutionData },
    portal,
    runtime,
  });
  const { portalFetchTopFindings } = await import('./lib/portal-fetch-top.mjs');
  const { portalVisitorTextFindings } = await import('./lib/portal-visitor-text.mjs');
  const { inactiveParentFindings } = await import('./lib/permissions.mjs');
  const limits = settings.analysisLimits ?? settings.catalogue?.analysisLimits;
  return [
    ...withStepsNotRun(sourceFindings(metadata.diagnostics), operations),
    ...diagnostics,
    ...inactiveParentFindings(portal, solutionData),
    ...portalFetchTopFindings(portal, limits),
    ...portalVisitorTextFindings(portal, limits),
  ];
}

/** The `preflight` command for these arguments: prints its report and resolves to the exit code. */
async function runPreflight(args, context) {
  const { givenScenario, runtime, out } = context;
  // Same input resolution as serve; sources are loaded without listeners (lib/preflight.mjs).
  const { preflightExitCode } = await import('./lib/capability-report.mjs');
  const { preflight, standalonePreflight } = await import('./lib/preflight.mjs');
  const parses = await shareStoredParses(args, context);
  let report;
  try {
    const { options, catalogue: mirage, site } = await checkedScope(args, context);
    const scenario = await readScenario(args, givenScenario);
    report = await (runtime.kind === 'power-pages' ? preflight : standalonePreflight)({
      ...options,
      configurationFindings: await configurationFindings(
        { catalogue: site ?? context.siteSettings, project: context.project, mirage, cwd: context.cwd },
        args,
      ),
      scenario,
      strict: args.strict === true,
    });
  } finally {
    parses.close();
  }
  const exitCode = preflightExitCode(report);
  printPreflight(report, { json: args.json, summary: args.summary, ok: exitCode === 0 }, out);
  return exitCode;
}

/**
 * Runs one mirage command for its arguments and resolves to the exit code, or to null for a `serve` whose runtime
 * keeps running. Only the process entry (cli.mjs) passes `processEntry`: the start token, the start-up alive reports
 * and the start channel belong to a process, so an in-process caller leaves them alone. Output goes to the given
 * streams, and paths in the arguments resolve against `cwd`, not the process's working directory.
 * @returns {Promise<number | null>}
 */
export async function runMirageCommand( // NOSONAR: the command dispatch of the former module-level entry, kept in one place so the process and in-process entries run the same statements
  argv,
  { stdout = process.stdout, stderr = process.stderr, cwd = process.cwd(), processEntry = false } = {},
) {
  const out = (text) => stdout.write(`${text}\n`);
  const err = (text) => stderr.write(`${text}\n`);
  const printReport = (report, ok) => out(JSON.stringify(reportResult(report, ok), null, 2));
  // The report of both inspect forms (paqvilo mirage inspect and paqvilo lense mirage inspect). A source that could not
  // be read (an "invalid..." finding) makes the command fail; its report is still printed.
  const printInspection = (report, findings = []) => {
    const errors = inspectionErrors(findings);
    exitCode = errors.length ? 1 : 0;
    printReport(
      { command: 'mirage', action: 'inspect', offline: true, writesFiles: [], errors, ...report },
      exitCode === 0,
    );
  };
  let exitCode = 0;
  let phase = 'arguments';
  // Start-up progress goes to the start-up log (stderr) and, when a toolkit command started this runtime and waits for
  // it, to that command (lense/start-channel.mjs).
  const announceStartup = processEntry ? (await import('../lense/start-channel.mjs')).startChannelReporter() : () => {};
  let heldSignals = null;
  // Open while an inspect reads its sources (shareStoredParses).
  let parses = null;
  // The shutdown request of a serve (lib/runtime-shutdown.mjs), made once the arguments are accepted.
  let shutdown;
  const reportStartup = (event) => {
    // From here on an interrupted start would leave companion services behind.
    if (command === 'serve' && event.phase === 'companion-services') heldSignals ??= holdShutdownSignals();
    err(JSON.stringify({ type: 'runtime-startup', ...event }));
    announceStartup(event);
  };
  const invocationCommand = () => {
    for (let i = 0; i < argv.length; i++) {
      const word = argv[i];
      if (word === '--') return argv[i + 1];
      if (!word.startsWith('-')) return word;
      const key = word.startsWith('--') && !word.includes('=') ? word.slice(2) : '';
      if (valueOptions.has(key)) i++;
    }
  };
  const invocationError = (error) => {
    // inspect has two forms; this one gives a failure the code the lense form gives it (lense/cli-envelope.mjs).
    const code = invocationCommand() === 'inspect' ? failureCode(error, phase) : undefined;
    const failure = failedMirageCommand(error, argv, code);
    if (jsonRequested(argv)) out(JSON.stringify(failure));
    else err(printableText(failure.error.message));
  };
  let parsed;
  try {
    parsed = parseMirageOptions(argv);
  } catch (error) {
    invocationError(error);
    // preflight reports invocation errors with exit code 2.
    return invocationCommand() === 'preflight' ? 2 : 1;
  }
  const { values: args, positionals, tokens } = parsed;
  // An explicit --port wins; without one, serve uses the port of the project file, else the catalogue site's
  // mirage.port, as the lifecycle commands do (docs/cli.md: else 8787).
  const portGiven = tokens.some((token) => token.kind === 'option' && token.name === 'port');
  const servePort = (project, catalogue) =>
    runtimePort(portGiven ? args.port : (projectPort(project, catalogue?.port) ?? args.port));
  // The scenario file as the invocation spelled it: the preflight report names that file, not its resolved path.
  const givenScenario = args.scenario;
  // Paths in the arguments name files relative to the invocation's working directory.
  for (const name of ['config', 'project', 'source', 'state', 'state-dir', 'output', 'scenario', 'out', 'repo'])
    if (typeof args[name] === 'string') args[name] = path.resolve(cwd, args[name]);
  if (args['solution-root']) args['solution-root'] = args['solution-root'].map((value) => path.resolve(cwd, value));
  if (args['pack-module'])
    args['pack-module'] = args['pack-module'].map((value) =>
      value.startsWith('./') || value.startsWith('../') ? path.resolve(cwd, value) : value,
    );
  // Held until this process ends: it shows the launcher's record of this runtime to be about a running process.
  if (processEntry && args['start-token'] !== undefined)
    (await import('../lense/process-identity.mjs')).holdStartToken(args['start-token']);
  let statePath = args['state-dir'];
  if (statePath == null) {
    let base;
    if (args.config) base = path.dirname(path.resolve(args.config));
    else if (args.project) base = path.dirname(path.resolve(args.project));
    else base = cwd;
    statePath = path.join(base, '.paqvilo');
  }
  const stateDir = path.resolve(statePath);
  const command = positionals[0] ?? 'serve';
  // A served runtime survives the two faults of project code that would otherwise take it down without a word
  // (lib/project-code-watch.mjs): an error thrown outside a request, and a step handler that never returns.
  // Help serves nothing.
  if (processEntry && command === 'serve' && !args.help) {
    const { guardProjectCodeFaults, watchProjectCode } = await import('./lib/project-code-watch.mjs');
    guardProjectCodeFaults();
    watchProjectCode();
  }
  if (processEntry && command === 'serve' && process.env.MIRAGE_SETUP_RUNTIME) {
    // Started by a toolkit command that waits for this runtime: until its discovery record is published, the runtime
    // says every few seconds that its event loop turns ('alive', lense/startup-progress.mjs), and once it is published
    // that it is ready ('ready', announced where each serve path publishes its record). The launcher's start-up
    // silence bound then ends a runtime that stopped, not one whose start takes long on a loaded host.
    const published = path.join(stateDir, 'simulator', `session-${process.pid}.json`);
    const alive = setInterval(() => {
      fs.access(published).then(
        () => clearInterval(alive),
        () => reportStartup({ phase: 'alive', elapsedMs: Math.round(performance.now()) }),
      );
    }, 5000);
    alive.unref();
  }
  if (args.help && command !== 'help' && !MIRAGE_CORE_COMMANDS.includes(command)) {
    invocationError(unknownCommandError(command));
    return 1;
  }
  if (args.help && positionals.length && MIRAGE_CORE_COMMANDS.includes(command)) {
    try {
      checkMirageSyntax(parsed);
    } catch (error) {
      invocationError(error);
      return command === 'preflight' ? 2 : 1;
    }
    out(helpText(mirageCommandHelp(command, positionals[1]), args.json));
    return 0;
  }
  if (args.help || command === 'help') {
    const { builtinPresets, presetDescriptor } = await import('./lib/presets.mjs');
    const overview = `Power Pages local mirage

Commands: ${MIRAGE_COMMANDS.join(', ')}
Also accepted: setup (the same as paqvilo setup)

  paqvilo mirage serve [--site SITE --env ENV] [--repo PATH]
  paqvilo mirage serve --source PATH --port 8787
  paqvilo mirage inspect --project mirage.project.yml --json
  paqvilo mirage serve --project mirage.project.yml --port 8787
  paqvilo mirage serve --project mirage.project.yml --portal PORTAL_ID
  paqvilo mirage inspect --source PATH --json
  paqvilo mirage preflight (--project FILE [--portal ID] | --config FILE --site ID [--env ID] | --source DIR [--solution-root DIR ...]) [--runtime KIND] [--preset ID] [--scenario FILE] [--strict] [--json]
    exit 0: nothing blocking in scope; 1: blocking requirement(s); 2: invocation or configuration error
  paqvilo mirage render --source PATH --path /PAGE/ --output .paqvilo/page.html
  paqvilo mirage capture-stylesheets --site SITE --env ENV --cdp http://127.0.0.1:PORT --stylesheet /styles/theme.css
  paqvilo mirage capture-snippet-composition --site SITE --env ENV --cdp http://127.0.0.1:PORT --path /PAGE/ --parent-snippet NAME --child-snippet NAME
  ${MIRAGE_DATA_USAGE}

Options (each command accepts its own subset; paqvilo mirage COMMAND --help lists them):
${mirageOptionLines(Object.keys(OPTION_HELP))}
Solution roots (--solution-root, else the catalogue site's mirage solutionRoots, else unpacked solution repositories discovered next to the portal repository) are layered definition-before-extension, and otherwise in the listed order; --solution-order explicit (or solutionOrder: explicit in the catalogue site or project file) keeps only the listed order.
Admin: /_sim/. New workspaces use local data/page modes; saved modes persist.
Default state and evidence paths are under .paqvilo. Map deploymentProfiles in config and pin locally in /_sim/ → Environment; legacy exported Pages profiles use --deployment-profile.
Presets (registry; a portal lists only packs that match it): ${Object.entries(
      Object.keys(builtinPresets).reduce((groups, id) => {
        const pack = presetDescriptor(builtinPresets, id)?.pack ?? 'generic';
        if (!groups[pack]) groups[pack] = [];
        groups[pack].push(id);
        return groups;
      }, {}),
    )
      .map(([pack, ids]) => `${pack}: ${ids.join(', ')}`)
      .join('; ')}
Live access uses the selected connected browser identity. Exact parity requires passing evidence.
${mirageToolOverview()}

Mirage demo: paqvilo mirage demo (editable sample and development browser).
Mirage lifecycle: ${MIRAGE_LIFECYCLE.join(', ')} (paqvilo mirage COMMAND --help lists the options of one).
Mirage setup: paqvilo mirage setup is an alias of paqvilo setup (local configuration workspace at /_setup/).`;
    out(helpText(overview, args.json));
    return 0;
  }
  try {
    if (!MIRAGE_CORE_COMMANDS.includes(command)) throw unknownCommandError(command);
    const isCapture = checkMirageSyntax(parsed);
    for (const token of tokens) {
      if (token.kind === 'option' && token.name === 'port') runtimePort(token.value);
    }

    assertSourceSelection(args);
    // preflight's usage presents --project, --config --site and --source as alternatives (serve and data deliberately
    // take a --site's settings under --project).
    if (command === 'preflight' && args.project && (args.config || args.site))
      throw new Error('Use either --project or --config/--site, not both.');
    assertValueChoices(args);
    if (isCapture && !args.cdp) throw new Error(`${command} requires --cdp for the intended connected browser.`);
    nodeHeapOption(args['node-heap']);
    if (command === 'serve' && !processEntry) throw new Error('mirage serve runs as its own process.');
    if (command === 'render' && (!args.path.startsWith('/') || args.path.startsWith('//') || args.path.includes('\\')))
      throw new Error('Render path must be portal-relative.');
    const data = command === 'data' ? await import('./lib/data-generation.mjs') : null;
    if (data) data.validateDataCommand(positionals.slice(1), args);
    else if (args['solution-order'] !== undefined) {
      const { assertSolutionOrder } = await import('./lib/solution-roots.mjs');
      assertSolutionOrder(args['solution-order'], args.project);
    }
    assertInputPaths(args);
    await loadCommandRuntime();
    shutdown = shutdownRequest();
    await loadCommandSettings();
    if (data) {
      // Unlike inspect and serve, data loads its packs without composing an organization.
      await import('./lib/provider-modules.mjs');
      // data scaffold resolves its portal like serve: a project file and portal,
      // an explicit --source (solution roots discovered unless --solution-root),
      // or the toolkit catalogue site/environment (--site/--env/--repo).
      // The catalogue site's data packs (its mirage.dataPacks), as serve registers them, beside --pack-module.
      // A project names its own packs: there --site is only checked, as serve checks it.
      const site = await catalogueSiteMirage(args, cwd, args.project);
      const siteMirage = args.project ? undefined : site;
      const { projectConfig, ...resolved } =
        positionals[1] === 'scaffold' || args['materialize-persona-memberships']
          ? await resolveDataSource(args, cwd)
          : await resolveGenerationSource(args, cwd, siteMirage?.mirageConfig);
      printReport(
        await data.runDataCommand(
          positionals.slice(1),
          { ...args, ...resolved, catalogueDataPacks: siteMirage?.mirageConfig?.dataPacks ?? [] },
          projectConfig,
        ),
      );
    } else {
      phase = 'configuration';
      // Preflight reports a missing Solution folder as a blocking requirement.
      const project = args.project
        ? await loadProjectConfig(args.project, { allowMissingSolutions: command === 'preflight' })
        : null;
      const siteSettings = effectiveSelection(
        (await catalogueSiteMirage(args, cwd, project)) ?? (await folderStandaloneSite(args, cwd, project)),
        args,
      );
      const profileMirage = siteSettings?.mirageConfig;
      const runtime = runtimeSettings(
        args.runtime ? { kind: args.runtime } : (project?.runtime ?? profileMirage?.runtime),
      );
      const simulation = simulationSettings(
        args.simulation ? { level: args.simulation } : (project?.simulation ?? profileMirage?.simulation),
      );
      if (project && args.source) throw new Error('Use either --project or --source, not both.');
      if (project && args['solution-root']?.length)
        throw new Error('--solution-root is supplied by the project configuration.');
      if (project && args['data-model'])
        throw new Error("--data-model is supplied by the project configuration (the portal's dataModel).");
      if (project && args.portal && !project.portals.some((p) => p.id === args.portal))
        throw unknownPortal(project, args.portal);
      if (args.profile && runtime.kind !== 'power-pages')
        throw new Error('Startup profiles require a Power Pages site.');
      const context = {
        cwd,
        givenScenario,
        project,
        profileMirage,
        siteSettings,
        stateDir,
        runtime,
        simulation,
        out,
      };
      phase = 'execution';
      let createPortalRenderer;
      if (command === 'inspect' && runtime.kind === 'power-pages')
        ({ createPortalRenderer } = await import('./lib/liquid.mjs'));
      if (command === 'preflight') exitCode = await runPreflight(args, context);
      else if (runtime.kind !== 'power-pages') {
        if (!['serve', 'inspect'].includes(command)) throw new Error(`${command} requires a Power Pages runtime.`);
        if (args.source || args.portal || args.cdp)
          throw new Error(
            'Standalone runtimes select a project or solution roots without a portal, source, or live browser.',
          );
        const roots = project?.solutionRoots ?? args['solution-root'] ?? profileMirage?.solutionRoots ?? [];
        if (processEntry && command === 'serve') verifyChildBinding(args, siteSettings, roots);
        const order = project?.solutionOrder ?? args['solution-order'] ?? profileMirage?.solutionOrder;
        if (command === 'inspect') {
          parses = await shareStoredParses(args, context);
          await checkInspected(args, context);
          // The same Dataverse API validation as serve's startup (lib/standalone-runtime.mjs).
          const { standaloneDataverseSettings } = await import('./lib/dataverse-settings.mjs');
          standaloneDataverseSettings(runtime.kind, runtimeOptions({ project, catalogue: profileMirage }).dataverse);
          const choice = startupPresetChoice(args, { project, catalogue: profileMirage });
          const { loadOrganizationSources } = await import('./lib/solution-runtime-source.mjs');
          const source = await loadOrganizationSources({
            analysisLimits: project?.analysisLimits ?? profileMirage?.analysisLimits,
            solutionRoots: roots,
            solutionOrder: order,
            ...selectedPluginSettings(profileMirage),
            modelDriven: project?.modelDriven ?? profileMirage?.modelDriven,
            lcid: project?.lcid,
            pluginAssemblyBuilds: runtimeOptions({ project, catalogue: profileMirage }).pluginAssemblyBuilds,
            pluginAssemblySources: runtimeOptions({ project, catalogue: profileMirage }).pluginAssemblySources,
          });
          const { hostInputs, resolvedOperations, withStepsNotRun } = await import('./lib/plugin-step-report.mjs');
          const projectRoot = project?.configFile ?? siteSettings?.configFile;
          const steps = await resolvedOperations({
            ...hostInputs(args, {
              project,
              catalogue: profileMirage,
              projectRoot: projectRoot ? path.dirname(projectRoot) : cwd,
            }),
            sources: source,
            runtime,
          });
          printInspection({
            ...(project ? projectFiles(project) : {}),
            runtime,
            simulation,
            startupPreset: { name: choice.preset, mode: choice.presetMode, from: choice.from },
            portals: [],
            ...(await inspectedSources(siteSettings, roots, order)),
            solutions: roots,
            applications: source.metadata.modelDrivenApps,
            modelDriven: project?.modelDriven ?? profileMirage?.modelDriven ?? { trustedExtensions: false },
            clientExtensions: {
              resources: source.clientResources.resources.map(({ name, type }) => ({ name, type })),
              controls: source.clientResources.pcf.controls.map(({ name, controlType }) => ({ name, controlType })),
            },
            entities: Object.keys(source.metadata.entities),
            diagnostics: [
              ...(await inspectedConfiguration({ catalogue: siteSettings, project, mirage: profileMirage, cwd })),
              ...withStepsNotRun(steps.sourceFindings(source.metadata.diagnostics), steps.operations),
              ...steps.diagnostics,
              ...source.solutionData.diagnostics,
              ...source.clientResources.diagnostics,
            ],
          });
        } else {
          const stateFile = path.resolve(
            args.state ?? standaloneStateFile(stateDir, project, siteSettings, roots, runtime),
          );
          let stop;
          const standaloneProjectRoot = () => {
            if (project) return path.dirname(project.configFile);
            if (args.config) return path.dirname(path.resolve(args.config));
            return cwd;
          };
          // Settings of every registered key (config-keys.mjs); command-line choices follow.
          const startup =
            command === 'serve'
              ? startupPresetChoice(args, { project, catalogue: profileMirage })
              : commandLinePreset(args);
          const configurationCheck = await configurationCheckFor(
            command,
            args,
            cwd,
            args.site ?? siteSettings?.siteName,
          );
          const simulator = await createSimulator({
            configurationCheck,
            configurationFindings: await configurationFindings(
              { catalogue: siteSettings, project, mirage: profileMirage, cwd },
              args,
            ),
            ...runtimeOptions({ project, catalogue: profileMirage, args }),
            ...selectedPluginSettings(profileMirage),
            configuredSettings: configuredSettingKeys({ project, catalogue: profileMirage }),
            onStartup: reportStartup,
            stateDir,
            runtime,
            simulation,
            solutionRoots: roots,
            solutionOrder: order,
            stateFile,
            ...stateFolderOption(project, 'organization', stateFile),
            port: servePort(project, profileMirage),
            project: project && projectSummary(project),
            projectRoot: standaloneProjectRoot(),
            dataPacks: [
              ...(profileMirage?.dataPacks ?? []),
              ...(args['pack-module'] ?? []).map((module) => ({ module })),
            ],
            setup: setupOptions(args, project, siteSettings),
            preset: startup.preset,
            presetMode: startup.presetMode,
            ...refreshOptions(args),
            presetConfiguration: startup.presetConfiguration,
            watch: !args['no-watch'] && project?.watch !== false,
            onShutdown: shutdown.onShutdown,
          });
          const discovery = path.join(stateDir, 'simulator', `session-${process.pid}.json`);
          try {
            await fs.mkdir(path.dirname(discovery), { recursive: true });
            await fs.writeFile(
              discovery,
              JSON.stringify(
                {
                  pid: process.pid,
                  // The machine this number belongs to: on a shared folder another host must not read it as its own.
                  host: lockHost(),
                  runtime,
                  project: project?.configFile ?? null,
                  sourceDir: null,
                  ...startedSources(siteSettings, roots, simulator),
                  stateFile,
                  url: simulator.url,
                  adminUrl: adminEntryOf(simulator),
                  appsUrl: simulator.appsUrl,
                  discovery,
                  // What status shows while the runtime does not answer.
                  running: simulator[RUNNING]?.(),
                },
                null,
                2,
              ),
            );
            ({ stop } = registerRuntimeShutdown({
              close: () => simulator.close(),
              pending: () => [simulator.pendingWork()],
              discovery,
              stateDir,
              held: heldSignals,
              request: shutdown,
            }));
            const started = simulator.status();
            printReport({
              pid: process.pid,
              runtime,
              simulation: started.simulation,
              startupPreset: started.startupPreset,
              ...startedSources(siteSettings, roots, simulator),
              url: simulator.url,
              adminUrl: adminEntryOf(simulator),
              appsUrl: simulator.appsUrl,
              dataverse: started.dataverse,
              ...sourceWarnings(simulator),
              discovery,
            });
            reportStartup({ phase: 'ready', elapsedMs: Math.round(performance.now()) });
          } catch (error) {
            // An unpublished standalone runtime can already own live companion processes.
            await (stop ? stop().catch(() => {}) : discardUnpublished(discovery, () => simulator.close()));
            throw error;
          }
        }
      } else if (project && command === 'inspect') {
        parses = await shareStoredParses(args, context);
        const personaWarnings = await checkInspected(args, context);
        const { bootstrapProject } = await import('./lib/project-config.mjs');
        const selected = args.portal ? project.portals.filter((p) => p.id === args.portal) : project.portals;
        const bootstrapped = await bootstrapProject({ ...project, portals: selected });
        // A source with zero recognised pages is not a portal: fail loudly, naming its layout.
        for (const { portal } of bootstrapped.portals) assertPortalSource(portal);
        const choice = startupPresetChoice(args, { project, catalogue: profileMirage });
        const metadataFindings = new Map();
        for (const loaded of bootstrapped.portals)
          metadataFindings.set(
            loaded.id,
            await inspectedMetadata(loaded, args, runtime, {
              project,
              portal: selected.find((item) => item.id === loaded.id),
              projectRoot: path.dirname(project.configFile),
              analysisLimits: profileMirage?.analysisLimits,
            }),
          );
        const findings = bootstrapped.portals.flatMap(({ id, portal }) => [
          ...portal.diagnostics,
          ...metadataFindings.get(id),
        ]);
        printInspection(
          {
            ...projectFiles(project),
            version: project.version,
            defaultPortal: project.defaultPortal,
            lcid: project.lcid,
            solutionOrder: project.solutionOrder,
            startupPreset: { name: choice.preset, mode: choice.presetMode, from: choice.from },
            portals: bootstrapped.portals.map(
              ({
                id,
                sourceDir,
                origin,
                reference,
                solutions,
                portal,
                metadata,
                solutionData,
                deploymentProfiles,
                activeProfiles,
              }) => ({
                id,
                sourceDir: portal.sourceDir ?? sourceDir,
                origin: projectOrigin(project, { origin, reference }),
                solutions,
                format: portal.format,
                layout: portal.source?.dialect ?? null,
                dataModel: portal.dataModel,
                dataModelSource: portal.dataModelSource,
                profileSelection: deploymentProfilesSummary(deploymentProfiles, activeProfiles),
                serverLogics: (portal.serverLogics ?? []).map((item) => item.name),
                cloudFlows: (portal.cloudFlows ?? []).map((item) => item.name),
                solutionData: solutionData.stats,
                pages: portal.pages.map((page) => ({
                  id: page.id,
                  name: page.name,
                  url: page.url,
                  pageTemplateId: page.pageTemplateId,
                })),
                templates: new Set(Object.values(portal.templates)).size,
                snippets: Object.keys(portal.snippets).length,
                assets: portal.webFiles.length,
                forms: portal.forms.length,
                lists: portal.lists.length,
                liquidSyntax: createPortalRenderer(portal).inspectCapabilities(),
                solutionMetadata: metadata.summary,
                diagnostics: [...portal.diagnostics, ...metadataFindings.get(id)],
              }),
            ),
            solutions: project.solutions,
            references: project.references,
            defaultReference: project.defaultReference?.id ?? null,
            dataPacks: project.dataPacks,
            // Findings of the project file itself (an unknown key of a version-1 project is ignored and reported).
            diagnostics: [
              ...(await inspectedConfiguration({ catalogue: siteSettings, project, mirage: profileMirage, cwd })),
              ...personaWarnings,
            ],
            solutionDiagnostics: bootstrapped.solutionData.diagnostics,
          },
          findings,
        );
      } else if (project && command === 'serve' && !args.portal) {
        const port = servePort(project);
        if (port && port + project.portals.length - 1 > 65535)
          throw new Error('The configured portal count exceeds the available port range.');
        const sessions = [];
        const configurationCheck = await configurationCheckFor(command, args, cwd, args.site);
        const fileFindings = await configurationFindings(
          { catalogue: siteSettings, project, mirage: profileMirage, cwd },
          args,
        );
        // The portals share their Solution roots: each file is parsed once during startup.
        const sharedParses = shareSolutionParses();
        const closeSessions = async () => {
          const results = await Promise.allSettled(sessions.map(({ simulator }) => simulator.close()));
          const errors = results.filter((result) => result.status === 'rejected').map((result) => result.reason);
          if (errors.length) throw new AggregateError(errors, 'Runtime shutdown failed');
        };
        const discovery = path.join(stateDir, 'simulator', `session-${process.pid}.json`);
        try {
          for (let index = 0; index < project.portals.length; index++) {
            shutdown.throwIfAsked();
            const portal = project.portals[index];
            const stateFile = args.state
              ? portalStateFile(args.state, project, portal)
              : projectStateFile(project, portal.id, path.join(stateDir, 'simulator/projects'));
            const startup = startupPresetChoice(args, { project, catalogue: profileMirage });
            const simulator = await createSimulator({
              // The catalogue site that --config --site names (lense start --project passes them) applies under the project.
              ...runtimeOptions({ project, portal, catalogue: profileMirage, args }),
              configuredSettings: configuredSettingKeys({ project, portal, catalogue: profileMirage }),
              configurationCheck,
              configurationFindings: fileFindings,
              onStartup: reportStartup,
              stateDir,
              setup: setupOptions(args, project),
              sourceDir: portal.sourceDir,
              stateFile,
              ...stateFolderOption(project, portal.id, stateFile),
              preset: startup.preset,
              presetMode: startup.presetMode,
              ...refreshOptions(args),
              presetConfiguration: startup.presetConfiguration,
              port: port ? port + index : 0,
              origin: projectOrigin(project, portal) ?? args.origin,
              solutionRoots: portal.solutionRoots,
              project: projectSummary(project, portal.id),
              deploymentProfile: portal.deploymentProfile ?? undefined,
              watch: !args['no-watch'] && project.watch !== false,
              onShutdown: shutdown.onShutdown,
              // A source with zero recognised pages is refused, naming its layout.
              requirePortalSource: true,
              allowLiveWrites: args['allow-live-writes'] === true,
            });
            sessions.push({ portal, simulator, stateFile });
            // Keep the runtime in the cleanup set even when browser attachment fails.
            if (args.cdp) await simulator.live.connect(args.cdp);
          }
          await fs.mkdir(path.dirname(discovery), { recursive: true });
          await fs.writeFile(
            discovery,
            JSON.stringify(
              {
                pid: process.pid,
                // The machine this number belongs to: on a shared folder another host must not read it as its own.
                host: lockHost(),
                project: project.configFile,
                portals: sessions.map(({ portal, simulator, stateFile }) => ({
                  id: portal.id,
                  sourceDir: portal.sourceDir,
                  stateFile,
                  url: simulator.url,
                  adminUrl: adminEntryOf(simulator),
                  appsUrl: simulator.appsUrl,
                  identityProvider: {
                    origin: simulator.identityProvider.origin,
                    port: simulator.identityProvider.port,
                  },
                  running: simulator[RUNNING]?.(),
                })),
                discovery,
              },
              null,
              2,
            ),
          );
        } catch (error) {
          await discardUnpublished(discovery, closeSessions);
          throw error;
        } finally {
          sharedParses.close();
        }
        // Before the report: a caller may stop the runtime as soon as it reads the address.
        const { stop } = registerRuntimeShutdown({
          close: closeSessions,
          pending: () => sessions.map(({ simulator }) => simulator.pendingWork()),
          discovery,
          stateDir,
          held: heldSignals,
          request: shutdown,
        });
        const report = () => ({
          project: project.configFile,
          portals: sessions.map(({ portal, simulator, stateFile }) => {
            const {
              config: startedConfig,
              status: startedStatus,
              dataverse: startedDataverse,
            } = simulator.state({ summary: true });
            return {
              id: portal.id,
              sourceDir: portal.sourceDir,
              ...stateReport(stateFile, simulation?.level),
              url: simulator.url,
              adminUrl: adminEntryOf(simulator),
              appsUrl: simulator.appsUrl,
              // Portal pages carry only site-setting headers unless confinement is opted in.
              confinePortalPages: startedConfig.confinePortalPages,
              signInPath: startedStatus.bootstrap.signInPath,
              startupPreset: startedStatus.startupPreset,
              // External sign-in's local identity provider: its own loopback port, closed with the runtime.
              identityProvider: {
                origin: simulator.identityProvider.origin,
                port: simulator.identityProvider.port,
              },
              // "disabled" unless started with --allow-live-writes.
              liveWrites: simulator.live.status().liveWrites,
              // The organization API (origin, authority, tenant) the standalone report also prints; `enabled: false` when off.
              dataverse: startedDataverse,
              ...sourceWarnings(simulator),
            };
          }),
          discovery,
        });
        try {
          printReport(report());
        } catch (error) {
          await stop().catch(() => {});
          throw error;
        }
        reportStartup({ phase: 'ready', elapsedMs: Math.round(performance.now()) });
      } else {
        let sourceDir = args.source,
          origin = args.origin;
        let configuredPortal = null;
        let siteMirage = null,
          selectedConfig;
        let sourceConfigFile = args.config;
        if (project) {
          configuredPortal = project.portals.find((p) => p.id === (args.portal ?? project.defaultPortal));
          sourceDir = configuredPortal.sourceDir;
          origin = projectOrigin(project, configuredPortal) ?? origin;
          if (args.config && args.site) {
            const { loadConfig } = await import('../lense/config.mjs');
            siteMirage = (await loadConfig(sourceOptionsFor(args, cwd))).mirageConfig;
          }
        } else if (!sourceDir) {
          const { loadConfig } = await import('../lense/config.mjs');
          const cfg = await loadConfig(sourceOptionsFor(args, cwd));
          selectedConfig = effectiveSelection(cfg, args);
          sourceDir = cfg.sourceDir;
          sourceConfigFile = cfg.configFile;
          origin ??= /^https:\/\//i.test(cfg.origin ?? '') ? cfg.origin : null;
          args.site ??= cfg.siteName;
          siteMirage = cfg.mirageConfig ?? null;
        } else if (args.site) {
          // --source with a catalogued --site (as `mirage dev` launches serve): the site's
          // mirage settings (observed behaviour, catalogued roots) still apply; --source replaces only its source.
          const { loadConfig } = await import('../lense/config.mjs');
          const cfg = await loadConfig(sourceOptionsFor(args, cwd));
          selectedConfig = effectiveSelection(cfg, args);
          sourceConfigFile = cfg.configFile;
          siteMirage = cfg.mirageConfig ?? null;
        }
        const deploymentProfile = args['deployment-profile'] ?? configuredPortal?.deploymentProfile;
        // The data model of a YAML source: --data-model, else the project portal's or catalogue
        // site's dataModel, else the source's default (lib/importer.mjs).
        const dataModel =
          args['data-model'] ?? (project ? configuredPortal?.dataModel : siteMirage?.dataModel) ?? undefined;
        if (command === 'inspect') {
          parses = await shareStoredParses(args, context);
          const personaWarnings = await checkInspected(args, context);
          const profileConfig = resolveDeploymentProfiles(siteMirage?.deploymentProfiles);
          const loaded = await loadInspectedPortal(sourceDir, {
            config: selectedConfig,
            siteMirage,
            args,
            deploymentProfile,
            deploymentProfiles: profileConfig,
            dataModel,
            observed: siteMirage?.observed,
          });
          // A source with zero recognised pages is not a portal: fail loudly, naming its layout.
          const { portal, metadata, solutionData, activeProfiles, sources } = loaded;
          assertPortalSource(portal);
          const metadataFindings = await inspectedMetadata(loaded, args, runtime, {
            catalogue: siteMirage,
            projectRoot: sourceConfigFile ? path.dirname(path.resolve(sourceConfigFile)) : cwd,
          });
          const diagnostics = [
            ...portal.diagnostics,
            ...metadataFindings,
            ...solutionData.diagnostics,
            ...personaWarnings,
            ...(await inspectedConfiguration({ catalogue: selectedConfig, mirage: siteMirage, cwd })),
          ];
          const choice = startupPresetChoice(args, { project, catalogue: siteMirage });
          printInspection(
            {
              sourceDir: portal.sourceDir,
              ...sources,
              startupPreset: { name: choice.preset, mode: choice.presetMode, from: choice.from },
              profileSelection: deploymentProfilesSummary(profileConfig, activeProfiles),
              format: portal.format,
              layout: portal.source?.dialect ?? null,
              dataModel: portal.dataModel,
              dataModelSource: portal.dataModelSource,
              serverLogics: (portal.serverLogics ?? []).map((item) => item.name),
              cloudFlows: (portal.cloudFlows ?? []).map((item) => item.name),
              pages: portal.pages.map((p) => ({
                id: p.id,
                name: p.name,
                url: p.url,
                pageTemplateId: p.pageTemplateId,
              })),
              templates: new Set(Object.values(portal.templates)).size,
              snippets: Object.keys(portal.snippets).length,
              assets: portal.webFiles.length,
              forms: portal.forms.length,
              lists: portal.lists.length,
              liquidSyntax: createPortalRenderer(portal).inspectCapabilities(),
              solutionLayers: solutionData.layers.map(({ solution }) => solution),
              solutionData: solutionData.stats,
              solutionMetadata: metadata.summary,
              diagnostics,
            },
            diagnostics,
          );
        } else if (
          command === 'serve' ||
          command === 'render' ||
          command === 'capture-stylesheets' ||
          command === 'capture-snippet-composition'
        ) {
          const capturing = ['capture-stylesheets', 'capture-snippet-composition'].includes(command);
          if (capturing && !args.cdp) throw new Error(`${command} requires --cdp for the intended connected browser.`);
          if (capturing && args.preset)
            throw new Error(`${command} does not apply presets. Apply --preset when starting serve.`);
          if (command === 'capture-stylesheets' && !args.stylesheet?.length)
            throw new Error('capture-stylesheets requires --stylesheet PATH (repeatable).');
          // The runtime refuses the same list (OBSERVED_STYLESHEET_PATHS); say so before starting it and the browser.
          if (command === 'capture-stylesheets' && new Set(args.stylesheet).size > 32)
            throw new Error('capture-stylesheets accepts one to 32 --stylesheet paths.');
          if (command === 'capture-snippet-composition' && (!args['parent-snippet'] || !args['child-snippet']))
            throw new Error('capture-snippet-composition requires --parent-snippet NAME and --child-snippet NAME.');
          // Refused before the runtime starts (and prints its startup events): the capture reads the live HTTPS portal.
          if (capturing && !/^https:\/\//i.test(origin ?? ''))
            throw new Error(
              `${command} needs the live portal's HTTPS origin: select an --env whose origin is HTTPS or pass --origin https://<portal host>.`,
            );
          const port = command === 'serve' ? servePort(project, profileMirage) : 0;
          let stateFile = path.resolve(
            args.state ??
              (project
                ? projectStateFile(project, configuredPortal.id, path.join(stateDir, 'simulator/projects'))
                : path.join(stateDir, 'simulator', args.site ?? 'default', 'state.json')),
          );
          // Solution roots are resolved as bootstrap-report resolves them: --solution-root,
          // else the catalogue site's mirage roots, else discovery; layered in derived
          // order unless --solution-order explicit (or the site's solutionOrder: explicit).
          const resolvedRoots = project
            ? { roots: configuredPortal.solutionRoots, order: project.solutionOrder }
            : await resolveSolutionRoots({
                sourceDir,
                explicitRoots: args['solution-root'],
                explicitOrder: args['solution-order'],
                catalogue: siteMirage,
                cacheFile: path.join(path.dirname(stateFile), 'cache', 'solution-sources.json'),
              });
          const solutionRoots = resolvedRoots.roots;
          if (processEntry && command === 'serve') verifyChildBinding(args, selectedConfig, solutionRoots);
          if (!args.state && (selectedConfig?.sourceSelection || selectedConfig?.site?.organization))
            stateFile = catalogueStateFile(path.join(stateDir, 'simulator'), selectedConfig, solutionRoots);
          if (command === 'render' && args.output) {
            const { assertReportOutput } = await import('./lib/report-output.mjs');
            await assertReportOutput(args.output, {
              sourceRoots: [sourceDir, ...solutionRoots, siteMirage?.selectedPluginRoot],
              inputFiles: [sourceConfigFile, project?.configFile, stateFile],
            });
          }
          const powerPagesProjectRoot = () => {
            if (args.config) return path.dirname(path.resolve(args.config));
            if (project?.configFile) return path.dirname(project.configFile);
            return cwd;
          };
          // Only a runtime started to serve takes the project or catalogue default; render and the captures use the command line.
          const startup =
            command === 'serve'
              ? startupPresetChoice(args, { project, catalogue: siteMirage })
              : commandLinePreset(args);
          const members = command === 'serve' ? await additionalPortalOptions(selectedConfig, args, cwd) : [];
          if (command === 'serve' && !project?.implicitGrant)
            await assertSiteSigningKeys(selectedConfig, siteMirage, members, { sourceDir, solutionRoots });
          const configurationCheck = await configurationCheckFor(command, args, cwd, args.site);
          const simulator = await createSimulator({
            additionalPortals: members.map((member) => ({
              ...portalEntryOptions(member),
              setup: { ...member.setup, ...setupCommand(args) },
            })),
            configurationCheck,
            configurationFindings: await configurationFindings(
              { catalogue: selectedConfig ?? siteSettings, project, mirage: siteMirage, cwd },
              args,
            ),
            // Settings of every registered key (config-keys.mjs: project portal, project, catalogue site).
            ...runtimeOptions({ project, portal: configuredPortal, catalogue: siteMirage, args }),
            // Offline rendering and asset capture do not launch the site's companion processes.
            ...(command !== 'serve' && { startupProfile: undefined }),
            ...selectedPluginSettings(siteMirage),
            configuredSettings: configuredSettingKeys({ project, portal: configuredPortal, catalogue: siteMirage }),
            onStartup: reportStartup,
            stateDir,
            setup: setupOptions(args, project, selectedConfig),
            sourceDir,
            dataPacks: [...(siteMirage?.dataPacks ?? []), ...(args['pack-module'] ?? []).map((module) => ({ module }))],
            runtime,
            simulation,
            projectRoot: powerPagesProjectRoot(),
            ...(project ? { project: projectSummary(project, configuredPortal.id) } : {}),
            stateFile,
            ...stateFolderOption(project, configuredPortal?.id, stateFile),
            preset: startup.preset,
            presetMode: startup.presetMode,
            ...refreshOptions(args),
            presetConfiguration: startup.presetConfiguration,
            port,
            origin,
            solutionRoots,
            solutionOrder: resolvedRoots.order,
            deploymentProfile,
            dataModel,
            watch: command === 'serve' && !args['no-watch'] && project?.watch !== false,
            ...(command === 'serve' ? { onShutdown: shutdown.onShutdown } : {}),
            // A source with zero recognised pages is refused, naming its layout.
            requirePortalSource: true,
            allowLiveWrites: args['allow-live-writes'] === true,
          });
          let closeFailed = () => simulator.close();
          try {
            // A state file keeps the reference origin chosen earlier; a capture must read the portal it was given.
            const savedOrigin = simulator.live.status().origin;
            if (capturing && savedOrigin !== new URL(origin).origin)
              throw new Error(
                `${command}: the state file ${stateFile} routes live requests to ${savedOrigin}, not ${new URL(origin).origin}; pass --state with a state file for this portal.`,
              );
            if (args.cdp) await simulator.live.connect(args.cdp);
            if (capturing) {
              const state = simulator.state();
              const capturePayload = () =>
                command === 'capture-stylesheets'
                  ? { paths: args.stylesheet }
                  : { path: args.path, parentName: args['parent-snippet'], childName: args['child-snippet'] };
              const response = await fetch(`${simulator.url}/__sim/api/assets/${command}`, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  'X-Sim-CSRF': state.csrf,
                },
                body: JSON.stringify(capturePayload()),
              });
              const report = await response.json();
              const capture = report.report ?? report;
              // A snippet request observes one pair. Only the stylesheet endpoint returns arrays.
              const counts =
                command === 'capture-snippet-composition'
                  ? { captured: Number(report.applied === true), failures: Number(!response.ok) }
                  : { captured: capture.captured?.length ?? 0, failures: capture.failures?.length ?? 0 };
              printReport({ ...report, counts }, response.ok);
              exitCode = response.ok ? 0 : 1;
              await simulator.close();
            } else if (command === 'render') {
              const target = new URL(args.path, simulator.url);
              if (target.origin !== simulator.url) throw new Error('Render path escaped the local simulator.');
              // A redirect is reported, never followed: the runtime's answer is the render result.
              const response = await fetch(target, { redirect: 'manual' });
              const location = response.headers.get('location');
              const redirected = response.status >= 300 && response.status < 400;
              if (redirected) {
                await response.body?.cancel();
                if (!args.output) {
                  await simulator.close();
                  throw new Error(
                    `Render path ${args.path} answered ${response.status} to ${location}; render the target path instead.`,
                  );
                }
                printReport(
                  {
                    status: response.status,
                    location,
                    output: null,
                    diagnostics: simulator.state().diagnostics,
                  },
                  response.ok,
                );
              } else if (args.output) {
                const output = path.resolve(args.output);
                await fs.mkdir(path.dirname(output), { recursive: true });
                // A response without a body (204, 304) still writes the file, empty.
                await pipeline(
                  response.body ? Readable.fromWeb(response.body) : Readable.from([]),
                  createWriteStream(output),
                );
                printReport(
                  {
                    status: response.status,
                    output,
                    diagnostics: simulator.state().diagnostics,
                  },
                  response.ok,
                );
              } else out(await response.text());
              exitCode = response.ok ? 0 : 1;
              await simulator.close();
            } else {
              const organizationReport = groupReport(simulator, selectedConfig, members, { stateFile });
              const discovery = path.join(stateDir, 'simulator', `session-${process.pid}.json`);
              closeFailed = () => discardUnpublished(discovery, () => simulator.close());
              await fs.mkdir(path.dirname(discovery), { recursive: true });
              await fs.writeFile(
                discovery,
                JSON.stringify(
                  {
                    pid: process.pid,
                    // The machine this number belongs to: on a shared folder another host must not read it as its own.
                    host: lockHost(),
                    url: simulator.url,
                    adminUrl: adminEntryOf(simulator),
                    appsUrl: simulator.appsUrl,
                    identityProvider: {
                      origin: simulator.identityProvider.origin,
                      port: simulator.identityProvider.port,
                    },
                    sourceDir,
                    ...startedSources(selectedConfig, solutionRoots, simulator),
                    ...organizationReport,
                    stateFile,
                    running: simulator[RUNNING]?.(),
                  },
                  null,
                  2,
                ),
              );
              // Before the report: a caller may stop the runtime as soon as it reads the address.
              ({ stop: closeFailed } = registerRuntimeShutdown({
                close: () => simulator.close(),
                pending: () => [simulator.pendingWork()],
                discovery,
                stateDir,
                held: heldSignals,
                request: shutdown,
              }));
              const {
                config: startedConfig,
                status: startedStatus,
                dataverse: startedDataverse,
              } = simulator.state({ summary: true });
              printReport({
                url: simulator.url,
                adminUrl: adminEntryOf(simulator),
                appsUrl: simulator.appsUrl,
                sourceDir,
                ...startedSources(selectedConfig, solutionRoots, simulator),
                ...groupReport(simulator, selectedConfig, members, stateReport(stateFile, simulation?.level)),
                ...stateReport(stateFile, simulation?.level),
                discovery,
                // Portal pages carry only site-setting headers unless confinement is opted in.
                confinePortalPages: startedConfig.confinePortalPages,
                signInPath: startedStatus.bootstrap.signInPath,
                startupPreset: startedStatus.startupPreset,
                // External sign-in's local identity provider: its own loopback port, closed with the runtime.
                identityProvider: {
                  origin: simulator.identityProvider.origin,
                  port: simulator.identityProvider.port,
                },
                // "disabled" unless started with --allow-live-writes.
                liveWrites: simulator.live.status().liveWrites,
                // The organization API (origin, authority, tenant) the standalone report also prints; `enabled: false` when off.
                dataverse: startedDataverse,
                ...sourceWarnings(simulator),
              });
              reportStartup({ phase: 'ready', elapsedMs: Math.round(performance.now()) });
            }
          } catch (error) {
            // The failure of the command is the one to report.
            await closeFailed().catch(() => {});
            throw error;
          }
        } else throw new Error(`Unknown command: ${command}`);
      }
    }
  } catch (error) {
    if (brokenInstallation.has(error)) throw error;
    heldSignals?.release();
    invocationError(error);
    exitCode = command === 'preflight' ? 2 : 1;
  } finally {
    parses?.close();
  }
  return command === 'serve' && exitCode === 0 ? null : exitCode;
}

/**
 * Closes the runtimes of a start that failed before its discovery record was registered, and removes what was written
 * of that record. The failure of the start is the one to report, so a failing close is not.
 */
async function discardUnpublished(discovery, close) {
  await close().catch(() => {});
  await fs.rm(discovery, { force: true }).catch(() => {});
}

/** Portal source and solution roots for data commands, resolved like serve. */
async function resolveDataSource(options, cwd) {
  return options.project ? projectDataSource(options) : catalogueDataSource(options, cwd);
}

/**
 * The source `data generate` passes to the pack's dataset(): the selected portal and its Solution roots, the Solution roots
 * alone of a standalone project or site, or nothing when the command names no source.
 */
async function resolveGenerationSource(options, cwd, siteMirage) {
  if (options.project) {
    const project = await loadProjectConfig(options.project);
    if (project.portals.length) return projectDataSource(options, project);
    return {
      projectConfig: project,
      'solution-root': project.solutionRoots,
      solutionOrder: project.solutionOrder,
      lcid: project.lcid,
    };
  }
  if ((siteMirage?.runtime?.kind ?? 'power-pages') !== 'power-pages' && !options.source)
    return {
      'solution-root': siteMirage.solutionRoots,
      solutionOrder: siteMirage.solutionOrder,
      lcid: siteMirage.dataverse?.localeId,
    };
  return options.source || siteMirage ? catalogueDataSource(options, cwd) : {};
}

/**
 * The default site of the catalogue in this folder when it has no portal: a command without a selection means it, as the
 * same command with --config does. Undefined for a portal site, which is resolved with its environment.
 */
async function folderStandaloneSite(args, cwd, project) {
  const config = path.resolve(cwd, 'paqvilo.config.yml');
  const named =
    project || ['site', 'config', 'source-profile', 'source', 'repo', 'runtime'].some((option) => args[option]);
  if (named || !(await fs.stat(config).catch(() => null))?.isFile()) return undefined;
  const site = await catalogueSiteMirage({ ...args, config }, cwd, project);
  return site?.mirageConfig?.runtime?.kind && site.mirageConfig.runtime.kind !== 'power-pages' ? site : undefined;
}

/**
 * The Mirage settings of the catalogue site a command names (--site), or of the catalogue's default site when --config
 * names a catalogue without --site, --project or --source: the site Power Pages commands select (PAQVILO_SITE, then
 * defaultSite, then the first site). A standalone site (no portal) is read from the catalogue as it is, so its packs,
 * Solution roots and personas apply to standalone runtimes too. Undefined when no option selects a catalogue site, or
 * the catalogue has none. A name the catalogue does not have is refused, wherever it was given.
 */
async function catalogueSiteMirage(args, cwd, project) {
  if (!args.site && !((args.config || args['source-profile']) && !project && !args.source)) return undefined;
  const { catalogueOptions, loadCatalogue, resolveMirageConfig } = await import('../lense/config.mjs');
  const catalogue = loadCatalogue({ ...catalogueOptions(args), cwd });
  const name =
    args.site ??
    catalogue.settings.values.PAQVILO_SITE ??
    catalogue.root.defaultSite ??
    Object.keys(catalogue.sites)[0];
  const selected = catalogue.sites[name];
  if (!selected && !args.site && !args['source-profile'] && !Object.keys(catalogue.sites).length) return undefined;
  if (!selected) throw unknownSite(name, catalogue.sites);
  const kind = args.runtime ?? selected.mirage?.runtime?.kind;
  if (!project && kind && kind !== 'power-pages') {
    const { standaloneCatalogueConfiguration } = await import('../lense/standalone-mirage.mjs');
    return standaloneCatalogueConfiguration(catalogue, name, args);
  }
  return {
    configFile: catalogue.configFile,
    configDir: catalogue.configDir,
    sourceRoot: catalogue.sourceRoot,
    mirageConfig: resolveMirageConfig(selected.mirage, {
      analysis: selected.analysis,
      configDir: catalogue.configDir,
      sourceRoot: catalogue.sourceRoot,
      ...(selected.sourceDir ? { sourceDir: selected.sourceDir } : {}),
    }),
  };
}

/** A data command's portal from --project [--portal]. */
async function projectDataSource(options, loaded) {
  if (options.source) throw new Error('Use either --project or --source, not both.');
  if (options['solution-root']?.length) throw new Error('--solution-root is supplied by the project configuration.');
  if (options['data-model'])
    throw new Error("--data-model is supplied by the project configuration (the portal's dataModel).");
  const project = loaded ?? (await loadProjectConfig(options.project));
  const portalId = options.portal ?? project.defaultPortal;
  const portal = project.portals.find((candidate) => candidate.id === portalId);
  if (!portal) throw unknownPortal(project, portalId);
  return {
    projectConfig: project,
    source: portal.sourceDir,
    dataModel: portal.dataModel ?? undefined,
    'solution-root': portal.solutionRoots,
    solutionOrder: project.solutionOrder,
    lcid: project.lcid,
    resolution: { kind: 'project', configFile: project.configFile, portal: portal.id },
  };
}

/** A data command's portal from --source or a catalogue site (alone, or named with --source as serve accepts it). */
async function catalogueDataSource(options, cwd) {
  let cfg = null;
  if (!options.source || options.site) {
    const { loadConfig } = await import('../lense/config.mjs');
    cfg = await loadConfig(sourceOptionsFor(options, cwd));
  }
  const source = options.source ? path.resolve(cwd, options.source) : cfg.sourceDir;
  // The same resolution as serve: --solution-root, else the catalogue site's solutionRoots, else discovery.
  const roots = await resolveSolutionRoots({
    sourceDir: source,
    explicitRoots: options['solution-root'],
    catalogue: cfg?.mirageConfig,
  });
  const solutionRoots = { cli: 'explicit', catalogue: 'catalogue', discovered: 'discovered' }[roots.source];
  return {
    source,
    'solution-root': roots.roots,
    solutionOrder: roots.order,
    lcid: cfg?.mirageConfig.dataverse?.localeId,
    dataModel: options['data-model'] ?? cfg?.mirageConfig.dataModel,
    ...(cfg?.sourceSelection ? await inspectedSources(cfg, roots.roots, roots.order) : {}),
    resolution: options.source
      ? { kind: 'source', solutionRoots }
      : { kind: 'catalogue', site: cfg.siteName, env: options.env, solutionRoots },
  };
}
