import { inspectionSummary } from './inspection-summary.mjs';
// The dev panel, on the side of the dev loop: what each tab's panel shows, and what its buttons do.
// The part that runs in the page is panel-ui.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { readLocalFileSync } from './local-file.mjs';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { inspectionUiSource } from './inspection-evidence-ui.mjs';
import { panelUiSource, removePanelUi } from './panel-ui.mjs';
import { panelPresets, applyPanelPreset, startupReceipt } from './panel-presets.mjs';
import { panelScenes } from './panel-scenes.mjs';
import { xrayUiSource } from './xray-ui.mjs';
import { DEFAULT_PORT } from '../mirage/lib/runtime-port.mjs';
import { indexPersonaCatalog, PERSONA_TRANSLITERATIONS } from '../mirage/lib/persona-search.mjs';
import { personaStartPath } from '../mirage/lib/persona-catalog.mjs';
import { diffLines } from './line-diff.mjs';
import { INLINE_PREFIX } from './html-rewriter.mjs';
import { redactSnapshotElement, redactText, redactUrl } from './agent-server.mjs';
import { piercedElementAt } from './dom-pierce.mjs';
import { isPageSource, pageKey, urlKey, sourceText } from './portal-model.mjs';
import { portalResourceUrl, withoutSourceMapComments } from './online.mjs';
import { filesForPage } from './browser.mjs';
import { browserProfileInfo } from './browser-profile.mjs';
import { createApiRouteObserver, createSourceInspector, inspectRenderedPage } from './source-inspection.mjs';
import { boundedJsonBody, observeHttpErrors } from './http-errors.mjs';
import { consoleLocation } from './console-location.mjs';
import { annotateRuntimeSources } from './runtime-sources.mjs';
import { selectionEvidenceCurrent } from './inspection-source-open.mjs';
import { PLATFORM_CDN_ORIGIN, REQUEST_RULES } from './request-classes.mjs';

// The platform rules in a form a page can hold: X-ray names an element that loads a file of the portal itself.
const PLATFORM_RULES = REQUEST_RULES.map((rule) => ({
  class: rule.class,
  platform: rule.platform,
  source: rule.path.source,
  flags: rule.path.flags,
  cdn: Boolean(rule.cdn),
}));

// Share the kit and evidence renderer in one evaluation, also when the tab is paused at a breakpoint.
/* NOSONAR: intentional local script execution or generated handler */ const drawPanelUi = new Function(
  'data',
  `${inspectionUiSource}${xrayUiSource}${panelUiSource}drawXray(data);drawPanel(data);`,
);

/** Alt+Shift+<key>, by key position so they work on any keyboard layout. */
const KEYS = { hide: 'KeyL', panel: 'KeyP', mode: 'KeyO' };
const keyName = (code) => `Alt+Shift+${code.replace(/^Key/, '')}`;
export const panelVisibilityNotice = (panel) =>
  panel.hidden ? `dev panel   hidden; ${panel.keys.hide} shows it` : null;

// The bounded shape of an identification X-ray answers for a pierced element (page code answers it, so only plain,
// bounded text and numbers are kept).
function sealedIdentity(value) {
  if (!value || typeof value !== 'object') return null;
  const text = (item, max) => (typeof item === 'string' && item.length <= max ? item : null);
  const refs = (Array.isArray(value.refs) ? value.refs : [])
    .slice(0, 16)
    .map((ref) => ({
      ref: text(ref?.ref, 1024),
      name: text(ref?.name, 512),
      line: Number.isSafeInteger(ref?.line) && ref.line > 0 ? ref.line : null,
      status: text(ref?.status, 64),
    }))
    .filter((ref) => ref.ref || ref.name);
  return { title: text(value.title, 512), kind: text(value.kind, 256), status: text(value.status, 64), refs };
}

/** what the panel remembers between pages and sessions */
function cleanUi(input) {
  const ui = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return ui;
  for (const key of ['open', 'hidden', 'large', 'localOnly']) if (typeof input[key] === 'boolean') ui[key] = input[key];
  if (['overrides', 'runtime', 'tweaks', 'mirage', 'issues', 'activity', 'explore'].includes(input.tab))
    ui.tab = input.tab;
  if (['all', 'edited', 'differs'].includes(input.filter)) ui.filter = input.filter;
  const pos = input.pos;
  if (
    pos &&
    ['left', 'right'].includes(pos.h) &&
    ['top', 'bottom'].includes(pos.v) &&
    Number.isFinite(pos.dx) &&
    Number.isFinite(pos.dy)
  ) {
    ui.pos = { h: pos.h, v: pos.v, dx: Math.max(0, pos.dx), dy: Math.max(0, pos.dy) };
  }
  if (input.collapsed && typeof input.collapsed === 'object' && !Array.isArray(input.collapsed)) {
    ui.collapsed = Object.fromEntries(
      Object.entries(input.collapsed).filter(
        ([key, value]) => /^[a-z][a-z-]{0,40}$/.test(key) && typeof value === 'boolean',
      ),
    );
  }
  return ui;
}

const contextUi = new WeakMap();
const MAX_PROBLEMS = 200;
// A page error can carry a whole response body: its text, and the part of its stack searched for a place, are bounded.
const MAX_ERROR_TEXT = 2000;
const MAX_STACK_TEXT = 20_000;
const MAX_ACTIVITY = 100;
const MAX_DIFF_LINES = 3000;
const MAX_DIFF_BYTES = 3 * 1024 * 1024;
const MAX_API_BYTES = 32 * 1024;
// Hang guard for one read of the local Mirage: it ends a request that never answers. It is not an expected answer time.
const MIRAGE_READ_GUARD_MS = 60_000;
// Every persona and scenario, also the ones a startup profile's personaGroups leave out of the lists.
const ALL_PERSONAS = '/personas?personaGroups=all';
// Budget for one session request, including host reads and in-page work, or for a scenario's first navigation.
const SESSION_REQUEST_GUARD_MS = 120_000;
// Hang guard for removing the panel from one tab: it ends the wait on a tab whose debugger is paused, which never
// answers. A closed tab ends the wait at once; an unanswered removal is reported by dispose().
const PANEL_REMOVAL_HANG_MS = 30_000;
const BINARY_EXT = /\.(?:png|jpe?g|gif|ico|webp|woff2?|ttf|eot|otf|pdf|zip|mp4|mp3)$/i;

const GROUP_OF = {
  'page-js': 'page',
  'page-css': 'page',
  'page-copy': 'page',
  'page-summary': 'page',
  'basic-form-js': 'forms',
  'advanced-form-step-js': 'forms',
  'list-js': 'forms',
  'web-template': 'markup',
  'content-snippet': 'markup',
};
const SOURCE_LABEL = {
  'page-js': 'JavaScript',
  'page-css': 'CSS',
  'page-copy': 'Page copy',
  'page-summary': 'Page summary',
  'metadata-markup': 'Page title', // the only metadata text among the sources of a page
  'basic-form-js': 'Form JavaScript',
  'advanced-form-step-js': 'Form step JavaScript',
  'list-js': 'List JavaScript',
};

function webFileGroup(url) {
  if (/\.m?js$/i.test(url)) return 'js';
  if (/\.css$/i.test(url)) return 'css';
  if (/\.(?:png|jpe?g|gif|svg|ico|webp|woff2?|ttf|eot|otf)$/i.test(url)) return 'media';
  return 'other';
}

const toLines = (text) =>
  text
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .split('\n');
const clippedDiffLine = (text) => (text.length > 500 ? text.slice(0, 500) + ' ...' : text);
function createPageHitItem(hit, source, isFile, changed, fresh, session, sourceFile) {
  // A Solution file (a code component resource at /_pcfwebresource/<guid>): named by its file, outside the export.
  const solution = isFile ? (session.solutionSource?.(source.rel) ?? null) : null;
  const named = solution ? source.rel : hit.url;
  return {
    kind: source.kind ?? (isFile ? 'web-file' : 'other'),
    group: isFile ? webFileGroup(named) : (GROUP_OF[source.kind] ?? 'other'),
    rel: source.rel,
    url: isFile ? hit.url : null,
    title: isFile ? readableName(named.split('/').pop() || named) : null,
    count: hit.count ?? 1,
    edited: solution ? session.solutionEdited(source.rel) === true : changed.has(sourceFile(source.rel)),
    fresh: fresh.has(session.rel(sourceFile(source.rel))),
    canPause: true,
    canDiff: !BINARY_EXT.test(source.rel),
    ...(solution
      ? {
          path: solution.file,
          ...(solution.control ? { control: solution.control, componentKey: solution.componentKey } : {}),
        }
      : {}),
  };
}
function annotatePageHitItem(item, hit, source, isFile, webFileState) {
  if (item.path && isFile) Object.assign(item, webFileState(hit.url), { note: null });
  else if (isFile)
    Object.assign(item, webFileState(hit.url), { note: source.action === 'web-file' ? null : source.action });
  else
    Object.assign(item, {
      differs: !/^injected/.test(source.action), // NOSONAR: preserve coercion for absent action metadata
      isNew: /^injected/.test(source.action), // NOSONAR: preserve coercion for action metadata
      note: source.action.replace(/^replaced inline block$/, 'replaced').replace(/^injected.*/, 'injected'),
    });
}
function appendDiffContext(lines, source, context) {
  const { from, to, newStart, oldStart, head, tail, max } = context;
  const run = to - from;
  const append = (start, end) => {
    for (let i = start; i < end && lines.length <= max; i++)
      lines.push([' ', i + 1, newStart + (i - oldStart) + 1, clippedDiffLine(source[i])]);
  };
  if (run <= head + tail + 1) append(from, to);
  else {
    append(from, from + head);
    lines.push(['@', null, null, `${run - head - tail} unchanged lines`]);
    append(to - tail, to);
  }
}
function collectPageItems(hits, items, changed, fresh, session, sourceFile, webFileState) {
  for (const hit of hits) {
    for (const source of hit.sources ?? []) {
      const isFile = hit.type === 'file';
      const key = isFile ? `file|${hit.url.toLowerCase()}` : `html|${source.rel}`;
      const existing = items.get(key);
      if (existing) {
        existing.count += hit.count ?? 1;
        continue;
      }
      const item = createPageHitItem(hit, source, isFile, changed, fresh, session, sourceFile);
      annotatePageHitItem(item, hit, source, isFile, webFileState);
      items.set(key, item);
    }
  }
}

/** Inline sources the page's documents (the top-level one and its frames) hold, first per source. */
function matchedSources(documents) {
  const matched = new Map();
  for (const document of documents)
    for (const match of document?.matched ?? []) if (!matched.has(match.rel)) matched.set(match.rel, match);
  return [...matched.values()];
}

function syncedItems(documents, shown, disabled, changed) {
  return matchedSources(documents)
    .filter((match) => match.identical && !shown.has(match.rel) && !disabled.has(match.rel))
    .map((match) => ({
      kind: match.kind,
      group: 'insync',
      rel: match.rel,
      differs: false,
      canDiff: false,
      canPause: false,
      edited: changed.has(match.file),
    }));
}

/**
 * Inline blocks the page holds that differ from the local source and that the overlay did not apply: not paused (that
 * is the paused list) and not shown otherwise. `reason`: out-of-scope (scope "changed vs Git" and the source matches
 * the baseline, so the deployed block differs from Git) or inactive.
 */
function notAppliedItems(documents, shown, disabled, changed, scope) {
  return matchedSources(documents)
    .filter((match) => !match.identical && !match.active && !shown.has(match.rel) && !disabled.has(match.rel))
    .map((match) => ({
      kind: match.kind,
      group: 'not-applied',
      state: 'differs-not-applied',
      rel: match.rel,
      differs: true,
      applied: false,
      reason: scope === 'changed' && !changed.has(match.file) ? 'out-of-scope' : 'inactive',
      canDiff: false,
      canPause: false,
      edited: changed.has(match.file),
    }));
}

function pausedItems(disabled, indexSources, changed, sourceFile, session) {
  return [...disabled].map((rel) => {
    const index = indexSources();
    const webFile = index.webByRel.get(rel);
    const source = index.inlineByRel.get(rel);
    // A paused Solution file (a code component resource): its address and file, as the session maps them.
    const solution = !webFile && !source ? (session?.solutionSource?.(rel) ?? null) : null;
    let title = null;
    if (webFile) title = webFile.url.split('/').pop();
    else if (solution) title = rel.split('/').pop();
    return {
      kind: source?.kind ?? solution?.kind ?? 'web-file',
      group: 'paused',
      rel,
      url: webFile?.url ?? solution?.url ?? null,
      title,
      paused: true,
      canPause: true,
      canDiff: !BINARY_EXT.test(rel),
      edited: solution ? session.solutionEdited(rel) === true : changed.has(sourceFile(rel)),
      ...(solution ? { path: solution.file, ...(solution.control ? { control: solution.control } : {}) } : {}),
    };
  });
}

