#!/usr/bin/env node
// paqvilo mirage compare-profiles: what each deployment profile gives for every key that a profile or the export sets, and
// where the profiles drift apart. Reads local files only and changes nothing.
import { reportResult } from '../lense/cli-contract.mjs';
import { plural } from '../lense/findings.mjs';
import { printable } from '../lense/printable.mjs';
import { startedAsProgram } from './cli-output.mjs';
import { nameChoices } from './lib/close-matches.mjs';
import { expectedBranchText } from './lib/expected-branches.mjs';
import { runtimeCommand } from './runtime-command.mjs';
import { assertToolPaths } from './tool-options.mjs';

export const listed = (value) => [
  ...new Set(
    value
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean),
  ),
];

export function configuredIds(config, ids, option) {
  if (!ids.length)
    throw Object.assign(new Error(`--${option} names no profile. Check the script or variable that passes it.`), {
      code: 'invalid_argument',
    });
  const known = Object.keys(config.profiles);
  const unknown = ids.find((id) => !known.includes(id));
  if (unknown !== undefined)
    throw Object.assign(
      new Error(
        `Unknown deployment profile '${unknown}' in --${option}. ${nameChoices(unknown, known, 'deployment profiles')}`,
      ),
      { code: 'invalid_argument' },
    );
  return ids;
}

/** The two profiles of --suggest FROM=TO. */
function suggestionPair(config, value) {
  const pair = value.split('=').map((id) => id.trim());
  if (pair.length !== 2 || pair.some((id) => !id) || pair[0] === pair[1])
    throw new Error('--suggest takes two different profiles, such as dev=test.');
  return configuredIds(config, pair, 'suggest');
}

/** The profiles, the export and the Solutions that the options select, as a runtime would read them. */
export async function selection(values) {
  const { selectionLabel, toolSelection } = await import('./lib/tool-selection.mjs');
  const { configuredFacts } = await import('./lib/platform-facts.mjs');
  const { runtimeOptions } = await import('./lib/config-keys.mjs');
  const { plainNamesOf } = await import('./lib/harmless-values.mjs');
  const selected = await toolSelection(values);
  const {
    cfg,
    project,
    selected: portal,
    sourceDir,
    solutionRoots,
    solutionOrder,
    profileConfig,
    corrections,
  } = selected;
  return {
    cfg,
    corrections,
    label: selectionLabel(selected),
    config: profileConfig,
    // The names of variables and settings that a person marked as no secret.
    plainValues: plainNamesOf(cfg?.mirageConfig, project),
    inputs: {
      sourceDir,
      facts: configuredFacts({ portal, catalogue: cfg?.mirageConfig }),
      solutionRoots,
      solutionOrder,
      analysisLimits: project?.analysisLimits ?? cfg?.mirageConfig.analysisLimits,
      corrections,
      ...startSettings(runtimeOptions({ project, portal, catalogue: cfg?.mirageConfig })),
    },
  };
}

/** The variable values of a start, and where its plug-in code lies, which a variable without a value is searched in. */
const startSettings = ({ environmentVariables, pluginAssemblyBuilds, pluginAssemblySources }) => ({
  environmentVariables,
  pluginAssemblyBuilds,
  pluginAssemblySources,
});

async function checkOptions(values) {
  const { assertToolSelection } = await import('./lib/tool-selection.mjs');
  assertToolSelection(values);
  if (values.suggest && (values.profiles || values.exported))
    throw new Error('--suggest compares its two profiles only, so it takes no --profiles and no --exported.');
}

function rowNote(row, { correctedText }) {
  if (row.intended) return '(intended)';
  const open = row.meantToDiffer && !row.handled ? `intended, but missing in ${row.lacking.join(', ')}` : '';
  const text = [open, correctedText(row)].filter(Boolean).join('; ');
  return text ? `(${text})` : '';
}

function tableLines(rows, library) {
  const { cellText, rowTitle } = library;
  const lines = rows.map((row) => [
    rowTitle(row),
    `export ${cellText(row.export)}`,
    ...Object.entries(row.profiles).map(([id, cell]) =>
      cell.from === 'export' && cell.state !== 'missing' ? `${id} (export)` : `${id} ${cellText(cell)}`,
    ),
    rowNote(row, library),
  ]);
  const widths = lines.reduce((widest, cells) => cells.map((cell, i) => Math.max(cell.length, widest[i] ?? 0)), []);
  return lines.map((cells) => printable(cells.map((cell, i) => cell.padEnd(widths[i])).join('  ')).trimEnd());
}

