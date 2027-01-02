// Offline readiness checks. This command never launches a browser or requests a portal URL.
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { catalogueOptions, loadCatalogue, resolveConfig, mirageOnlySite, TOOL_ROOT } from '../config.mjs';
import { OverlaySession } from '../session.mjs';
import { GIT_MISSING_MESSAGE, gitMarkerExists } from '../git.mjs';
import { mirageReadiness } from '../mirage-readiness.mjs';
import { observedProfilesText, observedText, platformFactsText } from '../../mirage/admin/observed-text.mjs';
import { stripByteOrderMark } from '../local-file.mjs';
import { duplicateYamlDiagnostics } from '../yaml-diagnostics.mjs';
import { scaffoldWarning } from '../project-check.mjs';
import YAML from '../yaml-lazy.mjs';
import { jsonErrorLocation } from '../json-diagnostics.mjs';
import { analysisRules, validateAnalysisPolicy } from '../analysis/index.mjs';
import {
  analysisBudget,
  analysisFailure,
  analysisFindingLines,
  analysisOverview,
  analyzeConfigured,
  isGate,
  printAnalysisCoverage,
  printAnalysisHeading,
  shownFindings,
  withLabelRoots,
} from './analyze.mjs';
import { reportAcceptedFindings, siteAcceptedFindings } from '../analysis/accepted.mjs';
import { configuredAnalysisSources, readableProject } from '../analysis/project.mjs';
import { configuredProfiles, settingsProfile } from '../analysis/settings-profile.mjs';
import { acceptedText, describes } from '../../mirage/lib/accepted-findings.mjs';
import { mainCheckoutFinding } from '../source-worktree.mjs';
import { siteCorrections } from '../analysis/settings-corrections.mjs';
import { hostedCorrectionsText } from '../hosted-corrections.mjs';
import { reportEnvironments, sourceSelectionText } from '../source-reports.mjs';
import { undeclaredEnvironmentProfiles } from '../environment-profiles.mjs';
import { printable } from '../printable.mjs';
import {
  atLeast,
  checkFindingOptions,
  hiddenLines,
  plural,
  sortFindings,
  summarizedErrors,
  summarizeSites,
  summaryLines,
  totalLines,
  wrapped,
} from '../findings.mjs';

const print = (line) => console.log(wrapped(line));

function addProfileDiagnostic(diagnostics, sourceDir, file, bound, code, line = 1, column = 1) {
  diagnostics.push({
    code,
    file: path.relative(sourceDir, file).replaceAll('\\', '/'),
    line,
    column,
    bound: bound.has(path.resolve(file)),
    severity: 'warning',
    message: `Invalid deployment profile syntax (${code}).`,
  });
}

function inspectProfileFile(file, sourceDir, bound, diagnostics) {
  const source = stripByteOrderMark(fs.readFileSync(file, 'utf8'));
  if (/\.json$/i.test(file)) {
    try {
      JSON.parse(source);
    } catch {
      const { line, column } = jsonErrorLocation(source);
      addProfileDiagnostic(diagnostics, sourceDir, file, bound, 'JSON_SYNTAX_ERROR', line, column);
    }
    return;
  }
  const lines = new YAML.LineCounter(),
    document = YAML.parseDocument(source, { lineCounter: lines });
  for (const error of document.errors) {
    const position = lines.linePos(error.pos[0]);
    addProfileDiagnostic(diagnostics, sourceDir, file, bound, error.code, position.line, position.col);
  }
}

function inspectProfileDirectory(current, sourceDir, bound, diagnostics, pending, ignored) {
  const { directory, inProfiles } = current;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || ignored.has(entry.name.toLowerCase())) continue;
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      pending.push({ directory: file, inProfiles: inProfiles || entry.name.toLowerCase() === 'deployment-profiles' });
      continue;
    }
    if (!inProfiles || !entry.isFile() || !/\.(?:json|ya?ml)$/i.test(entry.name)) continue;
    inspectProfileFile(file, sourceDir, bound, diagnostics);
  }
}

function inspectRouteFiles(cfg, errors) {
  for (const rule of cfg.site.routes) {
    const target = rule.file ?? rule.dir;
    if (!target) continue;
    const file = path.resolve(cfg.sourceDir, target);
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      /* diagnostic below */
    }
    if (!stat || (rule.file ? !stat.isFile() : !stat.isDirectory()))
      errors.push(`Route ${rule.url}: ${rule.file ? 'file' : 'directory'} does not exist: ${file}`);
  }
}

