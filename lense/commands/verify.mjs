// `paqvilo verify`: end-to-end proof that the loop works against the configured environment.
//
// The sources are copied to a temporary git repository, a real browser is opened on the online site
// through the overlay, the copies are edited the way a developer would, and the page is checked for
// each edit. Source changes stay in the copy and browser overlay; normal portal page code still runs.
import { sourceSelectionText } from '../source-reports.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { paqviloCommand } from '../command-hint.mjs';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { OverlaySession } from '../session.mjs';
import { openBrowser, attachSession } from '../browser.mjs';
import { enablePanel } from '../panel.mjs';
import { watchSources } from './dev.mjs';
import { pageKey, sourcesForDocumentLanguage } from '../html-rewriter.mjs';
import { PortalModel, sourceText, urlKey } from '../portal-model.mjs';
import { GIT_HANG_GUARD_MS, GitBaseline } from '../git.mjs';
import { editSource } from '../source-edit.mjs';
import { portalResourceUrl } from '../online.mjs';
import { replaceDelimitedAlternatives } from '../../mirage/lib/text-scanning.mjs';
import { shutdownSignalCounter } from '../signal-forwarding.mjs';
import { startPath as validateStartPath } from '../config-schema.mjs';
import { inspectionSources } from '../source-inspection.mjs';
import { deploymentDiagnosticCode } from '../resource-audit.mjs';

/** Waits `ms`; an interrupt clears the timer at once and ends the wait with the interrupt reason. */
function sleep(ms, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onInterrupt = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onInterrupt);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onInterrupt, { once: true });
  });
}
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const FONT_PATH = /\.(?:woff2?|ttf|otf|eot)$/i;
const FORM_SCRIPT_KINDS = ['basic-form-js', 'advanced-form-step-js', 'list-js'];
const COPY_EXCLUSIONS = new Set(['.git', '.paqvilo', 'node_modules']);

function copyVerificationSources(source, destination) {
  fs.cpSync(fs.realpathSync.native(source), destination, {
    recursive: true,
    filter: (file) => !COPY_EXCLUSIONS.has(path.basename(file)) && !fs.lstatSync(file).isSymbolicLink(),
  });
}

/**
 * Commit `directory` as the baseline of a new verification repository. The repository takes file modes from its index,
 * not from the file system (core.fileMode=false): `git init` enables core.fileMode wherever the file system keeps an
 * executable bit (Linux, macOS), and the worktree-to-commit `git diff` of the change tracking then never sees a mode
 * change staged by stageVerificationMode. It also commits every file as non-executable, so staging +x always changes it.
 */
export function commitVerificationBaseline(directory) {
  git(directory, 'init', '-q');
  git(directory, 'config', 'core.fileMode', 'false');
  git(directory, 'add', '-A');
  git(
    directory,
    '-c',
    'user.name=paqvilo',
    '-c',
    'user.email=paqvilo@localhost',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'baseline',
  );
}

async function copyVerificationControls(cfg, work) {
  const { roots } = await inspectionSources(cfg);
  const copies = [];
  for (const root of roots) {
    // The Controls folder in any letter case, as the catalogue reads it (mirage/lib/code-components.mjs).
    const folder = fs.readdirSync(root, { withFileTypes: true }).find((entry) => /^controls$/i.test(entry.name));
    const controls = folder ? path.join(root, folder.name) : path.join(root, 'Controls');
    if (!fs.lstatSync(controls, { throwIfNoEntry: false })?.isDirectory()) continue;
    const copy = path.join(work, 'solutions', String(copies.length));
    copyVerificationSources(controls, path.join(copy, 'Controls'));
    commitVerificationBaseline(copy);
    // Inspection canonicalizes Solution roots before returning assets to the verifier.
    copies.push(await fs.promises.realpath(copy));
  }
  return copies;
}

