import {
  CONFIGURATION_ERROR_CODES,
  catalogueOptions,
  loadCatalogue,
  loadConfig,
  mirageOnlySite,
  noEnvironments,
  unknownSiteError,
} from '../config.mjs';
import { analyzeProject, validateAnalysisPolicy, validateFailOnRules } from '../analysis/index.mjs';
import { analysisLabelPath, analysisLabelRoots } from '../analysis/inventory.mjs';
import {
  ANALYSIS_LIMIT_MAXIMUMS,
  LIMIT_REASONS,
  parseAnalysisLimitOptions,
  parseAnalysisLimits,
  parseFailOnRuleOptions,
} from '../analysis/limits.mjs';
import { reportAcceptedFindings, siteAcceptedFindings } from '../analysis/accepted.mjs';
import { acceptedText } from '../../mirage/lib/accepted-findings.mjs';
import { siteCorrections } from '../analysis/settings-corrections.mjs';
import { profileSettingsFiles, settingsProfile } from '../analysis/settings-profile.mjs';
import { analysedProject, analysisSiteName, configuredAnalysisSources } from '../analysis/project.mjs';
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
 * it was set (reported in coverage.limitOverrides). `failOnRules` are the rules that fail the run whatever --fail-on is:
 * those of --fail-on-rule, else those of the site; undefined when neither names any.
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
  const given = parseFailOnRuleOptions(args['fail-on-rule']);
  const label = given ? '--fail-on-rule' : `sites.${site?.name}.analysis.failOnRules`;
  const rules = given ?? site?.analysis?.failOnRules;
  return { limits, limitSources, failOnRules: rules && validateFailOnRules(rules, label) };
}

/** Whether findings can fail a run with this threshold and these rules. */
export const isGate = (failOn, failOnRules) => failOn !== 'none' || Boolean(failOnRules?.length);

/** The threshold of an analysis as its reports name it. */
function gateText({ failOn, failOnRules }) {
  const rules = failOnRules ? ` and on ${failOnRules.join(', ')}` : '';
  return `fail on ${failOn}${rules}`;
}

/**
 * Runs the analysis for a configuration; the label roots come back beside it for the text report. `deploymentProfile` is
 * the requested deployment profile, whose site settings the Web API field check reads; `corrections` are those of the site
 * (siteCorrections), which its findings name; `accepted` are its accepted findings (siteAcceptedFindings);
 * `failOnUnreachable` is --fail-on-unreachable.
 */
export function analyzeConfigured(
  cfg,
  failOn,
  budget = {},
  { deploymentProfile, corrections = null, accepted = null, failOnUnreachable = false } = {},
) {
  const { sourceRoots, site } = configuredAnalysisSources(cfg);
  const inherited = analysisBudget({}, site);
  const project = analysedProject(cfg);
  const settingsFiles = profileSettingsFiles(cfg, project);
  const analysis = analyzeProject(cfg.sourceDir, {
    failOn,
    failOnUnreachable,
    failOnRules: budget.failOnRules ?? inherited.failOnRules ?? [],
    sourceRoots,
    settingsProfile: settingsProfile(cfg, project, deploymentProfile),
    settingsFiles,
    corrections,
    accepted,
    limits: { ...inherited.limits, ...budget.limits },
    limitSources: { ...inherited.limitSources, ...budget.limitSources },
  });
  const labelRoots = analysisLabelRoots(sourceRoots.slice(0, analysis.coverage.limits.roots));
  // The settings files are named from the folder of the configuration.
  if (settingsFiles.length)
    labelRoots.push({ id: 'deployment-settings', real: path.resolve(cfg.configDir), prefix: '' });
  return { analysis, labelRoots };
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
    print(`  SKIPPED: ${shown(skip.file)}: ${skip.reason}${raise}${skip.accepted ? acceptedText(skip.accepted) : ''}`);
  };
}

/** Analysis findings with their files as paths from the working directory, for a text report. */
export const shownFindings = (findings, labelRoots) =>
  findings.map((finding) => ({ ...finding, file: fileText(labelRoots)(finding.file) }));