/** Optional syntax lint of exported deployment profiles, independent of profile selection. */
export function inspectExportProfiles(sourceDir, deploymentProfiles = {}) {
  const profiles = deploymentProfiles.profiles ?? {};
  const boundFiles = Array.isArray(profiles)
    ? profiles.flatMap((profile) => profile.files.map((entry) => entry.file))
    : Object.values(profiles).flatMap((sources) => Object.values(sources).flat());
  const bound = new Set(boundFiles.map((file) => path.resolve(file)));
  const diagnostics = [],
    pending = [{ directory: sourceDir, inProfiles: false }];
  const ignored = new Set(['.git', '.portalconfig', '.paqvilo', 'node_modules']);
  while (pending.length) {
    inspectProfileDirectory(pending.pop(), sourceDir, bound, diagnostics, pending, ignored);
  }
  return diagnostics.sort((a, b) => a.file.localeCompare(b.file, 'en') || a.line - b.line || a.column - b.column);
}

/** Inspect exported source YAML without walking local state or dependency trees. */
export function inspectSourceYaml(sourceDir) {
  const ignored = new Set(['.git', '.portalconfig', '.paqvilo', 'node_modules', 'deployment-profiles']);
  const diagnostics = [],
    pending = [sourceDir];
  while (pending.length) {
    const directory = pending.pop();
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || ignored.has(entry.name.toLowerCase())) continue;
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) pending.push(file);
      else if (entry.isFile() && /\.ya?ml$/i.test(entry.name))
        diagnostics.push(...duplicateYamlDiagnostics(fs.readFileSync(file, 'utf8'), file));
    }
  }
  return diagnostics;
}

function addFinding(report, finding) {
  report.findings ??= [];
  report.findings.push(finding);
}

/**
 * Adds findings of a check that reports its warnings as text: an accepted one is a finding of the report with its entry,
 * any other one is `textOf(finding)` in `list`.
 */
function addTextFindings(report, findings, accepted, list, textOf) {
  const entries = accepted?.accept(findings) ?? new Map();
  for (const finding of findings) {
    const entry = entries.get(finding);
    if (entry) addFinding(report, { ...finding, message: textOf(finding), accepted: entry });
    else list.push(textOf(finding));
  }
  return entries;
}

function addSourceReportDiagnostics(report, cfg, args, accepted) {
  report.sourceDiagnostics = inspectSourceYaml(cfg.sourceDir);
  const findings = report.sourceDiagnostics.map(({ code, file, line, column, message }) => ({
    code,
    severity: 'warning',
    file: path.relative(cfg.sourceDir, file).replaceAll('\\', '/'),
    line,
    column,
    message,
  }));
  const entries = addTextFindings(
    report,
    findings,
    accepted,
    args.mirage ? report.errors : report.warnings,
    ({ file, line, message }) => `Sources: ${file}:${line}: ${message}`,
  );
  report.sourcesReady = findings.length === entries.size;
  report.ready = report.errors.length === 0;
}

function addProfileReportDiagnostics(report, cfg, accepted) {
  report.profileDiagnostics = inspectExportProfiles(cfg.sourceDir, report.mirage.deploymentProfiles);
  addTextFindings(
    report,
    report.profileDiagnostics,
    accepted,
    report.warnings,
    ({ file, line, column, message, bound }) =>
      `Profiles: ${file}:${line}:${column}: ${message}${bound ? '' : ' (unbound)'}`,
  );
}

/** Compares the source checkouts with the branches that the environment and the deployment profiles in use expect. */
async function addSourceBranches(report, cfg, args, accepted) {
  const project = readableProject(cfg);
  const deploymentProfiles = configuredProfiles(cfg, project);
  const { branchExpectations, checkSourceBranches, deploymentSourceFolders, pluginSourceFolders } =
    await import('../../mirage/lib/source-branches.mjs');
  // A named profile is the one that is judged. Otherwise the local runtime starts with the default profile, and the
  // analysis reads the one that is named after the environment.
  const profiles = args['deployment-profile']
    ? [args['deployment-profile']]
    : [deploymentProfiles?.default, settingsProfile(cfg, project)?.profile];
  const expectations = branchExpectations({
    environment: cfg.envName,
    expectedBranch: cfg.expectedBranch,
    deploymentProfiles,
    profiles,
  });
  if (!expectations.length) return;
  // Without its project file only the portal export of the site is known.
  const allSources = Boolean(project) || !cfg.mirageConfig?.project;
  const roots = allSources
    ? configuredAnalysisSources(cfg)
        .sourceRoots.filter(({ kind }) => kind !== 'project')
        .map((root) => root.path)
    : [cfg.sourceDir];
  const folders = [
    ...roots,
    ...pluginSourceFolders(cfg.mirageConfig),
    ...deploymentSourceFolders(deploymentProfiles, profiles, expectations),
  ];
  const { checkouts, findings } = await checkSourceBranches(folders, expectations, { allSources });
  report.sourceBranches = checkouts;
  const entries = accepted?.accept(findings) ?? new Map();
  for (const finding of findings) {
    const entry = entries.get(finding);
    if (args.strict && !entry) {
      report.errors.push({ ...finding, severity: 'error' });
      report.ready = false;
    } else addFinding(report, entry ? { ...finding, accepted: entry } : finding);
  }
}