/** Make `file` differ from the baseline of `root` without changing its bytes (see commitVerificationBaseline). */
export function stageVerificationMode(root, file) {
  git(root, 'update-index', '--chmod=+x', '--', path.relative(root, file));
}
const DIAGNOSTIC_LIMITS = { entriesPerCategory: 200, textCharacters: 1000 };
// Hang guard for the evidence screenshot, which waits for the page's web fonts; matches the 120 s navigation guard.
const EVIDENCE_SCREENSHOT_GUARD_MS = 120_000;
// Hang guard for opening the start page of the portal under verification.
const START_PAGE_NAVIGATION_GUARD_MS = 120_000;
const diagnosticText = (value) => (typeof value === 'string' ? value.slice(0, DIAGNOSTIC_LIMITS.textCharacters) : '');
const diagnosticLocation = (value) => {
  const text = diagnosticText(value);
  if (/^(?:data|javascript):/i.test(text)) return '[inline URL omitted]';
  try {
    const url = new URL(text);
    return diagnosticText(url.origin + url.pathname);
  } catch {
    return text.replace(/[?#].*$/, ''); // NOSONAR: diagnosticText above enforces a 1000-code-unit bound.
  }
};

/** Page location for messages: a sign-in redirect's query carries state and nonce, so only its presence shows. */
export function redactedPageUrl(value) {
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}${url.search ? '?[redacted]' : ''}`;
  } catch {
    return '[redacted URL]';
  }
}

/** Why a headless run ends at a page that needs a sign-in, with the command that allows for one. */
export function signInNeeded(startPath, pageUrl, config, platform = process.platform) {
  const command = paqviloCommand(['lense', 'verify'], {
    script: 'verify',
    config,
    extra: ['--headed', '--signed-in', '--path', startPath],
    platform,
  });
  // Git Bash turns an argument that starts with a slash into a file path (docs/cli.md).
  const gitBash = platform === 'win32' ? '. In Git Bash, write MSYS_NO_PATHCONV=1 before the command.' : '';
  return `${startPath} needs a sign-in (ended on ${redactedPageUrl(pageUrl)}). Run: ${command}  and sign in in the window that opens${gitBash}`;
}

/**
 * Copy only bounded diagnostic fields: never the panel token, activities, or source bodies. Each needsDeploy row also
 * gets the `deploymentCode` that `lense audit` reports for the same condition (deploymentDiagnosticCode of
 * lense/resource-audit.mjs), or null; `sourceDir` (the verified source copy) lets inactive records be recognized.
 */
export function diagnosticSnapshot(state, { sourceDir } = {}) {
  const snapshot = { counts: {}, truncated: {} };
  for (const category of ['problems', 'notes', 'needsDeploy']) {
    const input = Array.isArray(state?.[category]) ? state[category] : [];
    snapshot.counts[category] = input.length;
    const fields = category === 'problems' ? ['type', 'text', 'rel', 'where'] : ['rel', 'reason'];
    snapshot.truncated[category] =
      input.length > DIAGNOSTIC_LIMITS.entriesPerCategory ||
      input.some((entry) =>
        fields.some(
          (field) => typeof entry[field] === 'string' && entry[field].length > DIAGNOSTIC_LIMITS.textCharacters,
        ),
      );
    snapshot[category] = input.slice(0, DIAGNOSTIC_LIMITS.entriesPerCategory).map((entry) => {
      if (category === 'notes') return { rel: diagnosticText(entry.rel), reason: diagnosticText(entry.reason) };
      if (category === 'needsDeploy')
        return {
          rel: diagnosticText(entry.rel),
          reason: diagnosticText(entry.reason),
          deploymentCode: deploymentDiagnosticCode(entry, { sourceDir }),
        };
      const problem = {
        type: diagnosticText(entry.type),
        text: diagnosticText(entry.text),
        count: Number.isSafeInteger(entry.count) && entry.count > 0 ? entry.count : 1,
      };
      if (entry.rel) problem.rel = diagnosticText(entry.rel);
      if (entry.where) problem.where = diagnosticLocation(entry.where);
      for (const key of ['status', 'line', 'col']) if (Number.isSafeInteger(entry[key])) problem[key] = entry[key];
      return problem;
    });
  }
  return snapshot;
}

export function compareDiagnostics(before, after) {
  if (!before || !after) return null;
  const result = {};
  for (const category of ['problems', 'notes', 'needsDeploy']) {
    // Appending a verification marker can shift line numbers without changing an existing error.
    const key =
      category === 'problems'
        ? (item) =>
            JSON.stringify([item.type, item.text, item.status, item.rel || item.where?.replace(/:\d+(?::\d+)?$/, '')])
        : (item) => JSON.stringify([item.rel, item.reason]);
    const previous = new Set(before[category].map(key));
    const current = new Set(after[category].map(key));
    result[category] = {
      existingCount: after[category].filter((item) => previous.has(key(item))).length,
      newObservations: after[category].filter((item) => !previous.has(key(item))),
      noLongerObserved: before[category].filter((item) => !current.has(key(item))),
      incomplete: before.truncated[category] || after.truncated[category],
    };
  }
  return result;
}

/** Strict mode treats new observations and truncated/missing diagnostics as an incomplete gate. */
export function assessVerification(checks, diagnostics, strict = false) {
  const failed = checks.filter((check) => check.ok === false).length;
  const exercised = checks.some(
    (check) =>
      check.ok &&
      /^(?:web file|PCF resource|page custom|basic-form|advanced-form|list-js|web template|content snippet)/.test(
        check.name,
      ),
  );
  const comparison = diagnostics?.comparison;
  const diagnosticsComplete = Boolean(comparison) && Object.values(comparison).every((item) => !item.incomplete);
  const newObservations = comparison
    ? Object.values(comparison).reduce((count, item) => count + item.newObservations.length, 0)
    : 0;
  return {
    passed: failed === 0 && exercised && (!strict || (diagnosticsComplete && newObservations === 0)),
    coverage: checks.some((check) => check.ok === null) ? 'partial' : 'complete',
    exercised,
    strict,
    diagnosticsComplete,
    newObservations,
    counts: {
      passed: checks.filter((check) => check.ok === true).length,
      failed,
      skipped: checks.filter((check) => check.ok === null).length,
    },
  };
}

/** Choose the page blocks that belong to the displayed document and its language. */
export function verificationPageBlocks(model, html, urlPath) {
  const docKey = pageKey(urlPath, model);
  const candidates = model.inlineSources.filter(
    (source) => source.mode === 'block' && source.pageUrl && pageKey(source.pageUrl) === docKey,
  );
  return sourcesForDocumentLanguage(candidates, html, urlPath, model).sort(
    (a, b) => Number(b.rel.includes('/content-pages/')) - Number(a.rel.includes('/content-pages/')),
  );
}

function git(cwd, ...args) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
  execFileSync(
    'git', // NOSONAR: fixed tool name resolved through PATH by developer tooling
    [
      '-c',
      'core.autocrlf=false',
      '-c',
      'core.longpaths=true',
      '-c',
      'core.safecrlf=false',
      '-c',
      'core.hooksPath=',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    {
      cwd,
      stdio: 'ignore',
      windowsHide: true,
      env,
      timeout: GIT_HANG_GUARD_MS,
    },
  );
}

const INTERRUPT_SIGNALS = ['SIGINT', 'SIGTERM'];

/**
 * Aborts the run's wait loops on the first interrupt; the second is absorbed and the third forces the exit.
 * The signals are read from `source`, which defaults to the process. The returned function removes the listeners again.
 */
export function abortOnInterrupt(controller, { source = process, ...options } = {}) {
  const onSignal = shutdownSignalCounter({
    onFirst: (signal) => controller.abort(new Error(`Verification was interrupted by ${signal}`)),
    ...options,
  });
  const listeners = INTERRUPT_SIGNALS.map((signal) => [signal, () => onSignal(signal)]);
  for (const [signal, listener] of listeners) source.on(signal, listener);
  return () => {
    for (const [signal, listener] of listeners) source.off(signal, listener);
  };
}

/**
 * Waits for work on behalf of a run that an interrupt can end. `until(promise)` settles with `promise`, or rejects
 * with the interrupt reason as soon as the run is interrupted. Every promise it is given stays remembered until it
 * settles, so `settled()` resolves only after the work an interrupt abandoned has finished. The rejection handler
 * stays attached after an interrupt, so a promise that fails later is not reported as unhandled.
 */
export function createInterruptScope(signal) {
  const pending = new Set();
  return {
    until(promise) {
      pending.add(promise.then(noop, noop));
      return new Promise((resolve, reject) => {
        const onInterrupt = () => reject(signal.reason);
        if (signal.aborted) onInterrupt();
        signal.addEventListener('abort', onInterrupt, { once: true });
        promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onInterrupt));
      });
    },
    settled: () => Promise.all(pending),
  };
}

function noop() {}

/**
 * Closes a browser that finished launching after the run was interrupted, before the run is over. A launch that
 * the run already received is closed through `close`, so nothing is closed twice.
 */
export async function closeLateBrowser(launching, close) {
  if (close || !launching) return;
  const late = await launching.catch(() => null);
  await late?.close();
}

/** Polls `fn` until it returns something truthy; survives reloads that destroy the page context. */
/**
 * Polls `fn` until it answers truthy, for `timeout` ms. `progress()` (optional) names work the answer waits for: the
 * time of its last progress, or Infinity while it is still under way. The timeout then counts from the later of the
 * call and that progress, so a slow host that keeps progressing is waited for, and only silence ends the wait.
 */
export async function until(fn, timeout = 30_000, signal, progress = () => 0) {
  const started = Date.now();
  // Evaluate the first poll at entry. A clock tick before the loop must not consume a positive timeout.
  let now = started;
  let last;
  while (now < Math.max(started, progress()) + timeout) {
    signal?.throwIfAborted();
    try {
      last = await fn();
      if (last) return last;
    } catch {
      /* page is navigating */
    }
    await sleep(250, signal);
    now = Date.now();
  }
  return last || null;
}

/** Finds a literal line of a markup source that occurs exactly once in the page, to hang an edit on. */
function findAnchorLine(text, html, accept, wholeLine = true) {
  const lines = text.replaceAll('\r\n', '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const t = line.trim();
    if (t.length < 25 || /\{%|\{\{|%\}|\}\}/.test(line) || !accept(t)) continue;
    if (lines.indexOf(line) !== i || lines.lastIndexOf(line) !== i) continue;
    const at = html.indexOf(line);
    if (at < 0 || html.includes(line, at + 1)) continue;
    // it has to be a whole line in the page as well, or it is some other markup that merely looks alike
    if (wholeLine && (!/[\r\n]/.test(html[at - 1] ?? '\n') || !/[\r\n]/.test(html[at + line.length] ?? '\n'))) continue;
    return i;
  }
  return -1;
}

// onPhase(name) is told when the run enters a phase a caller can act on: 'sign-in-wait', 'inline-script-edits' before
// the inline script, template and snippet edits are saved (the run waits for the promise it returns), 'edits-saved'
// once every edit is saved, and 'after-edits-load' once every edit is applied and the run waits for the displayed
// document to finish loading.
export default async function verify(cfg, args, options) {
  if (!args['verify-path']) return verifyPage(cfg, args, options);

  const paths = [...new Set(args['verify-path'])];
  if (!paths.length) throw new Error('--verify-path requires at least one page');
  for (const pagePath of paths) validateStartPath(pagePath, '--verify-path');
  const reports = [];
  for (const pagePath of paths) {
    const report = await verifyPage(cfg, { ...args, path: pagePath }, { ...options, collectReport: true });
    reports.push(report);
    if (['VERIFY_INTERRUPTED', 'CLEANUP_FAILED'].includes(report.errorCode) || report.cleanup.errors.length) break;
  }
  const passed = paths.length === reports.length && reports.every((report) => report.passed);
  if (args.json)
    console.log(
      JSON.stringify({
        schemaVersion: 1,
        site: cfg.siteName,
        environment: cfg.envName,
        ...(cfg.sourceSelection ? { sourceSelection: cfg.sourceSelection, sourceDir: cfg.sourceDir } : {}),
        passed,
        paths: paths.map((path) => redactedPageUrl(cfg.origin + path)),
        reports,
        writesFiles: reports.flatMap((report) => report.writesFiles),
      }),
    );
  else console.log(`Verified ${reports.filter((report) => report.passed).length}/${paths.length} requested pages.`);
  return passed ? 0 : 1;
}

/* NOSONAR */ async function verifyPage(cfg, args, { source = process, onPhase = noop, collectReport = false } = {}) {
  const log = args.json ? (...values) => console.error(...values) : (...values) => console.log(...values);
  const signInTimeout = args['sign-in-timeout'] === undefined ? 900_000 : Number(args['sign-in-timeout']);
  if (!Number.isSafeInteger(signInTimeout) || signInTimeout < 1 || signInTimeout > 900_000)
    throw new Error('--sign-in-timeout must be an integer between 1 and 900000 milliseconds');
  const token = `ppv${crypto.randomBytes(4).toString('hex')}`;
  const token2 = `${token}b`;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'paqvilo-verify-'));
  const tempSource = path.join(work, 'source');
  let close;
  let launching;
  let watcher;
  let detach;
  let panel;
  let page;
  let report;
  let failure;
  let inlineBaseline = null;
  const workingBlockTexts = new Map();
  const workingText = (source) =>
    workingBlockTexts.has(source.rel) ? workingBlockTexts.get(source.rel) : sourceText(source);
  const outDir = path.join(cfg.stateDir, 'verify');
  const stamp = `${new Date().toISOString().replace(/[:.]/g, '-')}-${token}`;
  const startPath = args.path ?? cfg.site.startPath ?? '/';
  const checks = [];
  const diagnostics = {
    limits: { ...DIAGNOSTIC_LIMITS },
    baseline: null,
    afterEdits: null,
    comparison: null,
    assessment:
      'Diagnostic differences are observations, not proof that local edits caused a regression. Strict mode fails on new observations or incomplete diagnostics; existing observations do not fail it.',
  };
  const captureDiagnostics = (phase) => {
    if (!panel || !page || page.isClosed()) return;
    diagnostics[phase] = diagnosticSnapshot(panel.stateFor(page), { sourceDir: tempSource });
    diagnostics.comparison = compareDiagnostics(diagnostics.baseline, diagnostics.afterEdits);
  };
  const check = (name, ok, detail = '') => {
    interrupt.signal.throwIfAborted();
    checks.push({ name, ok: Boolean(ok), detail });
    const detailText = detail ? `  (${detail})` : '';
    log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detailText}`);
  };
  const skip = (name, why) => {
    interrupt.signal.throwIfAborted();
    checks.push({ name, ok: null, detail: why });
    log(`  SKIP  ${name}  (${why})`);
  };
  const interrupt = new AbortController();
  const scope = createInterruptScope(interrupt.signal);
  const stopInterruptListeners = abortOnInterrupt(interrupt, { source });

  try {
    log(`verifying ${cfg.siteName} @ ${cfg.envName}  ${redactedPageUrl(cfg.origin + startPath)}`);
    if (cfg.sourceSelection) log(sourceSelectionText(cfg.sourceSelection, 'at launch'));
    log(`copying sources to ${tempSource} ...`);
    // The selected extract itself may be reached through a junction. Resolve that root once,
    // while still excluding nested links so verification never copies another directory's data.
    copyVerificationSources(cfg.sourceDir, tempSource);
    const solutionCopies = await scope.until(copyVerificationControls(cfg, work));
    // the copy is synchronous, so the interrupt is observed once it has returned
    interrupt.signal.throwIfAborted();
    // A current local block may already differ from the served page. Preserve the caller's
    // comparison baseline in the temporary Git repository, then test its working text below.
    // Otherwise committing nonempty new CSS here would erase its empty-baseline injection case.
    const parentBaseline = new GitBaseline(
      cfg.sourceDir,
      cfg.site.markup.baseline,
      undefined,
      Boolean(cfg.sourceSelection),
    );
    const parentChanged = await scope.until(parentBaseline.changedFilesAsync({ refreshRef: false }));
    inlineBaseline = {
      requested: parentBaseline.spec,
      commit: parentBaseline.commit ?? null,
      available: parentBaseline.available,
      strategy: parentBaseline.available ? 'selected-git-reference' : 'working-copy',
      seededSources: [],
      fallbackReason: parentBaseline.error ?? null,
    };
    if (parentBaseline.available) {
      const copiedModel = await scope.until(PortalModel.create(tempSource));
      const candidates = copiedModel.inlineSources
        .filter((source) => source.mode === 'block')
        .map((source) => ({ source, original: path.join(cfg.sourceDir, path.relative(tempSource, source.file)) }))
        .filter(({ original }) => parentChanged.has(original));
      parentBaseline.preload(candidates.map(({ original }) => original));
      // Cache each field before writing any shared enhanced XML component.
      const seeds = candidates.map(({ source, original }) => ({
        source,
        working: sourceText(source),
        base: sourceText(source, parentBaseline.show(original)) ?? '',
      }));
      for (const { source, working, base } of seeds) {
        if (working === null || working === base) continue;
        workingBlockTexts.set(source.rel, working);
        editSource(source, () => base);
        inlineBaseline.seededSources.push(source.rel);
      }
      log(
        `inline baseline: ${inlineBaseline.requested} (${inlineBaseline.commit}); preserved ${inlineBaseline.seededSources.length} changed block sources`,
      );
    } else log(`inline baseline: using the copied working sources; ${inlineBaseline.fallbackReason}`);
    commitVerificationBaseline(tempSource);

    // scope 'changed': at first nothing is overridden, afterwards exactly the files edited below
    const vcfg = {
      ...cfg,
      sourceDir: tempSource,
      ...(solutionCopies.length
        ? { mirageSourceRoots: solutionCopies, mirageConfig: { ...cfg.mirageConfig, project: null } }
        : {}),
      site: { ...cfg.site, routes: [], scope: 'changed', markup: { ...cfg.site.markup, baseline: 'HEAD' } },
    };
    const session = await scope.until(OverlaySession.create(vcfg));
    const hits = [];
    session.on('hit', (h) => hits.push(h));

    // Preserve the complete dev identity, including an external root's child directory and
    // browser-managed credential policy. A root-only override would silently select Default.
    const browserOverrides = { headless: !args.headed };
    if (!args['signed-in']) browserOverrides.profileDir = path.join(work, 'profile');
    launching = openBrowser({ ...vcfg, browser: { ...cfg.browser, cdpUrl: null } }, browserOverrides);
    // An interrupt can end this wait first; the finally block closes a browser that finishes launching after it.
    const opened = await scope.until(launching);
    close = opened.close;
    interrupt.signal.throwIfAborted();
    const { context } = opened;
    detach = await attachSession(context, session);
    panel = enablePanel(context, session, browserOverrides);
    watcher = watchSources(session, context, { log: () => {} });
    await scope.until(watcher.ready);
    page = context.pages()[0] ?? (await scope.until(context.newPage()));

    // Capture the unmodified page before testing local overlays.
    const requested = new Set();
    page.on('request', (r) => {
      try {
        const u = new URL(r.url());
        if (u.origin === cfg.origin) requested.add(u.pathname);
      } catch {
        /* ignore */
      }
    });
    // The main-frame navigation request of the document on display. A document the page replaces (a reload, a
    // client-side redirect) starts a new one, and the overlay routes it through this process before it can commit.
    let displayed = null;
    const documents = new WeakMap();
    let nextMainRequest = Promise.withResolvers();
    // The browser's request notification is not ordered before the commit of the document it reports: the overlay
    // answers documents on a DevTools session of its own (lense/intercept.mjs), and the notification can trail that
    // answer. The overlay announces each main-frame document before answering it (session 'document'), so the wait
    // for its commit starts there, and is handed to the notification of the same address when that arrives. While
    // an announced document is not reported yet (`held`), `displayed` is a document the page is already replacing.
    const armNavigation = () => {
      const loaded = page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: START_PAGE_NAVIGATION_GUARD_MS });
      loaded.catch(() => {});
      return loaded;
    };
    const held = new Map();
    const notified = new Map();
    const reportedWaits = new Set();
    const documentKey = (url) => String(url).split('#')[0];
    // The oldest entry of `key` not paired yet, removed; null when there is none.
    const pair = (from, key) => {
      const waiting = from.get(key);
      if (!waiting?.length) return null;
      if (waiting.length === 1) from.delete(key);
      return waiting.shift();
    };
    const keep = (into, key, value) => {
      if (into.size >= 64 && !into.has(key)) into.delete(into.keys().next().value);
      into.set(key, [...(into.get(key) ?? []), value].slice(-16));
    };
    session.on('document', ({ page: owner, url }) => {
      if (owner !== page) return;
      const key = documentKey(url);
      if (!pair(notified, key)) keep(held, key, armNavigation());
    });
    // Resolves once the browser has reported every document the overlay announced. One it never reports within the
    // navigation guard is dropped, and `displayed` stays what the browser reported.
    const reported = async () => {
      if (!held.size) return;
      const { promise, resolve } = Promise.withResolvers();
      reportedWaits.add(resolve);
      const guard = setTimeout(resolve, START_PAGE_NAVIGATION_GUARD_MS);
      try {
        await scope.until(promise);
      } finally {
        clearTimeout(guard);
        reportedWaits.delete(resolve);
      }
      held.clear();
    };
    page.on('request', (r) => {
      try {
        if (!r.isNavigationRequest() || r.frame() !== page.mainFrame()) return;
        // A response body can stay pending until its replacement commits. Let the
        // display loop follow that request immediately, even during a body read.
        nextMainRequest.resolve();
        nextMainRequest = Promise.withResolvers();
        displayed = r;
        // Observe this navigation before its paused document can commit. A response's bytes may no longer be
        // readable after the page replaces it, so cache them as soon as they arrive, independently of DOM readiness.
        const key = documentKey(r.url());
        let loaded = pair(held, key);
        if (!loaded) {
          loaded = armNavigation();
          keep(notified, key, true);
        }
        if (!held.size) for (const resolve of reportedWaits) resolve();
        const content = r.response().then(async (response) => ({
          request: r,
          response,
          html: response ? await response.text().catch(() => null) : null,
        }));
        const reading = Promise.all([loaded, content]).then(
          ([, document]) => document,
          (error) => ({ request: r, response: null, html: null, error }),
        );
        const superseded = nextMainRequest.promise.then(() => ({ request: r, response: null, html: null }));
        documents.set(r, Promise.race([reading, superseded]));
      } catch {
        /* a service worker request has no frame */
      }
    });
    const isDisplayed = (response) => displayed === response.request() && !held.size;
    const onTarget = () => {
      const u = new URL(page.url());
      return (
        u.origin === cfg.origin &&
        pageKey(u.pathname, session.model) === pageKey(new URL(startPath, cfg.origin).pathname, session.model)
      );
    };
    // 'load' can take very long on data-heavy pages; the document itself is what matters here.
    // The body is read at once: a response cannot be read after the page has navigated away from it.
    const waitForDocumentLoad = async () => {
      // a load timeout is tolerated; an interrupt is not
      await scope
        .until(page.waitForLoadState('load', { timeout: 30_000 }))
        .catch(() => interrupt.signal.throwIfAborted());
    };
    const open = async () => {
      const res = await scope.until(
        page.goto(cfg.origin + startPath, { waitUntil: 'domcontentloaded', timeout: START_PAGE_NAVIGATION_GUARD_MS }),
      );
      const request = res?.request?.() ?? null;
      await reported();
      // A document the page has already replaced is not read (its body can stay unreadable until the replacement
      // commits): the loop below reads the replacement.
      const replaced = request && displayed && request !== displayed;
      const observed = !replaced && request && documents.get(request);
      let document;
      if (replaced) document = { request, response: res, html: null };
      else if (observed) document = await scope.until(observed);
      else document = { request, response: res, html: res ? await res.text().catch(() => null) : null };
      await waitForDocumentLoad();
      return document;
    };
    const readDisplayedDocument = async () => {
      await reported();
      const observed = displayed && documents.get(displayed);
      if (!observed) throw new Error(`${startPath} has no observed document navigation to read`);
      onPhase('start-page-document-wait');
      const document = await scope.until(observed);
      await waitForDocumentLoad();
      return document;
    };
    let started = await open();
    if (!onTarget()) {
      if (!args.headed) {
        throw new Error(signInNeeded(startPath, page.url(), cfg.configFile));
      }
      log(
        `  ....  ${startPath} needs a sign-in: please sign in in the browser window (waiting up to ${signInTimeout} ms)`,
      );
      onPhase('sign-in-wait');
      if (!(await until(async () => onTarget(), signInTimeout, interrupt.signal)))
        throw new Error('Sign-in did not complete within the configured deadline');
      check('sign-in works through the overlay', true, 'identity provider round trip ended back on the page');
      requested.clear();
      hits.length = 0;
      started = await open();
    }

    const model = session.model;
    const editable = model.inlineSources;
    // Returns the template sources whose distinctive literal markup line appears in the page HTML.
    const findTemplateCandidates = (templates, rawHtml) => {
      // Generic container rows can be shared by unrelated, unrendered Liquid templates. Only a
      // complete element with distinctive static text can identify a literal markup patch here.
      const textElement = /^<(div|section|footer|header|nav|ul|p|h[1-6])\b[^>]*>([^<]+)<\/\1>$/i;
      const anchorOwners = new Map();
      for (const source of templates)
        for (const line of source.text.split(/\r?\n/)) {
          const literal = line.trim();
          if (!textElement.test(literal)) continue;
          if (!anchorOwners.has(literal)) anchorOwners.set(literal, new Set());
          anchorOwners.get(literal).add(source.rel);
        }
      const templateCandidates = [];
      for (const source of templates) {
        const line = findAnchorLine(source.text, rawHtml, (literal) => {
          const match = textElement.exec(literal);
          return (
            match &&
            replaceDelimitedAlternatives(match[2], [['&', ';', 1]], ' ').trim().length >= 8 &&
            anchorOwners.get(literal)?.size === 1
          );
        });
        if (line >= 0) templateCandidates.push({ ...source, line });
        if (templateCandidates.length >= 100) break;
      }
      return templateCandidates;
    };
    // Returns the template candidate whose literal markup is rendered on the page, or null.
    const renderedTemplate = async (rawHtml, templateCandidates) => {
      let template = null;
      if (templateCandidates.length) {
        const supported = await scope.until(
          page.evaluate(
            ({ candidates, html }) => {
              const excluded =
                'script,style,textarea,title,template,noscript,iframe,xmp,noembed,noframes,#paqvilo-panel';
              const tags = 'div,section,footer,header,nav,ul,p,h1,h2,h3,h4,h5,h6';
              // The element as the portal sent it: without the mark Lense puts on an element it has identified.
              const asServed = (node) => {
                if (node.dataset.paqviloSource === undefined) return node.outerHTML;
                const copy = node.cloneNode(true);
                delete copy.dataset.paqviloSource;
                return copy.outerHTML;
              };
              const original = new DOMParser().parseFromString(html, 'text/html');
              const literals = new Set(
                [...original.querySelectorAll(tags)]
                  .filter((node) => !node.childElementCount && !node.closest(excluded))
                  .map(asServed),
              );
              const visibility = new WeakMap();
              const visible = (node) => {
                if (!node) return true;
                if (visibility.has(node)) return visibility.get(node);
                const style = getComputedStyle(node);
                const value =
                  style.visibility !== 'hidden' &&
                  style.visibility !== 'collapse' &&
                  style.display !== 'none' &&
                  style.opacity !== '0' &&
                  visible(node.parentElement);
                visibility.set(node, value);
                return value;
              };
              const rendered = new Set(
                [...document.querySelectorAll(tags)]
                  .filter((node) => {
                    if (node.childElementCount || node.closest(excluded)) return false;
                    return node.getClientRects().length > 0 && visible(node);
                  })
                  .map(asServed),
              );
              return candidates
                .filter((candidate) => {
                  const node = new DOMParser().parseFromString(candidate.literal, 'text/html').body.firstElementChild;
                  return node && literals.has(node.outerHTML) && rendered.has(node.outerHTML);
                })
                .map((candidate) => candidate.rel);
            },
            {
              candidates: templateCandidates.map(({ rel, text, line }) => ({
                rel,
                literal: text.replaceAll('\r\n', '\n').split('\n')[line].trim(),
              })),
              html: rawHtml,
            },
          ),
        );
        template = templateCandidates.find((candidate) => supported.includes(candidate.rel)) ?? null;
      }
      return template;
    };
    // Returns the plain-text snippet candidate whose text is visible on the page, or null.
    const visibleSnippet = async (rawHtml) => {
      let snippet = null;
      const snippetCandidates = [];
      for (const s of editable.filter((x) => x.kind === 'content-snippet')) {
        const text = sourceText(s) ?? '';
        if (text.includes('\n') || text.includes('<') || text.includes('"') || text.includes("'")) continue;
        const line = findAnchorLine(text, rawHtml, () => true, false);
        if (line >= 0) snippetCandidates.push({ ...s, text });
      }
      if (snippetCandidates.length) {
        // Plain-text snippets can also be configuration values inside scripts or attributes.
        // Verification may edit only visible text nodes, never telemetry keys or other settings.
        const visible = await scope.until(
          page.evaluate(
            ({ candidates, html }) => /* NOSONAR: single-pass routine, splitting it would change shared state */ {
              const found = new Set();
              const excluded =
                'script,style,textarea,title,template,noscript,iframe,xmp,noembed,noframes,[hidden],[aria-hidden="true"]';
              // A configuration value may be copied into visible DOM by another script. Confirm the
              // unique occurrence we would patch is itself a text node in the original response.
              const original = new DOMParser().parseFromString(html, 'text/html');
              const literalText = new Set();
              const originals = original.createTreeWalker(original.body, NodeFilter.SHOW_TEXT);
              while (originals.nextNode()) {
                const node = originals.currentNode;
                if (!node.parentElement || node.parentElement.closest(excluded)) continue;
                for (const candidate of candidates)
                  if (node.textContent.includes(candidate.text)) literalText.add(candidate.rel);
              }
              const allowed = new WeakMap();
              const visibleElement = (element) => {
                if (!element) return false;
                if (allowed.has(element)) return allowed.get(element);
                let result = !element.closest(excluded);
                if (result) {
                  const style = getComputedStyle(element);
                  result =
                    style.display !== 'none' &&
                    style.visibility !== 'hidden' &&
                    style.visibility !== 'collapse' &&
                    style.opacity !== '0' &&
                    element.getClientRects().length > 0;
                }
                if (result && element.parentElement) result = visibleElement(element.parentElement);
                allowed.set(element, result);
                return result;
              };
              if (!document.body) return [];
              const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
              while (walker.nextNode()) {
                const node = walker.currentNode;
                if (!visibleElement(node.parentElement)) continue;
                for (const candidate of candidates)
                  if (literalText.has(candidate.rel) && node.textContent.includes(candidate.text))
                    found.add(candidate.rel);
              }
              return [...found];
            },
            { candidates: snippetCandidates.map(({ rel, text }) => ({ rel, text })), html: rawHtml },
          ),
        );
        snippet = snippetCandidates.find((candidate) => visible.includes(candidate.rel)) ?? null;
      }
      return snippet;
    };
    const chooseEdits = async (overlaid) => {
      // The document as the portal sent it: Lense marks every element it has identified, and a template line is
      // looked up in the page text as the template spells it.
      const rawHtml =
        typeof overlaid === 'string' ? overlaid.replace(/ data-paqvilo-source="[^"<>]{0,200}"/g, '') : overlaid;
      // ---- choose what to edit, from what this page really uses
      const used = [...requested].map((p) => model.findWebFile(p)).filter((w) => w?.file);
      const cssFile =
        used.find((w) => /\.css$/i.test(w.url) && !/\.min\.css$/i.test(w.url)) ??
        used.find((w) => /\.css$/i.test(w.url));
      const jsFile = used.find((w) => /\.js$/i.test(w.url) && !/\.min\.js$/i.test(w.url));
      const imgFile = used.find((w) => /\.(?:png|jpe?g|gif|svg|ico)$/i.test(w.url));
      const fontFile = used.find((w) => FONT_PATH.test(w.url));
      const declaredPcf = session.pcfResourcesFor(page);
      const pcfAssets = ['code', 'css'].flatMap((kind) => {
        const resource = declaredPcf.find((item) => item.kind === kind && requested.has(item.url));
        const asset = resource && session.solutionSourceForUrl(resource.url);
        return asset && solutionCopies.includes(asset.solutionRoot) ? [asset] : [];
      });
      // Exercise each rendered form/list category independently. A basic-form match must not hide
      // a broken list or advanced-step overlay on the same page, or imply those kinds were tested.
      const matchedForms = hits.findLast((h) => h.type === 'html' && h.navigation)?.matched ?? [];
      const formScripts = FORM_SCRIPT_KINDS.flatMap((kind) => {
        const match = matchedForms.find((entry) => entry.kind === kind);
        const source = editable.find((entry) => entry.rel === match?.rel);
        return source ? [source] : [];
      });

      const templates = editable
        .filter((s) => s.kind === 'web-template')
        .map((source) => ({ ...source, text: sourceText(source) ?? '' }));
      const templateCandidates = findTemplateCandidates(templates, rawHtml);
      const template = await renderedTemplate(rawHtml, templateCandidates);
      const snippet = await visibleSnippet(rawHtml);
      return { cssFile, jsFile, imgFile, fontFile, declaredPcf, pcfAssets, formScripts, template, snippet };
    };
    // The edits are chosen from the HTML of the document on display and from that document in the page. Choices
    // made from a document the page has replaced are thrown away and its observed replacement is read; three reads
    // at most. Never force a new goto over a page-initiated navigation that already owns the displayed document.
    const replacedBy = [];
    let choice = null;
    for (let read = 1; ; read++) {
      if (started.request === displayed) {
        if (started.error)
          throw new Error(`${startPath} displayed document navigation failed`, { cause: started.error });
        if (!started.response) throw new Error(`${startPath} answered no document response`);
        if (started.html === null) throw new Error(`${startPath} displayed document response body could not be read`);
      } else if (!started.response && !displayed) throw new Error(`${startPath} answered no document response`);
      if (started.html !== null && isDisplayed(started.response)) {
        if (started.response.status() !== 200)
          throw new Error(`${startPath} answered HTTP ${started.response.status()}`);
        choice = await chooseEdits(started.html).catch((error) => {
          // an inspection of the document still on display fails the run, and so does an interrupt
          if (interrupt.signal.aborted || isDisplayed(started.response)) throw error;
          return null;
        });
        if (choice && !isDisplayed(started.response)) choice = null;
      }
      if (choice) break;
      replacedBy.push(redactedPageUrl(displayed?.url() ?? page.url()));
      if (read === 3)
        throw new Error(
          `${startPath} kept navigating while it loaded (${replacedBy.join(', ')}); its document could not be read`,
        );
      started = await readDisplayedDocument();
    }
    const { cssFile, jsFile, imgFile, fontFile, declaredPcf, pcfAssets, formScripts, template, snippet } = choice;
    if (process.env.PAQVILO_DEBUG) fs.writeFileSync(path.join(work, 'last-page.html'), started.html);
    check(
      'page loads through the overlay',
      true,
      `HTTP ${started.response.status()}, ${requested.size} same-origin requests`,
    );
    check(
      'nothing is overridden before any edit',
      hits.every((h) => !(h.sources ?? []).length),
    );
    captureDiagnostics('baseline');
    // The URL of the displayed document the edits were chosen from: the request the loop above proved is on display
    // (isDisplayed compares response.request()); a Playwright response's url() is that request's URL.
    const pageSources = verificationPageBlocks(model, started.html, new URL(started.response.request().url()).pathname);
    const pageCss = pageSources.filter((s) => s.kind === 'page-css');
    const pageJs = pageSources.filter((s) => s.kind === 'page-js');
    const cssBlock = pageCss.find((s) => workingText(s)?.trim()) ?? pageCss[0];
    const jsBlock = pageJs.find((s) => workingText(s)?.trim());
    const jsEmpty = pageJs.find((s) => !workingText(s)?.trim());

    // Edit sources and verify that the watcher updates the browser.
    log('editing the copy; waiting for the browser to follow ...');
    hits.length = 0;
    if (cssFile) fs.appendFileSync(cssFile.file, `\nhtml{--paqvilo-verify-css:"${token}"}\n`);
    if (jsFile) fs.appendFileSync(jsFile.file, `\n;window.__paqviloVerifyJs="${token}";\n`);
    if (imgFile) {
      // trailing bytes keep the image decodable while making the file differ from the online one
      fs.appendFileSync(imgFile.file, /\.svg$/i.test(imgFile.url) ? `\n<!-- ${token} -->\n` : Buffer.from(token));
    }
    // Stage a mode change in the temporary Git repository so the changed-only overlay serves the
    // font locally. Keeping the bytes intact avoids invalidating font checksums on reload.
    if (fontFile) {
      stageVerificationMode(tempSource, fontFile.file);
      await scope.until(session.refreshChangeTracking([fontFile.file]));
    }
    for (const asset of pcfAssets) stageVerificationMode(asset.solutionRoot, asset.file);
    if (pcfAssets.length) await scope.until(session.refreshAsync(pcfAssets.map((asset) => asset.file)));
    if (cssBlock)
      editSource(cssBlock, () => (workingText(cssBlock) ?? '') + `\nhtml{--paqvilo-verify-inline-css:"${token}"}\n`);
    await scope.until(Promise.resolve(onPhase('inline-script-edits')));
    if (jsBlock)
      editSource(jsBlock, () => (workingText(jsBlock) ?? '') + `\n;window.__paqviloVerifyInlineJs="${token}";\n`);
    else if (jsEmpty) editSource(jsEmpty, () => `window.__paqviloVerifyInlineJs="${token}";\n`);
    for (const form of formScripts)
      editSource(
        form,
        () =>
          (workingText(form) ?? '') +
          `\n;window.__paqviloVerifyFormJs=window.__paqviloVerifyFormJs||{};window.__paqviloVerifyFormJs[${JSON.stringify(form.kind)}]="${token}";\n`,
      );
    if (template) {
      const lines = template.text.split('\n');
      lines.splice(template.line + 1, 0, `<!--paqvilo-verify-template:${token}-->`);
      editSource(template, () => lines.join('\n'));
    }
    if (snippet) editSource(snippet, () => `${snippet.text} [${token}]`);
    onPhase('edits-saved');
    // The browser follows the edits through the source watcher (Git scans, reloads, swaps); each check below waits
    // while the watcher still works on them and gives up only after its timeout of silence.
    const followed = () => watcher.progress();

    const cssVar = (name) => page.evaluate((n) => getComputedStyle(document.documentElement).getPropertyValue(n), name);
    const servedBy = (url) => hits.find((h) => h.type === 'file' && urlKey(h.url) === urlKey(url));
    const htmlHit = (rel) => hits.flatMap((h) => (h.type === 'html' ? h.sources : [])).find((s) => s.rel === rel);

    if (cssFile) {
      const ok = await until(
        async () => (await cssVar('--paqvilo-verify-css')).includes(token),
        undefined,
        interrupt.signal,
        followed,
      );
      check(
        `web file (CSS)  ${cssFile.url}  <-  ${session.rel(cssFile.file)}`,
        ok && servedBy(cssFile.url),
        'edited rule is active in the page after automatic reload',
      );
    } else skip('web file (CSS)', 'the page loads no CSS web file');

    if (jsFile) {
      const ok = await until(
        () => page.evaluate((t) => globalThis.__paqviloVerifyJs === t, token),
        undefined,
        interrupt.signal,
        followed,
      );
      check(
        `web file (JS)   ${jsFile.url}  <-  ${session.rel(jsFile.file)}`,
        ok && servedBy(jsFile.url),
        'edited script ran in the page',
      );
    } else skip('web file (JS)', 'the page loads no JS web file');

    const verifyAssetBytes = async (asset, label) => {
      const expected = sha(fs.readFileSync(asset.file));
      const got = await until(
        async () => {
          const value = await page.evaluate(
            async (u) => {
              const r = await fetch(u, { cache: 'no-store' });
              const d = await crypto.subtle.digest('SHA-256', await r.arrayBuffer());
              return {
                hash: [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join(''),
                local: r.headers.get('x-paqvilo'),
              };
            },
            portalResourceUrl(cfg.origin, asset.url),
          );
          return value.hash === expected && value.local ? value : null;
        },
        undefined,
        interrupt.signal,
        followed,
      );
      check(
        `${label} ${asset.url}  <-  ${session.rel(asset.file)}`,
        got?.hash === expected && got.local,
        'bytes in the browser equal the local file',
      );
    };
    if (imgFile) await verifyAssetBytes(imgFile, 'web file (image)');
    else skip('web file (image)', 'the page loads no image web file');
    if (fontFile) await verifyAssetBytes(fontFile, 'web file (font)');
    else if (model.webFiles.some((file) => FONT_PATH.test(file.url ?? '')))
      skip('web file (font)', 'the page loads no mapped font from the export');
    for (const asset of pcfAssets) await verifyAssetBytes(asset, `PCF resource (${asset.resourceKind})`);
    if (declaredPcf.length && !pcfAssets.length)
      skip('PCF resource', 'no requested declaration resolved to a code or CSS file in the copied Solution sources');

    if (cssBlock) {
      // looked up in the <style> text, not as a computed value: the existing CSS may not be well formed
      // a save that reaches the watcher alone is swapped into the <style> in place; the replacement is recorded by
      // the reload for the other edits
      const ok = await until(
        async () =>
          (await page.evaluate(
            (t) => [...document.querySelectorAll('style')].some((s) => s.textContent.includes(t)),
            token,
          )) && htmlHit(cssBlock.rel),
        undefined,
        interrupt.signal,
        followed,
      );
      check(
        `page custom CSS  <-  ${cssBlock.rel}`,
        ok && htmlHit(cssBlock.rel),
        htmlHit(cssBlock.rel)?.action ?? 'inline <style> not replaced',
      );
    } else skip('page custom CSS', 'this page has no custom CSS');

    // With source maps an unchanged inline script is served from the current file on disk, so the edited script can
    // run in a reload that was planned before its source was refreshed. Wait for the recorded replacement as well.
    const inlineJs = jsBlock ?? jsEmpty;
    if (inlineJs) {
      const ok = await until(
        async () =>
          (await page.evaluate((t) => globalThis.__paqviloVerifyInlineJs === t, token)) && htmlHit(inlineJs.rel),
        undefined,
        interrupt.signal,
        followed,
      );
      check(
        `page custom JS   <-  ${inlineJs.rel}`,
        ok && htmlHit(inlineJs.rel),
        htmlHit(inlineJs.rel)?.action ?? 'inline <script> not replaced',
      );
    } else skip('page custom JS', 'this page has no custom JS file');

    for (const form of formScripts) {
      const ok = await until(
        async () =>
          (await page.evaluate(({ kind, token }) => globalThis.__paqviloVerifyFormJs?.[kind] === token, {
            kind: form.kind,
            token,
          })) && htmlHit(form.rel),
        undefined,
        interrupt.signal,
        followed,
      );
      check(
        `${form.kind}  <-  ${form.rel}`,
        ok && htmlHit(form.rel),
        htmlHit(form.rel)?.action ?? 'inline <script> not replaced',
      );
    }
    if (!formScripts.length)
      skip('form / list custom JS', 'this page renders no basic form, advanced form step or list with custom JS');
    for (const kind of FORM_SCRIPT_KINDS)
      if (editable.some((entry) => entry.kind === kind) && !formScripts.some((entry) => entry.kind === kind))
        skip(kind, 'the export contains this script kind but it was not observed on this page');

    if (template) {
      const ok = await until(
        async () => (await page.content()).includes(`paqvilo-verify-template:${token}`),
        undefined,
        interrupt.signal,
        followed,
      );
      check(
        `web template literal patch  <-  ${template.rel}`,
        ok && htmlHit(template.rel),
        `${htmlHit(template.rel)?.action ?? 'not patched'}; unique visible static markup matched; server-side template execution is not inferred`,
      );
    } else
      skip(
        'web template',
        'no unique visible static text element could safely identify a template literal patch; generic containers do not prove template usage',
      );

    if (snippet) {
      const ok = await until(
        async () => (await page.content()).includes(`[${token}]`),
        undefined,
        interrupt.signal,
        followed,
      );
      check(
        `content snippet  <-  ${snippet.rel}`,
        ok && htmlHit(snippet.rel),
        htmlHit(snippet.rel)?.action ?? 'not patched',
      );
    } else skip('content snippet', 'no unique plain-text snippet in visible markup text could be picked safely');

    // everything else must still be the real site
    // A refresh that reloads the model reads every saved source from disk, so the checks above can pass on its
    // document while later saves still wait in the watcher. Their reload would replace the page under this request.
    await scope.until(watcher.whenIdle());
    const stillOnline = await scope.until(
      page.evaluate(async () => {
        const r = await fetch(location.href, { cache: 'no-store' });
        return { status: r.status, local: r.headers.get('x-paqvilo') };
      }),
    );
    check('the rest of the page still comes from the online site', stillOnline.status === 200 && !stillOnline.local);

    // Verify that a stylesheet swap preserves the current document.
    if (cssFile) {
      await watcher.whenIdle();
      await page.evaluate(() => (globalThis.__paqviloNoReload = true));
      fs.appendFileSync(cssFile.file, `\nhtml{--paqvilo-verify-css:"${token2}"}\n`);
      const ok = await until(
        async () => (await cssVar('--paqvilo-verify-css')).includes(token2),
        undefined,
        interrupt.signal,
        followed,
      );
      const kept = await page.evaluate(() => globalThis.__paqviloNoReload === true).catch(() => false);
      check('second CSS edit is hot-swapped without a page reload', ok && kept);
    }
    if (jsFile) {
      fs.appendFileSync(jsFile.file, `\n;window.__paqviloVerifyJs="${token2}";\n`);
      const ok = await until(
        () => page.evaluate((t) => globalThis.__paqviloVerifyJs === t, token2),
        undefined,
        interrupt.signal,
        followed,
      );
      check('second JS edit reloads the page and runs', ok);
    }

    const panelState = await until(
      () =>
        page.evaluate(() => {
          const host = document.getElementById('paqvilo-panel');
          if (!host || !Number(host.dataset.overrides)) return null;
          host.shadowRoot.querySelector('.pill').click();
          return {
            label: host.dataset.label,
            overrides: Number(host.dataset.overrides),
            rows: host.shadowRoot.querySelectorAll('.body .row').length,
          };
        }),
      undefined,
      interrupt.signal,
    );
    check(
      'the dev panel lists the overrides',
      panelState?.rows > 0,
      panelState ? `${panelState.label}: ${panelState.overrides} overrides` : 'no panel on the page',
    );

    fs.mkdirSync(outDir, { recursive: true });
    // The diagnostics describe the page only after the watcher has applied the edits: whenIdle resolves once no
    // refresh is in flight, and a refresh applies the saved changes to the open pages before it finishes.
    await scope.until(watcher.whenIdle());
    // A refresh returns when the reloaded document arrives, not when it has loaded. The baseline is read after the
    // load event, so the same point is awaited here: a script error of the reloaded document is reported before its
    // load event, and one read earlier would be missing from the comparison. A load timeout is tolerated as in open().
    onPhase('after-edits-load');
    await scope
      .until(page.waitForLoadState('load', { timeout: 30_000 }))
      .catch(() => interrupt.signal.throwIfAborted());
    captureDiagnostics('afterEdits');
    await scope.until(
      page.screenshot({ path: path.join(outDir, `${stamp}.png`), timeout: EVIDENCE_SCREENSHOT_GUARD_MS }),
    );
    const assessment = assessVerification(checks, diagnostics, Boolean(args.strict));
    report = {
      schemaVersion: 1,
      site: cfg.siteName,
      environment: cfg.envName,
      ...(cfg.sourceSelection ? { sourceSelection: cfg.sourceSelection, sourceDir: cfg.sourceDir } : {}),
      url: redactedPageUrl(cfg.origin + startPath),
      token,
      checks,
      diagnostics,
      inlineBaseline,
      ...assessment,
      evidence: { report: path.join(outDir, `${stamp}.json`), screenshot: path.join(outDir, `${stamp}.png`) },
    };
    log(
      `\n${assessment.counts.passed} passed, ${assessment.counts.failed} failed, ${assessment.counts.skipped} skipped`,
    );
    log(`evidence: ${path.join(outDir, stamp)}.png / .json`);
    const observed = diagnostics.afterEdits.counts;
    log(
      `diagnostics: ${observed.problems} runtime/request problems, ${observed.notes} patch notes, ${observed.needsDeploy} source/deployment limitations; ${diagnostics.comparison.problems.newObservations.length} runtime/request problems not observed before edits`,
    );
    if (!assessment.exercised) log('No editable resources were exercised; verification is inconclusive.');
    if (args.strict && !report.passed)
      log('Strict verification failed; inspect checks and diagnostic differences in the report.');
  } catch (err) {
    try {
      captureDiagnostics('afterEdits');
    } catch {
      /* preserve the original failure */
    }
    fs.mkdirSync(outDir, { recursive: true });
    let screenshot = null;
    if (page && !page.isClosed())
      await page
        .screenshot({ path: path.join(outDir, `${stamp}.png`), timeout: 10_000 })
        .then(() => {
          screenshot = path.join(outDir, `${stamp}.png`);
        })
        .catch(() => {});
    report = {
      schemaVersion: 1,
      site: cfg.siteName,
      environment: cfg.envName,
      ...(cfg.sourceSelection ? { sourceSelection: cfg.sourceSelection, sourceDir: cfg.sourceDir } : {}),
      url: redactedPageUrl(cfg.origin + startPath),
      token,
      checks,
      diagnostics,
      inlineBaseline,
      ...assessVerification(checks, diagnostics, Boolean(args.strict)),
      coverage: 'incomplete',
      passed: false,
      error: err.message,
      errorCode: interrupt.signal.aborted ? 'VERIFY_INTERRUPTED' : 'VERIFY_FAILED',
      evidence: { report: path.join(outDir, `${stamp}.json`), screenshot },
    };
    failure = err;
  } finally {
    const errors = [];
    const cleanup = async (name, action) => {
      try {
        await action();
      } catch (err) {
        errors.push(`${name}: ${err.message}`);
      }
    };
    await cleanup('source watcher', () => watcher?.close());
    await cleanup('dev panel', () => panel?.dispose());
    await cleanup('interception', () => detach?.());
    await cleanup('browser', () => close?.());
    await cleanup('browser launch', () => closeLateBrowser(launching, close));
    // Work the interrupt abandoned may still write into the working folder; it has finished before the folder goes.
    await scope.settled();
    const kept = Boolean(process.env.PAQVILO_KEEP_TEMP);
    // Windows can keep files of an exited browser busy for seconds (observed ~5 s under load:
    // chrome_debug.log of the headless shell). Retry without blocking the event loop; the
    // linear backoff waits up to 11 s before the cleanup is reported incomplete.
    if (!kept)
      await cleanup('temporary sources', () =>
        fs.promises.rm(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }),
      );
    if (report) {
      report.cleanup = {
        kept,
        temporarySourceRemoved: !fs.existsSync(work),
        temporaryDirectory: fs.existsSync(work) ? work : null,
        errors,
      };
      if (errors.length) {
        report.passed = false;
        report.errorCode = report.errorCode ?? 'CLEANUP_FAILED';
        report.error = [report.error, `Cleanup incomplete: ${errors.join('; ')}`].filter(Boolean).join('\n');
        failure = new Error(report.error, failure ? { cause: failure } : undefined);
      }
    }
    stopInterruptListeners();
  }
  // Print one final JSON object only after teardown has determined the actual outcome.
  // Otherwise a cleanup exception could append a second CLI error object to a successful report.
  report.writesFiles = [report.evidence.report, report.evidence.screenshot].filter(
    (file) => file && (file === report.evidence.report || fs.existsSync(file)),
  );
  try {
    fs.writeFileSync(path.join(outDir, `${stamp}.json`), JSON.stringify(report, null, 2));
  } catch (err) {
    report.passed = false;
    report.errorCode = report.errorCode ?? 'REPORT_WRITE_FAILED';
    report.error = [report.error, `Cannot write verification report: ${err.message}`].filter(Boolean).join('\n');
    failure = new Error(report.error, { cause: err });
    report.writesFiles = report.writesFiles.filter((file) => fs.existsSync(file));
  }
  if (collectReport) return report;
  if (args.json) console.log(JSON.stringify(report, null, 2));
  else if (failure) {
    const reportFile = path.join(outDir, `${stamp}.json`);
    throw new Error(`${failure.message}\nVerification report: ${reportFile}`, {
      cause: failure,
    });
  }
  return report.passed ? 0 : 1;
}
