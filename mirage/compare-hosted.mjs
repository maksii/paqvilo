#!/usr/bin/env node
// paqvilo mirage compare-hosted: where a deployment profile and the capture of its hosted environment differ, a draft of
// the corrections that would close the gap locally, and a report for the owner of the profile. It reads local files only
// and writes nothing but the files of --draft and --report.
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseFailOnRuleOptions } from '../lense/analysis/limits.mjs';
import { reportResult } from '../lense/cli-contract.mjs';
import { atLeast, plural } from '../lense/findings.mjs';
import { printable } from '../lense/printable.mjs';
import { startedAsProgram } from './cli-output.mjs';
import { configuredIds, listed, selection } from './compare-profiles.mjs';
import { nameChoices } from './lib/close-matches.mjs';
import { outcomeLines } from './lib/correction-outcomes.mjs';
import { runtimeCommand } from './runtime-command.mjs';
import { assertToolPaths } from './tool-options.mjs';

const SEVERITIES = ['none', 'error', 'warning', 'hint'];
const invalid = (message) => Object.assign(new Error(message), { code: 'invalid_argument' });

/** The codes that a finding of compare-hosted can have (mirage/docs/hosted-comparison.md). */
export const COMPARISON_CODES = [
  'HOSTED_VALUE_DIFFERS',
  'HOSTED_VALUE_MISSING',
  'HOSTED_VALUE_ONLY_HOSTED',
  'HOSTED_STATE_DIFFERS',
  'HOSTED_RECORD_MISSING',
  'HOSTED_RECORD_ONLY_HOSTED',
  'HOSTED_RECORD_TWICE',
  'HOSTED_CORRECTION_CONTRADICTED',
  'HOSTED_VALUE_NOT_SHOWN',
  'HOSTED_WHITESPACE_DIFFERS',
  'HOSTED_VALUE_NOT_READABLE',
  'HOSTED_CAPTURE_STALE',
  'HOSTED_CAPTURE_MISSING',
  'HOSTED_ENVIRONMENT_MISSING',
  'HOSTED_PROFILE_NOT_READ',
];

/** The codes of --fail-on-rule. One that no finding can have is refused, because a gate on it would always pass. */
function failingCodes(values, known) {
  const codes = parseFailOnRuleOptions(values) ?? [];
  const unknown = codes.find((code) => !known.includes(code));
  if (unknown !== undefined)
    throw invalid(`--fail-on-rule ${unknown} is no finding of this command. ${nameChoices(unknown, known, 'codes')}`);
  return codes;
}

/**
 * Refuses a wrong value of an option that compare-hosted and compare-data share; `draft` names a corrections file, and
 * `codes` are those that --fail-on-rule can name. Answers the ones that it does name.
 */
export function checkComparisonOptions(values, draft, { option = 'draft', codes = COMPARISON_CODES } = {}) {
  const { 'fail-on': failOn, 'max-age': maxAge, report } = values;
  if (failOn !== undefined && !SEVERITIES.includes(failOn))
    throw invalid(`--fail-on must be ${SEVERITIES.join(', ')}.`);
  if (maxAge !== undefined && !(/^\d{1,4}$/.test(maxAge) && Number(maxAge) > 0))
    throw invalid('--max-age must be a whole number of days from 1.');
  if (draft !== undefined && !/\.ya?ml$/i.test(draft)) throw invalid(`--${option} must name a .yml or .yaml file.`);
  if (report !== undefined && !/\.(?:md|json)$/i.test(report)) throw invalid('--report must name a .md or .json file.');
  return failingCodes(values['fail-on-rule'], codes);
}