/** An environment that names a deployment profile nobody declares: a warning, and an error with --strict. */
function addEnvironmentProfiles(report, catalogue, args, accepted) {
  const findings = undeclaredEnvironmentProfiles(catalogue, report.site, args);
  const entries = accepted?.accept(findings) ?? new Map();
  for (const finding of findings) {
    const entry = entries.get(finding);
    if (args.strict && !entry) {
      report.errors.push({ ...finding, severity: 'error' });
      report.ready = false;
    } else addFinding(report, entry ? { ...finding, accepted: entry } : finding);
  }
}

/** A deployment profile that the comparison had to leave out: a warning, and an error of a run that is a gate. */
function addProfilesNotCompared(report, args, accepted, failOn) {
  const { error, findings = [] } = report.mirage?.profileComparison ?? {};
  const code = 'PROFILE_NOT_COMPARED';
  const found = error
    ? [{ severity: 'warning', code, message: `The deployment profiles are not compared: ${error}` }]
    : findings.filter((finding) => finding.code === code);
  const entries = accepted?.accept(found) ?? new Map();
  const gated = args.strict === true || ['warning', 'hint'].includes(failOn);
  for (const finding of found) {
    const entry = entries.get(finding);
    if (gated && !entry) {
      report.errors.push({ ...finding, severity: 'error' });
      report.ready = false;
    } else addFinding(report, entry ? { ...finding, accepted: entry } : finding);
  }
}

/** Moves the accepted ones of the warnings that have no code of their own to the findings of the report. */
function acceptWarnings(report, accepted) {
  if (!accepted) return;
  const listed = [[report, 'check_warning'], ...(report.mirage ? [[report.mirage, 'mirage_check_warning']] : [])];
  for (const [owner, code] of listed) {
    const findings = owner.warnings.map((message) => ({ code, severity: 'warning', message }));
    owner.warnings = [];
    addTextFindings(report, findings, accepted, owner.warnings, ({ message }) => message);
  }
  for (const [finding, entry] of accepted.accept(report.mirage?.findings ?? [])) finding.accepted = entry;
}

/**
 * Whether the check that an entry is about ran. Without --lint-profiles the deployment profiles are read here for the
 * entries that match nothing else, so that an entry is stale or not whichever way it names its finding.
 */
function checkRan(report, { sourceDir }) {
  let unlisted = report.profileDiagnostics || !sourceDir ? [] : null;
  return (entry) => {
    if (analysisRules.some(({ id }) => id === entry.code)) return Boolean(report.analysis);
    unlisted ??= inspectExportProfiles(sourceDir);
    return !unlisted.some((finding) => describes(entry, finding));
  };
}

/** What the accepted findings and the settings of the checkout add to a report once every check has run. */
async function finishDoctorReport(report, cfg, args, accepted, failOn) {
  if (cfg.mainCheckoutSources)
    report.findings = [...(report.findings ?? []), ...cfg.mainCheckoutSources.map(mainCheckoutFinding)];
  await addSourceBranches(report, cfg, args, accepted);
  addProfilesNotCompared(report, args, accepted, failOn);
  acceptWarnings(report, accepted);
  reportAcceptedFindings(report, accepted, {
    gated: args.strict === true || isGate(failOn, report.analysis?.failOnRules),
    // An entry about a check that did not run is not stale.
    isChecked: checkRan(report, cfg),
  });
}

function addDuplicatePortWarnings(reports) {
  // mirage dev with portals=all runs one Mirage per site: each needs its own port.
  const sitesByPort = new Map();
  for (const item of reports) {
    const port = item.mirage?.port?.port;
    if (!port) continue;
    if (!sitesByPort.has(port)) sitesByPort.set(port, new Set());
    sitesByPort.get(port).add(item.site);
  }
  for (const item of reports) {
    const port = item.mirage?.port?.port;
    if (!port) continue;
    const others = [...sitesByPort.get(port)].filter((site) => site !== item.site);
    if (others.length)
      item.mirage.warnings.push(
        `Mirage port ${port} is also configured for ${others.join(', ')}; mirage dev with portals=all needs a distinct port per site (sites.<id>.mirage.port, or 0 for any free port).`,
      );
  }
}

