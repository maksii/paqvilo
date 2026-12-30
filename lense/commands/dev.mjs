// `paqvilo dev`: the development loop.
import { sourceSelectionText } from '../source-reports.mjs';
import path from 'node:path';
import { DEV_READY } from '../dev-messages.mjs';
import { redactText, redactUrl } from '../agent-server.mjs';
import { setupLaunchFlags } from '../../mirage/lib/launch-settings.mjs';
import { watchRootFiles } from '../../mirage/lib/source-watcher.mjs';
import { watchFiles } from '../watch-files.mjs';
import { createSourceRetry, heldFileError, heldFilesSync } from '../source-retry.mjs';
import { readLocalFileSync } from '../local-file.mjs';
import { openBrowser, refreshPages } from '../browser.mjs';
import { catalogueOptions, loadDevTargets } from '../config.mjs';
import { paqviloCommand } from '../command-hint.mjs';
import { urlKey } from '../portal-model.mjs';
import { compareWebFile } from '../online.mjs';
import { gitDirectories } from '../git.mjs';
import { panelVisibilityNotice, servedByLocalMirage } from '../panel.mjs';
import { describeMirage } from '../mirage-identity.mjs';
import { printable } from '../printable.mjs';
import { guardShutdownSignals, onShutdownSignals, shutdownSignalCounter } from '../signal-forwarding.mjs';
import { startupProgress, startupWaitOptions, waitForStartupPage } from '../startup-progress.mjs';

const time = () => new Date().toLocaleTimeString('en-GB');
/** Lines of every activated portal share one terminal: say which one they belong to. */
const tag = (session) => `${session.cfg.siteName ?? 'portal'}@${session.cfg.envName ?? 'env'}`;
const short = (commit) => (typeof commit === 'string' ? commit.slice(0, 7) : null);
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

