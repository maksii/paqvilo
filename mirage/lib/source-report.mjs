// The parts of the bootstrap report every runtime kind has (tables, plug-in assemblies and steps, local data sizes,
// findings) and the report of a standalone runtime, which has no portal sections. Building and printing stay separate.
import { evaluateConfiguredRoles } from './corrections-roles.mjs';
import fs from 'node:fs/promises';
import { NO_SOLUTIONS } from './capability-report.mjs';
import { initialOrganizationState } from './organization-bootstrap.mjs';
import {
  deploymentProfilesSummary,
  loadPortalProfile,
  resolveDeploymentProfiles,
  withCorrectedVariables,
} from './deployment-profiles.mjs';
import { correctionFindings, correctionsReport } from './corrections-report.mjs';
import { isPluginBuildFinding, pluginBuildFindings } from './plugin-readiness.mjs';
import {
  pluginStepRows,
  resolvedOperations,
  STEP_CODES,
  withStepsNotRun,
  withStepVerdicts,
} from './plugin-step-report.mjs';
import { observedConfig, observedForProfile } from './project-settings.mjs';
import { loadOrganizationSources } from './solution-runtime-source.mjs';
import { tableFields } from './solution-fields.mjs';
import { StateStorage } from './state-storage.mjs';
import { tableSizes } from './table-sizes.mjs';
import { withSeverity } from './runtime-diagnostics.mjs';
import { findingSummary, sortFindings, summaryLines } from '../../lense/findings.mjs';
import { printable } from '../../lense/printable.mjs';

const TEXT_SIZES = 10;
const TEXT_TABLES = 40;
// The phases of a report in its text, in the order they run.
const PHASE_NAMES = {
  configurationMs: 'configuration',
  portalMs: 'portal',
  solutionsMs: 'solutions',
  modelMs: 'model',
  pluginsMs: 'steps',
  tableSizesMs: 'table sizes',
  reportMs: 'report',
  totalMs: 'total',
};

export const countBy = (items, key) =>
  items.reduce((counts, item) => {
    const value = typeof key === 'function' ? key(item) : item[key];
    counts[value] = (counts[value] ?? 0) + 1;
    return counts;
  }, {});
export const sortObject = (object) =>
  Object.fromEntries(Object.entries(object).sort(([a], [b]) => (a < b ? -1 : Number(a > b))));
export const pairs = (object) =>
  Object.entries(object)
    .map(([key, value]) => `${key} ${value}`)
    .join(', ');

export function reportTables(schema, { reasons = new Map(), allFields = false, lcid } = {}) {
  return Object.values(schema.tables)
    .sort((a, b) => (a.logicalName < b.logicalName ? -1 : 1))
    .map((table) => ({
      logicalName: table.logicalName,
      entitySet: table.entitySet,
      entitySetSource: table.entitySetSource,
      primaryIdAttribute: table.primaryIdAttribute,
      primaryIdSource: table.primaryIdSource,
      primaryNameAttribute: table.primaryNameAttribute ?? null,
      primaryNameSource: table.primaryNameSource ?? null,
      schemaComplete: table.schemaComplete,
      completeness: table.completeness,
      intersect: Boolean(table.isIntersect),
      attributes: Object.keys(table.attributes).length,
      layers: table.layers.map((layer) => ({
        solution: layer.solution,
        file: layer.file,
        fullDefinition: layer.fullDefinition,
        attributes: layer.attributes,
      })),
      origin: table.origin,
      portalUse: [...(reasons.get(table.logicalName) ?? [])].sort(/* NOSONAR: preserve default string coercion */),
      ...(allFields || reasons.has(table.logicalName)
        ? { fields: tableFields(schema, table.logicalName, { lcid }) }
        : {}),
    }));
}

const contentKey = (value) =>
  JSON.stringify(value, (_key, item) =>
    item && typeof item === 'object' && !Array.isArray(item) ? sortObject(item) : item,
  );

/**
 * Findings of the origins, each with its `origin` and severity, in the order every report uses; a later origin repeating a
 * finding word for word adds none.
 */
export function originDiagnostics(origins) {
  const seen = new Set();
  const result = [];
  for (const [origin, diagnostics] of Object.entries(origins)) {
    const own = diagnostics.map((item) => [contentKey(item), item]).filter(([key]) => !seen.has(key));
    for (const [key, item] of own) {
      seen.add(key);
      result.push(withSeverity({ ...item, origin }));
    }
  }
  return sortFindings(result);
}

