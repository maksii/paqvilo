// `paqvilo list`: the sites and environments that can be chosen, and what is in effect now.
import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import {
  loadCatalogue,
  resolveConfig,
  resolveDevTargets,
  ENV_SETTINGS,
  resolveMirageConfig,
  mirageOnlySite,
  sourceEnvironment,
  catalogueOptions,
} from '../config.mjs';
import { applyProjectPort } from '../dev-targets.mjs';
import { hasSourceProfiles, sourceSelectionText, selectedPluginBuilds } from '../source-reports.mjs';
import { printable } from '../printable.mjs';
import { detectFormat } from '../portal-model.mjs';
import { browserProfileInfo, validateBrowserProfile } from '../browser-profile.mjs';
import { catalogueReport, siteSolutionRoots } from '../resolved-catalogue.mjs';
import { scanSolutionSources } from '../../mirage/lib/solution-schema.mjs';
import { currentInventory, inventoryCounts } from '../../mirage/lib/solution-inventory.mjs';
import { miragePaths } from '../../mirage/lib/source-state.mjs';
import { GIT_HANG_GUARD_MS, GIT_MISSING_MESSAGE, gitAnswered, gitMissing } from '../git.mjs';
import { paqviloCommand } from '../command-hint.mjs';
import { canonicalPath, nearestRealPath, samePath } from '../local-file.mjs';
import { findingSummary, fittingEntries, plural, summaryLines } from '../findings.mjs';

const chooseLazily = (condition, yes, no) => {
  if (condition()) return yes();
  return no();
};

// Catalogue URLs and first-tab paths may contain private query values. They are
// displayed for selection, but the query itself is not needed to identify them.
// Userinfo (user:password@) is never displayed; a URL that does not parse is replaced by a marker.
function displayLocation(value) {
  if (typeof value !== 'string') return value;
  if (value.includes('://')) {
    let url;
    try {
      url = new URL(value);
    } catch {
      return '[redacted URL]';
    }
    if (url.username || url.password) {
      url.username = '';
      url.password = '';
      value = url.toString();
    }
  }
  const query = value.indexOf('?');
  const fragment = value.indexOf('#');
  const end = [query, fragment].filter((index) => index >= 0).reduce((a, b) => Math.min(a, b), value.length);
  return value.slice(0, end) + (query >= 0 && (fragment < 0 || query < fragment) ? '?[redacted]' : '');
}

const TOPLEVEL = ['rev-parse', '--show-toplevel'];
const toplevelOptions = (startDir) => ({
  cwd: startDir,
  // The variables a Git hook sets would name another repository. The ceiling stays: it is the user's own limit on how
  // far up Git looks, and the Solution discovery and the baseline follow it too (git.mjs).
  env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_(?!CEILING_DIRECTORIES$)/i.test(key))),
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'ignore'],
  windowsHide: true,
  timeout: GIT_HANG_GUARD_MS,
});
/**
 * The folder to look below when Git gave no repository root. Git answered that this is no repository: look below the
 * start folder only. Without an answer the repository root is unknown, and searching a different root would list
 * different extracts.
 */
function withoutToplevel(startDir, error) {
  if (gitMissing(error)) throw new Error(GIT_MISSING_MESSAGE, { cause: error });
  if (!gitAnswered(error))
    throw new Error(`Git did not answer where the repository of ${startDir} starts (${error.code ?? error.signal})`, {
      cause: error,
    });
  return startDir;
}

/** Portal extracts in the repository, whether configured or not. */
export function discoverExtracts(startDir) {
  // A checkout folder that does not exist (not cloned yet, or a mistyped path) holds no extracts.
  if (!fs.existsSync(startDir)) return [];
  let root;
  try {
    /* NOSONAR */ root = execFileSync('git', TOPLEVEL, toplevelOptions(startDir)).trim();
  } catch (error) {
    root = withoutToplevel(startDir, error);
  }
  return extractsBelow(root);
}

/**
 * Where the repository of `startDir` starts, as discoverExtracts asks Git, without holding the listing until Git has
 * answered: the question is put when the command begins and its answer is read where the extracts are listed. Null for
 * a folder that does not exist.
 */