const displayRequest = (value) => (value?.startsWith('/') ? value.split(/[?#]/, 1)[0] : redactUrl(value));

function logHitNotes(hit, label, log) {
  for (const note of hit.notes ?? []) log(`${time()}  ${label}  WARN   ${hit.url}  ${note.rel}: ${note.reason}`);
}

function logVerboseHit(hit, label, verbose, log) {
  if (!verbose && hit.page) return false;
  if (hit.type === 'file') log(`${time()}  ${label}  local  ${hit.url}  <-  ${hit.sources[0].rel}`);
  else
    for (const source of hit.sources ?? [])
      log(`${time()}  ${label}  html   ${hit.url}  ${source.action}  <-  ${source.rel}`);
  return true;
}

function prepareHitTally(hit, tallies, pageUrls, flush) {
  if (hit.navigation) {
    flush(hit.page);
    pageUrls.set(hit.page, hit.url);
    tallies.set(hit.page, { url: hit.url, files: 0, blocks: 0, patches: 0, late: false, timer: null });
  } else if (!tallies.has(hit.page)) {
    // sources requested after the summary of this page was printed (lazy loads, polling)
    if (!hit.sources?.length) return null;
    tallies.set(hit.page, {
      url: pageUrls.get(hit.page) ?? hit.url,
      files: 0,
      blocks: 0,
      patches: 0,
      late: true,
      timer: null,
    });
  }
  return tallies.get(hit.page);
}

function countHitSources(hit, tally) {
  if (hit.type === 'file') {
    tally.files++;
    return;
  }
  for (const source of hit.sources ?? []) {
    if (/* NOSONAR */ /^patched/.test(source.action))
      // NOSONAR: preserve the original string or regex dispatch
      tally.patches++; // NOSONAR: preserve coercion of absent or non-string action metadata
    else tally.blocks++;
  }
}

function printMirageSummary(cfg, model, log) {
  log(
    'runtime     Mirage renders local sources and owns page reloads; the toolkit panel remains available for inspection and editing',
  );
  log(`source map  ${model.webFileByUrl.size} web-file URLs, ${model.inlineSources.length} inline sources`);
}

function printBaselineSummary(session, cfg, log) {
  const requested = cfg.site.markup.requestedBaseline ?? cfg.site.markup.baseline;
  let pinned = ' (unavailable)';
  if (session.baseline.available)
    pinned =
      requested !== session.baseline.spec
        ? ` (pinned at ${short(session.baseline.commit)})`
        : ` @ ${short(session.baseline.commit)}`;
  log(`scope       ${cfg.site.scope}, baseline ${requested}${pinned}`);
  if (session.head) {
    const pinHint = requested === 'HEAD' ? '; Pin HEAD in the panel to update it' : '';
    const drift =
      session.baseline.available && session.head.commit !== session.baseline.commit
        ? `   (HEAD differs from the baseline${pinHint})`
        : '';
    const headLabel = session.head.branch ? `branch ${session.head.branch}` : 'detached HEAD';
    log(`git         ${headLabel} @ ${short(session.head.commit)}${drift}`);
  }
}

function printSummaryDiagnostics(session, cfg, model, rewriter, log) {
  if (!session.baseline.available)
    log(
      `  WARNING: "${cfg.site.markup.baseline}" is not a git ref here, so there is no baseline: template/snippet changes cannot be shown${cfg.site.scope === 'changed' ? " and scope 'changed' overrides nothing" : ''}`,
    );
  for (const warning of model.warnings.slice(0, 3)) log(`  note: ${warning}`);
  for (const unsupported of rewriter.unsupported.slice(0, 3))
    log(`  NEEDS DEPLOY: ${unsupported.rel} - ${unsupported.reason}`);
  if (model.warnings.length > 3 || rewriter.unsupported.length > 3)
    log(
      `diagnostics ${plural(model.warnings.length, 'source warning')}, ${plural(rewriter.unsupported.length, 'deployment-only source')}; full details in the panel or "${paqviloCommand(['lense', 'doctor'], { script: 'doctor' })}"`,
    );
}

/**
 * Compare only resources the developer actually visits, with a bounded queue and stale-result
 * protection. A result stays good for a while: the online copy only changes with a deployment,
 * and a local save re-queues its own file anyway.
 */
export function trackOnlineState(
  session,
  { compare = compareWebFile, concurrency = 4, maxEntries = 512, maxAgeMs = 300_000 } = {},
) {
  if (!Number.isInteger(concurrency) || concurrency < 1)
    throw new Error('Comparison concurrency must be a positive integer');
  if (!Number.isInteger(maxEntries) || maxEntries < concurrency)
    throw new Error('Comparison history limit must be at least the concurrency');
  if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) throw new Error('Comparison max age must be non-negative');
  const known = new Map();
  const pending = new Map();
  const active = new Map();
  let running = 0;
  let closed = false;
  const discard = (key) => {
    known.delete(key);
    pending.delete(key);
    session.onlineState.delete(key);
    active.get(key)?.controller.abort();
  };
  const pump = () => {
    while (!closed && running < concurrency && pending.size) {
      // A save supersedes a comparison, but waits for its aborted request to finish before
      // starting the replacement. Repeated saves never occupy every network slot for one file.
      const next = [...pending].find(([key]) => !active.has(key));
      if (!next) break;
      const [key, entry] = next;
      pending.delete(key);
      const job = {
        entry,
        target: { url: entry.url, file: entry.file },
        version: entry.version,
        controller: new AbortController(),
      };
      active.set(key, job);
      running++;
      Promise.resolve()
        .then(() => compare(session.cfg.origin, job.target, { signal: job.controller.signal }))
        .then(({ state }) => {
          if (closed || job.controller.signal.aborted || known.get(key) !== entry || entry.version !== job.version)
            return;
          session.onlineState.set(key, state);
          entry.checkedAt = Date.now();
          session.emit('online-state');
        })
        .catch(() => {})
        .finally(() => {
          if (active.get(key) === job) active.delete(key);
          running--;
          pump();
        });
    }
  };
  const queue = (key, entry) => {
    entry.version++;
    session.onlineState.delete(key);
    active.get(key)?.controller.abort();
    pending.set(key, entry);
  };
  const hit = (event) => {
    if (closed || event.type !== 'file' || !event.sources?.[0]?.rel) return;
    const key = urlKey(event.url);
    const file = path.resolve(session.cfg.sourceDir, event.sources[0].rel);
    const previous = known.get(key);
    if (previous) {
      known.delete(key);
      known.set(key, previous);
      if (previous.file === file && (active.has(key) || pending.has(key) || Date.now() - previous.checkedAt < maxAgeMs))
        return;
      previous.file = file;
      queue(key, previous);
      pump();
      return;
    }
    while (known.size >= maxEntries) discard(known.keys().next().value);
    const entry = { url: event.url, file, version: 0, checkedAt: 0 };
    known.set(key, entry);
    pending.set(key, entry);
    pump();
  };
  const refreshed = ({ files = [], baselineChanged = false } = {}) => {
    const changed = new Set(files.map((file) => path.resolve(file)));
    for (const [key, entry] of known) {
      const resolved = session.resolver?.resolve(entry.url);
      if (session.resolver && !resolved) {
        discard(key);
        continue;
      }
      const nextFile = resolved ? path.resolve(resolved.file) : entry.file;
      if (!changed.has(entry.file) && nextFile === entry.file && !baselineChanged) continue;
      entry.file = nextFile;
      queue(key, entry);
    }
    pump();
  };
  session.on('hit', hit);
  session.on('refreshed', refreshed);
  return () => {
    closed = true;
    for (const job of active.values()) job.controller.abort();
    pending.clear();
    for (const key of known.keys()) session.onlineState.delete(key);
    known.clear();
    session.off('hit', hit);
    session.off('refreshed', refreshed);
  };
}

/**
 * What the overlay served, on the terminal. A page load produces dozens of file hits; they are
 * folded into one line per navigation so warnings and saves stay visible all day. PAQVILO_DEBUG
 * (or `verbose`) prints every file. Warnings and faults are printed as they happen.
 */
export function logHits(
  session,
  log = console.log,
  { verbose = Boolean(process.env.PAQVILO_DEBUG), settleMs = 700 } = {},
) {
  const label = tag(session);
  const tallies = new Map();
  const pageUrls = new WeakMap();
  const plural = (n, word, suffix = 's') => `${n} ${word}${n === 1 ? '' : suffix}`;
  const flush = (page) => {
    const tally = tallies.get(page);
    if (!tally) return;
    clearTimeout(tally.timer);
    tallies.delete(page);
    const parts = [];
    if (tally.files) parts.push(plural(tally.files, 'local file'));
    if (tally.blocks) parts.push(plural(tally.blocks, 'inline block'));
    if (tally.patches) parts.push(plural(tally.patches, 'patch', 'es'));
    log(
      `${time()}  ${label}  page   ${tally.url}  ${tally.late ? 'later: ' : ''}${parts.length ? parts.join(', ') : 'nothing from local sources'}`,
    );
  };
  const onHit = (source) => {
    const url = displayRequest(source.url);
    const hit = url === source.url ? source : { ...source, url };
    logHitNotes(hit, label, log);
    if (logVerboseHit(hit, label, verbose, log)) return;
    if (hit.uncommitted && !shownUrls.has(hit.page)) shownUrls.set(hit.page, pageUrls.get(hit.page));
    const tally = prepareHitTally(hit, tallies, pageUrls, flush);
    if (!tally) return;
    countHitSources(hit, tally);
    clearTimeout(tally.timer);
    tally.timer = setTimeout(() => flush(hit.page), settleMs);
    tally.timer.unref?.();
  };
  const onFault = (err, url) =>
    log(
      `${time()}  ${label}  ERROR  overlay could not apply to ${displayRequest(url)}: ${redactText(err.message.split('\n')[0])}`,
    );
  // The portal serves another version of some files than the baseline: said once per set of files, when Git has
  // been asked which version it is.
  let servedSaid = '';
  const onServed = (snapshot) => {
    const text = servedVersionLine(snapshot);
    if (!text || text === servedSaid) return;
    servedSaid = text;
    log(`${time()}  ${label}  NOTE   ${text}`);
  };
  // The address opened no page (a download, a 204 answer): the lines after it are about the page still shown.
  const shownUrls = new WeakMap();
  const onCancelled = ({ page }) => {
    if (!shownUrls.has(page)) return;
    const url = shownUrls.get(page);
    shownUrls.delete(page);
    pageUrls.set(page, url);
    const tally = tallies.get(page);
    if (!tally) return;
    if (tally.files + tally.blocks + tally.patches) Object.assign(tally, { url: url ?? tally.url, late: true });
    else {
      clearTimeout(tally.timer);
      tallies.delete(page);
    }
  };
  const onCommitted = ({ page }) => shownUrls.delete(page);
  session.on('hit', onHit);
  session.on('navigation-cancelled', onCancelled);
  session.on('navigation-committed', onCommitted);
  session.on('fault', onFault);
  session.on('served', onServed);
  return () => {
    session.off('hit', onHit);
    session.off('navigation-cancelled', onCancelled);
    session.off('navigation-committed', onCommitted);
    session.off('fault', onFault);
    session.off('served', onServed);
    for (const tally of tallies.values()) clearTimeout(tally.timer);
    tallies.clear();
  };
}

/**
 * One line for the terminal about files the portal serves in another version than the baseline (served-version.mjs
 * snapshot); empty while Git is still being asked, and when nothing differs.
 */
export function servedVersionLine(snapshot) {
  const differing = (snapshot?.files ?? []).filter((file) => file.state === 'differs');
  if (!differing.length || snapshot.search?.state === 'searching' || !snapshot.search) return '';
  // The files Git explains, when there are any: a file no version explains does not speak for a ref.
  const explained = differing.filter((file) => file.versions?.fits?.length);
  const files = explained.length ? explained : differing;
  const names = files
    .slice(0, 3)
    .map((file) => file.rel.split('/').pop())
    .join(', ');
  const what = `${files.length} file${files.length === 1 ? ' is' : 's are'} served in another version than the baseline ${snapshot.baseline?.spec ?? 'HEAD'} holds (${names}${files.length > 3 ? ', …' : ''})`;
  if (snapshot.search.state === 'unavailable') return `${what}: Git could not be asked which version that is`;
  const it = files.length === 1 ? 'it' : 'them';
  const ref = snapshot.search.refs?.[0];
  if (ref) {
    // A ref name is printed as a command only when no shell reads anything into it; the panel offers the others.
    const target = ref.ambiguous ? (ref.ref ?? ref.name) : ref.name;
    const how = /^[\w./-]+$/.test(target) ? `use --baseline ${target} (or the panel)` : 'use the panel';
    return `${what}: the pages opened show ${it} as ${/^[\w./-]+$/.test(ref.name) ? ref.name : 'a ref'} ${ref.commit.slice(0, 7)} has ${it}; ${how} to lay this checkout over the version served`;
  }
  const scope = snapshot.search.limited ? ' among the newest versions and refs compared' : ' of this repository';
  return `${what}: no branch or tag${scope} holds what the portal serves`;
}

/**
 * The site id this session's Mirage reports (runtime.site). A Mirage session's siteName is a display name ("portal
 * Mirage"); its runtime reports the catalogue site it was started for, or the project's portal without a catalogue.
 */
function sessionSiteId(cfg) {
  if (!cfg.mirage) return cfg.siteName;
  return cfg.configFile ? (cfg.catalogueSite ?? cfg.mirageSite) : cfg.mirageSession?.portal;
}

/** Which Mirage serves the target (cfg.mirageIdentity), and a note when it reports another site. */
export function logServedBy(cfg, log = console.log) {
  if (!cfg.mirageIdentity) return;
  log(`served by   ${cfg.siteName} @ ${cfg.envName}: ${describeMirage(cfg.mirageIdentity)}`);
  const servedSite = cfg.mirageIdentity.runtime.site;
  const site = sessionSiteId(cfg);
  if (servedSite && site && servedSite !== site)
    log(`  note: the Mirage at ${cfg.origin} reports site ${printable(servedSite)}; this session's site is ${site}.`);
}

export function printSummary(session, log = console.log) {
  const { cfg, model, rewriter } = session;
  log(`site        ${cfg.siteName} @ ${cfg.envName}  ${cfg.origin}`);
  if (cfg.chosen)
    log(
      `            (site from ${cfg.chosen.site}, environment from ${cfg.chosen.env}; "${paqviloCommand(['lense', 'list'], { script: 'list', config: cfg.configFile })}" shows the choices)`,
    );
  for (const note of cfg.notes ?? []) log(`  note: ${note}`);
  if (cfg.caution)
    log(
      `  CAUTION: ${cfg.envName} holds real data. Nothing is uploaded, but what you do in the browser there is real.`,
    );
  log(
    `sources     ${cfg.sourceDir}${model.format === 'enhanced' ? '   (enhanced data model: page JS/CSS, templates and snippets are fields of the component XML)' : ''}`,
  );
  if (cfg.sourceSelection) {
    log(sourceSelectionText(cfg.sourceSelection, 'at launch'));
    log('            Source profile changes take effect on the next launch.');
  }
  if (cfg.mirage) {
    printMirageSummary(cfg, model, log);
    return;
  }
  printBaselineSummary(session, cfg, log);
  log(`web files   ${model.webFileByUrl.size} URLs mapped to local files`);
  log(`inline      ${rewriter.activeBlocks} custom JS/CSS blocks (pages, forms, lists)`);
  log(`markup      ${rewriter.patches.length} changed templates/snippets/page copies patched into pages`);
  printSummaryDiagnostics(session, cfg, model, rewriter, log);
}

// A source refresh is waited for until it has gone this long without progress (a hang guard, not a deadline).
export const SOURCE_REFRESH_SILENCE_MS = 60_000;

// A recursive native event may name only the directory. Re-enumerating it cannot detect an in-place
// edit when the child names are unchanged. Check only the component the portal already opened.
function componentChanged(session, file) {
  const cached = session.model?.xmlCache?.get(file);
  if (!cached) return false;
  try {
    return readLocalFileSync(file, { root: session.cfg.sourceDir, encoding: 'utf8' }) !== cached.text;
  } catch {
    // Let the regular model loader handle a removed, replaced or unreadable component.
    return true;
  }
}

/**
 * Watches the sources and keeps session + open tabs up to date. Returns the watcher.
 * `baselinePollMs`: fallback interval for Git ref checks (default 15 s with the repository
 * watcher, 2 s without one). `gitWatch: false` disables the repository watcher.
 */
export function watchSources(
  session,
  context,
  { reload = true, log = console.log, baselinePollMs, gitWatch = true } = {},
) {
  const { cfg } = session;
  const label = tag(session);
  const dirs = [cfg.sourceDir];
  for (const rule of cfg.site.routes ?? []) {
    if (rule.dir) dirs.push(path.resolve(cfg.sourceDir, rule.dir));
    if (rule.file) dirs.push(path.resolve(cfg.sourceDir, rule.file));
  }
  const watchRoots = [...new Set(dirs.map((dir) => path.resolve(dir)))];
  const watcher = watchFiles(
    watchRoots,
    {
      ignoreInitial: true,
      ignored: (p) => {
        // An explicitly selected checkout/route can itself live below an ignored directory.
        // Ignore generated children relative to watched roots, never their parent directories.
        const file = path.resolve(p);
        let contained = false;
        for (const root of watchRoots) {
          const rel = path.relative(root, file);
          if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue;
          if (!/(?:^|[\\/])(?:\.git|node_modules|\.portalconfig|\.paqvilo)(?:[\\/]|$)/.test(rel)) return false;
          contained = true;
        }
        return contained;
      },
      awaitWriteFinish: { stabilityThreshold: 60, pollInterval: 20 },
    },
    { create: watchRootFiles },
  );
  const pending = new Map();
  // Saves no refresh could read yet: they go out with the next save, or when `retry` asks for them.
  const unread = new Map();
  let timer = null;
  let busy = false;
  let closed = false;
  let flight = null;
  // Solution folders whose files answer portal addresses (code component bundles, Solution web resources) are found
  // page by page (session 'watch'): they are watched from then on, so a saved bundle refreshes like any source.
  const watchMore = (folders) => {
    if (!closed) watcher.add(folders);
  };
  if (session.watchPaths?.length) watcher.add(session.watchPaths);
  session.on?.('watch', watchMore);
  let baselineChanged = false;
  let baselineUnread = false;
  let baselineFlight = null;
  const refreshAbort = new AbortController();
  let lastActivity = Date.now();
  const idleWaiters = new Set();
  const retry = createSourceRetry({ run: () => flush(), files: () => [...unread.keys()] });
  const waitsForRead = () => unread.size > 0 && retry.pending && retry.waits;
  // For a caller waiting on the effect of saves: Infinity while a save is queued or being refreshed, otherwise the
  // time of the watcher's last activity (a save seen, a refresh started or finished).
  watcher.progress = () =>
    busy || timer || pending.size || baselineChanged || waitsForRead() ? Infinity : lastActivity;
  // Verification must not start a no-reload probe while a previous save still has a browser
  // refresh queued. Wait for completed work and a short quiet period. Progress (a refresh completing,
  // a change queued or processed) restarts the silence guard, which is a hang guard only.
  watcher.whenIdle = ({ silenceMs = SOURCE_REFRESH_SILENCE_MS } = {}) =>
    new Promise((resolve, reject) => {
      const startedAt = Date.now();
      const waiter = {
        timer: null,
        finish: (error) => {
          clearTimeout(waiter.timer);
          idleWaiters.delete(waiter);
          if (error) reject(error);
          else resolve();
        },
      };
      const check = () => {
        if (closed) return waiter.finish();
        if (!busy && !timer && !pending.size && !baselineChanged && !waitsForRead() && Date.now() - lastActivity >= 200)
          return waiter.finish();
        const silentMs = Date.now() - Math.max(lastActivity, startedAt);
        if (silentMs >= silenceMs) return waiter.finish(sourceRefreshSilenceError(silentMs, silenceMs));
        waiter.timer = setTimeout(check, 50);
      };
      idleWaiters.add(waiter);
      check();
    });
  const flush = () => {
    timer = null;
    // One reload at a time. A reload asked for while the previous one is between receiving its
    // document and showing it leaves the tab dead, and saves come in bursts (save + format on save,
    // save all). What arrives meanwhile stays in `pending` and goes out as one reload afterwards.
    if (closed || busy || (!pending.size && !baselineChanged && !unread.size)) return;
    for (const [file, exact] of unread) if (!pending.has(file)) pending.set(file, exact);
    unread.clear();
    retry.started();
    const files = [];
    for (const [file, exact] of pending) {
      if (exact || componentChanged(session, file)) files.push(file);
    }
    pending.clear();
    if (!files.length && !baselineChanged) return;
    busy = true;
    lastActivity = Date.now();
    const force = baselineChanged || baselineUnread;
    baselineChanged = baselineUnread = false;
    flight = run(files, force);
    session.watchedRefresh = flight;
  };
  const finishRefresh = () => {
    busy = false;
    lastActivity = Date.now();
    if (
      refreshIsPending(
        () => closed,
        () => pending.size,
        () => baselineChanged,
        () => timer,
      )
    )
      timer = setTimeout(flush, 120);
  };
  const run = (saved, force) =>
    runSourceRefresh(saved, force, {
      session,
      cfg,
      context,
      reload,
      label,
      log,
      refreshAbort,
      isClosed: () => closed,
      finish: finishRefresh,
      retry,
      keepUnread: (files, baseline = false) => {
        for (const file of files) unread.set(file, true);
        baselineUnread ||= baseline;
      },
    });
  const queueSave = (file, exact) => {
    if (closed) return;
    lastActivity = Date.now();
    if (exact || !pending.has(file)) pending.set(file, exact);
    clearTimeout(timer);
    timer = setTimeout(flush, 120);
  };
  watcher.on('all', (_event, file) => queueSave(path.resolve(file), true));
  watcher.on('raw', (_event, name, details) => {
    if (
      closed ||
      !session.model?.xmlCache?.size ||
      typeof name !== 'string' ||
      typeof details?.watchedPath !== 'string'
    )
      return;
    const changed = path.resolve(details.watchedPath, name);
    // Keep an outstanding directory check behind a subsequent write while Chokidar waits for it to settle.
    if (pending.get(changed) === false) return queueSave(changed, false);
    const file = path.join(changed, 'powerpagecomponent.xml');
    if (session.model.xmlCache.has(file)) queueSave(file, false);
  });
  // Initial watch enumeration ignores existing files; reconcile once it has established the
  // watch so edits during async startup/browser launch cannot disappear into that gap.
  let resolveReady;
  watcher.ready = new Promise((resolve, reject) => {
    resolveReady = resolve;
    watcher.once('ready', () => {
      if (closed) {
        resolve();
        return;
      }
      try {
        session.reconcile?.();
        resolve();
      } catch (err) {
        reject(err);
      }
    });
    watcher.once('error', reject);
  });
  // Keep legacy callers that only listen to Chokidar's ready event safe from unhandled rejects.
  watcher.ready.catch(() => {});
  // Commit/ref changes can occur without a source save (also in linked Git worktrees). The
  // repository's HEAD and refs are watched so a checkout, commit or fetch is noticed at once;
  // a slow poll stays as a fallback. Only the requested ref is resolved, never the whole extract.
  // A session pinned to a full commit cannot move: it only keeps its HEAD awareness current.
  const immutableBaseline = session.baseline?.available && session.baseline.spec === session.baseline.commit;
  const tracksBaseline = !immutableBaseline && typeof session.baseline?.checkForUpdate === 'function';
  let tracksHead = typeof session.refreshHead === 'function';
  let repository = null;
  let repositoryTimer = null;
  let baselineTimer = null;
  // A Git that gives no answer is asked again on every repository check; the user is told once, and again only
  // after Git has answered in between.
  let gitSilent = false;
  const gitNoAnswer = (err) => {
    if (!gitSilent && !closed)
      log(`${time()}  ${label}  WARN   Git did not answer (${err.message}); asking again on the next repository check`);
    gitSilent = true;
  };
  const checkRepository = () => {
    if (closed || baselineFlight) return;
    baselineFlight = (async () => {
      if (!located) await locate();
      if (closed) return;
      if (tracksHead)
        await session.refreshHead().then(() => {
          gitSilent = false;
        }, gitNoAnswer);
      if (!tracksBaseline) return;
      const changed = await session.baseline.checkForUpdate();
      if (!changed || closed) return;
      baselineChanged = true;
      lastActivity = Date.now();
      if (!timer) timer = setTimeout(flush, 120);
    })()
      .catch((err) => log(`${time()}  ${label}  ERROR  baseline watcher: ${err.message}`))
      .finally(() => {
        baselineFlight = null;
      });
  };
  // Whether Git has answered where the repository lives (or that there is none). Until it has, every repository
  // check asks again, and HEAD and the baseline are polled.
  let located = false;
  const poll = () => {
    clearInterval(baselineTimer);
    baselineTimer = null;
    if (closed || (!tracksBaseline && !tracksHead)) return;
    baselineTimer = setInterval(checkRepository, baselinePollMs ?? (repository ? 15_000 : 2000));
    baselineTimer.unref();
  };
  const locate = async () => {
    // Where a checkout keeps its repository does not change during a session: Git is asked once per session.
    let directories = session.repository ?? null;
    try {
      directories ??= await gitDirectories(cfg.sourceDir, Boolean(cfg.sourceSelection));
    } catch (err) {
      gitNoAnswer(err);
      return;
    }
    located = true;
    gitSilent = false;
    if (closed) return;
    // The session reads the repository's files from here on, so a save or a poll starts Git only for what changed.
    session.followRepository?.(directories);
    // Git answered that there is no repository: no HEAD to follow; do not spawn Git for it on every poll.
    if (directories === null) tracksHead = false;
    if (directories && gitWatch) {
      try {
        const roots = new Set([directories.gitDir, directories.commonDir].map((dir) => path.resolve(dir)));
        const refs = path.join(directories.commonDir, 'refs');
        // Only HEAD, packed-refs and refs/ matter; objects/ and the index must not be traversed.
        const interesting = (p) => {
          const resolved = path.resolve(p);
          if (roots.has(resolved) || resolved === refs || resolved.startsWith(refs + path.sep)) return true;
          return roots.has(path.dirname(resolved)) && /^(?:HEAD|packed-refs)$/.test(path.basename(resolved));
        };
        repository = watchFiles([...roots], { ignoreInitial: true, ignored: (p) => !interesting(p) });
        repository.on('all', () => {
          if (closed) return;
          clearTimeout(repositoryTimer);
          repositoryTimer = setTimeout(checkRepository, 300);
        });
        repository.on('error', (err) => log(`${time()}  ${label}  ERROR  repository watcher: ${err.message}`));
        // Cover ref changes between initial session setup and repository enumeration.
        repository.once('ready', checkRepository);
        if (closed) {
          await repository.close();
          repository = null;
          return;
        }
      } catch (err) {
        log(`${time()}  ${label}  WARN   repository watcher unavailable, polling instead: ${err.message}`);
        repository = null;
      }
    }
    poll();
  };
  const repositoryReady = (async () => {
    if (!tracksBaseline && !tracksHead) return;
    await locate();
    // No answer: where the repository lives is unknown, so HEAD and the baseline are polled instead of watched.
    if (!located) poll();
  })().catch((err) => log(`${time()}  ${label}  ERROR  repository watcher: ${err.message}`));
  watcher.on('error', (err) => log(`${time()}  ${label}  ERROR  source watcher: ${err.message}`));
  const closeWatcher = watcher.close.bind(watcher);
  let closing;
  watcher.close = () => {
    if (closing) return closing;
    closed = true;
    session.off?.('watch', watchMore);
    resolveReady(); // a watcher closed before it is ready ends its ready wait
    refreshAbort.abort();
    for (const waiter of idleWaiters) waiter.finish();
    clearTimeout(timer);
    retry.close();
    clearTimeout(repositoryTimer);
    clearInterval(baselineTimer);
    pending.clear();
    unread.clear();
    closing = (async () => {
      const failures = [];
      const attempt = async (work) => {
        try {
          await work();
        } catch (error) {
          failures.push(error);
        }
      };
      await attempt(closeWatcher);
      await attempt(() => repositoryReady);
      clearInterval(baselineTimer);
      await attempt(() => repository?.close());
      await attempt(() => flight);
      await attempt(() => baselineFlight);
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, 'Source watcher shutdown failed.');
    })().catch((error) => {
      closing = null;
      throw error;
    });
    return closing;
  };
  return watcher;
}

function setupSourceOptions(cfg, args) {
  if (!cfg.sourceSelection && !cfg.site?.sourceProfiles && !args['source-profile']) return {};
  const absolute = (file) => (file ? path.resolve(args.cwd ?? process.cwd(), file) : undefined);
  return {
    env: cfg.catalogueEnv ?? cfg.envName,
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

function logIgnoredRefresh(saved, session, label, log) {
  if (!process.env.PAQVILO_DEBUG) return;
  const more = saved.length > 3 ? ` (+${saved.length - 3})` : '';
  log(
    `${time()}  ${label}  ignored  ${saved
      .slice(0, 3)
      .map((file) => session.rel(file))
      .join(', ')}${more}`,
  );
}

function logNewUnsupported(session, cfg, unsupportedBefore, label, log) {
  for (const item of cfg.mirage ? [] : session.rewriter.unsupported) {
    const key = `${item.rel}: ${item.reason}`;
    if (!unsupportedBefore.has(key)) log(`${time()}  ${label}  NEEDS DEPLOY  ${key}`);
  }
}

function logRefreshResult({ session, cfg, files, force, how, pageResults, reload, label, log }) {
  let baselineNote = '';
  if (force) baselineNote = `baseline ${session.baseline.spec}${files.length ? ', ' : ''}`;
  const names =
    baselineNote +
    files
      .slice(0, 3)
      .map((file) => session.rel(file))
      .join(', ') +
    (files.length > 3 ? ` (+${files.length - 3})` : '');
  const outcome = cfg.mirage
    ? '  (Mirage owns page reloads)'
    : ({
        css: '  -> styles swapped',
        reload: '  -> reloaded',
        skipped: '  -> no open tab shows that page',
        none: reload && session.liveReload === false ? '  (live reload is off)' : '',
      }[how] ?? '');
  log(`${time()}  ${label}  changed  ${names}${outcome}`);
  session.emit('refreshed', { files, how, baselineChanged: force, pageResults });
}

function warnUnavailableBaseline(force, session, label, log) {
  if (!force || session.baseline.available !== false) return;
  log(
    `${time()}  ${label}  WARN   ${session.baseline.error ?? 'Git baseline is unavailable; baseline-dependent overrides are disabled'}`,
  );
}

function trackedRefreshDecision(force, tracked, canRefresh) {
  if (!tracked.baselineChanged) return { force, refresh: false };
  return { force: true, refresh: canRefresh() };
}

function sourceRefreshSilenceError(silentMs, silenceMs) {
  return new Error(
    `Source refresh made no progress for ${silentMs} ms: no refresh completed and no change was queued or processed within the ${silenceMs} ms silence guard. This is a hang guard, not a limit on a refresh that keeps progressing.`,
  );
}

function refreshIsPending(isClosed, pendingSize, baselineChanged, hasTimer) {
  if (isClosed()) return false;
  if (pendingSize() || baselineChanged()) return !hasTimer();
  return false;
}

/** Those of the saved files that the session reads and that cannot be read now. */
function heldSaves(session, saved) {
  const held = heldFilesSync(saved);
  if (!held.length || typeof session.classifyChanges !== 'function') return held;
  const relevant = new Set(session.classifyChanges(held.map(({ file }) => file)).relevant);
  return held.filter(({ file }) => relevant.has(file));
}

/** The saves that are shown without the held files, which follow once they can be read. */
function withoutHeld(saved, held, { retry, keepUnread }) {
  if (!held.length) return saved;
  if (retry.waits) throw heldFileError(held);
  const waiting = new Set(held.map(({ file }) => file));
  keepUnread(waiting);
  void retry.failed(held);
  return saved.filter((file) => !waiting.has(file));
}

function reportUnread(error, saved, { retry, session, label, log }) {
  if (!retry.isNews(error)) return;
  log(`${time()}  ${label}  ERROR  ${error.message}`);
  session.emit('unread', error, saved);
}

async function runSourceRefresh(
  saved,
  force,
  { session, cfg, context, reload, label, log, refreshAbort, isClosed, finish, retry, keepUnread },
) {
  let held = [];
  try {
    held = heldSaves(session, saved);
    saved = withoutHeld(saved, held, { retry, keepUnread });
    if (!saved.length && !force) return;
    const unsupportedBefore = new Set(
      (cfg.mirage ? [] : session.rewriter.unsupported).map((item) => `${item.rel}: ${item.reason}`),
    );
    // Inline and structural saves wait for Git without blocking the requests of other tabs.
    const refreshFiles = force ? [] : saved;
    const refreshOptions = { deferChangeTracking: !force };
    const prepared =
      typeof session.refreshAsync === 'function'
        ? await session.refreshAsync(refreshFiles, refreshOptions)
        : session.refresh(refreshFiles, refreshOptions);
    if (isClosed()) return;
    // A scratch file or a note in the extract is nothing the browser could show.
    if (prepared?.ignored) {
      logIgnoredRefresh(saved, session, label, log);
      return;
    }
    const files = prepared?.files ?? saved;
    force ||= Boolean(prepared?.baselineChanged);
    // Web-only saves in scope 'all' do not need a Git result before serving fresh bytes.
    // Let the browser request those bytes while the badge comparison runs asynchronously.
    const pageResults = new Map();
    let how =
      reload && session.liveReload !== false
        ? await refreshPages(context, session, files, { force, outcomes: pageResults, signal: refreshAbort.signal })
        : 'none';
    if (prepared?.changeTrackingDeferred) {
      const tracked = await session.refreshChangeTracking(files);
      const decision = trackedRefreshDecision(
        force,
        tracked,
        () => !isClosed() && reload && session.liveReload !== false,
      );
      force = decision.force;
      if (decision.refresh)
        how = await refreshPages(context, session, files, {
          force: true,
          outcomes: pageResults,
          signal: refreshAbort.signal,
        });
    }
    if (isClosed()) return;
    warnUnavailableBaseline(force, session, label, log);
    logNewUnsupported(session, cfg, unsupportedBefore, label, log);
    logRefreshResult({ session, cfg, files, force, how, pageResults, reload, label, log });
    retry.succeeded(held);
  } catch (error) {
    keepUnread(saved, force);
    reportUnread(error, saved, { retry, session, label, log });
    void retry.failed(held);
  } finally {
    finish();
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
  const { startDevSessions } = await import('../dev-sessions.mjs');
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
    console.log(`\nopening ${displayRequest(startUrl)}`);
    try {
      const loaded = await waitForStartupPage(
        page,
        startUrl,
        startupWaitOptions(args, { progress: args.startup, stopped }),
      );
      logStartupReady(loaded);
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

export function logBrowserProfile(attached, cfg, profile) {
  const profileName = profile.name ? ` profile ${profile.name}` : '';
  const profileDirectory =
    profile.profileDirectory && profile.kind === 'external' ? ` (${profile.profileDirectory})` : '';
  // Without a selected profile directory an attached browser opens the tab in the profile whose window was active last.
  const unselected = attached && !profile.profileDirectory ? ' (last active profile)' : '';
  console.log(
    `browser     ${attached ? 'attached browser' : cfg.browser.channel}; ${profile.kind === 'legacy' || profile.kind === 'named' ? 'toolkit' : profile.kind}${profileName}${profileDirectory}${unselected}`,
  );
}

function watchBrowserEnd(context, stop) {
  const browser = context.browser();
  context.once('close', stop);
  browser?.once('disconnected', stop);
  return browser;
}

function logDevPanel(runtime, cfg) {
  if (!cfg.panel) return;
  const panel = runtime.active.get(cfg.origin).panel;
  const { keys } = panel;
  const visibilityNotice = panelVisibilityNotice(panel);
  if (visibilityNotice) console.log(visibilityNotice);
  // In front of a local Mirage there is no Online to switch to: the panel has no switch and the key does nothing.
  const mode = servedByLocalMirage(cfg) ? '' : `, ${keys.mode} switches local / online`;
  console.log(`dev panel   on the page: ${keys.panel} opens it, ${keys.hide} hides or shows it${mode}`);
}

function logDebugPort(debugPort) {
  if (!debugPort) return;
  const portHint = debugPort === 9222 ? '' : `; set its port to ${debugPort}`;
  console.log(`debugger    port ${debugPort} (VS Code: "paqvilo: attach to running dev browser"${portHint})`);
}

function logStartupReady(loaded) {
  if (!loaded) return;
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