function assembleDoctorReport(args, reports, catalogue) {
  const ready = reports.length > 0 && reports.every((r) => r.ready);
  const warning = scaffoldWarning(catalogue.configDir);
  const report = {
    offline: true,
    ready,
    checks: [
      ...(args.mirage ? ['lense', 'sources', 'mirage'] : ['lense']),
      ...(isGate(args['fail-on'] ?? 'none') || reports.some(({ analysis }) => analysis?.failOnRules)
        ? ['analysis']
        : []),
    ],
    reports,
    ...(warning ? { warnings: [warning] } : {}),
  };
  return { report, catalogue };
}

function standaloneSiteReport(name, cfg, mirage, args) {
  return {
    site: name,
    environment: null,
    ...(cfg.sourceSelection && { sourceSelection: cfg.sourceSelection }),
    runtime: cfg.runtime.kind,
    errors: [],
    warnings: [],
    lenseReady: true,
    sourcesReady: true,
    mirage,
    ready: !args.mirage || mirage.ready,
  };
}

function addProfileDiagnosticsWhenRequested(report, cfg, args, accepted) {
  if (args['lint-profiles']) addProfileReportDiagnostics(report, cfg, accepted);
}

function applyMirageReadinessGate(report, args) {
  if (args.mirage) report.ready = report.ready && report.mirage.ready;
}

const BASELINE_ACTIONS = {
  'no-repository':
    'The sources are not in a Git repository. Run git init in the folder that holds them to use markup patches; changed scope also needs a commit.',
  'repository-unreadable':
    'Git cannot read the repository that holds the sources. Run git status in their folder: it names the reason, for example a damaged .git or an owner that Git does not trust.',
  'no-commits': 'The repository has no commits yet. Commit the sources to use changed scope.',
  'git-missing': GIT_MISSING_MESSAGE,
  'unknown-ref': 'Use an existing local commit/ref for changed scope and markup patches.',
};

function unavailableBaselineReason({ sourceDir, outsideRepository, unborn, error }) {
  if (outsideRepository) return gitMarkerExists(sourceDir) ? 'repository-unreadable' : 'no-repository';
  if (unborn) return 'no-commits';
  return error?.includes(GIT_MISSING_MESSAGE) ? 'git-missing' : 'unknown-ref';
}

/** The error of a doctor report whose `baseline` is unavailable, and what to do about it. */
export const baselineError = ({ requested, unavailable }) => ({
  message: `Baseline "${requested}" is unavailable. ${BASELINE_ACTIONS[unavailable]}`,
  action: BASELINE_ACTIONS[unavailable],
});

export function inspectCheckout(
  cfg,
  { started = performance.now(), session = new OverlaySession(cfg), timings = false } = {},
) {
  const errors = [];
  const warnings = [...session.model.warnings];
  const baseline = {
    requested: cfg.site.markup.baseline,
    commit: session.baseline.available ? session.baseline.commit : null,
    ...(!session.baseline.available && { unavailable: unavailableBaselineReason(session.baseline) }),
  };
  if (!session.baseline.available && session.baseline.unborn && cfg.site.scope !== 'changed') {
    warnings.push(
      `Baseline "${cfg.site.markup.baseline}" is skipped: the repository has no commits yet. Commit the sources to enable changed scope and markup patches.`,
    );
  } else if (!session.baseline.available) {
    const { message } = baselineError(baseline);
    (cfg.site.scope === 'changed' || cfg.site.markup.enabled ? errors : warnings).push(message);
  }
  inspectRouteFiles(cfg, errors);
  return {
    site: cfg.siteName,
    environment: cfg.envName,
    source: cfg.sourceDir,
    ...(cfg.sourceSelection && { sourceSelection: cfg.sourceSelection }),
    format: session.model.format,
    scope: cfg.site.scope,
    baseline,
    counts: {
      pages: session.model.pages.size,
      webFiles: session.model.webFiles.length,
      mappedWebFiles: session.model.webFileByUrl.size,
      inlineSources: session.model.inlineSources.length,
      markupPatches: session.rewriter.patches.length,
    },
    needsDeploy: session.rewriter.unsupported,
    errors,
    warnings,
    // Two runs over the same sources print the same report unless --timings asks for the duration.
    ...(timings && { elapsedMs: Math.round(performance.now() - started) }),
    ready: errors.length === 0,
  };
}

async function standaloneDoctorReport(catalogue, name, args, dependencies, failOn) {
  const cfg = (await import('../standalone-mirage.mjs')).standaloneCatalogueConfiguration(catalogue, name, args);
  const accepted = await siteAcceptedFindings(cfg, {
    command: 'doctor',
    deploymentProfile: args['deployment-profile'],
  });
  const mirage = await mirageReadiness(cfg, readinessOptions(args, dependencies));
  const report = standaloneSiteReport(name, cfg, mirage, args);
  await addProjectAnalysis(
    report,
    cfg,
    failOn,
    analysisBudget(args, { name, analysis: catalogue.sites[name]?.analysis }),
    { deploymentProfile: args['deployment-profile'], accepted, failOnUnreachable: args['fail-on-unreachable'] },
  );
  await finishDoctorReport(report, cfg, args, accepted, failOn);
  return report;
}