function repositoryStart(startDir) {
  if (!fs.existsSync(startDir)) return Promise.resolve(null);
  const asked = new Promise((resolve, reject) => {
    /* NOSONAR */ execFile('git', TOPLEVEL, toplevelOptions(startDir), (error, stdout) => {
      if (!error) return resolve(stdout.trim());
      // A command that outlasted its guard was ended: the synchronous question names the guard.
      if (error.killed && error.code == null) error.code = 'ETIMEDOUT';
      try {
        resolve(withoutToplevel(startDir, error));
      } catch (refusalError) {
        reject(refusalError);
      }
    });
  });
  // A listing that fails before it reads the answer leaves no unhandled rejection.
  asked.catch(() => {});
  return asked;
}

function extractsBelow(root) {
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 4) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (detectFormat(dir)) {
      found.push(path.resolve(dir));
      return;
    }
    for (const e of entries) {
      if (e.isDirectory() && !/^(?:node_modules|\.git|\.paqvilo|\.vscode)$/.test(e.name))
        walk(path.join(dir, e.name), depth + 1);
    }
  };
  walk(root, 0);
  return found;
}

function mirageText(resolved, rel, { port = true } = {}) {
  return [
    resolved.project ? `project ${rel(resolved.project)}` : null,
    resolved.solutionRoots.length ? `${resolved.solutionRoots.length} Solution root(s)` : null,
    resolved.dataPacks.length ? `${resolved.dataPacks.length} data pack(s)` : null,
    resolved.preset ? `preset ${resolved.preset}` : null,
    port && resolved.port !== null ? `port ${resolved.port}` : null,
  ]
    .filter(Boolean)
    .join(', ');
}

function listSites(catalogue) {
  const rel = (dir) => path.relative(catalogue.configDir, dir).replaceAll('\\', '/') || '.';
  const mirageOf = (site) => ({
    configured: site.mirage ?? null,
    resolved: resolveMirageConfig(site.mirage, {
      configDir: catalogue.configDir,
      sourceRoot: catalogue.sourceRoot,
      sourceDir: site.sourceDir,
    }),
  });
  const sites = Object.entries(catalogue.sites).map(([name, site]) => ({
    name,
    source: site.sourceDir,
    format: site.sourceDir ? detectFormat(site.sourceDir) : null,
    defaultEnv: site.defaultEnv ?? Object.keys(site.environments)[0] ?? null,
    environments: Object.entries(site.environments).map(([env, e]) => ({
      name: env,
      ...e,
      url: displayLocation(e.url),
      ...(e.startPath !== undefined ? { startPath: displayLocation(e.startPath) } : {}),
    })),
    mirage: mirageOf(site),
    mirageOnly: mirageOnlySite(site),
  }));
  return { sites, rel };
}

// Reuse targets already checked by loadDevTargets. A missing worktree in another
// environment is useful to show, but does not prevent listing the selected one.
async function profileDetails(catalogue, site, env, args, targets) {
  if (!env)
    return (await import('../standalone-mirage.mjs')).standaloneCatalogueConfiguration(catalogue, site.name, args);
  const target = targets.find((item) => !item.customOrigin && item.siteName === site.name && item.envName === env.name);
  return target ?? resolveConfig(catalogue, { ...args, site: site.name, env: env.name }, { checkSource: false });
}

async function describeProfile(site, cfg) {
  site.source = cfg.sourceDir;
  site.format = cfg.sourceDir ? detectFormat(cfg.sourceDir) : null;
  site.sourceSelection = cfg.sourceSelection;
  site.mirage.resolved = cfg.mirageConfig;
  site.pluginBuilds = await selectedPluginBuilds(cfg);
}