/** The requests of a finding that several share: the place of each and the names that it lacks. */
function requestLines({ requests = [] }, labelRoots) {
  if (requests.length < 2) return [];
  return requests.map(({ file, line, column, columns, relationships }) => {
    const names = [...columns, ...relationships.map((name) => `${name} (relationship)`)].join(', ');
    return `    request ${fileText(labelRoots)(file)}:${line}:${column}: ${displayPath(names)}`;
  });
}

/** The lines of one analysis finding, with its file as a path from the working directory. */
export function analysisFindingLines(finding, labelRoots) {
  const field = finding.field ? ` (${finding.field})` : '';
  const file = fileText(labelRoots)(finding.file);
  return [
    `  ${finding.severity.toUpperCase()} [${finding.ruleId}] ${file}:${finding.line}:${finding.column}${field}: ${finding.message}${finding.accepted ? acceptedText(finding.accepted) : ''}`,
    ...(finding.accepted ? [] : [...requestLines(finding, labelRoots), `    ${finding.remediation}`]),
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
  const total = (counts = {}) => Object.values(counts).reduce((sum, count) => sum + count, 0);
  const marked = [
    [total(analysis.acceptedCounts), 'accepted'],
    [total(analysis.correctedCounts), 'corrected locally'],
  ].filter(([number]) => number);
  const ofThem = marked.map(([number, word]) => `, ${number} of them ${word}`).join('');
  print(
    `  analysis: ${analysis.complete ? 'inventory complete' : 'INCOMPLETE'}, ${plural(analysis.counts.error, 'error')}, ${plural(analysis.counts.warning, 'warning')}, ${plural(analysis.counts.hint, 'hint')}${ofThem} (${gateText(analysis)})`,
  );
  for (const override of analysis.coverage.limitOverrides ?? [])
    print(`  budget: ${override.limit} ${override.value} (default ${override.default}; set by ${override.source})`);
}

/** How many Web API requests of the page code were compared with the field lists, and why the others were not. */
function printWebApiRequests(coverage, print) {
  const { requests, checked, partlyChecked, skipped, sentToFlow, sentAsData, reasons, ...from } = coverage;
  if (from.profileFilesNotRead.length)
    print(
      `  NOT READ: ${from.profileFilesNotRead.map(displayPath).join(', ')} of deployment profile ${from.deploymentProfile}`,
    );
  if (from.correctionsNotRead) print(`  NOT READ: the corrections of the project. ${from.correctionsNotRead}`);
  if (sentToFlow)
    print(`  Web API addresses that page code only sends to a flow: ${sentToFlow}, not counted as requests`);
  if (sentAsData)
    print(
      `  Web API addresses that page code only sends as data to another address: ${sentAsData}, not counted as requests`,
    );
  if (!requests) return;
  const profile = from.deploymentProfile ? `deployment profile ${from.deploymentProfile}` : 'no deployment profile';
  print(
    `  Web API requests in page code: ${requests}, compared with the field lists ${checked}, in part ${partlyChecked}, skipped ${skipped} (${profile})`,
  );
  const why = Object.entries(reasons).map(([reason, number]) => `${reason} ${number}`);
  if (why.length) print(`    not compared: ${why.join(', ')}`);
}

/** How many findings of the Web API field check lie in code that nothing uses, and where that cannot be told. */
function printReachability(
  { findings, unreachable, notCheckedKinds, reason },
  { failOn, failOnUnreachable, failOnRules },
  print,
) {
  if (!findings) return;
  if (reason) return print(`  Code that nothing uses: not checked (${reason})`);
  const gate = !isGate(failOn, failOnRules) || failOnUnreachable || !unreachable ? '' : ', left out of --fail-on';
  print(
    `  Code that nothing uses: ${unreachable} of ${plural(findings, 'Web API field finding')}${gate} (whether a page uses it is not checked for ${notCheckedKinds.join(', ')})`,
  );
}

/** Prints what an analysis inspected and skipped. */
export function printAnalysisCoverage(analysis, labelRoots, print = console.log) {
  const shown = fileText(labelRoots);
  const skipLine = skipReporter(shown, analysis.coverage.limits, print);
  for (const skip of analysis.coverage.skipped) skipLine(skip);
  printWebApiRequests(analysis.coverage.webApiFields, print);
  printReachability(analysis.coverage.webApiReachability, analysis, print);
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
    failOnUnreachable: analysis.failOnUnreachable,
    ...(analysis.failOnRules ? { failOnRules: analysis.failOnRules } : {}),
    ready: analysis.ready,
    verdict: analysis.verdict,
    complete: analysis.complete,
    counts: analysis.counts,
    ...(analysis.acceptedCounts ? { acceptedCounts: analysis.acceptedCounts } : {}),
    ...(analysis.correctedCounts ? { correctedCounts: analysis.correctedCounts } : {}),
    coverage: {
      files: coverage.files,
      records: coverage.records,
      webApiFields: coverage.webApiFields,
      webApiReachability: coverage.webApiReachability,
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
    message: `Static analysis ${analysis.complete ? 'reached the configured finding threshold' : 'is incomplete'} (${gateText(analysis)}). Review findings and coverage.`,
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

/** The report of one analysed configuration, with its accepted findings. */
async function analyzedSite(site, cfg, failOn, budget, args) {
  const deploymentProfile = args['deployment-profile'];
  const accepted = await siteAcceptedFindings(cfg, { command: 'analyze', deploymentProfile });
  const { analysis, labelRoots } = analyzeConfigured(cfg, failOn, budget, {
    deploymentProfile,
    failOnUnreachable: args['fail-on-unreachable'],
    corrections: await siteCorrections(cfg),
    accepted,
  });
  const report = {
    site,
    analysis,
    ready: analysis.ready,
    errors: analysis.ready ? [] : [analysisFailure(analysis)],
  };
  reportAcceptedFindings(report, accepted, { gated: isGate(failOn, analysis.failOnRules) });
  return withLabelRoots(report, labelRoots);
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
    return await analyzedSite(cfg.siteName, cfg, failOn, budget, args);
  } catch (error) {
    // Configuration and source-layout errors name their own problem; anything else is a failure of the command.
    if (!CONFIGURATION_ERROR_CODES.has(error?.code) && error?.code !== 'InvalidAcceptedFindings') throw error;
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
    // Only an analysis has files to show; a site that could not be analysed has the errors that say why.
    (item) =>
      json || !item.analysis ? analysisFindings(item) : shownFindings(analysisFindings(item), item.labelRoots),
    ({ site, ready, analysis, errors }, found) => ({
      site,
      ready,
      errors: summarizedErrors(errors),
      ...(analysis ? { analysis: analysisOverview(analysis) } : {}),
      findingSummary: found,
    }),
  );

function printSummaryEntry({ site, analysis, errors, findingSummary: found }) {
  console.log(`\n${site}: ${analysis ? analysis.verdict.toUpperCase() : 'ERROR'}`);
  if (analysis) printAnalysisHeading(analysis);
  for (const line of analysis ? summaryLines(found) : []) console.log(`  ${line}`);
  // Beside an analysis the summary already names what is wrong, except for the accepted findings themselves.
  const shown = analysis ? errors.filter(({ code }) => code?.startsWith('ACCEPTED_')) : errors;
  for (const { message } of shown) console.log(`  ERROR: ${message}`);
}

function printAnalyzeSummary(reports) {
  const { reports: entries, totals } = summarizedReports(reports, false);
  console.log(ANALYZE_HEADING);
  for (const entry of entries) printSummaryEntry(entry);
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
    for (const { severity, message } of item.findings ?? []) console.log(`  ${severity.toUpperCase()}: ${message}`);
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

async function localAnalysisReport(args, failOn) {
  const projectFile = args.project ? path.resolve(args.project) : null;
  const cfg = {
    ...standaloneAnalysisSource(args.source),
    configDir: projectFile ? path.dirname(projectFile) : process.cwd(),
    mirageConfig: { project: projectFile },
  };
  return analyzedSite('local-project', cfg, failOn, analysisBudget(args), args);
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
  analysisBudget(args);
  assertPathOptions(args, { project: 'file' }, 'invalid_argument');
  const local = (args.source || args.project) && !args.config && !args.site && !args.all;
  const reports = local ? [await localAnalysisReport(args, failOn)] : await catalogueAnalysisReports(args, failOn);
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