/** What the Mirage checks of one report do. `--settings` names where each setting comes from, for one deployment profile. */
const readinessOptions = (args, dependencies) => ({
  dependencies,
  compareProfiles: args.mirage,
  ...(args.settings ? { settingsProfile: args['deployment-profile'] ?? null } : {}),
});

async function portalDoctorReport(catalogue, cfg, args, dependencies, failOn) {
  const started = performance.now();
  const accepted = await siteAcceptedFindings(cfg, {
    command: 'doctor',
    deploymentProfile: args['deployment-profile'],
  });
  const report = inspectCheckout(cfg, {
    started,
    session: await OverlaySession.create(cfg),
    timings: args.timings === true,
  });
  report.lenseReady = report.ready;
  addSourceReportDiagnostics(report, cfg, args, accepted);
  await addProjectAnalysis(
    report,
    cfg,
    failOn,
    analysisBudget(args, { name: cfg.siteName, analysis: cfg.site?.analysis }),
    { deploymentProfile: args['deployment-profile'], accepted, failOnUnreachable: args['fail-on-unreachable'] },
  );
  report.mirage = await mirageReadiness(cfg, readinessOptions(args, dependencies));
  addProfileDiagnosticsWhenRequested(report, cfg, args, accepted);
  applyMirageReadinessGate(report, args);
  addEnvironmentProfiles(report, catalogue, args, accepted);
  await finishDoctorReport(report, cfg, args, accepted, failOn);
  return report;
}

async function addProjectAnalysis(report, cfg, failOn, budget, { deploymentProfile, accepted, failOnUnreachable }) {
  try {
    const { analysis, labelRoots } = analyzeConfigured(cfg, failOn, budget, {
      deploymentProfile,
      corrections: await siteCorrections(cfg),
      accepted,
      failOnUnreachable,
    });
    report.analysis = analysis;
    withLabelRoots(report, labelRoots);
    report.analysisReady = analysis.ready;
    if (!analysis.ready) report.errors.push(analysisFailure(analysis));
    report.ready = report.ready && analysis.ready;
  } catch {
    report.analysisReady = false;
    const error = {
      code: 'analysis_unavailable',
      message: 'Declared Power Platform sources or project metadata could not be inspected.',
    };
    if (isGate(failOn, budget.failOnRules)) {
      report.ready = false;
      report.errors.push(error);
    } else report.warnings.push(error.message);
  }
}

async function doctorSiteReport(catalogue, site, args, dependencies, failOn) {
  const name =
    site ?? catalogue.settings.values.PAQVILO_SITE ?? catalogue.root.defaultSite ?? Object.keys(catalogue.sites)[0];
  try {
    // Standalone runtimes have no portal export; only their Mirage checks apply.
    if (mirageOnlySite(catalogue.sites[name]))
      return await standaloneDoctorReport(catalogue, name, args, dependencies, failOn);
    const cfg = resolveConfig(catalogue, { ...args, site });
    return await portalDoctorReport(catalogue, cfg, args, dependencies, failOn);
  } catch (err) {
    return {
      site: name,
      environment: args.env,
      ready: false,
      errors: [{ code: err.code ?? 'check_failed', message: err.message }],
      warnings: [],
    };
  }
}

export async function collectDoctor(args, { processEnv = process.env } = {}) {
  const failOn = validateAnalysisPolicy(args['fail-on'] ?? 'none');
  checkFindingOptions(args);
  if (args['deployment-profile'] !== undefined && !args.settings)
    throw Object.assign(new Error('doctor --deployment-profile selects the profile of --settings. Add --settings.'), {
      code: 'invalid_argument',
    });
  // Checked before any source is read.
  analysisBudget(args);
  const catalogue = loadCatalogue(catalogueOptions(args), processEnv);
  if (args.site && !Object.hasOwn(catalogue.sites, args.site))
    throw Object.assign(
      new Error(`Unknown site "${args.site}". Known sites: ${Object.keys(catalogue.sites).join(', ')}`),
      { code: 'invalid_argument' },
    );
  const reports = [];
  const names = args.all ? Object.keys(catalogue.sites) : [args.site];
  // Opt in to gating on Mirage while preserving the Lense-only default verdict.
  const { dependencyReadiness } = await import('../../scripts/ensure-dependencies.mjs');
  const dependencies = dependencyReadiness(TOOL_ROOT);
  for (const site of names) {
    const environments = args.all ? reportEnvironments(catalogue.sites[site]) : [args.env];
    for (const env of environments)
      reports.push(await doctorSiteReport(catalogue, site, { ...args, env }, dependencies, failOn));
  }
  addDuplicatePortWarnings(reports);
  return assembleDoctorReport(args, reports, catalogue);
}