/** The profiles and environments that the options name, else every pair of the site. */
export function chosenTargets(values, { cfg, config }, { environmentProfile, hostedTargets }) {
  const { environments } = cfg.site;
  const ids = values.profiles === undefined ? null : configuredIds(config, listed(values.profiles), 'profiles');
  if (values.env === undefined) {
    const all = hostedTargets(config, environments);
    return ids ? all.filter(({ profile }) => ids.includes(profile)) : all;
  }
  const environment = cfg.envName;
  if (ids) return ids.map((profile) => ({ profile, environment }));
  const profile = environmentProfile(config, environment, environments[environment]);
  if (profile === undefined)
    throw invalid(`The environment ${environment} has no deployment profile. Name one with --profiles.`);
  return [{ profile, environment }];
}

/**
 * Refuses an output in a source folder or over an input: a capture of the site, a profile, a corrections file in use, or
 * one of `others`.
 */
export async function assertOutput(file, { cfg, config, corrections, inputs }, others = []) {
  const [{ assertKeepsInputs, assertReportOutput }, { assertProjectOutput }, { captureFiles }, { siteInputFiles }] =
    await Promise.all([
      import('./lib/report-output.mjs'),
      import('./lib/project-output.mjs'),
      import('./lib/hosted-capture-store.mjs'),
      import('./lib/site-input-files.mjs'),
    ]);
  await assertKeepsInputs(file, [
    ...(await siteInputFiles({ configFile: cfg.configFile, deploymentProfiles: config, corrections })),
    ...captureFiles(cfg.stateDir, cfg.siteName, [...Object.keys(cfg.site.environments), cfg.envName]),
    ...others,
  ]);
  await assertReportOutput(file, {
    sourceRoots: [inputs.sourceDir, ...(inputs.solutionRoots ?? [])].filter(Boolean),
  });
  assertProjectOutput(file);
}

/** Writes the prepared files, each `{ file, text }`; one whose text is null stays as it is. */
export async function writeAll(outputs) {
  for (const { file, text } of outputs) {
    if (text === null) continue;
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
  }
}

/** A prepared file as the report of the command names it. */
export const withoutText = ({ text: _text, ...output }) => output;