/**
 * How long each phase of a report took. `end(phase)` charges everything since the last call to that phase, so no work is
 * left out and the phases add up to `totalMs`.
 */
export function reportPhases() {
  const phases = {};
  const started = performance.now();
  let last = started;
  return {
    end(phase) {
      const now = performance.now();
      phases[phase] = (phases[phase] ?? 0) + now - last;
      last = now;
    },
    timings: () =>
      Object.fromEntries(
        Object.entries({ ...phases, totalMs: last - started }).map(([phase, duration]) => [
          phase,
          Math.round(duration),
        ]),
      ),
  };
}

/** The text of the timings: every phase that `--timings` asked for. */
export const timingsLine = ({ cache, ...timings }) =>
  `Timings: ${Object.entries(PHASE_NAMES)
    .filter(([phase]) => timings[phase] !== undefined)
    .map(([phase, name]) => {
      const files = phase === 'solutionsMs' && cache ? ` (cache hits ${cache.hits}, misses ${cache.misses})` : '';
      return `${name} ${timings[phase]} ms${files}`;
    })
    .join(', ')}`;

/** The registered assemblies and steps, with the step verdicts a runtime of this configuration reaches. */
export async function reportPlugins(inputs, { sources, portal = null }) {
  const { plugins, diagnostics } = sources.metadata;
  const resolved = await resolvedOperations({
    ...inputs.host,
    sources,
    portal,
    runtime: inputs.runtime,
    environmentVariables: inputs.environmentVariables,
  });
  const { operations } = resolved;
  // One finding for a missing builds folder replaces the importer's finding for each of its files.
  const builds = pluginBuildFindings(plugins, inputs.pluginAssemblyBuilds);
  const others = resolved.sourceFindings(diagnostics).filter((item) => !isPluginBuildFinding(item));
  // A portal report has no plug-in sections, so its findings name each step that does not run.
  const verdicts = portal ? withStepsNotRun : withStepVerdicts;
  return {
    pluginAssemblies: (plugins?.assemblies ?? []).map((assembly) => ({
      id: assembly.id,
      name: assembly.name ?? null,
      version: assembly.version ?? null,
      sourceFile: assembly.sourceFile ?? null,
      hasContent: Boolean(assembly.content),
    })),
    pluginSteps: pluginStepRows(operations),
    diagnostics: [...verdicts(others, operations), ...builds, ...resolved.diagnostics],
  };
}

/** Table sizes of the runtime's state file when it has one, else of the state a first start creates. Reads only. */
export async function reportTableSizes(stateFile, bootstrapped) {
  const sizes = (source, tables) => ({
    source,
    stateFile: source === 'state' ? stateFile : null,
    ...tableSizes(tables),
  });
  const stored = stateFile && (await fs.stat(stateFile).catch(() => null));
  if (!stored?.isFile()) return { tableSizes: sizes('bootstrap', bootstrapped.tables), diagnostics: [] };
  try {
    const state = await new StateStorage(stateFile).load({ sections: ['tables'], describeRecords: true });
    return { tableSizes: sizes('state', state.tables), diagnostics: [] };
  } catch (error) {
    return {
      tableSizes: sizes('bootstrap', bootstrapped.tables),
      diagnostics: [
        {
          code: 'STATE_SIZES_UNAVAILABLE',
          severity: 'warning',
          file: stateFile,
          message: `The local state ${stateFile} could not be read, so table sizes describe a first start: ${error.message}`,
        },
      ],
    };
  }
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  return bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}

export function tableSizeLines(sizes) {
  const { tables } = sizes;
  const origin = sizes.source === 'state' ? sizes.stateFile : 'a first start';
  const shown = tables.slice(0, TEXT_SIZES);
  return [
    `Local data (${origin}): ${sizes.rows} rows in ${tables.length} tables, about ${formatBytes(sizes.approximateBytes)} (${formatBytes(sizes.inMemoryBytes)} held in memory)`,
    ...shown.map(
      (table) =>
        `  ${table.logicalName}: ${table.rows} rows, about ${formatBytes(table.approximateBytes)}${table.compressed ? ' compressed' : ''}${table.paged ? ' (paged)' : ''}`,
    ),
    ...(tables.length > shown.length ? [`  ${tables.length - shown.length} smaller tables: see --json`] : []),
  ];
}