function describeDeploymentProfile(profile, configDir) {
  const files = profile.files
    .map((file) => {
      const status = file.exists ? 'found' : 'missing';
      return `${file.section} ${path.relative(configDir, file.file)}: ${status}`;
    })
    .join(', ');
  const parent = profile.extends ? ` extends ${profile.extends[0]},` : '';
  return `${profile.id}${parent} ${profile.valid ? 'valid' : 'invalid'} (${files})`;
}

function printDeploymentProfiles(mirage, catalogue) {
  if (!mirage.deploymentProfiles?.profiles.length) return;
  print(
    `  deployment profiles: default ${mirage.deploymentProfiles.default ?? 'none'}; ${mirage.deploymentProfiles.profiles.map((profile) => describeDeploymentProfile(profile, catalogue.configDir)).join('; ')}`,
  );
}

function printProfileComparison({ profileComparison }) {
  if (!profileComparison) return;
  const { error, profiles, nothingCompared, disabledSections = [], counts } = profileComparison;
  if (error) return print(`  profile comparison: not possible: ${printable(error)}`);
  const skipped = [...profiles.filter(({ compared }) => !compared).map(({ id }) => id), ...disabledSections];
  const without = skipped.length ? `; not compared: ${skipped.join(', ')}` : '';
  const errors = counts.errors ? `, ${plural(counts.errors, 'absent record')}` : '';
  const corrected = counts.corrected ? `, ${counts.corrected} corrected locally` : '';
  const result = nothingCompared
    ? 'nothing compared'
    : `${plural(counts.unexplained, 'unexplained difference')}, ${counts.intended} intended${corrected}`;
  print(`  profile comparison: ${result}${errors}${without} (paqvilo mirage compare-profiles)`);
}

function hostedCaptureText({ environment, compared, capturedAt, age, stale, differences, corrected }) {
  if (!capturedAt) return `${environment} never captured`;
  const old = `${environment} captured, ${age}${stale ? ' (stale)' : ''}`;
  if (!compared) return `${old}, not compared`;
  const repaired = corrected ? `, ${corrected} corrected locally` : '';
  return `${old}, ${plural(differences, 'difference')}${repaired}`;
}

function printHostedComparison({ hostedComparison }) {
  if (!hostedComparison) return;
  const { error, captures } = hostedComparison;
  if (error) return print(`  hosted configuration: not compared: ${printable(error)}`);
  const text = captures.some(({ capturedAt }) => capturedAt)
    ? `${captures.map(hostedCaptureText).join('; ')} (paqvilo mirage compare-hosted)`
    : 'never captured, so no profile was compared with its hosted site (paqvilo mirage capture-configuration)';
  print(`  hosted configuration: ${printable(text)}`);
}

function printCorrections({ corrections }) {
  if (corrections?.configured) print(`  corrections: ${hostedCorrectionsText(corrections.configured)}`);
}

function dotnetSdkText({ ok, version, command, neededBy }) {
  const found = ok ? `${version} (${printable(command)})` : 'not found';
  return `.NET SDK: ${found}, needed by ${neededBy.join(', ')}`;
}

function portStateText({ port, available }) {
  if (port === 0) return ' (any free port)';
  return available ? ' free' : ' in use';
}

function printMirageStatus(mirage) {
  if (mirage.platform) print(`  platform defaults (catalogue): ${JSON.stringify(mirage.platform)}`);
  const platformStyles =
    mirage.platformStyles?.mode === 'captured'
      ? `captured ${mirage.platformStyles.capturedAt} from ${mirage.platformStyles.origin}`
      : 'placeholder (local structural form rules)';
  print(`  platform stylesheets: ${platformStyles}`);
  if (mirage.localOverrides?.assets.length || Object.keys(mirage.localOverrides?.compat ?? {}).length)
    print(`  local-only overrides: ${JSON.stringify(mirage.localOverrides)}`);
  const roots = mirage.solutionRoots.roots;
  const projectState = mirage.project.configured ? `project ${mirage.project.file}` : 'no project file';
  const rootsOrder = roots.length > 1 ? `, ${mirage.solutionRoots.order ?? 'derived'} order` : '';
  print(
    `  mirage ${mirage.ready ? 'ready' : 'NOT READY'}: dependencies ${mirage.dependencies.ready ? 'installed' : 'missing'}, ${projectState}, ${roots.length} Solution root(s) (${mirage.solutionRoots.source}${rootsOrder}), state folder ${mirage.stateDir.writable ? 'writable' : 'NOT writable'}, port ${mirage.port.port}${portStateText(mirage.port)}`,
  );
  if (mirage.dotnetSdk) print(`  ${dotnetSdkText(mirage.dotnetSdk)}`);
  // With --deployment-profile the facts and the observed values are those of that profile, not of a start.
  const profile = mirage.settings?.profile ?? null;
  const selected =
    profile === null || profile === mirage.deploymentProfiles?.default ? '' : ` with deployment profile ${profile}`;
  if (mirage.platformFacts) print(`  mirage platform facts${selected}: ${platformFactsText(mirage.platformFacts)}`);
  if (mirage.observed)
    print(
      `  mirage observed (${mirage.observedSource === 'project' ? 'project file' : 'catalogue'})${selected}: ${observedText(mirage.observed)}`,
    );
  if (mirage.observedProfiles)
    print(`  mirage observed per deployment profile: ${observedProfilesText(mirage.observedProfiles)}`);
}