async function describeEnvironment(catalogue, site, env, current, { args, targets, checked, initial }) {
  try {
    const overrides = current ? args : {};
    const cfg = current && initial ? initial : await profileDetails(catalogue, site, env, overrides, targets);
    if (env)
      Object.assign(env, {
        source: cfg.sourceDir,
        sourceSelection: cfg.sourceSelection,
        solutionRoots: cfg.mirageConfig.solutionRoots,
      });
    if (!current) return;
    checked.set(site.name, cfg);
    await describeProfile(site, cfg);
  } catch (error) {
    if (env) env.sourceError = error.message;
    if (!current) return;
    site.sourceError = error.message;
    if (!checked.has(site.name)) {
      // An unavailable selection must not look like a fallback to the ordinary checkout.
      site.source = null;
      site.format = null;
      site.mirage.resolved = null;
    }
  }
}

async function describeSiteSources(catalogue, site, context) {
  const { args, initial } = context;
  const declared = catalogue.sites[site.name];
  if (!hasSourceProfiles(declared) && args['source-profile'] === undefined) return;
  site.sourceProfiles = Object.keys(declared.sourceProfiles ?? {});
  if (site.mirageOnly) return describeEnvironment(catalogue, site, null, true, context);
  const selected = initial?.envName ?? sourceEnvironment(site.name, declared, catalogue.settings, args);
  const active = !initial?.customOrigin && site.environments.find((env) => env.name === selected);
  for (const env of site.environments) await describeEnvironment(catalogue, site, env, env === active, context);
  // A custom URL is a target, but not an entry in the catalogue.
  if (initial && !active) await describeEnvironment(catalogue, site, null, true, context);
}

/**
 * The Solution roots a start reads, for every site whose settings list none: the ones found beside its checkout, as the
 * paths section reports them (siteSolutionRoots). The selection in effect gets the roots of its own checkout. A
 * discovery that fails leaves the settings as they are; the paths section reports its error.
 */
async function describeSolutionRoots(sites, inEffect, found) {
  const withRoots = async (sourceDir, mirageConfig) => {
    if (!sourceDir || !mirageConfig || mirageConfig.project) return mirageConfig;
    try {
      const { roots, source } = await siteSolutionRoots({ sourceDir, mirageConfig }, found);
      return source === 'discovered' ? { ...mirageConfig, solutionRoots: roots } : mirageConfig;
    } catch {
      return mirageConfig;
    }
  };
  for (const site of sites)
    if (!site.sourceError) site.mirage.resolved = await withRoots(site.source, site.mirage.resolved);
  // The selection in effect stays the object it is: the coverage section finds its target by it.
  if (inEffect) inEffect.mirageConfig = await withRoots(inEffect.sourceDir, inEffect.mirageConfig);
}

async function scanSiteInventories(sites, cacheFile, writesFiles) {
  for (const site of sites) {
    if (site.sourceError) continue;
    const roots = site.mirage.resolved.solutionRoots;
    if (!roots.length) continue;
    try {
      const scan = await scanSolutionSources(roots, {
        cacheFile,
        order: site.mirage.resolved.solutionOrder ?? 'derived',
      });
      try {
        if (await scan.cache?.save({ prune: false })) writesFiles.add(cacheFile);
      } catch {
        /* the cache only saves parsing time */
      }
      const inventory = currentInventory(scan.inventory);
      site.inventory = {
        level: 'inventory',
        counts: inventoryCounts(inventory),
        components: inventory.length,
        cache: scan.cache?.stats ?? null,
      };
    } catch (error) {
      site.inventory = { error: error.message };
    }
  }
}

function listCoverage(inEffect, targets, sites, args, catalogue, problem) {
  return {
    mode: inEffect?.portals ?? args.portals ?? catalogue.settings.values.PAQVILO_PORTALS ?? catalogue.root.portals,
    ready: !problem,
    configuredTargetCount: sites.reduce((count, site) => count + site.environments.length, 0),
    targets: targets.map((target) => ({
      site: target.siteName,
      env: target.envName,
      origin: target.origin,
      source: target.sourceDir,
      sourceSelection: target.sourceSelection,
      scope: target.site.scope,
      baseline: target.site.markup.baseline,
      startPath: displayLocation(target.site.startPath),
      caution: target.caution,
      initial: target === inEffect,
    })),
  };
}

