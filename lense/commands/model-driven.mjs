import fs from 'node:fs/promises';
import { unknownNameError } from '../cli-contract.mjs';
import { MODEL_DRIVEN_INSPECT_OPTIONS } from '../cli-options.mjs';
import { assertPathOptions } from '../../mirage/tool-options.mjs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { watchRoots } from '../../mirage/lib/source-watcher.mjs';
import { watchFiles } from '../watch-files.mjs';
import { isAbsent } from '../watch-links.mjs';
import { createSourceRetry, heldFileError, heldFiles } from '../source-retry.mjs';
import { localStorageRoots } from '../../mirage/lib/storage-settings.mjs';
import { loadProjectConfig, projectStateFile } from '../../mirage/lib/project-settings.mjs';
import { solutionWatchFilter } from '../../mirage/lib/solution-roots.mjs';
import { stateOutputFilter } from '../../mirage/lib/state-output.mjs';
import { standaloneMirageConfiguration } from '../standalone-mirage.mjs';
import { startAgentServer } from '../agent-server.mjs';
import { openBrowser, refreshDocument } from '../browser.mjs';
import { MODEL_DRIVEN_READY, openingAppLine, readyLine } from '../dev-messages.mjs';
import { logBrowserProfile } from '../browser-profile.mjs';
import { devDialogs } from '../dev-dialogs.mjs';
import { interceptOrigins } from '../intercept.mjs';
import { createInspectionProvenanceTransport } from '../inspection-provenance-transport.mjs';
import { startModelDrivenInspector } from '../model-driven-inspector.mjs';
import { createModelDrivenOverlay, importModelDrivenProject } from '../model-driven.mjs';
import { modelDrivenTargets, readTargetMappings, modelDrivenTargetSessions } from '../model-driven-targets.mjs';
import { startupProgress, startupWaitOptions, waitForStartupPage } from '../startup-progress.mjs';
import { startupDeadline } from '../startup-deadline.mjs';
import { guardShutdownSignals, onShutdownSignals } from '../signal-forwarding.mjs';
import { createModelDrivenMetadataIndex } from '../model-driven-metadata.mjs';

const cleanError = (error) =>
  String(error.message).replace(/https?:\/\/[^\s<>"']+/g, (value) => {
    try {
      const url = new URL(value);
      return `${url.origin}${url.pathname}${url.search ? '?[redacted]' : ''}`;
    } catch {
      return '[redacted URL]';
    }
  });

/** One active import and one latest pending revision, regardless of save volume. */
export function modelDrivenReloadQueue(task) {
  let pending,
    requested = false,
    stopped = false;
  return {
    request() {
      if (stopped) return Promise.resolve();
      requested = true;
      pending ??= Promise.resolve()
        .then(async () => {
          do {
            requested = false;
            await task();
          } while (requested && !stopped); // NOSONAR: loop flag is changed asynchronously
        })
        .finally(() => {
          pending = null;
        });
      return pending;
    },
    async close() {
      stopped = true;
      requested = false;
      await pending;
    },
  };
}

/**
 * The contents of saved source files as the last applied reload read them. `touch(file)` counts a save of a file.
 * `take(files)` notes each file's count, then reads the files now (sha256; 'absent' for a missing file; null for a
 * directory or an unreadable file) and says whether every one equals what was applied. `commit()` records that read as
 * applied, but only for a file that no save touched since `take` began: a save seen during the import is never
 * committed, even when the file returns to the bytes that were read, so the next save reloads it.
 */
