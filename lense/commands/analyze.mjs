import {
  CONFIGURATION_ERROR_CODES,
  catalogueOptions,
  loadCatalogue,
  loadConfig,
  mirageOnlySite,
  noEnvironments,
  unknownSiteError,
} from '../config.mjs';
import { analyzeProject, validateAnalysisPolicy } from '../analysis/index.mjs';
import { analysisLabelPath, analysisLabelRoots } from '../analysis/inventory.mjs';
import {
  ANALYSIS_LIMIT_MAXIMUMS,
  LIMIT_REASONS,
  parseAnalysisLimitOptions,
  parseAnalysisLimits,
} from '../analysis/limits.mjs';
import { analysisSiteName, configuredAnalysisSources } from '../analysis/project.mjs';
import { standaloneCatalogueConfiguration } from '../standalone-mirage.mjs';
import path from 'node:path';
import { paqviloCommand } from '../command-hint.mjs';
import { assertPathOptions } from '../../mirage/tool-options.mjs';
import {
  atLeast,
  checkFindingOptions,
  countsByName,
  hiddenLines,
  plural,
  summarizedErrors,
  summarizeSites,
  summaryLines,
  totalLines,
} from '../findings.mjs';

const displayPath = (value) =>
  JSON.stringify(value)
    .slice(1, -1)
    .replace(
      /[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,
      (character) => String.raw`\u${character.codePointAt(0).toString(16).padStart(4, '0')}`,
    );

/**
 * The analysis budget of one run: the site's catalogue `analysis.limits`, then --analysis-limit, each ceiling with where
 * it was set (reported in coverage.limitOverrides).
 */
export function analysisBudget(args = {}, site = null) {
  const limits = {},
    limitSources = {};
  if (site?.analysis?.limits) {
    const label = `sites.${site.name}.analysis.limits`;
    for (const [key, value] of Object.entries(parseAnalysisLimits(site.analysis.limits, label))) {
      limits[key] = value;
      limitSources[key] = label;
    }
  }
  for (const [key, value] of Object.entries(parseAnalysisLimitOptions(args['analysis-limit']))) {
    limits[key] = value;
    limitSources[key] = '--analysis-limit';
  }
  return { limits, limitSources };
}

/** Runs the analysis for a configuration; the label roots come back beside it for the text report. */
export function analyzeConfigured(cfg, failOn, budget = {}) {
  const { sourceRoots, site } = configuredAnalysisSources(cfg);
  const inherited = analysisBudget({}, site);
  const analysis = analyzeProject(cfg.sourceDir, {
    failOn,
    sourceRoots,
    limits: { ...inherited.limits, ...budget.limits },
    limitSources: { ...inherited.limitSources, ...budget.limitSources },
  });
  return { analysis, labelRoots: analysisLabelRoots(sourceRoots.slice(0, analysis.coverage.limits.roots)) };
}

// Label roots name absolute paths for the text report only: non-enumerable, so JSON.stringify leaves them out.
export function withLabelRoots(item, labelRoots) {
  return Object.defineProperty(item, 'labelRoots', { value: labelRoots, enumerable: false });
}

// A label becomes the file's path relative to the working directory, so a terminal can open it. A label that names
// only a root, or the whole project ('.'), keeps its own text.
function shownLabel(labelRoots, label) {
  if (label === '.' || labelRoots.some((root) => root.id === label)) return label;
  const absolute = analysisLabelPath(labelRoots, label);
  if (!absolute) return label;
  const member = label.includes('!/') ? label.slice(label.indexOf('!/')) : '';
  return path.relative(process.cwd(), absolute).replaceAll('\\', '/') + member;
}

// Every line that names a file (finding, SKIPPED, NOT INSPECTED) prints it through this one helper.
const fileText = (labelRoots) => (label) => displayPath(shownLabel(labelRoots, label));

// Prints each skipped file once per reason, however many coverage entries name it.
// A ceiling already at its maximum cannot be raised further; a package past it, or past the archive reader's own
// ceiling, is analysed from its unpacked sources.
function skipHint(skip, limits = {}) {
  if (skip.reason === 'archive-reader-limit') return ' (past the package reader ceiling; supply unpacked sources)';
  const ceiling = LIMIT_REASONS[skip.reason];
  if (!ceiling) return '';
  const maximum = ANALYSIS_LIMIT_MAXIMUMS[ceiling];
  if (limits[ceiling] >= maximum)
    return ` (the ${ceiling} ceiling is at its maximum ${maximum}; supply unpacked or smaller sources)`;
  return ` (the ${ceiling} ceiling; raise it with --analysis-limit ${ceiling}=<n> up to ${maximum}, or sites.<id>.analysis.limits)`;
}

function skipReporter(shown, limits, print) {
  const reported = new Set();
  return (skip) => {
    const key = JSON.stringify([skip.file, skip.reason]);
    if (reported.has(key)) return;
    reported.add(key);
    const raise = skipHint(skip, limits);
    print(`  SKIPPED: ${shown(skip.file)}: ${skip.reason}${raise}`);
  };
}

/** Analysis findings with their files as paths from the working directory, for a text report. */
export const shownFindings = (findings, labelRoots) =>
  findings.map((finding) => ({ ...finding, file: fileText(labelRoots)(finding.file) }));

/** The lines of one analysis finding, with its file as a path from the working directory. */
export function analysisFindingLines(finding, labelRoots) {
  const field = finding.field ? ` (${finding.field})` : '';
  const file = fileText(labelRoots)(finding.file);
  return [
    `  ${finding.severity.toUpperCase()} [${finding.ruleId}] ${file}:${finding.line}:${finding.column}${field}: ${finding.message}`,
    `    ${finding.remediation}`,
  ];
}

function printDomain(domain, shown, skipLine, print) {
  if (domain.recognized > 0 || domain.files > 0)
    print(`  ${domain.domain}: ${domain.status} (${domain.recognized} recognized inputs)`);
  for (const skip of domain.skipped ?? []) skipLine(skip);
  for (const item of domain.superseded ?? []) {
    const source = item.source === '.' ? '.' : shown(item.source);
    print(`  NOT INSPECTED: ${shown(item.file)}: packed copy of ${source}, whose source is analysed`);
  }
}

/** Prints the verdict and counts of an analysis; its findings and its coverage follow in the report. */
export function printAnalysisHeading(analysis, print = console.log) {
  print(
    `  analysis: ${analysis.complete ? 'inventory complete' : 'INCOMPLETE'}, ${plural(analysis.counts.error, 'error')}, ${plural(analysis.counts.warning, 'warning')}, ${plural(analysis.counts.hint, 'hint')} (fail on ${analysis.failOn})`,
  );
  for (const override of analysis.coverage.limitOverrides ?? [])
    print(`  budget: ${override.limit} ${override.value} (default ${override.default}; set by ${override.source})`);
}

/** Prints what an analysis inspected and skipped. */
export function printAnalysisCoverage(analysis, labelRoots, print = console.log) {
  const shown = fileText(labelRoots);
  const skipLine = skipReporter(shown, analysis.coverage.limits, print);
  for (const skip of analysis.coverage.skipped) skipLine(skip);
  if (analysis.coverage.findingsTruncated) print('  SKIPPED: finding limit reached; results are truncated.');
  for (const domain of analysis.coverage.domains) printDomain(domain, shown, skipLine, print);
  print(
    '  Native builds, host/device tests, connector authorization and tenant/process evidence are separate checks; use --json for operation requirements.',
  );
}

/** How many reasons for skipped inputs a summary tells apart. */
const SKIP_REASONS = 10;

/** An analysis without its findings, capabilities and coverage lists: the verdict, the counts and what was skipped. */
export function analysisOverview(analysis) {
  const { coverage } = analysis;
  const skipped = [...coverage.skipped, ...coverage.domains.flatMap((domain) => domain.skipped ?? [])];
  const reasons = new Map(skipped.map(({ file, reason }) => [JSON.stringify([file, reason]), reason]));
  return {
    failOn: analysis.failOn,
    ready: analysis.ready,
    verdict: analysis.verdict,
    complete: analysis.complete,
    counts: analysis.counts,
    coverage: {
      files: coverage.files,
      records: coverage.records,
      contentUnits: coverage.contentUnits,
      findingsTruncated: coverage.findingsTruncated,
      exhaustedLimits: coverage.exhaustedLimits,
      limitOverrides: coverage.limitOverrides,
      skippedInputs: countsByName(reasons.values(), SKIP_REASONS),
    },
  };
}

export function analysisFailure(analysis) {
  return {
    code: 'analysis_failed',
    message: `Static analysis ${analysis.complete ? 'reached the configured finding threshold' : 'is incomplete'} (fail on ${analysis.failOn}). Review findings and coverage.`,
  };
}

function analysisSiteArgs(catalogue, site, args) {
  return {
    ...catalogueOptions(args),
    site,
    ...(args.all
      ? { env: catalogue.sites[site].defaultEnv ?? Object.keys(catalogue.sites[site].environments)[0] }
      : {}),
  };
}

// Without a portal target, --source adds a local analysis root alongside all declared project sources.
function standaloneAnalysisSource(source) {
  return { sourceDir: source ? path.resolve(source) : null, analysisSourceKind: 'source', analysisWholeProject: true };
}

async function analyzeSiteReport(catalogue, site, args, failOn) {
  const name = analysisSiteName(catalogue, site);
  try {
    const cfg = mirageOnlySite(catalogue.sites[name])
      ? { ...standaloneCatalogueConfiguration(catalogue, name, args), ...standaloneAnalysisSource(args.source) }
      : await loadConfig(analysisSiteArgs(catalogue, site, args));
    if (args.project) cfg.mirageConfig.project = path.resolve(args.project);
    const siteName = cfg.siteName ?? name;
    const budget = analysisBudget(args, { name: siteName, analysis: catalogue.sites[siteName]?.analysis });
    const { analysis, labelRoots } = analyzeConfigured(cfg, failOn, budget);
    return withLabelRoots(
      {
        site: cfg.siteName,
        analysis,
        ready: analysis.ready,
        errors: analysis.ready ? [] : [analysisFailure(analysis)],
      },
      labelRoots,
    );
  } catch (error) {
    // Configuration and source-layout errors name their own problem; anything else is a failure of the command.
    if (!CONFIGURATION_ERROR_CODES.has(error?.code)) throw error;
    return { site: name, ready: false, errors: [{ code: error.code, message: displayPath(error.message) }] };
  }
}

function printSiteFindings({ analysis, labelRoots }, severity) {
  for (const finding of atLeast(analysis.findings, severity))
    for (const line of analysisFindingLines(finding, labelRoots)) console.log(line);
  for (const line of hiddenLines(analysis.findings, severity)) console.log(line);
}

const analysisFindings = ({ analysis, errors }) =>
  analysis?.findings ?? errors.map((error) => ({ ...error, severity: 'error' }));

/** What --summary keeps of the sites: verdicts, counts and errors. The text shows paths from the working directory. */
const summarizedReports = (reports, json) =>
  summarizeSites(
    reports,
    (item) => (json ? analysisFindings(item) : shownFindings(analysisFindings(item), item.labelRoots)),
    ({ site, ready, analysis, errors }, found) => ({
      site,
      ready,
      errors: summarizedErrors(errors),
      ...(analysis ? { analysis: analysisOverview(analysis) } : {}),
      findingSummary: found,
    }),
  );

function printAnalyzeSummary(reports) {
  const { reports: entries, totals } = summarizedReports(reports, false);
  console.log(ANALYZE_HEADING);
  for (const { site, analysis, errors, findingSummary: found } of entries) {
    console.log(`\n${site}: ${analysis ? analysis.verdict.toUpperCase() : 'ERROR'}`);
    if (analysis) {
      printAnalysisHeading(analysis);
      for (const line of summaryLines(found)) console.log(`  ${line}`);
    } else for (const error of errors) console.log(`  ERROR: ${error.message}`);
  }
  for (const line of totalLines(totals)) console.log(line);
}

const ANALYZE_HEADING =
  'Offline Power Platform source analysis (no native build, live, rendered or authorization verification)';

function printAnalyzeReport(reports, args) {
  if (args.summary) return printAnalyzeSummary(reports);
  console.log(ANALYZE_HEADING);
  for (const item of reports) {
    console.log(`\n${item.site}: ${item.analysis ? item.analysis.verdict.toUpperCase() : 'ERROR'}`);
    if (item.analysis) printAnalysisHeading(item.analysis);
    for (const error of item.errors) console.log(`  ERROR: ${error.message}`);
    if (!item.analysis) continue;
    printSiteFindings(item, args['min-severity']);
    printAnalysisCoverage(item.analysis, item.labelRoots);
  }
}

/** The sites of the JSON report: --summary shortens them, --min-severity leaves out the findings below it. */
function analyzeDocument(reports, { summary, 'min-severity': severity }) {
  const errors = reports.flatMap((item) => item.errors);
  if (summary) return { errors: summarizedErrors(errors), ...summarizedReports(reports, true) };
  if (!severity) return { errors, reports };
  const filtered = ({ analysis, ...rest }) =>
    analysis ? { ...rest, analysis: { ...analysis, findings: atLeast(analysis.findings, severity) } } : rest;
  return { minSeverity: severity, errors, reports: reports.map(filtered) };
}

function localAnalysisReport(args, failOn) {
  const projectFile = args.project ? path.resolve(args.project) : null;
  const cfg = {
    ...standaloneAnalysisSource(args.source),
    configDir: projectFile ? path.dirname(projectFile) : process.cwd(),
    mirageConfig: { project: projectFile },
  };
  const { analysis, labelRoots } = analyzeConfigured(cfg, failOn, analysisBudget(args));
  return withLabelRoots(
    {
      site: 'local-project',
      analysis,
      ready: analysis.ready,
      errors: analysis.ready ? [] : [analysisFailure(analysis)],
    },
    labelRoots,
  );
}

// Checked before any source is read, with the same message lense doctor gives for an unknown environment.
function checkEnvironmentOption(catalogue, args) {
  if (args.all || !args.env) return;
  const name = analysisSiteName(catalogue, args.site);
  const site = catalogue.sites[name];
  if (!site) return;
  const environments = Object.keys(site.environments ?? {});
  if (!environments.length && mirageOnlySite(site)) environments.push('local');
  if (environments.includes(args.env)) return;
  throw Object.assign(
    new Error(
      !environments.length
        ? noEnvironments(name, catalogue.configFile)
        : `Unknown environment "${args.env}" for site "${name}". Known: ${environments.join(', ')}. Run "${paqviloCommand(['lense', 'list'], { script: 'list', config: catalogue.configFile })}" to see them.`,
    ),
    { code: 'invalid_argument' },
  );
}

async function catalogueAnalysisReports(args, failOn) {
  const reports = [];
  const catalogue = loadCatalogue(catalogueOptions(args));
  if (args.site && !Object.hasOwn(catalogue.sites, args.site)) throw unknownSiteError(args.site, catalogue, args);
  checkEnvironmentOption(catalogue, args);
  for (const site of args.all ? Object.keys(catalogue.sites) : [args.site])
    reports.push(await analyzeSiteReport(catalogue, site, args, failOn));
  return reports;
}

// The standalone path (--source or --project without a catalogue selector) never reads --env or --repo, so each would
// be silently ignored: the combination is refused before any work, naming the standalone selector in use.
const STANDALONE_SELECTOR_REFUSALS = [
  ['source-profile', (mode) => `--source-profile selects catalogue sources and cannot be combined with ${mode} alone.`],
  ['env', (mode) => `--env selects a catalogue environment and cannot be combined with ${mode}.`],
  ['repo', (mode) => `--repo selects catalogue sources and cannot be combined with ${mode}.`],
];

function refusal(message) {
  return Object.assign(new Error(message), { code: 'invalid_argument' });
}

const catalogueSelected = (args) => Boolean(args.config || args.site || args.all);

// --source wins when both are given; a catalogue selector makes the run a catalogue run, where --source overrides the
// selected site's portal source.
function standaloneSelector(args) {
  if (catalogueSelected(args)) return null;
  if (args.source) return '--source';
  return args.project ? '--project' : null;
}

function refuseStandaloneCombinations(args) {
  const mode = standaloneSelector(args);
  if (!mode) return;
  const selector = STANDALONE_SELECTOR_REFUSALS.find(([name]) => args[name] !== undefined);
  if (selector) throw refusal(selector[1](mode));
}

export default async function analyze(_cfg, args) {
  refuseStandaloneCombinations(args);
  const failOn = validateAnalysisPolicy(args['fail-on'] ?? 'error');
  checkFindingOptions(args);
  // Checked before any source is read.
  parseAnalysisLimitOptions(args['analysis-limit']);
  assertPathOptions(args, { project: 'file' }, 'invalid_argument');
  const local = (args.source || args.project) && !args.config && !args.site && !args.all;
  const reports = local ? [localAnalysisReport(args, failOn)] : await catalogueAnalysisReports(args, failOn);
  const ok = reports.length > 0 && reports.every((report) => report.ready);
  const report = {
    schemaVersion: 1,
    command: 'analyze',
    ok,
    offline: true,
    writesFiles: [],
  };
  if (args.json) console.log(JSON.stringify({ ...report, ...analyzeDocument(reports, args) }, null, 2));
  else printAnalyzeReport(reports, args);
  return ok ? 0 : 1;
}
