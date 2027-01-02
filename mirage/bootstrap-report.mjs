#!/usr/bin/env node
import { evaluateConfiguredRoles } from './lib/corrections-roles.mjs';
import { reportResult } from '../lense/cli-contract.mjs';
import { startedAsProgram, reportCliError } from './cli-output.mjs';
import { assertKeepsInputs, assertReportOutput } from './lib/report-output.mjs';
import { siteInputFiles } from './lib/site-input-files.mjs';
/**
 * Read-only bootstrap quality report: what the Mirage derives from the portal
 * export and the selected solution layers (tables, columns, relationships, grants,
 * routing records, environment variables, Web API settings, plug-ins, local data
 * sizes and diagnostics). A standalone runtime gets the same without portal sections
 * (lib/source-report.mjs).
 * It reads local sources only and writes nothing except an optional parse cache
 * under .paqvilo and an optional --output file.
 *
 *   node mirage/bootstrap-report.mjs --site SITE [--env ENV] [--source-profile NAME] [--json] [--output FILE]
 *   node mirage/bootstrap-report.mjs --source PATH [--solution-root PATH ...]
 *   node mirage/bootstrap-report.mjs --project mirage.project.yml [--portal ID] (a standalone project has no portal)
 *   Options: --deployment-profile NAME, --data-model standard|enhanced, --authorization-model standard|enhanced,
 *   --bootstrap-version 3|5, --no-cache, --all-fields, --lcid N, --state FILE
 */
import fs from 'node:fs/promises';
import { platformSettingEntries } from './lib/platform-settings.mjs';
import { webFileBytes } from './lib/web-file-source.mjs';
import path from 'node:path';
import { assertSourceProfileFlags, assertToolPaths, parseToolArgs } from './tool-options.mjs';
import { mirageToolHelp } from './tool-registry.mjs';
import { portalField as field } from './lib/importer.mjs';
import { importProfiledPortal } from './lib/profiled-portal.mjs';
import { initialState } from './lib/bootstrap.mjs';
import { scanSolutionSources, buildSolutionSchema } from './lib/solution-schema.mjs';
import { solutionSideFileHashes } from './lib/solution-content-fingerprint.mjs';
import { SolutionFileCache } from './lib/solution-cache.mjs';
import { importSolutionMetadata } from './lib/solution-metadata.mjs';
import { importSolutionData, applySolutionData } from './lib/solution-data.mjs';
import { buildPermissionModel, portalWebRoles } from './lib/permissions.mjs';
import { assertSolutionOrder, resolveSolutionRoots } from './lib/solution-roots.mjs';
import { catalogueStateFile } from './lib/source-state.mjs';
import { unknownPortal } from './lib/close-matches.mjs';
import {
  loadProjectConfig,
  projectOrigin,
  projectStateFile,
  observedConfig,
  observedForProfile,
} from './lib/project-config.mjs';
import { runtimeOptions } from './lib/config-keys.mjs';
import { configEvidenceFindings, configEvidenceFindingsOf } from './lib/config-evidence.mjs';
import { withCapturedWebFiles } from './lib/captured-web-files.mjs';
import { hostInputs } from './lib/plugin-step-report.mjs';
import {
  countBy,
  diagnosticLines,
  formatStandaloneReport,
  formatSummary,
  originDiagnostics,
  pairs,
  reportPhases,
  reportPlugins,
  reportTables,
  reportTableSizes,
  sortObject,
  standaloneReport,
  summarizedReport,
  tableSizeLines,
  timingsLine,
} from './lib/source-report.mjs';
import {
  resolveDeploymentProfiles,
  loadPortalProfile,
  deploymentProfilesSummary,
  withCorrectedSolution,
  withCorrectedVariables,
} from './lib/deployment-profiles.mjs';
import { correctionFindings, correctionsReport } from './lib/corrections-report.mjs';
import { STANDARD_LOOKUP_TARGETS } from './lib/solution-standard.mjs';
import { applyObserved } from './lib/observed-export-findings.mjs';
import { signInPath } from './lib/redirects.mjs';
import { configuredFacts, describesPortalSource } from './lib/platform-facts.mjs';
import { platformFactsReport } from './lib/portal-facts.mjs';
import { platformFactsText } from './admin/observed-text.mjs';
import { assertPortalSource } from './lib/source-dialect.mjs';
import { assertProjectOutput } from './lib/project-output.mjs';
import { printableText } from '../lense/printable.mjs';

const id = (value) =>
  String(typeof value === 'object' && value ? (value.id ?? '') : (value ?? ''))
    .replace(/[{}]/g, '')
    .toLowerCase();
// Non-table Power Pages endpoints that share the /_api prefix.
const NON_TABLE_API = new Set(['cloudflow']);