export function savedContentGate() {
  const applied = new Map();
  const touched = new Map();
  const read = async (file) => {
    let handle;
    try {
      handle = await fs.open(file, 'r');
      if (!(await handle.stat()).isFile()) return null;
      return createHash('sha256')
        .update(await handle.readFile())
        .digest('hex');
    } catch (error) {
      return isAbsent(error) ? 'absent' : null;
    } finally {
      await handle?.close();
    }
  };
  return {
    touch(file) {
      touched.set(file, (touched.get(file) ?? 0) + 1);
    },
    async take(files) {
      const seen = new Map(files.map((file) => [file, touched.get(file) ?? 0]));
      const now = new Map();
      for (const file of files) now.set(file, await read(file));
      const unchanged = now.size > 0 && [...now].every(([file, hash]) => hash !== null && applied.get(file) === hash);
      return {
        unchanged,
        commit() {
          for (const [file, hash] of now) {
            const settled = hash !== null && (touched.get(file) ?? 0) === seen.get(file);
            if (settled) applied.set(file, hash);
            else applied.delete(file);
          }
        },
      };
    },
  };
}

/**
 * The queued reload task for saved files. The files leave `saved` before the reload and return to it when the reload
 * throws, so a failed reload is retried by the next save. `reload()` resolves to true only when it reloaded the app
 * tab; the read is committed only then, so a save that did not reach the tab is reloaded again later.
 */
export function gatedReload({ saved, gate, reload }) {
  return async () => {
    const files = [...saved];
    saved.clear();
    const read = await gate.take(files);
    if (read.unchanged) return;
    try {
      if ((await reload()) === true) read.commit();
    } catch (error) {
      for (const file of files) saved.add(file);
      throw error;
    }
  };
}

/**
 * `reload()` once the saved files can be read, asked for again by `retry` (createSourceRetry) after a failure: letting go
 * of a locked file raises no file event. A file that stays locked is left out in the end, and read when it is released.
 */
export function retriedReload({ saved, retry, reload, onError, isStopping = () => false }) {
  return async () => {
    if (isStopping()) return;
    retry.started();
    let held = [];
    try {
      held = await heldFiles([...saved]);
      if (held.length && retry.waits) throw heldFileError(held);
      await reload();
      for (const { file } of held) saved.add(file);
      if (held.length) void retry.failed(held);
      else retry.succeeded();
    } catch (error) {
      if (retry.isNews(error)) onError(error);
      if (!isStopping()) void retry.failed(held);
    }
  };
}

// Reloads the app tab through an explicit GET (a native app can reach its current document through POST, which a
// local save must never replay) and returns once the new document arrives. A slow document is waited for up to the
// reload hang guard of the browser module; the signal ends the wait when the session stops.
export async function refreshModelDrivenPage(page, origin, signal) {
  if (page.isClosed() || new URL(page.url()).origin !== origin) return false;
  return refreshDocument(page, signal);
}

export function publishModelDrivenReload(overlay, next, mappings) {
  const failed = next.diagnostics.find((item) =>
    [
      'MODEL_CLIENT_IMPORT_FAILED',
      'MODEL_CLIENT_IMPORT_LIMIT',
      'MODEL_CLIENT_XML_INVALID',
      'MODEL_WEBRESOURCE_UNRESOLVED',
      'MODEL_PCF_IMPORT_FAILED',
      'MODEL_PCF_RESOURCE_UNRESOLVED',
      'MODEL_APP_ACTION_INVALID',
      'PCF_IMPORT_FAILED',
    ].includes(item.code),
  );
  if (failed) throw new Error(`Local resource reload failed (${failed.code}); the previous overlay remains active.`);
  overlay.replace(next, mappings);
}

function validateInspectOptions(args) {
  for (const option of Object.keys(args))
    if (!MODEL_DRIVEN_INSPECT_OPTIONS.has(option))
      throw Object.assign(new Error(`--${option} is not supported by model-driven inspect`), {
        code: 'unsupported_option',
      });
}

function validateStartupTimeout(args) {
  if (args['startup-timeout'] === undefined) return;
  const timeout = Number(args['startup-timeout']);
  if (!/^\d+$/.test(args['startup-timeout']) || !Number.isSafeInteger(timeout) || timeout < 1000 || timeout > 600000)
    throw new Error('--startup-timeout must be an integer from 1000 to 600000 milliseconds');
}

