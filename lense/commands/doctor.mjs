// Offline readiness checks. This command never launches a browser or requests a portal URL.
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { catalogueOptions, loadCatalogue, resolveConfig, mirageOnlySite, TOOL_ROOT } from '../config.mjs';
import { OverlaySession } from '../session.mjs';
import { GIT_MISSING_MESSAGE, gitMarkerExists } from '../git.mjs';
import { mirageReadiness } from '../mirage-readiness.mjs';
import { observedText } from '../../mirage/admin/observed-text.mjs';
import { stripByteOrderMark } from '../local-file.mjs';
import { duplicateYamlDiagnostics } from '../yaml-diagnostics.mjs';
import { scaffoldWarning } from '../project-check.mjs';
import YAML from '../yaml-lazy.mjs';
import { jsonErrorLocation } from '../json-diagnostics.mjs';
import { validateAnalysisPolicy } from '../analysis/index.mjs';
import {
  analysisBudget,
  analysisFailure,
  analysisFindingLines,
  analysisOverview,
  analyzeConfigured,
  printAnalysisCoverage,
  printAnalysisHeading,
  shownFindings,
  withLabelRoots,
} from './analyze.mjs';
import { parseAnalysisLimitOptions } from '../analysis/limits.mjs';
import { reportEnvironments, sourceSelectionText } from '../source-reports.mjs';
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

function addSourceReportDiagnostics(report, cfg, args) {
  report.sourceDiagnostics = inspectSourceYaml(cfg.sourceDir);
  report.sourcesReady = report.sourceDiagnostics.length === 0;
  for (const item of report.sourceDiagnostics)
    (args.mirage ? report.errors : report.warnings).push(
      `Sources: ${path.relative(cfg.sourceDir, item.file).replaceAll('\\', '/')}:${item.line}: ${item.message}`,
    );
  report.ready = report.errors.length === 0;
}

function addProfileReportDiagnostics(report, cfg) {
  report.profileDiagnostics = inspectExportProfiles(cfg.sourceDir, report.mirage.deploymentProfiles);
  for (const item of report.profileDiagnostics)
    report.warnings.push(
      `Profiles: ${item.file}:${item.line}:${item.column}: ${item.message}${item.bound ? '' : ' (unbound)'}`,
    );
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
      ...(args['fail-on'] && args['fail-on'] !== 'none' ? ['analysis'] : []),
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

function addProfileDiagnosticsWhenRequested(report, cfg, args) {
  if (args['lint-profiles']) addProfileReportDiagnostics(report, cfg);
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
  const mirage = await mirageReadiness(cfg, { dependencies });
  const report = standaloneSiteReport(name, cfg, mirage, args);
  addProjectAnalysis(report, cfg, failOn, analysisBudget(args, { name, analysis: catalogue.sites[name]?.analysis }));
  return report;
}

async function portalDoctorReport(cfg, args, dependencies, failOn) {
  const started = performance.now();
  const report = inspectCheckout(cfg, {
    started,
    session: await OverlaySession.create(cfg),
    timings: args.timings === true,
  });
  report.lenseReady = report.ready;
  addSourceReportDiagnostics(report, cfg, args);
  addProjectAnalysis(report, cfg, failOn, analysisBudget(args, { name: cfg.siteName, analysis: cfg.site?.analysis }));
  report.mirage = await mirageReadiness(cfg, { dependencies });
  addProfileDiagnosticsWhenRequested(report, cfg, args);
  applyMirageReadinessGate(report, args);
  return report;
}

function addProjectAnalysis(report, cfg, failOn, budget) {
  try {
    const { analysis, labelRoots } = analyzeConfigured(cfg, failOn, budget);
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
    if (failOn !== 'none') {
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
    return await portalDoctorReport(cfg, args, dependencies, failOn);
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
  // Checked before any source is read.
  parseAnalysisLimitOptions(args['analysis-limit']);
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
  return `${profile.id} ${profile.valid ? 'valid' : 'invalid'} (${files})`;
}

function printDeploymentProfiles(mirage, catalogue) {
  if (!mirage.deploymentProfiles?.profiles.length) return;
  print(
    `  deployment profiles: default ${mirage.deploymentProfiles.default ?? 'none'}; ${mirage.deploymentProfiles.profiles.map((profile) => describeDeploymentProfile(profile, catalogue.configDir)).join('; ')}`,
  );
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
  let portState = ' in use';
  if (mirage.port.port === 0) portState = ' (any free port)';
  else if (mirage.port.available) portState = ' free';
  print(
    `  mirage ${mirage.ready ? 'ready' : 'NOT READY'}: dependencies ${mirage.dependencies.ready ? 'installed' : 'missing'}, ${projectState}, ${roots.length} Solution root(s) (${mirage.solutionRoots.source}${rootsOrder}), state folder ${mirage.stateDir.writable ? 'writable' : 'NOT writable'}, port ${mirage.port.port}${portState}`,
  );
  if (mirage.observed)
    print(
      `  mirage observed (${mirage.observedSource === 'project' ? 'project file' : 'catalogue'}): ${observedText(mirage.observed)}`,
    );
}

function printMirageDetails(mirage, catalogue) {
  printDeploymentProfiles(mirage, catalogue);
  printMirageStatus(mirage);
}

const messageOf = (entry) => entry.message ?? entry;
const labelled = (label, severity, code, entries = []) =>
  entries.map((entry) => ({ label, severity, code: entry.code ?? code, message: printable(messageOf(entry)) }));

/** The findings of one doctor report, whichever check found them, in the order every report uses. */
function doctorFindings(item, analysisFindings = item.analysis?.findings ?? []) {
  return sortFindings([
    ...labelled('ERROR', 'error', 'check_failed', item.errors),
    ...labelled('MIRAGE ERROR', 'error', 'mirage_check_failed', item.mirage?.errors),
    ...labelled('WARNING', 'warning', 'check_warning', item.warnings),
    ...labelled('MIRAGE WARNING', 'warning', 'mirage_check_warning', item.mirage?.warnings),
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
        message: printable(`${place}: ${message}`),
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

function printDoctorItem(item, args, catalogue) {
  printDoctorHeading(item, args);
  printDoctorSelection(item);
  if (item.counts) {
    const duration = item.elapsedMs === undefined ? '' : ` (${item.elapsedMs} ms)`;
    print(
      `  ${item.format}: ${plural(item.counts.pages, 'page')}, ${item.counts.mappedWebFiles}/${plural(item.counts.webFiles, 'mapped web file')}, ${plural(item.counts.inlineSources, 'inline source')}${duration}`,
    );
  }
  if (item.mirage) printMirageDetails(item.mirage, catalogue);
  if (item.analysis) printAnalysisHeading(item.analysis, print);
  if (item.analysisApplicable === false) print('  analysis: not applicable to this standalone runtime');
  printDoctorFindings(item, args['min-severity']);
  if (item.analysis) printAnalysisCoverage(item.analysis, item.labelRoots, print);
}

function printDoctorReport(report, catalogue, args) {
  print('Offline checkout diagnostics (no browser or portal requests)');
  const warning = report.warnings?.[0];
  if (warning) print(`WARNING: ${warning}`);
  if (args.summary) printDoctorSummary(report.reports, args);
  else for (const item of report.reports) printDoctorItem(item, args, catalogue);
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
  else printDoctorReport(report, catalogue, args);
  return ready ? 0 : 1;
}