function safeSettings(catalogue) {
  return Object.fromEntries(
    Object.entries(catalogue.settings.values).map(([key, value]) => [
      key,
      key === 'PAQVILO_START_PATH' || (typeof value === 'string' && value.includes('://'))
        ? displayLocation(value)
        : value,
    ]),
  );
}

function listProfileMode(browser) {
  return chooseLazily(
    () => browser.cdpUrl,
    () => 'attached',
    () =>
      chooseLazily(
        () => browser.userDataDir,
        () => 'external',
        () =>
          chooseLazily(
            () => browser.profile,
            () => 'named',
            () => 'default',
          ),
      ),
  );
}

function printListJson({
  usable,
  problemCode,
  problem,
  writesFiles,
  catalogue,
  resolved,
  sites,
  inEffect,
  profileInfo,
  coverage,
  settings,
  args,
  unconfigured,
}) {
  const { problem: profileProblem = null, ...profile } = profileInfo ?? {};
  console.log(
    JSON.stringify(
      {
        schemaVersion: 1,
        command: 'list',
        ok: usable,
        errors: usable ? [] : [{ code: problemCode, message: problem ?? 'No usable site and environment' }],
        offline: true,
        writesFiles: [...writesFiles],
        sourceRoot: catalogue.sourceRoot,
        resolved,
        sites,
        inEffect: inEffect && {
          site: inEffect.siteName,
          env: inEffect.envName,
          url: inEffect.origin,
          source: inEffect.sourceDir,
          sourceSelection: inEffect.sourceSelection,
          scope: inEffect.site.scope,
          baseline: inEffect.site.markup.baseline,
          portals: inEffect.portals,
          browser: {
            channel: inEffect.browser.channel,
            headless: inEffect.browser.headless,
            debugPort: inEffect.browser.debugPort,
            bypassCSP: inEffect.browser.bypassCSP,
            mode: inEffect.browser.cdpUrl ? 'attach' : 'launch',
            profileMode: listProfileMode(inEffect.browser),
            profile: inEffect.browser.profile,
            profileDir: inEffect.browser.profileDir,
            userDataDir: inEffect.browser.userDataDir,
            profileDirectory: inEffect.browser.profileDirectory,
            profileInfo: profile,
            profileProblem,
          },
          agent: inEffect.agent,
          mirage: inEffect.mirageConfig,
          panel: inEffect.panel,
          liveReload: inEffect.liveReload,
          sourceMaps: inEffect.sourceMaps,
          editor: inEffect.editor,
          chosen: inEffect.chosen,
        },
        coverage,
        problem,
        settings,
        ...(args.settings
          ? {
              supportedSettings: {
                ...ENV_SETTINGS,
                'PAQVILO_<SITE>_SOURCE': 'sources folder of a site (overrides the catalogue; a new name adds a site)',
                'PAQVILO_<SITE>_ENV_<NAME>': 'adds an environment to a site',
              },
            }
          : {}),
        unconfigured,
      },
      null,
      2,
    ),
  );
}

/** What is wrong with the selection, the sources of every site and the browser profile, each message once. */
function listFindings({ usable, problem, problemCode, sites, profileInfo }) {
  const selection = usable ? null : (problem ?? 'No usable site and environment');
  const found = [
    [problemCode, selection],
    ...sites.flatMap((site) => [
      ['source_unavailable', site.sourceError],
      ...site.environments.map((env) => ['source_unavailable', env.sourceError]),
      ['inventory_failed', site.inventory?.error],
    ]),
    ['browser_profile', profileInfo?.problem],
  ].filter(([, message]) => message);
  const seen = new Map(found.toReversed().map(([code, message]) => [message, code]));
  return [...seen].toReversed().map(([message, code]) => ({ severity: 'error', code, message: printable(message) }));
}

const summarizedSite = ({ name, source, format, defaultEnv, environments, mirageOnly, inventory }) => ({
  name,
  source,
  format,
  defaultEnv,
  environments: environments.map((env) => ({
    name: env.name,
    url: env.url,
    ...(env.caution ? { caution: true } : {}),
  })),
  mirageOnly,
  ...(inventory?.components ? { components: inventory.components } : {}),
});