function validateRunTimeout(args) {
  if (
    args.timeout !== undefined &&
    (!/^\d+$/.test(args.timeout) ||
      !Number.isSafeInteger(Number(args.timeout)) ||
      Number(args.timeout) < 1 ||
      Number(args.timeout) > 3600000)
  )
    throw new Error('--timeout must be 1..3600000 milliseconds.');
}

export function validateModelDrivenArguments(args, action = 'dev') {
  if (!['inspect', 'dev'].includes(action))
    throw unknownNameError(`Unknown model-driven action "${action}"; use inspect or dev.`, {
      kind: 'action',
      name: action,
      names: ['inspect', 'dev'],
    });
  if (action === 'inspect') validateInspectOptions(args);
  // The CLI runs dev when no action is named, so the message names the action it checked and the valid ones.
  if (!args.project)
    throw new Error(
      `model-driven ${action} requires --project <file> with the selected Solution sources; actions: inspect, dev (default: dev).`,
    );
  if (args.env && args.url) throw new Error('Choose --env or --url, not both.');
  if (action === 'dev') validateStartupTimeout(args);
  if (action === 'dev') validateRunTimeout(args);
  if (args.json && action !== 'inspect')
    throw new Error('--json is supported by model-driven inspect. Use --output for a dev session report.');
  if (action !== 'inspect' && (args['event-cursor'] !== undefined || args['include-event-parameters'] !== undefined))
    throw new Error('Event report options are supported by model-driven inspect only.');
}

export function modelDrivenEventPage(imported, args = {}) {
  let cursor;
  if (args['event-cursor'] !== undefined) {
    const text = args['event-cursor'];
    if (typeof text !== 'string' || !/^[A-Za-z0-9_-]{1,4096}$/.test(text)) throw new Error('Invalid --event-cursor.');
    try {
      cursor = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
    } catch {
      throw new Error('Invalid --event-cursor.');
    }
    if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor)) throw new Error('Invalid --event-cursor.');
  }
  const page = createModelDrivenMetadataIndex(imported).eventRegistrations({
    cursor,
    includeParameters: Boolean(args['include-event-parameters']),
  });
  return {
    ...page,
    ...(page.nextCursor ? { nextCursorToken: Buffer.from(JSON.stringify(page.nextCursor)).toString('base64url') } : {}),
  };
}

/** The text report of `model-driven inspect`: counts, the target and what needs attention; `--json` prints the rest. */
export function modelDrivenInspectText(report) {
  const events = report.clientEvents ?? {},
    registrations = events.registrations?.length ?? 0;
  const lines = [
    `${report.resources.length} declared Solution resources; ${report.unbound.length} require exact native resource mappings.`,
    `Target: ${report.selectedTarget} ${report.origin} (${report.targets.length} declared)${report.localSimulation ? ' · local simulation' : ''}`,
    `Client event registrations: ${registrations}${events.complete === false ? ' (incomplete)' : ''}${events.truncated ? ' (more with --event-cursor)' : ''}`,
  ];
  if (report.unbound.length)
    lines.push(
      'Need a resource mapping (--resource-map):',
      ...report.unbound.map((name) => `  ${typeof name === 'string' ? name : name.name}`),
    );
  const diagnostics = [...(report.diagnostics ?? []), ...(events.diagnostics ?? [])];
  if (diagnostics.length)
    lines.push('Diagnostics:', ...diagnostics.map((item) => `  ${item.code}: ${item.message ?? ''}`.trimEnd()));
  if (!report.trustedExtensions)
    lines.push('model-driven dev needs modelDriven.trustedExtensions: true in the project to run these sources.');
  lines.push('Use --json for the full report.');
  return lines.join('\n');
}

// The terminal names the one departure from a target origin (a sign-in or redirect) and its return, so a person
// watching knows the session waits. Hops while away print nothing; the URL's query and fragment are never printed.
export function createTargetDepartureNotice({ origin, targetOrigins, log }) {
  let lastOrigin = origin,
    away = false;
  return {
    observe(url) {
      if (targetOrigins.includes(url.origin)) {
        lastOrigin = url.origin;
        if (away) {
          away = false;
          log(`resumed on ${url.origin}`);
        }
        return;
      }
      if (away) return;
      away = true;
      log(
        `waiting: the app tab left ${lastOrigin} for ${departureHost(url)} (sign-in or redirect); local overlays resume when it returns`,
      );
    },
  };
}

