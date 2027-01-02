#!/usr/bin/env node
// paqvilo mirage compare-data: where the datasets of the setting hostedData and the captured rows of the hosted environment
// differ. It reads local files only, and writes nothing but the files of --draft, --draft-corrections and --report.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { reportResult } from '../lense/cli-contract.mjs';
import { plural } from '../lense/findings.mjs';
import { printable } from '../lense/printable.mjs';
import { startedAsProgram } from './cli-output.mjs';
import {
  COMPARISON_CODES,
  assertOutput,
  checkComparisonOptions,
  chosenTargets,
  draftLines,
  gateLines,
  outcome,
  preparedDraft,
  resultLines,
  withoutText,
  writeAll,
} from './compare-hosted.mjs';
import { selection } from './compare-profiles.mjs';
import { RECORD_KINDS } from './lib/startup-profiles.mjs';
import { runtimeCommand } from './runtime-command.mjs';
import { assertToolPaths } from './tool-options.mjs';

// The codes that a finding can have: those of the portal records, and its own (mirage/docs/hosted-data.md).
const DATA_CODES = [
  ...COMPARISON_CODES,
  'HOSTED_VALUE_WITHHELD',
  'DATASET_ROW_COLLISION',
  'DATASET_COLUMNS_LOST',
  'DATASET_ROWS_NOT_CHECKED',
];

const refused = (code, message) => Object.assign(new Error(message), { code });

/** `rows` with the new records among `all` that they need, and those that these need: what a draft of them has to create. */
function withNeeded(rows, all) {
  const created = new Map(all.filter(({ plan }) => plan).map((row) => [row.recordId, row]));
  const needed = new Set(rows);
  for (const { plan, links, roles } of needed)
    for (const id of [...(plan?.needs ?? []), ...(links?.missing ?? []), ...(roles?.areNew ? roles.members : [])])
      if (created.has(id)) needed.add(created.get(id));
  return [...needed];
}

/** The comparison of the declared portal records, from the capture of capture-configuration; null when none is declared. */
async function comparedRecords(selected, hostedData, { maxAge, selectsRecord }) {
  const kinds = RECORD_KINDS.filter((kind) => Object.values(hostedData).some(({ records }) => records[kind]));
  if (!kinds.length) return null;
  const library = await import('./lib/hosted-comparison.mjs');
  const { cfg, config, corrections, inputs, plainValues } = selected;
  const targets = chosenTargets({ env: cfg.envName }, selected, library);
  const [result] = await library.compareHosted(
    { cfg, profileConfig: config, inputs, corrections, plainValues, targets },
    { maxAge, strict: true },
  );
  if (!result.compared) return { library, result };
  const rows = result.rows.filter((row) => selectsRecord(hostedData, row));
  const names = new Set(rows.map((row) => `${row.kind}\0${row.key}`));
  const outcomes = result.corrections.filter(({ target, record }) =>
    selectsRecord(hostedData, { kind: target.table, key: record?.name ?? target.record }),
  );
  const ids = new Set(outcomes.map(({ id }) => id));
  // A finding about a record, and those about the capture and about a kind that could not be read.
  const findings = result.findings.filter(
    ({ kind, key }) =>
      names.has(`${kind}\0${key}`) ||
      kind === 'environment' ||
      (kind === 'correction' && ids.has(key)) ||
      (kind === key && kinds.includes(kind)),
  );
  const counts = library.rowCounts(rows);
  return {
    library,
    result: { ...result, rows, corrections: outcomes, counts, findings, undefinedVariables: [] },
    drafted: { ...result, rows: withNeeded(rows, result.rows) },
    isRead: counts.compared > 0 || kinds.some((kind) => result.completeKinds.includes(kind)),
  };
}

/** The ID of the website that the export states, or empty text. */
async function exportedWebsite({ inputs: { sourceDir, facts } }) {
  if (!sourceDir) return null;
  const [{ importPortal }, { portalWebsiteId }] = await Promise.all([
    import('./lib/importer.mjs'),
    import('./lib/dataset-permissions.mjs'),
  ]);
  return portalWebsiteId(await importPortal(sourceDir, facts));
}

/**
 * The starts of the site, without and with each startup profile, as `{ preset, datasets }`. The catalogue is read again,
 * because a draft can have written the first file of a dataset.
 */
async function siteStarts(values) {
  const [{ toolSelection }, { configuredRuntimeOptions }] = await Promise.all([
    import('./lib/tool-selection.mjs'),
    import('./lib/configured-runtime.mjs'),
  ]);
  const selected = await toolSelection(values);
  const options = configuredRuntimeOptions(selected, {}, { configuredPreset: true });
  const named = (preset) => (preset && preset !== 'empty-local' ? preset : null);
  const starts = [
    { preset: named(options.preset), datasets: options.startupProfile?.datasets ?? [] },
    ...Object.values(selected.cfg.mirageConfig.profiles ?? {}).map((profile) => ({
      preset: named(profile.preset ?? options.preset),
      datasets: profile.datasets ?? [],
    })),
  ];
  return { options, starts };
}