/** The sites a summary has room for, the one in effect first. */
const fittingSites = (sites, inEffect) =>
  fittingEntries(sites.map(summarizedSite), ({ name }) => name === inEffect?.siteName);

/** `list --summary --json`: the choices and the selection, without the resolved settings of every site. */
function printListSummaryJson({
  usable,
  problemCode,
  problem,
  writesFiles,
  catalogue,
  sites,
  inEffect,
  coverage,
  findings,
}) {
  const listed = fittingSites(sites, inEffect);
  const report = {
    schemaVersion: 1,
    command: 'list',
    ok: usable,
    errors: usable ? [] : [{ code: problemCode, message: problem ?? 'No usable site and environment' }],
    offline: true,
    writesFiles: [...writesFiles],
    sourceRoot: catalogue.sourceRoot,
    sites: listed,
    omittedSites: sites.length - listed.length,
    inEffect: inEffect && {
      site: inEffect.siteName,
      env: inEffect.envName,
      url: inEffect.origin,
      source: inEffect.sourceDir,
      scope: inEffect.site.scope,
      baseline: inEffect.site.markup.baseline,
    },
    coverage: { mode: coverage.mode, ready: coverage.ready, configuredTargetCount: coverage.configuredTargetCount },
    problem,
    findingSummary: findingSummary(findings),
  };
  console.log(JSON.stringify(report, null, 2));
}

function printListSummaryText({ sites, inEffect, usable, problem, rel, findings }) {
  const listed = new Set(fittingSites(sites, inEffect).map(({ name }) => name));
  for (const site of sites.filter(({ name }) => listed.has(name))) {
    const mark = inEffect?.siteName === site.name ? '*' : ' ';
    const environments = site.environments.map((env) => env.name).join(', ') || 'no environments';
    console.log(
      `${mark} ${site.name}  ${site.source ? rel(site.source) : ''}   [${siteDisplayState(site)}]  ${environments}`,
    );
  }
  const omitted = sites.length - listed.size;
  if (omitted) console.log(`  ${plural(omitted, 'site')} not listed: run without --summary`);
  if (inEffect) console.log(`in effect:  ${inEffect.siteName} @ ${inEffect.envName}  ${inEffect.origin}`);
  else console.log(`in effect:  ${usable ? 'no Lense target' : 'nothing usable'} - ${problem}`);
  for (const line of summaryLines(findingSummary(findings))) console.log(line);
}

function siteDisplayState(site) {
  if (site.sourceError) return 'source selection unavailable';
  return chooseLazily(
    () => site.mirageOnly,
    () =>
      `${site.mirage.resolved.runtime?.kind ?? site.mirage.configured.runtime.kind} Mirage site, no portal export needed`,
    () =>
      chooseLazily(
        () => !site.source,
        () => 'no source folder configured',
        () =>
          chooseLazily(
            () => site.format,
            () => `${site.format} extract`,
            () => 'FOLDER NOT FOUND or not an extract',
          ),
      ),
  );
}

function printEnvironment(site, env, current, width, inEffect) {
  const mark = current && !inEffect.customOrigin && inEffect.envName === env.name ? '*' : ' ';
  const extras = [
    env.name === site.defaultEnv ? 'default' : null,
    env.caution ? 'CAUTION: real data' : null,
    env.baseline ? `baseline ${env.baseline}` : null,
    env.scope ? `scope ${env.scope}` : null,
  ].filter(Boolean);
  console.log(
    `    ${mark} ${env.name.padEnd(width)}  ${env.url}${extras.length ? '   (' + extras.join(', ') + ')' : ''}`,
  );
  if (env.sourceSelection) console.log(`        ${sourceSelectionText(env.sourceSelection)}`);
  if (env.sourceError) console.log(`        SOURCE ERROR: ${printable(env.sourceError)}`);
}