function departureHost(url) {
  return url.protocol === 'http:' || url.protocol === 'https:' ? url.hostname : 'another page';
}

/** Ends a start-up: work that outlived it is closed first, then the deadline and the progress line are closed. */
export async function closeStartup(deadline, progress) {
  await deadline?.settled();
  deadline?.close();
  progress?.close();
}

export default async function run(_cfg, args, [action = 'dev'] = [], { open = openBrowser } = {}) {
  validateModelDrivenArguments(args, action);
  assertPathOptions(args, { project: 'file', 'resource-map': 'file' }, 'invalid_argument');
  const originalProgress = action === 'dev' ? (args.startup ?? startupProgress()) : null;
  const deadline = action === 'dev' ? startupDeadline(args['startup-timeout'], { clock: args.startupClock }) : null;
  const progress = originalProgress && {
    phase(name, detail) {
      deadline.phase(name);
      originalProgress.phase(name, detail);
    },
    complete(detail) {
      originalProgress.complete(detail);
    },
    fail(detail) {
      originalProgress.fail(detail);
    },
    close() {
      originalProgress.close();
    },
  };
  try {
    return await runModelDriven(args, action, progress, deadline, open);
  } catch (error) {
    progress?.fail(cleanError(error));
    throw error;
  } finally {
    await closeStartup(deadline, progress);
  }
}

/** Resolves when the watcher finishes its initial scan; the caller's startup wait bounds it. */
export function waitForWatcherReady(watcher) {
  return new Promise((resolve, reject) => {
    const ready = () => {
      watcher.off('error', fail);
      resolve();
    };
    const fail = (error) => {
      watcher.off('ready', ready);
      reject(error);
    };
    watcher.once('ready', ready);
    watcher.once('error', fail);
  });
}

/**
 * Closes the owned resources of one model-driven session in order: a startup timeout's page first (that releases
 * paused CDP setup commands which inspector retirement would otherwise queue behind), then the watchers, agents and
 * targets, then the browser. close() only detaches an attached browser.
 */
export async function cleanupModelDrivenSession(resources, onError) {
  const { startupTimedOut, page, attached, close, watcher, reloads, targetSessions, release } = resources;
  return closeModelDrivenResources(
    [
      () => (startupTimedOut && page && !page.isClosed() ? page.close({ runBeforeUnload: false }) : undefined),
      () => watcher?.close(),
      () => reloads?.close(),
      () => targetSessions?.close(),
      () => release?.(),
      () => (attached && page && !page.isClosed() ? page.close() : undefined),
      () => close(),
    ],
    onError,
  );
}

/** Runs each close step in order, collecting failures so one rejected step does not skip the rest. */
export async function closeModelDrivenResources(steps, onError) {
  const failures = [];
  await guardShutdownSignals(async () => {
    for (const cleanup of steps) {
      try {
        await cleanup();
      } catch (error) {
        failures.push(error);
        onError(error);
      }
    }
  });
  return failures;
}

/** What a Mirage runtime of the same project writes itself, when its state file lies among the sources. */
export function modelDrivenOutput(project) {
  const local = path.join(path.dirname(project.configFile), '.paqvilo', 'simulator', 'projects');
  const stateFile = projectStateFile(project, 'organization', local);
  const stateDir = path.dirname(stateFile);
  return stateOutputFilter({
    stateFile,
    storageRoots: localStorageRoots(project.providers, stateDir),
    stateDir,
    services: project.companionServices,
  });
}

/** What the watcher of a session leaves out: files that no import reads, and the output of a Mirage runtime. */
export function modelDrivenWatchFilter(project, layers, isOutput = modelDrivenOutput(project)) {
  const clientSources = project.modelDriven?.clientSources ?? [];
  return solutionWatchFilter({
    roots: [...project.solutionRoots, ...clientSources],
    layers: [...layers, ...clientSources.map((dir) => ({ type: 'directory', dir }))],
    exclude: [isOutput],
  });
}