/**
 * What the dataset files share with the presets and the other datasets of a start. A project whose packs cannot be loaded
 * or cannot make their rows is told so: the comparison itself needs none of them.
 */
async function sharedRows(values, { mirageConfig: { hostedData } }) {
  if (!Object.values(hostedData).some(({ file }) => file && existsSync(file))) return [];
  const { options, starts } = await siteStarts(values);
  const [{ collisionFindings }, { canHide, generatedLostColumns }, { checkConfiguration }, { runWithPackRegistries }] =
    await Promise.all([
      import('./lib/dataset-collisions.mjs'),
      import('./lib/dataset-lost-columns.mjs'),
      import('./lib/preflight.mjs'),
      import('./lib/extensions.mjs'),
    ]);
  if (!starts.some(({ preset, datasets }) => preset || canHide(datasets))) return [];
  const findings = [];
  try {
    const { presets: library, packs, portal, sources } = await checkConfiguration(options);
    const libraries = [library()];
    findings.push(...starts.flatMap((start) => collisionFindings({ libraries, ...start })));
    const loaded = { libraries, packs, portal, metadata: sources.solutionData };
    await runWithPackRegistries(packs.registries, async () => {
      for (const start of starts) findings.push(...(await generatedLostColumns({ ...loaded, ...start })));
    });
  } catch (error) {
    findings.push({
      severity: 'info',
      code: 'DATASET_ROWS_NOT_CHECKED',
      message: `Whether a preset or another dataset supplies the same rows is not known: ${error.message}`,
    });
  }
  return [...new Map(findings.map((finding) => [finding.message, finding])).values()];
}

async function preparedReport(file, compared, selected, library) {
  const { ownerReport, ownerReportText } = await import('./lib/hosted-owner-report.mjs');
  const { cfg, config, inputs } = selected;
  const root = path.dirname(cfg.stateDir);
  const relative = (name) => path.relative(root, name).replaceAll('\\', '/');
  const { records } = compared;
  const given = { profileConfig: config, roots: [inputs.sourceDir, root].filter(Boolean), site: cfg.siteName };
  const report = {
    site: cfg.siteName,
    profiles: [
      ...(compared.capture ? library.reportEntries(compared, { environment: cfg.envName, relative }) : []),
      ...(records?.result.compared ? ownerReport([records.result], given).profiles : []),
    ],
  };
  const title = `Data of ${cfg.siteName} that differs from the hosted environment`;
  const text = /\.json$/i.test(file)
    ? JSON.stringify(reportResult(report), null, 2) + '\n'
    : ownerReportText(report, { title, owner: 'the data' });
  return { file, items: report.profiles.reduce((sum, { items }) => sum + items.length, 0), text };
}

/** Writes what the options ask for. Every file is checked and prepared before the first one is written. */
async function writeOutputs(values, compared, selected, library) {
  const { cfg } = selected;
  const { 'draft-corrections': corrections, report } = values;
  const hostedData = cfg.mirageConfig.hostedData;
  const datasetFiles = Object.values(hostedData).map(({ file }) => file);
  for (const file of [corrections, report].filter((name) => name !== undefined))
    await assertOutput(path.resolve(file), selected, datasetFiles);
  if (values.draft && !compared.capture)
    throw refused('nothing_compared', `No draft: ${compared.findings[0]?.message ?? 'hostedData declares no table.'}`);
  if (corrections !== undefined && !compared.records?.result.compared)
    throw refused(
      'nothing_compared',
      `No draft of corrections: ${compared.records?.result.findings[0]?.message ?? 'hostedData declares no records.'}`,
    );
  const place = { hostedData, site: cfg.siteName, environment: cfg.envName };
  const checkOutput = (file) => assertOutput(file, selected);
  const prepared = {};
  if (values.draft) prepared.draft = await library.draftDatasets(place, compared, { checkOutput });
  if (corrections !== undefined)
    prepared.corrections = await preparedDraft(path.resolve(corrections), [compared.records.drafted], selected);
  if (report !== undefined) prepared.report = await preparedReport(path.resolve(report), compared, selected, library);
  const { draft, ...others } = prepared;
  await writeAll([...(draft ?? []), ...Object.values(others)]);
  return {
    ...(draft ? { draft: draft.map(withoutText) } : {}),
    ...Object.fromEntries(Object.entries(others).map(([name, output]) => [name, withoutText(output)])),
  };
}

function datasetLines({ dataset, file, written, captured, counts, rows, findings }, library) {
  const words = { differs: 'differs', 'local-only': 'only here', 'hosted-only': 'only hosted' };
  const unwritten = captured ? ' (not written yet: --draft writes it)' : ' (not written yet)';
  return [
    '',
    `Dataset ${dataset}: ${file}${written ? '' : unwritten}`,
    ...rows.map(
      (row) => `  ${words[row.result].padEnd(11)}  ${library.dataRowTitle(row)}: ${library.dataRowText(row)}`,
    ),
    ...findings
      .filter(({ code }) => ['HOSTED_VALUE_NOT_READABLE', 'HOSTED_VALUE_WITHHELD'].includes(code))
      .map(({ message }) => `  ${message}`),
    `  ${plural(counts.equal, 'value')} equal, ${counts.differs} different; rows: ${counts.localOnly} only here, ${counts.hostedOnly} only hosted.`,
  ];
}