function printSiteSelection(site) {
  if (site.sourceProfiles?.length) console.log(`      --source-profile: ${site.sourceProfiles.join(', ')}, default`);
  if (site.mirageOnly && site.sourceSelection) console.log(`      ${sourceSelectionText(site.sourceSelection)}`);
  if (site.sourceError && !site.environments.some((env) => env.sourceError === site.sourceError))
    console.log(`      SOURCE ERROR: ${printable(site.sourceError)}`);
  for (const build of site.pluginBuilds ?? [])
    console.log(printable(`      plug-in: ${build.name} ${build.version} ${build.file} (SHA-256 ${build.sha256})`));
}

function printSite(site, context) {
  const { inEffect, rel, mirageText } = context;
  const current = inEffect?.siteName === site.name;
  const state = siteDisplayState(site);
  console.log(`${current ? '*' : ' '} ${site.name.padEnd(10)} ${site.source ? rel(site.source) : ''}   [${state}]`);
  const width = Math.max(0, ...site.environments.map((env) => env.name.length));
  for (const env of site.environments) printEnvironment(site, env, current, width, inEffect);
  printSiteSelection(site);
  if (!site.environments.length && !site.mirageOnly) console.log('      (no environments configured)');
  const mirage = site.mirage.resolved && mirageText(site.mirage.resolved, { port: site.mirageOnly });
  if (mirage) console.log(`      mirage: ${mirage}`);
  if (site.inventory?.components)
    console.log(
      `      inventory (listed, not coverage): ${Object.entries(site.inventory.counts)
        .map(([kind, levels]) => `${Object.values(levels).reduce((a, b) => a + b, 0)} ${kind}`)
        .join(', ')}`,
    );
}

function inEffectProfile(browser, inEffect) {
  return chooseLazily(
    () => browser.cdpUrl,
    () => 'attached browser' + (browser.profileDirectory ? ', profile directory ' + browser.profileDirectory : ''),
    () =>
      chooseLazily(
        () => browser.userDataDir,
        () =>
          'existing root ' +
          browser.userDataDir +
          (browser.profileDirectory ? ', directory ' + browser.profileDirectory : ''),
        () =>
          chooseLazily(
            () => browser.profile,
            () => 'named toolkit profile ' + browser.profile,
            () =>
              'default toolkit profile (' +
              (inEffect.portals === 'all' ? 'catalogue' : inEffect.siteName + '-' + inEffect.envName) +
              ')',
          ),
      ),
  );
}

// The offline part of the check dev makes before it launches: a selection that cannot start is reported here too.
function listedProfileInfo(inEffect) {
  const info = browserProfileInfo(inEffect);
  let problem = null;
  try {
    validateBrowserProfile(info);
  } catch (error) {
    problem = error.message;
  }
  return { ...info, problem };
}

function printInEffect(inEffect, profileInfo, mirageText) {
  if (!inEffect) return;
  console.log(`in effect:  ${inEffect.siteName} @ ${inEffect.envName}  ${inEffect.origin}`);
  console.log(`            site from ${inEffect.chosen.site}, environment from ${inEffect.chosen.env}`);
  console.log(`            sources ${inEffect.sourceDir}`);
  if (inEffect.sourceSelection) console.log(`            ${sourceSelectionText(inEffect.sourceSelection)}`);
  console.log(
    `            scope ${inEffect.site.scope}, baseline ${inEffect.site.markup.baseline}, browser ${inEffect.browser.channel}, debug port ${inEffect.browser.debugPort ?? 'off'}`,
  );
  const profile = inEffectProfile(inEffect.browser, inEffect);
  console.log(`            browser profile: ${profile}`);
  if (profileInfo.userDataDir)
    console.log(
      `            user-data root ${profileInfo.userDataDir}, profile directory ${profileInfo.profileDirectory}`,
    );
  if (profileInfo.problem) console.log(`            browser profile cannot be used: ${profileInfo.problem}`);
  console.log(
    `            mirage ${mirageText(inEffect.mirageConfig) || 'defaults (sibling Solution discovery, port 8787)'}`,
  );
  for (const note of inEffect.notes) console.log(`            note: ${note}`);
}

