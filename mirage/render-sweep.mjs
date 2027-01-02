#!/usr/bin/env node
import { reportResult } from '../lense/cli-contract.mjs';
import { startedAsProgram, reportCliError } from './cli-output.mjs';
/**
 * Render sweep: request every exported page of a portal from an isolated, local-only Mirage
 * simulator and report Liquid diagnostics.
 *
 *   node mirage/render-sweep.mjs (--site NAME [--env NAME] | --source DIR [--portal ID]
 *        [--solution-root DIR]... | --project FILE [--portal ID])
 *        [--persona anonymous|authenticated|all-roles|configured|both|all] [--preset NAME] [--state FILE]
 *        [--corrections all|faithful|none]
 *        [--json] [--ci] [--out DIR] [--path PREFIX] [--limit N] [--published-only] [--cases FILE]
 *        [--expectations FILE] [--strict] [--repo DIR]
 *
 * The portal comes from paqvilo.config.yml (--site, as for `mirage dev`), from an export
 * directory (--source, Solution roots discovered next to it unless --solution-root is given) or
 * from a Mirage project (--project, --portal selects the project portal). The selected state
 * file (default for --site: .paqvilo/simulator/<site>/state.json; for --project: the project
 * state) is copied into a temporary directory together with its record pages, files and caches, so the
 * sweep never changes the developer's state and may run beside the Mirage that holds it. --preset is applied
 * to that copy only. The simulator runs with watch:false and never connects to a live environment.
 *
 * Personas change identity only, never the state's rows: `anonymous` sends Fetch Metadata without
 * a paqvilo-mirage-auth session; `configured` signs in as the state's or preset's configured contact;
 * `authenticated` signs in a synthetic contact with the exported Authenticated Users role;
 * `all-roles` (coverage) holds every active exported role except Anonymous Users. `both` runs
 * anonymous and authenticated, `all` the three, each on a separate copy of the state.
 *
 * --cases adds declared requests ({ route, query, role, expect }) in a run of their own; --expectations is a baseline
 * of known failures (lib/render-sweep-outcomes.mjs). --published-only leaves out the pages visitors cannot read
 * because of their publishing state.
 *
 * Each page is requested as-is; pages hosting an edit or read-only basic/advanced form whose
 * record comes from the query string are also requested with the first local record of the
 * form's table (?id=... or the configured parameter name), and so are pages whose template,
 * copy or statically included templates read request.params.id through entities[table][...]
 * or a FetchXML primary-key condition on <table>id. For each response the report
 * records status, content type, the Liquid diagnostics the renderer emitted for that path
 * (syntax errors, runtime errors, unknown filters, missing templates, ...), inline
 * "Liquid error:" text and, for responses that are not HTML documents, any local runtime
 * injection (/__sim-static/, data-paqvilo-mirage-runtime, sim-trace-id), which would corrupt JSON or
 * fragment consumers. The static Liquid inventory of the same export is attached, so the
 * per-portal summary (--ci prints one JSON line per persona) also counts unsupported constructs.
 * Each result has one answer class (`class`, lib/render-sweep-classes.mjs), which a case or a baseline entry can expect.
 * Optional retained body samples omit simulator-owned runtime scripts before the 20,000-character
 * limit; bodyTruncated and bodyOmittedRuntimeScripts describe that sample. Classification uses the full response.
 */
import { assertToolPaths, parseToolArgs } from './tool-options.mjs';
import { assertKnownOptions } from './lib/known-options.mjs';
import { correctionSwitch, withCorrectionSwitch } from './lib/corrections-settings.mjs';
import { correctionsStamp } from './lib/corrections-report.mjs';
import { requiredArgument } from './lib/required-argument.mjs';
import { mirageToolHelp, mirageToolUsage } from './tool-registry.mjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { catalogueStateFile, selectedPluginSettings } from './lib/source-state.mjs';
import { copyLiveState } from './lib/state-copy.mjs';
import { portalField } from './lib/portal-field.mjs';
import { isHtmlDocument } from './lib/source-dependencies.mjs';
import { retainedResponseBody } from './lib/render-sweep-body.mjs';
import {
  baselineLines,
  compareBaseline,
  liquidErrorTexts,
  loadSweepCases,
  loadSweepExpectations,
  resultOutcomes,
  unmetExpectations,
} from './lib/render-sweep-outcomes.mjs';
import { answerClass, missingParameters } from './lib/render-sweep-classes.mjs';
import { isPublishedPage } from './lib/page-access.mjs';
import { unknownPortal } from './lib/close-matches.mjs';
import { inventoryPortal } from './liquid-inventory.mjs';
import { assertKeepsInputs, assertReportOutput } from './lib/report-output.mjs';
import { siteInputFiles } from './lib/site-input-files.mjs';
import { assertProjectOutput } from './lib/project-output.mjs';
import { printableText } from '../lense/printable.mjs';