function pluginLines(report) {
  const { pluginAssemblies: assemblies, pluginSteps: steps } = report;
  if (!assemblies.length && !steps.length) return [];
  return [
    `Plug-ins: ${assemblies.length} assemblies, ${steps.length} steps (${pairs(report.summary.pluginSteps) || 'none'})`,
    ...steps
      .filter((step) => step.status !== 'satisfied' || step.message)
      .map(
        (step) =>
          `  ${step.cases ? 'by record' : step.status} ${step.name ?? step.id}${step.message ? ' - ' + step.message : ''}`,
      ),
  ];
}

const PRINTED = new Set([
  'PLUGIN_ASSEMBLY_BUILD_STALE',
  'PLUGIN_ASSEMBLY_BUILD_UNCERTAIN',
  'PLUGIN_ASSEMBLY_SOURCES_UNAVAILABLE',
  'PLUGIN_ASSEMBLY_BUILDS_UNAVAILABLE',
  'PLUGIN_ASSEMBLY_BUILD_MISSING',
  'PLUGIN_STEP_HANDLERS_UNRESOLVED',
  'SOLUTION_SOURCES_NOT_CONFIGURED',
  'STATE_SIZES_UNAVAILABLE',
]);

const isPrinted = (item, report) =>
  item.severity === 'error' ||
  PRINTED.has(item.code) ||
  Boolean(item.root) ||
  // A standalone report names the steps in its plug-in section.
  (!report.pluginSteps && STEP_CODES.has(item.code));

function findingText(item) {
  if (item.root && !item.message.includes(item.source)) return `${item.source}: ${item.message}`;
  if (!STEP_CODES.has(item.code) || !item.mode) return item.message;
  return `${item.name ?? ''} (${item.stepId}, ${item.mode}): ${item.message}`.trimStart();
}

/** The finding counts, then the errors and the other findings that need an action before a start. */
export const diagnosticLines = (report) => [
  `Diagnostics: ${pairs(report.summary.diagnostics) || 'none'}`,
  ...report.diagnostics
    .filter((item) => isPrinted(item, report))
    .map((item) => {
      const message = findingText(item);
      return printable(`  ${item.severity} ${item.code}${message ? ' - ' + message : ''}`);
    }),
];

/** What --summary keeps of a bootstrap report: its inputs, its counts and its findings as counts and errors. */
export function summarizedReport({ generatedAt, inputs, summary, diagnostics }) {
  const { label, runtime, sourceDir, configFile, dataModel, layers } = inputs;
  return {
    generatedAt,
    inputs: { label, runtime, sourceDir, configFile, dataModel, layers: layers.length },
    summary,
    findingSummary: findingSummary(diagnostics),
  };
}

/** The text of --summary: the source and what was found in it. */
export const formatSummary = ({ inputs, summary, findingSummary: found }) =>
  [
    `Bootstrap report: ${inputs.label}`,
    `Solution layers: ${inputs.layers}; tables: ${summary.tables} (complete ${summary.completeTables}); relationships: ${summary.relationships}`,
    ...(summary.pluginSteps
      ? [`Plug-ins: ${summary.pluginAssemblies} assemblies, steps ${pairs(summary.pluginSteps) || 'none'}`]
      : []),
    ...summaryLines(found),
  ].join('\n');