/** What became of the file of a dataset. */
function draftedText({ file, written, exists, captured, notCompared }) {
  const missing = notCompared.length ? ` Not compared: ${notCompared.join(', ')}.` : '';
  if (written) return `Wrote ${file}. Review it before you start or commit.${missing}`;
  if (!exists) return `${file} is not written: nothing of it was captured.`;
  if (!missing) return `${file} is up to date.`;
  return captured ? `${file} is unchanged.${missing}` : `${file} stays as it is: nothing of it was captured.`;
}

const draftedLines = (drafts) => [
  '',
  ...drafts.flatMap((draft) => [
    draftedText(draft),
    ...draft.openLookups.map(
      ({ place, count }) =>
        `  ${place}: ${plural(count, 'row')} not in ${draft.dataset}. A start needs them from a preset or another dataset; else declare the table, or leave the column out.`,
    ),
  ]),
  'A state that has a dataset already keeps its rows: start once with --refresh-dataset ID to take the new ones.',
];

function reportLines(selected, compared, { draft, corrections, report, ...gates }, library) {
  const { cfg } = selected;
  const { capture, datasets, findings, records } = compared;
  const problems = findings.filter(({ severity }) => severity === 'error');
  const collisions = findings.filter(({ code }) => code.startsWith('DATASET_'));
  return [
    `Data of ${cfg.siteName} and the hosted environment ${cfg.envName}`,
    ...(capture ? [`  rows captured ${capture.capturedAt} (${capture.age}) from ${capture.organisation}`] : []),
    ...problems.map(({ code, message }) => `  [${code}] ${message}`),
    ...datasets.flatMap((dataset) => datasetLines(dataset, library)),
    ...(records ? ['', 'Portal records:', ...resultLines(records.result, records.library)] : []),
    ...(draft ? draftedLines(draft) : []),
    ...collisions.flatMap(({ code, message }) => ['', `[${code}] ${message}`]),
    ...(corrections ? draftLines(corrections) : []),
    ...(report ? [`Report for the owner of the data: ${report.file} (${plural(report.items, 'item')}).`] : []),
    ...gateLines(gates),
  ];
}

/** The comparison for --json. */
function jsonReport({ capture, datasets, findings, records }) {
  return {
    capture: capture && {
      capturedAt: capture.capturedAt,
      age: capture.age,
      stale: capture.stale,
      organisation: capture.organisation,
      file: capture.file,
    },
    datasets: datasets.map(({ findings: own, ...dataset }) => ({ ...dataset, findings: own.length })),
    findings,
    ...(records ? { records: records.library.hostedReport([records.result])[0] } : {}),
  };
}

async function run({ values }, print) {
  const codes = checkComparisonOptions(values, values['draft-corrections'], {
    option: 'draft-corrections',
    codes: DATA_CODES,
  });
  assertToolPaths('compare-data', values);
  const selected = await selection(values);
  const { cfg } = selected;
  const { hostedData } = cfg.mirageConfig;
  if (!Object.keys(hostedData ?? {}).length)
    throw refused('nothing_declared', `mirage.hostedData of ${cfg.siteName} declares nothing to compare.`);
  const library = await import('./lib/hosted-data-comparison.mjs');
  const maxAge = Number(values['max-age'] ?? 7);
  const place = {
    hostedData,
    stateDir: cfg.stateDir,
    site: cfg.siteName,
    environment: cfg.envName,
    portal: cfg.origin,
    websiteId: await exportedWebsite(selected),
  };
  const compared = library.compareData(place, { maxAge });
  compared.records = await comparedRecords(selected, hostedData, { maxAge, selectsRecord: library.selectsRecord });
  const outputs = await writeOutputs(values, compared, selected, library);
  // After a draft: what counts is the file that it wrote.
  compared.findings.push(...(await sharedRows(values, cfg)));
  const { datasets, findings, records } = compared;
  const parts = [{ compared: datasets.some(({ captured }) => captured), findings }];
  if (records) parts.push({ compared: Boolean(records.isRead), findings: records.result.findings });
  const { ok, gates } = outcome(values['fail-on'], codes, parts);
  if (values.json)
    print(
      JSON.stringify(
        reportResult(
          {
            command: 'compare-data',
            site: cfg.siteName,
            environment: cfg.envName,
            ...jsonReport(compared),
            ...outputs,
            ...gates,
          },
          ok,
        ),
        null,
        2,
      ),
    );
  else for (const line of reportLines(selected, compared, { ...outputs, ...gates }, library)) print(printable(line));
  return ok ? 0 : 1;
}

if (startedAsProgram(import.meta.url))
  process.exitCode = await runtimeCommand('compare-data', run, process.argv.slice(2), {
    allowPositionals: false,
    ownCode: true,
  });
