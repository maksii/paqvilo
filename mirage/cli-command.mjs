import fs from 'node:fs/promises';
import { createWriteStream, existsSync } from 'node:fs';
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
import { atSourceRoot, nodeHeapOption, setupLaunchFlags } from './lib/launch-settings.mjs';
import {
  failureCode,
  helpText,
  inspectionErrors,
  jsonRequested,
  reportResult,
  stateReport,
} from '../lense/cli-contract.mjs';
import { atLeast, findingSummary, openFindings, plural, sortFindings, summaryLines } from '../lense/findings.mjs';
import { mainCheckoutFinding } from '../lense/source-worktree.mjs';
import { samePath } from '../lense/local-file.mjs';
import { acceptedText } from './lib/accepted-findings.mjs';
import { printableText } from '../lense/printable.mjs';
import { failedMirageCommand } from './cli-output.mjs';
import { unknownPortal, unknownProfile, unknownSite } from './lib/close-matches.mjs';
import { configuredFacts, declaredFacts, describesPortalSource, refuseCommandFacts } from './lib/platform-facts.mjs';
import { observedProfilesText, platformFactsText } from './admin/observed-text.mjs';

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
let catalogueStateFile, sourceBinding, selectedPluginSettings;
let additionalPortalOptions, portalEntryOptions, sharedPortalOptions;
let environmentBranch, sourceBranchFindings, acceptInspection, acceptPreflight, reportAcceptance;
let readJsonOption, RUNNING, OWN_STATE_FOLDER, assertOwnState;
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
  ({ environmentBranch } = await import('./lib/expected-branches.mjs'));
  ({ sourceBranchFindings } = await import('./lib/source-branches.mjs'));
  ({ acceptInspection, acceptPreflight, reportAcceptance } = await import('./lib/accepted-report.mjs'));
  ({ assertSigningKeyFiles } = await import('./lib/auth-token.mjs'));
  ({ catalogueStateFile, sourceBinding, selectedPluginSettings } = await import('./lib/source-state.mjs'));
  ({ additionalPortalOptions, portalEntryOptions, sharedPortalOptions } =
    await import('./lib/shared-organization.mjs'));
  ({ readJsonOption } = await import('./lib/path-options.mjs'));
  ({ RUNNING } = await import('./lib/running-summary.mjs'));
  ({ OWN_STATE_FOLDER } = await import('./lib/state-file-claim.mjs'));
  ({ assertOwnState } = await import('./lib/site-input-files.mjs'));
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
let resolveDeploymentProfiles, deploymentProfilesSummary, requestedProfile;
let observedConfig, observedForProfile, observedProfilesReport;
let runtimeOptions, configuredSettingKeys, startupPresetChoice, replacedPresetMode, commandLinePreset;
let launchChoices, settingsWithoutEffect, platformFactsReport, undeclaredFactFindings;
const loadCommandSettings = async () => {
  ({ resolveSolutionRoots } = await import('./lib/solution-roots.mjs'));
  ({ loadProjectConfig, projectOrigin, projectPort, projectStateFile, projectSummary } =
    await import('./lib/project-settings.mjs'));
  ({ observedConfig, observedForProfile } = await import('./lib/project-settings.mjs'));
  ({ observedProfilesReport } = await import('./lib/observed-profiles.mjs'));
  ({ resolveDeploymentProfiles, deploymentProfilesSummary, requestedProfile } =
    await import('./lib/deployment-profiles.mjs'));
  ({
    launchChoices,
    runtimeOptions,
    configuredSettingKeys,
    startupPresetChoice,
    replacedPresetMode,
    commandLinePreset,
  } = await import('./lib/config-keys.mjs'));
  ({ settingsWithoutEffect } = await import('./lib/settings-without-effect.mjs'));
  ({ platformFactsReport, undeclaredFactFindings } = await import('./lib/portal-facts.mjs'));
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
  'corrections',
  'pack',
  'pack-module',
  'profile',
  'seed',
  'rows',
  'out',
  'count',
  'scenario',
  'data-model',
  'authorization-model',
  'bootstrap-version',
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
  'authorization-model': [
    'standard|enhanced',
    'Authorization model of a source that does not record it (default: standard).',
  ],
  'bootstrap-version': [
    '3|5',
    'Bootstrap version of a source without the site setting Site/BootstrapV5Enabled (default: 3).',
  ],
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
  'deployment-profile': [
    'ID',
    "Deployment profile of this run (inspect and preflight: one of the site's deploymentProfiles). Without configured ones: the name of a Pages deployment profile in the export.",
  ],
  corrections: [
    'all|faithful|none',
    'Local corrections to apply: every one (default), all but those that repair a defect of the hosted site, or none.',
  ],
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
  strict: [
    '',
    'Block on every unsatisfied requirement in scope. Findings (diagnostics) never block; --fail-on makes them fail the command.',
  ],
  'fail-on': [
    'none|error|warning|hint',
    'inspect and preflight: exit 1 when a finding of this severity or a more severe one is reported (default: none).',
  ],
  'fail-on-rule': [
    'CODE[,CODE]',
    'preflight: also exit 1 on any finding with one of these codes, whatever --fail-on is. Analysis rules belong to analyze and doctor.',
  ],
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
    exit: 'failure 1, also a source that cannot be read, or a finding of the --fail-on severity.',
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
      'paqvilo mirage preflight (--project FILE [--portal ID] | --config FILE --site ID [--env ID] | --source DIR [--solution-root DIR ...]) [--runtime KIND] [--preset ID] [--profile ID] [--deployment-profile ID] [--state FILE] [--scenario FILE] [--strict] [--fail-on SEVERITY] [--fail-on-rule CODE[,CODE]] [--summary] [--json]',
    ],
    exit: '0 nothing blocking in scope; 1 blocking requirement(s), or a finding of the --fail-on severity or with a --fail-on-rule code; 2 invocation or configuration error.',
  },
});
function profileHelp(command, action) {
  if (command === 'preflight')
    return 'Catalogue startup profile (mirage.profiles). --deployment-profile selects a deployment profile.';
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

/**
 * The refusal of a state of an earlier release, with the command that clears it: it selects what this start selected. A
 * start by `mirage dev` runs in the folder of the catalogue, and the command is for the folder where `dev` was given.
 */
async function withResetCommand(error, args, siteSettings, cwd) {
  if (error?.code !== 'StateVersion' || !error.earlier || !error.file) return error;
  const { stateVersionError } = await import('./lib/state-import.mjs');
  const { START_FOLDER_ENV } = await import('../lense/start-channel.mjs');
  const folder = (process.env.MIRAGE_SETUP_RUNTIME && process.env[START_FOLDER_ENV]) || cwd;
  return stateVersionError(error.version, error.file, 'own', { ...resetSelection(args, siteSettings), cwd: folder });
}

function resetSelection(args, siteSettings) {
  // A site that links the project selects it too, with the settings of both.
  const linked = args.site && samePath(siteSettings?.mirageConfig?.project, args.project);
  if (args.project && !linked) return { extra: ['--project', args.project] };
  // Such a start reads no catalogue.
  if (args.source && !args.site) return {};
  const named = ['site', 'env', 'repo', 'source-profile'].filter((name) => args[name] !== undefined);
  return { config: args.config, extra: named.flatMap((name) => [`--${name}`, args[name]]) };
}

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
    implicitEnv: cfg.environmentChoice?.implicit,
    customOrigin: Boolean(cfg.customOrigin),
    explicitSource: args.source,
    explicitRepo: args.repo,
  };
}