function printMirageDetails(mirage, catalogue) {
  printDeploymentProfiles(mirage, catalogue);
  printProfileComparison(mirage);
  printHostedComparison(mirage);
  printCorrections(mirage);
  printMirageStatus(mirage);
}

const messageOf = (entry) => entry.message ?? entry;
const withAcceptance = ({ accepted, message }) =>
  printable(message) + (accepted ? printable(acceptedText(accepted)) : '');
const labelled = (label, severity, code, entries = []) =>
  entries.map((entry) => ({ label, severity, code: entry.code ?? code, message: printable(messageOf(entry)) }));

/** The findings of one doctor report, whichever check found them, in the order every report uses. */
function doctorFindings(item, analysisFindings = item.analysis?.findings ?? []) {
  return sortFindings([
    ...labelled('ERROR', 'error', 'check_failed', item.errors),
    ...labelled('MIRAGE ERROR', 'error', 'mirage_check_failed', item.mirage?.errors),
    ...labelled('WARNING', 'warning', 'check_warning', item.warnings),
    ...labelled('MIRAGE WARNING', 'warning', 'mirage_check_warning', item.mirage?.warnings),
    ...(item.findings ?? []).map((finding) => ({
      ...finding,
      label: finding.severity.toUpperCase(),
      message: withAcceptance(finding),
    })),
    ...(item.needsDeploy ?? []).map(({ rel, reason }) => ({
      label: 'NEEDS DEPLOY',
      severity: 'warning',
      code: 'needs_deploy',
      message: `${rel}: ${reason}`,
    })),
    ...(item.mirage?.findings ?? []).map(({ file, message, ...finding }) => {
      const place = file ?? `sites.${item.site}.mirage`;
      return {
        ...finding,
        label: 'MIRAGE INFO',
        ...(file ? { file } : {}),
        message: withAcceptance({ accepted: finding.accepted, message: `${place}: ${message}` }),
      };
    }),
    ...analysisFindings,
  ]);
}

function printDoctorFindings(item, severity) {
  const findings = doctorFindings(item);
  for (const finding of atLeast(findings, severity)) {
    const lines = finding.label
      ? [`  ${finding.label}: ${finding.message}`]
      : analysisFindingLines(finding, item.labelRoots);
    for (const line of lines) print(line);
  }
  for (const line of hiddenLines(findings, severity)) print(line);
}

function printDoctorSelection(item) {
  if (!item.sourceSelection) return;
  print(`  ${sourceSelectionText(item.sourceSelection)}`);
  if (item.source) print(`  portal source: ${printable(item.source)}`);
  for (const root of item.mirage?.solutionRoots.roots ?? []) print(`  Solution: ${printable(root.path)}`);
  for (const build of item.mirage?.pluginBuilds ?? [])
    print(printable(`  plug-in: ${build.name} ${build.version} ${build.file} (SHA-256 ${build.sha256})`));
}

/** The verdicts of one site: the heading of its report and of its summary. */
function printDoctorHeading(item, args) {
  const environmentLabel = item.environment ? ` @ ${item.environment}` : '';
  let lenseState = 'NOT READY';
  if (item.runtime) lenseState = `not applicable (${item.runtime} Mirage site)`;
  else if (item.lenseReady) lenseState = 'ready';
  const sourcesState = item.sourcesReady ? 'ready' : 'NOT READY';
  const mirageState = item.mirage?.ready ? 'ready' : 'NOT READY';
  const mirageGate = args.mirage ? '' : ' (use --mirage to gate Sources and Mirage)';
  const mirageSummary = item.mirage
    ? ` · Lense ${lenseState} · Sources ${sourcesState} · Mirage ${mirageState}${mirageGate}`
    : '';
  print(`\n${item.ready ? 'READY' : 'ERROR'}  ${item.site}${environmentLabel}${mirageSummary}`);
}