/** Refuses a session report over a file of the session, before the browser opens. */
async function assertSessionReport({ output }, project, targets) {
  const [{ assertKeepsInputs, assertReportOutput }, { siteInputFiles }] = await Promise.all([
    import('../../mirage/lib/report-output.mjs'),
    import('../../mirage/lib/site-input-files.mjs'),
  ]);
  await assertKeepsInputs(output, [
    project.configFile,
    ...targets.map(({ mapFile }) => mapFile),
    ...(await siteInputFiles(project)),
  ]);
  await assertReportOutput(output, {
    sourceRoots: [...project.solutionRoots, ...(project.modelDriven?.clientSources ?? [])],
  });
}

/* NOSONAR */ async function runModelDriven(args, action, progress, deadline, open) {
  const startupWait = (work, disposeLate) => (deadline ? deadline.wait(work, disposeLate) : work);
  // Start-up progress and its deadline both begin in the configuration phase; announcing it again printed it twice.
  const project = await startupWait(loadProjectConfig(args.project));
  const selection = modelDrivenTargets(project, args),
    selected = selection.selected;
  let targets = selection.targets;
  if (args['local-simulation']) {
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(selected.origin).hostname))
      throw new Error('--local-simulation requires a loopback target.');
    targets = [selected];
    selected.envName = 'Local simulation';
  }
  progress?.phase('source discovery and Solution resources');
  const sourcesReadAt = Date.now();
  let imported = await startupWait(importModelDrivenProject(project));
  progress?.phase('resource mappings');
  const mappings = await startupWait(readTargetMappings(targets, imported));
  const origin = selected.origin;
  if (args.output) await assertSessionReport(args, project, targets);
  let page, targetSessions;
  if (action === 'inspect') {
    const overlay = createModelDrivenOverlay({
      origin,
      imported,
      mappings: mappings.get(selected.id),
      localSimulation: Boolean(args['local-simulation']),
    });
    const report = {
      ...overlay.report(),
      selectedTarget: selected.id,
      targets: targets.map(({ id, origin }) => ({ id, origin })),
      trustedExtensions: project.modelDriven?.trustedExtensions ?? false,
      localSimulation: Boolean(args['local-simulation']),
      clientEvents: modelDrivenEventPage(imported, args),
    };
    console.log(args.json ? JSON.stringify(report) : modelDrivenInspectText(report));
    return 0;
  }
  if (!project.modelDriven?.trustedExtensions)
    throw new Error(
      'Set modelDriven.trustedExtensions: true in the project to execute local Solution code in the model-driven browser.',
    );
  const url = new URL(selected.startPath, origin);
  const timeout = args.timeout == null ? null : Number(args.timeout);
  if (timeout != null && (!Number.isInteger(timeout) || timeout < 1 || timeout > 3600000))
    throw new Error('--timeout must be 1..3600000 milliseconds.');
  const cfg = { ...standaloneMirageConfiguration(project, args), origin };
  progress?.phase('browser setup');
  const {
    context,
    close,
    attached,
    debugPort,
    profile,
    page: profilePage,
  } = await startupWait(open(cfg, { debugPort: cfg.browser.debugPort }), (opened) => opened.close());
  logBrowserProfile(attached, cfg, profile);
  const provenance = createInspectionProvenanceTransport(
    context,
    targets.map((target) => ({ origin: target.origin, mirage: Boolean(args['local-simulation']) })),
  );
  cfg.provenanceSlot = provenance.slot;
  cfg.domProvenanceSlot = provenance.domSlot;
  // The person answers a native confirm or before-unload prompt in the headed browser, as in portal dev; without a
  // dialog listener Playwright would dismiss every one of them at once. Each target's agent records the dialog.
  const agentSessions = new Map();
  const stopDialogs = devDialogs(context, {
    configs: new Map(targets.map((target) => [target.origin, cfg])),
    attached,
    headless: cfg.browser.headless === true,
    sessionFor: (targetOrigin) => agentSessions.get(targetOrigin),
  });
  let release,
    watcher,
    timer,
    reloadTimer,
    retry,
    reloads,
    stopping = false,
    stop,
    primaryFailure;
  // Ends a reload that is still waiting for its document when the session stops.
  const reloadStopped = new AbortController();
  const stopped = new Promise((resolve) => {
    stop = resolve;
  });
  const browser = context.browser();
  const onError = (error) => console.error(`Model-driven overlay: ${cleanError(error)}`);
  const departure = createTargetDepartureNotice({
    origin,
    targetOrigins: targets.map((target) => target.origin),
    log: (line) => console.log(line),
  });
  const onNavigation = (frame) => {
    if (frame !== page.mainFrame()) return;
    let next;
    try {
      next = new URL(page.url());
    } catch {
      return;
    }
    departure.observe(next);
    if (!targets.some((target) => target.origin === next.origin))
      targetSessions?.suspend().catch((error) => {
        primaryFailure ??= error;
        onError(error);
        stop();
      });
  };
  context.once('close', stop);
  browser?.once('disconnected', stop);
  const releaseSignals = onShutdownSignals(stop);
  try {
    const openPage = () => startupWait(context.newPage(), (late) => late.close());
    // An attached session with a selected profile already holds its tab in that profile.
    page = profilePage ?? (attached ? await openPage() : (context.pages()[0] ?? (await openPage())));
    page.once('close', stop);
    // An agent API serves one target origin. The target session opens one per target it activates; a sign-in
    // redirect keeps the same agent suspended, and a switch to another target retires it for a new one.
    const openAgent = async (target) => {
      const agentSession = Object.assign(new EventEmitter(), {
        cfg: { ...cfg, origin: target.origin, siteName: target.siteName, envName: target.envName },
        rel: String,
      });
      agentSessions.set(target.origin, agentSession);
      const agent = await startAgentServer({
        session: agentSession,
        context,
        attached,
        stop,
        runtime: { watching: true, debugPort: debugPort ?? null },
        options: { deferred: true, ownsPage: (candidate) => candidate === page },
      });
      if (agent) console.log(`Model-driven agent API: ${agent.discoveryFile}`);
      return agent;
    };
    progress?.phase('interception and inspector setup');
    targetSessions = modelDrivenTargetSessions({
      localSimulation: Boolean(args['local-simulation']),
      targets,
      initial: selected,
      imported,
      mappings,
      openAgent,
      liveReload: !args['no-reload'],
      ownsRequest: (request) => request.frame?.().page?.() === page,
      onApplied: (event) => {
        if (event.count === 1) console.log(`Applied local Solution resource: ${event.resource}`);
      },
      createInspector: (session, source) =>
        startModelDrivenInspector({
          page,
          overlay: session.overlay,
          cfg: {
            ...cfg,
            origin: session.target.origin,
            siteName: session.target.siteName,
            envName: session.target.envName,
            caution: session.target.caution,
            devTargets: targets.map(({ siteName, envName, origin, startPath, caution }) => ({
              siteName,
              envName,
              origin,
              startPath,
              caution,
            })),
          },
          imported: source,
          savedState: session.saved,
          runtime: {
            watching: true,
            liveReload: session.live,
            setLive(value) {
              session.live = value;
            },
          },
        }),
    });
    release = await startupWait(
      interceptOrigins(
        context,
        targets.map((target) => target.origin),
        async (route) => {
          const request = route.request(),
            targetOrigin = new URL(request.url()).origin;
          try {
            if (request.resourceType() === 'document' && !request.frame()?.parentFrame()) {
              const previous = targetSessions.current();
              previous?.inspector?.prepareRequest(route);
              // Chromium cannot answer Page/Runtime teardown commands while its
              // next main document is Fetch-paused. Continue navigation first;
              // declared asset routes below wait for the serialized transition.
              const transition = targetSessions.activate(targetOrigin);
              void transition.catch((error) => {
                primaryFailure ??= error;
                onError(error);
                stop();
              });
              route.removeRequestHeader('x-paqvilo-native-comparison');
              return route.fallback();
            }
            const current = await targetSessions.ready();
            if (current?.target.origin !== targetOrigin || !current.inspector) {
              route.removeRequestHeader('x-paqvilo-native-comparison');
              return route.fallback();
            }
            current.inspector.prepareRequest(route);
            return current.overlay.handle(route);
          } catch (error) {
            primaryFailure ??= error;
            onError(error);
            stop();
            return route.abort();
          }
        },
        {
          bypassCSP: cfg.browser.bypassCSP,
          ownsPage: (candidate) => candidate === page,
          onError,
          onAttach: provenance.onAttach,
        },
      ),
      (dispose) => dispose(),
    );
    await startupWait(targetSessions.activate(origin));
    page.on('framenavigated', onNavigation);
    {
      progress?.phase('source watcher setup');
      const mapFiles = targets.flatMap((target) => (target.mapFile ? [target.mapFile] : []));
      const clientSources = project.modelDriven?.clientSources ?? [],
        sourceRoots = [...project.solutionRoots, ...clientSources];
      const isOutput = modelDrivenOutput(project);
      const watchFilter = () => modelDrivenWatchFilter(project, imported.layers, isOutput);
      let ignoredSource = watchFilter();
      let watchedLayers = new Set(
        imported.layers.filter((layer) => layer.type === 'directory').map((layer) => layer.dir),
      );
      watcher = watchFiles(
        [...sourceRoots, ...mapFiles],
        {
          ignoreInitial: true,
          ignored: (candidate, stats) => {
            const resolved = path.resolve(candidate);
            return mapFiles.some((mapFile) => resolved === mapFile || mapFile.startsWith(resolved + path.sep))
              ? false
              : ignoredSource(candidate, stats);
          },
        },
        { since: sourcesReadAt, create: watchRoots },
      );
      watcher.on('error', onError);
      await startupWait(waitForWatcherReady(watcher));
      const saved = new Set(),
        gate = savedContentGate();
      retry = createSourceRetry({ run: () => reloads.request().catch(onError), files: () => [...saved] });
      reloads = modelDrivenReloadQueue(
        retriedReload({
          saved,
          retry,
          onError,
          isStopping: () => stopping,
          reload: gatedReload({
            saved,
            gate,
            reload: async () => {
              const next = await importModelDrivenProject(project),
                maps = await readTargetMappings(targets, next);
              // Preserve the same importer failure admission as the one-target runner.
              publishModelDrivenReload({ replace() {} }, next, []);
              await targetSessions.replace(next, maps);
              imported = next;
              ignoredSource = watchFilter();
              const nextLayers = new Set(
                imported.layers.filter((layer) => layer.type === 'directory').map((layer) => layer.dir),
              );
              const addedLayers = [...nextLayers].filter((dir) => !watchedLayers.has(dir));
              if (addedLayers.length) watcher.add(addedLayers);
              watchedLayers = nextLayers;
              // Only this session's own app tab reloads. Login pages and attached
              // user tabs remain under their existing owner's control.
              const active = targetSessions.current();
              const refreshed =
                !stopping &&
                active?.inspector &&
                active.live &&
                (await refreshModelDrivenPage(page, active.target.origin, reloadStopped.signal));
              if (refreshed) console.log('Reloaded model-driven app with local Solution resources.');
              return refreshed === true;
            },
          }),
        }),
      );
      watcher.on('all', (event, f) => {
        if (isOutput.parentFolder(event, f)) return;
        const file = path.resolve(f);
        saved.add(file);
        gate.touch(file);
        clearTimeout(reloadTimer);
        reloadTimer = setTimeout(() => {
          reloads.request().catch(onError);
        }, 150);
      });
    }
    console.log(
      `${openingAppLine(origin)} ${args['local-simulation'] ? 'Local Mirage simulation; app actions use this loopback runtime.' : 'Local scripts are overlaid in this browser; app actions use the selected environment.'}`,
    );
    console.log(
      'Close the dedicated browser or press Ctrl+C to stop. Resource queries and credentials are omitted from the report.',
    );
    let loaded;
    // Page requests and navigations, including a sign-in redirect, are progress for the start deadline.
    deadline?.watchPage(page);
    try {
      loaded = await startupWait(
        waitForStartupPage(
          page,
          url.href,
          startupWaitOptions(args, {
            progress,
            stopped,
            signal: deadline?.signal,
            modelDriven: Boolean(args['local-simulation']),
            nativeModelDriven: !args['local-simulation'],
          }),
        ),
      );
    } catch (error) {
      throw Object.assign(new Error(`Could not open the model-driven app: ${cleanError(error)}`), {
        code: error.code,
        phase: error.phase,
      });
    }
    deadline?.finish();
    if (timeout) timer = setTimeout(stop, timeout);
    if (loaded) {
      console.log(readyLine(args['local-simulation'] ? 'mirage' : 'lense', url.href));
      console.log(
        `${MODEL_DRIVEN_READY} document loaded. Sign-in and native application readiness remain unverified. ${
          args['no-reload']
            ? 'Live reload is paused (--no-reload): a saved declared Solution webresource or mapped PCF resource is read again but the app tab is not reloaded; reload the tab yourself or turn on live reload in the panel.'
            : 'Edit a declared Solution webresource or mapped PCF resource to reload.'
        }`,
      );
    } else if (page.isClosed()) {
      // A closed page ends the session, whatever the browser still shows; the finally block then closes the browser.
      console.log('browser closed before start-up finished');
      stop();
    }
    await stopped;
    if (primaryFailure) throw primaryFailure;
  } catch (error) {
    primaryFailure = error;
    throw error;
  } finally {
    stop();
    stopping = true;
    reloadStopped.abort();
    clearTimeout(timer);
    clearTimeout(reloadTimer);
    retry?.close();
    releaseSignals();
    context.off('close', stop);
    browser?.off('disconnected', stop);
    page?.off('close', stop);
    page?.off('framenavigated', onNavigation);
    stopDialogs();
    const cleanupFailures = await cleanupModelDrivenSession(
      {
        startupTimedOut: ['startup_timeout', 'startup_cancelled'].includes(primaryFailure?.code),
        page,
        attached,
        close,
        watcher,
        reloads,
        targetSessions,
        release,
      },
      onError,
    );
    await deadline?.settled();
    const report =
      targetSessions?.report() ??
      createModelDrivenOverlay({
        origin,
        imported,
        mappings: mappings.get(selected.id),
        localSimulation: Boolean(args['local-simulation']),
      }).report();
    report.localSimulation = Boolean(args['local-simulation']);
    try {
      if (args.output) {
        const file = path.resolve(args.output);
        report.writesFiles = [file];
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, JSON.stringify(report, null, 2) + '\n');
        console.log(`Model-driven overlay report: ${file}`);
      }
    } catch (error) {
      cleanupFailures.push(error);
      onError(error);
    }
    console.log(
      `Model-driven overlay stopped${cleanupFailures.length ? ' with cleanup failures' : ''}: ${report.applied} local resource applications; ${report.currentRevisionApplied} on the current revision; ${report.resources.filter((resource) => resource.currentRevisionApplied === 0).length} current resources not observed.`,
    );
    if (cleanupFailures.length) {
      const causes = [...new Set([...(primaryFailure ? [primaryFailure] : []), ...cleanupFailures])];
      // eslint-disable-next-line no-unsafe-finally -- Cleanup failures explicitly retain the primary failure in causes.
      if (causes.length === 1) throw causes[0];
      // eslint-disable-next-line no-unsafe-finally -- Aggregate both primary and cleanup failures instead of replacing the primary silently.
      throw new AggregateError(
        causes,
        primaryFailure ? `${cleanError(primaryFailure)} (cleanup also failed).` : 'Model-driven cleanup failed.',
      );
    }
  }
  return 0;
}