function profileLine({ id, extends: ancestors, expectedBranch, error }) {
  const parent = ancestors ? ` extends ${ancestors[0]}` : '';
  const branch = expectedBranch ? ` (sources: ${expectedBranchText(expectedBranch)})` : '';
  return `  ${id}${parent}${branch}${error ? ': not compared: ' + error : ''}`;
}

// The table, or the list of the profiles, says the same.
const SHOWN_ELSEWHERE = new Set(['PROFILE_VALUES_DIFFER', 'PROFILE_VARIABLE_MISSING', 'PROFILE_NOT_COMPARED']);

function textReport(label, comparison, library) {
  const { profiles, nothingCompared, disabledSections, rows, findings, counts } = comparison;
  const table = tableLines(
    rows.filter(({ result }) => result === 'differs'),
    library,
  );
  const others = findings.filter(({ code }) => !SHOWN_ELSEWHERE.has(code));
  const corrected = counts.corrected ? `, ${counts.corrected} corrected locally` : '';
  return [
    `Deployment profiles of ${label}`,
    ...profiles.map(profileLine),
    ...disabledSections.map((section) => `  ${section}: not compared: deploymentProfiles.enabled switches it off`),
    '',
    ...(table.length ? [...table, ''] : []),
    ...others.map(({ severity, code, message }) => `${severity.toUpperCase()} [${code}] ${message}`),
    ...(others.length ? [''] : []),
    nothingCompared
      ? 'Nothing compared: a comparison needs two profiles and a section that is switched on.'
      : `${plural(counts.keys, 'key')}: ${counts.equal} equal, ${plural(counts.unexplained, 'unexplained difference')}, ${counts.intended} intended${corrected}.`,
    ...(table.length ? ['A, B, C: values that are not printed. Equal letters in a line are equal values.'] : []),
  ].map((line) => printable(line));
}

async function run({ values }, print) {
  await checkOptions(values);
  assertToolPaths('compare-profiles', values);
  const { label, config, inputs } = await selection(values);
  const pair = values.suggest === undefined ? null : suggestionPair(config, values.suggest);
  const ids = values.profiles === undefined ? undefined : configuredIds(config, listed(values.profiles), 'profiles');
  if (!values.exported && !Object.keys(config.profiles).length)
    throw new Error(`${label} configures no deployment profiles. --exported compares the profile files of the export.`);
  const library = await import('./lib/profile-comparison.mjs');
  const comparison = await library.compareDeploymentProfiles(config, inputs, {
    ids: pair ?? ids,
    exported: values.exported,
    undefinedIn: true,
  });
  const failed = comparison.profiles.filter(({ compared }) => !compared);
  if (pair) {
    if (failed.length) throw new Error(failed.map(({ error }) => error).join(' '));
    const [{ suggestedCorrections }, { installedSchemaComment }] = await Promise.all([
      import('./lib/profile-suggestions.mjs'),
      import('../lense/config-schema-comment.mjs'),
    ]);
    // The output is saved from the folder that the command runs in.
    const schemaComment = installedSchemaComment('corrections', process.cwd());
    const suggestion = suggestedCorrections(comparison, ...pair, { schemaComment });
    print(
      values.json
        ? JSON.stringify(reportResult({ command: 'compare-profiles', suggestion }), null, 2)
        : suggestion.trimEnd(),
    );
    return 0;
  }
  const ok = !failed.length && !comparison.counts.errors;
  if (values.json)
    print(
      JSON.stringify(
        reportResult({ command: 'compare-profiles', label, ...library.comparisonReport(comparison) }, ok),
        null,
        2,
      ),
    );
  else for (const line of textReport(label, comparison, library)) print(line);
  return ok ? 0 : 1;
}

/** Runs `paqvilo mirage compare-profiles` with these arguments and resolves to its exit code. */
const runCompareProfilesCommand = (args, streams) =>
  runtimeCommand('compare-profiles', run, args, { ...streams, allowPositionals: false, ownCode: true });

if (startedAsProgram(import.meta.url)) process.exitCode = await runCompareProfilesCommand(process.argv.slice(2));