function currentPagePath(page) {
  try {
    return new URL(page.url()).pathname;
  } catch {
    return '/';
  }
}
function stripTrailingSlashes(value) {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end--;
  return value.slice(0, end);
}
function isCurrentInspection(page, origin, runtime, runtimeByPage, disposed, pathOf) {
  return (
    !disposed &&
    !page.isClosed() &&
    sameOrigin(page.url(), origin) &&
    runtimeByPage.get(page) === runtime &&
    stripTrailingSlashes(pathOf(page.url())) === stripTrailingSlashes(String(runtime.path))
  );
}
function sessionFlowStartFailure(started) {
  if (started === true) return null;
  if (typeof started === 'string') return { ok: false, error: started };
  return { ok: false, error: 'The portal sign-in did not start.' };
}
function sessionFlowMethod(contactId, flow, provider) {
  if (!contactId) return 'the portal sign-out';
  if (flow.fields.provider) return provider?.caption ?? provider?.name ?? 'the identity provider';
  return 'the local sign-in page';
}
function isLocalScenarioOrigin(destination) {
  return (
    ['127.0.0.1', 'localhost', '[::1]'].includes(destination.hostname) &&
    destination.protocol === 'http:' &&
    !destination.username &&
    !destination.password &&
    destination.pathname === '/' &&
    !destination.search &&
    !destination.hash
  );
}
function runtimePageUsable(page, origin, disposed, adminPage) {
  return !disposed && !page.isClosed() && sameOrigin(page.url(), origin) && !adminPage(page.url());
}
function runtimePageStillOnPortal(page, origin, disposed) {
  return !disposed && !page.isClosed() && sameOrigin(page.url(), origin);
}
function refreshedText(baselineChanged, how) {
  if (baselineChanged) return `Git baseline updated${how === 'reload' ? ', page reloaded' : ' (no reload)'}`;
  return (
    {
      css: 'Swapped without a reload',
      reload: 'Page reloaded',
      skipped: 'No open tab shows that page',
    }[how] ?? 'Not reloaded'
  );
}
/** The first script address with its position in an error's stack: of its calls, else of its message. */
function errorLocation({ message, stack }) {
  const text = String(stack ?? '');
  const start = message ? text.indexOf(message) : -1;
  const calls = start < 0 ? text : text.slice(start + message.length);
  const address = /(https?:\/\/[^\s)]+?):(\d+):(\d+)/;
  return address.exec(calls.slice(0, MAX_STACK_TEXT)) ?? address.exec(text.slice(0, MAX_ERROR_TEXT));
}
/** Notes a refresh in what a shown document still waits for: `{ files, baseline }`. */
function recordPendingRefresh(pending, pageHow, pageRels, baselineChanged) {
  if (pageHow === 'none') for (const rel of pageRels) pending.files.add(rel);
  else if (pageHow === 'css') for (const rel of pageRels) pending.files.delete(rel);
  else if (pageHow === 'reload') pending.files.clear();
  if (pageHow === 'reload') pending.baseline = false;
  else if (baselineChanged) pending.baseline = true;
}
function validSelectionRequest(body) {
  return (
    typeof body.sourceKey === 'string' &&
    body.sourceKey.length <= 16384 &&
    typeof body.sourceRevision === 'string' &&
    typeof body.contentRevision === 'string'
  );
}
function admitEditorSource(admission, context) {
  const { page, runtime, profileFilesByPage, runtimeFilesByPage, annotateRuntime, fileOf } = context;
  if (admission.state !== 'exact' || !admission.editorTarget?.file)
    return {
      failure: {
        ok: false,
        error: 'The local source changed or is unavailable. Refresh inspection.',
        code: 'SOURCE_' + String(admission.state).toUpperCase(),
      },
    };
  const candidate = { file: admission.editorTarget.file };
  let files;
  if (admission.editorTarget.externalProfile === true && typeof admission.sourceRef?.ref === 'string') {
    const exact = fs.realpathSync.native(candidate.file);
    candidate.ref = admission.sourceRef.ref;
    const profiles = profileFilesByPage.get(page) ?? new Map();
    profiles.set(candidate.ref, exact);
    profileFilesByPage.set(page, profiles);
    files = new Map([[candidate.ref, exact]]);
  } else files = annotateRuntime(candidate, runtime?.roots ?? []);
  if (!candidate.ref || !files.has(candidate.ref))
    return {
      failure: { ok: false, error: 'This source is outside the selected source roots.', code: 'SOURCE_NOT_ADMITTED' },
    };
  const known = runtimeFilesByPage.get(page) ?? new Map();
  known.set(candidate.ref, files.get(candidate.ref));
  runtimeFilesByPage.set(page, known);
  return { file: fileOf(candidate.ref, page) };
}
function revalidateEditorSource(admission, file) {
  try {
    admission = admission.revalidate();
    if (
      admission.state !== 'exact' ||
      !admission.editorTarget?.file ||
      fs.realpathSync.native(admission.editorTarget.file) !== fs.realpathSync.native(file)
    )
      return {
        failure: {
          ok: false,
          error: 'The local source changed while its selection was checked. Refresh inspection.',
          code: admission.state === 'exact' ? 'SOURCE_STALE' : 'SOURCE_' + String(admission.state).toUpperCase(),
        },
      };
  } catch {
    return {
      failure: {
        ok: false,
        error: 'The local source identity could not be verified. Refresh inspection.',
        code: 'SOURCE_UNAVAILABLE',
      },
    };
  }
  return {
    line:
      Number.isSafeInteger(admission.editorTarget.line) && admission.editorTarget.line > 0
        ? admission.editorTarget.line
        : 1,
    col:
      Number.isSafeInteger(admission.editorTarget.column) && admission.editorTarget.column > 0
        ? admission.editorTarget.column
        : 1,
  };
}
function openLocalSource(body, page, fileOf, lineOf) {
  const file = fileOf(body.rel, page);
  let line;
  if (Number.isInteger(body.line) && body.line > 0) line = body.line;
  else line = (file ? lineOf(file, body.find) : null) ?? 1;
  const col = Number.isInteger(body.col) && body.col > 0 ? body.col : 1;
  return { file, line, col };
}
export function editorOpenResult(error, editor, file, line, col) {
  if (!error) return { ok: true };
  // the editor's command is not on the PATH: its link does the same from the browser
  return {
    ok: false,
    error,
    url: /^code(?:-insiders)?$/.test(editor)
      ? `vscode://file/${pathToFileURL(file).pathname.replace(/^\//, '')}:${line}:${col}`
      : undefined,
  };
}
function comparisonLocalSource(rel, context) {
  const file = context.fileOf(rel);
  if (!file) return { failure: { ok: false, error: 'this file is not part of the local sources' } };
  if (BINARY_EXT.test(file)) return { failure: { ok: false, error: 'not a text file' } };
  if (fs.statSync(file).size > MAX_DIFF_BYTES)
    return { failure: { ok: false, error: 'the file is too large to compare here' } };
  const src = context.indexSources().inlineByRel.get(rel);
  const local = src ? sourceText(src) : readLocalFileSync(file, { maxBytes: MAX_DIFF_BYTES, encoding: 'utf8' });
  if (local == null) return { failure: { ok: false, error: 'the local file cannot be read' } };
  return { file, src, local };
}
function storeMissingMirageStatus(page, runtimeByPage, runtimeFilesByPage) {
  runtimeByPage.set(page, {
    active: false,
    error: 'The local Mirage status endpoint did not return runtime metadata.',
  });
  runtimeFilesByPage.delete(page);
}
// Playwright keeps response bodies until disposal. Each parallel read owns its response, even when a sibling
// fails or the user navigates away before the whole group settles.
async function mirageReply(pending, { write = false } = {}) {
  const response = await pending;
  try {
    const ok = response.ok();
    let data = null;
    if (write) data = await response.json().catch(() => null);
    else if (ok) data = await response.json();
    return { ok, status: response.status(), data };
  } finally {
    await response.dispose?.().catch(() => {});
  }
}

function storeMiragePageSummary(page, pathname, session, summaryResponse, context) {
  const answer = summaryResponse.data;
  const { validInspectionReport, trustedRoots, annotateRuntime, summarize, runtimeByPage, runtimeFilesByPage } =
    context;
  if (summaryResponse.ok && !validInspectionReport(answer))
    throw new Error('Page inspection returned an invalid report.');
  // Mirages without summaries answer with the whole report.
  const report = answer && answer.view !== 'summary' ? answer : null;
  const roots = trustedRoots();
  const files = report ? annotateRuntime(report, roots) : new Map();
  let summary = null;
  if (answer) summary = report ? summarize(report) : answer;
  runtimeByPage.set(page, {
    active: true,
    status: context.status,
    summary,
    session,
    report,
    roots,
    origin: context.origin,
    path: pathname,
    version: context.nextVersion(),
    error: answer ? null : `Page inspection returned HTTP ${summaryResponse.status}.`,
  });
  runtimeFilesByPage.set(page, files);
}
/** What the environment's copy is called: what a local Mirage serves, or what is deployed. */
// In front of any Mirage (this site's own, or another one that identified itself) the other version is the served one.
const servedWord = (cfg) =>
  cfg.mirage === true || cfg.mirageIdentity || servedByLocalMirage(cfg) ? 'served' : 'deployed';
function inlineComparisonBase(page, rel, file, src, session, cfg) {
  const printed = (session.pageHits.get(page) ?? [])
    .flatMap((hit) => hit.matched ?? [])
    .find((match) => match.rel === rel && match.online != null);
  if (printed && src?.mode === 'block') return { before: printed.online, against: servedWord(cfg), served: true };
  const raw = session.baseline.show(file);
  let before;
  if (raw == null) before = '';
  else if (src) before = sourceText(src, raw) ?? '';
  else before = raw;
  return { before, against: `git ${session.baseline.spec}` };
}
function onlineComparisonAddress(origin, url, resolver, file, session) {
  let address;
  try {
    address = new URL(portalResourceUrl(origin, url));
  } catch {
    /* invalid URL */
  }
  // A code component resource or Solution web resource: the address the session maps to this Solution file.
  const matched =
    address?.origin === origin &&
    (resolver.resolve(address.pathname) || session?.solutionSourceForUrl?.(address.pathname));
  return matched && path.resolve(matched.file) === file ? address : null;
}
const sameOrigin = (address, origin) => {
  try {
    return new URL(address).origin === origin;
  } catch {
    return false;
  }
};
const readableName = (value) => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

/**
 * A comparison ready to print: [type, old line number, new line number, text] with type ' ', '-',
 * '+' or '@' (a run of unchanged lines that is left out).
 * @param {string} before
 * @param {string} after
 */
/* NOSONAR */ export function comparison(before, after, context = 3, max = MAX_DIFF_LINES) {
  const a = toLines(before);
  const b = toLines(after);
  const hunks = diffLines(a, b);
  const lines = [];
  const added = hunks.reduce((n, h) => n + h.bEnd - h.bStart, 0);
  const removed = hunks.reduce((n, h) => n + h.aEnd - h.aStart, 0);
  if (!hunks.length) return { lines, added, removed, truncated: false };
  let ai = 0;
  let bi = 0;
  for (let k = 0; k <= hunks.length && lines.length < max; k++) {
    const h = hunks[k];
    const end = h ? h.aStart : a.length;
    const run = end - ai;
    const head = k === 0 ? 0 : context;
    const tail = h ? context : 0;
    appendDiffContext(lines, a, { from: ai, to: end, newStart: bi, oldStart: ai, head, tail, max });
    bi += run;
    ai = end;
    if (!h) break;
    for (; ai < h.aEnd && lines.length <= max; ai++) lines.push(['-', ai + 1, null, clippedDiffLine(a[ai])]);
    for (; bi < h.bEnd && lines.length <= max; bi++) lines.push(['+', null, bi + 1, clippedDiffLine(b[bi])]);
  }
  const truncated = lines.length > max || ai < a.length || bi < b.length;
  return { lines: lines.slice(0, max), added, removed, truncated };
}

/**
 * The full path of the editor CLI on Windows: PATH with PATHEXT, then the ordinary VS Code install folders for `code`
 * and `code-insiders`. cmd.exe runs a quoted bare name such as "code" with the wrong batch directory (%~dp0 becomes the
 * working directory, exit 9009), so the launcher always needs the full path. Returns null when nothing is found; macOS
 * also finds VS Code in its app bundle (`resolveMacEditorCommand`), and other platforms return the command unchanged
 * (spawn searches PATH there). PATH folders the shell would interpret are not searched; they are added to `skipped`
 * when given, so a "not found" can name them.
 */