/** What the restart comparison of Setup reads of the command line: the environment, and an origin given beside it. */
function startedSelection(args) {
  const { customOrigin } = process.env.MIRAGE_SETUP_RUNTIME
    ? launchSources(args)
    : { customOrigin: Boolean(args.origin) };
  return { ...(args.env ? { env: args.env } : {}), ...(customOrigin ? { customOrigin } : {}) };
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
      startedSelection: startedSelection(args),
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

/** The start options that preflight and inspect take from their command line: which local corrections apply. */
const correctionArgs = ({ corrections }) => (corrections === undefined ? {} : { corrections });

/** The start options of preflight for its --deployment-profile, over the resolved `options` of the configuration. */
function selectedProfileOptions(options, args) {
  const { pin, deploymentProfile } = requestedProfile(options.deploymentProfiles, args['deployment-profile']);
  if (pin) return { selectedProfile: pin.profile };
  if (deploymentProfile === undefined) return {};
  if (!options.sourceDir)
    throw new Error('--deployment-profile needs configured deploymentProfiles: a standalone runtime has no export.');
  return { deploymentProfile };
}

/** A portal of a project or catalogue site as inspect reads it: with the profile of --deployment-profile, if given. */
function withRequestedProfile(source, args) {
  const { pin, ...exported } = requestedProfile(source.deploymentProfiles, args['deployment-profile']);
  return { ...source, ...exported, ...(pin ? { profilePin: pin } : {}) };
}

const PROFILE_HINT =
  ' --profile selects a startup profile (mirage.profiles); --deployment-profile selects a deployment profile (mirage.deploymentProfiles).';

/** What inspect reports of the corrections of loaded sources, and the finding for each that no longer fits them. */
async function inspectedCorrections(activeProfiles, portal, dataverse) {
  const { evaluateConfiguredRoles } = await import('./lib/corrections-roles.mjs');
  evaluateConfiguredRoles(activeProfiles, dataverse);
  const { correctionFindings, correctionsReport } = await import('./lib/corrections-report.mjs');
  const corrections = correctionsReport(activeProfiles, portal);
  return { report: corrections.configured ? { corrections } : {}, findings: correctionFindings(corrections) };
}

/** The declared variables and connections of loaded sources that a configured profile leaves without a value. */
async function inspectedBindings(loaded, { environmentVariables, pluginAssemblySources }) {
  const { undefinedBindings } = await import('./lib/undefined-bindings.mjs');
  return undefinedBindings({
    source: loaded,
    active: loaded.activeProfiles,
    solutionData: loaded.solutionData,
    steps: loaded.metadata?.plugins?.steps,
    assemblies: loaded.metadata?.plugins?.assemblies,
    sources: pluginAssemblySources,
    layers: loaded.layers,
    portal: loaded.portal,
    environmentVariables,
  });
}

/** The files an inspected project was read from. */
const projectFiles = ({ configFile, localFile }) => ({ configFile, ...(localFile ? { localFile } : {}) });

/** The selected Solution roots a started runtime found empty and its configuration warnings, for its start report. */
function sourceWarnings(simulator) {
  const { emptySolutionRoots, corrections, warnings } = simulator[RUNNING]?.() ?? {};
  return {
    ...(emptySolutionRoots ? { emptySolutionRoots } : {}),
    ...(corrections ? { corrections } : {}),
    ...(warnings ? { warnings } : {}),
  };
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

function assertStartupProfile({ profile }, mirage) {
  if (profile !== undefined && !Object.hasOwn(mirage?.profiles ?? {}, profile))
    throw unknownProfile(profile, mirage?.profiles, PROFILE_HINT);
}

/**
 * The runtime options, solution roots, startup-preset catalogue and selected catalogue site (one that the command line
 * leaves out included) that preflight checks, resolved as serve resolves them.
 */
async function preflightScope(args, { cwd, project, profileMirage, siteSettings, runtime }) {
  const profileArgs = { ...(args.profile ? { profile: args.profile } : {}), ...correctionArgs(args) };
  let options;
  let presetCatalogue = profileMirage;
  let site;
  if (runtime.kind !== 'power-pages') {
    if (args.source || args.portal)
      throw new Error('Standalone runtimes select a project or solution roots without a portal or source.');
    options = {
      ...runtimeOptions({ project, catalogue: profileMirage, args: profileArgs }),
      ...selectedPluginSettings(profileMirage),
      ...environmentBranch(siteSettings),
      solutionRoots: project?.solutionRoots ?? args['solution-root'] ?? profileMirage?.solutionRoots ?? [],
      solutionOrder: project?.solutionOrder ?? args['solution-order'] ?? profileMirage?.solutionOrder,
    };
  } else if (project) {
    const portal = project.portals.find((p) => p.id === (args.portal ?? project.defaultPortal));
    if (profileMirage) assertStartupProfile(args, profileMirage);
    options = {
      ...runtimeOptions({ project, portal, catalogue: profileMirage, args: profileArgs }),
      ...environmentBranch(siteSettings),
      sourceDir: portal.sourceDir,
      solutionRoots: portal.solutionRoots,
      solutionOrder: project.solutionOrder,
      ...declaredFacts(portal),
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
    assertStartupProfile(args, siteMirage);
    options = {
      ...runtimeOptions({ catalogue: siteMirage, args: profileArgs }),
      ...selectedPluginSettings(siteMirage),
      ...environmentBranch(cfg),
      sourceDir,
      solutionRoots: roots.roots,
      solutionOrder: roots.order,
      ...configuredFacts({ args, catalogue: siteMirage }),
    };
    presetCatalogue = siteMirage;
    const members = await additionalPortalOptions(cfg, args, cwd);
    await assertSiteSigningKeys(cfg, siteMirage, members, options);
  }
  return { options: { ...options, ...selectedProfileOptions(options, args) }, presetCatalogue, site };
}

/** What the accepted findings of a report are about, for one portal of a project, a catalogue site or a runtime. */
const acceptanceScope = ({ project, portal, cfg, catalogue = cfg?.mirageConfig }, profile, profileConfig) => ({
  catalogue,
  portal,
  project,
  site: cfg?.siteName ?? project?.inheritedSite?.name ?? portal?.id,
  environment: cfg?.envName ?? project?.inheritedSite?.environment,
  profile: profile ?? null,
  profileConfig,
});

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
  'MAIN_CHECKOUT_SOURCE',
  'DATASET_DRIFT',
  'DATASET_VERSION_UNAVAILABLE',
  'PACK_RULES_DRIFT',
  'PACK_RULES_FOLLOWED',
  'PACK_RULES_UNAVAILABLE',
  'PRESET_DRIFT',
  'PRESET_VERSION_UNAVAILABLE',
  'DATA_MODEL_NOT_DECLARED',
  'PERMISSION_ROLES_FROM_PARENT_LINK',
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
        shown: `${row.blocking ? 'BLOCKING ' : ''}${row.status} ${row.id}${note(row.message)}${acceptedNote(row)}`,
        ...(row.accepted ? { accepted: row.accepted } : {}),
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
        shown: `${item.severity} ${item.code}${note(item.message)}${acceptedNote(item)}`,
        ...(item.accepted ? { accepted: item.accepted } : {}),
      })),
  ]);
}