/** The report of a standalone runtime (dataverse-api, model-driven): its Solution sources, plug-ins, data and findings. */
export async function standaloneReport(inputs, { allFields = false } = {}) {
  const phases = reportPhases();
  const profileConfig = resolveDeploymentProfiles(inputs.deploymentProfiles, inputs.host.projectRoot);
  const loadedProfile = await loadPortalProfile({ ...inputs, deploymentProfiles: profileConfig });
  phases.end('configurationMs');
  const sources = await loadOrganizationSources({
    solutionRoots: inputs.solutionRoots,
    solutionOrder: inputs.order,
    analysisLimits: inputs.analysisLimits,
    modelDriven: inputs.host.modelDriven,
    lcid: inputs.lcid,
    projectRoot: inputs.host.projectRoot,
    pluginAssemblyBuilds: inputs.pluginAssemblyBuilds,
    pluginAssemblySources: inputs.pluginAssemblySources,
    selectedPluginRoot: inputs.selectedPluginRoot,
    profiles: loadedProfile,
    observed: observedForProfile(
      observedConfig(inputs.observed, 'observed', { deploymentProfiles: profileConfig }),
      profileConfig,
      loadedProfile.profile,
    ),
  });
  phases.end('solutionsMs');
  const { schema, solutionData } = sources;
  const profile = evaluateConfiguredRoles(
    withCorrectedVariables(loadedProfile, solutionData.environmentVariables),
    inputs.host.dataverse,
  );
  const corrections = correctionsReport(profile);
  const { state } = initialOrganizationState({
    solutionData,
    environmentVariables: { ...profile.environmentVariables, ...inputs.environmentVariables },
  });
  phases.end('modelMs');
  const plugins = await reportPlugins(inputs, { sources });
  phases.end('pluginsMs');
  const sizes = await reportTableSizes(inputs.stateFile, state);
  phases.end('tableSizesMs');
  const tables = reportTables(schema, { allFields, lcid: inputs.lcid });
  const relationships = Object.values(solutionData.relationships).sort((a, b) =>
    a.schemaName.toLowerCase() < b.schemaName.toLowerCase() ? -1 : 1,
  );
  const diagnostics = originDiagnostics({
    configuration: [
      ...(inputs.diagnostics ?? []),
      ...(profile.diagnostics ?? []),
      ...correctionFindings(corrections),
      ...(inputs.solutionRoots?.length ? [] : [NO_SOLUTIONS]),
    ],
    solution: schema.diagnostics,
    metadata: plugins.diagnostics,
    bootstrap: [...(state.simulator?.importDiagnostics ?? solutionData.diagnostics), ...sizes.diagnostics],
  });
  phases.end('reportMs');
  return {
    generatedAt: new Date().toISOString(),
    inputs: {
      label: inputs.label,
      runtime: inputs.runtime,
      configFile: inputs.configFile ?? null,
      profileSelection: deploymentProfilesSummary(profileConfig, profile),
      ...(corrections.configured ? { corrections } : {}),
      solutionRoots: inputs.solutionRoots,
      ...(inputs.sourceSelection ? { sourceSelection: inputs.sourceSelection } : {}),
      ...(sources.metadata.plugins.selectedBuilds ? { pluginBuilds: sources.metadata.plugins.selectedBuilds } : {}),
      rootOrder: inputs.order ?? 'derived',
      layers: schema.layers,
    },
    summary: {
      tables: tables.length,
      completeTables: tables.filter((table) => table.schemaComplete).length,
      relationships: relationships.length,
      modelDrivenApps: (sources.metadata.modelDrivenApps ?? []).length,
      environmentVariables: solutionData.environmentVariables.length,
      environmentVariablesWithValues: solutionData.environmentVariables.filter((item) => item.value !== undefined)
        .length,
      pluginAssemblies: plugins.pluginAssemblies.length,
      pluginSteps: sortObject(countBy(plugins.pluginSteps, 'status')),
      diagnostics: sortObject(countBy(diagnostics, 'code')),
      timings: phases.timings(),
    },
    tables,
    relationships,
    environmentVariables: solutionData.environmentVariables,
    pluginAssemblies: plugins.pluginAssemblies,
    pluginSteps: plugins.pluginSteps,
    tableSizes: sizes.tableSizes,
    diagnostics,
  };
}

export function formatStandaloneReport(report) {
  const { summary, inputs } = report;
  return [
    `Bootstrap report: ${inputs.label} (${inputs.runtime.kind})`,
    `Solution layers (${inputs.layers.length}, ${inputs.rootOrder}): ${inputs.layers.map((layer) => layer.solution).join(' > ') || 'none'}`,
    `Tables: ${summary.tables} (complete ${summary.completeTables}); relationships ${summary.relationships}; model-driven apps ${summary.modelDrivenApps}`,
    ...report.tables
      .slice(0, TEXT_TABLES)
      .map((table) => `  ${table.logicalName} (${table.entitySet}): ${table.attributes} columns`),
    ...(summary.tables > TEXT_TABLES ? [`  ${summary.tables - TEXT_TABLES} more tables: see --json`] : []),
    `Environment variables: ${summary.environmentVariables} (${summary.environmentVariablesWithValues} with exported values)`,
    ...pluginLines(report),
    ...tableSizeLines(report.tableSizes),
    ...diagnosticLines(report),
    // bootstrap-report prints how long it took only with --timings.
    ...(summary.timings ? [timingsLine(summary.timings)] : []),
  ].join('\n');
}