/** The draft for the compared profiles with its `text`, and what it holds; a capture that is too old gives none. */
export async function preparedDraft(file, results, { cfg, config }) {
  const stale = results.find(({ capture }) => capture?.stale);
  if (stale)
    throw Object.assign(
      new Error(
        `No draft: the capture of ${stale.environment} is ${stale.capture.age}. Take a new one, or raise --max-age.`,
      ),
      { code: 'stale_capture' },
    );
  const [{ hostedDraft }, { captureName }, { installedSchemaComment }] = await Promise.all([
    import('./lib/hosted-draft.mjs'),
    import('./lib/hosted-comparison.mjs'),
    import('../lense/config-schema-comment.mjs'),
  ]);
  const existing = await fs.readFile(file, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  const draft = hostedDraft(results, {
    existing,
    profileConfig: config,
    schemaComment: installedSchemaComment('corrections', path.dirname(path.resolve(file))),
    evidenceOf: ({ capture }) => captureName(capture.file, cfg.stateDir),
  });
  return { file, ...draft };
}

async function preparedReport(file, results, { cfg, config, inputs }) {
  const { ownerReport, ownerReportText } = await import('./lib/hosted-owner-report.mjs');
  const roots = [inputs.sourceDir, path.dirname(cfg.stateDir)].filter(Boolean);
  const report = ownerReport(results, { profileConfig: config, roots, site: cfg.siteName });
  return {
    file,
    items: report.profiles.reduce((sum, { items }) => sum + items.length, 0),
    text: /\.json$/i.test(file) ? JSON.stringify(reportResult(report), null, 2) + '\n' : ownerReportText(report),
  };
}

const changedLines = ({ lines, omitted }) => [
  ...lines.map((line) => `      ${line}`),
  ...(omitted ? [`      … ${omitted} more lines`] : []),
];

export function resultLines(result, library) {
  const { profile, environment, compared, capture, rows, counts, findings, undefinedVariables, corrections } = result;
  const local = library.localName(profile);
  const lines = [`${local} and ${environment ?? 'no environment'}`];
  if (capture)
    lines.push(
      `  hosted values captured ${capture.capturedAt} (${capture.age}) from ${capture.organisation}, ${capture.dataModel} data model`,
    );
  if (!compared) return [...lines, ...findings.map(({ code, message }) => `  NOT COMPARED [${code}] ${message}`)];
  const stale = findings.find(({ code }) => code === 'HOSTED_CAPTURE_STALE');
  if (stale) lines.push(`  STALE [${stale.code}] ${stale.message}`);
  const words = { differs: 'differs', 'local-only': 'only here', 'hosted-only': 'only hosted' };
  for (const row of rows.filter(library.isDifference)) {
    lines.push(`  ${words[row.result].padEnd(11)}  ${library.rowTitle(row)}: ${library.hostedRowText(row, local)}`);
    if (row.difference) lines.push(...changedLines(row.difference));
  }
  for (const { message } of findings.filter(({ code }) => code === 'HOSTED_VALUE_NOT_READABLE'))
    lines.push(`  not readable ${message}`);
  if (undefinedVariables.length)
    lines.push(
      `  no value here: ${undefinedVariables.join(', ')}. ENVIRONMENT_VARIABLE_UNDEFINED of paqvilo mirage compare-profiles says what reads them.`,
    );
  lines.push(
    `  ${counts.compared} compared: ${counts.equal} equal, ${counts.differs} different, ${counts.localOnly} only here, ${counts.hostedOnly} only hosted; ${counts.corrected} corrected locally; ${counts.notReadable} not readable.`,
    ...outcomeLines(corrections),
  );
  return lines;
}

export function draftLines({ file, added, kept, changed, resolved, left, access, alsoFor }) {
  const secrets = left.filter(({ secret }) => secret);
  const unclassified = left.filter((item) => item.unclassified);
  return [
    '',
    `Draft ${file}: ${plural(added.length, 'new entry').replace('entrys', 'entries')}, ${kept.length} kept as they are.`,
    ...(access.length
      ? [
          'These change who may read or write. Decide about each one:',
          ...access.map(({ id, name }) => `  ${name} (${id})`),
        ]
      : []),
    ...(alsoFor.length
      ? [
          'These also apply to profiles that extend the compared one, which were not compared for them:',
          ...alsoFor.map(({ id, name, profiles }) => `  ${name} (${id}): ${profiles.join(', ')}`),
        ]
      : []),
    ...(changed.length
      ? [
          `Kept, but this run would write another change, as the entry was edited or a value changed since: ${changed.join(', ')}. Compare them, or delete one and draft again.`,
        ]
      : []),
    ...(secrets.length
      ? ['Secrets that differ. Fill them in from your own vault:', ...secrets.map(({ name }) => `  ${name}`)]
      : []),
    ...(unclassified.length
      ? [
          'Values that differ and stay hidden, because their use could not be classified. Supply them yourself, or name those that are no secret in mirage.plainValues and capture again:',
          ...unclassified.map(({ name }) => `  ${name}`),
        ]
      : []),
    ...left.filter((item) => !item.secret && !item.unclassified).map(({ name, why }) => `Left out: ${name} (${why}).`),
    ...(resolved.length ? [`No longer different, so delete them: ${resolved.join(', ')}.`] : []),
    'Nothing applies the draft. Review it, then name it in mirage.corrections and run paqvilo mirage corrections.',
  ];
}

/** Writes the files that --draft and --report ask for once both are prepared; an error when no profile could be compared. */
async function writeOutputs(values, results, selected) {
  if (values.draft === undefined && values.report === undefined) return {};
  const compared = results.filter((result) => result.compared);
  if (!compared.length)
    throw new Error(`Nothing to write: ${results.map(({ findings }) => findings[0]?.message).join(' ')}`);
  const draft = values.draft && (await preparedDraft(path.resolve(values.draft), compared, selected));
  const report = values.report && (await preparedReport(path.resolve(values.report), compared, selected));
  await writeAll([draft, report].filter(Boolean));
  return { ...(draft && { draft: withoutText(draft) }), ...(report && { report: withoutText(report) }) };
}

function severityOutcome(severity, findings, isCompared) {
  if (severity === undefined) return { ok: isCompared && !atLeast(findings, 'error').length };
  if (severity === 'none') return { ok: true, failOn: { severity, findings: 0 } };
  const failOn = { severity, findings: atLeast(findings, severity).length };
  return { ok: isCompared && !failOn.findings, failOn };
}

/**
 * Whether the command succeeds, and what --fail-on and --fail-on-rule found, as the report has it. Both also fail when
 * nothing was compared, as nobody looked for their findings; only --fail-on none alone does not.
 */
export function outcome(severity, codes, results) {
  const findings = results.flatMap((result) => result.findings);
  const isCompared = results.some(({ compared, counts }) => compared && !(counts?.notReadable && !counts.compared));
  const { ok, ...gates } = severityOutcome(severity, findings, isCompared);
  if (!codes.length) return { ok, gates };
  const failOnRules = Object.fromEntries(
    codes.map((code) => [code, findings.filter((finding) => finding.code === code).length]),
  );
  const isClean = Object.values(failOnRules).every((number) => number === 0);
  return { ok: ok && isCompared && isClean, gates: { ...gates, failOnRules } };
}

/** What the text output says of --fail-on and --fail-on-rule. */
export const gateLines = ({ failOn, failOnRules }) => [
  ...(failOn ? [`Findings of severity ${failOn.severity} or higher (--fail-on): ${failOn.findings}.`] : []),
  ...(failOnRules
    ? [
        `Findings with a code of --fail-on-rule: ${Object.entries(failOnRules)
          .map(([code, number]) => `${code} ${number}`)
          .join(', ')}.`,
      ]
    : []),
];

function reportLines(site, results, { draft, report, ...gates }, library) {
  return [
    `Deployment profiles of ${site} and the hosted site`,
    ...results.flatMap((result) => ['', ...resultLines(result, library)]),
    ...(draft ? draftLines(draft) : []),
    ...(report ? [`Report for the owner of the profiles: ${report.file} (${plural(report.items, 'item')}).`] : []),
    ...gateLines(gates),
  ];
}

async function run({ values }, print) {
  const codes = checkComparisonOptions(values, values.draft);
  assertToolPaths('compare-hosted', values);
  const selected = await selection(values);
  const { cfg, config, corrections, inputs, plainValues } = selected;
  const library = await import('./lib/hosted-comparison.mjs');
  const targets = chosenTargets(values, selected, library);
  for (const file of [values.draft, values.report].filter((name) => name !== undefined))
    await assertOutput(path.resolve(file), selected);
  const results = await library.compareHosted(
    { cfg, profileConfig: config, inputs, corrections, plainValues, targets },
    {
      maxAge: Number(values['max-age'] ?? library.DEFAULT_MAX_AGE),
      strict: values.env !== undefined || values.profiles !== undefined,
      undefinedIn: true,
    },
  );
  const outputs = await writeOutputs(values, results, selected);
  const { ok, gates } = outcome(values['fail-on'], codes, results);
  if (values.json) {
    const comparisons = library.hostedReport(results);
    const result = {
      command: 'compare-hosted',
      site: cfg.siteName,
      comparisons,
      ...outputs,
      ...gates,
    };
    print(JSON.stringify(reportResult(result, ok), null, 2));
  } else
    for (const line of reportLines(cfg.siteName, results, { ...outputs, ...gates }, library)) print(printable(line));
  return ok ? 0 : 1;
}

if (startedAsProgram(import.meta.url))
  process.exitCode = await runtimeCommand('compare-hosted', run, process.argv.slice(2), {
    allowPositionals: false,
    ownCode: true,
  });