/* NOSONAR: single-pass routine, splitting it would change shared state */ function printListText({
  catalogue,
  sites,
  inEffect,
  usable,
  problem,
  profileInfo,
  coverage,
  settings,
  args,
  unconfigured,
  rel,
  mirageText,
}) {
  console.log(`catalogue: ${catalogue.configFile}`);
  console.log(`checkout:  ${catalogue.sourceRoot}`);
  const use = paqviloCommand(['lense', 'use'], { script: 'use', config: args.config });
  let personal = '';
  if (!fs.existsSync(catalogue.settings.file))
    personal = fs.existsSync(path.join(catalogue.configDir, '.env.example'))
      ? `   (not there yet: copy .env.example, or run "${use}")`
      : `   (not there yet: run "${use}")`;
  console.log(`personal:  ${catalogue.settings.file}${personal}\n`);
  for (const site of sites) printSite(site, { inEffect, rel, mirageText });
  console.log('');
  if (inEffect) printInEffect(inEffect, profileInfo, mirageText);
  else console.log(`in effect:  ${usable ? 'no Lense target' : 'nothing usable'} - ${problem}`);
  console.log(
    `\ndev coverage: ${coverage.mode}, ${coverage.targets.length} target(s); ${coverage.configuredTargetCount} configured portal/environment entries${coverage.ready ? '' : ' (not ready)'}`,
  );
  for (const target of coverage.targets)
    console.log(
      `  ${target.initial ? '*' : ' '} ${target.site} @ ${target.env}  ${target.origin}  <- ${rel(target.source)}`,
    );
  const set = Object.entries(settings);
  if (set.length) {
    console.log('\nyour settings:');
    for (const [key, value] of set) console.log(`  ${key}=${value}   (${catalogue.settings.origin[key]})`);
  }
  if (args.settings) {
    console.log('\nsettings you can put in .env:');
    for (const [key, what] of Object.entries(ENV_SETTINGS)) console.log(`  ${key.padEnd(24)} ${what}`);
    console.log(
      `  ${'PAQVILO_<SITE>_SOURCE'.padEnd(24)} sources folder of a site (yours overrides the catalogue; a new name adds a site)`,
    );
    console.log(`  ${'PAQVILO_<SITE>_ENV_<NAME>'.padEnd(24)} adds an environment <name> to a site`);
  }
  if (unconfigured.length) {
    console.log('\nextracts in the repository that no site points at:');
    for (const dir of unconfigured) console.log(`  ${rel(dir)}   [${detectFormat(dir)}]`);
    console.log('  add them under "sites:" in paqvilo.config.yml (source + environments) to work on them.');
  }
  console.log(`\nchoose:  ${use}            (remembers it in .env)`);
  const dev = paqviloCommand(['lense', 'dev'], {
    script: 'dev',
    config: args.config,
    extra: ['--site', '<site>', '--env', '<environment>'],
  });
  console.log(`         ${dev}     (this run only)`);
}

async function unconfiguredExtracts(catalogue, sites, repository) {
  // Git answers with real paths, whatever drive or link the project was opened through: compare real paths, and name an
  // extract below the catalogue folder as that folder is spelled.
  const configured = new Set();
  for (const { source } of sites.flatMap((site) => [site, ...site.environments]))
    if (source) configured.add(canonicalPath(source));
  const realConfigDir = nearestRealPath(catalogue.configDir);
  const root = await repository;
  return (root === null ? [] : extractsBelow(root))
    .filter((dir) => !configured.has(canonicalPath(dir)))
    .map((dir) => {
      const spelled = path.resolve(catalogue.configDir, path.relative(realConfigDir, dir));
      return samePath(spelled, dir) ? spelled : dir;
    });
}

async function describeSources(catalogue, sites, inEffect, targets, args) {
  const selected =
    inEffect?.siteName ??
    args.site ??
    catalogue.settings.values.PAQVILO_SITE ??
    catalogue.root.defaultSite ??
    sites[0]?.name;
  const checked = new Map();
  for (const site of sites) {
    const current = site.name === selected;
    await describeSiteSources(catalogue, site, {
      args: current ? args : {},
      initial: current ? inEffect : null,
      targets,
      checked,
    });
  }
  return { checked, sourceError: sites.find((site) => site.name === selected)?.sourceError };
}

