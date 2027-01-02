import path from 'node:path';
import { existsSync } from 'node:fs';
import {
  browserSettings,
  launchedEnvironment,
  readEnvSettings,
  resolveMirageConfig,
  loadCatalogue,
  resolveSiteSources,
  sourceEnvironment,
} from './config.mjs';
import { nameChoices, unknownSite } from '../mirage/lib/close-matches.mjs';
import { assertSourceProfileFlags } from '../mirage/tool-options.mjs';
import { runtimeSettings } from '../mirage/lib/runtime-config.mjs';
import { openingRuntimeLine, readyLine } from './dev-messages.mjs';
import { startupProgress, startupWaitOptions, waitForStartupPage } from './startup-progress.mjs';
import { guardShutdownSignals, onShutdownSignals } from './signal-forwarding.mjs';
import { companionLogLines } from './mirage-identity.mjs';
import { runningLines } from './running-report.mjs';
import { logBrowserProfile } from './browser-profile.mjs';

const standaloneBase = Object.freeze({ sourceDir: null, envName: 'local', portals: 'selected', origin: null });

export function standaloneMirageConfiguration(project, args = {}, options = {}) {
  assertSourceProfileFlags({ ...args, project: project ?? args.project });
  const configDir = project ? path.dirname(project.configFile) : process.cwd();
  const catalogueFile = args.config ?? path.join(configDir, 'paqvilo.config.yml');
  const catalogue =
    args.config || existsSync(catalogueFile)
      ? loadCatalogue({ config: catalogueFile, repo: args.repo }, options.env)
      : null;
  const settings = catalogue?.settings.values ?? readEnvSettings(configDir, options.env).values;
  const selectedSite =
    args.site ?? settings.PAQVILO_SITE ?? catalogue?.root.defaultSite ?? Object.keys(catalogue?.sites ?? {})[0];
  if (
    ((args.config || args.site) && Object.keys(catalogue?.sites ?? {}).length && !catalogue?.sites[selectedSite]) ||
    (args.site && !catalogue?.sites[args.site])
  )
    throw unknownSite(selectedSite, catalogue?.sites);
  // A catalogue site selected without a project is the runtime's site, whatever its own runtime kind: the runtime takes
  // the site's Mirage settings (Solution roots, data packs, port) and is recorded for that site.
  if (
    !project &&
    !args.project &&
    (args.config || args.site || args['source-profile']) &&
    catalogue?.sites[selectedSite]
  )
    return standaloneCatalogueConfiguration(catalogue, selectedSite, args, options);
  if (
    !project &&
    !args.project &&
    options.resolveSources !== false &&
    args['source-profile'] &&
    args['source-profile'] !== 'default'
  )
    throw new Error('--source-profile requires a catalogue site.');
  return {
    configDir,
    configFile: null,
    // A project's runtime ownership stays in configDir; an explicitly selected catalogue
    // identity still scopes records and stop selection independently of it.
    catalogueScope:
      (args.config || args.site) && catalogue?.sites[selectedSite]
        ? { configFile: catalogue.configFile, siteName: selectedSite }
        : null,
    stateDir: path.join(configDir, '.paqvilo'),
    ...standaloneBase,
    siteName: project ? path.basename(project.configFile, path.extname(project.configFile)) : 'organization',
    runtime: runtimeSettings(args.runtime ? { kind: args.runtime } : project?.runtime),
    mirageConfig: {},
    browser: browserSettings({
      configDir: catalogue?.configDir ?? configDir,
      browser: catalogue?.root.browser,
      project: project?.browser,
      options: args,
      settings,
    }),
    editor: settings.PAQVILO_EDITOR ?? catalogue?.root.editor ?? 'code',
  };
}

