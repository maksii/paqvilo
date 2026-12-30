// Compare visited web files and refresh the overlay when sources or the Git baseline change.
import path from 'node:path';
import { watchRootFiles } from '../mirage/lib/source-watcher.mjs';
import { refreshPages } from './browser.mjs';
import { tag, time } from './dev-reports.mjs';
import { gitDirectories } from './git.mjs';
import { readLocalFileSync } from './local-file.mjs';
import { compareWebFile } from './online.mjs';
import { urlKey } from './portal-model.mjs';
import { createSourceRetry, heldFileError, heldFilesSync } from './source-retry.mjs';
import { watchFiles } from './watch-files.mjs';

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

// A source refresh is waited for until it has gone this long without progress (a hang guard, not a deadline).
const SOURCE_REFRESH_SILENCE_MS = 60_000;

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
      } catch (error) {
        reject(error);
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
  const gitNoAnswer = (error) => {
    if (!gitSilent && !closed)
      log(
        `${time()}  ${label}  WARN   Git did not answer (${error.message}); asking again on the next repository check`,
      );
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
      .catch((error) => log(`${time()}  ${label}  ERROR  baseline watcher: ${error.message}`))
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
    } catch (error) {
      gitNoAnswer(error);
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
        repository.on('error', (error) => log(`${time()}  ${label}  ERROR  repository watcher: ${error.message}`));
        // Cover ref changes between initial session setup and repository enumeration.
        repository.once('ready', checkRepository);
        if (closed) {
          await repository.close();
          repository = null;
          return;
        }
      } catch (error) {
        log(`${time()}  ${label}  WARN   repository watcher unavailable, polling instead: ${error.message}`);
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
  })().catch((error) => log(`${time()}  ${label}  ERROR  repository watcher: ${error.message}`));
  watcher.on('error', (error) => log(`${time()}  ${label}  ERROR  source watcher: ${error.message}`));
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