// What --summary leaves out of the document: counts take their place.
const PREFLIGHT_LISTS = new Set(['requirements', 'modules', 'diagnostics', 'sources']);

const preflightFacts = ({ sources, corrections, failOn, failOnRules }) => [
  ...(sources.portal ? [`Platform facts: ${platformFactsText(sources.portal.platformFacts)}`] : []),
  ...(sources.deploymentProfile ? [`Deployment profile: ${sources.deploymentProfile}`] : []),
  ...(sources.observedProfiles
    ? [`Observed settings per deployment profile: ${observedProfilesText(sources.observedProfiles)}`]
    : []),
  ...(corrections ? [corrections.line] : []),
  ...(failOn ? [`Findings of severity ${failOn.severity} or higher (--fail-on): ${failOn.findings}.`] : []),
  ...(failOnRules ? [`Findings with a code of --fail-on-rule: ${countsText(failOnRules)}.`] : []),
];
const countsText = (counts) =>
  Object.entries(counts)
    .map(([code, number]) => `${code} ${number}`)
    .join(', ');

/** What --fail-on found: `{ severity, findings }`, the number that fail the command; null without the option. */
function failOnResult(severity, findings) {
  if (severity === undefined) return null;
  return { severity, findings: severity === 'none' ? 0 : atLeast(openFindings(findings), severity).length };
}

/** The codes of --fail-on-rule. An analysis rule is refused: preflight does not run the analysis and would always pass. */
async function findingCodes(values) {
  const [{ parseFailOnRuleOptions }, { analysisRules }] = await Promise.all([
    import('../lense/analysis/limits.mjs'),
    import('../lense/analysis/index.mjs'),
  ]);
  const codes = parseFailOnRuleOptions(values);
  const rule = codes.find((code) => analysisRules.some(({ id }) => id === code));
  if (rule) throw new Error(`--fail-on-rule ${rule} is an analysis rule. Use it with paqvilo analyze or lense doctor.`);
  return codes;
}

/** The open findings of each code of --fail-on-rule, as `{ code: number }`; null without the option. */
function failOnRuleResult(codes, findings) {
  if (!codes?.length) return null;
  const open = openFindings(findings);
  return Object.fromEntries(codes.map((code) => [code, open.filter((finding) => finding.code === code).length]));
}

/** Whether a stale, expired or refused entry of the accepted findings fails the command: with --strict, --fail-on or --fail-on-rule. */
const gatesAcceptance = (args) =>
  args.strict === true || !['none', undefined].includes(args['fail-on']) || Boolean(args['fail-on-rule']?.length);
const acceptedNote = ({ accepted }) => (accepted ? acceptedText(accepted) : '');

/** Every finding of an inspect report: of its portals, of their Solutions and of the configuration. */
const reportedFindings = ({ diagnostics = [], solutionDiagnostics = [], portals = [] }) => [
  ...diagnostics,
  ...solutionDiagnostics,
  ...portals.flatMap((portal) => portal.diagnostics ?? []),
];

/** The observed settings per deployment profile of an inspect report; no entry for a source without any. */
function inspectedObserved(observed, deploymentProfiles, { profile = null } = {}) {
  const settings = observedConfig(observed, 'observed', { deploymentProfiles });
  const inForce = observedForProfile(settings, deploymentProfiles, profile);
  const report = observedProfilesReport(settings, inForce, profile);
  return report ? { observedProfiles: report } : {};
}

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
    else
      out(
        printableText(
          [preflightHeading(report), ...summaryLines(short.findingSummary), ...preflightFacts(report)].join('\n'),
        ),
      );
  } else if (json) print({ ...report, diagnostics: sortFindings(report.diagnostics) });
  else
    out(
      printableText(
        [preflightHeading(report), ...findings.map((finding) => `  ${finding.shown}`), ...preflightFacts(report)].join(
          '\n',
        ),
      ),
    );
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

/**
 * Gives a preflight of a catalogue site the project file that a start of the site runs, and answers the portal source of
 * the site: the project is entered there. A site that cannot be resolved is refused further on.
 */