export function standaloneCatalogueConfiguration(catalogue, name, args = {}, { resolveSources = true, browser } = {}) {
  const selected = catalogue.sites[name];
  if (!selected) throw unknownSite(name, catalogue.sites);
  const env = sourceEnvironment(name, selected, catalogue.settings, { site: args.site, ...args });
  const url = args.url ?? (!args.site && !args.env ? catalogue.settings.values.PAQVILO_URL : undefined);
  if (
    resolveSources &&
    selected.sourceProfiles &&
    !url &&
    (env || args.env) &&
    !Object.hasOwn(selected.environments ?? {}, env)
  )
    throw new Error(
      `Unknown environment "${env ?? args.env}" for site "${name}". ${nameChoices(env ?? args.env, Object.keys(selected.environments ?? {}), 'environments')}`,
    );
  const envName = env ?? 'local';
  const { site, sourceSelection } = resolveSources
    ? resolveSiteSources(catalogue, name, envName, { ...args, url })
    : { site: selected };
  const mirageConfig = resolveMirageConfig(site.mirage, {
    analysis: site.analysis,
    configDir: catalogue.configDir,
    sourceRoot: catalogue.sourceRoot,
  });
  return {
    ...standaloneBase,
    // The organizations of a tenant are one set: `portals: all` starts and stops them together, as it does portals.
    ...(selected.tenant && {
      tenant: selected.tenant,
      portals: args.portals ?? catalogue.settings.values.PAQVILO_PORTALS ?? catalogue.root.portals,
    }),
    ...(selected.sourceProfiles ? { site, envName } : {}),
    selectedEnv: envName,
    environmentChoice: launchedEnvironment(name, selected, catalogue.settings, { site: args.site, ...args }),
    ...(sourceSelection ? { sourceSelection } : {}),
    catalogueScope: { configFile: catalogue.configFile, siteName: name },
    configDir: catalogue.configDir,
    configFile: catalogue.configFile,
    sourceRoot: catalogue.sourceRoot,
    stateDir: path.join(catalogue.configDir, '.paqvilo'),
    siteName: name,
    runtime: runtimeSettings(args.runtime ? { kind: args.runtime } : mirageConfig.runtime),
    mirageConfig,
    editor: catalogue.settings.values.PAQVILO_EDITOR ?? catalogue.root.editor,
    browser: browserSettings({
      browser: catalogue.root.browser,
      project: browser,
      configDir: catalogue.configDir,
      options: args,
      settings: catalogue.settings.values,
    }),
  };
}

// The browser automation library loads with the first browser this module opens: the configuration functions above
// serve start, stop and status, which open none.
const openBrowser = async (...args) => (await import('./browser.mjs')).openBrowser(...args);

/** Open the local application directly. No portal overlay or source model is created. */
export async function developStandalone(cfg, args, session, { open = openBrowser, signal, source = process } = {}) {
  if (signal?.aborted) throw signal.reason;
  const progress = args.startup ?? startupProgress();
  progress.phase('browser setup');
  const {
    context,
    close,
    attached,
    profile,
    page: profilePage,
  } = await open({ ...cfg, origin: session.url }, { debugPort: cfg.browser.debugPort });
  if (profile) logBrowserProfile(attached, cfg, profile);
  let stop, page;
  const errors = [];
  const stopped = new Promise((resolve) => {
    stop = resolve;
  });
  const browser = context.browser();
  context.once('close', stop);
  browser?.once('disconnected', stop);
  const releaseSignals = onShutdownSignals(stop, { source });
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();
  try {
    page = profilePage ?? (attached ? await context.newPage() : (context.pages()[0] ?? (await context.newPage())));
    // Observe this owned tab before navigation/readiness can yield. In an
    // attached browser its closure does not close the user-owned context.
    if (attached) page.once('close', stop);
    const destination = args.path ?? (cfg.runtime.kind === 'model-driven' ? '/main.aspx' : '/_sim/');
    if (!destination.startsWith('/') || destination.startsWith('//') || destination.includes('\\'))
      throw new Error('The starting path must be local to this runtime.');
    if (session.adminUrl) console.log(`admin       ${session.adminUrl}`);
    for (const line of runningLines(session.runtime?.running)) console.log(`running     ${line}`);
    for (const line of companionLogLines(session.runtime?.startupPreset)) console.log(`service     ${line}`);
    console.log(openingRuntimeLine(session.url + destination));
    const loaded = await waitForStartupPage(
      page,
      session.url + destination,
      startupWaitOptions(args, {
        progress,
        stopped,
        modelDriven: cfg.runtime.kind === 'model-driven',
      }),
    );
    if (loaded) console.log(readyLine('mirage', session.url));
    // A closed page ends the session, whatever the browser still shows; the finally block then closes the browser.
    if (!loaded && page.isClosed()) {
      console.log('browser closed before start-up finished');
      stop();
    }
    await stopped;
  } finally {
    progress.close();
    releaseSignals();
    signal?.removeEventListener('abort', stop);
    context.off('close', stop);
    browser?.off('disconnected', stop);
    page?.off('close', stop);
    await guardShutdownSignals(
      async () => {
        for (const cleanup of [() => (attached && page && !page.isClosed() ? page.close() : undefined), close]) {
          try {
            await cleanup();
          } catch (error) {
            errors.push(error);
          }
        }
      },
      undefined,
      { source },
    );
  }
  if (errors.length) throw new AggregateError(errors, 'Standalone browser cleanup failed.');
  if (signal?.aborted) throw signal.reason;
  return 0;
}