/** A Windows path the shell will not interpret. */
const shellSafe = (value) => typeof value === 'string' && value && !/["%!\r\n&|<>^]/.test(value);
/** The names Windows runs for `editor`: as given when it has a PATHEXT extension, else with each extension. */
const pathExtNames = (editor, pathExt) => {
  const extensions = String(pathExt || '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map((extension) => extension.trim().toLowerCase())
    .filter(Boolean);
  return extensions.includes(path.extname(editor).toLowerCase())
    ? [editor]
    : extensions.map((extension) => editor + extension);
};
/** The first PATH folder holding one of `names`; folders the shell would interpret are reported in `skipped`. */
const findOnPath = (names, pathValue, regular, skipped) => {
  for (const entry of String(pathValue ?? '').split(';')) {
    const dir = entry.trim().replace(/^"(.*)"$/, '$1');
    if (!shellSafe(dir)) {
      if (dir) skipped?.push(dir);
      continue;
    }
    const found = names.map((name) => path.join(dir, name)).find(regular);
    if (found) return found;
  }
  return null;
};
/** VS Code's CLI in its ordinary install folders, for `code` and `code-insiders`. */
const findVsCode = (command, value, regular) => {
  if (!/^code(?:-insiders)?$/.test(command)) return null;
  const product = command === 'code-insiders' ? 'Microsoft VS Code Insiders' : 'Microsoft VS Code';
  const roots = [[value('LOCALAPPDATA'), 'Programs'], [value('ProgramFiles')], [value('ProgramFiles(x86)')]];
  for (const [root, ...parts] of roots) {
    if (!shellSafe(root) || !path.isAbsolute(root)) continue;
    const candidate = path.join(root, ...parts, product, 'bin', command + '.cmd');
    if (regular(candidate)) return candidate;
  }
  return null;
};
/**
 * macOS: VS Code puts no `code` on PATH until "Shell Command: Install 'code' command in PATH" is run, so a bare `code`
 * or `code-insiders` not found on PATH is taken from the app bundle in /Applications or ~/Applications. Anything else
 * is returned unchanged (spawn searches PATH).
 */
function resolveMacEditorCommand(editor, env, regular) {
  if (!/^code(?:-insiders)?$/.test(editor)) return editor;
  const onPath = String(env.PATH ?? '')
    .split(':')
    .filter((dir) => path.posix.isAbsolute(dir))
    .some((dir) => regular(path.posix.join(dir, editor)));
  if (onPath) return editor;
  const app = editor === 'code-insiders' ? 'Visual Studio Code - Insiders.app' : 'Visual Studio Code.app';
  const roots = [
    '/Applications',
    ...(env.HOME && path.posix.isAbsolute(env.HOME) ? [path.posix.join(env.HOME, 'Applications')] : []),
  ];
  return (
    roots
      .map((root) => path.posix.join(root, app, 'Contents', 'Resources', 'app', 'bin', editor))
      .find((file) => regular(file)) ?? editor
  );
}

export function resolveEditorCommand(
  editor,
  { platform = process.platform, env = process.env, fs: fileSystem = fs, skipped } = {},
) {
  if (platform !== 'win32' && platform !== 'darwin') return editor;
  const regular = (file) => {
    try {
      return shellSafe(file) && fileSystem.statSync(file).isFile();
    } catch {
      return false;
    }
  };
  if (platform === 'darwin') return resolveMacEditorCommand(editor, env, regular);
  const value = (name) => Object.entries(env).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
  const names = pathExtNames(editor, value('PATHEXT'));
  // A path is used as given, or with a PATHEXT extension as Windows runs it (C:\tools\subl runs subl.exe).
  if (/[\\/]/.test(editor)) return [editor, ...names.filter((name) => name !== editor)].find(regular) ?? null;
  return findOnPath(names, value('PATH'), regular, skipped) ?? findVsCode(editor.toLowerCase(), value, regular);
}

/**
 * Why an editor could not be started, and the two places that choose it. PATH folders that were not searched are named:
 * the editor may be in one of them.
 */
export const editorNotFound = (editor, skipped = []) => {
  const where = /^code(?:-insiders)?$/i.test(editor) ? ' on PATH or in the VS Code install folders' : '';
  if (!skipped.length)
    return `Editor "${editor}" was not found${where}. Set PAQVILO_EDITOR or the catalogue's editor setting to the editor command or its full path.`;
  const folders = skipped.slice(0, 3).join('; ') + (skipped.length > 3 ? ` and ${skipped.length - 3} more` : '');
  return `Editor "${editor}" was not found${where}. PATH folders with & ^ % ! or quotes are not searched, because the Windows shell would interpret them: ${folders}. Set PAQVILO_EDITOR or the catalogue's editor setting to the editor's full path, in a folder without those characters.`;
};

/**
 * Opens `file` at a line in the editor (`code -g file:line:col` and compatible).
 * `foregroundMs`: how long an editor may keep running before it counts as opened (one that stays in the foreground
 * hands over to no running window); Infinity waits for its exit. `onExit` is called once, when a started editor
 * process has ended or failed to start, also after the answer: until then it can hold the files and folders it runs
 * from. It is not called when nothing was started (a refused name, an editor that was not found).
 * @returns {Promise<string|null>} null when it worked, else why not
 */
export function openInEditor(editor, file, line = 1, col = 1, { foregroundMs = 4000, onExit } = {}) {
  return new Promise((resolve) => {
    const target = `${file}:${line}:${col}`;
    // the command runs through the shell on Windows (code is a .cmd there): nothing in the path
    // may be able to end the quoted argument
    if (/["%!\r\n]/.test(target)) return resolve('the file name has characters that cannot be passed to the editor');
    if (typeof editor !== 'string' || !editor.trim() || /["%!\r\n&|<>^]/.test(editor))
      return resolve('editor must be an executable name or path without shell commands');
    const skipped = [];
    const command = resolveEditorCommand(editor, { skipped });
    if (!command) return resolve(editorNotFound(editor, skipped));
    let child;
    try {
      child =
        process.platform === 'win32'
          ? spawn(`"${command}" -g "${target}"`, { shell: true, stdio: 'ignore', windowsHide: true })
          : spawn(command, ['-g', target], { stdio: 'ignore' });
    } catch (err) {
      return resolve(err.code === 'ENOENT' ? editorNotFound(editor) : err.message);
    }
    // an editor that stays in the foreground (no hand-over to a running window) counts as opened
    const timer = Number.isFinite(foregroundMs) ? setTimeout(() => resolve(null), foregroundMs) : null;
    timer?.unref();
    let ended = false;
    const done = (error) => {
      clearTimeout(timer);
      resolve(error);
      // 'exit' may follow 'error'
      if (!ended) onExit?.();
      ended = true;
    };
    child.on('error', (err) => done(err.code === 'ENOENT' ? editorNotFound(editor) : err.message));
    child.on('exit', (code) => done(code ? `"${editor}" ended with code ${code}` : null));
    child.unref();
  });
}

/**
 * Runs in a portal page: the portal's own sign-in or sign-out, as a person would run it. Sign-out
 * navigates to its URL. Sign-in ends a current session first (the platform links an external
 * login to a signed-in account instead of switching), reads an antiforgery token the way the
 * portal does (/_layout/tokenhtml) and posts the sign-in form: ExternalLogin with a login_hint, or
 * the local persona sign-in page. The navigation starts just after this returns, so the panel's
 * request is still answered. Returns true, or the reason it could not start. A session stopped meanwhile retires its
 * token in this document (removePanelUi); the deferred navigation then does not run.
 */
export async function runSessionFlow(flow) {
  // The tab can switch portals between the host's last check and this evaluation.
  if (flow.origin && location.origin !== flow.origin) return 'The page left the portal origin.';
  // The scenario may have a different panel of its own. Only the initiating session can cancel this action.
  const retired = () => globalThis.__paqviloRetiredSessions;
  const before = retired()?.at(-1);
  const stopped = () => (flow.scope ? retired()?.includes(flow.scope) : retired()?.at(-1) !== before);
  if (stopped()) return 'The dev loop has stopped.';
  // Date may be simulated by Mirage. Use the same real clock as the panel request.
  const now = () => Math.floor(performance.timeOrigin + performance.now());
  const deadline = flow.deadline ?? now() + 120_000;
  const delay = 50;
  const defer = (action) => {
    if (now() + delay >= deadline) return 'The session request timed out.';
    setTimeout(() => {
      if (!stopped() && now() < deadline) action();
    }, delay);
    return true;
  };
  if (flow.navigate) return defer(() => location.assign(flow.navigate));
  const remaining = deadline - now();
  if (remaining <= delay) return 'The session request timed out.';
  const options = { credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(remaining) };
  if (flow.logOff) await fetch(flow.logOff, { ...options, redirect: 'manual' });
  if (stopped()) return 'The dev loop has stopped.';
  const response = await fetch(flow.token, options);
  const html = response.ok ? await response.text() : '';
  const token = new DOMParser()
    .parseFromString(html, 'text/html')
    .querySelector('input[name="__RequestVerificationToken"]')?.value;
  if (!token) return `The portal returned no antiforgery token at ${flow.token} (HTTP ${response.status}).`;
  const form = document.createElement('form');
  form.method = 'post';
  form.action = flow.action;
  form.hidden = true;
  for (const [name, value] of Object.entries({ ...flow.fields, __RequestVerificationToken: token })) {
    const input = document.createElement('input');
    input.type = 'hidden';
    input.name = name;
    input.value = value;
    form.append(input);
  }
  return defer(() => {
    (document.body ?? document.documentElement).append(form);
    HTMLFormElement.prototype.submit.call(form);
  });
}

/**
 * Whether the environment is this site's own local Mirage: a loopback origin on the port the catalogue gives the site's
 * Mirage (`sites.<id>.mirage.port`), or on Mirage's default port when it gives none (as `mirage dev` then listens).
 * That Mirage renders the same catalogue sources, so Online would show what Local shows.
 */
export function servedByLocalMirage(cfg) {
  if (cfg.mirage === true) return true;
  const port = cfg.mirageConfig?.port ?? DEFAULT_PORT;
  if (!Number.isSafeInteger(port)) return false;
  try {
    const url = new URL(cfg.origin);
    const defaultPort = url.protocol === 'https:' ? 443 : 80;
    return (
      ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname.toLowerCase()) &&
      Number(url.port || defaultPort) === port
    );
  } catch {
    return false;
  }
}

/**
 * Why the panel compares with nothing, in words the user can act on; Git's own message is kept for copying.
 * @param {{spec?: string, error?: string|null, outsideRepository?: boolean, unborn?: boolean}} baseline
 */
export function baselineNote(baseline, cfg) {
  const requested = cfg.site?.markup?.requestedBaseline ?? cfg.site?.markup?.baseline ?? baseline.spec ?? 'HEAD';
  const off =
    'so there is no baseline to compare with: changed templates and snippets are not applied, Edited stays empty and "changed vs Git" overrides nothing.';
  let reason = `"${requested}" is not a commit in this repository, ${off} Start Lense with --baseline <ref>, or set markup.baseline in the catalogue, to an existing branch or commit.`;
  if (baseline.outsideRepository)
    reason = `Your sources are not in a Git repository, ${off} Keep the sources in a Git checkout to use them.`;
  else if (baseline.unborn) reason = `The repository has no commits yet, ${off} Commit the sources to use them.`;
  return { kind: 'baseline', reason, detail: baseline.error ?? null };
}

/**
 * Shows the dev panel in every portal tab and keeps it up to date.
 * @param {import('playwright-core').BrowserContext} context
 * @param {import('./session.mjs').OverlaySession} session
 * @param {{open?: typeof openInEditor}} [opts]
 */
export function enablePanel(context, session, opts = {}) {
  const { cfg } = session;
  const open = opts.open ?? openInEditor;
  // A per-session token rejects unrelated requests. Scripts executing on the portal itself
  // share its privileges; this is not an isolation boundary against a compromised portal.
  const token = crypto.randomBytes(16).toString('hex');
  const browser = cfg.browser ?? {};
  const profileInfo =
    !browser.cdpUrl && (browser.profile || browser.userDataDir || browser.profileDir || opts.profileDir)
      ? browserProfileInfo(
          {
            ...cfg,
            configDir: cfg.configDir ?? cfg.stateDir ?? process.cwd(),
            browser: { ...browser, channel: browser.channel ?? 'msedge', profileDir: browser.profileDir ?? 'profiles' },
          },
          opts.profileDir,
        )
      : null;
  const profile = profileInfo
    ? JSON.stringify([
        profileInfo.channel,
        process.platform === 'win32' ? profileInfo.userDataDir.toLowerCase() : profileInfo.userDataDir,
        profileInfo.profileDirectory,
      ])
    : token;
  const namespace = crypto.createHash('sha256').update(String(profile)).digest('hex').slice(0, 20);
  // An attached browser without a known profile has no durable identity. Keep
  // its UI in this context instead of leaving an unreadable random file per run.
  const uiFile = cfg.stateDir && profileInfo ? path.join(cfg.stateDir, 'panels', namespace + '.json') : null;
  let ui = contextUi.get(context) ?? {};
  try {
    const saved = JSON.parse(fs.readFileSync(uiFile, 'utf8'));
    if (!contextUi.has(context)) ui = cleanUi(saved);
  } catch {
    /* first run */
  }
  if (!contextUi.has(context) && (opts.headless ?? cfg.browser?.headless)) ui.open = false;
  contextUi.set(context, ui);
  /** @type {WeakMap<object, Array<object>>} errors and failed requests per tab since its last navigation */
  const problems = new WeakMap();
  const runtimeByPage = new WeakMap();
  /** @type {WeakMap<object, object>} Web API routes each tab requested in its current document */
  const apiRoutesByPage = new WeakMap();
  const personaNames = new Map();
  const runtimeFilesByPage = new WeakMap();
  const profileFilesByPage = new WeakMap();
  const sourceInspector = createSourceInspector(cfg);
  session.sourceInspector = sourceInspector;
  const activity = [];
  /** what changed since the tabs last loaded: files (only grows while live reload is off) and the baseline */
  const pending = new WeakMap();
  const pendingFor = (page) => {
    if (!pending.has(page)) pending.set(page, { files: new Set(), baseline: false });
    return pending.get(page);
  };
  /**
   * Issues and pending changes of the document a tab still shows while its next one is not committed. What happens
   * meanwhile is noted for both, and a navigation that opens no document (a download) brings the shown one's back.
   * @type {WeakMap<object, {problems: Array<object>, pending: {files: Set<string>, baseline: boolean}}>}
   */
  const shownDocuments = new WeakMap();
  const problemListsOf = (page) => {
    if (!problems.has(page)) problems.set(page, []);
    return [problems.get(page), shownDocuments.get(page)?.problems].filter(Boolean);
  };
  let changed = session.changedFiles ?? session.baseline.changedFiles();
  let lastChange = null;
  const pageChanges = new WeakMap();
  let catalogVersion = 0;
  let disposed = false;
  const timers = new Map();
  const drawings = new WeakMap();
  const dirtyDrawings = new WeakSet();
  const errorObservers = new Set();
  const errorsByPage = new WeakMap();
  let sourceIndex;
  const pageInfoCache = new Map();
  const indexSources = () => {
    const model = session.model;
    if (
      sourceIndex?.inline === model.inlineSources &&
      sourceIndex?.web === model.webFiles &&
      sourceIndex?.pages === model.pages
    )
      return sourceIndex;
    const inlineByRel = new Map(model.inlineSources.map((source) => [source.rel, source]));
    const webByRel = new Map(
      model.webFiles.filter((source) => source.file).map((source) => [session.rel(source.file), source]),
    );
    const pagesByKey = new Map();
    const sourcesByPage = new Map();
    for (const page of model.pages.values()) {
      const url = model.pagePath(page.id);
      if (url != null && !pagesByKey.has(pageKey(url))) pagesByKey.set(pageKey(url), { page, url });
    }
    for (const source of model.inlineSources) {
      for (const key of new Set(
        [source.pageUrl, ...(source.usedOn ?? [])].filter(Boolean).map((url, index) => pageKey(url, index)),
      )) {
        if (!sourcesByPage.has(key)) sourcesByPage.set(key, []);
        sourcesByPage.get(key).push(source);
      }
    }
    pageInfoCache.clear();
    sourceIndex = {
      inline: model.inlineSources,
      web: model.webFiles,
      pages: model.pages,
      inlineByRel,
      webByRel,
      pagesByKey,
      sourcesByPage,
    };
    return sourceIndex;
  };
  const sourceFile = (rel) => {
    const index = indexSources();
    return (
      index.inlineByRel.get(rel)?.file ??
      index.webByRel.get(rel)?.file ??
      session.solutionSource?.(rel)?.file ??
      path.resolve(cfg.sourceDir, rel)
    );
  };
  const listeners = new Set();
  const on = (target, event, handler) => {
    target.on(event, handler);
    const remove = () => {
      target.off(event, handler);
      listeners.delete(remove);
    };
    listeners.add(remove);
    return remove;
  };
  // Every request of each page fills its ledger, including those interception never pauses (request-classes.mjs).
  if (typeof session.observeRequests === 'function') listeners.add(session.observeRequests(context));

  const log = (entry) => {
    activity.unshift({ at: Date.now(), ...entry });
    activity.length = Math.min(activity.length, MAX_ACTIVITY);
  };
  // The Mirage administration shares the local origin; it is a tool, not a portal page.
  const adminPage = (address) => {
    if (!cfg.mirage) return false;
    try {
      return /^\/(?:_{1,2}sim|_setup)(?:\/|$)/i.test(new URL(address).pathname);
    } catch {
      return false;
    }
  };
  const portalPages = () =>
    context.pages().filter((p) => !p.isClosed() && sameOrigin(p.url(), cfg.origin) && !adminPage(p.url()));

  /** Local file behind an address of the portal, as `rel`; null when it is not one of ours. */
  const relOfUrl = (address) => {
    let u;
    try {
      u = new URL(address);
    } catch {
      return null;
    }
    if (u.origin !== cfg.origin) return null;
    if (u.pathname.startsWith(INLINE_PREFIX)) {
      try {
        return decodeURIComponent(u.pathname.slice(INLINE_PREFIX.length));
      } catch {
        return null;
      }
    }
    const hit = session.bypass ? null : session.resolver.resolve(u.pathname);
    return hit ? session.rel(hit.file) : null;
  };

  /** Absolute path of a source the panel names, or null: only files of the sources are ever opened. */
  const fileOf = (rel, page = null) => {
    if (typeof rel !== 'string' || !rel) return null;
    rel = rel.replaceAll('\\', '/');
    const index = indexSources();
    const source = index.inlineByRel.get(rel);
    const webFile = index.webByRel.get(rel);
    const runtimeFile = runtimeFilesByPage.get(page)?.get(rel) ?? null;
    // A Solution file the session maps to a portal address (a code component resource): inside its Solution root.
    const solution = source || webFile || runtimeFile ? null : (session.solutionSource?.(rel) ?? null);
    if (cfg.mirage && !source && !webFile && !runtimeFile && !solution) return null;
    const file = source?.file ?? webFile?.file ?? runtimeFile ?? solution?.file ?? path.resolve(cfg.sourceDir, rel);
    const roots = [
      ...(source || webFile ? [cfg.sourceDir] : []),
      ...(cfg.site.routes ?? []).filter((r) => r.dir).map((r) => path.resolve(cfg.sourceDir, r.dir)),
      ...(runtimeFile ? (runtimeByPage.get(page)?.roots ?? []) : []),
      ...(solution ? [solution.solutionRoot] : []),
    ];
    try {
      const real = fs.realpathSync.native(file);
      const within = roots.some((root) => {
        try {
          const relative = path.relative(fs.realpathSync.native(root), real);
          return relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
        } catch {
          return false;
        }
      });
      const mapped = (cfg.site.routes ?? []).some((r) => r.file && path.resolve(cfg.sourceDir, r.file) === file);
      const exactProfile = profileFilesByPage.get(page)?.get(rel);
      if (!within && !mapped && exactProfile !== real) return null;
      return fs.statSync(file).isFile() ? file : null;
    } catch {
      return null;
    }
  };

  const webFileState = (url) => {
    const state = session.onlineState.get(urlKey(url));
    let differs = null;
    if (state === 'different') differs = true;
    else if (state === 'same') differs = false;
    return {
      differs,
      isNew: state === 'not online (local only)',
    };
  };

  /** What the portal serves against the baseline: every file with its places on the page shown, pages elsewhere counted. */
  const servedState = (snapshot, pathname) => {
    if (!snapshot.files.length) return null;
    const here = (url) => pageKey(url, session.model) === pageKey(pathname, session.model);
    return {
      baseline: snapshot.baseline,
      differs: snapshot.differs,
      deployed: snapshot.deployed,
      search: snapshot.search ?? null,
      files: snapshot.files.map((file) => {
        const page = file.pages.find((entry) => here(entry.url));
        return {
          rel: file.rel,
          kind: file.kind,
          name: file.name,
          state: file.state,
          changed: file.changed,
          onPage: Boolean(page),
          places: page?.places ?? [],
          count: page?.count ?? 0,
          pages: file.pages.map((entry) => entry.url),
          versions: file.versions ?? null,
        };
      }),
    };
  };

  /** Branch, HEAD and how the comparison baseline relates to them: what the developer is looking at. */
  const gitState = () => {
    const head = session.head ?? null;
    const { baseline } = session;
    const requested = cfg.site.markup?.requestedBaseline ?? cfg.site.markup?.baseline ?? baseline.spec;
    return {
      branch: head?.branch ?? null,
      commit: head?.commit ?? null,
      detached: Boolean(head?.detached),
      baseline: {
        requested,
        commit: baseline.available ? baseline.commit : null,
        available: Boolean(baseline.available),
        pinned: baseline.available && requested !== baseline.spec,
      },
      headMoved: Boolean(head && baseline.available && head.commit !== baseline.commit),
      canRepin: Boolean(head && requested === 'HEAD' && typeof session.repinBaseline === 'function'),
    };
  };

  // ---- what a tab shows
  const pageInfo = (pathname) => {
    const key = pageKey(pathname, session.model);
    const index = indexSources();
    if (pageInfoCache.has(key)) return pageInfoCache.get(key);
    const entry = index.pagesByKey.get(key);
    if (entry) {
      const pageSources = index.sourcesByPage.get(key) ?? [];
      const layerOf = (s) =>
        s.pageLayer ?? /\/content-pages\/[^/]*?\.([a-z]{2}(?:-[a-z0-9]+)*)\./i.exec(s.rel)?.[1] ?? 'root';
      const layers = new Set(pageSources.filter(isPageSource).map(layerOf));
      const sources = pageSources.map((s) => {
        const lang = /\/content-pages\/[^/]*?\.([a-z]{2}(?:-[a-z0-9]+)*)\./i.exec(s.rel)?.[1];
        const text = sourceText(s);
        const layer = layers.size > 1 && isPageSource(s) ? layerOf(s) : lang;
        return {
          rel: s.rel,
          kind: s.kind,
          label: `${SOURCE_LABEL[s.kind] ?? s.kind}${layer ? ' (' + layer + ')' : ''}`,
          empty: !text?.trim(),
        };
      });
      const info = { path: entry.url, name: entry.page.name ?? '', dir: session.rel(entry.page.dir), sources };
      pageInfoCache.set(key, info);
      return info;
    }
    return null;
  };

  // ---- Mirage inspection
  // The Mirage reports what a page is made of. Its files open only when they lie in a root this
  // toolkit launched the Mirage with (portal source and Solution roots), so a report can never
  // widen what the editor action may open.
  let runtimeVersion = 0;
  let inspectionSequence = 0;
  const runtimeJobs = new WeakMap();
  const inspectionProgress = new WeakMap();
  // The Mirage reports native real paths. Short (8.3) names, junctions and case differences in
  // the configured roots must not decide whether a reported file belongs to them.
  const realNative = (value) => {
    try {
      return fs.realpathSync.native(value);
    } catch {
      return path.resolve(value);
    }
  };
  const trustedRoots = () => {
    let configured = [];
    if (Array.isArray(cfg.mirageSourceRoots) && cfg.mirageSourceRoots.length) configured = cfg.mirageSourceRoots;
    else if (Array.isArray(cfg.mirageConfig?.solutionRoots)) configured = cfg.mirageConfig.solutionRoots;
    return [
      ...new Set([cfg.sourceDir, ...configured].filter((value) => typeof value === 'string' && value).map(realNative)),
    ];
  };
  const annotateRuntime = (report, roots) => annotateRuntimeSources(report, { sourceDir: cfg.sourceDir, roots });
  const mirageUrl = (route) => new URL(route, cfg.origin).href;
  /** GET a Mirage admin route, preferring the documented /_sim alias over /__sim. */
  const mirageGet = async (route, timeout, request = context.request) => {
    const options = { timeout, failOnStatusCode: false, maxRedirects: 0 };
    const response = await mirageReply(request.get(mirageUrl(`/_sim/api${route}`), options));
    return response.status === 404 ? mirageReply(request.get(mirageUrl(`/__sim/api${route}`), options)) : response;
  };
  /**
   * This browser's Mirage sign-in session. The request goes through the page's own browser
   * context, whose cookie jar (HttpOnly cookies included) is the one the page uses.
   */
  const readSession = async (page, origin = cfg.origin) => {
    const response =
      origin === cfg.origin
        ? await mirageGet('/session', MIRAGE_READ_GUARD_MS, page.context().request)
        : await mirageReply(
            page.context().request.get(origin + '/_sim/api/session', { timeout: MIRAGE_READ_GUARD_MS }),
          );
    if (response.status === 404) return { supported: false };
    if (!response.ok)
      return {
        supported: true,
        signedIn: false,
        roles: [],
        error: `The session endpoint answered HTTP ${response.status}.`,
      };
    const data = response.data;
    return {
      supported: true,
      signedIn: Boolean(data?.signedIn),
      contactId: data?.contactId ?? null,
      name: data?.name ?? null,
      roles: Array.isArray(data?.roles) ? data.roles : [],
      roleSource: data?.roleSource ?? null,
      accountId: data?.accountId ?? null,
      identityProvider: identityProviderSummary(data?.identityProvider),
    };
  };
  /**
   * This browser's classic publishing preview (Mirage GET /session/preview, through the page's cookie jar): whether its
   * contact may preview unpublished content and whether preview is on; null when the Mirage does not report it.
   */
  const readPreview = async (page) => {
    const response = await mirageGet('/session/preview', MIRAGE_READ_GUARD_MS, page.context().request).catch(
      () => null,
    );
    const data = response?.data;
    return data && typeof data === 'object'
      ? { eligible: data.eligible === true, enabled: data.enabled === true }
      : null;
  };
  /**
   * The identity provider behind the portal's sign-in (Mirage /session identityProvider): the
   * default provider, its callback path and the local identity provider's port; null for a
   * Mirage that does not report one.
   */
  const identityProviderSummary = (value) => {
    if (!value || typeof value !== 'object') return null;
    const providers = (Array.isArray(value.providers) ? value.providers : []).filter(
      (item) => item && typeof item === 'object',
    );
    const chosen = providers.find((item) => item.default) ?? providers[0] ?? null;
    return {
      available: value.available === true && Boolean(chosen?.id),
      reason: typeof value.reason === 'string' ? value.reason : null,
      port: Number.isInteger(value.port) ? value.port : null,
      provider: chosen
        ? {
            id: chosen.id ?? null,
            name: chosen.name ?? null,
            caption: chosen.caption ?? null,
            type: chosen.type ?? null,
            callbackPath: chosen.callbackPath ?? null,
          }
        : null,
      callbackPaths: providers.map((item) => item.callbackPath).filter((item) => typeof item === 'string'),
    };
  };
  /** The current status shape, or the summary state of Mirages without /status. */
  const readMirageStatus = async () => {
    let response = await mirageGet('/status', MIRAGE_READ_GUARD_MS);
    if (response.status === 404) response = await mirageGet('/state?summary=1', MIRAGE_READ_GUARD_MS);
    if (!response.ok) return null;
    const data = response.data;
    if (!data?.status) return data && typeof data === 'object' ? data : null;
    return {
      csrf: data.csrf,
      instance: data.instance ?? data.status.instance,
      site: data.status.site,
      format: data.status.format,
      sourceDir: data.status.sourceDir,
      solutionRoots: Array.isArray(data.status.solutionMetadata?.roots) ? data.status.solutionMetadata.roots : [],
      sourceFingerprint: data.status.sourceFingerprint ?? null,
      revision: data.status.revision ?? null,
      pageCount: data.status.pageCount ?? null,
      diagnostics: { total: Array.isArray(data.diagnostics) ? data.diagnostics.length : 0 },
      identity: data.status.effectiveIdentity ?? null,
      permissionMode: data.config?.permissionMode ?? null,
      permissionSource: data.config?.permissionSource ?? null,
      signInPath: data.status.bootstrap?.signInPath?.path ?? null,
      presets: data.status.availablePresets ?? [],
      startupPreset: data.status.startupPreset,
      lastAppliedPreset: data.status.lastAppliedPreset,
      presetRevision: data.status.presetRevision,
      simulation: data.status.simulation,
      hasStateFile: data.status.hasStateFile,
      manualPresetApplication: data.status.manualPresetApplication,
      linkedPresetConfiguration: data.status.linkedPresetConfiguration,
      scenarios: [],
    };
  };
  let lastMirageStatus = null;
  /** Older runtimes used name for a table's logical name. */
  const summarize = (report) =>
    inspectionSummary({
      ...report,
      tables: (report.tables ?? []).map((table) => ({ ...table, logicalName: table.logicalName ?? table.name })),
    });
  const pathOf = (address) => {
    try {
      return new URL(address).pathname;
    } catch {
      return null;
    }
  };
  const validInspectionReport = (value) =>
    Boolean(
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      [
        'sourceRoots',
        'webTemplates',
        'snippets',
        'siteSettings',
        'forms',
        'views',
        'tables',
        'columns',
        'components',
        'usages',
        'unresolved',
        'dependencies',
        'templateChain',
      ].every((key) => value[key] === undefined || Array.isArray(value[key])),
    );
  // Stores the live-source runtime of one page, unless the page has left the portal while it was inspected.
  const loadLiveSourceRuntime = async (page, pathname) => {
    const result = await sourceInspector.inspect(pathname);
    if (!runtimePageStillOnPortal(page, cfg.origin, disposed)) return;
    const roots = result.roots.map(realNative);
    runtimeByPage.set(page, {
      active: true,
      mode: 'live-sources',
      status: result.status,
      summary: summarize(result.report),
      report: result.report,
      roots,
      origin: new URL(pathname, cfg.origin).origin,
      path: pathname,
      version: ++runtimeVersion,
      error: null,
    });
    runtimeFilesByPage.set(page, annotateRuntime(result.report, roots));
  };
  // Stores the summary and status read for one Mirage page.
  const storeMirageSummary = (page, pathname, status, summaryResponse, session) => {
    lastMirageStatus = status;
    storeMiragePageSummary(page, pathname, session, summaryResponse, {
      status,
      origin: new URL(pathname, cfg.origin).origin,
      validInspectionReport,
      trustedRoots,
      annotateRuntime,
      summarize,
      runtimeByPage,
      runtimeFilesByPage,
      nextVersion: () => ++runtimeVersion,
    });
  };
  /**
   * Stores the runtime of one page, unless the page has left the portal while it was read. A failure that
   * mayReadAgain() still allows returns 'retry' and stores nothing, so no redraw shows a transient inactive runtime;
   * otherwise the outcome is stored and this returns 'done'.
   */
  const loadRuntime = async (page, requestedPath, mayReadAgain) => {
    if (!runtimePageUsable(page, cfg.origin, disposed, adminPage)) return 'done';
    profileFilesByPage.delete(page);
    // A navigation is reported before the tab commits it; its own path wins over page.url().
    const pathname =
      typeof requestedPath === 'string' && requestedPath.startsWith('/') ? requestedPath : (pathOf(page.url()) ?? '/');
    if (adminPage(new URL(pathname, cfg.origin).href)) return 'done';
    try {
      if (!cfg.mirage) {
        await loadLiveSourceRuntime(page, pathname);
        return 'done';
      }
      // Every navigation asks for a small summary; the Inspect tab loads the full report on demand.
      // Page inspection and the session read carry this browser's session cookie.
      const [status, summaryResponse, session] = await Promise.all([
        readMirageStatus(),
        mirageGet(
          `/page-resources?path=${encodeURIComponent(pathname)}&view=summary`,
          MIRAGE_READ_GUARD_MS,
          page.context().request,
        ),
        readSession(page).catch(() => null),
      ]);
      if (!runtimePageStillOnPortal(page, cfg.origin, disposed)) return 'done';
      if (!status) {
        if (mayReadAgain()) return 'retry';
        storeMissingMirageStatus(page, runtimeByPage, runtimeFilesByPage);
      } else {
        storeMirageSummary(page, pathname, status, summaryResponse, session);
      }
    } catch (error) {
      if (mayReadAgain()) return 'retry';
      runtimeByPage.set(page, { active: false, error: error.message.split('\n')[0] });
      runtimeFilesByPage.delete(page);
    }
    schedule(page);
    return 'done';
  };
  // A failed runtime read is read again at once, at most this many reads per inspection and only inside one read
  // guard period.
  const RUNTIME_ATTEMPTS = 3;
  /** One inspection per tab at a time; requests arriving meanwhile collapse into one rerun. */
  const refreshRuntime = (page, requestedPath) => {
    if (disposed || !page || page.isClosed()) return Promise.resolve();
    let job = runtimeJobs.get(page);
    if (!job) {
      job = { running: null, again: false, path: undefined };
      runtimeJobs.set(page, job);
    }
    job.path = requestedPath;
    if (job.running) {
      job.again = true;
      return job.running;
    }
    job.running = (async () => {
      let attempts = 0;
      let startedAt = 0;
      // Asked after a failed read: no read follows once the guard period since this inspection's first read has passed.
      const mayReadAgain = () => attempts + 1 < RUNTIME_ATTEMPTS && Date.now() - startedAt < MIRAGE_READ_GUARD_MS;
      do {
        job.id = ++inspectionSequence;
        job.again = false;
        const path = job.path;
        job.path = undefined;
        if (!attempts) startedAt = Date.now();
        const outcome = await loadRuntime(page, path, mayReadAgain);
        if (outcome === 'retry') {
          attempts += 1;
          job.path ??= path;
          job.again = true;
        } else {
          attempts = 0;
        }
        schedule(page);
      } while (job.again && !disposed && !page.isClosed()); // NOSONAR: loop flag is changed asynchronously
    })().finally(() => {
      job.running = null;
      schedule(page);
    });
    return job.running;
  };
  const publicStatus = (status) => {
    if (!status) return null;
    const { csrf: ignored, presets, scenarios, presetRevision, startupPreset, lastAppliedPreset, ...rest } = status; // NOSONAR: binding is excluded from the rest object or is a placeholder
    return {
      ...rest,
      startupPreset: startupReceipt(status),
      presetCount: Array.isArray(presets) ? presets.length : 0,
      scenarioCount: Array.isArray(scenarios) ? scenarios.length : 0,
    };
  };
  const failedReloadSummary = (failed) =>
    failed ? { message: String(failed.message ?? ''), retrying: Boolean(failed.retrying) } : null;
  /** What every redraw carries: status and counts. The report itself is fetched by the Inspect tab. */
  const mirageSummary = (page) => {
    const runtime = runtimeByPage.get(page);
    const job = runtimeJobs.get(page),
      detail = inspectionProgress.get(page);
    let phase = detail?.phase ?? null;
    if (phase == null && job?.running)
      phase = cfg.mirage ? 'Reading local runtime metadata' : 'Reading local export and Solution metadata';
    const progress = {
      loading: Boolean(job?.running || detail),
      loadingId: detail?.id ?? (job?.running ? job.id : null),
      phase,
    };
    if (!runtime) {
      if (!progress.loading) return null;
      return { active: true, version: 0, mode: cfg.mirage ? 'local-runtime' : 'live-sources', ...progress };
    }
    if (!runtime.active) return { active: false, error: runtime.error, ...progress };
    const summary = runtime.summary;
    const counts = summary?.counts ? { ...summary.counts } : null;
    if (counts)
      counts.total =
        (counts.templates ?? 0) +
        (counts.snippets ?? 0) +
        (counts.settings ?? 0) +
        (counts.forms ?? 0) +
        (counts.views ?? 0) +
        (counts.tables ?? 0);
    const s = runtime.status ?? {};
    return {
      active: true,
      ...progress,
      mode: runtime.mode ?? 'local-runtime',
      version: runtime.version,
      sourceRevision: runtime.report?.sourceRevision ?? runtime.summary?.sourceRevision ?? null,
      error: runtime.error,
      path: runtime.path,
      page: summary?.page
        ? {
            name: summary.page.pageName ?? summary.page.name ?? null,
            url: summary.page.url ?? null,
            allowed: summary.page.access?.allowed ?? null,
          }
        : null,
      counts,
      session: runtime.session ?? null,
      status: {
        site: s.site ?? null,
        format: s.format ?? null,
        sourceDir: s.sourceDir ?? null,
        revision: s.revision ?? null,
        sourceFingerprint: s.sourceFingerprint ?? null,
        reloading: Boolean(s.reloading),
        pendingReload: Boolean(s.pendingReload),
        failedReload: failedReloadSummary(s.failedReload),
        diagnostics: s.diagnostics?.total ?? 0,
        identity: s.identity
          ? { name: s.identity.name ?? null, contactId: s.identity.contactId ?? null, roles: s.identity.roles ?? [] }
          : null,
        permissionMode: s.permissionMode ?? null,
        permissionSource: s.permissionSource ?? null,
        activeScenario: s.activeScenario ?? null,
        solutionCount: s.solutionRoots?.length ?? 0,
      },
    };
  };
  const mirageWriteResult = ({ data: result, ok, status }, deadline) => {
    if (Date.now() >= deadline) return { ok: false, error: 'The scenario request timed out.' };
    if (ok) return { ok: true, result };
    const message = result?.error?.message ?? result?.error ?? `Mirage answered HTTP ${status}`;
    return { ok: false, error: String(message) };
  };
  /** Write through the Mirage admin API with its CSRF token; a restarted runtime gets one retry. */
  const mirageWrite = async (route, method, body, { request = context.request, deadline = Infinity } = {}) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!lastMirageStatus?.csrf || attempt) lastMirageStatus = await readMirageStatus();
      if (disposed) return { ok: false, error: 'The dev loop has stopped.' };
      if (Date.now() >= deadline) return { ok: false, error: 'The scenario request timed out.' };
      const csrf = lastMirageStatus?.csrf;
      if (!csrf) return { ok: false, error: 'The Mirage did not provide an administration token.' };
      const response = request.fetch(mirageUrl(`/_sim/api${route}`), {
        method,
        headers: { 'content-type': 'application/json', 'x-sim-csrf': csrf },
        data,
        failOnStatusCode: false,
        timeout: 120_000,
      });
      const reply = await mirageReply(response, { write: true });
      const result = mirageWriteResult(reply, deadline);
      if (reply.status === 403 && /CSRF/i.test(result.error) && !attempt) continue;
      return result;
    }
    return { ok: false, error: 'The Mirage rejected the administration token.' };
  };
  const afterTweak = (text) => {
    log({ type: 'switch', text });
    for (const portalPage of portalPages()) refreshRuntime(portalPage).catch(() => {});
  };
  /**
   * Where signing in or out returns. On a sign-in page (the Mirage's sign-in path, an exported
   * LoginPath, an observed one or /signin, with or without a language prefix, and
   * /Account/Login/...) that is its ReturnUrl; on a provider callback it is the home page; else this page.
   */
  const localReturnPath = (page, session) => {
    try {
      const url = new URL(page.url());
      if (url.searchParams.has('paqvilo')) url.searchParams.delete('paqvilo');
      const signIn = stripTrailingSlashes(String(lastMirageStatus?.signInPath ?? '/signin')).toLowerCase();
      const pathname = stripTrailingSlashes(url.pathname).toLowerCase();
      const unprefixed = pathname.replace(/^\/[a-z]{2}(?:-[a-z]{2,4})?(?=\/)/, '');
      if ((signIn && (pathname === signIn || unprefixed === signIn)) || /^\/account\/login(?:\/|$)/.test(unprefixed)) {
        const target = url.searchParams.get('ReturnUrl') ?? url.searchParams.get('returnUrl') ?? '/';
        return /^\/(?![/\\])/.test(target) && !target.includes('\\') ? target : '/';
      }
      if (
        (session?.identityProvider?.callbackPaths ?? []).some(
          (item) => stripTrailingSlashes(item).toLowerCase() === pathname,
        )
      )
        return '/';
      return `${url.pathname}${url.search}`;
    } catch {
      return '/';
    }
  };
  /**
   * The portal's own sign-in for a contact: the identity provider's external login when the site
   * has one (ExternalLogin with a login_hint, which the local identity provider answers without a
   * click), else the local persona sign-in page. It never sets the session cookie itself.
   */
  const signInFlow = (session, contactId, returnUrl) => {
    const idp = session.identityProvider;
    const external = Boolean(idp?.available);
    return {
      logOff: session.signedIn ? '/Account/Login/LogOff?returnUrl=%2F' : null,
      token: '/_layout/tokenhtml',
      action: external
        ? `/Account/Login/ExternalLogin?returnUrl=${encodeURIComponent(returnUrl)}`
        : `/SignIn?ReturnUrl=${encodeURIComponent(returnUrl)}`,
      fields: external ? { provider: idp.provider.id, login_hint: contactId } : { contactId },
    };
  };
  const sessionPersonaName = async (page, origin, contactId) => {
    const known = personaNames.get(origin)?.get(contactId);
    if (!contactId || known) return known;
    try {
      const response =
        origin === cfg.origin
          ? await mirageGet('/personas', MIRAGE_READ_GUARD_MS)
          : await mirageReply(
              page.context().request.get(origin + '/_sim/api/personas', { timeout: MIRAGE_READ_GUARD_MS }),
            );
      if (!response.ok) return null;
      const report = response.data;
      const person = [...(report.personas ?? []), ...(report.other ?? report.contacts ?? [])].find(
        (person) => person.contactId === contactId,
      );
      return person?.label ?? person?.name;
    } catch {
      // A missing display name must not block the portal's sign-in flow.
      return null;
    }
  };
  // A catalogue scenario can run in a separate local portal. It gets an independent cancellation ID,
  // never the panel's token. A closed tab does not need to be retained for that cleanup.
  const scenarioOrigins = new WeakMap();
  const scenarioScope = crypto.randomUUID();
  /**
   * Sign this page's browser in as a contact (or out, null) through the portal: the page posts
   * the sign-in form, or goes to /Account/Login/LogOff, which ends the session through the
   * provider's end-session. The page then navigates and comes back to the return path.
   */
  const startSessionFlow = async (
    page,
    contactId,
    { origin = cfg.origin, returnPath, deadline = Date.now() + SESSION_REQUEST_GUARD_MS } = {},
  ) => {
    const session = await readSession(page, origin);
    if (!session.supported) return { ok: false, error: 'This Mirage has no browser sessions.' };
    if (session.error) return { ok: false, error: session.error };
    if (!contactId && !session.signedIn) return { ok: true, navigating: false, session };
    const returnUrl =
      returnPath === undefined ? localReturnPath(page, session) : personaStartPath(returnPath, 'returnUrl');
    const flow = contactId
      ? signInFlow(session, contactId, returnUrl)
      : { navigate: `/Account/Login/LogOff?returnUrl=${encodeURIComponent(returnUrl)}` };
    const personaName = await sessionPersonaName(page, origin, contactId);
    // The session and persona reads above can outlast the dev loop: a stopped loop starts no flow in the page.
    if (disposed) return { ok: false, error: 'The dev loop has stopped.' };
    if (Date.now() >= deadline) return { ok: false, error: 'The session request timed out.' };
    if (!runtimePageUsable(page, origin, disposed, adminPage))
      return { ok: false, error: 'The page left the portal origin.' };
    let started;
    // The flow's own loads, from before it starts: the first one back on the return path ends it.
    const landed = watchSessionFlow(page, origin, contactId, personaName ?? contactId, returnUrl);
    try {
      if (origin !== cfg.origin) scenarioOrigins.set(page, origin);
      started = await page.evaluate(runSessionFlow, {
        ...flow,
        origin,
        deadline,
        scope: origin === cfg.origin ? token : scenarioScope,
      });
    } catch (error) {
      started = error.message.split('\n')[0];
    }
    const failure = sessionFlowStartFailure(disposed ? 'The dev loop has stopped.' : started);
    if (failure) {
      landed.cancel();
      return failure;
    }
    const provider = session.identityProvider?.provider;
    const via = sessionFlowMethod(contactId, flow, provider);
    log({
      type: 'signin',
      text: contactId ? `Signing in as ${personaName ?? contactId} through ${via}` : 'Signing out through the portal',
    });
    return { ok: true, navigating: true, via, returnUrl, contactId: contactId ?? null };
  };
  /** Why a sign-in or sign-out did not take, from the session the browser has now. */
  const unfinishedSessionFlow = (contactId, name, session) => {
    if (session?.error) return session.error;
    if (!session?.supported) return 'The browser session could not be verified.';
    if (!contactId) return 'Sign-out did not finish: this browser is still signed in';
    const now = session?.signedIn
      ? 'this browser is signed in as ' + (session.name ?? session.contactId)
      : 'this browser is not signed in';
    return `Sign-in as ${name} did not finish: ${now}`;
  };
  /**
   * Follows a started sign-in or sign-out through its page loads (a provider can add some) and logs how it ended: the
   * session read on the load back at the return path, or after a few loads, says whether it took. Not a deadline:
   * a flow that never loads again logs nothing, and dispose() drops the wait.
   */
  const watchSessionFlow = (page, origin, contactId, name, returnUrl) => {
    let loads = 0,
      stopped = false;
    const back = () =>
      sameOrigin(page.url(), origin) && new URL(page.url()).pathname === new URL(returnUrl, origin).pathname;
    // Keep observing while the provider's session read runs. Only the latest load can finish the flow.
    const check = async () => {
      const load = ++loads;
      const returned = back();
      const session = await readSession(page, origin).catch(() => null);
      if (stopped || disposed || page.isClosed() || load !== loads) return;
      const done =
        session?.supported &&
        !session.error &&
        (contactId ? session.signedIn && session.contactId === contactId : !session.signedIn);
      if (!done && !returned && loads < 4) return;
      cancel();
      if (done) log({ type: 'signin', text: contactId ? `Signed in as ${name}` : 'Signed out' });
      else log({ type: 'signin', failed: true, text: unfinishedSessionFlow(contactId, name, session) });
      scheduleAll();
    };
    const cancel = () => {
      stopped = true;
      stopLoading();
      stopClosing();
    };
    const stopLoading = on(page, 'load', check);
    const stopClosing = on(page, 'close', cancel);
    return { cancel };
  };
  /**
   * The page's next load; cancel() drops it. A Mirage write reloads every portal page through its
   * reload event (or the ready revision when the stream reconnects), so no deadline stands in for
   * it: a deadline that expired while a slow reload was still loading ran the session flow in the
   * document that reload then destroyed.
   */
  const nextLoad = (page) => {
    let listener;
    // Registered with the panel's listeners, so dispose() drops a load that never came.
    const cancel = () => {
      page.off?.('load', listener);
      page.off?.('close', cancel);
      listeners.delete(cancel);
    };
    const promise = new Promise((resolve) => {
      listener = () => {
        cancel();
        resolve();
      };
      page.on?.('load', listener);
      page.on?.('close', cancel);
    });
    listeners.add(cancel);
    if (disposed || page.isClosed()) cancel();
    return { promise, cancel };
  };
  const lineOf = (file, find) => {
    if (typeof find !== 'string' || !find || find.length > 300) return null;
    try {
      if (fs.statSync(file).size > 16 * 1024 * 1024) return null;
      const needle = find.toLowerCase();
      const index = readLocalFileSync(file, { maxBytes: 16 * 1024 * 1024, encoding: 'utf8' })
        .split(/\r?\n/)
        .findIndex((text) => text.toLowerCase().includes(needle));
      return index >= 0 ? index + 1 : null;
    } catch {
      return null;
    }
  };

  const stateFor = (page) => {
    const hits = session.pageHits.get(page) ?? [];
    const fresh = lastChange && Date.now() - lastChange.at < 8000 ? new Set(lastChange.files) : new Set();
    const items = new Map();
    collectPageItems(hits, items, changed, fresh, session, sourceFile, webFileState);
    const shown = new Set([...items.values()].map((i) => i.rel));
    const document = hits.findLast((h) => h.type === 'html' && h.navigation) ?? hits.findLast((h) => h.type === 'html');
    // The top-level document and its frames' documents (E5): each holds blocks of this page.
    const documents = [document, ...hits.filter((h) => h.type === 'html' && h.frame && h !== document)];
    const insync = syncedItems(documents, shown, session.disabled, changed);
    const notApplied = notAppliedItems(documents, shown, session.disabled, changed, cfg.site.scope);
    const pathname = currentPagePath(page);
    const info = pageInfo(pathname);
    const inspection = mirageSummary(page);
    const requests = session.requestSummary ? session.requestSummary(page) : null;
    // Paused sources this page uses (E18): loaded, recognised in its documents or bound to the page. Sources paused
    // for other pages are only counted, so the page's counts and lists agree.
    const pageRels = new Set([
      ...hits.flatMap((hit) => (hit.sources ?? []).map((source) => source.rel)),
      ...matchedSources(documents).map((match) => match.rel),
      ...(requests?.items ?? []).map((item) => item.rel).filter(Boolean),
      ...(info?.sources ?? []).map((source) => source.rel),
    ]);
    const allPaused = pausedItems(session.disabled, indexSources, changed, sourceFile, session);
    const paused = allPaused.filter((item) => pageRels.has(item.rel));
    const listed = [...items.values()];
    return {
      token,
      origin: cfg.origin,
      mirage: cfg.mirage ? inspection : null,
      inspection,
      sourceRevision:
        runtimeByPage.get(page)?.report?.sourceRevision ?? runtimeByPage.get(page)?.summary?.sourceRevision,
      provenanceSlot: session.provenanceSlot ?? null,
      domProvenanceSlot: session.domProvenanceSlot ?? null,
      site: cfg.siteName,
      setupUrl: cfg.setupUrl ?? null,
      env: cfg.envName,
      targets: (
        cfg.devTargets ?? [
          {
            siteName: cfg.siteName,
            envName: cfg.envName,
            origin: cfg.origin,
            startPath: cfg.site.startPath ?? '/',
            caution: cfg.caution,
          },
        ]
      ).map(({ siteName, envName, origin, startPath, caution }) => ({
        siteName,
        envName,
        origin,
        startPath,
        caution: Boolean(caution),
      })),
      caution: Boolean(cfg.caution),
      mirageMode: cfg.mirage === true,
      // Lense in front of this site's own local Mirage: there is no other version for Online to show.
      localSimulation: cfg.mirage !== true && servedByLocalMirage(cfg),
      scope: cfg.site.scope,
      sourceDir: cfg.sourceDir.replaceAll('\\', '/'),
      // What X-ray needs to name an element that loads a file of the portal itself.
      platformRules: PLATFORM_RULES,
      platformCdnOrigin: PLATFORM_CDN_ORIGIN,
      languageCodes: [...(session.model.languageCodes ?? [])],
      online: cfg.mirage ? false : session.bypass,
      live: cfg.mirage ? false : session.liveReload !== false,
      now: Date.now(),
      ui,
      keys: Object.fromEntries(Object.entries(KEYS).map(([k, code]) => [k, keyName(code)])),
      keyCodes: KEYS,
      page: info,
      items: listed,
      insync,
      paused,
      pausedElsewhere: allPaused.length - paused.length,
      notApplied,
      // How many rows each list holds: computed from the lists themselves, so counts and lists cannot disagree.
      counts: {
        items: listed.length,
        edited: listed.filter((item) => item.edited).length,
        differs: listed.filter((item) => item.differs === true || item.isNew).length,
        insync: insync.length,
        paused: paused.length,
        pausedElsewhere: allPaused.length - paused.length,
        notApplied: notApplied.length,
      },
      // Every request of the current document and where it came from (request-classes.mjs RequestLedger.summary).
      requests,
      needsDeploy: cfg.mirage || session.bypass ? [] : session.rewriter.unsupported,
      notes: [
        ...hits.flatMap((h) => h.notes ?? []),
        ...(!cfg.mirage && session.baseline.available === false ? [baselineNote(session.baseline, cfg)] : []),
      ],
      problems: problems.get(page) ?? [],
      activity,
      pending: [...pendingFor(page).files],
      pendingBaseline: !cfg.mirage && pendingFor(page).baseline,
      git: cfg.mirage ? null : gitState(),
      // Files the pages opened show in another version than the comparison baseline holds: the checkout is ahead of
      // the portal or behind it. With the places on this page, and the Git refs whose versions explain the pages.
      // Not in front of a local Mirage (it renders the working copy) and not while overrides are off.
      served:
        servedByLocalMirage(cfg) || session.bypass || !session.served
          ? null
          : servedState(session.served.snapshot(), pathname),
      catalogVersion,
      lastChange: pageChanges.get(page) ?? lastChange,
      stats: {
        // A paused web file is not laid over the site: it is not counted (blocks and patches already leave it out).
        webFiles: [...session.model.webFileByUrl.values()].filter(
          (webFile) => !session.disabled.has(session.rel(webFile.file)),
        ).length,
        blocks: cfg.mirage ? 0 : session.rewriter.activeBlocks,
        patches: cfg.mirage ? 0 : session.rewriter.patches.length,
      },
    };
  };

  const draw = async (page) => {
    if (disposed || page.isClosed() || !sameOrigin(page.url(), cfg.origin) || adminPage(page.url())) return;
    if (drawings.has(page)) {
      dirtyDrawings.add(page);
      return drawings.get(page);
    }
    const drawing = Promise.resolve()
      .then(() => (disposed ? undefined : page.evaluate(drawPanelUi, stateFor(page))))
      .catch(() => {})
      .finally(() => {
        drawings.delete(page);
        if (dirtyDrawings.delete(page)) schedule(page);
      });
    drawings.set(page, drawing);
    await drawing;
  };
  const schedule = (page) => {
    if (
      disposed ||
      !page ||
      page.isClosed() ||
      !sameOrigin(page.url(), cfg.origin) ||
      adminPage(page.url()) ||
      timers.has(page)
    )
      return;
    if (drawings.has(page)) {
      dirtyDrawings.add(page);
      return;
    }
    timers.set(
      page,
      setTimeout(() => {
        timers.delete(page);
        draw(page).catch(() => {});
      }, 250),
    );
  };
  const scheduleAll = () => portalPages().forEach(schedule);

  // ---- what went wrong on a page
  const addProblem = (list, entry) => {
    const same = list.find(
      (p) =>
        p.type === entry.type &&
        p.status === entry.status &&
        p.text === entry.text &&
        p.rel === entry.rel &&
        p.line === entry.line &&
        p.where === entry.where,
    );
    if (same) {
      same.count++;
      same.at = Date.now();
    } else if (list.length < MAX_PROBLEMS) list.push({ count: 1, at: Date.now(), ...entry });
  };
  const problem = (page, entry, lists = problemListsOf(page)) => {
    if (disposed || page.isClosed() || !sameOrigin(page.url(), cfg.origin)) return;
    for (const list of lists) addProblem(list, entry);
    schedule(page);
  };
  /** where in the sources an address + position of the page is */
  const place = (address, line, col) => {
    if (!address) return {};
    const rel = relOfUrl(address);
    let where = address;
    try {
      const u = new URL(address);
      where = (u.origin === cfg.origin ? u.pathname : u.href) + (line ? `:${line}` : '');
    } catch {
      /* not an address: keep as it is */
    }
    return rel ? { rel, line, col, where } : { where };
  };
  const crashedPages = new WeakSet();
  const watch = (page) => {
    const removers = [];
    const listen = (event, handler) => removers.push(on(page, event, handler));
    const apiRoutes = createApiRouteObserver();
    apiRoutesByPage.set(page, apiRoutes);
    // Routes are cleared only when the main frame commits the navigation it requested. A same-document navigation,
    // a download or a 204 keeps them.
    listen('request', (request) => {
      if (request.frame() !== page.mainFrame()) return;
      if (request.isNavigationRequest()) apiRoutes.navigationRequested(request.url());
      else apiRoutes.record(request.url(), page.url());
    });
    listen('framenavigated', (frame) => {
      if (frame === page.mainFrame()) apiRoutes.committed(frame.url());
    });
    // A tab whose renderer ended answers no ask until a new document is committed in it.
    listen('crash', () => crashedPages.add(page));
    listen('framenavigated', (frame) => {
      if (frame === page.mainFrame()) crashedPages.delete(page);
    });
    // A failed same-origin response becomes one Issues row whose detail is its JSON error message and inner message
    // (redacted). The row belongs to the document that received the response.
    const httpProblem = (entry) => {
      const received = problemListsOf(page);
      return (body) => {
        const current = problemListsOf(page);
        const lists = received.filter((list) => current.includes(list));
        if (!lists.length) return;
        const detail = [body?.error?.message, body?.error?.innererror?.message]
          .map((value) => (typeof value === 'object' ? value?.value : value))
          .filter((value) => typeof value === 'string')
          .map((value) => redactText(value, 2000).replace(/(\/[^\s?]+)\?[^\s]+/g, '$1?[redacted]')) // NOSONAR: redactText enforces a 2000-code-unit bound before this expression.
          .join(' · ');
        problem(
          page,
          { type: 'http', status: entry.status, text: `${entry.method} ${entry.path}`, where: detail },
          lists,
        );
      };
    };
    const errors = observeHttpErrors(context, page, { origin: cfg.origin, response: httpProblem });
    errorObservers.add(errors);
    errorsByPage.set(page, errors);
    errors.ready.catch(() => {});
    // Without the DevTools observer (it could not attach or enable in time, as on a loaded CI runner) the row still
    // keeps the message of a small JSON error body of declared size; any other body keeps only the HTTP metadata.
    listen('response', (res) => {
      if (!errors.failed || res.status() < 400 || !sameOrigin(res.url(), cfg.origin)) return;
      const finish = httpProblem({
        status: res.status(),
        method: res.request().method(),
        path: new URL(res.url()).pathname,
      });
      void boundedJsonBody(res).then(finish);
    });
    listen('pageerror', (err) => {
      if (!sameOrigin(page.url(), cfg.origin)) return;
      const at = errorLocation(err);
      problem(page, {
        type: 'error',
        text: (err.message || String(err)).slice(0, MAX_ERROR_TEXT),
        ...(at ? place(at[1], Number(at[2]), Number(at[3])) : place(page.url())),
      });
    });
    listen('console', (msg) => {
      if (!sameOrigin(page.url(), cfg.origin) || msg.type() !== 'error') return;
      const text = msg.text();
      // the browser's own line about a failed request; the request itself is listed
      if (text.startsWith('Failed to load resource')) return;
      const loc = consoleLocation(msg, page.url());
      problem(page, { type: 'console', text: text.slice(0, MAX_ERROR_TEXT), ...place(loc.url, loc.line, loc.column) });
    });
    listen('requestfailed', (req) => {
      const reason = req.failure()?.errorText ?? '';
      // a navigation or reload cancels what was still loading; that is not a failure
      if (/ERR_ABORTED|ERR_CACHE_MISS/.test(reason) || !sameOrigin(req.url(), cfg.origin)) return;
      problem(page, { type: 'failed', text: `${req.method()} ${new URL(req.url()).pathname}`, where: reason });
    });
    // The document this tab showed at its last load, whatever its origin: a return to a portal
    // from another origin is a new document even when the path matches the stored report.
    let seenDocument = null;
    listen('domcontentloaded', () => {
      schedule(page);
      // A tab whose report describes another document (another origin or path after a portal switch,
      // history navigation, a missed hit) is re-inspected.
      const { origin, pathname } = new URL(page.url());
      const documentKey = `${origin}${pathname}`;
      const stored = runtimeByPage.get(page);
      const changed = stored?.origin !== origin || stored?.path !== pathname || seenDocument !== documentKey;
      seenDocument = documentKey;
      if (!adminPage(page.url()) && changed) refreshRuntime(page).catch(() => {});
    });
    listen('load', () => schedule(page));
    listen('close', () => {
      errorObservers.delete(errors);
      void errors.close();
      clearTimeout(timers.get(page));
      timers.delete(page);
      dirtyDrawings.delete(page);
      removers.forEach((remove) => remove());
    });
  };
  context.pages().forEach(watch);
  on(context, 'page', watch);

  on(session, 'hit', (hit) => {
    if (!hit.page) return;
    if (hit.navigation) {
      if (!hit.uncommitted) shownDocuments.delete(hit.page);
      else if (!shownDocuments.has(hit.page))
        shownDocuments.set(hit.page, { problems: problems.get(hit.page) ?? [], pending: pendingFor(hit.page) });
      problems.set(hit.page, []);
      // a page loaded now shows the current sources
      pending.delete(hit.page);
      refreshRuntime(hit.page, typeof hit.url === 'string' ? hit.url : undefined).catch(() => {});
    }
    schedule(hit.page);
  });
  on(session, 'navigation-committed', ({ page }) => shownDocuments.delete(page));
  // A download, a 204 answer or a stopped navigation: the tab still shows its document.
  on(session, 'navigation-cancelled', ({ page }) => {
    const shown = shownDocuments.get(page);
    if (!shown) return;
    shownDocuments.delete(page);
    problems.set(page, shown.problems);
    pending.set(page, shown.pending);
    refreshRuntime(page).catch(() => {});
    schedule(page);
  });
  on(session, 'fault', (err, url) => {
    log({ type: 'fault', text: `overlay could not apply: ${err.message.split('\n')[0]}`, files: [url] });
    scheduleAll();
  });
  // Saved files that cannot be read yet: the pages keep the previous version.
  on(session, 'unread', (err, files) => {
    log({ type: 'fault', text: err.message.split('\n')[0], files: files.map((file) => session.rel(file)) });
    scheduleAll();
  });
  on(session, 'online-state', scheduleAll);
  on(session, 'dialog', ({ page, type, message, disposition }) => {
    if (!page || !sameOrigin(page.url(), cfg.origin)) return;
    log({ type: 'dialog', text: `${type} dialog ${disposition}${message ? ': ' + message : ''}` });
    schedule(page);
  });
  on(session, 'head', scheduleAll);
  on(session, 'solution-edits', scheduleAll);
  // Files the portal serves in another version than the baseline, and what Git says about them (served-version.mjs).
  on(session, 'served', scheduleAll);
  // A local Mirage renders the working copy: there is no other version for a page to show.
  if (session.served) session.served.suppressed = servedByLocalMirage(cfg);
  on(session, 'refreshed', ({ files, how, baselineChanged = false, pageResults }) => {
    sourceInspector.invalidate();
    catalogVersion++;
    changed = session.changedFiles ?? session.baseline.changedFiles();
    pageInfoCache.clear();
    const rels = files.map((f) => session.rel(f));
    lastChange = { at: Date.now(), how, files: rels, baselineChanged };
    const text = refreshedText(baselineChanged, how);
    log({ type: 'change', how, text, files: rels });
    for (const page of portalPages()) {
      const result = pageResults?.get(page);
      const pageHow = result?.how ?? how;
      const pageRels = (result?.files ?? filesForPage(session, files, page.url())).map((file) => session.rel(file));
      pageChanges.set(page, { ...lastChange, how: pageHow, files: pageRels });
      for (const waiting of [pendingFor(page), shownDocuments.get(page)?.pending].filter(Boolean))
        recordPendingRefresh(waiting, pageHow, pageRels, baselineChanged);
      refreshRuntime(page).catch(() => {});
    }
    scheduleAll();
  });

  // ---- what the buttons do
  const saveUi = () => {
    if (!uiFile) return;
    try {
      fs.mkdirSync(path.dirname(uiFile), { recursive: true });
      fs.writeFileSync(uiFile, JSON.stringify(ui, null, 2));
    } catch {
      /* not being able to remember the position is no reason to fail */
    }
  };

  /* NOSONAR */ const compare = async (page, { rel, url }) => {
    const localSource = comparisonLocalSource(rel, { fileOf, indexSources });
    if (localSource.failure) return localSource.failure;
    const { file, src, local } = localSource;
    let before;
    let against;
    let served;
    if (!src && url) {
      const address = onlineComparisonAddress(cfg.origin, url, session.resolver, file, session);
      if (!address) return { ok: false, error: 'this URL does not map to the selected local source' };
      // a web file: against what the environment serves right now, with the sign-in of the browser
      let res;
      try {
        res = await context.request.fetch(address.href, {
          method: 'GET',
          maxRedirects: 0,
          failOnStatusCode: false,
          timeout: 60_000,
        });
        if (res.status() === 404)
          return {
            ok: true,
            against: `${servedWord(cfg)} (not there yet: all of it is new)`,
            ...comparison('', local),
          };
        if (res.status() !== 200)
          return { ok: false, against: cfg.envName, error: `${cfg.envName} answered HTTP ${res.status()} for ${url}` };
        const body = await res.body();
        if (body.length > MAX_DIFF_BYTES)
          return { ok: false, against: cfg.envName, error: 'the file is too large to compare here' };
        before = body.toString('utf8');
        against = servedWord(cfg);
        served = true;
      } catch (err) {
        return { ok: false, against: cfg.envName, error: err.message.split('\n')[0] };
      } finally {
        await res?.dispose?.().catch(() => {});
      }
    } else {
      // an inline script or style: against the block the portal printed into this page
      // a template or snippet is rendered by the portal: the deployed text is what git has
      ({ before, against, served = false } = inlineComparisonBase(page, rel, file, src, session, cfg));
    }
    if (Buffer.byteLength(before) > MAX_DIFF_BYTES || Buffer.byteLength(local) > MAX_DIFF_BYTES)
      return { ok: false, error: 'the file is too large to compare here' };
    const trimmed = src?.mode === 'block' && served ? local.replace(/\r\n?/g, '\n').trim() : local;
    // A served copy may carry a source-map comment the local file has not: that is no difference.
    if (served)
      return {
        ok: true,
        against,
        ...comparison(withoutSourceMapComments(before), withoutSourceMapComments(trimmed)),
      };
    return { ok: true, against, ...comparison(before, trimmed) };
  };

  const catalog = () => {
    const entries = [];
    for (const page of session.model.pages.values()) {
      const rawUrl = session.model.pagePath(page.id);
      let url = null;
      if (rawUrl) url = rawUrl.endsWith('/') ? rawUrl : rawUrl + '/';
      if (url) entries.push({ t: 'page', title: page.name || url, url });
    }
    entries.sort((a, b) => a.url.localeCompare(b.url, 'en'));
    for (const s of session.model.inlineSources)
      entries.push({
        t: s.kind,
        kind: s.kind,
        title:
          s.label ??
          (s.snippetName
            ? `${s.snippetName} · ${/\.([a-z]{2}(?:-[a-z]{2})?)\.contentsnippet/i.exec(s.rel)?.[1] ?? 'default language'}`
            : null),
        rel: s.rel,
        url: s.pageUrl ?? s.usedOn?.[0] ?? null,
      });
    for (const w of session.model.webFileByUrl.values())
      entries.push({
        t: 'web-file',
        kind: 'web-file',
        title: w.url.split('/').pop(),
        rel: session.rel(w.file),
        url: w.url,
      });
    return entries;
  };

  // The source of an element in a closed shadow root of the page: its roots go to the page's registry, which reads their
  // source marks (a declarative shadow root the export writes carries them), then X-ray identifies the element as it
  // identifies any other. Null when the element has no source of its own (script made it) or nothing could be read.
  // `frameId`: the frame whose document holds the roots (null: the page's own document). X-ray runs in the page's
  // document and identifies an element of a same-origin frame as it identifies the page's own.
  const sealedSource = async (page, { cdp, backendNodeId, roots, frameId }) => {
    if (!(await session.admitSealed?.(page, roots, frameId))) return null;
    const resolved = await cdp
      .send('DOM.resolveNode', { backendNodeId, objectGroup: 'paqvilo-sealed' })
      .catch(() => null);
    const objectId = resolved?.object?.objectId;
    if (!objectId) return null;
    try {
      // The node is resolved in its own document's world; X-ray is the page's (`top` cannot be redefined by a page).
      const { result } = await cdp.send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration:
          'function(){const x=globalThis.top.__paqviloXrayUi;return x&&typeof x.identifySealed==="function"?x.identifySealed(this):null}',
        returnByValue: true,
        timeout: 5000,
      });
      return sealedIdentity(result?.value);
    } finally {
      await cdp.send('Runtime.releaseObjectGroup', { objectGroup: 'paqvilo-sealed' }).catch(() => {});
    }
  };
  const launchCatalogueScenario = async (id, page, deadline) => {
    const { data: report } = await mirageGet(ALL_PERSONAS, MIRAGE_READ_GUARD_MS);
    const selected = report?.scenarios?.find((item) => item.id === id);
    if (!selected) return { ok: false, error: 'Catalogue scenario not found.' };
    const result = await mirageWrite('/personas/launch', 'POST', { scenario: selected.id }, { deadline });
    if (!result.ok) return result;
    const opened = result.result,
      destination = new URL(opened.origin);
    if (!isLocalScenarioOrigin(destination))
      return { ok: false, error: 'The scenario returned an invalid local runtime origin.' };
    const returnPath = personaStartPath(opened.path, 'returnUrl');
    if (opened.origin === cfg.origin) return startSessionFlow(page, opened.contactId, { returnPath, deadline });
    // Answer the panel request before navigating away from its document.
    setTimeout(async () => {
      if (!runtimePageUsable(page, cfg.origin, disposed, adminPage)) return;
      try {
        await page.goto(destination.origin + '/', {
          waitUntil: 'domcontentloaded',
          timeout: SESSION_REQUEST_GUARD_MS,
        });
        if (disposed || page.isClosed()) return;
        const started = await startSessionFlow(page, opened.contactId, {
          origin: destination.origin,
          returnPath,
        });
        if (!started.ok) log({ type: 'switch', text: 'Scenario sign-in failed: ' + started.error });
      } catch (error) {
        log({ type: 'switch', text: 'Scenario sign-in failed: ' + error.message.split('\n')[0] });
      }
    }, 100);
    return {
      ok: true,
      navigating: true,
      origin: destination.origin,
      returnUrl: returnPath,
      contactId: opened.contactId,
    };
  };
  const localScenes = () => cfg.mirage === true && isLocalScenarioOrigin(new URL(cfg.origin));
  const scenes = (command, refresh) => {
    if (!localScenes()) return { ok: false, error: 'Scenes run in a local Mirage preview only.' };
    // A progress poll only needs the compact list. A manual refresh or a command verifies the instance again.
    const status = async () => {
      if (command || refresh || !lastMirageStatus) lastMirageStatus = await readMirageStatus();
      return lastMirageStatus;
    };
    return panelScenes(cfg, context.request, status, command, () => disposed);
  };
  const actions = {
    ui: (body) => {
      Object.assign(ui, cleanUi(body));
      saveUi();
      return { ok: true };
    },
    open: async (body, page) => {
      let file, line, col;
      if (body.sourceKey !== undefined) {
        if (!validSelectionRequest(body))
          return {
            ok: false,
            error: 'The selected source is no longer current. Refresh inspection.',
            code: 'SOURCE_SELECTION_STALE',
          };
        if (!(await selectionEvidenceCurrent(page, body)))
          return {
            ok: false,
            error: 'The selected source is no longer current. Refresh inspection.',
            code: 'SOURCE_SELECTION_STALE',
          };
        const runtime = runtimeByPage.get(page);
        const lookup = () =>
          sourceInspector.lookupSource({
            sourceKey: body.sourceKey,
            sourceRevision: body.sourceRevision,
            contentRevision: body.contentRevision,
            region: body.region,
            route: new URL(page.url()).pathname,
            languageId: cfg.mirage ? (runtime?.report?.language?.id ?? null) : null,
            portalProfile: runtime?.report?.portalProfile ?? null,
          });
        let admission;
        try {
          admission = await lookup();
        } catch {
          return {
            ok: false,
            error: 'The local source identity could not be verified. Refresh inspection.',
            code: 'SOURCE_UNAVAILABLE',
          };
        }
        const admitted = admitEditorSource(admission, {
          page,
          runtime,
          profileFilesByPage,
          runtimeFilesByPage,
          annotateRuntime,
          fileOf,
        });
        if (admitted.failure) return admitted.failure;
        file = admitted.file;
        if (!(await selectionEvidenceCurrent(page, body)))
          return {
            ok: false,
            error: 'The selection changed while its source was checked.',
            code: 'SOURCE_SELECTION_STALE',
          };
        // The browser check can wait while a local save changes the physical
        // source or its field location. Re-admit after that last round trip.
        const checked = revalidateEditorSource(admission, file);
        if (checked.failure) return checked.failure;
        line = checked.line;
        col = checked.col;
      } else {
        ({ file, line, col } = openLocalSource(body, page, fileOf, lineOf));
      }
      if (!file) return { ok: false, error: 'this file is not part of the local sources' };
      const error = await open(cfg.editor ?? 'code', file, line, col);
      return editorOpenResult(error, cfg.editor ?? 'code', file, line, col);
    },
    toggle: (body) => {
      if (cfg.mirage)
        return {
          ok: false,
          error: 'Mirage serves source edits directly; source pausing is unavailable in this runtime.',
        };
      if (!fileOf(body.rel)) return { ok: false, error: 'this file is not part of the local sources' };
      if (body.off) session.disabled.add(body.rel);
      else session.disabled.delete(body.rel);
      // nothing on disk changed: rebuild from the cached sources instead of re-reading them all
      session.rewriter.refresh([]);
      log({ type: 'switch', text: body.off ? 'Override paused' : 'Override back on', files: [body.rel] });
      return { ok: true };
    },
    // Compare with the Git ref whose versions the portal serves, as a restart with --baseline would.
    baseline: async (body) => {
      if (typeof session.useBaseline !== 'function')
        return { ok: false, error: 'the baseline of this session cannot be moved' };
      const ref = typeof body?.ref === 'string' ? body.ref.trim() : '';
      if (!ref) return { ok: false, error: 'no Git ref was given' };
      // Only a ref Lense itself found to hold what the pages show can be chosen from the page: the request comes
      // from the portal's origin, and any other baseline is the command line's to set.
      const offered = (session.served?.snapshot().search?.refs ?? []).map((found) => found.ref ?? found.name);
      if (!offered.includes(ref))
        return { ok: false, error: 'this ref is not one the pages opened were found to show' };
      let used;
      try {
        used = await session.useBaseline(ref);
      } catch (error) {
        return { ok: false, error: String(error?.message ?? error).split(/\r?\n/)[0] };
      }
      log({ type: 'switch', text: `Comparing with ${used.spec} ${String(used.commit ?? '').slice(0, 7)}` });
      session.emit('refreshed', { files: [], how: 'none', baselineChanged: true });
      return { ok: true, baseline: used };
    },
    rebaseline: async () => {
      if (typeof session.repinBaseline !== 'function')
        return { ok: false, error: 'the baseline of this session cannot be moved' };
      const head = await session.repinBaseline();
      log({
        type: 'switch',
        text: `Baseline pinned at HEAD ${head.commit.slice(0, 7)}${head.branch ? ' (' + head.branch + ')' : ''}`,
      });
      // other tabs learn about it the way they learn about any baseline change: a banner until reloaded
      session.emit('refreshed', { files: [], how: 'none', baselineChanged: true });
      return { ok: true };
    },
    mode: (body) => {
      if (cfg.mirage) return { ok: false, error: 'Mirage owns this local runtime mode.' };
      if (body.online && servedByLocalMirage(cfg))
        return { ok: false, error: 'A local Mirage serves your sources here: Online would show the same page.' };
      session.bypass = Boolean(body.online);
      log({
        type: 'switch',
        text: session.bypass ? `Overrides off: the site as ${cfg.envName} serves it` : 'Overrides on',
      });
      return { ok: true };
    },
    live: (body) => {
      if (cfg.mirage) return { ok: false, error: 'Mirage owns source reloads in this runtime.' };
      session.liveReload = Boolean(body.on);
      log({ type: 'switch', text: `Live reload ${session.liveReload ? 'on' : 'off'}` });
      return { ok: true };
    },
    scope: (body) => {
      if (!['all', 'changed'].includes(body.scope)) return { ok: false, error: 'scope is all or changed' };
      cfg.site.scope = body.scope;
      session.refresh();
      log({ type: 'switch', text: `Scope: ${body.scope}` });
      return { ok: true };
    },
    clear: (body, page) => {
      if (body.what === 'activity') activity.length = 0;
      else for (const list of problemListsOf(page)) list.length = 0;
      return { ok: true };
    },
    diff: (body, page) => compare(page, body),
    // Inspect below the selection where page code cannot reach (a closed shadow root, a cross-origin frame), read-only
    // through the DevTools protocol (lense/dom-pierce.mjs), with the agent snapshot's redaction.
    pierce: async (body, page) => {
      const point = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100_000;
      if (!point(body.x) || !point(body.y)) return { ok: false, error: 'pierce needs a point in the page' };
      const found = await piercedElementAt({
        context: page.context(),
        page,
        origin: cfg.origin,
        x: body.x,
        y: body.y,
        sealedSource: (target) => sealedSource(page, target),
      });
      if (found.denied) return { ok: false, error: 'The page left the portal origin.' };
      if (found.element) {
        redactSnapshotElement(found.element, page.url());
        for (const step of found.path) {
          step.id = step.id === null ? null : redactText(step.id, 200);
          step.class = step.class === null ? null : redactText(step.class, 200);
        }
      }
      return { ok: true, ...found, page: redactUrl(page.url()) };
    },
    catalog: () => ({ ok: true, entries: catalog() }),
    // ---- Mirage inspection and tweaks (local runtime only)
    /* NOSONAR: single-pass routine, splitting it would change shared state */ inspect: async (body, page) => {
      const progress = { id: ++inspectionSequence, phase: 'Reading source dependencies' };
      inspectionProgress.set(page, progress);
      schedule(page);
      try {
        if (body.refresh === true) sourceInspector.invalidate();
        if (body.refresh === true) await refreshRuntime(page);
        else if (!runtimeByPage.get(page)) await (runtimeJobs.get(page)?.running ?? refreshRuntime(page));
        const runtime = runtimeByPage.get(page);
        if (!runtime?.active)
          return { ok: false, error: runtime?.error ?? 'Source inspection is not available on this page.' };
        if (!runtime.report && !runtime.summary)
          return { ok: false, error: runtime.error ?? 'Source inspection is not available on this page.' };
        if (!runtime.report && runtime.summary) {
          // Loaded once per page version, when the Inspect tab asks for it.
          runtime.loading ??= (async () => {
            const response = await mirageGet(
              `/page-resources?path=${encodeURIComponent(runtime.path)}`,
              30_000,
              page.context().request,
            );
            if (!response.ok) throw new Error(`Page inspection returned HTTP ${response.status}.`);
            const report = response.data;
            if (!validInspectionReport(report) || report.view === 'summary')
              throw new Error('Page inspection returned an invalid full report.');
            const files = annotateRuntime(report, runtime.roots);
            runtime.report = report;
            if (runtimeByPage.get(page) === runtime) runtimeFilesByPage.set(page, files);
          })().finally(() => {
            runtime.loading = null;
          });
          try {
            await runtime.loading;
          } catch (error) {
            return { ok: false, error: error.message.split('\n')[0] };
          }
        }
        if (!isCurrentInspection(page, cfg.origin, runtime, runtimeByPage, disposed, pathOf))
          return {
            ok: false,
            error: 'The page changed during source inspection. Refresh inspection for the current page.',
          };
        progress.phase = 'Matching rendered elements to local sources';
        schedule(page);
        let renderedReadFailed = false;
        const rendered = await page.evaluate(inspectRenderedPage).catch(() => {
          renderedReadFailed = true;
          return { assets: [], controls: [] };
        });
        const merged = apiRoutesByPage.get(page).merge(rendered);
        // The code component resources the page declared, as the session mapped them (lense/pcf-resources.mjs).
        const pcfResources = session.pcfResourcesFor?.(page) ?? [];
        if (pcfResources.length) merged.pcfResources = pcfResources;
        if (!cfg.mirage) {
          const answer = await sourceInspector.inspect(runtime.path, merged);
          runtime.report = answer.report;
          runtime.roots = answer.roots.map(realNative);
        } else {
          // Supplement runtime evidence with source paths without changing its access verdicts.
          runtime.inspectionBase ??= structuredClone(runtime.report);
          runtime.report = structuredClone(runtime.inspectionBase);
          await sourceInspector.enrich(runtime.report, merged).catch((error) => {
            {
              if (runtime.report.unresolved == null) runtime.report.unresolved = [];
              runtime.report.unresolved.push({
                kind: 'source-inspection',
                reason: error.message.split('\n')[0],
              });
            }
          });
          // Additional code roots come only from stat-validated mappings in this
          // task's trusted configuration, never from a runtime's claimed paths.
          const pluginRoots = await sourceInspector.pluginSourceRoots(runtime.path).catch(() => []);
          runtime.roots = [...new Set([...runtime.roots, ...pluginRoots.map(realNative)])];
        }
        if (!isCurrentInspection(page, cfg.origin, runtime, runtimeByPage, disposed, pathOf))
          return {
            ok: false,
            error: 'The page changed during source inspection. Refresh inspection for the current page.',
          };
        // What the inspection could not read: the page itself, or past the bounds of the source search.
        if (runtime.report)
          runtime.report.inputLimits = {
            assetsTruncated: false,
            webFilesTruncated: false,
            roundsTruncated: false,
            ...runtime.report.inputLimits,
            renderedReadFailed,
            // Cross-origin and sandboxed frames the page could not read (browser boundaries).
            inaccessibleFrames: Number.isSafeInteger(rendered.inaccessibleFrames) ? rendered.inaccessibleFrames : 0,
          };
        progress.phase = 'Linking source files';
        schedule(page);
        runtimeFilesByPage.set(page, annotateRuntime(runtime.report, runtime.roots));
        // The flat dependency list repeats the typed groups; it stays indexed here for opening files.
        const { dependencies, ...visible } = runtime.report ?? {};
        return {
          ok: true,
          version: runtime.version,
          loadingId: progress.id,
          report: runtime.report ? visible : null,
          status: publicStatus(runtime.status),
          error: runtime.error,
        };
      } finally {
        if (inspectionProgress.get(page) === progress) inspectionProgress.delete(page);
        schedule(page);
      }
    },
    tweaks: async (body, page) => {
      if (!cfg.mirage) return { ok: false, error: 'Tweaks change the local Mirage runtime only.' };
      // The panel's "Show all groups": without it a startup profile's personaGroups shorten the list.
      const personasRoute = body?.allPersonaGroups === true ? ALL_PERSONAS : '/personas';
      // The Mirage tab needs current content policy and the tables from the page inspection only.
      const runtimeOnly = body?.runtimeOnly === true;
      const [status, personasResponse, session, preview] = await Promise.all(
        runtimeOnly
          ? [readMirageStatus()]
          : [readMirageStatus(), mirageGet(personasRoute, MIRAGE_READ_GUARD_MS), readSession(page), readPreview(page)],
      ).catch(() => []);
      if (!status || (!runtimeOnly && status.presets !== undefined && !Array.isArray(status.presets)))
        return { ok: false, error: 'The Mirage status endpoint is unavailable.' };
      lastMirageStatus = status;
      const tables = runtimeByPage.get(page)?.summary?.tables;
      const details = { ok: true, tables: Array.isArray(tables) ? tables : [], status: publicStatus(status) };
      if (runtimeOnly) return details;
      const personas = personasResponse.data;
      const report = personas?.enabled
        ? { groups: personas.groups ?? [], personas: personas.personas ?? [], other: personas.other ?? [] }
        : { groups: [], personas: [], other: personas?.other ?? personas?.contacts ?? personas?.personas ?? [] };
      const entries = indexPersonaCatalog(report);
      const publicPersonas = entries.map(({ persona }) => {
        const visible = Object.fromEntries(
          [
            'contactId',
            'name',
            'roles',
            'active',
            'key',
            'label',
            'summary',
            'description',
            'order',
            'group',
            'subgroup',
            'tags',
            'default',
            'context',
            'source',
            'startPath',
          ]
            .filter((key) => Object.hasOwn(persona, key))
            .map((key) => [key, persona[key]]),
        );
        if (persona.account) visible.account = { id: persona.account.id ?? null, name: persona.account.name ?? null };
        return visible;
      });
      personaNames.set(
        cfg.origin,
        new Map(publicPersonas.map((person) => [person.contactId, person.label ?? person.name])),
      );
      return {
        ...details,
        revision: status.revision ?? null,
        // This browser's session; `identity` is the Mirage default (the sign-in page persona).
        session,
        preview,
        identity: personas?.identity ?? status.identity ?? null,
        personas: publicPersonas,
        personaCatalog: {
          scope: personas?.scope,
          groups: report.groups,
          ...(personas?.groupFilter?.hidden ? { groupFilter: personas.groupFilter } : {}),
          contexts: (personas?.contexts ?? []).map(({ id, label }) => ({ id, label })),
          transliterations: PERSONA_TRANSLITERATIONS,
        },
        personaIndex: entries.map((entry) => ({
          key: entry.key,
          text: entry.text,
          roles: [...entry.roles],
          tags: [...entry.tags],
          accounts: [...entry.accounts],
          group: entry.group,
          subgroup: entry.subgroup,
        })),
        personasAvailable: Boolean(personas),
        permissionMode: status.permissionMode ?? personas?.permissionMode ?? null,
        permissionSource: status.permissionSource ?? personas?.permissionSource ?? null,
        ...panelPresets(status, cfg),
        sceneCount: localScenes() && Number.isSafeInteger(status.sceneCount) ? status.sceneCount : 0,
        scenarios: [
          ...(personas?.scenarios ?? []).map(({ id, label, description, persona, startPath, context, preset }) => ({
            id: '@catalogue/' + id,
            catalogueId: id,
            name: label,
            description,
            persona,
            startPath,
            context,
            preset,
            catalogue: true,
          })),
          ...(Array.isArray(status.scenarios)
            ? status.scenarios.map(({ id, name, description }) => ({ id, name, description }))
            : []),
        ],
        activeScenario: status.activeScenario ?? null,
      };
    },
    persona: async (body) => {
      if (!cfg.mirage) return { ok: false, error: 'Personas belong to the local Mirage runtime.' };
      if (body.contactId !== null && (typeof body.contactId !== 'string' || !body.contactId))
        return { ok: false, error: 'choose a persona or anonymous' };
      const result = await mirageWrite('/personas/select', 'POST', { contactId: body.contactId });
      if (result.ok)
        afterTweak(`Persona: ${result.result?.identity?.name ?? (body.contactId ? body.contactId : 'Anonymous')}`);
      return result.ok ? { ok: true, identity: result.result?.identity ?? null } : result;
    },
    signin: async (body, page, deadline) => {
      if (!cfg.mirage) return { ok: false, error: 'Sign-in sessions belong to the local Mirage runtime.' };
      if (typeof body.contactId !== 'string' || !body.contactId)
        return { ok: false, error: 'choose a persona to sign in as' };
      return startSessionFlow(page, body.contactId, { deadline });
    },
    signout: async (body, page, deadline) => {
      if (!cfg.mirage) return { ok: false, error: 'Sign-in sessions belong to the local Mirage runtime.' };
      return startSessionFlow(page, null, { deadline });
    },
    // The classic publishing preview cookie of this page's browser: the Mirage refuses a contact without the right.
    preview: async (body, page) => {
      if (!cfg.mirage) return { ok: false, error: 'Publishing preview belongs to the local Mirage runtime.' };
      if (typeof body.enabled !== 'boolean') return { ok: false, error: 'publishing preview is on or off' };
      const result = await mirageWrite(
        '/session/preview',
        'POST',
        { enabled: body.enabled },
        { request: page.context().request },
      );
      if (result.ok) log({ type: 'switch', text: `Publishing preview: ${body.enabled ? 'on' : 'off'}` });
      return result.ok ? { ok: true, enabled: result.result?.enabled === true } : result;
    },
    permissions: async (body) => {
      if (!cfg.mirage) return { ok: false, error: 'Permission enforcement belongs to the local Mirage runtime.' };
      if (!['enforce', 'permissive'].includes(body.mode))
        return { ok: false, error: 'permission mode is enforce or permissive' };
      const result = await mirageWrite('/config', 'PATCH', { permissionMode: body.mode });
      if (result.ok) afterTweak(`Table permissions: ${body.mode}`);
      return result.ok ? { ok: true } : result;
    },
    scenes: (body) => scenes(null, body.refresh === true),
    scene: (body) => scenes(body),
    preset: async (body) => {
      if (cfg.mirage !== true || !isLocalScenarioOrigin(new URL(cfg.origin)))
        return { ok: false, error: 'Presets change the local Mirage runtime only.' };
      const result = await applyPanelPreset(body, cfg, readMirageStatus, context.request);
      if (result.ok) afterTweak(`Preset applied: ${body.id}`);
      return result.ok ? { ok: true } : result;
    },
    scenario: async (body, page, deadline) => {
      if (!cfg.mirage) return { ok: false, error: 'Scenarios change the local Mirage runtime only.' };
      if (typeof body.id !== 'string' || !/^[\w.-]+$/.test(body.id)) return { ok: false, error: 'choose a scenario' };
      if (body.catalogue === true) return launchCatalogueScenario(body.id, page, deadline);
      const status = lastMirageStatus ?? (await readMirageStatus());
      const scenario = (Array.isArray(status?.scenarios) ? status.scenarios : []).find((item) => item.id === body.id);
      // A scenario persona (null = anonymous) also applies to this browser, through the portal's
      // sign-in or sign-out. The scenario is applied first (its preset can create the persona);
      // the sign-in runs once the page has taken the Mirage's reload, so the two navigations
      // never race.
      const session = scenario?.persona !== undefined ? await readSession(page) : null;
      if (session?.error) return { ok: false, error: session.error };
      const contactId = scenario?.persona?.contactId ?? null;
      const change = Boolean(session?.supported) && (session.signedIn ? session.contactId : null) !== contactId;
      const reloaded = change ? nextLoad(page) : null;
      let result;
      try {
        result = await mirageWrite(`/scenarios/${encodeURIComponent(body.id)}/apply`, 'POST', {}, { deadline });
      } finally {
        if (!result?.ok) reloaded?.cancel();
      }
      if (!result.ok) return result;
      afterTweak(`Scenario applied: ${body.id}`);
      if (!change) return { ok: true };
      // The panel has accepted this scenario. The new document gets its own sign-in budget after the reload.
      void reloaded.promise
        .then(() => (disposed || page.isClosed() ? null : startSessionFlow(page, contactId)))
        .catch((error) => ({ ok: false, error: String(error?.message ?? error).split('\n')[0] }))
        .then((started) => {
          if (!started || started.ok || disposed || page.isClosed()) return;
          log({
            type: 'signin',
            failed: true,
            text: `Scenario applied, but this browser's session did not change: ${started.error}`,
          });
          scheduleAll();
        });
      return { ok: true, navigating: true, contactId };
    },
  };

  const api = async (route, name) => {
    const request = route.request();
    const json = (status, body) =>
      route
        .fulfill({
          status,
          headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
          body: JSON.stringify(body),
        })
        .catch(() => {});
    if (
      request.method() !== 'POST' ||
      request.headers()['x-paqvilo-token'] !== token ||
      !Object.hasOwn(actions, name)
    ) {
      return json(403, { ok: false, error: 'not allowed' });
    }
    let page = null;
    try {
      page = request.frame().page();
    } catch {
      /* no page */
    }
    if (!page || !sameOrigin(page.url(), cfg.origin)) return json(403, { ok: false, error: 'not allowed' });
    let result;
    try {
      const raw = await request.postData();
      if (raw && Buffer.byteLength(raw) > MAX_API_BYTES) return json(413, { ok: false, error: 'request too large' });
      const body = raw ? JSON.parse(raw.toString()) : {};
      const requested = Number(request.headers()['x-paqvilo-deadline']);
      const limit = Date.now() + SESSION_REQUEST_GUARD_MS;
      const deadline = Number.isSafeInteger(requested) ? Math.min(requested, limit) : limit;
      if (Date.now() >= deadline) return json(200, { ok: false, error: 'The panel request timed out.' });
      result = await actions[name](body && typeof body === 'object' ? body : {}, page, deadline);
    } catch (err) {
      result = { ok: false, error: err.message.split('\n')[0] };
    }
    await json(200, result);
    // every tab shows the new state, not only the one that asked
    if (!['ui', 'diff', 'catalog', 'inspect', 'tweaks', 'scenes', 'open', 'pierce'].includes(name)) scheduleAll();
  };

  session.api = api;
  let disposal;
  const dispose = () => {
    if (disposal) return disposal;
    disposed = true;
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    for (const remove of listeners) remove();
    if (session.api === api) session.api = null;
    if (session.sourceInspector === sourceInspector) session.sourceInspector = null;
    // Resolves once every tab confirmed the removal or closed; rejects naming the tabs that did neither.
    disposal = Promise.all([
      Promise.all(
        context
          .pages()
          .filter(
            (page) =>
              !page.isClosed() &&
              !adminPage(page.url()) &&
              (sameOrigin(page.url(), cfg.origin) || sameOrigin(page.url(), scenarioOrigins.get(page))),
          )
          .map(removeFrom),
      ),
      Promise.allSettled([...errorObservers].map((observer) => observer.close())),
    ]).then(([outcomes]) => {
      const unconfirmed = outcomes.filter(Boolean);
      if (unconfirmed.length)
        throw new Error(
          `The development panel could not be confirmed removed from ${unconfirmed.length} tab(s): ${unconfirmed.join('; ')}`,
        );
    });
    return disposal;
  };
  // Removes the panel from the tab's current document. Settles with null once removed or the tab closed, otherwise
  // with the reason. The queued cleanup also retires this token, so a late draw cannot recreate the panel after a
  // paused debugger resumes; the guard ends a wait on such a tab, which never answers. A crashed tab emits `crash`, not
  // `close`, and is reported with the reason its ask failed, at once: also when it had crashed before this removal.
  const removeFrom = async (page) => {
    let timer, onClose, onCrash, next;
    const ended = new Promise((resolve) => {
      onClose = () => resolve(null);
      onCrash = () => resolve('the tab crashed');
      page.once('close', onClose);
      page.once('crash', onCrash);
      timer = setTimeout(resolve, PANEL_REMOVAL_HANG_MS, `a tab did not answer within ${PANEL_REMOVAL_HANG_MS} ms`);
    });
    // Documents committed in the tab while it is asked; each one replaces the document an ask was sent to.
    let commits = 0;
    const committed = (frame) => {
      if (frame !== page.mainFrame()) return;
      commits++;
      next?.resolve(true);
    };
    page.on('framenavigated', committed);
    const ask = () => {
      const own = sameOrigin(page.url(), cfg.origin);
      if (!own && !sameOrigin(page.url(), scenarioOrigins.get(page))) return Promise.resolve(null);
      return page.evaluate(removePanelUi, { token: own ? token : scenarioScope }).then(
        () => null,
        (error) => (page.isClosed() ? null : { failed: String(error?.message ?? error).split('\n')[0] }),
      );
    };
    try {
      for (;;) {
        const seen = commits;
        const outcome = await Promise.race([ask(), ended]);
        if (!outcome?.failed) return outcome;
        // A failed ask is asked again in the document that replaced the one asked. Its commit may be reported after
        // the failure, so without one yet the next commit is awaited; the guard or a closed tab ends that wait.
        if (commits === seen) {
          // A tab that had crashed before it was asked reports no crash now, and no document replaces the one asked.
          if (crashedPages.has(page)) return outcome.failed;
          next = Promise.withResolvers();
          const renewed = await Promise.race([next.promise, ended]);
          next = null;
          if (renewed !== true) return renewed === null ? null : outcome.failed;
        }
      }
    } finally {
      clearTimeout(timer);
      page.off('close', onClose);
      page.off('crash', onCrash);
      page.off('framenavigated', committed);
    }
  };
  return {
    keys: Object.fromEntries(Object.entries(KEYS).map(([k, code]) => [k, keyName(code)])),
    get hidden() {
      return ui.hidden === true;
    },
    get ready() {
      return Promise.all([...errorObservers].map((observer) => observer.ready.catch(() => {})));
    },
    readyFor: (page) => errorsByPage.get(page)?.ready.catch(() => {}),
    /**
     * How much of the page is identified: every element asked what a selection is asked (X-ray's own answer), after
     * the page's inspection report is loaded. Tags and counts only.
     */
    coverageFor: async (page, { limit, samples } = {}) => {
      const inspected = await actions.inspect({}, page).catch((error) => ({ ok: false, error: error.message }));
      const coverage = await page.evaluate(
        ({ report, version, options }) => {
          const xray = globalThis.__paqviloXrayUi ?? document.getElementById('paqvilo-xray')?.__px;
          if (typeof xray?.coverage !== 'function') return null;
          if (report) xray.setReport?.(report, version);
          return xray.coverage(options);
        },
        {
          report: inspected.ok ? inspected.report : null,
          version: inspected.ok ? inspected.version : undefined,
          options: { limit, samples },
        },
      );
      if (!coverage)
        return { available: false, reason: 'The page has no Lense panel yet: load it in the dev browser first.' };
      return {
        available: true,
        ...coverage,
        ...(inspected.ok ? {} : { inspection: { ok: false, error: String(inspected.error ?? '').split('\n')[0] } }),
      };
    },
    stateFor,
    draw,
    dispose,
  };
}