async function takeLinkedProject(args, cwd) {
  if (args.project || describesPortalSource(args) || !['default', undefined].includes(args['source-profile']))
    return undefined;
  const cfg = await selectedSite(args, cwd).catch(() => null);
  if (!cfg?.mirageConfig?.project) return undefined;
  args.project = cfg.mirageConfig.project;
  args.site ??= cfg.siteName;
  if (Object.hasOwn(cfg.site?.environments ?? {}, cfg.envName)) args.env ??= cfg.envName;
  return cfg.sourceDir;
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
  ...(catalogue?.mainCheckoutSources ?? []).map(mainCheckoutFinding),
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

/** What a start would do with each configured preStart command; no entry without any. Nothing runs here. */
async function inspectedPreStart(args, settings, cwd) {
  const { preStart } = launchChoices(args, settings);
  if (!preStart.length) return {};
  const { preStartReport } = await import('../lense/pre-start-steps.mjs');
  // A `{ sourceRoot }` input starts at the checkout that a start would select.
  const { catalogueOptions, loadCatalogue } = await import('../lense/config.mjs');
  const followsCheckout = preStart.some((step) => step.inputs?.some((item) => typeof item !== 'string'));
  const steps = followsCheckout
    ? atSourceRoot(preStart, loadCatalogue({ ...catalogueOptions(args), cwd }).sourceRoot)
    : preStart;
  return { preStart: await preStartReport(steps) };
}

/** What a start runs before the runtime, and the .NET SDK that the configuration needs, if it needs one. */
async function inspectedLaunch(args, settings, cwd) {
  const { dotnetSdkReadiness } = await import('./lib/dotnet-sdk-readiness.mjs');
  const dotnetSdk = await dotnetSdkReadiness(settings);
  return { ...(await inspectedPreStart(args, settings, cwd)), ...(dotnetSdk ? { dotnetSdk } : {}) };
}

/**
 * The options of the configuration that preflight and inspect check, resolved as serve resolves them, with the
 * catalogue settings of the site they are of, and that site's configuration.
 */
async function checkedScope(args, context) {
  const { cwd, project, profileMirage, runtime, simulation } = context;
  const { options, presetCatalogue, site } = await preflightScope(args, {
    cwd,
    project,
    profileMirage,
    siteSettings: context.siteSettings,
    runtime,
  });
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

const ofPortal = (findings, portal) => (portal ? findings.map((finding) => ({ ...finding, portal })) : findings);

/**
 * Refuses, before inspect prints, the settings and startup preset that preflight and serve refuse, and a default persona
 * of a startup profile that no selected portal declares. Answers the warnings about the other default personas, about
 * the rules that the startup preset declares and about its rows that a dataset file has too, with `flows(portal)`: whether
 * each activated cloud flow could run as exported.
 */
async function checkInspected(args, context) {
  const { checkConfiguration } = await import('./lib/preflight.mjs');
  const { project, runtime } = context;
  const portals =
    project && runtime.kind === 'power-pages'
      ? project.portals.map(({ id }) => id).filter((id) => !args.portal || id === args.portal)
      : [null];
  const found = [];
  const links = [];
  const readState = sharedStateReader();
  const rules = new Map();
  const flows = new Map();
  for (const portal of portals) {
    const selection = portal ? { ...args, portal } : args;
    const checked = await checkedScope(selection, context);
    const shared = await sharedSources(checked, selection, context.cwd);
    const grantChecks = Object.keys(checked.catalogue?.profiles ?? {}).length ? new Map() : null;
    const loaded = await checkConfiguration(checked.options, { readState, ...shared, grantChecks });
    let starting;
    const startPacks = () => (starting ??= packsOfStart(selection, context, checked, loaded));
    const scope = { ...checked, readState, startPacks };
    const judged = await judgedProfiles(selection, context, { checked, readState, grantChecks, flows: loaded.flows });
    flows.set(portal, judged.flows);
    links.push(...ofPortal(judged.refused, portal));
    for (const finding of await startupRuleFindings(scope)) rules.set(finding.message, finding);
    for (const finding of await startupCollisions(selection, context, scope)) rules.set(finding.message, finding);
    if (runtime.kind === 'power-pages') {
      found.push(...(await missingStartupPersonas(selection, context, scope)));
      links.push(...ofPortal(await replacedLinks(selection, context, scope, loaded), portal));
    }
  }
  return {
    warnings: [
      ...(await startupPersonaFindings(found, portals.length, project?.defaultPortal)),
      ...links,
      ...rules.values(),
    ],
    // The fields `flowReadiness` and `draftFlowReadiness` of a report.
    flows: (portal = null) => flows.get(portal) ?? { flowReadiness: [], draftFlowReadiness: [] },
  };
}

/**
 * The cloud flows as each startup profile of the site starts them (lib/flow-profiles.mjs), or as the start without a profile
 * does for a site that has none. Answers `refused` too, the findings about profiles whose start is refused. Profiles that
 * differ only in what no flow depends on are checked once.
 */
async function judgedProfiles(args, context, { checked: base, readState, grantChecks, flows }) {
  const names = Object.keys(base.catalogue?.profiles ?? {});
  if (!names.length || !(flows.flowReadiness.length || flows.draftFlowReadiness.length)) return { flows, refused: [] };
  const [{ checkConfiguration }, { flowsOfProfiles }] = await Promise.all([
    import('./lib/preflight.mjs'),
    import('./lib/flow-profiles.mjs'),
  ]);
  const checks = new Map();
  const reports = [];
  const refused = [];
  for (const profile of names) {
    const selection = { ...args, profile };
    try {
      const scope = await checkedScope(selection, context);
      const { options } = scope;
      const shared = await sharedSources(scope, selection, context.cwd);
      const { datasets, operations } = options.startupProfile ?? {};
      const key = JSON.stringify([{ ...options, startupProfile: { datasets, operations } }, shared]);
      if (!checks.has(key))
        checks.set(key, (await checkConfiguration(options, { readState, ...shared, grantChecks })).flows);
      reports.push({ profile, flows: checks.get(key) });
    } catch (error) {
      refused.push({
        code: 'STARTUP_PROFILE_REFUSED',
        severity: 'warning',
        profile,
        message: `A start with the profile ${profile} is refused, so flowReadiness leaves it out: ${error.message}`,
      });
    }
  }
  return { flows: flowsOfProfiles(reports), refused };
}

/** The saved state as one check reads it: once per file, so that all its findings are about one revision. */
function sharedStateReader() {
  const reads = new Map();
  const sections = ['personaCatalog', 'presets', 'mappings', 'provenance', 'tables'];
  return (file) => {
    if (!reads.has(file))
      reads.set(
        file,
        import('./lib/state-storage.mjs').then(({ readStateFile }) => readStateFile(file, { sections })),
      );
    return reads.get(file);
  };
}

/**
 * The PERMISSION_ROLE_LINKS_REPLACED findings as far as they tell without building data: the rows that the state of the
 * site holds, else those that a startup preset declares. A preset that generates its rows, and a dataset before its first
 * start, are reported by the start: a report runs no factory of a pack.
 */
async function replacedLinks(args, context, { options, catalogue, readState }, loaded) {
  const table = 'adx_entitypermission_webrole';
  const { replacedPermissionRoleFindings, permissionRoleSources } = await import('./lib/site-tables.mjs');
  // One empty link row would replace every link of the export: without any (or on the enhanced model) nothing is read.
  if (!replacedPermissionRoleFindings(loaded.portal, [{}], []).length) return [];
  const { stateFile } = options;
  if (stateFile && context.simulation?.level !== 'dry-run' && existsSync(stateFile)) {
    const state = await readState(stateFile);
    const from = permissionRoleSources(state.provenance);
    return replacedPermissionRoleFindings(loaded.portal, state.tables?.[table], from);
  }
  const profiles = [undefined, ...Object.keys(catalogue?.profiles ?? {})];
  const presets = new Set(
    profiles.map((profile) => startupPresetChoice({ ...args, profile }, { ...context, catalogue }).preset),
  );
  presets.delete('empty-local');
  if (!presets.size) return [];
  const [{ presetBody }, { runWithPackRegistries }] = await Promise.all([
    import('./lib/pack-rules.mjs'),
    import('./lib/extensions.mjs'),
  ]);
  return runWithPackRegistries(loaded.packs.registries, async () => {
    const library = await loaded.presets();
    return [...presets].flatMap((preset) => {
      const body = presetBody({ presets: {} }, [library], preset, { declaredOnly: true });
      return replacedPermissionRoleFindings(loaded.portal, body?.tables?.[table], [`the preset '${preset}'`]);
    });
  });
}

/** What preflight reports about the rules that the startup preset declares (lib/platform-columns.mjs ruleFindings). */
async function startupRuleFindings({ options: { preset }, startPacks }) {
  if (!preset) return [];
  const { presetRules } = await import('./lib/pack-rules.mjs');
  const { ruleFindings } = await import('./lib/platform-columns.mjs');
  const { sources, presets } = await startPacks();
  const { pack, rules } = presetRules({}, [presets()], preset);
  return ruleFindings(rules, { packOf: () => pack, schema: sources.solutionData.schema });
}

/**
 * What a dataset file of a start shares with its preset and its other datasets (lib/dataset-collisions.mjs,
 * dataset-lost-columns.mjs). Inspect selects no startup profile, so the datasets of every one are checked.
 */
async function startupCollisions(args, context, { options, catalogue, startPacks, readState }) {
  const isFile = ({ file }) => file;
  const own = {
    preset: options.preset,
    presetMode: options.presetMode,
    datasets: options.startupProfile?.datasets ?? [],
  };
  const profiles = Object.entries(catalogue?.profiles ?? {}).map(([profile, { datasets = [] }]) => {
    const { preset, presetMode } = startupPresetChoice({ ...args, profile }, { ...context, catalogue });
    return { preset, presetMode, datasets };
  });
  if (![own, ...profiles].some(({ datasets }) => datasets.some(isFile))) return [];
  const [{ collisionFindings }, { lostColumnFindings }] = await Promise.all([
    import('./lib/dataset-collisions.mjs'),
    import('./lib/dataset-lost-columns.mjs'),
  ]);
  const { packs, presets } = await startPacks();
  const { stateFile } = options;
  const state = stateFile && existsSync(stateFile) ? await readState(stateFile) : null;
  const start = { state, libraries: [presets()] };
  const collisions = own.preset && own.datasets.some(isFile) ? collisionFindings({ ...start, ...own }) : [];
  const lost = [own, ...profiles].flatMap(({ preset, presetMode = 'always', datasets }) =>
    lostColumnFindings({ ...start, preset, datasets, packs, kept: !preset || presetMode !== 'always' }),
  );
  return [...collisions, ...lost];
}

/**
 * The packs and preset library a start of the checked portal loads: a project's packs and the catalogue site's. The
 * check has the library already unless the catalogue adds a pack, so a pack lists its presets once.
 */
async function packsOfStart(args, { project }, { options, catalogue }, loaded) {
  if (!project) return loaded;
  const { discoverPacks, presetLibrary } = await import('./lib/preset-registry.mjs');
  const { portal, sources } = loaded;
  const packs = await discoverPacks({
    project: projectSummary(project, args.portal),
    portal,
    explicit: [...(catalogue?.dataPacks ?? []), ...options.dataPacks],
  });
  if (packs.length === loaded.packs.length && packs.every((pack, index) => pack === loaded.packs[index])) return loaded;
  let library;
  const presets = () => (library ??= presetLibrary({ portal, metadata: sources.solutionData, packs }));
  return { ...loaded, packs, presets };
}

/**
 * The startup profiles of the site whose defaultPersona no persona catalogue of the checked portal's start declares, as
 * far as the sources tell offline (lib/startup-persona.mjs).
 */
async function missingStartupPersonas(args, context, scope) {
  const { options, catalogue, site } = scope;
  const profiles = Object.entries(catalogue?.profiles ?? {}).filter(([, profile]) => profile.defaultPersona);
  if (!profiles.length) return [];
  const [{ startupPersonaLookup }, { runWithPackRegistries }] = await Promise.all([
    import('./lib/startup-persona.mjs'),
    import('./lib/extensions.mjs'),
  ]);
  const { packs, portal, sources, presets } = await scope.startPacks();
  const missingPersona = startupPersonaLookup({
    packs,
    portal,
    metadata: sources.solutionData,
    presets,
    stateFile: options.stateFile,
    simulation: context.simulation,
    readState: scope.readState,
  });
  const found = [];
  for (const [profile, { defaultPersona: key, datasets }] of profiles) {
    const { preset, presetMode } = startupPresetChoice({ ...args, profile }, { ...context, catalogue });
    const missing = await runWithPackRegistries(packs.registries, () =>
      missingPersona(key, { preset, presetMode, datasets }),
    );
    if (!missing) continue;
    const shared = await sharedSources({ options, site }, { ...args, profile }, context.cwd);
    const unread = [...missing.unread, ...shared.unread];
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

/**
 * What the other sites of a shared organization add to its state under the same profile: their options as `siblings`, for the
 * tables of their portals, and as `unread` what a check of one site does not read.
 */
async function sharedSources({ options, site }, args, cwd) {
  const members = await additionalPortalOptions(site, args, cwd);
  return {
    siblings: members.map((member) => sharedPortalOptions(options, member)),
    unread: members.some((member) => member.startupProfile?.datasets?.length)
      ? ['other sites of its shared organization add datasets']
      : [],
  };
}

/** The section of an inspection that compares the deployment profiles of a portal; nothing without profiles. */
async function inspectedProfiles(config, portal, inputs) {
  const { profileComparisonSummary } = await import('./lib/profile-comparison.mjs');
  const profileComparison = await profileComparisonSummary(config, { sourceDir: portal.sourceDir, ...inputs });
  return profileComparison ? { profileComparison } : {};
}
/** The finding for each profile that the comparison had to leave out, among those that --fail-on counts. */
const profilesNotCompared = ({ profileComparison }) =>
  profileComparison?.findings.filter(({ code }) => code === 'PROFILE_NOT_COMPARED') ?? [];

/** One portal and its Solutions as a project portal is loaded: what inspect reports for --source and a catalogue site. */
async function loadInspectedPortal(sourceDir, { config, siteMirage, args, ...source }) {
  const { bootstrapProject } = await import('./lib/project-config.mjs');
  const { roots, order } = await resolveSolutionRoots({
    sourceDir,
    explicitRoots: args['solution-root'],
    explicitOrder: args['solution-order'],
    catalogue: siteMirage,
  });
  const { corrections, pluginAssemblyBuilds, pluginAssemblySources } = runtimeOptions({
    catalogue: siteMirage,
    args: correctionArgs(args),
  });
  const {
    portals: [loaded],
  } = await bootstrapProject({
    pluginAssemblyBuilds,
    pluginAssemblySources,
    ...selectedPluginSettings(siteMirage),
    analysisLimits: siteMirage?.analysisLimits,
    solutionRoots: roots,
    solutionOrder: order,
    portals: [withRequestedProfile({ ...source, corrections, sourceDir }, args)],
  });
  return { ...loaded, roots, order, sources: await inspectedSources(config, roots, order) };
}

/**
 * The metadata findings of a loaded portal that inspect reports, with the verdict on each plug-in step that preflight
 * gives it, the plug-in assemblies that can call out over HTTP, the table permissions below an inactive one, the FetchXML of its sources that the portal does not run as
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
  const { pluginHttpHints } = await import('./lib/plugin-http-hint.mjs');
  const { ruleSwitchesWithoutEffect } = await import('./lib/rule-switches-without-effect.mjs');
  const limits = settings.analysisLimits ?? settings.catalogue?.analysisLimits;
  return [
    ...(await ruleSwitchesWithoutEffect({
      sources: { metadata, solutionData },
      portal,
      runtime,
      args,
      settings,
      catalogue: settings.catalogue ?? settings.profileCatalogue,
    })),
    ...withStepsNotRun(sourceFindings(metadata.diagnostics), operations),
    ...diagnostics,
    ...pluginHttpHints(metadata.plugins),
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
  let entriesFail;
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
    const { project } = context;
    const portal = project?.portals?.find(({ id }) => id === (args.portal ?? project.defaultPortal));
    const cfg = site ?? context.siteSettings;
    const subject = { project, portal, cfg, catalogue: mirage ?? undefined };
    const acceptance = await reportAcceptance('preflight', [
      acceptanceScope(subject, report.sources.deploymentProfile, options.deploymentProfiles),
    ]);
    entriesFail = acceptPreflight(report, acceptance, { gated: gatesAcceptance(args) });
  } finally {
    parses.close();
  }
  const failOn = failOnResult(args['fail-on'], report.diagnostics);
  if (failOn) report.failOn = failOn;
  const failOnRules = failOnRuleResult(args['fail-on-rule'], report.diagnostics);
  if (failOnRules) report.failOnRules = failOnRules;
  const rulesFail = Object.values(failOnRules ?? {}).some((number) => number > 0);
  const exitCode = preflightExitCode(report) || Number(entriesFail || failOn?.findings > 0 || rulesFail);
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
  const printInspection = async (inspected, findings = [], scopes = [{}]) => {
    const acceptance = await reportAcceptance('inspect', scopes);
    const gated = gatesAcceptance(args);
    const { report, problems } = acceptInspection(inspected, acceptance, { gated });
    const errors = [...inspectionErrors(findings), ...(gated ? problems : [])];
    const failOn = failOnResult(args['fail-on'], reportedFindings(report));
    exitCode = errors.length || failOn?.findings ? 1 : 0;
    printReport(
      {
        command: 'mirage',
        action: 'inspect',
        offline: true,
        writesFiles: [],
        errors,
        ...report,
        ...(failOn && { failOn }),
      },
      exitCode === 0,
    );
  };
  let exitCode = 0;
  let phase = 'arguments';
  // The catalogue site of the command, once it is read.
  let siteSettings;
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
  paqvilo mirage preflight (--project FILE [--portal ID] | --config FILE --site ID [--env ID] | --source DIR [--solution-root DIR ...]) [--runtime KIND] [--preset ID] [--scenario FILE] [--strict] [--fail-on SEVERITY] [--fail-on-rule CODE[,CODE]] [--json]
    exit 0: nothing blocking in scope; 1: blocking requirement(s) or a finding of the --fail-on severity; 2: invocation or configuration error
  paqvilo mirage render --source PATH --path /PAGE/ --output .paqvilo/page.html
  paqvilo mirage capture-stylesheets --site SITE --env ENV --cdp http://127.0.0.1:PORT --stylesheet /styles/theme.css
  paqvilo mirage capture-snippet-composition --site SITE --env ENV --cdp http://127.0.0.1:PORT --path /PAGE/ --parent-snippet NAME --child-snippet NAME
  ${MIRAGE_DATA_USAGE}

Options (each command accepts its own subset; paqvilo mirage COMMAND --help lists them):
${mirageOptionLines(Object.keys(OPTION_HELP))}
Solution roots (--solution-root, else the catalogue site's mirage solutionRoots, else unpacked solution repositories discovered next to the portal repository) are layered definition-before-extension, and otherwise in the listed order; --solution-order explicit (or solutionOrder: explicit in the catalogue site or project file) keeps only the listed order.
Admin: /_sim/. New workspaces use local data/page modes; saved modes persist.
Default state and evidence paths are under .paqvilo. Map deploymentProfiles in config and pin locally in /_sim/ → Environment; --deployment-profile reads inspect and preflight with another one, and names an exported Pages profile for a site without mapped ones.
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
    if (args['fail-on-rule']) args['fail-on-rule'] = await findingCodes(args['fail-on-rule']);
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
      const { projectConfig, configured, ...resolved } =
        positionals[1] === 'scaffold' || args['materialize-persona-memberships']
          ? await resolveDataSource(args, cwd)
          : await resolveGenerationSource(args, cwd, siteMirage?.mirageConfig);
      await assertDataOutput(args, [site, configured], projectConfig, [
        resolved.source,
        ...(resolved['solution-root'] ?? []),
      ]);
      printReport(
        await data.runDataCommand(
          positionals.slice(1),
          { ...args, ...resolved, catalogueDataPacks: siteMirage?.mirageConfig?.dataPacks ?? [] },
          projectConfig,
        ),
      );
    } else {
      phase = 'configuration';
      const enteredAt = command === 'preflight' ? await takeLinkedProject(args, cwd) : undefined;
      // Preflight reports a missing Solution folder as a blocking requirement.
      const project = args.project
        ? await loadProjectConfig(args.project, { allowMissingSolutions: command === 'preflight' })
        : null;
      if (enteredAt) args.portal ??= project.portals?.find(({ sourceDir }) => sourceDir === enteredAt)?.id;
      siteSettings = effectiveSelection(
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
      if (project) refuseCommandFacts(args);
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
          const { warnings, flows } = await checkInspected(args, context);
          // The same Dataverse API validation as serve's startup (lib/standalone-runtime.mjs).
          const { standaloneDataverseSettings } = await import('./lib/dataverse-settings.mjs');
          standaloneDataverseSettings(runtime.kind, runtimeOptions({ project, catalogue: profileMirage }).dataverse);
          const choice = startupPresetChoice(args, { project, catalogue: profileMirage });
          const { loadOrganizationSources } = await import('./lib/solution-runtime-source.mjs');
          const { activeDeploymentProfile } = await import('./lib/organization-host.mjs');
          const { withCorrectedVariables } = await import('./lib/deployment-profiles.mjs');
          const { resolveCorrections } = await import('./lib/corrections-settings.mjs');
          const selection = runtimeOptions({ project, catalogue: profileMirage, args: correctionArgs(args) });
          const projectFile = project?.configFile ?? siteSettings?.configFile;
          const loadedProfile = await activeDeploymentProfile({
            deploymentProfiles: selection.deploymentProfiles,
            corrections: selection.corrections,
            projectRoot: projectFile ? path.dirname(projectFile) : cwd,
            pin: requestedProfile(selection.deploymentProfiles, args['deployment-profile']).pin ?? null,
          });
          const source = await loadOrganizationSources({
            profiles: loadedProfile,
            observed: observedForProfile(
              observedConfig(selection.observed, 'observed', {
                deploymentProfiles: selection.deploymentProfiles ?? {},
              }),
              loadedProfile?.config,
              loadedProfile?.profile,
            ),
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
          const { ruleSwitchesWithoutEffect } = await import('./lib/rule-switches-without-effect.mjs');
          const corrections = await inspectedCorrections(
            withCorrectedVariables(loadedProfile, source.solutionData.environmentVariables),
            null,
            selection.dataverse,
          );
          const stepSettings = {
            project,
            catalogue: profileMirage,
            projectRoot: projectFile ? path.dirname(projectFile) : cwd,
          };
          const steps = await resolvedOperations({ ...hostInputs(args, stepSettings), sources: source, runtime });
          const { deploymentProfiles } = runtimeOptions({ project, catalogue: profileMirage });
          const profile = args['deployment-profile'] ?? deploymentProfiles?.default;
          const report = {
            ...(project ? projectFiles(project) : {}),
            runtime,
            simulation,
            startupPreset: { name: choice.preset, mode: choice.presetMode, from: choice.from },
            ...(await inspectedLaunch(args, { project, catalogue: profileMirage }, cwd)),
            portals: [],
            ...(await inspectedSources(siteSettings, roots, order)),
            ...corrections.report,
            solutions: roots,
            applications: source.metadata.modelDrivenApps,
            modelDriven: project?.modelDriven ?? profileMirage?.modelDriven ?? { trustedExtensions: false },
            clientExtensions: {
              resources: source.clientResources.resources.map(({ name, type }) => ({ name, type })),
              controls: source.clientResources.pcf.controls.map(({ name, controlType }) => ({ name, controlType })),
            },
            entities: Object.keys(source.metadata.entities),
            ...flows(),
            diagnostics: [
              ...(await inspectedConfiguration({ catalogue: siteSettings, project, mirage: profileMirage, cwd })),
              ...withStepsNotRun(steps.sourceFindings(source.metadata.diagnostics), steps.operations),
              ...steps.diagnostics,
              ...(await ruleSwitchesWithoutEffect({
                sources: source,
                runtime,
                args,
                settings: stepSettings,
                catalogue: profileMirage,
              })),
              ...source.solutionData.diagnostics,
              ...source.clientResources.diagnostics,
              ...corrections.findings,
              ...(await inspectedBindings(
                {
                  deploymentProfiles: loadedProfile?.config,
                  corrections: resolveCorrections(selection.corrections, projectFile ? path.dirname(projectFile) : cwd),
                  activeProfiles:
                    loadedProfile && withCorrectedVariables(loadedProfile, source.solutionData.environmentVariables),
                  solutionData: source.solutionData,
                  metadata: source.metadata,
                  layers: source.scan.layers,
                },
                selection,
              )),
              ...(await sourceBranchFindings(
                {
                  ...project,
                  ...profileMirage,
                  ...environmentBranch(siteSettings),
                  solutionRoots: roots,
                  deploymentProfiles,
                },
                profile,
              )),
              ...warnings,
            ],
          };
          await printInspection(
            report,
            [],
            [acceptanceScope({ project, cfg: siteSettings }, profile, deploymentProfiles)],
          );
        } else {
          const stateFile = path.resolve(
            args.state ?? standaloneStateFile(stateDir, project, siteSettings, roots, runtime),
          );
          await assertOwnState(stateFile, { configFile: siteSettings?.configFile }, profileMirage, project);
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
        const { warnings, flows } = await checkInspected(args, context);
        const { bootstrapProject } = await import('./lib/project-config.mjs');
        const { PortalSourceCache } = await import('./lib/portal-source-cache.mjs');
        // The settings of a portal as its runtime resolves them, with those of the catalogue site that links the project.
        const selected = (args.portal ? project.portals.filter((p) => p.id === args.portal) : project.portals).map(
          (portal) => {
            const settings = { project, portal, catalogue: profileMirage, args: correctionArgs(args) };
            const { corrections, deploymentProfiles, observed } = runtimeOptions(settings);
            return {
              ...portal,
              ...configuredFacts({ portal, catalogue: profileMirage }),
              corrections,
              deploymentProfiles,
              observed,
              sourceCache: new PortalSourceCache(),
            };
          },
        );
        const bootstrapped = await bootstrapProject({
          ...project,
          portals: selected.map((portal) => withRequestedProfile(portal, args)),
        });
        // A source with zero recognised pages is not a portal: fail loudly, naming its layout.
        for (const { portal } of bootstrapped.portals) assertPortalSource(portal);
        const choice = startupPresetChoice(args, { project, catalogue: profileMirage });
        const metadataFindings = new Map();
        const corrections = new Map();
        const bindings = new Map();
        for (const loaded of bootstrapped.portals) {
          bindings.set(loaded.id, await inspectedBindings(loaded, project));
          corrections.set(
            loaded.id,
            await inspectedCorrections(
              loaded.activeProfiles,
              loaded.portal,
              runtimeOptions({
                project,
                portal: project.portals.find(({ id }) => id === loaded.id),
                catalogue: profileMirage,
                args: correctionArgs(args),
              }).dataverse,
            ),
          );
          metadataFindings.set(
            loaded.id,
            await inspectedMetadata(loaded, args, runtime, {
              project,
              portal: selected.find((item) => item.id === loaded.id),
              projectRoot: path.dirname(project.configFile),
              analysisLimits: profileMirage?.analysisLimits,
              profileCatalogue: profileMirage,
            }),
          );
        }
        const comparisons = new Map();
        for (const { id, portal, deploymentProfiles } of bootstrapped.portals) {
          const item = selected.find((candidate) => candidate.id === id);
          comparisons.set(
            id,
            await inspectedProfiles(deploymentProfiles, portal, {
              facts: configuredFacts({ portal: item }),
              sourceCache: item.sourceCache,
              solutionRoots: item.solutionRoots,
              solutionOrder: project.solutionOrder,
              analysisLimits: project.analysisLimits,
              corrections: item.corrections,
            }),
          );
        }
        const branches = new Map();
        for (const { id, deploymentProfiles, activeProfiles } of bootstrapped.portals) {
          const item = {
            ...project,
            ...selected.find((candidate) => candidate.id === id),
            ...environmentBranch(siteSettings),
            deploymentProfiles,
          };
          branches.set(id, await sourceBranchFindings(item, activeProfiles.profile));
        }
        const findingsOf = ({ id, portal }) => [
          ...portal.diagnostics,
          ...undeclaredFactFindings(portal),
          ...metadataFindings.get(id),
          ...corrections.get(id).findings,
          ...bindings.get(id),
          ...branches.get(id),
          ...profilesNotCompared(comparisons.get(id)),
        ];
        const findings = bootstrapped.portals.flatMap(findingsOf);
        await printInspection(
          {
            ...projectFiles(project),
            version: project.version,
            defaultPortal: project.defaultPortal,
            lcid: project.lcid,
            solutionOrder: project.solutionOrder,
            startupPreset: { name: choice.preset, mode: choice.presetMode, from: choice.from },
            ...(await inspectedLaunch(args, { project, catalogue: profileMirage }, cwd)),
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
                platformFacts: platformFactsReport(portal),
                profileSelection: deploymentProfilesSummary(deploymentProfiles, activeProfiles),
                ...inspectedObserved(
                  selected.find((item) => item.id === id).observed,
                  deploymentProfiles,
                  activeProfiles,
                ),
                ...comparisons.get(id),
                profileChanges: portal.profileChanges,
                ...corrections.get(id).report,
                serverLogics: (portal.serverLogics ?? []).map((item) => item.name),
                cloudFlows: (portal.cloudFlows ?? []).map((item) => item.name),
                ...flows(id),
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
                diagnostics: findingsOf({ id, portal }),
              }),
            ),
            solutions: project.solutions,
            references: project.references,
            defaultReference: project.defaultReference?.id ?? null,
            dataPacks: project.dataPacks,
            // Findings of the project file itself (an unknown key of a version-1 project is ignored and reported).
            diagnostics: [
              ...(await inspectedConfiguration({ catalogue: siteSettings, project, mirage: profileMirage, cwd })),
              ...warnings,
            ],
            solutionDiagnostics: bootstrapped.solutionData.diagnostics,
          },
          findings,
          bootstrapped.portals.map(({ id, deploymentProfiles, activeProfiles }) =>
            acceptanceScope(
              { project, portal: project.portals.find((item) => item.id === id), cfg: siteSettings },
              activeProfiles.profile,
              deploymentProfiles,
            ),
          ),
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
            await assertOwnState(stateFile, profileMirage, project, ...project.portals);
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
        // What a YAML source does not record: the options, else the project portal's or catalogue site's settings,
        // else the source's default (lib/platform-facts.mjs).
        const facts = configuredFacts({ args, portal: configuredPortal, catalogue: siteMirage });
        if (command === 'inspect') {
          parses = await shareStoredParses(args, context);
          const { warnings, flows } = await checkInspected(args, context);
          const profileConfig = resolveDeploymentProfiles(siteMirage?.deploymentProfiles);
          const { PortalSourceCache } = await import('./lib/portal-source-cache.mjs');
          const loaded = await loadInspectedPortal(sourceDir, {
            config: selectedConfig,
            siteMirage,
            args,
            deploymentProfiles: profileConfig,
            sourceCache: new PortalSourceCache(),
            ...facts,
            observed: siteMirage?.observed,
          });
          // A source with zero recognised pages is not a portal: fail loudly, naming its layout.
          const { portal, metadata, solutionData, activeProfiles, sources } = loaded;
          assertPortalSource(portal);
          const corrections = await inspectedCorrections(
            activeProfiles,
            portal,
            runtimeOptions({ catalogue: siteMirage, args: correctionArgs(args) }).dataverse,
          );
          const metadataFindings = await inspectedMetadata(loaded, args, runtime, {
            catalogue: siteMirage,
            projectRoot: sourceConfigFile ? path.dirname(path.resolve(sourceConfigFile)) : cwd,
          });
          const compared = await inspectedProfiles(profileConfig, portal, {
            facts,
            sourceCache: loaded.sourceCache,
            solutionRoots: loaded.roots,
            solutionOrder: loaded.order,
            analysisLimits: siteMirage?.analysisLimits,
            corrections: runtimeOptions({ catalogue: siteMirage, args: correctionArgs(args) }).corrections,
          });
          const diagnostics = [
            ...portal.diagnostics,
            ...undeclaredFactFindings(portal),
            ...profilesNotCompared(compared),
            ...metadataFindings,
            ...corrections.findings,
            ...(await inspectedBindings(loaded, runtimeOptions({ catalogue: siteMirage }))),
            ...solutionData.diagnostics,
            ...warnings,
            ...(await inspectedConfiguration({ catalogue: selectedConfig, mirage: siteMirage, cwd })),
            ...(await sourceBranchFindings(
              {
                ...siteMirage,
                ...environmentBranch(selectedConfig),
                sourceDir: portal.sourceDir,
                solutionRoots: loaded.roots,
                deploymentProfiles: profileConfig,
              },
              activeProfiles.profile,
            )),
          ];
          const choice = startupPresetChoice(args, { project, catalogue: siteMirage });
          await printInspection(
            {
              sourceDir: portal.sourceDir,
              ...sources,
              startupPreset: { name: choice.preset, mode: choice.presetMode, from: choice.from },
              ...(await inspectedLaunch(args, { project, catalogue: siteMirage }, cwd)),
              profileSelection: deploymentProfilesSummary(profileConfig, activeProfiles),
              ...inspectedObserved(siteMirage?.observed, profileConfig, activeProfiles),
              ...compared,
              profileChanges: portal.profileChanges,
              ...corrections.report,
              format: portal.format,
              layout: portal.source?.dialect ?? null,
              dataModel: portal.dataModel,
              dataModelSource: portal.dataModelSource,
              platformFacts: platformFactsReport(portal),
              serverLogics: (portal.serverLogics ?? []).map((item) => item.name),
              cloudFlows: (portal.cloudFlows ?? []).map((item) => item.name),
              ...flows(),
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
            [
              acceptanceScope(
                { cfg: selectedConfig, catalogue: siteMirage ?? undefined },
                activeProfiles.profile,
                profileConfig,
              ),
            ],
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
          const configuration = [
            { configFile: selectedConfig?.configFile ?? sourceConfigFile },
            siteMirage,
            project,
            configuredPortal,
          ];
          const configured = await assertOwnState(stateFile, ...configuration);
          if (command === 'render' && args.output) {
            const [{ assertKeepsInputs, assertReportOutput }, { siteInputFiles }] = await Promise.all([
              import('./lib/report-output.mjs'),
              import('./lib/site-input-files.mjs'),
            ]);
            await assertReportOutput(args.output, {
              sourceRoots: [sourceDir, ...solutionRoots, siteMirage?.selectedPluginRoot],
              inputFiles: [sourceConfigFile, project?.configFile, stateFile],
            });
            await assertKeepsInputs(args.output, [
              ...(args['pack-module'] ?? []),
              ...(configured ?? (await siteInputFiles(...configuration))),
            ]);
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
            ...facts,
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
    invocationError(await withResetCommand(error, args, siteSettings, cwd));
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

/** Refuses a data command whose state would replace a file that configures the site, such as a dataset file, or a source. */
async function assertDataOutput(args, sites, project, sourceRoots) {
  const output = args.out ?? args.state;
  if (!output) return;
  const [{ assertKeepsInputs, assertKeepsSources }, { siteInputFiles }] = await Promise.all([
    import('./lib/report-output.mjs'),
    import('./lib/site-input-files.mjs'),
  ]);
  const settings = sites.flatMap((site) => [{ configFile: site?.configFile }, site?.mirageConfig]);
  await assertKeepsInputs(output, [
    args.project,
    ...(args['pack-module'] ?? []),
    ...(await siteInputFiles(...settings, project, ...(project?.portals ?? []))),
  ]);
  await assertKeepsSources(output, sourceRoots);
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
  const { catalogueOptions, loadCatalogue, resolveMirageConfig, sourceEnvironment } =
    await import('../lense/config.mjs');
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
  const envName = sourceEnvironment(name, selected, catalogue.settings, { site: args.site, env: args.env });
  const expectedBranch = selected.environments?.[envName]?.expectedBranch;
  return {
    configFile: catalogue.configFile,
    configDir: catalogue.configDir,
    sourceRoot: catalogue.sourceRoot,
    siteName: name,
    ...(envName ? { envName } : {}),
    ...(expectedBranch === undefined ? {} : { expectedBranch }),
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
  refuseCommandFacts(options);
  const project = loaded ?? (await loadProjectConfig(options.project));
  const portalId = options.portal ?? project.defaultPortal;
  const portal = project.portals.find((candidate) => candidate.id === portalId);
  if (!portal) throw unknownPortal(project, portalId);
  return {
    projectConfig: project,
    source: portal.sourceDir,
    facts: declaredFacts(portal),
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
    configured: cfg,
    hostedData: cfg?.mirageConfig.hostedData,
    'solution-root': roots.roots,
    solutionOrder: roots.order,
    lcid: cfg?.mirageConfig.dataverse?.localeId,
    facts: configuredFacts({ args: options, catalogue: cfg?.mirageConfig }),
    ...(cfg?.sourceSelection ? await inspectedSources(cfg, roots.roots, roots.order) : {}),
    resolution: options.source
      ? { kind: 'source', solutionRoots }
      : { kind: 'catalogue', site: cfg.siteName, env: options.env, solutionRoots },
  };
}