/** Diagnostics that mean Power Pages would also print an error into the page. */
const LIQUID_ERROR_CODES = new Set(['liquid-syntax-error', 'liquid-error', 'liquid-runtime-error']);
const PERSONAS = ['anonymous', 'authenticated'];
/** Coverage persona: a synthetic contact holding every exported web role except Anonymous Users. */
const COVERAGE_PERSONA = 'all-roles';
const INJECTION_MARKERS = [
  { name: 'sim-static', pattern: /\/__sim-static\// },
  { name: 'sim-runtime', pattern: /data-paqvilo-mirage-runtime/ },
  { name: 'sim-trace', pattern: /<meta name="sim-trace-id"/ },
];
// An ArgumentException prints its parameter on a second line, which belongs to the message (hosted capture,
// 2026-12-05: "Value cannot be null.\r\nParameter name: key").
const INLINE_ERROR = /Liquid (?:syntax )?error: [^<\r\n]{0,200}(?:\r?\nParameter name: [^<\r\n]{0,100})?/g;
const JSON_TYPE = /^\s*(?:application|text)\/(?:[\w.-]+\+)?json\b/i;

/** Why a successful response sent as JSON does not parse; null when it does, and for any other response. */
function jsonProblem(status, contentType, body) {
  if (status < 200 || status >= 300 || status === 204 || !JSON_TYPE.test(contentType ?? '')) return null;
  try {
    JSON.parse(body);
    return null;
  } catch (error) {
    return error.message.replace(/\s+/g, ' ').slice(0, 300);
  }
}

function checkSweepSelection(options) {
  const sources = [options.site, options.source, options.project].filter(Boolean).length;
  if (sources > 1) throw new Error('Use one of --site, --source or --project.');
  if (options.source && options['source-profile']) throw new Error('--source-profile requires catalogue sources.');
  if (options.solutionRoots.length && !options.source) throw new Error('--solution-root applies to --source only.');
  if (options.persona && !['both', 'all', 'configured', COVERAGE_PERSONA, ...PERSONAS].includes(options.persona))
    throw new Error('--persona must be anonymous, authenticated, all-roles, configured, both or all.');
  if (options.corrections !== undefined) correctionSwitch(options.corrections, '--corrections');
}

function parseArgs(argv) {
  const args = parseToolArgs('render-sweep', argv);
  const options = {
    ...args,
    solutionRoots: args['solution-root'] ?? [],
    pathPrefix: args.path,
    limit: args.limit == null ? undefined : Number(args.limit),
  };
  if (args.limit != null && (!/^\d+$/.test(args.limit) || !Number.isSafeInteger(options.limit) || options.limit < 1))
    throw new Error('--limit must be a positive integer');
  checkSweepSelection(options);
  assertToolPaths('render-sweep', args);
  return options;
}

async function exists(file) {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

/** Copy the selected state and what belongs to it into a private temporary directory. */
async function isolatedState(stateFile) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pp-render-sweep-'));
  const target = path.join(directory, 'state.json');
  const source = stateFile ? path.resolve(stateFile) : null;
  const copied = Boolean(source && (await exists(source)));
  try {
    if (copied) await copyLiveState(source, target);
  } catch (error) {
    await fs.rm(directory, { recursive: true, force: true });
    throw error;
  }
  return { directory, stateFile: target, copied };
}

/** The query-string record a form page needs, or null. */
function formRecordTarget(portal, store, page) {
  const pick = (entity, parameter) => {
    if (!entity) return null;
    let mapping;
    try {
      mapping = store.resolveMapping(entity);
    } catch {
      return null;
    }
    const logicalName = mapping?.logicalName ?? entity;
    const rows = store.snapshot({ tables: [logicalName] }).tables?.[logicalName] ?? [];
    const row = rows.find((candidate) => candidate?.[mapping.idColumn]);
    return row ? { parameter: parameter || 'id', id: String(row[mapping.idColumn]), entity: logicalName } : null;
  };
  const queryRecord = (mode, sourceType, querySource) =>
    [100000001, 100000002].includes(mode) && sourceType === querySource;
  if (page.formId) {
    const form = portal.forms?.find((candidate) => candidate.id === page.formId);
    if (form) {
      const metadata = form.metadata ?? {};
      const mode = Number(portalField(metadata, 'mode') ?? 100000000);
      const sourceType = Number(portalField(metadata, 'entitysourcetype') ?? 756150001);
      if (queryRecord(mode, sourceType, 756150000))
        return pick(form.entityName, portalField(metadata, 'recordidquerystringparametername'));
    }
  }
  if (page.advancedFormId) {
    const form = portal.advancedForms?.find((candidate) => candidate.id === page.advancedFormId);
    const startId = String(portalField(form?.metadata ?? {}, 'startstep') ?? '').toLowerCase();
    const step = (portal.records ?? []).find(
      (record) => record.kind === 'advancedformstep' && String(record.id).toLowerCase() === startId,
    );
    if (step) {
      const mode = Number(portalField(step, 'mode') ?? 100000000);
      const sourceType = Number(portalField(step, 'entitysourcetype') ?? 100000001);
      if (queryRecord(mode, sourceType, 100000001))
        return pick(
          portalField(step, 'targetentitylogicalname'),
          portalField(step, 'primarykeyquerystringparametername'),
        );
    }
  }
  const table = idParameterTable(pageSources(portal, page));
  return table ? pick(table, 'id') : null;
}

function targetsForPages(portal, store, pages) {
  const targets = [];
  for (const page of pages) {
    targets.push({ page, url: page.url, derived: null });
    const record = formRecordTarget(portal, store, page);
    if (record)
      targets.push({
        page,
        url: `${page.url}?${encodeURIComponent(record.parameter)}=${encodeURIComponent(record.id)}`,
        derived: record,
      });
  }
  return targets;
}

function resultCounts(results) {
  const byStatus = {};
  for (const result of results) byStatus[result.status] = (byStatus[result.status] ?? 0) + 1;
  const byClass = {};
  for (const result of results) byClass[result.class] = (byClass[result.class] ?? 0) + 1;
  const codeCounts = {};
  for (const result of results)
    for (const diagnostic of [...result.liquidErrors, ...result.liquidNotices])
      codeCounts[diagnostic.code] = (codeCounts[diagnostic.code] ?? 0) + 1;
  return { byStatus, byClass, codeCounts };
}

const STATIC_INCLUDE = /\{%-?\s*include\s+(['"])([^'"]+)\1/g;
const ID_PARAMETER = String.raw`(?:request\s*\.\s*params|params)\s*(?:\.\s*id\b|\[\s*['"]id['"]\s*\])`;
const ENTITIES_BY_ID = new RegExp(
  String.raw`entities\s*(?:\[\s*['"]([A-Za-z_]\w*)['"]\s*\]|\.\s*([A-Za-z_]\w*))\s*\[\s*${ID_PARAMETER}\s*\]`,
  'i',
);
const FETCH_BY_ID = new RegExp(
  String.raw`<entity\s+name=["']([A-Za-z_]\w*)["'][\s\S]{0,4000}?<condition\s+attribute=["']([A-Za-z_]\w*)["']\s+operator=["']eq["']\s+value=["']\{\{\s*${ID_PARAMETER}\s*\}\}["']`,
  'i',
);

/** Sources rendered for a page: its web template, copy and statically included templates. */
function pageSources(portal, page) {
  const byName = new Map();
  for (const template of Object.values(portal.templates ?? {}))
    if (template?.name) byName.set(template.name.toLowerCase(), template);
  const pageTemplate = portal.pageTemplates?.find((candidate) => candidate.id === page.pageTemplateId);
  const queue = [portal.templates?.[pageTemplate?.webTemplateId]?.source, page.html, page.js].filter(Boolean);
  const sources = [];
  const seen = new Set();
  while (queue.length && sources.length < 200) {
    const source = queue.shift();
    sources.push(source);
    for (const match of source.matchAll(STATIC_INCLUDE)) {
      const name = match[2].toLowerCase();
      if (seen.has(name)) continue;
      seen.add(name);
      const template = byName.get(name);
      if (template?.source) queue.push(template.source);
    }
  }
  return sources;
}

/** The table a page reads with request.params.id (entities[...] or a FetchXML primary-key condition). */
export function idParameterTable(sources) {
  for (const source of sources) {
    const direct = ENTITIES_BY_ID.exec(source);
    if (direct) return direct[1] ?? direct[2];
    const fetch = FETCH_BY_ID.exec(source);
    if (fetch && fetch[2].toLowerCase() === `${fetch[1].toLowerCase()}id`) return fetch[1]; // NOSONAR: optional chaining would change the false/null result
  }
  return null;
}

/** Classify one HTTP response and the diagnostics recorded for its path. */
export function classifyResponse({ status, contentType, body, diagnostics }) {
  const html = String(body ?? '');
  const isHtml = /text\/html/i.test(contentType ?? '');
  const document = isHtml && isHtmlDocument(html);
  const injected = document
    ? []
    : INJECTION_MARKERS.filter((marker) => marker.pattern.test(html)).map((marker) => marker.name);
  const liquid = diagnostics.filter((diagnostic) => String(diagnostic.code ?? '').startsWith('liquid-'));
  const invalidJson = jsonProblem(status, contentType, html);
  return {
    ...(invalidJson ? { invalidJson } : {}),
    status,
    contentType,
    bytes: Buffer.byteLength(html),
    document,
    injected,
    inlineErrors: [...new Set((html.match(INLINE_ERROR) ?? []).map((error) => error.replace(/\r?\n/, ' ')))].slice(
      0,
      10,
    ),
    liquidErrors: liquid.filter((diagnostic) => LIQUID_ERROR_CODES.has(diagnostic.code)),
    liquidNotices: liquid.filter((diagnostic) => !LIQUID_ERROR_CODES.has(diagnostic.code)),
    otherDiagnostics: diagnostics
      .filter((diagnostic) => !String(diagnostic.code ?? '').startsWith('liquid-'))
      .map((diagnostic) => diagnostic.code),
    permissionQueries: diagnostics.filter((diagnostic) => diagnostic.code === 'PERMISSION_QUERY_ROW_MULTIPLICATION'),
  };
}

const compactDiagnostic = ({ code, message, filter, template, table }) => ({
  code,
  message: String(message ?? '')
    .replace(/\s+/g, ' ')
    .slice(0, 300),
  ...(filter ? { filter } : {}),
  ...(template ? { template } : {}),
  ...(table ? { table } : {}),
});

/** Resolve the portal under test from --site, --source or --project. */
export async function resolveTarget(options) {
  if (options.project) {
    const { loadProjectConfig, projectOrigin, projectStateFile, projectSummary } =
      await import('./lib/project-config.mjs');
    const project = await loadProjectConfig(options.project);
    const portal = project.portals.find((candidate) => candidate.id === (options.portal ?? project.defaultPortal));
    if (!portal) throw unknownPortal(project, options.portal ?? project.defaultPortal);
    return {
      id: portal.id,
      env: null,
      sourceDir: portal.sourceDir,
      solutionRoots: portal.solutionRoots ?? [],
      origin: projectOrigin(project, portal),
      deploymentProfile: portal.deploymentProfile,
      settings: [project, portal],
      stateFile:
        options.state ??
        projectStateFile(
          project,
          portal.id,
          path.join(path.dirname(project.configFile), '.paqvilo', 'simulator', 'projects'),
        ),
      preset: options.preset ?? null,
      simulatorOptions: {
        project: projectSummary(project, portal.id),
        solutionOrder: project.solutionOrder,
        environmentVariables: project.environmentVariables,
        deploymentProfiles: portal.deploymentProfiles,
        corrections: withCorrectionSwitch(portal.corrections, options.corrections),
        platform: portal.platform,
        // Observed platform behaviour recorded for the portal (lib/project-config.mjs).
        observed: portal.observed ?? null,
      },
    };
  }
  if (options.source) {
    const sourceDir = path.resolve(options.source);
    const solutionRoots = options.solutionRoots.length
      ? options.solutionRoots.map((root) => path.resolve(root))
      : await (await import('./lib/solution-roots.mjs')).discoverSolutionRoots(sourceDir);
    return {
      id: options.portal ?? path.basename(sourceDir),
      env: null,
      sourceDir,
      solutionRoots,
      origin: null,
      stateFile: options.state ?? null,
      preset: options.preset ?? null,
      simulatorOptions: {},
    };
  }
  const { loadConfig } = await import('../lense/config.mjs');
  const cfg = await loadConfig({
    site: options.site,
    env: options.env,
    'source-profile': options['source-profile'],
    ...(options.repo ? { repo: options.repo } : {}),
    ...(options.config ? { config: options.config } : {}),
  });
  const configuredRoots = cfg.mirageConfig?.solutionRoots ?? [];
  const solutionRoots = configuredRoots.length
    ? configuredRoots
    : await (await import('./lib/solution-roots.mjs')).discoverSolutionRoots(cfg.sourceDir);
  return {
    id: cfg.siteName,
    env: cfg.envName,
    sourceDir: cfg.sourceDir,
    solutionRoots,
    // What names the files that a report must not replace.
    settings: [{ configFile: cfg.configFile }, cfg.mirageConfig],
    // A live origin only for an HTTPS environment, as mirage serve does: a local sweep needs none, and a loopback
    // environment URL (a local-only site) is the runtime itself, not a live portal.
    origin: /^https:\/\//i.test(cfg.origin ?? '') ? cfg.origin : null,
    stateFile: options.state ?? catalogueStateFile(path.join(cfg.stateDir, 'simulator'), cfg, solutionRoots),
    preset: options.preset ?? cfg.mirageConfig?.preset ?? null,
    // The site's preset follows its presetMode as mirage dev does: bootstrap keeps an existing state; --preset always applies.
    presetMode: options.preset ? 'always' : (cfg.mirageConfig?.presetMode ?? 'always'),
    // Observed platform behaviour from the site's mirage settings (paqvilo.config.yml).
    simulatorOptions: {
      ...(cfg.sourceSelection
        ? { solutionOrder: cfg.mirageConfig.solutionOrder, ...selectedPluginSettings(cfg.mirageConfig) }
        : {}),
      platform: cfg.mirageConfig?.platform,
      render: cfg.mirageConfig?.render,
      deploymentProfiles: cfg.mirageConfig?.deploymentProfiles,
      corrections: withCorrectionSwitch(cfg.mirageConfig?.corrections, options.corrections),
      environmentVariables: cfg.mirageConfig?.environmentVariables,
      observed: cfg.mirageConfig?.observed ?? null,
      dataPacks: cfg.mirageConfig?.dataPacks ?? [],
    },
  };
}

/** Contact id of the synthetic signed-in personas (a role-override session, no contact row). */
const SYNTHETIC_CONTACT_ID = '00000000-0000-4000-8000-00000000a11e';

/**
 * Web-role names a persona signs in with: the exported Authenticated Users role (the flagged
 * role, else the role with that name) or, for the coverage persona, every active exported
 * role except Anonymous Users.
 */
function personaRoleNames(portal, { allRoles = false } = {}) {
  const truthy = (value) => value === true || String(value).toLowerCase() === 'true';
  const roles = (portal.records ?? []).filter(
    (record) => record.kind === 'webrole' && Number(record.statecode ?? 0) === 0,
  );
  const named = (role) =>
    String(role.name ?? '')
      .trim()
      .toLowerCase();
  const flagged = roles.filter((role) => truthy(portalField(role, 'authenticatedusersrole')));
  let selected = flagged;
  if (allRoles)
    selected = roles.filter(
      (role) => !truthy(portalField(role, 'anonymoususersrole')) && named(role) !== 'anonymous users',
    );
  else if (!flagged.length) selected = roles.filter((role) => named(role) === 'authenticated users');
  return [...new Set(selected.map((role) => String(role.name)))];
}

/**
 * Request headers that give portal requests the persona's identity. Personas change identity
 * only: the state's rows are never touched. Anonymous requests carry Fetch Metadata without a
 * session; signed-in personas carry the paqvilo-mirage-auth cookie of simulator.signIn().
 */
function personaSession(simulator, persona) {
  if (persona === 'anonymous') return { headers: { 'sec-fetch-site': 'none' }, identity: null, note: null };
  if (typeof simulator.signIn !== 'function')
    return { headers: {}, identity: null, note: 'runtime has no signIn; script requests keep the configured identity' };
  if (persona === 'configured') {
    const configured = simulator.store.snapshot({ sections: ['simulator'] }).simulator?.identity ?? null;
    const contactId = configured?.contactId ?? configured?.id ?? null;
    if (!contactId)
      return {
        headers: { 'sec-fetch-site': 'none' },
        identity: null,
        note: 'no configured contact; requests are anonymous',
      };
    let session;
    try {
      session = simulator.signIn(contactId);
    } catch (error) {
      if (error.code !== 'PERSONA_CONTACT_UNAVAILABLE') throw error;
      throw Object.assign(
        new Error(
          `Persona 'configured' cannot sign in: the state's configured contact ${contactId} is not an active local ` +
            'contact. Select an active contact as the default persona in /_sim/ (Personas), or use --persona ' +
            'authenticated or all-roles.',
        ),
        { code: error.code },
      );
    }
    return { headers: { cookie: session.cookieHeader }, identity: session.identity ?? configured, note: null };
  }
  const roles = personaRoleNames(simulator.portal, { allRoles: persona === COVERAGE_PERSONA });
  const session = simulator.signIn(SYNTHETIC_CONTACT_ID, { roles });
  return {
    headers: { cookie: session.cookieHeader },
    identity: session.identity ?? { contactId: SYNTHETIC_CONTACT_ID, roles },
    note: roles.length ? null : 'no exported Authenticated Users role',
  };
}

/** Run `sweep` against a simulator over a private copy of the state, then remove the copy. */
async function withSimulator(target, sweep) {
  const { createSimulator } = await import('./server.mjs');
  const isolated = await isolatedState(target.stateFile);
  let simulator;
  try {
    simulator = await createSimulator({
      sourceDir: target.sourceDir,
      stateFile: isolated.stateFile,
      origin: target.origin,
      solutionRoots: target.solutionRoots,
      deploymentProfile: target.deploymentProfile,
      watch: false,
      port: 0,
      ...target.simulatorOptions,
    });
    // Personas change identity only; a preset is applied when --preset (or the site, unless its presetMode is
    // bootstrap and the state already exists) asks for it.
    const preset = target.presetMode === 'bootstrap' && isolated.copied ? null : (target.preset ?? null);
    if (preset) await simulator.applyPreset(preset);
    // Every run has the same sources, so the last one says it for the report.
    target.corrections = simulator.state({ summary: true }).status.corrections;
    const state = { source: target.stateFile ? path.resolve(target.stateFile) : null, copied: isolated.copied, preset };
    return await sweep(simulator, state);
  } finally {
    await simulator?.close();
    await fs.rm(isolated.directory, { recursive: true, force: true });
  }
}

/** Request one target and classify the response with the diagnostics recorded for its path. `page` is its exported page. */
async function requestTarget(simulator, url, headers, page) {
  const requestStarted = new Date().toISOString();
  let status = 0;
  let contentType = null;
  let body = '';
  let failure = null;
  let route = null;
  let empty = false;
  try {
    const response = await fetch(simulator.url + url, {
      redirect: 'manual',
      headers,
      signal: AbortSignal.timeout(180_000),
    });
    status = response.status;
    contentType = response.headers.get('content-type');
    route = response.headers.get('x-sim-route');
    empty = response.headers.get('x-sim-content') === 'empty';
    body = await response.text();
  } catch (error) {
    failure = error.message;
  }
  const pathname = new URL(url, 'http://local.invalid').pathname; // NOSONAR: reserved or loopback placeholder host, not a real transport
  const recorded = await (await fetch(`${simulator.url}/__sim/api/diagnostics`)).json();
  const diagnostics = (recorded.diagnostics ?? []).filter(
    (diagnostic) => diagnostic.path === pathname && (diagnostic.lastTime ?? diagnostic.time) >= requestStarted,
  );
  const classified = classifyResponse({ status, contentType, body, diagnostics });
  const result = {
    ...(failure ? { failure } : {}),
    ...classified,
    liquidErrors: classified.liquidErrors.map(compactDiagnostic),
    liquidNotices: classified.liquidNotices.map(compactDiagnostic),
  };
  const missing = page ? missingParameters(pageSources(simulator.portal, page), url) : [];
  result.class = answerClass(result, { body, route, empty, missing });
  if (result.class === 'needs-input') result.missingParameters = missing;
  return { body, result };
}

/** The summary of one run over its results, shared by the page runs and the case run. */
function runReport(results, { persona, started, ...run }) {
  const { byStatus, byClass, codeCounts } = resultCounts(results);
  const failing = (outcome) => results.filter((result) => resultOutcomes(result).includes(outcome));
  return {
    persona,
    ...run,
    durationMs: Date.now() - started,
    requests: results.length,
    byStatus,
    byClass,
    liquidDiagnosticCounts: codeCounts,
    permissionQueries: results.flatMap((result) =>
      (result.permissionQueries ?? []).map((diagnostic) => ({ ...diagnostic, path: result.url })),
    ),
    liquidErrorPages: failing('liquid-error').map((result) => result.url),
    injectedNonDocuments: failing('injected').map((result) => ({ url: result.url, markers: result.injected })),
    invalidJsonResponses: failing('invalid-json').map((result) => ({ url: result.url, error: result.invalidJson })),
    failures: results
      .filter((result) =>
        resultOutcomes(result).some((outcome) => ['request-failed', 'server-error'].includes(outcome)),
      )
      .map((result) => ({ url: result.url, status: result.status, failure: result.failure ?? null })),
    results,
  };
}

/** The pages a run sweeps, and those --published-only leaves out. */
function selectedPages(portal, options) {
  const matching = portal.pages
    .filter(
      (page) =>
        page.url && (!options.pathPrefix || page.url.toLowerCase().startsWith(options.pathPrefix.toLowerCase())),
    )
    .sort((a, b) => a.url.localeCompare(b.url));
  if (!options['published-only']) return { pages: matching, skipped: null };
  return {
    pages: matching.filter((page) => isPublishedPage(portal, page)),
    skipped: matching.filter((page) => !isPublishedPage(portal, page)).map((page) => page.url),
  };
}

const identitySummary = (identity) =>
  identity ? { authenticated: Boolean(identity.id || identity.contactId), roles: identity.roles ?? [] } : null;

async function sweepPersona(target, persona, options) {
  const started = Date.now();
  return withSimulator(target, async (simulator, state) => {
    const session = await personaSession(simulator, persona); // NOSONAR: await kept: the value may be a thenable and timing matters
    const portal = simulator.portal;
    const { pages, skipped } = selectedPages(portal, options);
    const targets = targetsForPages(portal, simulator.store, pages);
    const limited = Number.isInteger(options.limit) && options.limit > 0 ? targets.slice(0, options.limit) : targets;
    const results = [];
    for (const request of limited) {
      const { body, result } = await requestTarget(simulator, request.url, session.headers, request.page);
      results.push({
        url: request.url,
        page: request.page.name,
        pageId: request.page.id,
        derivedRecord: request.derived,
        ...(options.keepBodies ? retainedResponseBody(body, result.contentType) : {}),
        ...result,
      });
    }
    return runReport(results, {
      persona,
      started,
      personaNote: session.note,
      state,
      identity: identitySummary(session.identity),
      pages: pages.length,
      ...(skipped ? { skippedUnpublished: skipped } : {}),
      inventory: persona === personasToRun(options)[0] ? await inventoryPortal(portal) : null,
    });
  });
}

/** The web-role names of a case in their exported spelling; an unknown name is refused with the exported ones. */
function caseRoleNames(portal, roles) {
  const exported = [
    ...new Set(
      (portal.records ?? [])
        .filter((record) => record.kind === 'webrole' && Number(record.statecode ?? 0) === 0)
        .map((record) => String(record.name ?? '')),
    ),
  ];
  return roles.map((role) => {
    const found = exported.find((name) => name.trim().toLowerCase() === role.trim().toLowerCase());
    if (!found)
      throw new Error(
        `Case role "${role}" is not an exported web role (${exported.join(', ') || 'none exported'}) or a persona ` +
          `(${[...PERSONAS, COVERAGE_PERSONA, 'configured'].join(', ')}).`,
      );
    return found;
  });
}

/** The session and label a case's `role` signs in with: a persona, or a contact holding the named web roles. */
async function caseSession(simulator, roles) {
  const [first] = roles.map((role) => role.toLowerCase());
  const persona = first === 'anonymous users' ? 'anonymous' : first;
  if (roles.length === 1 && [...PERSONAS, COVERAGE_PERSONA, 'configured'].includes(persona))
    return { ...personaSession(simulator, persona), label: persona };
  const names = caseRoleNames(simulator.portal, roles);
  const session = simulator.signIn(SYNTHETIC_CONTACT_ID, { roles: names });
  return { headers: { cookie: session.cookieHeader }, label: names.join(', ') };
}

/** The declared cases, each requested with its query and identity, on their own copy of the state. */
async function sweepCases(target, cases, options) {
  const started = Date.now();
  return withSimulator(target, async (simulator, state) => {
    const sessions = new Map();
    const results = [];
    for (const [index, entry] of cases.entries()) {
      const key = JSON.stringify(entry.roles);
      if (!sessions.has(key)) sessions.set(key, await caseSession(simulator, entry.roles));
      const session = sessions.get(key);
      const url = entry.query ? `${entry.route}?${entry.query}` : entry.route;
      const page = simulator.portal.pages.find((item) => item.url?.toLowerCase() === entry.route.toLowerCase());
      const { body, result } = await requestTarget(simulator, url, session.headers, page);
      results.push({
        url,
        page: page?.name ?? null,
        pageId: page?.id ?? null,
        derivedRecord: null,
        case: index,
        role: session.label,
        expect: entry.expect,
        expectation: unmetExpectations(entry.expect, { status: result.status, class: result.class, body }),
        ...(options.keepBodies ? retainedResponseBody(body, result.contentType) : {}),
        ...result,
      });
    }
    return {
      ...runReport(results, {
        persona: 'cases',
        started,
        personaNote: null,
        state,
        identity: null,
        pages: new Set(cases.map((entry) => entry.route.toLowerCase())).size,
      }),
      unmetExpectations: results
        .filter((result) => result.expectation.length)
        .map((result) => ({ url: result.url, role: result.role, problems: result.expectation })),
    };
  });
}

const personasToRun = (options) => {
  if (options.persona === 'both') return PERSONAS;
  if (options.persona === 'all') return [...PERSONAS, COVERAGE_PERSONA];
  return [options.persona ?? 'anonymous'];
};

const SWEEP_REPORT_FILES = ['render-sweep.json', 'render-sweep.txt', 'summary.json'];

/** Keep every sweep report outside the swept sources and the installed package, as the other report tools do. */
async function assertSweepOutput(options, target) {
  await Promise.all(
    SWEEP_REPORT_FILES.map((file) =>
      assertReportOutput(path.join(options.out, file), {
        sourceRoots: [target.sourceDir, ...target.solutionRoots, target.simulatorOptions?.selectedPluginRoot],
        inputFiles: [options.config, options.project, options.cases, options.expectations],
      }),
    ),
  );
  await assertKeepsInputs(
    SWEEP_REPORT_FILES.map((file) => path.join(options.out, file)),
    [target.stateFile, ...(await siteInputFiles(target.simulatorOptions, ...(target.settings ?? [])))],
  );
  assertProjectOutput(path.resolve(options.out));
}

export async function renderSweep(options) {
  const target = await resolveTarget(options);
  if (options.out) await assertSweepOutput(options, target);
  const cases = options.cases ? await loadSweepCases(options.cases) : null;
  const expectations = options.expectations ? await loadSweepExpectations(options.expectations) : null;
  // The cases run first: a case naming an unknown web role stops the sweep before the pages are requested.
  const caseRun = cases ? await sweepCases(target, cases, options) : null;
  const personas = personasToRun(options);
  const runs = [];
  for (const persona of personas) runs.push(await sweepPersona(target, persona, options));
  if (caseRun) runs.push(caseRun);
  const inventory = runs.find((run) => run.inventory)?.inventory ?? null;
  for (const run of runs) delete run.inventory;
  const report = {
    portal: target.id,
    env: target.env,
    sourceDir: target.sourceDir,
    solutionRoots: target.solutionRoots,
    corrections: target.corrections,
    inventory: inventory && {
      sources: inventory.sources,
      unsupported: inventory.unsupported,
      unknownFilters: inventory.unknownFilters,
      unknownTags: inventory.unknownTags,
      missingIncludes: inventory.missingIncludes,
      syntaxErrors: inventory.syntaxErrors,
    },
    runs,
  };
  report.summary = runs.map((run) => ciSummary(report, run));
  if (expectations) report.baseline = sweepBaseline(report, expectations, options);
  return report;
}

/** The comparison of a finished sweep with its --expectations file. */
function sweepBaseline(report, expectations, options) {
  return {
    file: path.resolve(options.expectations),
    ...compareBaseline(expectations, {
      runs: report.runs,
      ran: report.runs.flatMap((run) => [run.persona, ...run.results.map((result) => result.role ?? run.persona)]),
      narrowed: Boolean(options.pathPrefix || options.limit),
      skipped: [...new Set(report.runs.flatMap((run) => run.skippedUnpublished ?? []))],
      unsupported: [...new Set((report.inventory?.unsupported ?? []).map((construct) => construct.name))],
    }),
  };
}

/** One CI line per persona: request and status counts, Liquid errors and unsupported constructs. */
export function ciSummary(report, run) {
  return {
    portal: report.portal,
    persona: run.persona,
    ...(run.personaNote ? { note: run.personaNote } : {}),
    ...(report.corrections?.configured ? { corrections: correctionsStamp(report.corrections) } : {}),
    pages: run.pages,
    requests: run.requests,
    statuses: run.byStatus,
    classes: run.byClass,
    liquidErrorPages: run.liquidErrorPages.length,
    liquidErrors: Object.entries(run.liquidDiagnosticCounts)
      .filter(([code]) => LIQUID_ERROR_CODES.has(code))
      .reduce((sum, [, count]) => sum + count, 0),
    unknownFilterUses: run.liquidDiagnosticCounts['liquid-unknown-filter'] ?? 0,
    missingTemplateUses: run.liquidDiagnosticCounts['liquid-template-not-found'] ?? 0,
    unsupported: report.inventory?.unsupported.length ?? null,
    authoredSyntaxErrors: report.inventory?.syntaxErrors.length ?? null,
    permissionRowMultiplication: run.permissionQueries ?? [],
    injectedNonDocuments: run.injectedNonDocuments.length,
    ...(run.invalidJsonResponses?.length ? { invalidJsonResponses: run.invalidJsonResponses.length } : {}),
    failures: run.failures.length,
    ...(run.unmetExpectations ? { unmetExpectations: run.unmetExpectations.length } : {}),
  };
}

function summarize(report) {
  const lines = [];
  const envSuffix = report.env ? `/${report.env}` : '';
  lines.push(`Render sweep: ${report.portal}${envSuffix} (${report.sourceDir})`);
  if (report.inventory)
    lines.push(
      `Inventory: ${report.inventory.sources.total} Liquid sources, unsupported ${report.inventory.unsupported.length}, unknown filters ${report.inventory.unknownFilters.join(', ') || 'none'}, missing includes ${report.inventory.missingIncludes.length}, authored syntax errors ${report.inventory.syntaxErrors.length}`,
    );
  if (report.corrections.line) lines.push(report.corrections.line);
  for (const run of report.runs) appendRunSummary(lines, run);
  if (report.baseline) lines.push(...baselineLines(report.baseline));
  return lines.join('\n');
}

function runIdentity(run) {
  if (run.unmetExpectations) return 'per case role';
  if (!run.identity?.authenticated) return 'anonymous';
  return `contact with roles ${run.identity.roles.join(', ') || 'from memberships'}`;
}

function appendRunSummary(lines, run) {
  const personaNote = run.personaNote ? ` (${run.personaNote})` : '';
  lines.push(`-- persona ${run.persona}${personaNote}`);
  const stateSource = run.state.copied ? `copy of ${run.state.source}` : 'fresh';
  const presetText = run.state.preset ? `, preset ${run.state.preset}` : '';
  const identityText = runIdentity(run);
  lines.push(
    `State: ${stateSource}${presetText}; identity ${identityText}`,
    `Pages: ${run.pages}, requests: ${run.requests}, ${(run.durationMs / 1000).toFixed(1)} s`,
    `Status: ${Object.entries(run.byStatus)
      .map(([status, count]) => `${status} x${count}`)
      .join(', ')}`,
    `Answers: ${Object.entries(run.byClass)
      .map(([name, count]) => `${name} x${count}`)
      .join(', ')}`,
    `Liquid diagnostics: ${
      Object.entries(run.liquidDiagnosticCounts)
        .map(([code, count]) => `${code} x${count}`)
        .join(', ') || 'none'
    }`,
    `Pages with Liquid errors: ${run.liquidErrorPages.length}`,
  );
  for (const url of run.liquidErrorPages.slice(0, 40)) {
    const result = run.results.find((entry) => entry.url === url);
    lines.push(`  ${url}: ${[...new Set(liquidErrorTexts(result))].slice(0, 3).join(' | ')}`);
  }
  appendAnswers(lines, run);
  if (run.skippedUnpublished) lines.push(`Unpublished pages skipped: ${run.skippedUnpublished.length}`);
  if (run.unmetExpectations) {
    lines.push(`Cases with unmet expectations: ${run.unmetExpectations.length}`);
    for (const entry of run.unmetExpectations.slice(0, 40))
      lines.push(`  ${entry.url} (${entry.role}): ${entry.problems.join('; ')}`);
  }
  lines.push(`Non-document responses with local injection: ${run.injectedNonDocuments.length}`);
  for (const entry of run.injectedNonDocuments) lines.push(`  ${entry.url}: ${entry.markers.join(', ')}`);
  lines.push(`JSON responses that do not parse: ${run.invalidJsonResponses.length}`);
  for (const entry of run.invalidJsonResponses.slice(0, 40)) lines.push(`  ${entry.url}: ${entry.error}`);
  lines.push(`Failures (5xx or request errors): ${run.failures.length}`);
  for (const entry of run.failures.slice(0, 40)) {
    const failureText = entry.failure ?? `HTTP ${entry.status}`;
    lines.push(`  ${entry.url}: ${failureText}`);
  }
}

/** The answers that no failure list names although the visitor got nothing to read. */
function appendAnswers(lines, run) {
  const answered = (name) => run.results.filter((result) => result.class === name);
  const needsInput = answered('needs-input');
  if (needsInput.length) lines.push(`Pages that need input: ${needsInput.length}`);
  for (const { url, missingParameters: names } of needsInput.slice(0, 40))
    lines.push(`  ${url}: without ${names.join(', ')}`);
  const empty = answered('empty');
  if (empty.length) lines.push(`Pages without content: ${empty.length}`);
  for (const { url } of empty.slice(0, 40)) lines.push(`  ${url}`);
}

async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(mirageToolHelp('render-sweep').trimEnd());
    return 0;
  }
  if (!options.site && !options.source && !options.project) throw new Error(mirageToolUsage('render-sweep'));
  const report = await renderSweep(options);
  const summary = summarize(report);
  if (options.out) {
    await fs.mkdir(options.out, { recursive: true });
    await fs.writeFile(path.join(options.out, 'render-sweep.json'), JSON.stringify(report, null, 2));
    await fs.writeFile(path.join(options.out, 'render-sweep.txt'), `${summary}\n`);
    await fs.writeFile(path.join(options.out, 'summary.json'), JSON.stringify(ciLines(report), null, 2));
  }
  const exitCode = sweepExitCode(report, options);
  if (options.json) console.log(JSON.stringify(reportResult(report, exitCode === 0), null, 2));
  else if (options.ci) for (const line of ciLines(report)) console.log(JSON.stringify(line));
  else console.log(printableText(summary));
  if (exitCode === 2)
    console.error('render-sweep --strict selected no page: check --path, --limit and the site or source.');
  return exitCode;
}

const SOURCE_SELECTION = 'an options object with one of site, source or project';
const PROGRAM_OPTIONS = [
  'site',
  'env',
  'config',
  'repo',
  'sourceProfile',
  'source',
  'solutionRoots',
  'project',
  'portal',
  'persona',
  'preset',
  'corrections',
  'state',
  'path',
  'limit',
  'publishedOnly',
  'cases',
  'expectations',
  'strict',
  'keepBodies',
];

/**
 * `renderSweep` of paqvilo/mirage/acceptance: the report of the command with `ok`, which says whether the command
 * would exit with 0. The options are those of the command in camel case; no report file is written.
 */
export async function sweepForProgram(options = requiredArgument('renderSweep(options)', SOURCE_SELECTION)) {
  assertKnownOptions('renderSweep(options)', options, PROGRAM_OPTIONS);
  const { path: pathPrefix, sourceProfile, publishedOnly, solutionRoots = [], ...rest } = options;
  const selected = {
    ...rest,
    solutionRoots,
    pathPrefix,
    'source-profile': sourceProfile,
    'published-only': publishedOnly,
  };
  if (!Array.isArray(solutionRoots))
    throw new TypeError('renderSweep(options): solutionRoots must be a list of paths.');
  checkSweepSelection(selected);
  if (!selected.site && !selected.source && !selected.project)
    requiredArgument('renderSweep(options)', SOURCE_SELECTION);
  if (selected.limit !== undefined && !(Number.isSafeInteger(selected.limit) && selected.limit > 0))
    throw new Error('limit must be a positive integer.');
  assertToolPaths('render-sweep', { ...selected, 'solution-root': solutionRoots });
  const report = await renderSweep(selected);
  return { ...report, ok: sweepExitCode(report, selected) === 0 };
}

/** 2 when --strict selected no page, 1 when the sweep failed, else 0. */
function sweepExitCode(report, options) {
  const pageRuns = report.runs.filter((run) => !run.unmetExpectations);
  if (options.strict && pageRuns.reduce((sum, run) => sum + run.pages, 0) === 0) return 2;
  return sweepFailed(report, options) ? 1 : 0;
}

/** The --ci lines: one per run, and with --expectations one for the baseline comparison. */
function ciLines(report) {
  if (!report.baseline) return report.summary;
  const { file, known, unexpected, stale, notChecked, changed } = report.baseline;
  const counts = {
    known: known.length,
    unexpected,
    stale,
    ...(changed ? { changed } : {}),
    notChecked: notChecked.length,
  };
  return [...report.summary, { portal: report.portal, baseline: file, ...counts }];
}

/**
 * A baseline is strict both ways: a failure it does not list and a listed failure that is gone both fail, and so does an
 * answer of another class than its pin. Without one, an unmet case expectation always fails, and the other findings fail with --strict.
 */
function sweepFailed(report, options) {
  if (report.baseline) {
    const { unexpected, stale, changed = [] } = report.baseline;
    return Boolean(unexpected.length || stale.length || changed.length);
  }
  if (report.runs.some((run) => run.unmetExpectations?.length)) return true;
  return Boolean(
    options.strict &&
    (report.runs.some(
      (run) =>
        run.liquidErrorPages.length ||
        run.injectedNonDocuments.length ||
        run.invalidJsonResponses.length ||
        run.failures.length,
    ) ||
      report.inventory?.unsupported.length),
  );
}

if (startedAsProgram(import.meta.url))
  /* NOSONAR: module-level promise chain must not block evaluation */ main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      reportCliError(error);
      process.exitCode = 2;
    },
  );
