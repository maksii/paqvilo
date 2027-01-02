// One browser can visit many configured origins. Each gets its own sources, baseline and controls,
// but interception is installed once per tab so CDP handlers cannot race to answer one request.
import { hostedCorrections } from './hosted-corrections.mjs';
import { OverlaySession } from './session.mjs';
import { interceptOrigins } from './intercept.mjs';
import { createInspectionProvenanceTransport } from './inspection-provenance-transport.mjs';
import { enablePanel, panelVisibilityNotice, servedByLocalMirage } from './panel.mjs';
import { startAgentServer } from './agent-server.mjs';
import { logHits, logServedBy, printSummary } from './dev-reports.mjs';
import { watchSources, trackOnlineState } from './dev-source-watch.mjs';
import { isExtract } from './config.mjs';
import { GitBaseline } from './git.mjs';
import { compareWebFile } from './online.mjs';
import { devDialogs } from './dev-dialogs.mjs';
import { identifyMirage } from './mirage-identity.mjs';

function retryExpiredTarget(origin, failedAt, pending) {
  if (failedAt.has(origin) && Date.now() - failedAt.get(origin) >= 5000) {
    pending.delete(origin);
    failedAt.delete(origin);
  }
}

function developmentTargetConfig(configs, origin, devTargets) {
  const cfg = { ...configs.get(origin), devTargets };
  if (!isExtract(cfg.sourceDir))
    throw new Error(
      `Portal extract not found: ${cfg.sourceDir}. Restore the checkout and reload this portal; other portal sessions remain active.`,
    );
  // Default HEAD means the state at session start. Committing during the working day
  // must not erase active template/snippet patches. Explicit branch refs remain dynamic.
  if (cfg.site.markup?.baseline === 'HEAD') {
    const baseline = new GitBaseline(cfg.sourceDir, 'HEAD', undefined, Boolean(cfg.sourceSelection));
    if (baseline.available && baseline.commit)
      cfg.site = {
        ...cfg.site,
        markup: { ...cfg.site.markup, baseline: baseline.commit, requestedBaseline: 'HEAD' },
      };
  }
  return cfg;
}

async function initializeDevelopmentTarget(origin, context) {
  const cfg = developmentTargetConfig(context.configs, origin, context.devTargets);
  const log = context.log;
  const session = await OverlaySession.create(cfg);
  cfg.localCorrections = await hostedCorrections(cfg);
  session.provenanceSlot = context.provenance.slot;
  session.domProvenanceSlot = context.provenance.domSlot;
  // A script the page runs that is byte for byte a script of the export is followed to that file, whoever served it.
  context.provenance.registerScriptSources?.(cfg.origin, (route) => session.sourceInspector?.sourceIndexFor(route));
  const record = { session };
  context.records.add(record);
  try {
    if (context.isClosed()) throw new Error('Development browser is stopping');
    printSummary(session, log);
    record.stopLogs = logHits(session, log);
    if (!cfg.mirage) {
      // Compare with the browser's own sign-in: a signed-in portal serves its files to that session only.
      record.stopComparisons = trackOnlineState(session, {
        compare: (targetOrigin, target, options) =>
          compareWebFile(targetOrigin, target, { ...options, request: context.request }),
      });
    }
    session.liveReload = cfg.mirage ? true : Boolean(cfg.liveReload && !context.noReload);
    // Reference captures want the site exactly as the environment serves it: no overlay at all.
    if (!cfg.mirage && context.noOverrides) session.bypass = true;
    if (cfg.panel) record.panel = enablePanel(context.browserContext, session);
    await record.panel?.ready;
    // Mirage watches and reloads its own renderer. Keep this watcher only to refresh
    // the toolkit's source inventory; a second page reload can execute handlers twice.
    record.watcher = watchSources(session, context.browserContext, { log: context.log, reload: !cfg.mirage });
    await record.watcher.ready;
    if (context.isClosed()) throw new Error('Development browser is stopping');
    record.agent = await startAgentServer({
      session,
      context: context.browserContext,
      panel: record.panel,
      attached: context.attached,
      stop: context.stop,
      runtime: { watching: true, debugPort: context.debugPort, portals: context.mode },
    });
    if (context.isClosed()) throw new Error('Development browser is stopping');
    if (record.agent) log(`agent API   ${cfg.siteName} @ ${cfg.envName}: ${record.agent.discoveryFile}`);
    context.active.set(origin, record);
    return record;
  } catch (error) {
    try {
      await context.dispose(record);
    } catch (cleanupError) {
      throw context.combine([error, cleanupError], 'Development target initialization and cleanup failed.');
    }
    throw error;
  }
}

