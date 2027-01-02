// `paqvilo dev`: launch the browser and own its development sessions.
import path from 'node:path';
import { setupLaunchFlags } from '../../mirage/lib/launch-settings.mjs';
import { redactText } from '../agent-server.mjs';
import { openBrowser } from '../browser.mjs';
import { logBrowserProfile } from '../browser-profile.mjs';
import { paqviloCommand } from '../command-hint.mjs';
import { catalogueOptions } from '../config.mjs';
import { DEV_READY, openingLine, readyLine } from '../dev-messages.mjs';
import { displayRequest } from '../dev-reports.mjs';
import { loadDevTargets } from '../dev-targets.mjs';
import { guardShutdownSignals, onShutdownSignals, shutdownSignalCounter } from '../signal-forwarding.mjs';
import { startupProgress, startupWaitOptions, waitForStartupPage } from '../startup-progress.mjs';

/** The environment that a Mirage was started for, and whether the start took it by default. */
function setupEnvironment({ mirage, environmentChoice: choice }) {
  if (!mirage || !choice?.name) return {};
  return { env: choice.name, ...(choice.implicit ? { implicitEnv: true } : {}) };
}

function setupSourceOptions(cfg, args) {
  if (!cfg.sourceSelection && !cfg.site?.sourceProfiles && !args['source-profile']) return setupEnvironment(cfg);
  const absolute = (file) => (file ? path.resolve(args.cwd ?? process.cwd(), file) : undefined);
  return {
    env: cfg.catalogueEnv ?? cfg.envName,
    ...setupEnvironment(cfg),
    implicitSite: !args.site,
    customOrigin: Boolean(args.url),
    sourceProfile: cfg.sourceSelection?.name,
    explicitSourceProfile: args['source-profile'],
    explicitRepo: absolute(args.repo),
    explicitSource: absolute(args.source),
  };
}

export function devSetupOptions(cfg, args) {
  const linked =
    cfg.mirage && cfg.configFile && args.project && path.resolve(args.project) === cfg.mirageConfig?.project;
  return {
    ...(cfg.mirage && setupLaunchFlags(args, cfg)),
    ...(args.project && !args.config && !linked ? { project: args.project } : { config: cfg.configFile }),
    runtime: {
      product: cfg.mirage ? 'Mirage' : 'Lense',
      site: cfg.catalogueSite ?? (cfg.mirage ? String(cfg.siteName).replace(/ Mirage$/, '') : cfg.siteName),
      ...setupSourceOptions(cfg, args),
      command: cfg.mirage ? 'mirage dev' : 'lense dev',
      sourceDir: cfg.sourceDir,
      portalUrl: cfg.origin,
    },
  };
}

export default async function dev(cfg, args) {
  const progress = args.startup ?? startupProgress();
  args = { ...args, startup: progress };
  progress.phase('local setup');
  const { startSetupServer } = await import('../setup/server.mjs');
  const setup = await startSetupServer(devSetupOptions(cfg, args));
  console.log(`setup       ${setup.url}`);
  try {
    return await develop(args, setup);
  } finally {
    progress.close();
    await setup.close();
  }
}

/** The address the development start opens: the start URL the Mirage command computed, else the origin and start path. */
export function devStartUrl(config) {
  return config.startUrl ?? config.origin + (config.site.startPath ?? '/');
}

export async function develop(args, setup, { open = openBrowser, source = process } = {}) {
  let browserCleanupFailed = false;
  // `mirage dev` hands over a prepared selection (local Mirage origins plus live targets).
  const selection =
    args.devSelection ??
    (args.mirageTarget
      ? { mode: 'selected', initial: args.mirageTarget, targets: [args.mirageTarget] }
      : await loadDevTargets(catalogueOptions(args)));
  const config = selection.initial;
  applySetupUrl(selection.targets, setup.url);
  const { startDevSessions, logDevPanel } = await import('../dev-sessions.mjs');
  logAllPortals(selection);
  const wantedPort = config.browser.debugPort;
  const devStop = createDevStop({ codeAppSignal: args.codeAppSignal, source });
  const { stop, stopped } = devStop;
  args.startup?.phase('browser setup');
  const opened = await launchUnderStop(
    () =>
      open(config, {
        debugPort: wantedPort,
        cookieOrigins: selection.targets.map((target) => target.origin),
      }),
    devStop,
  );
  if (!opened) return devExitCode(undefined, args);
  const { context, attached, close, debugPort, profile, page: profilePage } = opened;
  logBrowserProfile(attached, config, profile);
  const browser = watchBrowserEnd(context, stop);
  let runtime;
  try {
    logDebugPort(debugPort);
    args.startup?.phase('source discovery and interception');
    runtime = await startDevSessions(context, selection, { args, attached, stop, debugPort });
    logDevPanel(runtime, config);
    const startUrl = devStartUrl(config);
    // An attached session with a selected profile already holds its tab in that profile.
    const page =
      profilePage ?? (attached ? await context.newPage() : (context.pages()[0] ?? (await context.newPage())));
    console.log(`\n${openingLine(displayRequest(startUrl))}`);
    try {
      const loaded = await waitForStartupPage(
        page,
        startUrl,
        startupWaitOptions(args, { progress: args.startup, stopped }),
      );
      logStartupReady(loaded, readyLine(args.mirageTarget ? 'mirage' : 'lense', startUrl));
      // A closed page ends the session, whatever the browser still shows; say why it ended.
      if (!loaded && page.isClosed()) {
        console.log('browser closed before start-up finished');
        stop();
      }
    } catch (error) {
      reportStartupFailure(error, startUrl, args);
    }

    await stopped;
  } finally {
    context.off('close', stop);
    browser?.off('disconnected', stop);
    devStop.release();
    await guardShutdownSignals(async () => {
      try {
        await runtime?.close();
      } finally {
        browserCleanupFailed = await closeDevBrowser(close);
      }
    });
  }
  return devExitCode(runtime, args) || (browserCleanupFailed ? 1 : 0);
}