function printDoctorItem(item, { args, catalogue, settingLines }) {
  printDoctorHeading(item, args);
  printDoctorSelection(item);
  if (item.counts) {
    const duration = item.elapsedMs === undefined ? '' : ` (${item.elapsedMs} ms)`;
    print(
      `  ${item.format}: ${plural(item.counts.pages, 'page')}, ${item.counts.mappedWebFiles}/${plural(item.counts.webFiles, 'mapped web file')}, ${plural(item.counts.inlineSources, 'inline source')}${duration}`,
    );
  }
  if (item.mirage) printMirageDetails(item.mirage, catalogue);
  for (const line of settingLines(item)) print(`  ${printable(line)}`);
  if (item.analysis) printAnalysisHeading(item.analysis, print);
  if (item.analysisApplicable === false) print('  analysis: not applicable to this standalone runtime');
  printDoctorFindings(item, args['min-severity']);
  if (item.analysis) printAnalysisCoverage(item.analysis, item.labelRoots, print);
}

function printDoctorReport(report, { args, catalogue, settingLines }) {
  print('Offline checkout diagnostics (no browser or portal requests)');
  const warning = report.warnings?.[0];
  if (warning) print(`WARNING: ${warning}`);
  if (args.summary) printDoctorSummary(report.reports, args);
  else for (const item of report.reports) printDoctorItem(item, { args, catalogue, settingLines });
}

/** Prints what --summary keeps, with paths from the working directory. */
function printDoctorSummary(reports, args) {
  const { reports: entries, totals } = summarizeSites(
    reports,
    (item) => doctorFindings(item, shownFindings(item.analysis?.findings ?? [], item.labelRoots)),
    summarizedItem,
  );
  for (const entry of entries) {
    printDoctorHeading(entry, args);
    for (const line of summaryLines(entry.findingSummary)) print(`  ${line}`);
  }
  for (const line of totalLines(totals)) print(line);
}

/** What --summary keeps of one doctor report: the verdicts, the counts and the errors. */
function summarizedItem(item, findingSummary) {
  const { site, environment, runtime, ready, lenseReady, sourcesReady, analysisReady, counts, mirage } = item;
  return {
    site,
    environment,
    ...(runtime ? { runtime } : {}),
    ready,
    lenseReady,
    sourcesReady,
    analysisReady,
    counts,
    errors: summarizedErrors(item.errors),
    ...(item.analysis ? { analysis: analysisOverview(item.analysis) } : {}),
    ...(mirage ? { mirage: { ready: mirage.ready, errors: summarizedErrors(mirage.errors) } } : {}),
    findingSummary,
  };
}

const keepsWarnings = (severity) => atLeast([{ severity: 'warning' }], severity).length > 0;

/** One doctor report without the findings below `severity`; needsDeploy and the source diagnostics are kept as data. */
function filteredItem(item, severity) {
  const { analysis, mirage } = item;
  const warnings = (list) => (keepsWarnings(severity) ? list : []);
  return {
    ...item,
    warnings: warnings(item.warnings),
    ...(item.findings ? { findings: atLeast(item.findings, severity) } : {}),
    ...(analysis ? { analysis: { ...analysis, findings: atLeast(analysis.findings, severity) } } : {}),
    ...(mirage
      ? {
          mirage: {
            ...mirage,
            warnings: warnings(mirage.warnings),
            findings: atLeast(mirage.findings, severity),
          },
        }
      : {}),
  };
}

/** The JSON of the report: --summary shortens it, --min-severity leaves out the findings below it. */
function doctorDocument(report, { summary, 'min-severity': severity }) {
  if (summary) {
    // The envelope would otherwise collect the errors of the listed sites only.
    const gated = (item) => [...item.errors, ...(report.checks.includes('mirage') ? (item.mirage?.errors ?? []) : [])];
    const errors = summarizedErrors(report.reports.flatMap(gated));
    return { ...report, errors, ...summarizeSites(report.reports, (item) => doctorFindings(item), summarizedItem) };
  }
  if (!severity) return report;
  return { ...report, minSeverity: severity, reports: report.reports.map((item) => filteredItem(item, severity)) };
}

export default async function doctor(_cfg, args) {
  const { report, catalogue } = await collectDoctor(args);
  const { ready } = report;
  if (args.json) console.log(JSON.stringify(doctorDocument(report, args), null, 2));
  else {
    const { settingSourceLines } = args.settings ? await import('../setting-sources.mjs') : {};
    const settingLines = ({ mirage }) => (mirage?.settings ? settingSourceLines(mirage.settings) : []);
    printDoctorReport(report, { args, catalogue, settingLines });
  }
  return ready ? 0 : 1;
}