export function logDevPanel(runtime, cfg) {
  if (!cfg.panel) return;
  const panel = runtime.active.get(cfg.origin).panel;
  const { keys } = panel;
  const visibilityNotice = panelVisibilityNotice(panel);
  if (visibilityNotice) console.log(visibilityNotice);
  // In front of a local Mirage there is no Online to switch to: the panel has no switch and the key does nothing.
  const mode = servedByLocalMirage(cfg) ? '' : `, ${keys.mode} switches local / online`;
  console.log(`dev panel   on the page: ${keys.panel} opens it, ${keys.hide} hides or shows it${mode}`);
}

export async function startDevSessions(
  context,
  selection,
  {
    args = {},
    attached = false,
    stop = () => {},
    debugPort = null,
    log = console.log,
    clock,
    // Test seam: how a target's Mirage identity is read (mirage-identity.mjs identifyMirage).
    identify = identifyMirage,
  } = {},
) {
  const { mode, initial, targets } = selection;
  const provenance = createInspectionProvenanceTransport(context, targets);
  const configs = new Map(targets.map((cfg) => [cfg.origin, cfg]));
  if (!configs.size || configs.size !== targets.length || !configs.has(initial.origin))
    throw new Error('Development targets must have unique origins and include the start portal');
  const devTargets = targets.map((cfg) => ({
    siteName: cfg.siteName,
    envName: cfg.envName,
    origin: cfg.origin,
    startPath: cfg.site.startPath,
    caution: cfg.caution,
  }));
  const active = new Map();
  const pending = new Map();
  const failedAt = new Map();
  const records = new Set();
  const stopDialogs = devDialogs(context, {
    configs,
    attached,
    headless: initial.browser.headless === true,
    sessionFor: (origin) => [...records].find((record) => record.session.cfg.origin === origin)?.session,
  });
  let closed = false;
  let detach;
  let closing;
  let failure;
  const cleanupFailures = [];
  const combinedErrors = new WeakSet();
  const combine = (causes, message) => {
    const unique = [];
    const collect = (cause) => {
      if (combinedErrors.has(cause)) for (const item of cause.errors) collect(item);
      else if (!unique.includes(cause)) unique.push(cause);
    };
    for (const cause of causes) collect(cause);
    if (unique.length === 1) return unique[0];
    const error = new AggregateError(unique, message);
    combinedErrors.add(error);
    return error;
  };
  const retainCleanupFailure = (cause) => {
    if (!cleanupFailures.includes(cause)) cleanupFailures.push(cause);
    failure = combine([...(failure ? [failure] : []), cause], 'Development session failed during cleanup.');
  };

  const dispose = (record) =>
    (record.closing ??= (async () => {
      const failures = [];
      const attempt = async (operation) => {
        try {
          await operation();
        } catch (cause) {
          failures.push(cause);
          retainCleanupFailure(cause);
        }
      };
      await attempt(() => record.stopComparisons?.());
      await attempt(() => record.stopLogs?.());
      // Each teardown runs even if another resource has already lost its browser connection.
      await Promise.all(
        [() => record.agent?.close(), () => record.panel?.dispose(), () => record.watcher?.close()].map(attempt),
      );
      await attempt(() => record.session.removeAllListeners());
      if (active.get(record.session.cfg.origin) === record) active.delete(record.session.cfg.origin);
      records.delete(record);
      if (failures.length) throw combine(failures, 'Development target cleanup failed.');
    })());

  const ensure = (origin) => {
    if (closed) return Promise.reject(new Error('Development browser is stopping'));
    if (!configs.has(origin)) return Promise.reject(new Error('Portal is not configured for this browser'));
    // A temporarily missing checkout can be restored during the working day. Bound retries
    // instead of poisoning the target permanently or rebuilding for every asset request.
    retryExpiredTarget(origin, failedAt, pending);
    if (!pending.has(origin)) {
      const initializing = initializeDevelopmentTarget(origin, {
        configs,
        devTargets,
        provenance,
        records,
        active,
        isClosed: () => closed,
        log,
        request: context.request,
        noReload: args['no-reload'],
        noOverrides: args['no-overrides'],
        browserContext: context,
        attached,
        stop,
        debugPort,
        mode,
        dispose,
        combine,
      });
      pending.set(origin, initializing);
      initializing.catch((error) => {
        failedAt.set(origin, Date.now());
        if (!closed) log(`ERROR       ${origin}: ${error.message}`);
      });
    }
    return pending.get(origin);
  };

  // Which Mirage serves a loopback target, if one does (mirage-identity.mjs), asked once the browser has visited it: a
  // registered portal is never contacted before its first visit, and a live portal is never asked. The visit does not
  // wait for the answer.
  const identifying = new Set();
  const identifyOnVisit = (session) => {
    const { cfg } = session;
    if (identifying.has(cfg.origin)) return;
    identifying.add(cfg.origin);
    void identify(cfg.origin).then((served) => {
      if (closed || served.state !== 'mirage') return;
      cfg.mirageIdentity = served.identity;
      logServedBy(cfg, log);
    });
  };

  const close = () =>
    (closing ??= (async () => {
      closed = true;
      try {
        stopDialogs();
      } catch (cause) {
        retainCleanupFailure(cause);
      }
      // Release paused requests first. Initializers finish before disposing any resources they own.
      try {
        await detach?.();
      } catch (cause) {
        retainCleanupFailure(cause);
      }
      await Promise.allSettled(pending.values());
      await Promise.allSettled([...records].map(dispose));
      records.clear();
      pending.clear();
      failedAt.clear();
      if (cleanupFailures.length) throw combine(cleanupFailures, 'Development browser cleanup failed.');
    })());

  try {
    detach = await interceptOrigins(
      context,
      [...configs.keys()],
      async (route) => {
        try {
          const { session, panel } = await ensure(new URL(route.request().url()).origin);
          identifyOnVisit(session);
          try {
            await panel?.readyFor(route.request().frame().page());
          } catch {
            /* requests without a document */
          }
          if (closed) return route.abort();
          await session.route(route);
        } catch {
          // A configured portal must not quietly appear online after its local setup failed.
          await route.abort();
        }
      },
      {
        bypassCSP: Boolean(initial.browser.bypassCSP),
        onAttach: provenance.onAttach,
        clock,
        onTargetError: async (error, page) => {
          log(
            `ERROR       Isolated tab interception failed (${error.phase}): ${error.message}. Healthy tabs remain active; retry in a new tab.`,
          );
          // An attached browser stays user-owned. Replace only the affected tab
          // with an explicit failure page; preserve its shared browser context.
          if (page.isClosed()) return;
          try {
            if (attached) {
              await page.goto('about:blank', { waitUntil: 'commit', timeout: 5000 });
              await page.setContent(
                '<!doctype html><title>Local preview unavailable</title><h1>Local preview unavailable</h1><p>This tab could not install development interception. Healthy tabs remain active. Open a new tab to retry.</p>',
                { timeout: 5000 },
              );
            } else await page.close({ runBeforeUnload: false });
          } catch (isolationError) {
            log(
              `ERROR       Failed tab could not be isolated: ${isolationError.message}. This tab is not a verified local preview.`,
            );
          }
        },
        onError: (error) => {
          if (error.code === 'reload_required' || error.code === 'provenance_unrecorded') {
            log(`WARN        ${error.message}`);
            return;
          }
          if (error.scope === 'target') {
            log(
              `ERROR       Target interception cleanup failed (${error.phase}): ${error.message}. Healthy tabs remain active.`,
            );
            return;
          }
          failure = error;
          log(`ERROR       Portal interception failed: ${error.message}`);
          close()
            .finally(stop)
            .catch(() => {});
        },
      },
    );
    if (closed) {
      await detach();
      throw failure ?? new Error('Development browser is stopping');
    }
    await ensure(initial.origin);
    if (closed) throw failure ?? new Error('Development browser is stopping');
    return {
      active,
      close,
      get failure() {
        return failure;
      },
    };
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw combine([error, cleanupError], 'Development browser initialization and cleanup failed.');
    }
    throw error;
  }
}