/** The selection with the port of its project file. A project file that does not load leaves the site's port. */
async function withPortInEffect(inEffect) {
  if (!inEffect) return inEffect;
  return applyProjectPort({ ...inEffect, mirageConfig: { ...inEffect.mirageConfig } }).catch(() => inEffect);
}

/** A site that runs in Mirage only is never the portal in effect, so its own row names its port. */
async function setMirageOnlyPorts(sites) {
  for (const { mirageOnly, mirage } of sites)
    if (mirageOnly && mirage.resolved)
      mirage.resolved = (await withPortInEffect({ mirageConfig: mirage.resolved })).mirageConfig;
}

export default async function list(_cfg, args) {
  const catalogue = { ...loadCatalogue(catalogueOptions(args)), worktrees: new Map() };
  const repository = repositoryStart(catalogue.sourceRoot);
  let inEffect = null;
  let targets = [];
  let problem = null;
  let problemCode = 'configuration_error';
  try {
    const resolved = resolveDevTargets(catalogue, args);
    inEffect = resolved.initial;
    targets = resolved.targets;
  } catch (err) {
    problem = err.message;
    problemCode = err.code ?? problemCode;
  }
  const { sites, rel } = listSites(catalogue);
  const { checked, sourceError } = await describeSources(catalogue, sites, inEffect, targets, args);
  if (sourceError) {
    problem = sourceError;
    problemCode = 'configuration_error';
  }
  // One look beside each checkout serves the sites, the selection in effect and the paths section.
  const found = new Map();
  await describeSolutionRoots(sites, inEffect, found);
  const showMirageText = (resolved, options) => mirageText(resolved, rel, options);
  // A Mirage-only selected site is a valid catalogue choice, not a broken one: list reports it and succeeds.
  const usable = !sourceError && (Boolean(inEffect) || problemCode === 'mirage_only_site');
  // Solution inventory (canvas apps, connectors, dashboards...): listed with counts, never coverage.
  // The same solution cache the derived Solution order uses (lense/mirage-readiness.mjs), so a repeated list parses only what changed.
  const cacheFile = path.join(
    miragePaths(null, { config: catalogue.configFile }).discoveryRoot,
    'cache/solution-discovery.json',
  );
  const writesFiles = new Set();
  await scanSiteInventories(sites, cacheFile, writesFiles);
  const unconfigured = await unconfiguredExtracts(catalogue, sites, repository);
  const coverage = listCoverage(inEffect, targets, sites, args, catalogue, problem);
  const profileInfo = inEffect ? listedProfileInfo(inEffect) : null;
  const settings = safeSettings(catalogue);
  inEffect = await withPortInEffect(inEffect);

  if (args.summary) {
    const findings = listFindings({ usable, problem, problemCode, sites, profileInfo });
    const summary = { usable, problemCode, problem, writesFiles, catalogue, sites, inEffect, coverage, findings, rel };
    (args.json ? printListSummaryJson : printListSummaryText)(summary);
    return usable ? 0 : 1;
  }
  if (args.json) {
    let resolved;
    try {
      resolved = await catalogueReport(catalogue, args, checked, found);
    } catch (error) {
      resolved = { error: error.message };
    }
    printListJson({
      usable,
      problemCode,
      problem,
      writesFiles,
      catalogue,
      resolved,
      sites,
      inEffect,
      profileInfo,
      coverage,
      settings,
      args,
      unconfigured,
    });
    return usable ? 0 : 1;
  }
  await setMirageOnlyPorts(sites);
  printListText({
    catalogue,
    sites,
    inEffect,
    usable,
    problem,
    profileInfo,
    coverage,
    settings,
    args,
    unconfigured,
    rel,
    mirageText: showMirageText,
  });
  return usable ? 0 : 1;
}