function portalTableReasons(portal, webApiTables) {
  const reasons = new Map();
  const need = (table, reason) => {
    if (!table) return;
    const name = String(table).toLowerCase();
    if (!reasons.has(name)) reasons.set(name, new Set());
    reasons.get(name).add(reason);
  };
  for (const record of portal.records.filter(
    (r) => r.kind === 'tablepermission' && Number(field(r, 'statecode', 0)) !== 1,
  ))
    need(field(record, 'entitylogicalname'), 'permission');
  for (const name of webApiTables) need(name, 'webapi');
  for (const item of [...portal.forms, ...portal.lists])
    need(item.entityName, portal.forms.includes(item) ? 'form' : 'list');
  for (const step of portal.records.filter((r) => r.kind === 'advancedformstep'))
    need(field(step, 'targetentitylogicalname', field(step, 'entityname')), 'advanced-form');
  for (const template of new Set(Object.values(portal.templates)))
    for (const match of template.source.matchAll(/<(?:entity|link-entity)\b[^>]*\bname\s*=\s*["'](\w+)["']/gi))
      need(match[1], 'fetchxml');
  return reasons;
}

function reportMissingTables(reasons, schema, state) {
  return [...reasons.keys()]
    .filter((name) => !schema.tables[name])
    .sort(/* NOSONAR: preserve default string coercion */)
    .map((name) => ({
      logicalName: name,
      portalUse: [...reasons.get(name)].sort(/* NOSONAR: preserve default string coercion */),
      mapping: state.mappings[name] ?? null,
    }));
}

function appendTableLookups(name, table, schema, lookups) {
  for (const attribute of Object.values(table.attributes))
    if (['lookup', 'customer', 'owner'].includes(attribute.type)) {
      const related = schema.targets[`${name}/${attribute.name}`];
      const standard = STANDARD_LOOKUP_TARGETS[attribute.name];
      let targetsSource = null;
      if (related) targetsSource = 'relationship';
      else if (standard) targetsSource = 'dataverse-reference';
      lookups.push({
        table: name,
        column: attribute.name,
        type: attribute.type,
        targets: related ?? standard ?? [],
        targetsSource,
      });
    }
}

function reportLookups(reasons, schema) {
  const lookups = [];
  for (const name of reasons.keys()) {
    const table = schema.tables[name];
    if (!table) continue;
    appendTableLookups(name, table, schema, lookups);
  }
  return lookups;
}

function reportApiOracle(texts, mappings) {
  const apiNames = new Map();
  for (const text of texts)
    for (const match of String(text ?? '').matchAll(/\/_api\/([A-Za-z_]\w*)(\/?)/g)) {
      const entry = apiNames.get(match[1]) ?? { name: match[1], references: 0, continues: false };
      entry.references++;
      if (match[2] === '/') entry.continues = true;
      apiNames.set(match[1], entry);
    }
  const bySet = new Map(Object.entries(mappings).map(([name, mapping]) => [mapping.entitySet, { name, mapping }]));
  return [...apiNames.values()]
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .map((entry) => {
      const hit = bySet.get(entry.name);
      let status = 'unresolved';
      if (hit) status = 'resolved';
      else if (NON_TABLE_API.has(entry.name.toLowerCase()) || entry.continues) status = 'non-table-endpoint';
      return {
        entitySet: entry.name,
        references: entry.references,
        table: hit?.name ?? null,
        entitySetSource: hit?.mapping.entitySetSource ?? null,
        status,
      };
    });
}

function permissionSummary(model) {
  const disabled = model.permissions.filter((rule) => rule.enabled === false);
  return {
    total: model.permissions.length,
    enabled: model.permissions.length - disabled.length,
    byScope: sortObject(
      model.permissions.reduce((acc, rule) => {
        acc[rule.scope] ??= { total: 0, enabled: 0 };
        acc[rule.scope].total++;
        if (rule.enabled !== false) acc[rule.scope].enabled++;
        return acc;
      }, {}),
    ),
    disabledByCode: sortObject(countBy(disabled, (rule) => rule.disabledCode ?? 'PERMISSION_DISABLED')),
    disabled: disabled.map((rule) => ({
      id: rule.id,
      name: rule.name,
      entity: rule.entity,
      scope: rule.scope,
      relationshipName: rule.relationshipName ?? null,
      code: rule.disabledCode ?? null,
      reason: rule.disabledReason,
    })),
    diagnostics: sortObject(countBy(model.diagnostics, 'code')),
  };
}

function reportPageRules(portal, pageUrl, roleName) {
  const pageRight = (rule) => {
    const right = Number(field(rule, 'right'));
    if (right === 1) return 'grant-change';
    if (right === 2) return 'restrict-read';
    return field(rule, 'right');
  };
  return portal.records
    .filter((r) => r.kind === 'webpageaccesscontrolrule' && Number(field(r, 'statecode', 0)) !== 1)
    .map((rule) => ({
      id: rule.id,
      name: rule.name,
      page: pageUrl.get(id(field(rule, 'webpageid'))) ?? id(field(rule, 'webpageid')),
      right: pageRight(rule),
      scope: Number(field(rule, 'scope', 1)) === 2 ? 'exclude-direct-child-web-files' : 'all-content',
      roles: [field(rule, 'webpageaccesscontrolrule_webrole', []) ?? []]
        .flat()
        .map((role) => roleName.get(id(role)) ?? id(role)),
    }));
}

function reportWebApiSettings(portal, state) {
  const webApi = {};
  for (const [name, value] of Object.entries(portal.settings)) {
    const match = /^Webapi\/([^/]+)\/(.+)$/i.exec(name);
    if (!match) continue;
    const entry = (webApi[match[1].toLowerCase()] ??= { table: match[1].toLowerCase() });
    entry[match[2]] = value;
  }
  return Object.values(webApi)
    .sort((a, b) => (a.table < b.table ? -1 : 1))
    .map((entry) => ({
      ...entry,
      entitySet: state.mappings[entry.table]?.entitySet ?? null,
      schemaComplete: state.mappings[entry.table]?.schemaComplete ?? false,
      fieldMetadata: Object.keys(state.mappings[entry.table]?.fieldMetadata ?? {}).length,
    }));
}

const cacheBeside = (stateFile) => path.join(path.dirname(stateFile), 'cache', 'solution-sources.json');

/** The inputs of a project with a standalone runtime: Solution roots, deployment profile, plug-in builds and sources. */
function standaloneProjectInputs(args, project, cfg) {
  if (args.portal)
    throw new Error(`${project.configFile} configures a ${project.runtime.kind} runtime without a portal.`);
  const projectRoot = path.dirname(project.configFile);
  const options = runtimeOptions({ project, catalogue: cfg?.mirageConfig });
  return {
    label: path.basename(project.configFile),
    configFile: project.configFile,
    // The catalogue whose site links the project, and the one that the project extends.
    catalogueFile: cfg?.configFile ?? null,
    inheritedSite: project.inheritedSite,
    runtime: project.runtime,
    solutionRoots: project.solutionRoots,
    order: project.solutionOrder,
    analysisLimits: project.analysisLimits,
    deploymentProfiles: selectedProfiles(options.deploymentProfiles, args['deployment-profile']),
    corrections: options.corrections,
    environmentVariables: options.environmentVariables ?? project.environmentVariables,
    pluginAssemblyBuilds: project.pluginAssemblyBuilds ?? null,
    pluginAssemblySources: project.pluginAssemblySources ?? null,
    lcid: project.lcid,
    diagnostics: project.diagnostics,
    host: hostInputs(args, { project, catalogue: cfg?.mirageConfig, projectRoot }),
    stateFile: args.state ?? projectStateFile(project, 'organization', projectStates(project, cfg)),
  };
}

const selectedProfiles = (profiles, name) => (name ? { ...profiles, default: name } : profiles);

/** The folder of the states of a project: beside it, or with a start of the catalogue site `cfg` that links it. */
const projectStates = ({ configFile }, cfg) =>
  path.join(cfg?.stateDir ?? path.join(path.dirname(configFile), '.paqvilo'), 'simulator', 'projects');

/** The project file that a start of the selected catalogue site runs, or undefined. */
const linkedProject = (cfg, args) =>
  describesPortalSource(args) || !['default', undefined].includes(args['source-profile'])
    ? undefined
    : cfg?.mirageConfig?.project;

/** The inputs of a catalogue site with a standalone runtime. */
async function standaloneSiteInputs(args) {
  if (args.source) return null;
  const [{ catalogueOptions, loadCatalogue }, { standaloneCatalogueConfiguration }] = await Promise.all([
    import('../lense/config.mjs'),
    import('../lense/standalone-mirage.mjs'),
  ]);
  const catalogue = loadCatalogue(catalogueOptions(args));
  const name =
    args.site ??
    catalogue.settings.values.PAQVILO_SITE ??
    catalogue.root.defaultSite ??
    Object.keys(catalogue.sites)[0];
  const kind = catalogue.sites[name]?.mirage?.runtime?.kind;
  if (!kind || kind === 'power-pages') return null;
  const cfg = standaloneCatalogueConfiguration(catalogue, name, args);
  const project = linkedProject(cfg, args);
  if (project) return projectReportInputs({ ...args, project }, cfg);
  const mirage = cfg.mirageConfig;
  const solutionRoots = args['solution-root'] ?? mirage.solutionRoots ?? [];
  const options = runtimeOptions({ catalogue: mirage });
  const simulator = path.join(cfg.stateDir, 'simulator');
  return {
    label: `${name}/${cfg.envName}`,
    configFile: cfg.configFile,
    ...(cfg.sourceSelection ? { sourceSelection: cfg.sourceSelection } : {}),
    runtime: cfg.runtime,
    solutionRoots,
    order: args['solution-order'] ?? mirage.solutionOrder,
    analysisLimits: mirage.analysisLimits,
    deploymentProfiles: selectedProfiles(options.deploymentProfiles, args['deployment-profile']),
    corrections: options.corrections,
    environmentVariables: options.environmentVariables ?? {},
    diagnostics: configEvidenceFindings(mirage),
    pluginAssemblyBuilds: mirage.pluginAssemblyBuilds ?? null,
    pluginAssemblySources: mirage.pluginAssemblySources ?? null,
    ...(mirage.selectedPluginRoot ? { selectedPluginRoot: mirage.selectedPluginRoot } : {}),
    lcid: Number(args.lcid ?? mirage.dataverse?.localeId ?? 1033),
    host: hostInputs(args, { catalogue: mirage, projectRoot: cfg.configDir }),
    stateFile:
      args.state ??
      (cfg.sourceSelection
        ? catalogueStateFile(simulator, cfg, solutionRoots)
        : path.join(simulator, cfg.runtime.kind, 'state.json')),
  };
}

/** The inputs of a project, with the settings of the catalogue site `cfg` that links it, as a start resolves them. */
async function projectReportInputs(args, cfg = null) {
  const project = await loadProjectConfig(args.project, { allowMissingSolutions: true });
  if (project.runtime.kind !== 'power-pages') return standaloneProjectInputs(args, project, cfg);
  // A project linked from a catalogue site is entered at that site's portal.
  const own = cfg && !args.portal ? project.portals.find(({ sourceDir }) => sourceDir === cfg.sourceDir) : null;
  const portal = own ?? project.portals.find((item) => item.id === (args.portal ?? project.defaultPortal));
  if (!portal) throw unknownPortal(project, args.portal ?? project.defaultPortal);
  const projectRoot = path.dirname(project.configFile);
  const stateFile = projectStateFile(project, portal.id, projectStates(project, cfg));
  const catalogue = cfg?.mirageConfig ?? null;
  const settings = { project, portal, catalogue };
  const options = runtimeOptions({ ...settings, args: args.profile ? { profile: args.profile } : {} });
  return {
    label: `${path.basename(project.configFile)}#${portal.id}`,
    configFile: project.configFile,
    // The catalogue whose site links the project.
    catalogueFile: cfg?.configFile ?? null,
    sourceDir: portal.sourceDir,
    solutionRoots: portal.solutionRoots,
    order: project.solutionOrder,
    analysisLimits: project.analysisLimits,
    deploymentProfile: args['deployment-profile'] ?? portal.deploymentProfile ?? undefined,
    configuredProfile: options.deploymentProfile ?? null,
    deploymentProfiles: options.deploymentProfiles,
    corrections: options.corrections,
    facts: configuredFacts({ args, portal, catalogue }),
    origin: projectOrigin(project, portal) ?? cfg?.origin ?? null,
    observed: options.observed,
    platform: options.platform,
    evidenceTexts: [...configEvidenceFindings(catalogue), ...configEvidenceFindingsOf(project)],
    environmentVariables: { ...options.environmentVariables, ...options.startupProfile?.environmentVariables },
    pluginAssemblyBuilds: options.pluginAssemblyBuilds ?? null,
    pluginAssemblySources: options.pluginAssemblySources ?? null,
    lcid: project.lcid,
    host: hostInputs(args, { ...settings, projectRoot }),
    stateFile: args.state ?? stateFile,
    cacheFile: cacheBeside(stateFile),
  };
}

export async function resolveReportInputs(args, { pluginsOnly = false } = {}) {
  assertSourceProfileFlags(args);
  assertSolutionOrder(args['solution-order'], args.project);
  if (args.project && args.profile) throw new Error('Startup profiles belong to a catalogue site, not to --project.');
  if (args.project) return projectReportInputs(args);
  if (args.source && !args.site && args['source-profile'] && args['source-profile'] !== 'default')
    throw new Error('Include --site when using --source-profile with --source.');
  const standalone = await standaloneSiteInputs(args);
  if (standalone && args.profile) throw new Error('Startup profiles require a Power Pages site.');
  return standalone ?? portalReportInputs(args, pluginsOnly);
}

async function reportCatalogue(args, pluginsOnly) {
  if (args.source && !args.site) return undefined;
  // --source with a catalogued --site: the site's mirage settings still apply; --source replaces only its source.
  const { assertPortalExtract, loadConfig } = await import('../lense/config.mjs');
  const options = {
    site: args.site,
    env: args.env,
    'source-profile': args['source-profile'],
    'solution-root': args['solution-root'],
    source: args.source,
    ...(args.repo ? { repo: args.repo } : {}),
    ...(args.config ? { config: args.config } : {}),
  };
  // A standalone start can build a site's listed Solutions without a portal. Discovery still starts at the export.
  const cfg = await loadConfig(options, process.env, { checkSource: !pluginsOnly });
  if (pluginsOnly && !cfg.mirageConfig?.solutionRoots?.length)
    assertPortalExtract(cfg.sourceDir, `source of site "${cfg.siteName}"`, cfg.siteName, cfg.configDir);
  return cfg;
}

/** The inputs of a portal selected with --source or as a catalogue site. */
async function portalReportInputs(args, pluginsOnly) {
  const cfg = await reportCatalogue(args, pluginsOnly);
  const project = linkedProject(cfg, args);
  if (project) return projectReportInputs({ ...args, project }, cfg);
  const sourceDir = args.source || cfg.sourceDir;
  const siteMirage = cfg?.mirageConfig;
  // --profile replaces the settings a start with it replaces; without it these are the site's own.
  const options = runtimeOptions({ catalogue: siteMirage, args: args.profile ? { profile: args.profile } : {} });
  // The same cache as `cli.mjs serve` for this site (next to its state; "default" without --site).
  const stateRoot = path.join(cfg?.stateDir ?? path.join(process.cwd(), '.paqvilo'), 'simulator');
  const selection =
    cfg?.sourceSelection && args['solution-order']
      ? { ...cfg, mirageConfig: { ...siteMirage, solutionOrder: args['solution-order'] } }
      : cfg;
  const stateFor = (roots) => catalogueStateFile(stateRoot, selection ?? { siteName: 'default' }, roots);
  // The same resolution as `cli.mjs serve`: --solution-root, else the catalogue site's
  // mirage solutionRoots, else discovery; derived order unless explicitly requested.
  const resolved = await resolveSolutionRoots({
    sourceDir,
    explicitRoots: args['solution-root'],
    explicitOrder: args['solution-order'],
    catalogue: siteMirage,
    cacheFile: args['no-cache'] || cfg?.sourceSelection ? undefined : cacheBeside(stateFor()),
  });
  return {
    label: args.source ? path.basename(args.source) : `${args.site ?? 'default'}/${args.env ?? 'default'}`,
    configFile: cfg?.configFile ?? args.config,
    ...(cfg?.sourceSelection ? { sourceSelection: cfg.sourceSelection } : {}),
    sourceDir,
    solutionRoots: resolved.roots,
    order: resolved.order,
    analysisLimits: siteMirage?.analysisLimits,
    rootSource: resolved.source,
    observed: siteMirage?.observed ?? null,
    platform: siteMirage?.platform,
    evidenceTexts: configEvidenceFindings(siteMirage),
    pluginAssemblyBuilds: siteMirage?.pluginAssemblyBuilds ?? null,
    pluginAssemblySources: siteMirage?.pluginAssemblySources ?? null,
    ...(siteMirage?.selectedPluginRoot ? { selectedPluginRoot: siteMirage.selectedPluginRoot } : {}),
    discovered: resolved.source === 'discovered',
    deploymentProfile: args['deployment-profile'],
    configuredProfile: options.deploymentProfile ?? null,
    deploymentProfiles: options.deploymentProfiles,
    corrections: options.corrections,
    // What a YAML source does not record: the options, else the catalogue site's settings (lib/platform-facts.mjs).
    facts: configuredFacts({ args, catalogue: siteMirage }),
    origin: args.source ? null : (cfg.origin ?? null),
    environmentVariables: options.environmentVariables ?? {},
    lcid: Number(args.lcid ?? 1033),
    host: hostInputs(args, { catalogue: siteMirage, projectRoot: cfg?.configDir ?? process.cwd() }),
    stateFile: args.state ?? stateFor(resolved.roots),
    cacheFile: cacheBeside(stateFor(resolved.roots)),
  };
}

const isStandalone = (inputs) => (inputs.runtime?.kind ?? 'power-pages') !== 'power-pages';

/** The portal of these inputs as a runtime reads it, before its state applies. */
async function importReportPortal(inputs, activeProfiles, cache) {
  const imported = await importProfiledPortal(inputs.sourceDir, activeProfiles, {
    lcid: inputs.lcid,
    cache,
    profileName: inputs.deploymentProfile,
    ...inputs.facts,
  });
  // A source with zero recognised pages is not a portal: fail loudly, naming its layout.
  return assertPortalSource(
    applyObserved(
      withCapturedWebFiles(imported, inputs),
      reportObserved(inputs, activeProfiles.profile),
      activeProfiles.profile,
    ),
  );
}

function reportObserved({ observed, deploymentProfiles }, profile) {
  const settings = observedConfig(observed, 'observed', { deploymentProfiles: deploymentProfiles ?? {} });
  return observedForProfile(settings, deploymentProfiles, profile);
}

async function reportProfiles(inputs) {
  const profileConfig = resolveDeploymentProfiles(inputs.deploymentProfiles, process.cwd(), {
    sourceDir: inputs.sourceDir,
    sourceRoot: inputs.sourceDir,
  });
  return { profileConfig, activeProfiles: await loadPortalProfile({ ...inputs, deploymentProfiles: profileConfig }) };
}

/** The portal of these inputs without the captures of its web files, for the command that makes them. */
export const importedPortal = async (inputs) =>
  importReportPortal({ ...inputs, stateFile: null }, (await reportProfiles(inputs)).activeProfiles, null);

/** Collect the bootstrap report for one portal and its solution layers, or for a standalone runtime. */
export async function bootstrapReport(inputs, { noCache = false, allFields = false } = {}) {
  if (isStandalone(inputs)) return standaloneReport(inputs, { allFields });
  const phases = reportPhases();
  const { profileConfig, activeProfiles: loadedProfiles } = await reportProfiles(inputs);
  phases.end('configurationMs');
  // Duplicate-copy commit lookups are cached beside the solution cache.
  const portalCache = await SolutionFileCache.open(
    noCache || !inputs.cacheFile ? null : path.join(path.dirname(inputs.cacheFile), 'portal-sources.json'),
  );
  const portal = await importReportPortal(inputs, loadedProfiles, portalCache);
  await portalCache.save();
  phases.end('portalMs');
  const cache = await SolutionFileCache.open(noCache ? null : inputs.cacheFile);
  const scan = await withCorrectedSolution(
    loadedProfiles,
    await scanSolutionSources(inputs.solutionRoots, {
      cache,
      order: inputs.order,
      analysisLimits: inputs.analysisLimits,
    }),
  );
  const sideHashes = solutionSideFileHashes(scan.layers, scan.cache);
  const schema = buildSolutionSchema(scan, { lcid: inputs.lcid, sideHashes });
  const metadata = await importSolutionMetadata(inputs.solutionRoots, {
    portal,
    scan,
    schema,
    sideHashes,
    lcid: inputs.lcid,
    pluginAssemblyBuilds: inputs.pluginAssemblyBuilds ?? null,
    pluginAssemblySources: inputs.pluginAssemblySources ?? null,
    selectedPluginRoot: inputs.selectedPluginRoot,
  });
  const data = await importSolutionData(inputs.solutionRoots, {
    scan,
    schema,
    sideHashes,
    lcid: inputs.lcid,
    allowUnreadableRoots: true,
  });
  await cache.save();
  const activeProfiles = evaluateConfiguredRoles(
    withCorrectedVariables(loadedProfiles, data.environmentVariables),
    inputs.host?.dataverse,
  );
  const corrections = correctionsReport(activeProfiles, portal);
  phases.end('solutionsMs');
  const webApiTables = Object.entries(portal.settings)
    .filter(([name, value]) => /^Webapi\/[^/]+\/enabled$/i.test(name) && String(value).toLowerCase() === 'true')
    .map(([name]) => name.split('/')[1].toLowerCase());
  const state = applySolutionData(initialState(portal, { metadata: data, platform: inputs.platform }), data, {
    webApiTables,
    environmentVariables: Object.fromEntries(
      Object.entries({ ...activeProfiles.environmentVariables, ...inputs.environmentVariables }).map(
        ([name, value]) => [name.toLowerCase(), value],
      ),
    ),
    connectionReferences: activeProfiles.connectionReferences,
  });
  const configured = buildPermissionModel(portal, state, { relationships: data.relationships, source: 'configured' });
  const exported = buildPermissionModel(portal, state, { relationships: data.relationships, source: 'exported' });
  phases.end('modelMs');

  // Why the portal needs each table.
  const reasons = portalTableReasons(portal, webApiTables);
  const tables = reportTables(schema, { reasons, allFields, lcid: inputs.lcid });
  const missingTables = reportMissingTables(reasons, schema, state);
  const relationships = Object.values(data.relationships).sort((a, b) =>
    a.schemaName.toLowerCase() < b.schemaName.toLowerCase() ? -1 : 1,
  );
  // Lookup columns of portal tables and whether a relationship resolves their targets.
  const lookups = reportLookups(reasons, schema);
  // /_api/<entity set> references in the portal source (test oracle for entity sets).
  const sources = portal.webFiles.filter((file) => /\.(?:js|html?|txt)$/i.test(file.name) || !path.extname(file.name));
  const texts = [
    ...Object.values(portal.templates).map((t) => t.source),
    ...Object.values(portal.snippets),
    ...portal.pages.flatMap((p) => [p.html, p.js]),
    ...portal.forms.map((f) => f.js),
    ...portal.lists.map((l) => l.js),
  ];
  for (const file of new Map(sources.map((source) => [source.file ?? source, source])).values())
    try {
      texts.push((await webFileBytes(file)).toString('utf8'));
    } catch {
      /* Optional source text may be absent; retain the report entry. */
    }
  const apiOracle = reportApiOracle(texts, state.mappings);
  const roles = portalWebRoles(portal);
  const roleName = new Map(roles.map((role) => [role.id, role.name]));
  const pageUrl = new Map(portal.pages.map((page) => [page.id, page.url]));
  const pageRules = reportPageRules(portal, pageUrl, roleName);
  const webApiSettings = reportWebApiSettings(portal, state);
  const siteSettings = sortObject(
    Object.fromEntries(
      Object.entries(portal.settings).filter(([name]) =>
        /^(?:Webapi\/error|Site\/|HTTP\/|Authentication\/Registration\/LoginButtonAuthenticationType|MultiLanguage\/)/i.test(
          name,
        ),
      ),
    ),
  );
  phases.end('reportMs');
  const plugins = await reportPlugins(inputs, { sources: { scan, schema, metadata, solutionData: data }, portal });
  phases.end('pluginsMs');
  const sizes = await reportTableSizes(inputs.stateFile, state);
  phases.end('tableSizesMs');
  const diagnostics = originDiagnostics({
    portal: portal.diagnostics,
    solution: schema.diagnostics,
    metadata: plugins.diagnostics,
    bootstrap: [
      ...(state.simulator.importDiagnostics ?? []),
      ...(inputs.evidenceTexts ?? []),
      ...correctionFindings(corrections),
      ...sizes.diagnostics,
    ],
  });
  const report = {
    platformSettings: platformSettingEntries(state),
    generatedAt: new Date().toISOString(),
    inputs: {
      label: inputs.label,
      sourceDir: portal.sourceDir,
      format: portal.format,
      layout: portal.source?.dialect ?? null,
      dataModel: portal.dataModel,
      dataModelSource: portal.dataModelSource,
      platformFacts: platformFactsReport(portal),
      deploymentProfile: inputs.deploymentProfile ?? null,
      profileSelection: deploymentProfilesSummary(profileConfig, activeProfiles),
      ...(corrections.configured ? { corrections } : {}),
      origin: inputs.origin ?? null,
      solutionRoots: inputs.solutionRoots,
      ...(inputs.sourceSelection ? { sourceSelection: inputs.sourceSelection } : {}),
      ...(metadata.plugins.selectedBuilds ? { pluginBuilds: metadata.plugins.selectedBuilds } : {}),
      rootOrder: inputs.order ?? 'derived',
      rootSource: inputs.rootSource ?? (inputs.discovered ? 'discovered' : 'project'),
      layers: schema.layers,
    },
    summary: {
      pages: portal.pages.length,
      templates: new Set(Object.values(portal.templates)).size,
      snippets: Object.keys(portal.snippets).length,
      webFiles: portal.webFiles.length,
      forms: portal.forms.length,
      lists: portal.lists.length,
      tables: tables.length,
      completeTables: tables.filter((table) => table.schemaComplete).length,
      entitySetSources: sortObject(countBy(tables, 'entitySetSource')),
      primaryIdSources: sortObject(countBy(tables, 'primaryIdSource')),
      portalTables: reasons.size,
      portalTablesWithoutDefinition: missingTables.length,
      relationships: relationships.length,
      relationshipTypes: sortObject(countBy(relationships, 'type')),
      // Delete behaviour of one-to-many relationships as the Solutions state it (cascade.delete);
      // "unstated" for documented standard fallbacks without a source definition.
      cascadeDelete: sortObject(
        countBy(
          relationships.filter((rel) => rel.type === 'one-to-many'),
          (rel) => rel.cascade?.delete ?? 'unstated',
        ),
      ),
      standardRelationships: data.stats.standardRelationships,
      lookups: { total: lookups.length, resolved: lookups.filter((l) => l.targets.length).length },
      apiOracle: sortObject(countBy(apiOracle, 'status')),
      formsResolved: `${metadata.counts.forms}/${metadata.counts.formsTotal}`,
      listsResolved: `${metadata.counts.lists}/${metadata.counts.listsTotal}`,
      advancedFormsResolved: `${metadata.counts.advancedForms}/${(portal.advancedForms ?? []).length}`,
      permissionsConfigured: `${configured.permissions.filter((p) => p.enabled !== false).length}/${configured.permissions.length}`,
      permissionsExported: `${exported.permissions.filter((p) => p.enabled !== false).length}/${exported.permissions.length}`,
      webRoles: roles.length,
      pageRules: pageRules.length,
      redirects: portal.redirects.length,
      urlHistory: portal.urlHistory.length,
      shortcuts: portal.shortcuts.length,
      environmentVariables: data.environmentVariables.length,
      environmentVariablesWithValues: data.environmentVariables.filter((v) => v.value !== undefined).length,
      webApiTables: webApiTables.length,
      diagnostics: sortObject(countBy(diagnostics, 'code')),
      timings: {},
    },
    tables,
    portalTablesWithoutDefinition: missingTables,
    relationships,
    lookups,
    apiOracle,
    permissions: { configured: permissionSummary(configured), exported: permissionSummary(exported) },
    webRoles: roles,
    pageRules,
    publishingStates: portal.publishingStates,
    websiteAccess: portal.websiteAccess.map((access) => ({
      ...access,
      roles: access.roleIds.map((role) => roleName.get(role) ?? role),
    })),
    websiteLanguages: portal.websiteLanguages,
    // The sign-in path in effect: site setting, observed configuration or documented default.
    signInPath: signInPath(portal),
    redirects: portal.redirects.map(({ file, ...redirect }) => ({
      ...redirect,
      target: redirect.redirectUrl ?? pageUrl.get(redirect.webPageId) ?? redirect.siteMarkerId,
    })),
    urlHistory: portal.urlHistory.map((row) => ({ ...row, target: pageUrl.get(row.webPageId) ?? null })),
    shortcuts: portal.shortcuts.map(({ metadata, ...shortcut }) => shortcut),
    environmentVariables: data.environmentVariables,
    webApiSettings,
    siteSettings,
    tableSizes: sizes.tableSizes,
    diagnostics,
  };
  phases.end('reportMs');
  report.summary.timings = {
    ...phases.timings(),
    cache: { ...cache.stats, file: noCache ? null : inputs.cacheFile },
  };
  return report;
}

export function formatReport(report) {
  if (isStandalone(report.inputs)) return formatStandaloneReport(report);
  const s = report.summary;
  const lines = [];
  const add = (...text) => lines.push(text.join(''));
  add(`Bootstrap report: ${report.inputs.label} (${report.inputs.format}) ${report.inputs.sourceDir}`);
  add(`Platform facts: ${platformFactsText(report.inputs.platformFacts)}`);
  for (const build of report.inputs.pluginBuilds ?? [])
    add(`Local plug-in build ${build.name} ${build.version} from ${build.file} (SHA-256 ${build.sha256})`);
  add(
    `Solution layers (${report.inputs.layers.length}, ${report.inputs.rootOrder}): `,
    report.inputs.layers.map((l) => l.solution).join(' > ') || 'none',
  );
  add(
    `Portal: ${s.pages} pages, ${s.templates} templates, ${s.snippets} snippets, ${s.webFiles} web files, ${s.forms} basic forms, ${s.lists} lists`,
  );
  add(`Forms resolved ${s.formsResolved}; lists ${s.listsResolved}; advanced forms ${s.advancedFormsResolved}`);
  add(
    `Tables: ${s.tables} (complete ${s.completeTables}); entity set: ${pairs(s.entitySetSources)}; primary id: ${pairs(s.primaryIdSources)}`,
  );
  const formatUses = (tables) => tables.map((t) => `${t.logicalName}[${t.portalUse.join('/')}]`).join(', ');
  add(
    `Portal tables: ${s.portalTables}; without a solution definition: ${s.portalTablesWithoutDefinition}`,
    s.portalTablesWithoutDefinition ? ` (${formatUses(report.portalTablesWithoutDefinition)})` : '',
  );
  add(`/_api entity-set oracle: ${pairs(s.apiOracle)}`);
  const unresolvedApi = report.apiOracle.filter((entry) => entry.status === 'unresolved');
  if (unresolvedApi.length) add(`  unresolved: ${unresolvedApi.map((entry) => entry.entitySet).join(', ')}`);
  add(
    `Relationships: ${s.relationships} (${pairs(s.relationshipTypes)}; documented standard ${s.standardRelationships}); portal lookups resolved ${s.lookups.resolved}/${s.lookups.total}`,
  );
  if (Object.keys(s.cascadeDelete ?? {}).length) add(`  one-to-many delete behaviour: ${pairs(s.cascadeDelete)}`);
  for (const [mode, summary] of Object.entries(report.permissions)) {
    const byScope = Object.entries(summary.byScope)
      .map(([scope, c]) => `${scope} ${c.enabled}/${c.total}`)
      .join(', ');
    add(`Permissions (${mode}): ${summary.enabled}/${summary.total} enabled; by scope: ${byScope}`);
    if (Object.keys(summary.disabledByCode).length) add(`  disabled: ${pairs(summary.disabledByCode)}`);
  }
  const publishingStates =
    report.publishingStates
      .map((p) => `${p.name}${p.isVisible ? ' (visible)' : ''}${p.active ? '' : ' [inactive record]'}`)
      .join(', ') || 'none';
  const websiteAccess =
    report.websiteAccess
      .map((a) => `${a.name}${a.previewUnpublishedEntities ? ' (preview)' : ''} [${a.roles.join(', ')}]`)
      .join('; ') || 'none';
  const websiteLanguages =
    report.websiteLanguages
      .map((l) => `${l.name}${l.isDefault ? ' (default)' : ''}${l.published ? '' : ' [unpublished]'}`)
      .join(', ') || 'none';
  add(`Web roles ${s.webRoles}; page rules ${s.pageRules}; publishing states: ${publishingStates}`);
  add(`Website access: ${websiteAccess}`);
  add(`Website languages: ${websiteLanguages}`);
  add(`Redirects ${s.redirects}; URL history ${s.urlHistory}; shortcuts ${s.shortcuts}`);
  add(`Environment variables: ${s.environmentVariables} (${s.environmentVariablesWithValues} with exported values)`);
  add(
    `Web API tables enabled: ${s.webApiTables}; with complete column metadata: ${report.webApiSettings.filter((w) => w.schemaComplete).length}`,
  );
  lines.push(...tableSizeLines(report.tableSizes), ...diagnosticLines(report));
  if (s.timings) add(timingsLine(s.timings));
  return lines.join('\n');
}

const isMain = startedAsProgram(import.meta.url);
if (isMain) {
  try {
    const args = parseToolArgs('bootstrap-report', process.argv.slice(2));
    if (args.help) {
      console.log(mirageToolHelp('bootstrap-report').trimEnd());
      process.exit(0);
    }
    if (args.project && (args.source || args['solution-root']?.length))
      throw new Error('--project supplies the portal source and solution roots.');
    assertToolPaths('bootstrap-report', args);
    const inputs = await resolveReportInputs(args);
    if (args.output) {
      await assertReportOutput(args.output, {
        sourceRoots: [inputs.sourceDir, ...inputs.solutionRoots, inputs.selectedPluginRoot],
        inputFiles: [inputs.configFile, args.config, args.project, inputs.stateFile],
      });
      await assertKeepsInputs(args.output, [inputs.catalogueFile, ...(await siteInputFiles(inputs))]);
    }
    // The clock of this process began when the command did.
    const configured = Math.round(performance.now());
    const report = await bootstrapReport(inputs, { noCache: args['no-cache'], allFields: args['all-fields'] });
    // Two runs over the same sources print the same report: when it ran and how long it took are printed on request.
    if (args.timings) {
      report.summary.timings.configurationMs += configured;
      report.summary.timings.totalMs += configured;
    } else {
      delete report.generatedAt;
      delete report.summary.timings;
    }
    const json = JSON.stringify(reportResult(report), null, 2);
    if (args.output) {
      const output = path.resolve(args.output);
      assertProjectOutput(output);
      await fs.mkdir(path.dirname(output), { recursive: true });
      await fs.writeFile(output, json + '\n');
    }
    if (args.summary) {
      const short = summarizedReport(report);
      console.log(args.json ? JSON.stringify(reportResult(short), null, 2) : printableText(formatSummary(short)));
    } else console.log(args.json ? json : printableText(formatReport(report)));
  } catch (error) {
    reportCliError(error);
    process.exitCode = 1;
  }
}