/**
 * Closes the dev browser. A browser that does not close is reported on stderr and fails the command;
 * resolves to true when the close failed.
 */
export async function closeDevBrowser(close, { report = console.error } = {}) {
  try {
    await close();
    return false;
  } catch (error) {
    report(`browser cleanup failed: ${String(error?.message ?? error).split('\n')[0]}`);
    process.exitCode ||= 1;
    return true;
  }
}

/**
 * The stop of a dev command. The shutdown signals and the Code App signal request it from the moment it is created, which
 * is before the browser launches. The first signal requests the stop, a second is absorbed and a third forces the
 * exit. `release` removes those listeners.
 */
export function createDevStop({ codeAppSignal, source = process, exit = (code) => process.exit(code) } = {}) {
  let requested = false;
  let resolveStopped;
  const stopped = new Promise((resolve) => {
    resolveStopped = resolve;
  });
  const stop = () => {
    requested = true;
    resolveStopped();
  };
  // Every signal is handled until release(): the first requests the stop, the second is absorbed and the third forces
  // the exit, as during shutdown, so a repeated Ctrl+C never takes Node's default action while the browser launches.
  const absorb = shutdownSignalCounter({ onFirst: stop, exit });
  const releaseSignals = onShutdownSignals(absorb, { source });
  codeAppSignal?.addEventListener('abort', stop, { once: true });
  if (codeAppSignal?.aborted) stop();
  return {
    source,
    stop,
    stopped,
    requested: () => requested,
    release() {
      releaseSignals();
      codeAppSignal?.removeEventListener('abort', stop);
    },
  };
}

/**
 * Launches the dev browser under the command's stop. A stop requested before the launch skips it. A stop requested
 * while the browser was launching closes the launched browser under the shutdown guard and resolves to null. A launch
 * that fails releases the stop's listeners and rethrows.
 */
export async function launchUnderStop(open, devStop, { closeBrowser = closeDevBrowser } = {}) {
  if (devStop.requested()) {
    devStop.release();
    return null;
  }
  let opened;
  try {
    opened = await open();
  } catch (error) {
    devStop.release();
    throw error;
  }
  if (!devStop.requested()) return opened;
  devStop.release();
  await guardShutdownSignals(() => closeBrowser(opened.close), undefined, { source: devStop.source });
  return null;
}

function applySetupUrl(targets, setupUrl) {
  for (const target of targets) target.setupUrl = setupUrl;
}

function logAllPortals(selection) {
  if (selection.mode !== 'all') return;
  console.log(
    `portals     all ${selection.targets.length} configured origins; activated on visit. Use the panel to switch, "${paqviloCommand(['lense', 'list'], { script: 'list' })}" to inspect.`,
  );
}

function watchBrowserEnd(context, stop) {
  const browser = context.browser();
  context.once('close', stop);
  browser?.once('disconnected', stop);
  return browser;
}

function logDebugPort(debugPort) {
  if (!debugPort) return;
  const portHint = debugPort === 9222 ? '' : `; set its port to ${debugPort}`;
  console.log(`debugger    port ${debugPort} (VS Code: "paqvilo: attach to running dev browser"${portHint})`);
}

function logStartupReady(loaded, ready) {
  if (!loaded) return;
  console.log(ready);
  console.log(
    `${DEV_READY} Browse pages and open tabs without restarting. Ctrl+C or close the browser to stop.${process.env.PAQVILO_DEBUG ? '' : ' (PAQVILO_DEBUG=1 lists every served file.)'}\n`,
  );
}

function reportStartupFailure(error, startUrl, args) {
  const message = redactText(error.message);
  args.startup?.fail(message);
  console.error(
    `could not open ${displayRequest(startUrl)}: ${message}. Inspect the browser and retry navigation; interception is installed.`,
  );
}

export function devExitCode(runtime, args) {
  return runtime?.failure && !args.codeAppSignal?.aborted ? 1 : 0;
}
