import * as kit from './ui-kit.mjs';
import { renderDashboard, renderNodeDetail, PRODUCT_OF } from './dashboard-map.mjs';
import * as icons from './dashboard-icons.mjs';
import { HELP } from './help-content.mjs';
import * as quickUi from './quick.mjs';

const $ = (selector) => document.querySelector(selector);
const esc = kit.escapeHtml;
let state,
  layer = 'shared',
  yamlLayer = null,
  pending = false,
  pendingFocus,
  firstRender = true;
// Same-origin runtime facts and the live dashboard feed; both degrade to configuration-only views.
let runtimeInfo = {},
  dashboard = null,
  dashboardError = '',
  previousActivity,
  nodeId = null;
const activityHistory = []; // earlier live activity snapshots, oldest first (sparklines)
const rendered = new WeakMap();
const requirementCheck = {
  request: /** @type {AbortController | null} */ (null),
  query: '',
  strict: false,
  error: '',
  report: null,
};
const pagers = {},
  uiOpen = new Map(),
  specs = new Map();
let newRows = 0,
  nextSection = null;
// Two views of one page: Quick setup (plain-language steps to set up and run) and All settings (every key, by stage).
// A link to a section of All settings opens it; otherwise the last choice of this browser, Quick setup by default.
const ALL_SECTIONS = new Set([
  'overview',
  'system',
  'runtime-configuration',
  'portals',
  'packs',
  'environments',
  'personas',
  'providers',
  'identity',
  'settings',
  'advanced',
  'guidance',
]);
const storedView = () => {
  try {
    return localStorage.getItem('paqvilo-setup-view');
  } catch {
    return null;
  }
};
const fragmentId = (hash = location.hash) => {
  try {
    return decodeURIComponent(hash.slice(1));
  } catch {
    return '';
  }
};
const isAllSection = (id) => [...ALL_SECTIONS].some((section) => id === section || id.startsWith(section + '-'));
let view = isAllSection(fragmentId()) || storedView() === 'all' ? 'all' : 'quick';
// Quick setup state: found exports, running previews and the last preview operation, the step being changed.
let quick = null,
  discoveryError = '',
  preview = null,
  quickEditing = null,
  quickSite = null,
  restartHint = false,
  previewError = '',
  quickMapOpen = false,
  savedAt = 0;
const quickTarget = () => (state ? quickUi.targetOf(state, quickSite ?? state.settings?.defaultSite) : null);
const quickSession = () => {
  const target = quickTarget();
  const sessions = (preview?.sessions ?? []).filter((item) => !item.profileMismatch);
  const matches = sessions.filter((item) => item.site === target?.id);
  if (matches.length) return matches.length === 1 ? matches[0] : null;
  return target?.project && !target.id && sessions.length === 1 ? sessions[0] : null;
};
const extraAttributes = (extra, hint) => {
  let attributes = '';
  if (extra.id) {
    attributes += ' id="' + esc(extra.id) + '"';
    if (hint) attributes += ' aria-describedby="' + esc(extra.id) + '-help"';
  }
  if (extra.placeholder !== undefined && extra.placeholder !== null && extra.placeholder !== '')
    attributes += ' placeholder="' + esc(extra.placeholder) + '"';
  if (extra.list) attributes += ' list="' + esc(extra.list) + '"';
  return attributes;
};
// Optional reference tips sit alongside descriptive guidance. Input instructions stay visible below the control.
const tip = (text, label, id) =>
  text ? kit.info({ id: id ? String(id) + '-help' : undefined, label: `About ${label}`, text }) : '';
const fieldHint = (text, id) => {
  const attribute = id ? ` id="${esc(id)}-help"` : '';
  return text ? `<small class="field-hint"${attribute}>${esc(text)}</small>` : '';
};
const field = (label, name, value, hint = '', type = 'text', extra = {}) =>
  `<div><label${extra.id ? ' for="' + esc(extra.id) + '"' : ''}>${esc(label)}<input name="${esc(name)}" type="${type}" value="${esc(value)}"${extraAttributes(extra, hint)}></label>${fieldHint(hint, extra.id)}</div>`;
const area = (label, name, value, hint, id, className = '') => {
  const description = hint ? ` aria-describedby="${esc(id)}-help"` : '';
  return `<div><label for="${esc(id)}">${esc(label)}<textarea id="${esc(id)}" name="${esc(name)}"${description}${className ? ' class="' + className + '"' : ''} spellcheck="false">${esc(value)}</textarea></label>${fieldHint(hint, id)}</div>`;
};
const check = (label, name, checked, id, hint = '') =>
  `<div><label class="checkbox-line" for="${esc(id)}"><input id="${esc(id)}" name="${esc(name)}" type="checkbox" ${checked ? 'checked' : ''}${hint ? ' aria-describedby="' + esc(id) + '-help"' : ''}>${esc(label)}</label>${tip(hint, label, id)}</div>`;
// One option builder: [value, text] pairs; the selected option compares as text.
const optionList = (pairs, chosen) =>
  pairs
    .map(
      ([value, text]) =>
        `<option value="${esc(value)}" ${String(value) === String(chosen ?? '') ? 'selected' : ''}>${esc(text)}</option>`,
    )
    .join('');
const choice = (label, name, values, chosen, id = '', hint = '') =>
  `<div><label${id ? ' for="' + esc(id) + '"' : ''}>${esc(label)}<select${id ? ' id="' + esc(id) + '"' : ''} name="${esc(name)}"${hint && id ? ' aria-describedby="' + esc(id) + '-help"' : ''}>${optionList(values, chosen)}</select></label>${fieldHint(hint, id)}</div>`;
const slug = (text) => String(text ?? '').replace(/[^a-zA-Z0-9-]+/g, '-');
const lines = (text) =>
  String(text ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
const identifier = (text) =>
  /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(text) && !/^(?:constructor|prototype|__proto__)$/i.test(text);
const helpText = (key) => HELP[key]?.intro ?? '';
const catalogueDoc = (key) => state.settingsCatalogue?.find((item) => item.key === key)?.doc ?? '';
const fileName = (file) =>
  String(file ?? '')
    .split(/[\\/]/)
    .pop();
const adminUrl = () => {
  const administration = state.runtime?.links?.administration;
  if (administration !== null && administration !== undefined) return administration;
  if (state.runtime?.portalUrl && state.runtime.liveProxy) return new URL('/_sim/', state.runtime.portalUrl).href;
  if (!state.runtime && quickSession()?.ready)
    return quickSession().adminUrl ?? new URL('/_sim/', quickSession().url).href;
  return '/_sim/';
};
// Setup and /_sim/ share an origin only when Mirage mounts this page itself (no separate portal URL, relative administration link).
const liveRuntime = () =>
  Boolean(state?.runtime?.product === 'Mirage' && !state.runtime.portalUrl && String(adminUrl()).startsWith('/'));
// Where the running preview's live views are read: /_sim/api on the same origin, else the setup server's read-only relay
// (`mirage dev` serves setup on its own port); null without a running Mirage preview.
// A preview found by Quick setup (no preview started this page) is read through the relay by its site.
const liveBase = () => {
  if (liveRuntime()) return '/_sim/api';
  if (state?.runtime?.liveProxy || quickSession()?.ready) return '/_setup/api/runtime';
  return null;
};
const liveQuery = (query = new URLSearchParams()) => {
  if (!liveRuntime() && !state?.runtime?.liveProxy && quickSession()?.site) {
    const session = quickSession();
    query.set('site', session.site);
    if (session.sourceProfile) query.set('pid', session.pid);
  }
  return query.size ? `?${query}` : '';
};
// A different profile can be ready for the same site before the next status poll.
function previewKey() {
  const session = quickSession();
  if (!session?.ready || state?.runtime) return null;
  return JSON.stringify([session.pid, session.url, session.site, session.sourceProfile, session.env]);
}
const stillCurrent = (base, query, key) => base === liveBase() && query === liveQuery() && key === previewKey();
// A data module registered by its path alone uses the id it declares; "id | path" names the id it must declare.
const packText = (list) =>
  (list ?? [])
    .map((item) => {
      if (typeof item === 'string') return item;
      if (item.id) return String(item.id) + ' | ' + String(item.module);
      return item.module;
    })
    .join('\n');
function packLines(text) {
  /* NOSONAR: mixed return values are part of the contract */ const packs = lines(text).map((line) => {
    if (!line.includes('|')) return line;
    const [id, ...parts] = line.split('|'),
      module = parts.join('|').trim();
    if (!identifier(id.trim()) || !module)
      throw new Error('Write each sample data module as its file path, or as id | file path.');
    return { id: id.trim(), module };
  });
  const ids = packs.filter((item) => typeof item === 'object').map((item) => item.id);
  if (new Set(ids).size !== ids.length) throw new Error('Each sample data module id may be used once.');
  return packs;
}
/** Push a set/delete edit when the next value differs from the previous one (undefined deletes). */
const update = (edits, path, next, previous) => {
  if (JSON.stringify(next ?? null) !== JSON.stringify(previous ?? null))
    edits.push(next === undefined ? { op: 'delete', path } : { op: 'set', path, value: next });
};
const number = (text, label) => {
  if (text === '') return undefined;
  const value = Number(text);
  if (!Number.isFinite(value)) throw new Error(`${label} must be a number.`);
  return value;
};
/** The (i) guidance of a section: its own intro plus the shared help entries (docs/setup.md stages) named by `keys`. */
function sectionHelp(title, intro, ...keys) {
  const entries = keys.map((key) => HELP[`setup.${key}`]).filter(Boolean);
  return kit.info({
    label: `About ${title}`,
    text: [intro, ...entries.map((entry) => entry.intro)].filter(Boolean).join(' '),
    steps: entries.flatMap((entry) => entry.steps ?? []),
    docs: [...new Set(entries.map((entry) => entry.doc).filter(Boolean))].map((doc) => kit.docLink(doc, state.docs)),
  });
}
const note = (text, label = 'More information') => kit.info({ label, text });
const SIMULATION_LEVELS = {
  'local-state': 'Older behaviour: a separate local state file',
  'dry-run': 'Keep changes only while it runs (dry run)',
  simulation: 'Save records to declared data files',
  deep: 'Save data and table changes (advanced)',
};
const LEVEL_HELP = `A dry run resets edits on restart. Local state keeps them in a separate file. ${quickUi.DATA_FILE_RULE} Table and column changes in advanced mode also require a declared schemaPath. Restart the preview to apply this setting.`;
// What a target runs, in words: "Power Pages website, Model-driven apps".
const partsName = (siteId) => {
  const parts = quickUi.targetOf(state, siteId)?.parts ?? {};
  return (
    Object.entries(quickUi.PARTS)
      .filter(([key]) => parts[key])
      .map(([, item]) => item.title)
      .join(', ') || 'Nothing chosen'
  );
};
const optionText = (name, value) => {
  if (name === 'runtime-kind') return runtimeName(value);
  if (name === 'simulation-level') return SIMULATION_LEVELS[value] ?? value;
  return value;
};
const source = (site) => {
  let formatText;
  if (site.sourceStatus.format)
    formatText =
      'Website export found (' + esc(site.sourceStatus.layout?.dialect ?? site.sourceStatus.format) + ' format)';
  else if (site.sourceStatus.exists) formatText = 'This folder holds no website export';
  else formatText = 'Website export folder not found';
  const pathText = esc(site.sourceStatus.path || 'No source selected');
  let gitText = '';
  if (site.sourceStatus.git) {
    gitText = 'Git branch ' + esc(site.sourceStatus.git.branch) + ', commit ' + esc(site.sourceStatus.git.commit);
    if (site.sourceStatus.git.changed) gitText += ' · uncommitted changes in this folder';
  }
  if (site.sourceStatus.gitState === 'timeout') gitText += ' · Git status unavailable (timeout)';
  else if (site.sourceStatus.gitState === 'unavailable') gitText += ' · Git status unavailable';
  else if (!site.sourceStatus.git) gitText += 'No committed Git checkout';
  return `<div class="notice"><strong>${formatText}</strong><p class="code-text source-path">${pathText}</p><span class="ui-badge ui-tone-neutral">${gitText}</span></div>`;
};
function notice(message, error = false) {
  const node = $('#notice');
  node.hidden = false;
  node.className = `activity-feedback ${error ? 'error' : 'done'}`;
  node.setAttribute('role', error ? 'alert' : 'status');
  node.textContent = message;
  // A confirmation fades after a few seconds; errors stay until the next action.
  clearTimeout(notice.timer);
  if (!error && /^(Saved|Nothing|Preview|Created|Done)/.test(message))
    notice.timer = setTimeout(() => {
      if (node.textContent === message) node.hidden = true;
    }, 5000);
}
function beginOperation(message) {
  pending = true;
  pendingFocus = document.activeElement;
  const controls = [
    ...document.querySelectorAll('#content input, #content select, #content textarea, #content button, #refresh'),
  ].map((node) => [node, node.disabled]);
  for (const [node] of controls) node.disabled = true;
  $('#content').setAttribute('aria-busy', 'true');
  if (message) {
    notice(message);
    $('#notice').className = 'activity-feedback pending';
  }
  return () => {
    pending = false;
    pendingFocus = undefined;
    $('#content').removeAttribute('aria-busy');
    for (const [node, disabled] of controls) if (node.isConnected) node.disabled = disabled;
  };
}
// A repaint (a save, a poll, the preview starting) never moves the page: what the reader looks at stays where it was.
// The anchor is the element with an id at 40% of the window height (left edge of the content), measured after `paint`
// has also restored open sections, so nothing above it changes height afterwards.
function keepPlace(paint) {
  const content = $('#content').getBoundingClientRect(),
    probe = document
      .elementFromPoint(content.left + 24, Math.round(window.innerHeight * 0.4))
      ?.closest('#content [id]');
  const anchor =
      probe && probe.id !== 'content'
        ? probe
        : [...document.querySelectorAll('#content > [id]')].find((node) => node.getBoundingClientRect().bottom > 80),
    id = anchor?.id,
    top = anchor?.getBoundingClientRect().top;
  paint();
  const again = id && document.getElementById(id);
  if (again) window.scrollBy(0, again.getBoundingClientRect().top - top);
}
// While a pointer or a held Space presses, polls leave the page alone, so the click lands on the control that was
// pressed. Repaints that cannot wait for a later poll run through whenReleased. Every way a press can end without its
// release reaching the page (a native dialog, another window, a hidden tab) clears all presses, so a load or save
// waiting for the release always goes on.
const presses = new Map(),
  afterPress = [];
let pressing = false;
function press(kind, down) {
  if (down) presses.set(kind, Symbol(kind));
  else presses.delete(kind);
  pressing = presses.size > 0;
  if (!pressing) for (const run of afterPress.splice(0)) run();
}
const whenReleased = (run) => (pressing ? afterPress.push(run) : run());
// For an async step about to repaint: resolves at once, or when the press that is under way ends.
const released = () => new Promise((resolve) => whenReleased(resolve));
// Let this press's click run first. A newer press can start before this release runs.
function releaseAfterClick(kind) {
  const releasedPress = presses.get(kind);
  setTimeout(() => {
    if (presses.get(kind) === releasedPress) press(kind, false);
  });
}
document.addEventListener('pointerdown', () => press('pointer', true), true);
for (const type of ['pointerup', 'pointercancel'])
  document.addEventListener(type, () => releaseAfterClick('pointer'), true);
// A press can end without pointerup: a context menu opens, the window loses focus, or the button was released elsewhere.
document.addEventListener('contextmenu', () => press('pointer', false), true);
document.addEventListener(
  'pointermove',
  (event) => {
    if (event.buttons === 0 && presses.has('pointer')) press('pointer', false);
  },
  true,
);
function releaseAll() {
  presses.clear();
  press('pointer', false);
}
window.addEventListener('blur', releaseAll);
document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && releaseAll());
// Space activates a button on keyup, so holding it presses that button. Enter clicks on keydown: nothing to keep.
const pressKey = (event) => event.key === ' ' && event.target.closest?.('button, input[type=submit]');
document.addEventListener('keydown', (event) => pressKey(event) && press('key', true), true);
document.addEventListener('keyup', (event) => event.key === ' ' && releaseAfterClick('key'), true);
// The page's own questions: the release of a key or button held when the dialog opens goes to the dialog.
function ask(question) {
  releaseAll();
  return confirm(question);
}
const draftForms = (root = $('#content')) => [...root.querySelectorAll('form.is-changed')];
const hasDraft = () => Boolean($('#content form.is-changed'));
const formKey = (form) => JSON.stringify([form.dataset.form, form.dataset.site, form.dataset.key, form.dataset.spec]);
// The server revision protects a request, but another form can advance it while this one is dirty.
// Compare the two *saved* versions, including rows the user has removed from the draft.
const savedForms = new WeakMap();
function rememberSavedForms(root) {
  for (const form of root.querySelectorAll('form[data-form]:not([data-form=yaml])')) {
    const target = specs.get(form.dataset.spec)?.target;
    const environments =
      form.dataset.form === 'environments'
        ? state.sites.find((site) => site.id === form.dataset.site)?.environments
        : undefined;
    const fields = [...form.querySelectorAll('input[name], select[name], textarea[name]')].map((input) => [
      input.name,
      input.value,
      input.checked,
      input.readOnly,
    ]);
    savedForms.set(form, JSON.stringify([target?.layer ?? layer, target?.file, target?.path, environments, fields]));
  }
}
const draftWarning =
  'These settings changed while you were editing. Copy your edits, then load the saved values and reapply your changes. Other drafts will stay open.';
function checkDraft(draft, replacement) {
  const warning = draft.querySelector('[data-draft-warning]');
  if (savedForms.get(draft) === savedForms.get(replacement)) return warning?.remove();
  if (!warning)
    draft.insertAdjacentHTML(
      'beforeend',
      `<div data-draft-warning role="status">${kit.notice(draftWarning, 'warn')}<button type="button" class="button" data-reload-draft>Load saved values</button></div>`,
    );
}
function reloadDraft(form) {
  const key = formKey(form);
  form.classList.remove('is-changed');
  renderPreservingContext();
  const fresh = [...document.querySelectorAll('#content form')].find((node) => formKey(node) === key);
  fresh?.querySelector('input:enabled:not([type=hidden]), select:enabled, textarea:enabled')?.focus();
  notice('Loaded the saved values for this form.');
}
function allowDiscard(question) {
  if (hasDraft() && !ask(question)) return false;
  for (const form of draftForms()) form.classList.remove('is-changed');
  return true;
}
const collectDrafts = (root) =>
  new Map(draftForms(root).map((form) => [formKey(form), { form, list: form.closest('[data-list]')?.dataset.list }]));
// A filtered or paged-out setting stays in its list so it still participates in discard confirmation.
// Keep the input itself, including its default value, until the row is shown again.
function keepFilteredSettings(drafts) {
  const hidden = new Map();
  for (const { form, list } of drafts.values()) {
    if (!list) continue;
    if (!hidden.has(list)) hidden.set(list, []);
    hidden.get(list).push(form);
  }
  for (const [list, forms] of hidden) {
    const host = document.querySelector(`[data-list="${CSS.escape(list)}"]`);
    if (!host) continue;
    const holder = document.createElement('div');
    holder.hidden = true;
    holder.append(...forms);
    host.append(holder);
    const labels = forms.map(({ dataset }) => dataset.key + (dataset.site ? ' · ' + dataset.site : ''));
    const note = document.createElement('p');
    note.className = 'muted small';
    note.setAttribute('role', 'status');
    note.textContent = `Unsaved changes to ${labels.join(', ')}. Change pages or clear the filter to see them.`;
    host.querySelector('.ui-table-tools')?.after(note);
  }
}
// A runtime change can hide a whole section. Keep those inputs in the discard/restore lifecycle.
function keepUnavailableDrafts(drafts) {
  const forms = [...drafts.values()].map(({ form }) => form).filter((form) => !form.isConnected);
  if (!forms.length) return;
  const labels = forms.map(({ dataset }) => [dataset.key || dataset.form, dataset.site].filter(Boolean).join(' · '));
  const note = document.createElement('div');
  note.setAttribute('role', 'status');
  note.innerHTML = kit.notice(
    `Unsaved changes to ${labels.join(', ')} are still here. Restore the previous project settings or runtime type to review and save them.`,
    'warn',
  );
  const holder = document.createElement('div');
  holder.hidden = true;
  holder.dataset.unavailableDrafts = '';
  holder.append(...forms);
  $('#content').prepend(note, holder);
}
function restoreDrafts(root, drafts) {
  if (!drafts.size) return;
  for (const replacement of root.querySelectorAll('form')) {
    const key = formKey(replacement);
    const draft = drafts.get(key)?.form;
    if (draft) {
      checkDraft(draft, replacement);
      replacement.replaceWith(draft);
      drafts.delete(key);
      for (const policy of draft.querySelectorAll('[data-env-policy]')) policy.textContent = customerDataPolicy();
    }
  }
  keepFilteredSettings(drafts);
  keepUnavailableDrafts(drafts);
}
function renderPreservingContext() {
  // Sections the user saw keep their open state; sections that appear for the first time take their default.
  const sections = [...document.querySelectorAll('#content details[data-section-key]')];
  const seen = new Set(sections.map((node) => node.dataset.sectionKey)),
    open = new Set(sections.filter((node) => node.open).map((node) => node.dataset.sectionKey));
  const focused = pendingFocus ?? document.activeElement,
    form = focused?.closest('form');
  const drafts = collectDrafts($('#content'));
  const focus = form
    ? {
        key: formKey(form),
        name: focused.name,
        submit: focused.type === 'submit',
      }
    : null;
  const focusId = focused?.id;
  const previousNext = nextSection;
  keepPlace(() => {
    render();
    restoreDrafts($('#content'), drafts);
    for (const node of document.querySelectorAll('#content details[data-section-key]'))
      if (seen.has(node.dataset.sectionKey)) node.open = open.has(node.dataset.sectionKey);
    // When a save moves the next step to another stage, that stage opens.
    if (nextSection && nextSection !== previousNext) document.getElementById(nextSection)?.setAttribute('open', '');
  });
  if (focused?.isConnected) focused.focus?.({ preventScroll: true });
  else if (focusId && document.getElementById(focusId)) document.getElementById(focusId).focus({ preventScroll: true });
  else if (focus) {
    const replacement = [...document.querySelectorAll('#content form')].find((node) => formKey(node) === focus.key);
    const control = focus.submit
      ? replacement?.querySelector('button[type=submit]')
      : [...(replacement?.elements ?? [])].find((node) => node.name === focus.name);
    control?.focus({ preventScroll: true });
  }
}
async function request(url, options = {}) {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), 120_000);
  try {
    const signal = options.signal ? AbortSignal.any([options.signal, deadline.signal]) : deadline.signal;
    const response = await fetch(url, { ...options, signal });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error?.message ?? 'Setup request failed.');
    return data;
  } catch (error) {
    if (deadline.signal.aborted)
      throw new Error(
        options.method && options.method !== 'GET'
          ? 'The configuration request timed out. Its result may be unknown; refresh and check the configuration before retrying.'
          : 'Loading configuration timed out. Try Refresh to reconnect.',
        { cause: error },
      );
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
async function load() {
  if (pending) return;
  const finish = beginOperation(!firstRender && 'Refreshing project configuration…');
  if (firstRender) $('#content').innerHTML = '<div class="loading" role="status">Loading project configuration…</div>';
  try {
    // A successful load needs no banner: the status strip shows the result; errors and saves still report in #notice.
    const loaded = await Promise.all([request('/_setup/api/status'), discoverQuick()]);
    // The default project can change while both its old and new previews keep running.
    const previous = previewKey();
    [state, [quick, discoveryError]] = loaded;
    resetIfPreviewChanged(previous);
    await refreshPreview();
    for (const form of draftForms()) form.classList.remove('is-changed');
    // Links and summaries stay usable while loading; one being pressed keeps its click.
    await released();
    renderPreservingContext();
    $('#notice').hidden = true;
    if (firstRender) {
      firstRender = false;
      if (location.hash) reveal(fragmentId(), true);
    }
  } catch (error) {
    const message = error instanceof TypeError ? 'Setup could not connect to the local service.' : error.message;
    if (firstRender)
      $('#content').innerHTML =
        `<section class="panel" aria-labelledby="setup-load-error"><h2 id="setup-load-error">Could not load project setup</h2><p role="alert">${esc(message)}</p><button type="button" class="button primary" data-retry-setup>Retry</button></section>`;
    else notice(message, true);
  } finally {
    finish();
  }
  void pollDashboard();
}
// Refresh status rereads the running preview. A failed read keeps its startup settings read-only.
let runtimeRead;
const readRuntime = (url, signal = AbortSignal.timeout(5000)) =>
  fetch(url, { headers: { accept: 'application/json' }, signal })
    .then((response) => (response.ok ? response.json() : null))
    .catch(() => null);
async function loadRuntimeInfo() {
  runtimeRead?.abort();
  const base = liveBase();
  if (!base) {
    runtimeRead = null;
    runtimeInfo = {};
    return;
  }
  const query = liveQuery();
  const key = previewKey();
  // Returning to a project can give an older, unanswered request the very same URL and preview key.
  const read = (runtimeRead = new AbortController());
  const signal = AbortSignal.any([read.signal, AbortSignal.timeout(5000)]);
  const [status, packs] = await Promise.all([
    readRuntime(`${base}/status${query}`, signal),
    readRuntime(`${base}/packs${query}`, signal),
  ]);
  if (read.signal.aborted) return;
  runtimeRead = null;
  if (stillCurrent(base, query, key)) runtimeInfo = { status, packs };
}
// An edit of a part with a YAML anchor also changes what uses that anchor.
function sharedNotice(names = []) {
  if (!names.length) return '';
  const rest = names.length > 5 ? ` and ${names.length - 5} more` : '';
  return ` These settings changed too, because the file shares them through a YAML anchor: ${names.slice(0, 5).join(', ')}${rest}.`;
}
// The save notice follows the restart comparison: required, already matching, or unknown.
function savedNotice(runtime) {
  // A preview this page found running (started here or from a terminal) needs a restart to use the save.
  if (!runtime && quickSession()?.ready) return 'Saved. Restart the preview under Start & check to use it.';
  if (!runtime) return 'Saved. Your next preview will use these settings.';
  if (!runtime.restartCommand) return 'Saved. Restart with your original command to keep its launch options.';
  if (runtime.restartRequired === true)
    return `Saved. Restart the preview to apply configuration changes: ${runtime.restartCommand}`;
  if (runtime.restartRequired === false) return 'Saved. The running preview already matches this configuration.';
  return `Saved. The configuration could not be compared with the running preview (${runtime.restartReason}); restart it to be sure: ${runtime.restartCommand}`;
}
// The server validates these settings. Its field paths identify the input even in a repeated or collapsed row.
function rejectedSetting(form, message) {
  if (form?.dataset.form === 'services') {
    const service = /\blocalServices\.([\w-]+)\.(\w+)/.exec(message);
    if (!service) return;
    const row = [...form.querySelectorAll('[data-service]')].find(
      (node) => node.querySelector('[name=svc-id]').value.trim() === service[1],
    );
    return row?.querySelector(service[2] === 'probe' ? '[name=svc-probe]' : '[name=svc-address]');
  }
  if (form?.dataset.form !== 'files') return;
  const app = /\bcodeApps\[(\d+)\]\.(?:devServer\.)?(\w+)/.exec(message);
  if (!app) return;
  const fields = {
    name: 'name',
    dir: 'dir',
    config: 'config',
    localAppUrl: 'url',
    command: 'command',
    env: 'env',
    cwd: 'cwd',
    timeoutMs: 'timeout',
  };
  if (Object.hasOwn(fields, app[2]))
    return form.querySelectorAll('[data-code-app]')[Number(app[1])]?.querySelector(`[name=code-${fields[app[2]]}]`);
}
function previewSelection() {
  if (state.runtime || !preview?.sessions?.length) return null;
  const id = quickTarget()?.id;
  const site = state.sites.find((item) => item.id === id);
  const choice = site?.sourceChoices?.rows.find((row) => row.active);
  return JSON.stringify([id, choice?.environment, choice?.current, choice?.error]);
}
// Refresh and a saved source change both need a fresh discovery before the caller repaints.
async function refreshPreview() {
  previewRead?.abort();
  previewRead = null;
  await pollPreview(true);
  liveChanged();
  await loadRuntimeInfo();
}
async function refreshSavedPreview(previous, sourceChoice) {
  if (state.runtime || (!sourceChoice && previous === previewSelection())) return;
  previewActionVersion++;
  preview = { ...preview, sessions: [] };
  resetRuntimeReadings();
  await refreshPreview();
}
/** Saves through the validated configuration API; true when the save succeeded. */
async function save(payload, form) {
  if (pending) return false;
  const { revision, csrf, settings } = state,
    previous = previewSelection(),
    saveLayer = layer;
  const finish = beginOperation('Validating and saving configuration…');
  let rejected;
  try {
    // Add project needs a port before it can build the edit. Keep that lookup inside the same submission.
    const edit = typeof payload === 'function' ? await payload() : payload;
    state = await request('/_setup/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Paqvilo-Setup-CSRF': csrf },
      body: JSON.stringify({ layer: saveLayer, ...edit, revision }),
    });
    form?.classList.remove('is-changed');
    savedAt = Date.now();
    await refreshSavedPreview(previous, edit.sourceChoice);
    if ((state.settings?.resolvedSourceRoot ?? state.directory) !== (settings?.resolvedSourceRoot ?? state.directory))
      await loadQuick();
    if (!state.runtime && quickSession()?.ready) restartHint = true;
    await released();
    renderPreservingContext();
    notice((view === 'quick' ? 'Saved.' : savedNotice(state.runtime)) + sharedNotice(state.sharedChanges));
    return true;
  } catch (error) {
    rejected = rejectedSetting(form, error.message) ?? pendingFocus;
    notice(error.message, true);
    return false;
  } finally {
    finish();
    if (rejected?.isConnected && document.activeElement === document.body) focusField(rejected);
  }
}
// Opening a link inside the page: the target opens, scrolls to the top, briefly lights up and names itself in the breadcrumb,
// so it is clear where the link landed.
function reveal(id, scroll = false, moveFocus = false) {
  const target = id && document.getElementById(id);
  if (!target) return;
  for (let node = target.closest('details'); node; node = node.parentElement?.closest('details')) node.open = true;
  if (!scroll) return;
  if (moveFocus) {
    const focus = target.querySelector(':scope > summary') ?? target;
    if (!focus.matches('summary, input, select, textarea, button, a[href]')) focus.tabIndex = -1;
    focus.focus({ preventScroll: true });
  }
  target.scrollIntoView({ block: 'start' });
  const section = target.closest('details.stage, section.panel');
  const title = section?.querySelector('h2')?.textContent.trim();
  if (title && view === 'all')
    $('#breadcrumb').textContent =
      target === section
        ? title
        : `${title} › ${target.querySelector('h2, h3, legend, summary')?.textContent.trim() || 'section'}`;
  for (const node of document.querySelectorAll('.is-target')) node.classList.remove('is-target');
  target.offsetWidth; // NOSONAR: expression forces layout on purpose
  target.classList.add('is-target');
}
const operation = (path, value) => ({ op: 'set', path, value });
const runtimeName = (kind) =>
  ({
    'power-pages': 'Power Pages + model-driven apps',
    'model-driven': 'Model-driven apps',
    'dataverse-api': 'Dataverse API only',
  })[kind] ?? kind;
const APP_HELP = 'Which of your model-driven apps opens first at /main.aspx. Leave it on the first app if unsure.';
function runtimeEditor(settings, site) {
  const runtime = settings.runtime ?? { kind: 'power-pages' },
    simulation = settings.simulation,
    key = site ? slug(site.id) : 'project';
  const parts = quickUi.targetOf(state, site?.id)?.parts ?? {};
  // Catalogue sites show effective values; keys that only defaults.mirage sets are named, so a site value is a deliberate override.
  const inherited = (name) =>
    site?.inherited?.[name]
      ? `<p class="muted small">Inherited from defaults.mirage; saving a different value sets this target's own ${esc(name)}.</p>`
      : '';
  const apps = runtimeApps(),
    chosen = runtime.defaultApp ?? '';
  const appOptions = [
    ['', 'The first app'],
    ...apps.map(([id, name]) => [id, name || id]),
    ...(chosen && !apps.some(([id]) => id === chosen) ? [[chosen, chosen]] : []),
  ];
  const appField = apps.length
    ? choice('Model-driven app that opens first', 'defaultApp', appOptions, chosen, `runtime-${key}-app`, APP_HELP)
    : field(
        'Model-driven app that opens first (optional)',
        'defaultApp',
        chosen,
        `${APP_HELP} Once the preview runs, this becomes a list of your apps; until then leave it empty.`,
        'text',
        { id: `runtime-${key}-app` },
      );
  // A project file with no website yet takes its first export here, when the website is ticked.
  let portalSource = '';
  if (state.kind === 'project' && !state.sites.length) {
    const visibility = parts.website ? '' : 'hidden';
    portalSource = `<div class="inline-fields" data-portal-source ${visibility}>${field('Website name', 'portal-id', 'portal', 'A short name for the website in this project file: letters, numbers and hyphens.')}${withPick(field('Website export folder', 'portal-path', '', 'The folder your website was downloaded into, relative to this project file.', 'text', { id: 'runtime-' + key + '-portal-path' }), 'website', 'runtime-' + key + '-portal-path')}${quickUi.dataModelField(esc, 'runtime-' + key + '-model')}</div>`;
  }
  return `<form class="form-grid" data-form="runtime" id="runtime-${key}" ${site ? 'data-site="' + esc(site.id) + '"' : ''}>${quickUi.partsFieldset(esc, parts)}${inherited('runtime')}${portalSource}
    <div class="inline-fields">${site ? field('Local port', 'port', site.mirage.port ?? '', PORT_HELP, 'number', { id: 'runtime-' + key + '-port' }) : ''}<div data-api-port ${parts.api ? '' : 'hidden'}>${field('Web API port', 'api-port', settings.dataverse?.port ?? 0, 'Scripts and tests call the Web API at http://127.0.0.1:<port>/api/data/v9.2/. Keep a fixed number so the address never changes; 0 picks a free port at every start.', 'number', { id: 'runtime-' + key + '-api-port' })}</div><div data-app-choice ${parts.modelDriven ? '' : 'hidden'}>${appField}</div></div>
    <div class="inline-fields">${choice(
      'When you add or change records',
      'simulation-level',
      ['dry-run', 'simulation', 'deep', 'local-state'].map((value) => [value, optionText('simulation-level', value)]),
      simulation?.level ?? 'local-state',
      `runtime-${key}-level`,
      LEVEL_HELP,
    )}</div>${inherited('simulation')}
    ${check('Run your own scripts and controls inside model-driven apps', 'trusted-extensions', settings.modelDriven?.trustedExtensions === true, `runtime-${key}-trusted`, "Form scripts, command buttons and code components (PCF) from your Solutions run in the local apps with the test user's permissions. Turn this on only for code from your own project. Applies when the preview restarts.")}
    <div class="toolbar"><button type="submit" class="button primary">Save runtime configuration</button><span class="muted">Applies when the preview restarts.</span></div></form>`;
}
const withPick = (html, kind, into) => `<div class="pick-field">${html}${pickButton(kind, into)}</div>`;
const PORT_HELP =
  'The preview opens at http://127.0.0.1:<port>. Everything you run shares this address: the website at /, model-driven apps at /main.aspx, canvas apps at /_apps/canvas/ and the simulator at /_sim/. Only the Web API has a port of its own. Keep a fixed number (8787 is usual) so the address stays the same; 0 picks a free port at every start.';
const PACK_HELP =
  'Files of your project that fill tables with example records (pack.mjs): one file path per line. Only add files you trust: their code runs when the preview starts.';
// A Choose folder… button that writes the picked folder into a field, or adds it as a line of a list.
const pickButton = (kind, into) =>
  `<button type="button" class="button small" data-pick-folder="${esc(kind)}" data-pick-into="${esc(into)}">${kind === 'solution' ? 'Add a Solution folder…' : 'Choose folder…'}</button>`;
const LOCAL_URL = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i;
const customerDataPolicy = () =>
  state.settings.includeCaution
    ? 'Project settings include marked environments when targeting all environments.'
    : 'Commands targeting all environments skip marked environments unless you select one explicitly.';
function envRow(id = '', settings = {}, siteId = '') {
  const key = `env-${slug(siteId)}-${++newRows}`;
  return `<div class="environment-editor"><div class="inline-fields">${field('Environment name', 'env-id', id, 'A short name, such as dev or test.', 'text', { id: key + '-name' })}${field('Website address', 'env-url', settings.url ?? '', 'Enter the website origin, such as https://contoso.powerappsportals.com. Omit the path and sign-in details.', 'text', { id: key + '-url' })}</div>${LOCAL_URL.test(settings.url ?? '') ? '<p class="muted small">This address points to a local preview. Lense can show your files there too.</p>' : ''}<div class="row"><label class="checkbox-line"><input name="env-caution" type="checkbox" ${settings.caution ? 'checked' : ''}><span>Holds real customer data. <span data-env-policy>${customerDataPolicy()}</span></span></label><button class="button" type="button" data-remove-env>Remove</button></div>
     <details class="disclosure" ${id && siteId ? 'data-section-key="env-' + esc(siteId) + '-' + esc(id) + '"' : ''}><summary>Advanced: compared version, scope and first page</summary><div class="inline-fields">${field('Baseline', 'env-baseline', settings.baseline ?? '', 'Optional Git ref to compare in changed-only mode.', 'text', { id: key + '-baseline' })}${field('Start page', 'env-start', settings.startPath ?? '', 'Optional path of the first page to open, such as /contact.', 'text', { id: key + '-start' })}</div>${choice(
       'Source scope',
       'env-scope',
       [
         ['', 'Site default'],
         ['all', 'all'],
         ['changed', 'changed'],
       ],
       settings.scope ?? '',
       key + '-scope',
     )}</details></div>`;
}
// A list of folders, one per line, with its Choose folder… button.
const folderList = (label, name, values, help, id, kind) =>
  withPick(area(label, name, (values ?? []).join('\n'), help, id), kind, id);
// A deployment profile file as the form shows it: a path, and what it is relative to (the website export, the export root
// or the settings folder). A list of files (several deployment settings files) is edited in the Settings file.
const PROFILE_SECTIONS = [
  [
    'pages',
    'Website changes file',
    'A .deployment.yml file of your website export (deployment-profiles folder): changes to website records for this environment.',
  ],
  [
    'environmentVariables',
    'Environment variable values file',
    'A deployment settings .json file (pac solution create-settings) with EnvironmentVariables: their values for this environment.',
  ],
  [
    'connectionReferences',
    'Connection references file',
    'A deployment settings .json file with ConnectionReferences (often the same file as above).',
  ],
];
// Choose file… writes the path and its starting folder for you; the note only says how the path is read.
const BASES = {
  '': 'path from the settings folder',
  source: 'path from the website export folder',
  sourceRoot: 'path from the export root',
};
const profileValue = (value) => {
  if (typeof value === 'string') return ['', value];
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    if (value.source !== undefined) return ['source', value.source];
    if (value.sourceRoot !== undefined) return ['sourceRoot', value.sourceRoot];
  }
  return ['', ''];
};
function profileHint(items, used) {
  const missing = items.filter((item) => !used.has(item.name));
  if (!missing.length) return '';
  return `<p class="quick-hint">Found in your website export: ${missing.map((item) => '<code>' + esc(item.file) + '</code>').join(', ')}. <button type="button" class="button small" data-add-found-profiles="${esc(JSON.stringify(missing))}">Add them</button></p>`;
}
function refreshProfileHint(form) {
  const holder = form.querySelector('[data-profile-offer]');
  if (!holder) return;
  const used = new Set(
    [...form.querySelectorAll('[name=profile-id],[name=profile-keep]')].map((input) => input.value.trim()),
  );
  holder.innerHTML = profileHint(JSON.parse(holder.dataset.profileOffer), used);
}
// Why the form shows a profile without fields: what it holds is written in the Settings file only.
function profileInFileOnly(sources) {
  if (sources.extends) return `extends ${sources.extends}`;
  return Object.values(sources).some(Array.isArray) ? 'uses a list of files' : '';
}
function profileRow(key, id = '', sources = {}, isDefault = false) {
  const row = 'profile-' + key + '-' + ++newRows;
  const radio = `<label class="checkbox-line"><input type="radio" name="profile-default" value="${esc(id)}" ${isDefault ? 'checked' : ''} data-profile-default>Use by default</label>`;
  const inFileOnly = profileInFileOnly(sources);
  if (inFileOnly)
    return `<div class="profile-editor" data-profile-locked="${esc(id)}"><p><strong>${esc(id)}</strong> <span class="muted small">${esc(inFileOnly)}; change it in the Settings file.</span></p><input type="hidden" name="profile-keep" value="${esc(id)}">${radio}</div>`;
  return (
    `<div class="profile-editor"><div class="inline-fields">${field('Profile name', 'profile-id', id, 'A short name, for example dev or test.', 'text', { id: row + '-id' })}<div>${radio}</div><div class="row"><button class="button" type="button" data-remove-profile>Remove</button></div></div>` +
    `<div class="inline-fields">${PROFILE_SECTIONS.map(([section, label, help]) => {
      const [base, value] = profileValue(sources[section]);
      return `<div class="pick-field">${field(label, 'profile-' + section, value, help + ' Use Choose file…: it writes the path, and the folder the path starts from, for you.', 'text', { id: row + '-' + section })}<input type="hidden" name="profile-${section}-base" value="${esc(base)}"><span class="muted small" data-profile-base>${esc(value ? BASES[base] : '')}</span><button type="button" class="button small" data-pick-file="${section === 'pages' ? 'profile' : 'settings'}" data-pick-into="${row}-${section}">Choose file…</button></div>`;
    }).join('')}</div></div>`
  );
}
function codeAppRow(app = {}, index = '') {
  const id = `code-app-${++newRows}`,
    dev = app.devServer ?? {};
  return `<div class="profile-editor" data-code-app data-index="${esc(index)}"><div class="inline-fields">${field('App name', 'code-name', app.name ?? '', 'Used in the local app URL.', 'text', { id: id + '-name' })}${field('App folder', 'code-dir', app.dir ?? '', 'Relative to the project file.', 'text', { id: id + '-dir' })}${field('Config file', 'code-config', app.config ?? '', 'Relative to the app folder; blank uses power.config.json.', 'text', { id: id + '-config' })}${field('Local app URL', 'code-url', app.localAppUrl ?? '', 'Optional loopback URL.', 'text', { id: id + '-url' })}</div><details><summary>Optional local dev server</summary>${area('Command argv (JSON array)', 'code-command', dev.command ? JSON.stringify(dev.command) : '', 'Explicit command and arguments; no shell.', id + '-command')}<div class="inline-fields">${field('Working folder', 'code-cwd', dev.cwd ?? '', 'Relative to the app folder.', 'text', { id: id + '-cwd' })}${field('Startup timeout (ms)', 'code-timeout', dev.timeoutMs ?? '', '1000 to 300000 milliseconds.', 'number', { id: id + '-timeout' })}</div>${area('Environment (JSON object)', 'code-env', dev.env ? JSON.stringify(dev.env) : '', 'Environment names and string values.', id + '-env')}</details><button type="button" class="button" data-remove-code-app>Remove app</button></div>`;
}
function codeAppDevServer(row, previous) {
  const value = (name) => row.querySelector(`[name="${name}"]`).value.trim(),
    command = value('code-command'),
    env = value('code-env'),
    cwd = value('code-cwd'),
    timeout = value('code-timeout');
  if (!command && !env && !cwd && !timeout) return undefined;
  const { parsedCommand, parsedEnv } = parseDevServerJson(row, command, env);
  if (timeout && (!/^\d+$/.test(timeout) || Number(timeout) < 1000 || Number(timeout) > 300000))
    invalidField(row.querySelector('[name=code-timeout]'), 'Dev server timeout must be 1000 to 300000 ms.');
  const devServer = { ...previous.devServer, command: parsedCommand };
  if (cwd) devServer.cwd = cwd;
  else delete devServer.cwd;
  if (env) devServer.env = parsedEnv;
  else delete devServer.env;
  if (timeout) devServer.timeoutMs = Number(timeout);
  else delete devServer.timeoutMs;
  return devServer;
}
function parseDevServerValue(input, text, label) {
  try {
    return JSON.parse(text);
  } catch {
    invalidField(input, `Dev server ${label} must be valid JSON.`);
  }
}
function parseDevServerJson(row, command, env) {
  const commandInput = row.querySelector('[name=code-command]'),
    envInput = row.querySelector('[name=code-env]');
  const parsedCommand = parseDevServerValue(commandInput, command, 'command');
  if (
    !Array.isArray(parsedCommand) ||
    !parsedCommand.length ||
    typeof parsedCommand[0] !== 'string' ||
    !parsedCommand[0].trim() ||
    parsedCommand.some((v) => typeof v !== 'string' || v.includes('\0'))
  )
    invalidField(commandInput, 'Dev server command must be a nonempty JSON array of strings.');
  const parsedEnv = env ? parseDevServerValue(envInput, env, 'environment') : undefined;
  if (
    env &&
    (!parsedEnv ||
      typeof parsedEnv !== 'object' ||
      Array.isArray(parsedEnv) ||
      Object.values(parsedEnv).some((v) => typeof v !== 'string'))
  )
    invalidField(envInput, 'Dev server environment must be a JSON object of strings.');
  return { parsedCommand, parsedEnv };
}
function codeAppFromRow(row, originals) {
  const value = (name) => row.querySelector(`[name="${name}"]`).value.trim(),
    previous = row.dataset.index === '' ? {} : (originals[Number(row.dataset.index)] ?? {}),
    app = { ...previous, name: value('code-name'), dir: value('code-dir') };
  for (const [key, name] of [
    ['config', 'code-config'],
    ['localAppUrl', 'code-url'],
  ]) {
    if (value(name)) app[key] = value(name);
    else delete app[key];
  }
  const devServer = codeAppDevServer(row, previous);
  if (devServer) app.devServer = devServer;
  else delete app.devServer;
  return app;
}
function codeAppsOf(form, originals) {
  return [...form.querySelectorAll('[data-code-app]')].map((row) => codeAppFromRow(row, originals));
}
// In a standalone project the runtime resolves paths and omits some settings. Edit and diff the authored values.
const fileSettings = (site) => (state.kind === 'project' ? state.layers.shared.values : site.mirage) ?? {};
function siteEditor(site) {
  const project = state.kind === 'project',
    key = slug(site.id),
    mirage = fileSettings(site);
  const found = quick?.candidates ?? { canvas: [], codeApps: [] };
  const portal = !site.runtime?.kind || site.runtime.kind === 'power-pages';
  // Canvas app folders found here and not used yet; one a Solution already packs is offered unticked, with that Solution named.
  const canvas = mirage.canvas?.sources ?? [];
  const canvasOffer = (found.canvas ?? []).filter(
    (item) => !canvas.some((value) => quickUi.normalPath(value) === quickUi.normalPath(item.value)),
  );
  const profiles = Object.entries(mirage.deploymentProfiles?.profiles ?? {}),
    current = mirage.deploymentProfiles?.default ?? null;
  const portalFound = (quick?.candidates?.portals ?? []).find(
    (item) => quickUi.normalPath(item.value) === quickUi.normalPath(site.source),
  );
  const profileOffer = portalFound?.profiles ?? [];
  const portalField = () => {
    if (!portal) return '';
    let sourceHelp;
    if (project) sourceHelp = 'The folder your website was downloaded into, relative to this project file.';
    else
      sourceHelp =
        'The folder your website was downloaded into from Power Pages, relative to the export root (the project folder unless Project settings says otherwise).';
    return (
      withPick(
        field('Website export folder', 'source', site.source, sourceHelp, 'text', { id: 'files-' + key + '-source' }),
        'website',
        'files-' + key + '-source',
      ) +
      quickUi.dataModelField(esc, 'files-' + key + '-model', { current: site.dataModel, layer }) +
      quickUi.siteFactsNote(esc, site)
    );
  };
  return (
    `<form class="form-grid" data-form="files" data-site="${esc(site.id)}" id="files-${key}">` +
    portalField() +
    (project
      ? folderList(
          'Solution folders',
          'runtime-solutions',
          (state.settings.solutions ?? []).map((item) => item.path),
          'Your exported and unpacked Solutions (pac solution unpack): one folder per line, relative to this project file. Your tables, forms, views, apps and flows come from here.',
          `files-${key}-solutions`,
          'solution',
        )
      : folderList(
          'Solution folders',
          'solutions',
          site.mirage.solutionRoots ?? state.settings.solutionRoots ?? [],
          'Your exported and unpacked Solutions (pac solution unpack): one folder per line, relative to the export root. Your tables, forms, views, apps and flows come from here.',
          `files-${key}-solutions`,
          'solution',
        )) +
    folderList(
      'Canvas app folders (optional)',
      'canvas-sources',
      canvas,
      'Canvas apps outside your Solutions: a folder with Src/*.pa.yaml (or an .msapp file) per line, relative to the settings folder. Apps inside your Solutions need nothing here.',
      `files-${key}-canvas`,
      'canvas',
    ) +
    (canvasOffer.length
      ? `<fieldset class="quick-group"><legend>Canvas app folders found</legend>${canvasOffer.map((item) => '<label class="checkbox-line"><input type="checkbox" name="canvas-found" value="' + esc(item.value) + '" ' + (item.inSolution ? '' : 'checked') + '><code>' + esc(item.path) + '</code>' + (item.inSolution ? ' <span class="muted small">Solution ' + esc(item.inSolution) + ' already contains this app; add it only to run this folder copy too.</span>' : '') + '</label>').join('')}</fieldset>`
      : '') +
    folderList(
      'Model-driven script folders (optional)',
      'client-sources',
      mirage.modelDriven?.clientSources ?? [],
      'Leave blank to find scripts and controls in your Solutions. These folders replace automatic discovery across all Solutions. Include every client source you need, one folder per line, relative to the settings folder.',
      `files-${key}-client`,
      'folder',
    ) +
    `<div class="title-row"><h3>Deployment profiles (optional)</h3>${note('A deployment profile is a set of files that adjust your project for one environment (dev, test…): website record changes, environment variable values and connection references. A profile without a file keeps only the observed values of its environment (observed.profiles). The preview applies the default profile; choose another in the simulator (Environment).', 'About deployment profiles')}</div>` +
    (profileOffer.length
      ? `<div data-profile-offer="${esc(JSON.stringify(profileOffer))}">${profileHint(profileOffer, new Set(profiles.map(([id]) => id)))}</div>`
      : '') +
    `<div data-profiles data-key="${esc(key)}" data-source-dir="${esc(site.sourceStatus?.path ?? '')}">${profiles.map(([id, sources]) => profileRow(key, id, sources, id === current)).join('')}</div>` +
    `<div class="row"><button type="button" class="button" data-add-profile>Add profile</button><label class="checkbox-line"><input type="radio" name="profile-default" value="" ${current ? '' : 'checked'}>No default profile</label></div>` +
    (project
      ? `<fieldset class="quick-group"><legend>Code apps</legend><p>Register each local app. Changes apply after restarting the preview.</p><div data-code-apps>${(state.layers.shared.values?.codeApps ?? []).map((app, index) => codeAppRow(app, index)).join('')}</div><button type="button" class="button" data-add-code-app>Add code app</button></fieldset>`
      : `<p class="muted small">Code apps run from a standalone project file (<code>${esc(state.commands.prefix)} setup --project</code>), not from this settings file.</p>`) +
    `<div class="toolbar"><button type="submit" class="button primary">Save</button><span class="muted">Writes the ${layer} settings file. Applies when the preview restarts.</span></div></form>`
  );
}
// Live environments (Lense): where Lense opens your live website, and which local files it shows there.
function environmentsEditor(site) {
  const key = slug(site.id);
  return (
    `<form class="form-grid" data-form="environments" data-site="${esc(site.id)}" id="environments-${key}">` +
    `<div class="inline-fields">${field('Default live environment', 'defaultEnv', site.defaultEnv, 'Lense is the Paqvilo tool that opens your live website in its own browser and shows your local files on it. This is the name of the environment below that it opens unless you choose another, for example dev.', 'text', { id: 'environments-' + key + '-default' })}${field('First page Lense opens', 'startPath', site.startPath ?? '/', 'The page of your live website that Lense opens first: the part of the address after the domain, for example / for the home page or /contact.', 'text', { id: 'environments-' + key + '-start' })}</div>` +
    `<div data-environments>${Object.entries(site.environments)
      .map(([id, settings]) => envRow(id, settings, site.id))
      .join('')}</div><button type="button" class="button" data-add-env>Add environment</button>` +
    `<details class="disclosure" data-section-key="preview-${esc(site.id)}"><summary>Advanced: which local files Lense shows</summary>${choice(
      'Local files Lense shows',
      'scope',
      [
        ['all', 'All local files'],
        ['changed', 'Only files changed since the compared version'],
      ],
      site.scope ?? 'all',
      'environments-' + key + '-scope',
    )}${area('Route rules (YAML)', 'routes', JSON.stringify(site.routes ?? [], null, 2), 'Explicit file, directory or passthrough mappings. Other inline/markup settings are in the Settings file.', 'environments-' + key + '-routes', 'ui-mono')}</details>` +
    `<div class="toolbar"><button type="submit" class="button primary">Save</button><span class="muted">Writes the ${layer} settings file.</span></div></form>`
  );
}
// Sample data: the modules of a project, its starting data and when it loads.
function dataEditor(site) {
  const project = state.kind === 'project',
    key = slug(site?.id ?? 'project'),
    mirage = (project ? state.settings : site.mirage) ?? {};
  const target = quickUi.targetOf(state, site?.id),
    active = runtimeFor(target),
    registered = project ? (state.packs ?? []) : (site.packs ?? []);
  const found = (quick?.candidates?.packs ?? []).filter(
    (item) =>
      !registered.some(
        (pack) =>
          quickUi.normalPath(pack.module) === quickUi.normalPath(item.value) ||
          quickUi.normalPath(pack.module).endsWith(`/${quickUi.normalPath(item.value)}`),
      ),
  );
  return (
    `<form class="form-grid" data-form="data" ${site ? 'data-site="' + esc(site.id) + '"' : ''} id="data-${key}">` +
    area('Sample data modules', 'packs', packText(mirage.dataPacks), PACK_HELP, `data-${key}-packs`) +
    (registered.length
      ? `<ul class="detail-list">${registered.map((pack) => '<li class="row"><code>' + esc(pack.module) + '</code> ' + kit.badge(pack.exists ? 'file found' : 'file missing', pack.exists ? 'ok' : 'bad') + '</li>').join('')}</ul>`
      : '') +
    (found.length
      ? `<fieldset class="quick-group"><legend>Found in this folder</legend>${found.map((item) => '<label class="checkbox-line"><input type="checkbox" name="pack-found" value="' + esc(item.value) + '"><code>' + esc(item.path) + '</code></label>').join('')}</fieldset>`
      : '') +
    quickUi.presetPickerHtml(esc, quickUi.presetChoices(active), target, active.status, `data-${key}-preset`) +
    `<div class="toolbar"><button type="submit" class="button primary">Save</button><span class="muted">Applies when the preview restarts.</span></div></form>`
  );
}
// A button into the simulator, which manages what runs; before the preview runs, a line saying where it will be.
const simulator = () => (state.runtime?.product === 'Mirage' || quickSession()?.ready ? adminUrl() : null);
// With several projects, the link names the one it opens: the project chosen under Start & check.
const simLink = (view, text) => {
  const site = state.sites?.length > 1 ? quickTarget()?.id : null,
    label = site ? `${text} (${site})` : text;
  if (simulator())
    return `<a class="button small sim-link" href="${esc(simulator())}#${esc(view)}" target="_blank" rel="noopener">${esc(label)} ↗</a>`;
  const article = site ? "this project's" : 'the';
  return `<span class="muted small">${esc(label)}: in the simulator, once ${article} preview runs (Start &amp; check).</span>`;
};
// stages[].anchor (lense/setup/store.mjs) is the one stage→section map.
const sectionOf = (item) => String(item?.anchor ?? '#overview').slice(1);
// The setting editor shows each stage's remaining keys in the section owning the stage; project and start keys sit with the document and defaults.
const editorSection = (item) => {
  if (item.id === 1) return 'advanced';
  if (item.id === 10) return 'settings';
  return sectionOf(item);
};
const STAGE_STATUS = {
  done: ['done', 'ok'],
  next: ['next step', 'info'],
  optional: ['optional', 'neutral'],
  blocked: ['to do', 'warn'],
};
const STATUS_ORDER = ['next', 'blocked', 'done', 'optional'];
// Keys with a dedicated guided control; the setting editor offers every other catalogue key.
const DEDICATED = new Set([
  'sourceRoot',
  'defaultSite',
  'portals',
  'includeCaution',
  'browser.channel',
  'browser.headless',
  'browser.profileDir',
  'browser.profile',
  'browser.userDataDir',
  'browser.profileDirectory',
  'browser.cdpUrl',
  'browser.debugPort',
  'browser.bypassCSP',
  'agent.enabled',
  'liveReload',
  'panel',
  'editor',
  'sourceMaps',
  'sites',
  'source',
  'defaultEnv',
  'environments',
  'startPath',
  'scope',
  'routes',
  'solutionRoots',
  'dataPacks',
  'port',
  'preset',
  'presetMode',
  'presetConfiguration',
  'runtime',
  'simulation',
  'modelDriven',
  'dataverse',
  'dataverse.applications',
  'personaContexts',
  'identityProvider',
  'solutions',
  'lcid',
  'watch',
  'stateDirectory',
  'canvas',
  'deploymentProfiles',
  'codeApps',
  'localServices',
]);
const dedicated = (item) =>
  DEDICATED.has(item.key) &&
  !(['portals', 'port'].includes(item.key) && item.scope === 'project') &&
  !(item.key === 'sourceMaps' && item.scope !== 'catalogue');
const SITE_FIELDS = new Set([
  'source',
  'defaultEnv',
  'environments',
  'startPath',
  'webFiles',
  'inline',
  'markup',
  'scope',
  'routes',
  'sourceProfile',
  'sourceProfiles',
  'analysis',
]);
const FINDING_STEPS = {
  'missing-source': 'select the portal export folder',
  'placeholder-origin': 'replace the example.test origin',
  'missing-solution': 'select the Solution folder',
  'solution-layout': 'choose an unpacked Solution or metadata folder',
  'source-layout': 'select the export inside the checkout',
  'missing-pack': 'write or select the pack module',
};
const lists = new Map();

function runtimeFor(target) {
  const site = state.runtime
    ? state.runtime.site || state.settings?.defaultSite || state.sites?.[0]?.id
    : quickSession()?.site;
  return target?.project || target?.id === site ? runtimeInfo : {};
}
const runtimePresets = () => quickUi.presetChoices(runtimeFor(quickTarget()));
const runtimeApps = () =>
  (Array.isArray(runtimeInfo.status?.modelDrivenApps) ? runtimeInfo.status.modelDrivenApps : [])
    .map((app) => [app?.id ?? app?.appId ?? app?.appid, app?.name ?? app?.uniqueName ?? ''])
    .filter(([id]) => typeof id === 'string' && id);
const datalists = () =>
  `<datalist id="preset-options">${runtimePresets()
    .filter((item) => !item.reason)
    .map(({ id, label }) => `<option value="${esc(id)}">${esc(label)}</option>`)
    .join('')}</datalist>` +
  `<datalist id="app-options">${runtimeApps()
    .map(([id, name]) => `<option value="${esc(id)}">${esc(name)}</option>`)
    .join('')}</datalist>`;

// Lists over 10 rows get the shared pager; each list re-renders alone (search, size, page) so other drafts stay intact.
function list(key, items, columns, options = {}) {
  const html = () => {
    if (items.length <= 10)
      return kit.table({ key, columns, items, caption: options.caption, emptyText: options.emptyText });
    let pager = pagers[key];
    if (pager === null || pager === undefined) {
      pager = {};
      pagers[key] = pager;
    }
    const result = kit.pageItems(items, pager, options.text ? { text: options.text } : undefined);
    // Matching trims surrounding whitespace. Keep a just-typed space in the field for the next word.
    result.search = pager.search ?? '';
    pagers[key].page = result.page;
    return kit.table({
      key,
      columns,
      result,
      caption: options.caption,
      searchLabel: options.caption,
      emptyText: options.emptyText,
    });
  };
  lists.set(key, html);
  return `<div class="list" data-list="${esc(key)}">${html()}</div>`;
}
function rerenderTable(key, search = false) {
  const host = document.querySelector(`[data-list="${CSS.escape(key)}"]`),
    html = lists.get(key);
  if (host && html) {
    const drafts = collectDrafts(host);
    const focused = document.activeElement;
    const open = new Set(
      [...host.querySelectorAll('details[data-section-key][open]')].map((node) => node.dataset.sectionKey),
    );
    host.innerHTML = html();
    rememberSavedForms(host);
    restoreDrafts(host, drafts);
    if (focused?.matches('[data-table-page]')) {
      const direction = focused.dataset.delta === '1' ? '1' : '-1';
      const next =
        host.querySelector(`[data-delta="${direction}"]:enabled`) ?? host.querySelector('[data-table-page]:enabled');
      next?.focus();
    } else if (focused?.matches('[data-table-size]')) host.querySelector('[data-table-size]')?.focus();
    for (const node of host.querySelectorAll('details[data-section-key]'))
      node.open = open.has(node.dataset.sectionKey);
  } else if (key === 'dashboard-activity') refreshSystem(true);
  if (search) {
    const input = document.querySelector(`[data-table-search="${CSS.escape(key)}"]`);
    if (input) {
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    }
  }
}
// The open state each kit section was shown with. The browser queues a section's toggle event, which a section
// replaced first never delivers here, so a render reads the sections the user changed before replacing them.
const shownUiOpen = new WeakMap();
function rememberUiOpen(root) {
  for (const node of root?.querySelectorAll('details[data-ui-section]') ?? [])
    if (shownUiOpen.has(node) && shownUiOpen.get(node) !== node.open) uiOpen.set(node.dataset.uiSection, node.open);
}
function applyUiOpen(root) {
  for (const node of root.querySelectorAll('details[data-ui-section]')) {
    if (uiOpen.has(node.dataset.uiSection)) node.open = uiOpen.get(node.dataset.uiSection);
    shownUiOpen.set(node, node.open);
  }
}

// Keep the summary a single disclosure control. Guidance and its links are reachable inside the section.
function stage(id, opened, { title, help = '', badge, body }) {
  const stages = stagesNow().filter((item) => sectionOf(item) === id);
  const status = STATUS_ORDER.find((name) => stages.some((item) => item.status === name));
  const mark = badge ?? (status ? kit.badge(...STAGE_STATUS[status]) : '');
  const context = help ? `<div class="stage-context"><span>Section help</span>${help}</div>` : '';
  return `<details id="${id}" class="stage panel" data-section-key="${id}"${opened.has(id) ? ' open' : ''}><summary><div class="panel-heading"><h2>${esc(title)}</h2>${mark}</div></summary><div class="stage-body">${context}${body}</div></details>`;
}
// The stage rail uses the sidebar items of /_sim/: the step number in the icon slot (green when done), one line per stage.
// Done and optional stages carry their status as text for assistive technology; open stages show a small badge.
const SECTION_TITLES = {
  overview: 'project status',
  system: 'Your system at a glance',
  'runtime-configuration': 'What to run',
  portals: 'Exported files & live environments',
  packs: 'Sample data',
  personas: 'Test people & sign-in',
  environments: 'Live environments',
  providers: 'Outside services',
  identity: 'Web API access',
  settings: 'Project settings',
  advanced: 'Settings file',
  guidance: 'Start & check',
};
// Stages with what the page knows: a setup opened on its own sees the preview it found running, so Start & check is done.
// Saved changes it has not restarted with make it the next step again.
const needsStartingData = () => {
  const target = quickTarget();
  return Boolean(target?.packs.length && !target.preset);
};
const stagesNow = () =>
  (state.stages ?? []).map((item) => {
    if (item.id === 10 && item.status !== 'blocked' && !state.runtime && quickSession()?.ready)
      return { ...item, status: restartHint || operationOutdated() ? 'next' : 'done' };
    if (item.id === 5 && item.status === 'done' && needsStartingData())
      return { ...item, status: quickSession()?.ready ? 'next' : 'optional' };
    return item;
  });
const railHtml = () =>
  stagesNow()
    .map((item, index) => {
      const [text, tone] = STAGE_STATUS[item.status] ?? [item.status, 'neutral'];
      const status = ['done', 'optional'].includes(item.status)
        ? `<span class="ui-sr-only">${esc(text)}</span>`
        : kit.badge(text, tone);
      const section = SECTION_TITLES[sectionOf(item)];
      const title =
        'Stage ' +
        (index + 1) +
        ', ' +
        item.title +
        ': ' +
        text +
        '.' +
        (section ? ' Opens the ' + section + ' section.' : '');
      return `<a class="nav-item is-${esc(item.status)}${item.status === 'next' ? ' active" aria-current="step' : ''}" href="#${esc(sectionOf(item))}" title="${esc(title)}"><span class="nav-icon rail-step" aria-hidden="true">${index + 1}</span><span class="rail-title">${esc(item.title)}</span>${status}</a>`;
    })
    .join('');

// ---- Setting editor: every catalogue key without a dedicated form, saved to the layer its badge names.
// Every row carries the current authored value (the status exposes each document's keys, secrets as references only);
// known is false only when that document could not be read, and such a row offers no blind replace or delete.
const valueAt = (source, path) => path.reduce((value, key) => value?.[key], source);
// The keys a value sets, so a note can name them without showing them.
const setKeys = (value, prefix = '') =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? Object.entries(value).flatMap(([key, item]) => setKeys(item, prefix ? prefix + '.' + key : key))
    : [prefix];
// What another file says about the same setting: the row never shows or saves it.
function otherFile(file, value, wins) {
  if (value === undefined) return undefined;
  const keys = setKeys(value).filter(Boolean);
  const sets = keys.length ? 'sets ' + keys.join(', ') : 'also sets this';
  return `${file} ${sets}${wins ? '; its value wins on this computer' : ''}. It is not shown or saved here.`;
}
// A row of a catalogue session edits one file: the shared or the personal one, as chosen under Save to.
function layerTarget(path, extra = {}) {
  const other = layer === 'shared' ? 'personal' : 'shared',
    values = state.layers[layer]?.values;
  return {
    ...extra,
    path,
    layer,
    value: valueAt(values, path),
    known: Boolean(values),
    other: otherFile(
      fileName(state.layers[other]?.file ?? ''),
      valueAt(state.layers[other]?.values, path),
      other === 'personal',
    ),
  };
}
// A row of a project file, which its local file overrides.
function projectTarget(name, path, extra = {}) {
  const source = state.layers[name];
  return {
    ...extra,
    path,
    layer: name,
    value: valueAt(source?.values, path),
    known: Boolean(source?.values),
    other: otherFile(fileName(source?.localFile ?? ''), valueAt(source?.localValues, path), true),
  };
}
function siteTarget(site, path, key) {
  const own = !SITE_FIELDS.has(key);
  const target = layerTarget(['sites', site.id, ...(own ? ['mirage'] : []), ...path], { site });
  if (!own || target.value !== undefined) return target;
  // What defaults.mirage gives the site; a personal default shows in the personal view only.
  const inherited = [layer, 'shared']
    .map((name) => valueAt(state.layers[name]?.values, ['defaults', 'mirage', ...path]))
    .find((value) => value !== undefined);
  return { ...target, inherited };
}
function settingTargets(item) {
  const path = item.key.split('.');
  if (item.scope === 'catalogue') return [layerTarget(path)];
  if (item.scope === 'site') return state.sites.map((site) => siteTarget(site, path, item.key));
  if (item.scope === 'portal')
    return state.sites.map((site, index) => projectTarget('shared', ['portals', index, ...path], { site }));
  if (state.kind === 'project') return [projectTarget('shared', path)];
  return state.sites.map((site) => {
    const name = `project:${site.id}`,
      linked = state.layers[name];
    return linked ? projectTarget(name, path, { site, file: linked.file }) : { site, missing: true };
  });
}
// The mappings inside a value of a key that holds whole Mirage settings.
const nestedSettings = (item, value) => {
  if (item.key === 'defaults') return value?.mirage ? [value.mirage] : [];
  return item.key === 'organizations' ? Object.values(value ?? {}) : [];
};
// A value the status reduced to references (secrets, connection settings, or a mapping holding them) is never replaced from this page.
const referencesOnly = (item, value) =>
  value !== undefined &&
  (item.redact ||
    nestedSettings(item, value).some((mirage) => ['secrets', 'connections'].some((key) => mirage[key] !== undefined)));
// A saved value shown as block YAML, as it is typed; strings that YAML would read differently are quoted (JSON strings are YAML).
const yamlScalar = (value) =>
  typeof value === 'string' &&
  /^[\w./~-][\w ./@:~-]*$/.test(value) &&
  !/: |:$| $|^- /.test(value) &&
  !/^(?:true|false|null|yes|no|on|off|~)$/i.test(value) &&
  !/^(?:[-+]?(?:\d[\d_]*\.\d+|\d(?:[\d_]*\d)?|\.\d+)(?:e[-+]?\d+)?)$/i.test(value) // NOSONAR: preserve the exact grammar and captured values
    ? value
    : JSON.stringify(value);
const yamlBlock = (value) => value !== null && typeof value === 'object' && Object.keys(value).length > 0;
function yamlText(value, pad = '') {
  if (!yamlBlock(value)) return pad + yamlScalar(value);
  if (Array.isArray(value))
    return value
      .map((item) => `${pad}- ${yamlBlock(item) ? yamlText(item, pad + '  ').trimStart() : yamlScalar(item)}`)
      .join('\n');
  return Object.entries(value)
    .map(
      ([key, item]) =>
        `${pad}${yamlScalar(key)}:${yamlBlock(item) ? '\n' + yamlText(item, pad + '  ') : ' ' + yamlScalar(item)}`,
    )
    .join('\n');
}
const shownValue = (value) => (value === undefined ? '' : yamlText(value));
function referenceSummary(item, value) {
  let entries;
  const nested = nestedSettings(item, value);
  if (nested.length) entries = nested.flatMap((mirage) => Object.entries({ ...mirage.secrets, ...mirage.connections }));
  else if (Array.isArray(value)) entries = value.map((entry, index) => [entry?.appId ?? index, entry]);
  else entries = Object.entries(value ?? {});
  const kindSummary = (entry) => {
    if (!entry?.kind) return '';
    const description = entry.kind === 'protected' ? 'protected value' : 'environment variable';
    return ' · ' + esc(description);
  };
  return `<ul class="references">${entries.map(([name, entry]) => '<li><code>' + esc(name) + '</code>' + kindSummary(entry) + (entry?.provider ? ' · ' + esc(entry.provider) : '') + (Array.isArray(entry?.settings) && entry.settings.length ? ' · settings: ' + esc(entry.settings.join(', ')) : '') + '</li>').join('')}</ul>`;
}
// This ID also keys the save target. A display slug would alias valid names such as web-test and web_test.
const settingId = ({ item, target }) =>
  `setting-${item.scope}:${encodeURIComponent(target.site?.id ?? '')}:${encodeURIComponent(item.key)}`;
function settingControlMarkup(item, id, value, inherited, described) {
  const options = (pairs) => optionList(pairs, value);
  if (['list', 'object'].includes(item.kind))
    return (
      // Empty means not set: the example sits in the (i) next to the key, never in the box, so it cannot pass for a value.
      `<textarea id="${esc(id)}" name="value" class="ui-mono" rows="5" spellcheck="false" ${described} placeholder="${esc(inherited || 'Not set. An example is under (i) next to the setting name.')}">${esc(shownValue(value))}</textarea>`
    );
  if (item.kind === 'boolean')
    return `<select id="${esc(id)}" name="value" ${described}>${options([
      ['', inherited ? 'Not set (inherits ' + inherited + ')' : 'Not set'],
      ['true', 'true'],
      ['false', 'false'],
    ])}</select>`;
  if (item.kind === 'choice')
    return `<select id="${esc(id)}" name="value" ${described}>${options([['', inherited ? 'Not set (inherits ' + inherited + ')' : 'Not set'], ...(item.choices ?? []).map((option) => [option, option])])}</select>`;
  return `<input id="${esc(id)}" name="value" type="${item.kind === 'number' ? 'number' : 'text'}" value="${esc(value ?? '')}" placeholder="${esc(inherited)}" ${described}>`;
}
function yamlSettingHelp(target) {
  let text = 'YAML for the value only, without the key line. The box shows the value saved now';
  if (target.file) text += ' in ' + fileName(target.file);
  text +=
    ', and is empty when the setting is not set. Saving replaces the whole key and drops comments inside it; empty removes the key.';
  return note(text, 'About YAML values');
}
function settingInfo(row) {
  const { item, target } = row,
    id = settingId(row);
  let scope;
  if (target.missing) scope = 'project file (not linked)';
  else if (state.kind === 'project') scope = 'project file';
  else scope = target.layer;
  const notes = [
    item.doc,
    item.pending &&
      'Accepted by shape only: the module that owns this key has not registered its parser in this build.',
    item.redact &&
      (item.redactHelp ?? 'References only: validation refuses literal secret values; never paste one here.'),
    target.inherited !== undefined &&
      "Inherited from defaults.mirage (shown as the placeholder); saving sets this target's own value.",
  ].filter(Boolean);
  return (
    `<span class="title-row"><code class="setting-key">${esc(item.key)}</code>${kit.info({ id: id + '-help', label: 'About ' + item.key, text: notes.join(' '), example: item.example, docs: [item.contract, item.guide].filter(Boolean).map((doc) => kit.docLink(doc, state.docs)) })}</span>${target.site ? ' <span class="muted">· ' + esc(target.site.id) + '</span>' : ''}` +
    `<div class="setting-badges">${kit.badge(scope, String(target.layer).startsWith('project:') ? 'info' : 'neutral')}${item.pending ? ' ' + kit.badge('parser pending', 'warn') : ''}${item.redact ? ' ' + kit.badge('references only', 'warn') : ''}</div>`
  );
}
// Some observed defaults follow the data model of the site, so the page names the defaults of this site.
function selectedDefaultsNote(item, target) {
  const model = target.site?.dataModel;
  if (!model || !['observed', 'dataModel'].includes(item.key)) return '';
  const known = model.source !== 'default';
  const defaults = Object.entries(known ? model.selects : model.defaults).map(([setting, { value, observed }]) => {
    const replaced = observed === null || observed === value ? '' : `, replaced by ${esc(observed)}`;
    return `<code>${esc(setting)}</code> ${esc(value)}${replaced}`;
  });
  if (!known)
    return `<p class="muted small" data-selected-defaults>The data model of this site is not declared, so the general defaults apply: ${defaults.join('; ')}.</p>`;
  const origin = { export: 'from the export', configured: 'declared' }[model.source];
  return `<p class="muted small" data-selected-defaults>Defaults of this site from its ${esc(model.value)} data model (${origin}): ${defaults.join('; ')}.</p>`;
}
// The page has the values of every deployment profile, and says which of them a start uses.
function observedProfilesNote(item, target) {
  const report = target.site?.observedProfiles;
  if (!report || item.key !== 'observed') return '';
  const active = report.profile === null ? 'no deployment profile' : `deployment profile ${report.profile}`;
  const count = report.changes.length;
  const verb = count > 1 ? 'change' : 'changes';
  const summary = count
    ? `Values per deployment profile: ${report.changes.join(', ')} ${verb} how the site answers`
    : 'Values per deployment profile: none changes how the site answers';
  return `<details class="muted small" data-observed-profiles${count ? ' open' : ''}><summary>${esc(summary)}</summary>${esc(report.text)}. A start uses ${esc(active)}.</details>`;
}
const otherNote = (target) => (target.other ? `<p class="muted small" data-other-layer>${esc(target.other)}</p>` : '');
function settingControl(row) {
  const { item, target } = row,
    id = settingId(row);
  if (target.missing)
    return `<p class="muted">Not available for ${esc(target.site.id)}: this setting lives in a separate Mirage project file, which this project does not use. Skip it unless a developer set one up.</p>`;
  const advanced = `<a href="#advanced" data-yaml-layer="${esc(target.layer)}">Configuration &amp; rules</a>`;
  if (!target.known)
    return `<p class="muted">The current value of ${esc(item.key)} is not available because its document did not validate. Edit it in ${advanced}.</p>`;
  if (referencesOnly(item, target.value))
    return `${otherNote(target)}${referenceSummary(item, target.value)}<p class="muted">Shown as references only. Add, change or remove these entries in the verbatim document in ${advanced}${target.file ? ' (' + esc(fileName(target.file)) + ')' : ''}; this page never replaces them.</p>`;
  specs.set(id, row);
  const value = target.value,
    described = `aria-describedby="${esc(id)}-help"`;
  let inherited = '';
  if (target.inherited !== undefined)
    inherited =
      typeof target.inherited === 'object' ? JSON.stringify(target.inherited, null, 2) : String(target.inherited);
  const control =
    settingControlMarkup(item, id, value, inherited, described) +
    selectedDefaultsNote(item, target) +
    observedProfilesNote(item, target);
  return (
    `<form data-form="setting" data-key="${esc(item.key)}" data-site="${esc(target.site?.id ?? '')}" data-spec="${esc(id)}" class="setting-form"><label class="ui-sr-only" for="${esc(id)}">${esc(item.key)} value${target.site ? ' for ' + esc(target.site.id) : ''}</label>${control}${otherNote(target)}` +
    `<div class="toolbar"><button type="submit" class="button">Save setting ${esc(item.key)}</button>${['list', 'object'].includes(item.kind) ? yamlSettingHelp(target) : ''}</div></form>`
  );
}
const SETTING_COLUMNS = [
  { label: 'Setting', render: settingInfo },
  { label: 'Value', render: settingControl },
];
function settingEditor(sectionId) {
  if (!state.layers.shared.exists) return '';
  return (state.stages ?? [])
    .filter((item) => editorSection(item) === sectionId)
    .map(({ id, title }) => {
      const rows = (state.settingsCatalogue ?? [])
        .filter((item) => item.stage === id && !dedicated(item))
        .flatMap((item) => settingTargets(item).map((target) => ({ item, target })));
      if (!rows.length) return '';
      return kit.section({
        key: `settings-stage-${id}`,
        title: `More settings · ${title}`,
        summary: `${rows.length} advanced setting${rows.length === 1 ? '' : 's'} as YAML, for developers; you can skip this`,
        help: kit.info({
          label: `About the ${title} settings`,
          text: `The other keys of this stage. Each row saves to the layer in its badge: ${state.kind === 'project' ? 'the project file' : 'the ' + layer + ' catalogue, or project:<target> for a linked Mirage project file'}. Lists and mappings are YAML snippets validated on save.`,
          docs: [kit.docLink('docs/configuration.md', state.docs)],
        }),
        body: list(`settings-${id}`, rows, SETTING_COLUMNS, {
          caption: `Settings for ${title}`,
          text: (row) => `${row.item.key} ${row.target.site?.id ?? ''} ${row.item.doc}`,
        }),
      });
    })
    .join('');
}

// ---- System map: planned from status.topology, live from /_sim/api/dashboard on the same origin.
function plannedPayload() {
  const target =
    state.kind === 'project'
      ? null
      : (state.sites.find((site) => site.id === state.settings.defaultSite) ?? state.sites[0]);
  const kind = state.kind === 'project' ? state.settings.runtime?.kind : target?.runtime?.kind;
  const level = (
    state.kind === 'project' ? state.settings.simulation : (target?.effectiveMirage ?? target?.mirage)?.simulation
  )?.level;
  return {
    ...state.topology,
    runtime: {
      product: state.runtime?.product ?? 'Mirage',
      kind: kind ?? 'power-pages',
      simulationLevel: level ?? 'local state (no level set)',
    },
  };
}
// Both views draw what the simulator's Infrastructure view draws while a preview runs, else the plan from the settings file.
const isLive = () => Boolean(dashboard && liveBase());
const currentPayload = () => (isLive() ? dashboard : plannedPayload());
// Setup shows the header and the map; activity, preflight and the configuration summary belong to the simulator workspace.
const SYSTEM_PARTS = { guide: false, kpis: false, feed: false, blocking: false, configuration: false };
function systemBody() {
  let source = '';
  if (!isLive() && liveBase()) {
    let message;
    if (dashboardError)
      message = `Live status is unavailable (${dashboardError}); showing the plan from configuration.`;
    else message = 'Connecting to the running preview…';
    source = kit.notice(message, 'neutral');
  }
  return (
    source +
    renderDashboard(currentPayload(), {
      mode: isLive() ? 'live' : 'planned',
      docs: state.docs,
      previousActivity: isLive() ? previousActivity : undefined,
      history: isLive() ? activityHistory : [],
      help: HELP,
      kit,
      icons,
      parts: SYSTEM_PARTS,
      compact: true,
    })
  );
}
function nodeDetail(node) {
  const html = renderNodeDetail(node, state.docs, { kit, icons, payload: currentPayload() });
  // Node links name /_sim/ views: open them in Administration when it serves this origin; planned nodes have no view to open.
  return isLive()
    ? html.replace(/href="#/, `href="${esc(adminUrl())}#`)
    : html.replace(/<p class="ui-drawer-actions">[\s\S]*?<\/p>/, '');
}
function afterSystem() {
  const slot = $('#dashboard-node-detail'),
    node = nodeId && (currentPayload().nodes ?? []).find((item) => item.id === nodeId);
  if (slot) slot.innerHTML = node ? nodeDetail(node) : '';
}
function refreshSystem(force = false) {
  const body = $('#system-body');
  // A poll never replaces controls the user is working in; the next poll catches up.
  // ponytail: whole-section re-render per poll; patch node statuses and tiles in place if the map grows past a few hundred nodes.
  if (view === 'quick') return refreshQuick(force ? 'status' : 'poll');
  if (!body || (!force && (pressing || body.contains(document.activeElement)))) return;
  const html = systemBody();
  if (!force && html === rendered.get(body)) return;
  keepPlace(() => {
    rememberUiOpen(body);
    body.innerHTML = html;
    rendered.set(body, html);
    applyUiOpen(body);
    afterSystem();
  });
  const badge = $('#system > summary .ui-badge');
  if (badge) badge.outerHTML = systemBadge();
}
const systemBadge = () => (isLive() ? kit.badge('live', 'ok') : kit.badge('planned', 'info'));
// One poll at a time, so responses never resolve out of order and previousActivity pairs consecutive feeds.
// The map refreshes every 5 seconds while the tab is visible and the section is open (it opens first by default).
let dashboardRead;
async function pollDashboard() {
  // Both views read the running preview: Quick setup for its check and map, All settings for the verdict under Start & check.
  if (
    dashboardRead ||
    !state ||
    !liveBase() ||
    pending ||
    document.visibilityState !== 'visible' ||
    (!quickSession()?.ready && !state.runtime)
  )
    return;
  const read = (dashboardRead = new AbortController());
  const base = liveBase();
  const query = liveQuery();
  const key = previewKey();
  try {
    const response = await fetch(`${base}/dashboard${query}`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.any([read.signal, AbortSignal.timeout(10_000)]),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const next = await response.json();
    if (read.signal.aborted || !stillCurrent(base, query, key)) return;
    previousActivity = dashboard?.activity;
    if (previousActivity) {
      activityHistory.push(previousActivity);
      if (activityHistory.length > 12) activityHistory.shift();
    }
    dashboard = next;
    dashboardError = '';
  } catch (error) {
    if (read.signal.aborted || !stillCurrent(base, query, key)) return;
    dashboardError = error.message;
  } finally {
    if (dashboardRead === read) dashboardRead = null;
  }
  refreshSystem();
  refreshRun();
}
// ---- Quick setup: found exports (read once per status load), running previews (polled) and preview operations.
// Exports found in the project folder: both views offer them (Quick setup steps, All settings create and Sample data).
async function discoverQuick() {
  try {
    return [await request('/_setup/api/quick'), ''];
  } catch {
    return [
      { candidates: { portals: [], solutions: [], packs: [] } },
      'Setup could not scan the project folder. Browse to your exports or refresh status to try again.',
    ];
  }
}
async function loadQuick() {
  [quick, discoveryError] = await discoverQuick();
}
let previewTimer = null,
  previewRead = null,
  previewWrite = false,
  previewActionVersion = 0;
const PREVIEW_DONE = { start: 'started', restart: 'restarted with your saved settings', stop: 'stopped' };
function previewDoneText(operation) {
  const owner = quickUi.otherOwner(operation, quickTarget());
  const whose = owner ? ` of ${owner}` : '';
  return `Preview${whose} ${PREVIEW_DONE[operation.action]}.`;
}
function handlePreviewTransition(before, now) {
  if (before !== 'running' || now === 'running') return null;
  if (now === 'done') {
    restartHint = false;
    notice(previewDoneText(preview.operation));
  }
  if (liveRuntime()) return 'reload';
  dashboard = null;
  return 'load-runtime';
}
// A refused action stays until the next one; only the report of an unreadable status ends with the next reading.
const PREVIEW_UNREADABLE = 'Setup cannot read the preview status right now; it keeps trying.';
function handlePreviewReadFailure() {
  if (preview?.operation?.state !== 'running') {
    previewError = PREVIEW_UNREADABLE;
    preview ??= { sessions: [], operation: null };
  }
}
function schedulePreviewPoll(now) {
  if (now === 'running' || (quickSession() && !quickSession().ready))
    previewTimer = setTimeout(() => pollPreview(), 1500);
}
function renderPreviewStatusChange() {
  // A pressed button is not replaced, so its click lands; a later poll repaints.
  if (!pending && !pressing && !$('#folder-picker').open && liveChanged()) renderPreservingContext();
}
async function pollPreview(silent = false) {
  if (previewRead || previewWrite || !state || document.visibilityState !== 'visible') return;
  const read = (previewRead = new AbortController());
  const previous = previewKey();
  const before = preview?.operation?.state;
  const version = previewActionVersion;
  const current = () => previewRead === read && version === previewActionVersion;
  try {
    const response = await fetch('/_setup/api/preview', {
      headers: { accept: 'application/json' },
      signal: AbortSignal.any([read.signal, AbortSignal.timeout(15_000)]),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    if (!current()) return;
    preview = data;
    if (previewError === PREVIEW_UNREADABLE) previewError = '';
  } catch {
    // While the preview that serves this page restarts, nothing answers: keep the last state and try again.
    if (!current()) return;
    handlePreviewReadFailure();
  } finally {
    if (previewRead === read) previewRead = null;
  }
  const now = preview?.operation?.state;
  clearTimeout(previewTimer);
  const transition = handlePreviewTransition(before, now);
  if (transition === 'reload') return location.reload();
  schedulePreviewPoll(now);
  const changed = resetIfPreviewChanged(previous);
  if (silent) return;
  if (transition === 'load-runtime' || (!pending && lastLive !== previewKey())) {
    await loadRuntimeInfo();
    // Polls can finish after editing or saving starts. Keep the live change
    // pending until a later poll can repaint without discarding a draft.
    renderPreviewStatusChange();
  }
  refreshQuick();
  refreshRun();
  // The dashboard has its own timer. A newly detected preview needs an immediate first reading.
  if (transition || changed) void pollDashboard();
}
// All settings reads the found preview as Quick setup does; it repaints when the preview starts or stops.
let lastLive = null;
const liveChanged = () => {
  const now = previewKey();
  const changed = now !== lastLive;
  lastLive = now;
  if (changed && !now) {
    dashboard = null;
    runtimeInfo = {};
  }
  return changed;
};
function quickHtml() {
  // The map's toggle event is queued: a repaint in the task of the click reads what the user chose from the map shown.
  const shownMap = $('#quick details[data-section-key="quick-map"]');
  if (shownMap) quickMapOpen = shownMap.open;
  const target = quickTarget(),
    session = quickSession(),
    live = isLive() ? dashboard : null;
  let mapHtml = '';
  if (session?.ready && live) {
    if (quickMapOpen)
      mapHtml = renderDashboard(live, {
        mode: 'live',
        docs: state.docs,
        kit,
        icons,
        help: HELP,
        parts: SYSTEM_PARTS,
        compact: true,
      });
    else mapHtml = '<p class="muted">Loading…</p>';
  }
  // A failed start from before the last save no longer describes this configuration.
  const operation =
    preview?.operation?.state === 'failed' && Date.parse(preview.operation.at) < savedAt ? null : preview?.operation;
  return quickUi.quickView({
    state,
    kit,
    esc,
    target,
    session,
    quick,
    editing: quickEditing,
    layer,
    operation,
    apps: runtimeApps(),
    presets: runtimePresets(),
    presetStatus: runtimeFor(target).status,
    restartHint: restartHint || operationOutdated(),
    previewError,
    checking: preview === null,
    dashboard: live,
    dashboardError,
    productName: (node) => PRODUCT_OF(node.id, node.kind, node.label).name,
    mapHtml,
    mapOpen: quickMapOpen,
  });
}
// Stay with the preview action through its busy state and on to retry or open, unless focus moved elsewhere.
function restorePreviewFocus(host, focused) {
  if (!focused?.matches('[data-preview], .quick-busy')) return;
  const next =
    host.querySelector(`[data-preview="${CSS.escape(focused.dataset.preview ?? '')}"]`) ??
    host.querySelector('.quick-busy, .quick-opens a, [data-preview]');
  if (next?.matches('.quick-busy')) next.tabIndex = -1;
  next?.focus({ preventScroll: true });
}
// Preview controls and the map stay live while editing. Only an explicit step or project change can replace a draft.
function refreshQuick(mode = 'poll') {
  const host = $('#quick');
  if (view !== 'quick' || !host || pending || (mode === 'poll' && pressing)) return;
  // Polls repaint only what changed, so a pointer or tooltip on the page is not disturbed every few seconds.
  const html = quickHtml();
  const focused = document.activeElement;
  const keepForm =
    mode !== 'edit' &&
    (focused?.closest('#quick form') || host.querySelector('form.is-changed') || $('#folder-picker').open);
  const renderKey = keepForm ? 'partial:' + html : html;
  if (mode === 'poll' && renderKey === rendered.get(host)) return;
  keepPlace(() => {
    rememberUiOpen(host);
    if (keepForm) {
      const next = document.createElement('template');
      next.innerHTML = html;
      for (const selector of ['#quick-run', '#quick-check']) {
        const step = next.content.querySelector(selector);
        if (step) host.querySelector(selector)?.replaceWith(step);
      }
    } else host.innerHTML = html;
    rendered.set(host, renderKey);
    applyUiOpen(host);
    afterSystem();
  });
  if (focused?.matches('.quick-map > summary, #quick-site'))
    $(focused.id ? '#quick-site' : '.quick-map > summary')?.focus({ preventScroll: true });
  restorePreviewFocus(host, focused);
  syncShell();
}
// A setup page opened on its own (no preview serves it) links the sidebar and top bar to a preview it found running.
// Prefer the chosen project. An alternate profile must never supply this project's shortcuts.
function previewLabel(session, target) {
  if (session) return ['Preview running', session.site, session.sourceProfile].filter(Boolean).join(' · ');
  const other = preview?.sessions?.find((item) => item.ready && item.profileMismatch && item.site === target?.id);
  return other ? 'Other preview running · ' + (other.sourceProfile ?? 'default') : 'Local configuration';
}
function shellSession() {
  const selected = quickSession();
  if (selected?.ready) return selected;
  const ready = (preview?.sessions ?? []).filter((item) => item.ready && !item.profileMismatch);
  return ready.length === 1 ? ready[0] : null;
}
function syncShell() {
  if (!state || state.runtime) return;
  const session = shellSession(),
    link = (key) => (session?.links?.[key] ? new URL(session.links[key], session.url).href : null);
  const target = session && session !== quickSession() ? quickUi.targetOf(state, session.site) : quickTarget();
  const admin = session ? (link('administration') ?? new URL('/_sim/', session.url).href) : null,
    portal = target?.parts?.website ? link('powerPages') : null;
  const area = $('#area-simulator');
  if (admin) {
    area.href = admin;
    area.removeAttribute('aria-disabled');
  } else {
    area.removeAttribute('href');
    area.setAttribute('aria-disabled', 'true');
  }
  area.querySelector('.muted').hidden = Boolean(admin);
  $('#open-simulator').hidden = !admin;
  if (admin) $('#open-simulator').href = admin;
  $('#open-portal').hidden = !portal;
  if (portal) $('#open-portal').href = portal;
  $('#setup-state').textContent = previewLabel(session, target);
}
/** The parts ticked in a Quick setup form; at least one. */
function chosenParts(data) {
  const ticked = new Set(data.getAll('part').map(String));
  if (!ticked.size) throw new Error('Choose at least one thing to run.');
  return Object.fromEntries(Object.keys(quickUi.PARTS).map((key) => [key, ticked.has(key)]));
}
function finishQuickEdit(step) {
  quickEditing = null;
  refreshQuick('edit');
  if (step && document.activeElement === document.body)
    document.getElementById(step)?.querySelector('[data-quick-edit], input:not([type=hidden]), select')?.focus();
}
function startupFields({ data, value, form }) {
  const fields = {
    layer,
    preset: data.has('preset') ? value('preset') : undefined,
    presetMode: value('presetMode'),
    discardLink: data.has('discardPresetConfiguration'),
  };
  if (form.elements.presetConfiguration)
    fields.presetConfiguration = data.has('presetConfiguration') ? 'apply' : 'data-only';
  return fields;
}
async function verifyStartupChoice(form, id) {
  const active = runtimeFor(quickUi.targetOf(state, form.dataset.site ?? quickTarget()?.id));
  const expected = quickUi.presetChoices(active).find((item) => item.id === id);
  const base = liveBase();
  const query = liveQuery();
  const key = previewKey();
  const latest = base && (await readRuntime(`${base}/status${query}`));
  const actual = quickUi.presetChoices({ status: latest, packs: active.packs }).find((item) => item.id === id);
  const revision = form.querySelector('[data-preset-details]').dataset.revision;
  if (
    !actual ||
    actual.reason ||
    JSON.stringify(actual) !== JSON.stringify(expected) ||
    (revision && revision !== latest.presetRevision) ||
    !stillCurrent(base, query, key)
  )
    throw new Error(
      'The preview changed or could not confirm this preset. Copy your edits, then use Refresh status to review the current list.',
    );
}
function saveData({ form, save }, operations) {
  return save(async () => {
    const selector = form.querySelector('select[name=preset]');
    const changesStartup = operations.some((edit) =>
      ['preset', 'presetMode', 'presetConfiguration'].includes(edit.path.at(-1)),
    );
    if (changesStartup && selector?.value) {
      if (form.elements.discardPresetConfiguration && !form.elements.discardPresetConfiguration.checked)
        throw new Error('Linked settings are unavailable. Confirm data only or choose a different preset.');
      await verifyStartupChoice(form, selector.value);
    }
    return { operations };
  });
}
async function quickSave(edits, saveForm) {
  const step = $('#quick form')?.closest('.quick-step')?.id;
  if (!edits.length) {
    finishQuickEdit(step);
    return notice('Nothing changed.');
  }
  if (!(await saveForm({ operations: edits }))) return;
  if (quickSession()) restartHint = true;
  finishQuickEdit(step);
}
function previewStep(action) {
  return action === 'start' ? 'start' : 'stop';
}
// Settings saved since this page's project was started; the last operation can be of another project.
function operationOutdated() {
  const operation = preview?.operation;
  return operation?.settingsChanged === true && (state.kind === 'project' || operation.site === quickTarget()?.id);
}
async function previewAction(action, pid) {
  const target = quickTarget();
  if (!target || previewWrite) return;
  if (preview?.operation?.state === 'running' && !(action === 'stop' && preview.operation.cancellable)) return;
  if (
    action === 'stop' &&
    liveRuntime() &&
    !ask(
      'This page is served by the preview. Stopping it also closes this page until you open setup again. Stop the preview?',
    )
  )
    return;
  const previousOperation = preview?.operation ?? null;
  previewWrite = true;
  previewActionVersion++;
  const site = target.project ? null : target.id;
  // The step shows the operation at once, before the runner answers.
  preview = {
    ...preview,
    operation: {
      action,
      site,
      state: 'running',
      step: previewStep(action),
      at: new Date().toISOString(),
    },
  };
  refreshQuick('status');
  refreshRun(true);
  try {
    const data = await request('/_setup/api/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Paqvilo-Setup-CSRF': state.csrf },
      body: JSON.stringify({ action, site, pid: pid ? Number(pid) : undefined }),
    });
    preview = { ...preview, operation: data.operation };
    previewError = '';
  } catch (error) {
    preview = { ...preview, operation: previousOperation };
    // A start that goes on shows no error in its step.
    if (previousOperation?.state === 'running') notice(error.message, true);
    else previewError = error.message;
  } finally {
    previewWrite = false;
  }
  // The answer can arrive while another control is pressed: that click lands first.
  whenReleased(() => {
    refreshQuick('status');
    refreshRun(true);
  });
  clearTimeout(previewTimer);
  previewTimer = setTimeout(() => pollPreview(), 1500);
}
// Start & check in All settings: the Quick setup run controls, repainted only when they change.
function runHtml() {
  const operation =
    preview?.operation?.state === 'failed' && Date.parse(preview.operation.at) < savedAt ? null : preview?.operation;
  const session = quickSession(),
    live = session?.ready && liveBase() ? dashboard : null;
  return (
    quickUi.runStep({
      state,
      esc,
      target: quickTarget(),
      session,
      operation,
      restartHint: restartHint || operationOutdated(),
      previewError,
      checking: preview === null,
      presets: runtimePresets(),
      apps: runtimeApps(),
    }) +
    (session?.ready
      ? quickUi.checkStep({
          state,
          esc,
          target: quickTarget(),
          session,
          dashboard: live,
          dashboardError,
          productName: (node) => PRODUCT_OF(node.id, node.kind, node.label).name,
        })
      : '')
  );
}
function refreshRun(force = false) {
  const host = $('#guidance-run');
  if (view !== 'all' || !host || (!force && pressing)) return;
  const html = runHtml();
  const focused = document.activeElement;
  if (html !== rendered.get(host))
    keepPlace(() => {
      host.innerHTML = html;
      rendered.set(host, html);
      restorePreviewFocus(host, focused);
    });
  syncShell();
  syncRequirementCheck();
}
function resetIfPreviewChanged(previous) {
  if (previous === previewKey()) return false;
  resetRuntimeReadings();
  return true;
}
function resetRuntimeReadings() {
  runtimeRead?.abort();
  runtimeRead = null;
  dashboardRead?.abort();
  dashboardRead = null;
  dashboard = null;
  dashboardError = '';
  previousActivity = undefined;
  activityHistory.length = 0;
  runtimeInfo = {};
  nodeId = null;
  requirementCheck.request?.abort();
  Object.assign(requirementCheck, { request: null, query: '', strict: false, error: '', report: null });
}
function setView(next) {
  if (next === view) return true;
  if ((pending && !firstRender) || !allowDiscard('Discard unsaved changes and switch setup views?')) return false;
  view = next === 'all' ? 'all' : 'quick';
  try {
    localStorage.setItem('paqvilo-setup-view', view);
  } catch {
    /* the choice is only a convenience */
  }
  renderViewSelection();
  // The shell is interactive before configuration and export discovery finish.
  // Keep the latest choice for the first complete render instead of dropping it.
  if (!state || firstRender) return true;
  void Promise.all([view === 'quick' && !quick ? loadQuick() : null, pollPreview(true)]).then(async () => {
    void pollDashboard();
    await loadRuntimeInfo();
    // A draft started in the view just shown, or a save under way, is not replaced; a save repaints with these reads.
    // A section opened or closed in the view just shown keeps that state.
    whenReleased(() => !hasDraft() && !pending && !$('#folder-picker').open && renderPreservingContext());
  });
  render();
  return true;
}
// ---- Folder picker (Quick setup): browse the folders of this computer, see what each holds, choose one for the open form.
const picker = {
  kind: /** @type {string | null} */ (null),
  form: null,
  data: null,
  into: null,
  read: null,
  trigger: null,
};
// config: the folder is written from the settings folder; files: the picker lists files of that type and picks one.
const PICK = {
  website: {
    title: 'Choose your website export folder',
    help: 'Open folders until you reach the one that holds your website export (a website.yml file or a .powerpages-site folder). Folders that hold one are marked.',
    noun: 'website export',
  },
  solution: {
    title: 'Choose a Solution folder',
    help: 'Choose the folder containing Other/Solution.xml or solutions/<name>/solution.yml. You can also select the parent of several unpacked Solutions.',
    noun: 'Solution',
  },
  canvas: {
    title: 'Choose a canvas app folder',
    help: 'Open folders until you reach a canvas app source folder (it holds a Src folder with .pa.yaml files). Folders that hold one are marked.',
    noun: 'canvas app',
    config: true,
  },
  codeApp: {
    title: 'Choose a code app folder',
    help: 'Open folders until you reach a code app (it holds a power.config.json file). Folders that hold one are marked.',
    noun: 'code app',
    config: true,
  },
  folder: {
    title: 'Choose a folder with model-driven scripts',
    help: 'Open the folder your build writes your form scripts to, then choose “Use this folder”.',
    noun: null,
    config: true,
  },
  'profile-file': {
    title: 'Choose a website changes file',
    help: 'Open the deployment-profiles folder of your website export and choose a .deployment.yml file.',
    files: 'profile',
  },
  'settings-file': {
    title: 'Choose a deployment settings file',
    help: 'Choose the .json deployment settings file (from pac solution create-settings) for this environment.',
    files: 'settings',
  },
};
const KIND_NAMES = {
  website: 'Website export',
  solution: 'Solution',
  canvas: 'Canvas app',
  codeApp: 'Code app',
  profiles: 'Deployment profiles',
  pack: 'Sample data module',
};
const kindText = (kind) => {
  if (!kind) return '';
  if (kind.solution) return 'website and Solution';
  return (KIND_NAMES[kind.type] ?? kind.type) + (kind.name ? ': ' + String(kind.name) : '');
};
function folderHint(data, spec, match) {
  if (spec.files)
    return data.files.length
      ? 'Choose a file below, or open a folder.'
      : 'Open folders below until the file you want is listed.';
  if (!spec.noun) return 'Open the folder you want, then choose “Use this folder”.';
  if (match) return `This folder is a ${kindText(data.kind)}. Choose “Use this folder”.`;
  if (data.kind) return `This folder holds a ${kindText(data.kind)}, not a ${spec.noun}.`;
  return `This folder is not a ${spec.noun}. Open one of the folders below.`;
}
async function openFolder(folder) {
  const here = $('#folder-picker-here');
  const spec = PICK[picker.kind],
    query = new URLSearchParams({ ...(folder ? { path: folder } : {}), ...(spec.files ? { files: spec.files } : {}) });
  const button = $('#folder-picker [data-folder-use]');
  const list = $('#folder-picker-list');
  const selectedRow = list.contains(document.activeElement);
  if (selectedRow) $('#folder-picker-input').focus();
  picker.read?.abort();
  const read = (picker.read = new AbortController());
  picker.data = null;
  button.disabled = true;
  list.setAttribute('aria-busy', 'true');
  list.replaceChildren();
  here.className = 'folder-picker-here';
  here.textContent = 'Reading folders…';
  let data;
  try {
    data = await request(`/_setup/api/folders${query.size ? '?' + query : ''}`, { signal: read.signal });
  } catch (error) {
    if (!read.signal.aborted) {
      list.removeAttribute('aria-busy');
      here.className = 'folder-picker-here is-error';
      here.textContent = `${error.message} Check the path and choose Open again.`;
    }
    return;
  }
  // The folder results stay tied to the latest navigation in the current dialog.
  await released();
  if (read.signal.aborted) return;
  picker.data = data;
  button.disabled = false;
  list.removeAttribute('aria-busy');
  const match = matchesFolder(data.kind, picker.kind);
  $('#folder-picker-input').value = data.path;
  here.className = `folder-picker-here${match ? ' is-match' : ''}`;
  here.textContent = folderHint(data, spec, match);
  list.innerHTML =
    (data.parent
      ? `<li><button type="button" class="folder-row" data-folder-open="${esc(data.parent)}"><span>↑ Up one folder</span></button></li>`
      : '') +
    data.files
      .map(
        (item) =>
          `<li><button type="button" class="folder-row is-file" data-file-use="${esc(item.path)}"><span>📄 ${esc(item.name)}</span><span class="tag">Use this file</span></button></li>`,
      )
      .join('') +
    (data.folders.length
      ? data.folders
          .map(
            (item) =>
              `<li><button type="button" class="folder-row" data-folder-open="${esc(item.path)}"><span>📁 ${esc(item.name)}</span>${item.kind ? '<span class="tag">' + esc(kindText(item.kind)) + '</span>' : ''}</button></li>`,
          )
          .join('')
      : '<li class="empty">No folders inside this one.</li>');
}
function openPicker(kind, trigger) {
  Object.assign(picker, {
    kind,
    form: trigger.closest('form'),
    into: trigger.dataset.pickInto ?? null,
    trigger,
    data: null,
  });
  $('#folder-picker-title').textContent = PICK[kind].title;
  $('#folder-picker-help').textContent = PICK[kind].help;
  $('#folder-picker [data-folder-use]').hidden = Boolean(PICK[kind].files);
  $('#folder-picker-input').value = '';
  // WebKit can activate a button without focusing it. Let the dialog remember the actual opener.
  trigger.focus({ preventScroll: true });
  $('#folder-picker').showModal();
  void openFolder('');
}
const matchesFolder = (kind, choice) => kind?.type === choice || (choice === 'solution' && Boolean(kind?.solution));
function useFolder() {
  const { data, kind, form } = picker;
  if (!data || !form?.isConnected) return $('#folder-picker').close();
  if (
    PICK[kind].noun &&
    !matchesFolder(data.kind, kind) &&
    !ask(`This folder does not look like a ${PICK[kind].noun}. Use it anyway?`)
  )
    return;
  const into = picker.into && document.getElementById(picker.into),
    value = PICK[kind].config ? data.config : data.value;
  if (into) {
    // A list field gets the folder as a new line; a single field takes it as its value.
    if (into.tagName === 'TEXTAREA') {
      const rows = lines(into.value);
      if (!rows.some((row) => quickUi.sourcePath(row) === quickUi.sourcePath(value)))
        into.value = [...rows, value].join('\n');
    } else into.value = value;
    into.dispatchEvent(new Event('input', { bubbles: true }));
    return $('#folder-picker').close();
  }
  const found = [...form.querySelectorAll(`input[name="${kind}"]`)].find(
    (input) => input.value && quickUi.sourcePath(input.value) === quickUi.sourcePath(data.value),
  );
  if (found) found.checked = true;
  else if (kind === 'website') {
    form.querySelector('[name="website-other"]').value = data.value;
    form.querySelector('[data-picked="website"]').innerHTML = `<code>${esc(data.shown)}</code>`;
    form.querySelector('input[name="website"][value=""]').checked = true;
  } else
    form
      .querySelector('[data-folder-list="solution"]')
      .insertAdjacentHTML('beforeend', quickUi.folderRowHtml(esc, 'solution', data.value, data.shown));
  form.classList.add('is-changed');
  $('#folder-picker').close();
}
// A picked file: inside the project's website export it is written from there (the export can move), else from the settings folder.
function useFile(file) {
  const item = picker.data?.files.find((entry) => entry.path === file),
    into = picker.into && document.getElementById(picker.into);
  if (!item || !into?.isConnected) return $('#folder-picker').close();
  const exportDir = quickUi.stripTrailingCharacter(
      String(into.closest('[data-source-dir]')?.dataset.sourceDir ?? '').replaceAll('\\', '/'),
      '/',
    ),
    path = item.path.replaceAll('\\', '/');
  const inside = exportDir && path.toLowerCase().startsWith(`${exportDir.toLowerCase()}/`);
  into.value = inside ? path.slice(exportDir.length + 1) : item.value;
  const holder = into.closest('.pick-field'),
    base = holder?.querySelector('[name$="-base"]');
  if (base) base.value = inside ? 'source' : '';
  const label = holder?.querySelector('[data-profile-base]');
  if (label) label.textContent = inside ? BASES.source : BASES[''];
  into.dispatchEvent(new Event('input', { bubbles: true }));
  $('#folder-picker').close();
}
$('#folder-picker').addEventListener('click', (event) => {
  const fileRow = event.target.closest('[data-file-use]');
  if (fileRow) return useFile(fileRow.dataset.fileUse);
  const open = event.target.closest('[data-folder-open]');
  if (open) return openFolder(open.dataset.folderOpen);
  if (event.target.closest('[data-folder-go]')) return openFolder($('#folder-picker-input').value.trim());
  if (event.target.closest('[data-folder-use]')) useFolder();
});
$('#folder-picker-input').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    void openFolder(event.target.value.trim());
  }
});
$('#folder-picker').addEventListener('close', (event) => {
  // Native focus restoration is synchronous, but close is queued. The next action may already own focus or the picker.
  if (event.currentTarget.open) return;
  picker.read?.abort();
  if (document.activeElement === document.body) picker.trigger?.focus();
  Object.assign(picker, { form: null, into: null, data: null, read: null, trigger: null });
});
function showNode(id) {
  const node = (currentPayload().nodes ?? []).find((item) => item.id === id),
    slot = $('#dashboard-node-detail');
  if (!node || !slot) return;
  nodeId = id;
  slot.innerHTML = nodeDetail(node);
  slot.querySelector('[data-drawer-close]')?.focus();
}
function copyCommand(id) {
  const text = document.getElementById(id)?.textContent ?? '';
  if (!navigator.clipboard)
    return notice('Clipboard access is unavailable here; select the command and copy it.', true);
  navigator.clipboard.writeText(text).then(
    () => notice('Command copied.'),
    () => notice('Copying was refused; select the command and copy it.', true),
  );
}

// ---- Section bodies
const RESTART_TEXT = {
  true: [
    'restart needed',
    'warn',
    'The saved configuration differs from the one the preview started with. Stop the preview, then start it again with the command shown.',
  ],
  false: [
    'matches this configuration',
    'ok',
    'The running preview matches this configuration. After further saves, stop the preview and start it again with the command shown.',
  ],
  null: [
    'restart to be sure',
    'warn',
    'The configuration could not be compared with the running preview, so a restart may be needed.',
  ],
};
// The running preview in one line: state, restart need and the restart command; the explanations sit behind (i).
function runtimeBanner(runtime) {
  const known = typeof runtime.restartRequired === 'boolean' ? runtime.restartRequired : null,
    [status, tone, text] = RESTART_TEXT[known];
  const details = [
    text,
    known === null && runtime.restartReason ? `Reason: ${runtime.restartReason}.` : '',
    runtime.restartScope ? `The comparison covers ${runtime.restartScope}.` : '',
    helpText('setup.start.restart'),
    runtime.sourceDir ? `Running source: ${runtime.sourceDir}` : '',
  ]
    .filter(Boolean)
    .join(' ');
  return (
    `<div class="status-line"><span class="status-dot ready" aria-hidden="true"></span><strong>${esc(runtime.product)} preview running${runtime.site ? ' · ' + esc(runtime.site) : ''}</strong>${kit.badge(status, tone)}${note(details, 'About the running preview')}` +
    (runtime.restartCommand
      ? `<code id="restart-command" class="command-text">${esc(runtime.restartCommand)}</code><button type="button" class="button quiet small" data-copy="restart-command">Copy</button>`
      : '') +
    '</div>'
  );
}
function createFlow() {
  const project = state.kind === 'project',
    templates = state.templates ?? [];
  const file = fileName(state.layers.shared.file) || (project ? 'mirage.project.json' : 'paqvilo.config.yml'),
    folder = String(state.directory ?? '')
      .split(/[\\/]/)
      .filter(Boolean)
      .findLast(Boolean);
  const found = quick?.candidates ?? { portals: [], solutions: [], packs: [] },
    count = (items, word) => items.length && `${items.length} ${word}${items.length === 1 ? '' : 's'}`;
  const seen = [count(found.portals, 'website export'), count(found.solutions, 'Solution')].filter(Boolean);
  return (
    `<p>Create <code>${esc(file)}</code> in the project folder. The setup stages will show what to do next.</p>` +
    `<form class="form-grid" data-form="create">${quickUi.partsFieldset(esc, quickUi.foundParts(found))}${quickUi.websitesFieldset(esc, found.portals, project)}<div class="inline-fields">${field('Project name', 'id', quickUi.slugName(folder), project ? 'Use letters, numbers and hyphens. For multiple websites the folder names identify each portal.' : 'The name of this setup in the settings file and in the simulator: letters, numbers and hyphens. Keep the suggestion if unsure. With several websites, each project is named after its website instead.', 'text', { id: 'create-name' })}</div>` +
    `${seen.length ? check('Use the exports found in this folder: ' + seen.join(', '), 'use-found', true, 'create-use-found', 'Clear this option to choose your website and Solution folders under Exported files.') : ''}` +
    (project ? quickUi.websitePath('create-project-source') : '') +
    (found.portals.length < 2
      ? quickUi.dataModelField(esc, 'create-model', { shown: quickUi.foundParts(found).website })
      : '') +
    quickUi.packFieldset(esc, found.packs) +
    `<div class="toolbar"><button type="submit" class="button primary">Create ${project ? 'project file' : 'settings file'}</button></div></form>` +
    (templates.length
      ? `<details class="disclosure" data-section-key="templates"><summary>Or, instead, start from an example settings file (shows more features)</summary><p class="muted small">Example settings files whose folders and website addresses are examples: you replace them with your own afterwards. Use the form above if unsure.</p><form class="form-grid" data-form="template" id="form-template"><fieldset class="templates"><legend class="ui-sr-only">Example setups</legend>${templates
          .map(
            (item, index) =>
              '<div class="template-option"><label class="template" for="template-' +
              esc(item.id) +
              '"><span class="template-head"><input type="radio" id="template-' +
              esc(item.id) +
              '" name="template" value="' +
              esc(item.id) +
              '" ' +
              (index === 0 ? 'checked' : '') +
              '><strong>' +
              esc(item.title) +
              '</strong></span><span class="template-text">' +
              esc(item.description) +
              '</span></label>' +
              kit.info({
                label: 'Expected next steps',
                text:
                  'Expected next steps, not errors: ' +
                  ((item.expectedFindings ?? []).map((code) => FINDING_STEPS[code] ?? code).join('; ') || 'none') +
                  '.',
                steps: item.nextSteps ?? [],
              }) +
              '</div>',
          )
          .join('')}</fieldset>` +
        `<div class="inline-fields">${field('Project name', 'id', quickUi.slugName(folder), 'Letters, numbers and hyphens.', 'text', { id: 'template-target' })}${withPick(field('Exported folder', 'root', '', 'Your website export folder, or a Solution folder for the app and API examples. Empty keeps the example folder, which you change later.', 'text', { id: 'template-root' }), 'website', 'template-root')}</div>` +
        '<div class="toolbar"><button type="submit" class="button">Create from example</button></div></form></details>'
      : '')
  );
}
// The local file of a project wins over its document, so a saved value may not be the value in effect.
const localFileNote = (document) =>
  document?.localFile ? `${fileName(document.localFile)} is in effect: its settings win over this file.` : '';
// Where saves go: the shared or personal catalogue layer (the file is named in its tooltip); linked project files are listed under Configuration & rules.
function layerControl(personal) {
  const file = state.layers[layer]?.file ?? '';
  const text = [
    'Leave this on shared unless you want a setting only on your own computer (personal).',
    `Saves write ${file}.`,
    layer === 'personal'
      ? 'Personal overrides merge with shared settings; removing one reveals its shared value. Ignore paqvilo.config.local.yml in Git before using personal settings.'
      : '',
    state.kind === 'project'
      ? 'Every guided form writes the project file. Personal settings belong in its local file, which is edited outside this page.'
      : '',
    localFileNote(state.layers[layer]),
    helpText('setup.project.layers'),
  ]
    .filter(Boolean)
    .join(' ');
  let targetControl;
  if (personal)
    targetControl = `<select id="layer" class="compact-select">${optionList(
      [
        ['shared', 'shared'],
        ['personal', 'personal'],
      ],
      layer,
    )}</select>`;
  else if (state.kind === 'project') targetControl = kit.badge('Project file');
  else targetControl = kit.badge('Shared project');
  return (
    `<span class="save-target"><label for="layer">Save to</label>${targetControl}` +
    `<span class="code-text muted">${esc(fileName(file))}</span>${kit.info({ label: 'About the save target', text, docs: HELP['setup.project.layers']?.doc ? [kit.docLink(HELP['setup.project.layers'].doc, state.docs)] : [] })}</span>`
  );
}
// The status strip: readiness, the running preview, where saves go, and the findings that need a step.
function overviewBody(personal) {
  const expected = new Set((state.templates ?? []).flatMap((item) => item.expectedFindings ?? []));
  const anchor = (section) => (/^#[a-z0-9-]+$/i.test(section ?? '') ? section : '#overview');
  const levelOf = (item) => {
    if (quickUi.isWarning(item)) return kit.badge('warning', 'neutral');
    return expected.has(item.code) ? kit.badge('next step', 'info') : kit.badge('needs attention', 'warn');
  };
  const stages = stagesNow(),
    warnings = state.findings.filter(quickUi.isWarning).length,
    count = state.findings.length - warnings,
    created = state.layers.shared.exists;
  let readyLabel = 'Configuration ready';
  let readyTone = 'ok';
  if (count) {
    readyLabel = count + ' next step';
    if (count !== 1) readyLabel += 's';
    readyTone = 'warn';
  }
  const warningsLabel = warnings + (warnings === 1 ? ' warning' : ' warnings');
  const warned = warnings ? kit.badge(warningsLabel, 'neutral') : '';
  const ready = kit.badge(readyLabel, readyTone) + warned;
  let projectLabel;
  if (created) projectLabel = 'Project';
  else if (state.kind === 'project') projectLabel = 'Create your project file';
  else projectLabel = 'Create your settings file';
  const head =
    `<div class="status-line"><strong>${projectLabel}</strong>${ready}` +
    `${stages.length ? '<span class="muted">' + stages.filter((item) => item.status === 'done').length + ' of ' + stages.length + ' stages done</span>' : ''}` +
    `${sectionHelp('the project', 'Shows whether your settings file and folders are complete. It checks files on this computer only: start the preview to see your project run.', 'project')}${created ? layerControl(personal) : ''}</div>`;
  return (
    head +
    (state.runtime ? runtimeBanner(state.runtime) : '') +
    (!created ? createFlow() : '') +
    (state.findings.some((item) => expected.has(item.code))
      ? '<p class="muted small">Items marked “next step” are expected after creating a project: they name the folders and addresses you still choose. They are not errors.</p>'
      : '') +
    // A linked-project finding opens its document in the YAML editor.
    (state.findings.length
      ? `<ul class="detail-list findings">${state.findings.map((item) => '<li class="row"><span>' + (item.site ? '<strong>' + esc(item.site) + '</strong> · ' : '') + esc(item.message) + ' ' + levelOf(item) + '</span><a href="' + esc(anchor(item.section)) + '"' + (item.layer && state.layers[item.layer] ? ' data-yaml-layer="' + esc(item.layer) + '"' : '') + '>Review</a></li>').join('')}</ul>`
      : '')
  );
}
function runtimeBody() {
  const editors =
    state.kind === 'project'
      ? runtimeEditor(state.settings)
      : state.sites
          .map(
            (site) =>
              `<details class="disclosure" data-section-key="runtime-${esc(site.id)}"${state.sites.length === 1 ? ' open' : ''}><summary>${esc(site.id)} · ${esc(partsName(site.id))}</summary>${organizationNote(site)}${runtimeEditor(site.effectiveMirage ?? site.mirage, site)}</details>`,
          )
          .join('');
  return editors + settingEditor('runtime-configuration');
}
// One card per project; a website found here and not used yet is offered as another project.
function solutionSummary(site) {
  if (!(site.solutions ?? state.solutions ?? []).length) return '';
  return (
    '<p class="muted">' +
    (site.solutions ?? state.solutions).length +
    ' Solution folder(s) · ' +
    (site.solutions ?? state.solutions).filter((item) => item.exists).length +
    ' found</p>'
  );
}
function addWebsiteMarkup(unused) {
  let available = '<input type="hidden" name="found-website" value="">';
  if (unused.length) {
    const options = unused
      .map(
        (item, index) =>
          '<label class="checkbox-line"><input type="radio" name="found-website" value="' +
          esc(item.value) +
          '" data-name="' +
          esc(quickUi.slugName(item.name ?? item.value.split('/').pop())) +
          '" ' +
          (index ? '' : 'checked') +
          '><span><strong>' +
          esc(item.name ?? item.path) +
          '</strong> <code>' +
          esc(item.path) +
          '</code></span></label>',
      )
      .join('');
    available = `<fieldset class="quick-group"><legend>Website exports found here and not used yet</legend>${options}<label class="checkbox-line"><input type="radio" name="found-website" value=""${unused.length ? '' : ' checked'}>Another folder</label></fieldset>`;
  }
  const name = unused.length ? quickUi.slugName(unused[0].name ?? unused[0].value.split('/').pop()) : '';
  return `<details class="disclosure" data-section-key="add-target"${unused.length ? ' open' : ''}><summary>Add a project</summary><form class="form-grid" data-form="add">${quickUi.partsFieldset(esc, { website: true })}<div data-add-website>${available}${withPick(field('Website export folder', 'source', '', 'For a folder that is not listed above. Paths are relative to the export root.', 'text', { id: 'add-target-source' }), 'website', 'add-target-source')}${quickUi.dataModelField(esc, 'add-target-model')}</div><div class="inline-fields">${field('Project name', 'id', name, 'Start with a letter or number. Use letters, numbers, hyphens and underscores.', 'text', { id: 'add-target-name' })}</div><div class="toolbar"><button type="submit" class="button primary">Add project</button><span class="muted">Each project has its own local port. Run it under Start &amp; check.</span></div></form></details>`;
}
// Optional next-launch choices. No editable paths or branch names: the catalogue supplies the profiles.
function profileWorktree(selection) {
  if (!selection) return '';
  const state = selection.dirty ? 'uncommitted changes' : 'clean';
  return ` · branch <code>${esc(selection.branch)}</code> · ${esc(selection.commit.slice(0, 12))} · ${state}`;
}

function profileFolders(row) {
  if (row.error)
    return `<p role="alert">${esc(row.error)} Choose another source profile or fix its worktree, then refresh.</p>`;
  const lines = [];
  const path = (label, file, selection) => {
    lines.push(
      `<li><div><strong>${esc(label)}</strong>${profileWorktree(selection)}<div class="code-text source-path">${esc(file)}</div></div></li>`,
    );
  };
  if (row.sourceDir) path('Website', row.sourceDir, row.sourceSelection?.portal);
  for (const [index, root] of row.solutions.entries())
    path(`Solution ${index + 1}`, root, row.sourceSelection?.solutions);
  for (const build of row.builds ?? [])
    path(`Local plug-in · ${build.name} ${build.version}`, build.file, row.sourceSelection?.plugins);
  return lines.length ? `<ul class="quick-list">${lines.join('')}</ul>` : '';
}

const profileLabel = (name) => (name === 'default' ? 'Configured folders' : name);

function profileForm(site, row) {
  const target = row.environment ?? site.id;
  const options = [
    ['', `Use inherited setting (${profileLabel(row.inherited)})`],
    ['default', 'Configured folders without a profile'],
    ...site.sourceChoices.names.map((name) => [name, name]),
  ];
  if (row.override && !options.some(([name]) => name === row.override))
    options.push([row.override, `${row.override} (unavailable)`]);
  const caution = site.environments[row.environment]?.caution ? ' · REAL DATA' : '';
  return `<section class="panel source-choice"><div class="panel-heading"><h4>${esc(target)}${caution}</h4>
  <span>Next launch · <strong>${esc(profileLabel(row.current))}</strong>${row.active ? ' · Start &amp; check' : ''}</span></div>
  ${profileFolders(row)}
  <form class="form-grid" data-form="source-profile" data-site="${esc(site.id)}" data-key="${esc(row.environment ?? '')}">
    <div class="inline-fields">${choice(`Personal source profile for ${target}`, 'profile', options, row.override)}
    <div class="toolbar"><button type="submit" class="button primary">Save personal choice</button></div>
    </div></form></section>`;
}

function sourcePicker(site, runtime, sessions = []) {
  if (!site.sourceChoices) return '';
  const running =
    runtime?.site === site.id ? runtime : sessions.find((item) => item.site === site.id && !item.profileMismatch);
  const others = sessions.filter((item) => item.site === site.id && item.profileMismatch && item.sourceProfile);
  const atLaunch = running?.sourceProfile
    ? `<p>Running preview · ${esc(running.env || site.id)} · ${esc(profileLabel(running.sourceProfile))}</p>`
    : '';
  const reminder = [
    ['--source-profile', running?.explicitSourceProfile],
    ['--repo', running?.explicitRepo],
    ['--source', running?.explicitSource],
  ]
    .filter(([, path]) => path)
    .map(([flag, path]) => `<code>${flag} ${esc(path)}</code>`)
    .join(' ');
  return `<details class="disclosure" data-section-key="sources-${esc(site.id)}" open><summary>Source profiles</summary>
    <p>Saved on this computer for the next launch. Restart a running preview to apply changes. Git branches and files stay in place.</p>
    ${atLaunch}
    ${others.map((item) => `<p>Another preview is running · ${esc(item.env ?? site.id)} · ${esc(profileLabel(item.sourceProfile))} · ${esc(item.url)}. Select its environment and profile to manage it, or use its original stop command.</p>`).join('')}
    <p class="muted small">Start &amp; check selects <code>--site ${esc(site.id)}</code>. Without <code>--site</code>, terminal launches can also use PAQVILO_ENV and PAQVILO_SOURCE.</p>
    ${reminder ? `<p>The running command uses ${reminder}. Command options take priority over saved choices. Omit them on restart to use only your settings.</p>` : ''}
    ${site.sourceChoices.rows.map((row) => profileForm(site, row)).join('')}
  </details>`;
}

function portalsBody() {
  let sites;
  if (state.kind === 'project') {
    if (state.sites.length) sites = state.sites;
    else sites = [{ id: 'project', runtime: state.settings.runtime, mirage: state.settings, sourceStatus: {} }];
  } else sites = state.sites;
  const cards = sites
    .map(
      (site) =>
        `<section class="panel target-card" id="portal-${esc(site.id)}"><div class="panel-heading"><h3>${esc(site.id)}</h3>${kit.badge(partsName(site.id), 'neutral')}</div>` +
        sourcePicker(site, state.runtime, preview?.sessions) +
        `${(!site.runtime?.kind || site.runtime.kind === 'power-pages') && site.sourceStatus ? source(site) : ''}` +
        `${solutionSummary(site)}` +
        `<details class="disclosure" data-section-key="files-${esc(site.id)}"${sites.length === 1 ? ' open' : ''}><summary>Folders and files of ${esc(site.id)}</summary>${organizationNote(site)}${siteEditor(site)}</details></section>`,
    )
    .join('');
  const used = new Set(state.sites.map((site) => quickUi.normalPath(site.source)));
  const unused = (quick?.candidates?.portals ?? []).filter((item) => !used.has(quickUi.normalPath(item.value)));
  const addWebsite = state.kind === 'catalogue' ? addWebsiteMarkup(unused) : '';
  return `<div class="grid-two">${cards}</div>${addWebsite}` + settingEditor('portals');
}
function environmentsBody() {
  const portals =
    state.kind === 'catalogue'
      ? state.sites.filter((site) => !site.runtime?.kind || site.runtime.kind === 'power-pages')
      : [];
  if (!portals.length)
    return '<p class="muted">Live environments belong to websites in a settings file. Nothing here needs one.</p>';
  return (
    portals
      .map(
        (site) =>
          `<details class="disclosure" data-section-key="environments-${esc(site.id)}"${portals.length === 1 ? ' open' : ''}><summary>${esc(site.id)} · ${Object.keys(site.environments).length} environment(s)</summary>${environmentsEditor(site)}</details>`,
      )
      .join('') + settingEditor('environments')
  );
}
function packsBody() {
  const target = quickTarget();
  let choose = '';
  if (needsStartingData()) {
    if (quickSession()?.ready)
      choose = `<p class="quick-hint">No startup preset is set here. <a class="button small" href="#data-${esc(slug(target.project ? 'project' : target.id))}-preset">Choose starting data</a></p>`;
    else
      choose =
        '<p class="quick-hint">No startup preset is set here. Start the preview (under Start & check), then come back here: its data sets are listed once it runs.</p>';
  }
  const forms =
    state.kind === 'project'
      ? dataEditor(null)
      : state.sites
          .map(
            (site) =>
              `<details class="disclosure" data-section-key="data-${esc(site.id)}"${state.sites.length === 1 ? ' open' : ''}><summary>${esc(site.id)} · ${site.packs?.length ? site.packs.length + ' module(s)' : 'no sample data'}</summary>${organizationNote(site)}${dataEditor(site)}</details>`,
          )
          .join('');
  return (
    choose +
    forms +
    `<p>${simLink('packs', 'See what the preview loaded from each module')}</p>` +
    settingEditor('packs')
  );
}
function personasForm(site) {
  const key = slug(site.id),
    mirage = site.mirage ?? {},
    contexts = mirage.personaContexts ?? {},
    provider = mirage.identityProvider ?? {};
  return (
    `<form class="form-grid" data-form="personas" data-site="${esc(site.id)}" id="personas-${key}"><div class="inline-fields">${field('Test people signed in side by side', 'maxInstances', contexts.maxInstances ?? '', 'How many separate browser sessions can each be signed in as a different test person at the same time, from 0 to 32. 0 turns this off; empty uses 4.', 'number', { id: 'personas-' + key + '-max', placeholder: '4' })}` +
    `${choice(
      'How the test sign-in appears',
      'presentation',
      [
        ['', 'Default'],
        ['page', 'As a page'],
        ['dialog', 'As a dialog'],
      ],
      provider.presentation,
      `personas-${key}-presentation`,
      'When you use Sign in on the website, the local preview asks which test person you are, on a page or in a dialog.',
    )}</div>` +
    `${field('Title of the test sign-in', 'title', provider.title ?? '', 'The heading shown on that sign-in page or dialog. Empty uses the default.', 'text', { id: 'personas-' + key + '-title' })}<div class="toolbar"><button type="submit" class="button primary">Save</button></div></form>`
  );
}
const SCENARIOS_TEXT =
  'Test people are the contacts and staff users in your data. Here you choose how many can be signed in at once and how the test sign-in looks. To sign in as someone, use Sign in on the website, or the simulator (Administration → Portal identity & permissions). Saved scenarios (a data set, a person and their permissions) are kept in the simulator under Scenarios.';
function personasBody() {
  const portals =
    state.kind === 'catalogue'
      ? state.sites.filter((site) => !site.runtime?.kind || site.runtime.kind === 'power-pages')
      : [];
  if (state.kind === 'catalogue' && !portals.length)
    return (
      '<p class="muted">Test people sign in to a website; none of your projects has one. Staff users of the apps and the Web API are under Web API access.</p>' +
      settingEditor('personas')
    );
  return (
    (state.kind === 'catalogue'
      ? portals
          .map(
            (site) =>
              `<details class="disclosure" data-section-key="personas-${esc(site.id)}"${state.sites.length === 1 ? ' open' : ''}><summary>${esc(site.id)} · test people and sign-in</summary>${personasForm(site)}</details>`,
          )
          .join('')
      : kit.notice(
          'These settings belong to websites in a settings file; a standalone project file does not take them. Test people still come from the contacts in your data.',
          'neutral',
        )) +
    `<p class="row">${simLink('access', 'Sign in as a test person, and manage test people and permissions')}</p>` +
    settingEditor('personas')
  );
}
// Provider keys have no dedicated form: the setting editor below lists them; their reference sits in the section guidance.
const PROVIDER_KEYS = ['storage', 'messaging', 'connections', 'secrets', 'localServices', 'serviceFixtures'];
// Services you run yourself (localServices): the preview never starts them; it checks that each one answers.
const SERVICE_KINDS = [
  ['http', 'A web service (Azure Functions, a webhook receiver, any http service)'],
  ['azure-storage', 'Azure Storage emulator (Azurite)'],
  ['service-bus', 'Service Bus emulator'],
];
const SERVICE_ADDRESS_HELP =
  'Enter a loopback URL, such as http://127.0.0.1:7071 for Azure Functions or http://127.0.0.1:10000/devstoreaccount1 for Azurite.';
const SERVICE_BUS_HELP =
  'Enter the environment variable name, such as SERVICE_BUS_CONNECTION. Keep the connection string in your environment.';
// A member of a shared organization keeps these settings in organizations.<name>; the catalogue refuses them on the site.
const organizationNote = (site) =>
  site?.organization
    ? kit.notice(
        `${site.id} belongs to the shared organization ${site.organization}. Solutions, data modules, simulation, Web API and outside services are set under organizations.${site.organization}, not here: edit organizations in More settings under What to run, or in the Settings file.`,
        'neutral',
      )
    : '';
function serviceRow(id = '', entry = {}) {
  const bus = entry.kind === 'service-bus';
  const address = bus ? (entry.connectionStringVariable ?? '') : (entry.baseUrl ?? entry.blob ?? '');
  const key = `service-${++newRows}`;
  return (
    `<div class="environment-editor" data-service data-original-id="${esc(id)}"><div class="inline-fields">${field('Service name', 'svc-id', id, 'Start with a letter. Use letters, numbers and hyphens.', 'text', { id: key + '-name' })}${choice('Service type', 'svc-kind', SERVICE_KINDS, entry.kind ?? 'http', key + '-kind')}</div>` +
    `<div class="inline-fields"><div><label for="${key}-address"><span data-service-address-label>${bus ? 'Connection string variable' : 'Service address'}</span><input name="svc-address" id="${key}-address" value="${esc(address)}" aria-describedby="${key}-address-help" spellcheck="false"></label><small class="field-hint" id="${key}-address-help" data-service-address-help>${esc(bus ? SERVICE_BUS_HELP : SERVICE_ADDRESS_HELP)}</small></div><div data-service-probe${bus ? ' hidden' : ''}>${field('Health check path (optional)', 'svc-probe', entry.probe ?? '', 'For example, /admin/host/status for Azure Functions. Leave blank to check the service address itself.', 'text', { id: key + '-probe' })}</div></div>` +
    `<div data-service-browser${entry.kind && entry.kind !== 'http' ? ' hidden' : ''}><label class="checkbox-line"><input type="checkbox" name="svc-browser"${entry.browserAccess === true ? ' checked' : ''}>Allow portal pages to call this web service</label>` +
    '<p class="muted small">Allows connections to this address origin when portal confinement is enabled. Configure CORS on the service for the local portal origin.</p></div>' +
    '<div class="row"><button class="button" type="button" data-remove-service>Remove</button></div></div>'
  );
}
function servicesForm(site) {
  const project = state.kind === 'project',
    services =
      (project ? state.layers.shared.values?.localServices : (site.authoredMirage ?? site.mirage)?.localServices) ?? {};
  return (
    organizationNote(site) +
    `<form class="form-grid" data-form="services" ${site ? 'data-site="' + esc(site.id) + '"' : ''} id="services-${esc(slug(site?.id ?? 'project'))}"><div data-services>${Object.entries(
      services,
    )
      .map(([id, entry]) => serviceRow(id, entry))
      .join('')}</div>` +
    `<div class="row"><button type="button" class="button" data-add-service>Add a service</button></div><div class="toolbar"><button type="submit" class="button primary">Save</button><span class="muted">Applies when the preview restarts.</span></div></form>`
  );
}
function providersBody() {
  const forms =
    state.kind === 'project'
      ? servicesForm(null)
      : state.sites
          .map(
            (site) =>
              `<details class="disclosure" data-section-key="services-${esc(site.id)}"${state.sites.length === 1 ? ' open' : ''}><summary>${esc(site.id)} · ${site.organization ? 'services of organization ' + esc(site.organization) : Object.keys((site.authoredMirage ?? site.mirage)?.localServices ?? {}).length + ' service(s) you run yourself'}</summary>${servicesForm(site)}</details>`,
          )
          .join('');
  return (
    '<p class="muted">Optional. Skip this unless your project calls outside services.</p>' +
    `<div class="title-row"><h3>Services you run yourself</h3>${note('Programs you start on this computer that your project calls, such as Azure Functions, Azurite or the Service Bus emulator. The preview never starts them; it checks that each one answers and shows the result in the simulator (Services). Where file columns and notes are stored is the storage setting under More settings below, not this list.', 'About services you run yourself')}</div>` +
    forms +
    `<p>${simLink('services', 'See which services the preview found and how they answer')}</p>` +
    settingEditor('providers')
  );
}
function identityForm(settings, site) {
  const dataverse = settings?.dataverse ?? {},
    key = site ? slug(site.id) : 'project',
    id = (name) => `identity-${key}-${name}`;
  const userPath = () => {
    if (site) return 'sites.' + String(site.id) + '.mirage.dataverse.users';
    return 'dataverse.users';
  };
  const userYaml = () => {
    let text = '';
    if (site) text = 'sites:\n  ' + String(site.id) + ':\n    mirage:\n      ';
    text +=
      'dataverse:\n' +
      (site ? '        ' : '  ') +
      'users:\n' +
      (site ? '          ' : '    ') +
      '- domainname: alex@example.test\n' +
      (site ? '            ' : '      ') +
      'fullname: Alex Example';
    return text;
  };
  const declared = [
    ['user', dataverse.users],
    ['app registration', dataverse.applications],
  ]
    .map(([word, items]) => `${(items ?? []).length} ${word}${(items ?? []).length === 1 ? '' : 's'}`)
    .join(' and ');
  return (
    organizationNote(site) +
    `<form class="form-grid" data-form="identity" id="identity-${key}" ${site ? 'data-site="' + esc(site.id) + '"' : ''}>` +
    `<div class="inline-fields">${check('Also serve the Web API over a secure (https) address', 'tls', dataverse.tls === true, id('tls'), 'For clients that refuse plain http. Turn the Web API itself on under What to run.')}${field('Secure port', 'tlsPort', dataverse.tlsPort ?? '', '0 picks a free port at every start.', 'number', { id: id('tls-port') })}</div>` +
    field(
      'Tenant ID',
      'tenantId',
      dataverse.tenantId ?? '',
      'The tenant id (a GUID) of the simulated organization. Leave it empty unless your scripts expect a specific one.',
      'text',
      { id: id('tenant') },
    ) +
    `<p class="muted small">Web API users and app registrations: add them in the simulator once the preview runs (the button below), where you also see their sign-in details. The settings file now declares ${esc(declared)} that exist from the very first start.</p>` +
    `<details class="disclosure"${site ? ' data-section-key="identity-users-' + esc(site.id) + '"' : ''}><summary>Users from the very first start (for developers)</summary><p class="muted small">Add them to the settings file under the Settings file stage, at <code>${esc(userPath())}</code>. Each user needs a sign-in name (domainname) and a display name (fullname):</p>` +
    `<pre class="ui-example" tabindex="0" aria-label="Example user and application configuration">${esc(userYaml())}</pre></details>` +
    '<div class="toolbar"><button type="submit" class="button primary">Save identity &amp; API</button></div></form>'
  );
}
function identityBody() {
  const forms =
    state.kind === 'project'
      ? identityForm(state.settings)
      : state.sites
          .map(
            (site) =>
              `<details class="disclosure" data-section-key="identity-${esc(site.id)}"><summary>${esc(site.id)} · secure address and tenant</summary>${identityForm(site.mirage ?? {}, site)}</details>`,
          )
          .join('');
  return (
    forms + `<p>${simLink('dataverse', 'Manage Web API users and app registrations')}</p>` + settingEditor('identity')
  );
}
function settingsBody() {
  let form = '<p>Edit the project document in Configuration below.</p>';
  if (state.kind === 'catalogue' && state.settings.browser) {
    const browser = state.settings.browser,
      doc = (key) => catalogueDoc(key);
    form =
      `<form class="form-grid" data-form="settings"><div class="inline-fields">${field('Folder that export paths start from', 'sourceRoot', state.settings.sourceRoot, 'Export folders in this file are relative to this folder, which is relative to the settings file. . means the project folder.' + (state.settings.resolvedSourceRoot ? ' Now: ' + state.settings.resolvedSourceRoot + ' (' + state.settings.provenance?.sourceRoot + ').' : ''), 'text', { id: 'settings-source-root' })}${choice('Default project', 'defaultSite', [['', 'Not set'], ...state.sites.map((site) => [site.id, site.id])], state.settings.defaultSite, 'settings-default-site', 'The project that commands and this page use when none is named.')}` +
      `${choice(
        'Browser for Lense',
        'browser',
        [
          ['msedge', 'Microsoft Edge'],
          ['chrome', 'Google Chrome'],
          ['chromium', 'Chromium'],
        ],
        browser.channel,
        'settings-browser',
        'Lense is the Paqvilo tool that shows your local files on your live website; this is the browser it opens. The local preview opens in any browser.',
      )}${choice(
        'Projects that start together',
        'portals',
        [
          ['selected', 'The default project'],
          ['all', 'All projects'],
        ],
        state.settings.portals,
        'settings-portals',
        'Which projects a development command starts when none is named.',
      )}</div><div class="row check-row"><label class="checkbox-line"><input name="liveReload" type="checkbox" ${state.settings.liveReload ? 'checked' : ''}>Reload the page when you save a file</label>${note('When you save a file of your export, the open page reloads by itself.', 'About reloading on save')}<label class="checkbox-line"><input name="panel" type="checkbox" ${state.settings.panel ? 'checked' : ''}>Show the Paqvilo panel on pages</label>${note('A small Paqvilo panel on each page shows which local files it uses.', 'About the Paqvilo panel')}` +
      check(
        'Include environments marked as holding real customer data when a command runs on all of them',
        'includeCaution',
        state.settings.includeCaution === true,
        'settings-include-caution',
        doc('includeCaution'),
      ) +
      '</div>' +
      `<details class="disclosure" data-section-key="settings-browser"><summary>Browser profile, debugging, agent and editor</summary>` +
      `<div class="inline-fields">${check('Run the browser without a window', 'headless', browser.headless === true, 'settings-headless', doc('browser.headless'))}${check('Bypass the page content security policy', 'bypassCSP', browser.bypassCSP === true, 'settings-bypass-csp', doc('browser.bypassCSP'))}${check('Expose the bounded Lense agent API', 'agentEnabled', state.settings.agent?.enabled === true, 'settings-agent', doc('agent.enabled'))}${check('Map overlaid resources to source files', 'sourceMaps', state.settings.sourceMaps === true, 'settings-source-maps', doc('sourceMaps'))}</div>` +
      `<div class="inline-fields">${field('Profile folder', 'profileDir', browser.profileDir ?? '', doc('browser.profileDir'), 'text', { id: 'settings-profile-dir' })}${field('Named profile', 'profile', browser.profile ?? '', doc('browser.profile'), 'text', { id: 'settings-profile' })}${field('Existing user data folder', 'userDataDir', browser.userDataDir ?? '', doc('browser.userDataDir'), 'text', { id: 'settings-user-data' })}${field('Profile directory', 'profileDirectory', browser.profileDirectory ?? '', doc('browser.profileDirectory'), 'text', { id: 'settings-profile-directory' })}</div>` +
      `<div class="inline-fields">${field('DevTools endpoint (cdpUrl)', 'cdpUrl', browser.cdpUrl ?? '', doc('browser.cdpUrl'), 'text', { id: 'settings-cdp' })}${field('Remote debugging port', 'debugPort', browser.debugPort ?? '', doc('browser.debugPort'), 'number', { id: 'settings-debug-port' })}${field('Editor command', 'editor', state.settings.editor ?? '', doc('editor'), 'text', { id: 'settings-editor' })}</div></details>` +
      '<div class="toolbar"><button type="submit" class="button primary">Save</button></div></form>';
  } else if (state.kind === 'project') {
    const settings = state.settings;
    form =
      `<form class="form-grid" data-form="project-settings" id="project-settings"><div class="inline-fields">${field('Locale ID (lcid)', 'lcid', settings.lcid ?? '', catalogueDoc('lcid') + ' Empty keeps the file value.', 'number', { id: 'project-lcid', placeholder: '1033' })}${field('State folder', 'stateDirectory', settings.stateDirectory ?? '', catalogueDoc('stateDirectory') + ' Empty keeps the file value.', 'text', { id: 'project-state-directory' })}` +
      `${choice(
        'Reload when sources change',
        'watch',
        [
          ['', 'Keep the file value'],
          ['true', 'true'],
          ['false', 'false'],
        ],
        settings.watch === undefined ? '' : String(settings.watch),
        'project-watch',
        catalogueDoc('watch'),
      )}</div><div class="toolbar"><button type="submit" class="button primary">Save project settings</button></div></form>`;
  }
  const overrides = Object.entries(state.settings.effective ?? {});
  return (
    form +
    (overrides.length
      ? `<p class="muted">${overrides.map(([key, setting]) => '<code>' + esc(key) + '</code> = ' + esc(setting.value) + ' · ' + esc(setting.origin) + ' overrides file defaults').join('<br>')}</p>`
      : '') +
    settingEditor('settings')
  );
}
function advancedBody() {
  const documents = Object.keys(state.layers).filter(
    (key) => key === 'shared' || key === 'personal' || key.startsWith('project:'),
  );
  const current = state.layers[yamlLayer] ? yamlLayer : layer,
    linked = Object.entries(state.layers).filter(([key]) => key.startsWith('project:'));
  const editorNote =
    'Use the full document for inline mapping, observed settings, packs and other supported settings. Invalid changes stay here until corrected; guided forms preserve unrelated configuration. The editor shows the document verbatim, as saved: it is the only place on this page that shows secrets and connection settings entries (elsewhere they appear as names only). A secrets protectedValue is machine-bound DPAPI ciphertext, not a secret value; secret values never belong in configuration.';
  return (
    `<form class="form-grid" data-form="yaml">${
      documents.length > 1
        ? choice(
            'Document',
            'yaml-layer',
            documents.map((key) => [key, `${key} · ${fileName(state.layers[key].file)}`]),
            current,
            'yaml-layer',
            'The shared and personal catalogue layers and linked Mirage project files.',
          )
        : ''
    }<div><label for="configuration-document">${esc(current)} configuration</label><p class="field-hint" id="configuration-document-help">${esc([localFileNote(state.layers[current]), editorNote].filter(Boolean).join(' '))}</p><textarea name="yaml" id="configuration-document" class="ui-mono yaml" aria-describedby="configuration-document-help" spellcheck="false">${esc(state.layers[current]?.text || '{}\n')}</textarea></div>` +
    '<div class="toolbar"><button type="submit" class="button primary">Validate & save document</button></div></form>' +
    (linked.length
      ? `<div class="title-row"><h3>Linked Mirage project files</h3>${note('Project-only keys of a target live in its sites.<id>.mirage.project file. Rows of the setting editor marked project:<target> save there.')}</div>${list(
          'linked-projects',
          linked.map(([key, item]) => ({ key, ...item })),
          [
            { label: 'Layer', render: (item) => `<code>${esc(item.key)}</code>` },
            { label: 'File', render: (item) => `<span class="code-text source-path">${esc(item.file)}</span>` },
            {
              label: 'Status',
              render: (item) => kit.badge(item.exists ? 'found' : 'missing', item.exists ? 'ok' : 'warn'),
            },
          ],
          { caption: 'Linked project files' },
        )}`
      : '') +
    settingEditor('advanced')
  );
}
function guidanceBody() {
  // The server writes each whole command (status.guide), so a file name of any spelling is safe to copy.
  const project = state.kind === 'project',
    guide = state.guide ?? {},
    run = esc(state.commands.prefix);
  const steps = [
    // The server names the project's npm script only when the project defines it (lense/command-hint.mjs).
    ['Install and check', `Run <code>${esc(state.commands.setup)}</code>.`],
    [
      'Scaffold or compare',
      (project ? '' : '<code>' + run + ' init --check</code> lists remaining scaffold tasks. ') +
        `<code>${run} mirage demo</code> copies the shipped example project.`,
    ],
    ['Inspect', `<code>${esc(guide.inspect)}</code>`],
    ['Generate data (optional)', `<code>${esc(guide.data)}</code>`],
    ...(project
      ? []
      : [
          [
            'Standalone project (optional)',
            `<code>${esc(guide.project)}</code>, then <code>${run} setup --project &lt;file&gt;</code>`,
          ],
        ]),
    [
      'Start a preview',
      project
        ? `<code>${esc(guide.preview)}</code>`
        : `<code>${esc(guide.preview)}</code> locally, or <code>${esc(guide.live)}</code> for an authorized environment`,
    ],
  ];
  // One row per guide: several keys can name the same document.
  const docs = [
    ...new Map(
      Object.entries(state.docs ?? {})
        .map(([key, link]) => ({
          key,
          ...(link && typeof link === 'object' ? link : { href: link, path: key, label: key }),
        }))
        .map((item) => [item.href ?? item.path, item]),
    ).values(),
  ];
  const featured = ['setupWorkspace', 'configuration', 'packs', 'simulation', 'personaCatalog', 'dataverseApi']
    .map((key) => docs.find((item) => item.key === key))
    .filter((item) => item?.href);
  // Each project (website) runs as a preview of its own: with several, the person picks the one to start, open or stop.
  const sites = state.kind === 'catalogue' ? state.sites : [],
    target = quickTarget();
  let choose = '';
  if (sites.length > 1) {
    const siteOptions = sites
      .map(
        (site) =>
          '<option value="' +
          esc(site.id) +
          '" ' +
          (site.id === target?.id ? 'selected' : '') +
          '>' +
          esc(site.id) +
          '</option>',
      )
      .join('');
    choose = `<label class="quick-target">Project <select id="run-site" class="compact-select">${siteOptions}</select></label>`;
  }
  const chooseHtml = choose
    ? '<p class="run-site">' +
      choose +
      ' <span class="muted small">Each website runs as a preview of its own.</span></p>'
    : '';
  return (
    `<div class="title-row"><h3>Run your project</h3></div>${chooseHtml}<div id="guidance-run" class="quick-run">${runHtml()}</div>` +
    requirementCheckMarkup() +
    `<p class="row">${simLink('capabilities', 'View simulation capabilities')} ${simLink('health', 'Open the live system map')}</p>` +
    `<details class="disclosure" data-section-key="commands"><summary>For developers: terminal commands</summary><div class="title-row"><h3>Commands for this configuration</h3>${note('Run these from ' + state.directory + ". Setup never deploys, synchronizes, installs, imports pack code or contacts a live portal. Lense browser actions can affect live data; follow the user's scope and let them handle sign-in and MFA. Paqvilo " + state.version + ": guide links open this release's tag (main for prereleases); the installed CLI --help and bundled docs describe the installed version.", 'About these commands')}</div>` +
    `<dl class="command-list">${steps.map(([title, text]) => '<dt>' + esc(title) + '</dt><dd>' + text + '</dd>').join('')}</dl>` +
    `<div class="toolbar">${featured.map((item) => '<a href="' + esc(item.href) + '" target="_blank" rel="noreferrer">' + esc(item.label) + ' ↗</a>').join('')}</div></details>` +
    `<details class="disclosure" data-section-key="docs-all"><summary>All guides (${docs.length})</summary>${list(
      'docs',
      docs,
      [
        {
          label: 'Guide',
          render: (item) =>
            item.href
              ? `<a href="${esc(item.href)}" target="_blank" rel="noreferrer">${esc(item.label)} ↗</a>`
              : esc(item.label),
        },
        { label: 'Repository path', render: (item) => `<code>${esc(item.path)}</code>` },
      ],
      { caption: 'Documentation', text: (item) => `${item.key} ${item.label} ${item.path}` },
    )}</details>`
  );
}
function requirementCheckMarkup() {
  return `<section class="section-gap" aria-labelledby="setup-check-title"><h3 id="setup-check-title">Check requirements</h3>
    <p id="setup-check-unavailable" class="muted small">Start the local preview to check which requirements it meets.</p>
    <form id="setup-check" class="form-grid" hidden>
      ${field('Requirement IDs or patterns', 'requires', requirementCheck.query, 'Separate entries with commas, such as table:account, connector:*. Leave blank to check all requirements.', 'text', { id: 'setup-requires' })}
      ${check('Strict mode', 'strict', requirementCheck.strict, 'setup-strict', 'Treat every unresolved requirement as blocking.')}
      <div class="toolbar"><button type="submit" class="button">Check requirements</button></div>
    </form>
    <div id="setup-check-result" tabindex="-1"></div></section>`;
}
function requirementResult() {
  const { report, error, request: checking } = requirementCheck;
  if (checking) return '<p class="quick-busy" role="status">Checking preview requirements…</p>';
  if (error) return `<p class="quick-error" role="alert">${esc(error)}</p>`;
  if (!report) return '';
  const { summary, requirements } = report;
  return (
    `<p role="status">${esc(summary.total)} checked · ${esc(summary.satisfied)} satisfied · ${esc(summary.blocking)} blocking</p>` +
    list(
      'setup-requirements',
      requirements,
      [
        { label: 'Requirement', render: (item) => `<code>${esc(item.id)}</code>` },
        { label: 'Status', render: (item) => kit.badge(item.status, item.blocking ? 'bad' : 'neutral') },
        { label: 'Details', render: (item) => esc(item.message ?? '') },
      ],
      { caption: 'Preview requirements' },
    )
  );
}
function syncRequirementCheck(force = false) {
  const form = $('#setup-check');
  if (!form) return;
  const available = Boolean(liveBase() && (quickSession()?.ready || state.runtime?.product === 'Mirage'));
  form.hidden = !available;
  $('#setup-check-unavailable').hidden = available;
  if (available) form.querySelector('button[type=submit]').disabled = Boolean(requirementCheck.request);
  else if (requirementCheck.request || requirementCheck.report || requirementCheck.error) {
    requirementCheck.request?.abort();
    Object.assign(requirementCheck, { request: null, report: null, error: '' });
    force = true;
  }
  const host = $('#setup-check-result');
  if (force || !rendered.has(host)) {
    const html = requirementResult();
    host.innerHTML = html;
    rendered.set(host, html);
  }
}
async function checkRequirements(form) {
  const base = liveBase();
  if (!base || requirementCheck.request) return;
  const data = new FormData(form);
  const requires = data.get('requires');
  requirementCheck.query = typeof requires === 'string' ? requires : '';
  requirementCheck.strict = data.has('strict');
  const filters = new URLSearchParams();
  for (const value of requirementCheck.query.split(/[\s,]+/).filter(Boolean)) filters.append('requires', value);
  if (requirementCheck.strict) filters.set('strict', 'true');
  const query = liveQuery(filters);
  const controller = (requirementCheck.request = new AbortController());
  syncRequirementCheck(true);
  try {
    const report = await request(`${base}/preflight${query}`, { signal: controller.signal });
    if (!controller.signal.aborted) {
      requirementCheck.report = report;
      requirementCheck.error = '';
    }
  } catch (error) {
    if (!controller.signal.aborted) requirementCheck.error = `Could not check requirements. ${error.message}`;
  } finally {
    if (requirementCheck.request === controller) {
      requirementCheck.request = null;
      syncRequirementCheck(true);
      $('#setup-check-result')?.focus({ preventScroll: true });
    }
  }
}
const providerHelp = () =>
  PROVIDER_KEYS.map(
    (name) => HELP['setup.providers.' + name] && `${name}: ${HELP['setup.providers.' + name].intro}`,
  ).filter(Boolean);

function renderNavigation(runtime, portalUrl, admin) {
  const navigation = $('#runtime-navigation');
  navigation.hidden = !runtime;
  let navigationHtml = '';
  if (runtime) {
    navigationHtml = '<div class="nav-label area-label">RUNNING PREVIEW</div>';
    if (portalUrl) navigationHtml += '<a class="nav-item" href="' + esc(portalUrl) + '">← Back to portal</a>';
    if (admin) {
      navigationHtml += '<a class="nav-item" href="' + esc(admin) + '">Administration</a>';
      if (runtime.kind !== 'dataverse-api')
        navigationHtml +=
          '<a class="nav-item" href="' + esc(runtime.links?.modelDriven ?? '/main.aspx') + '">Model-driven apps</a>';
    }
  }
  navigation.innerHTML = navigationHtml;
}
function renderRuntimeShell(runtime, portalUrl, admin) {
  const openSimulator = $('#open-simulator'),
    openPortal = $('#open-portal'),
    area = $('#area-simulator');
  openSimulator.hidden = !admin;
  if (admin) openSimulator.href = admin;
  openPortal.hidden = !portalUrl;
  if (portalUrl) openPortal.href = portalUrl;
  if (admin) {
    area.href = admin;
    area.removeAttribute('aria-disabled');
  } else {
    area.removeAttribute('href');
    area.setAttribute('aria-disabled', 'true');
  }
  area.querySelector('.muted').hidden = Boolean(admin);
  if (runtime) {
    let setupState = String(runtime.product) + ' preview running';
    if (runtime.site) setupState += ' · ' + String(runtime.site);
    $('#setup-state').textContent = setupState;
  } else $('#setup-state').textContent = 'Local configuration';
  $('#scope').textContent = state.directory;
  $('.setup-location').hidden = !state.directory;
}
function renderViewSelection() {
  document.body.dataset.setupView = view;
  for (const button of document.querySelectorAll('[data-view]'))
    button.setAttribute('aria-pressed', String(button.dataset.view === view));
}
// An inherited row can be overridden here, but renaming it would copy values into the wrong file.
function protectInheritedName(input, mine, source) {
  input.readOnly = true;
  if (!mine) {
    const row = input.closest('.environment-editor,.profile-editor');
    row.querySelector('[data-remove-service],[data-remove-profile],[data-remove-env]').disabled = true;
  }
  document.getElementById(input.id + '-help').textContent = mine
    ? `This name also appears in ${source}. Rename it in the Settings file editor.`
    : `This entry comes from ${source}. Rename or remove it there.`;
}
function protectFormRows(form, names, key, selector, defaults = {}) {
  const other = layer === 'shared' ? 'personal' : 'shared';
  const owned = new Set(names[layer][key]);
  const foreign = new Set(names[other][key]);
  for (const input of form.querySelectorAll(selector)) {
    if (key === 'environments' && names.overrides.includes(input.value)) {
      protectInheritedName(input, false, 'an environment variable');
      continue;
    }
    const mine = owned.has(input.value);
    const theirs = foreign.has(input.value);
    if (mine && !theirs && !Object.hasOwn(defaults, input.value)) continue;
    protectInheritedName(input, mine, theirs ? `the ${other} settings file` : 'project defaults');
  }
}
function protectRowNames() {
  for (const form of document.querySelectorAll('[data-form=files],[data-form=services],[data-form=environments]')) {
    const names = state.sites.find((site) => site.id === form.dataset.site)?.rowNames;
    if (!names) continue;
    const defaults = state.settings.defaults;
    if (form.dataset.form === 'files')
      protectFormRows(form, names, 'profiles', '[name=profile-id]', defaults?.mirage?.deploymentProfiles?.profiles);
    else if (form.dataset.form === 'environments')
      protectFormRows(form, names, 'environments', '[name=env-id]', defaults?.environments);
    else protectFormRows(form, names, 'services', '[name=svc-id]');
  }
}
function renderView(created, personal, opened) {
  rememberUiOpen($('#content'));
  const afterCreate = (body) =>
    created ? body : kit.notice('Create the configuration above first; this stage edits it.', 'neutral');
  const rail = $('#stage-rail');
  rail.hidden = !(state.stages ?? []).length;
  rail.innerHTML = railHtml();
  renderViewSelection();
  syncShell();
  if (view === 'quick') {
    $('#breadcrumb').textContent = 'Quick setup';
    const html = quickHtml();
    $('#content').innerHTML =
      datalists() +
      (discoveryError ? kit.notice(discoveryError, 'warn') : '') +
      `<section id="quick" class="panel quick" aria-label="Quick setup">${html}</section>`;
    rendered.set($('#quick'), html);
    applyUiOpen($('#content'));
    afterSystem();
    if (state.canEdit === false)
      for (const button of document.querySelectorAll('#content form[data-form] button[type=submit]'))
        button.disabled = true;
    return;
  }
  $('#content').innerHTML =
    datalists() +
    (discoveryError ? kit.notice(discoveryError, 'warn') : '') +
    `<section id="overview" class="panel overview-strip" aria-label="Project status">${overviewBody(personal)}</section>` +
    [
      stage('system', opened, {
        title: 'Your system at a glance',
        help: sectionHelp(
          'the system map',
          'Planned from configuration, or live from the running preview (refreshed every 5 seconds while this section is open and the tab is visible).',
          'system',
        ),
        badge: systemBadge(),
        body: `<div id="system-body">${systemBody()}</div>`,
      }),
      stage('runtime-configuration', opened, {
        title: 'What to run',
        help: sectionHelp(
          'what to run',
          'Choose what runs in the preview, and what happens to records you change there. Test users and app secrets of a running preview are managed in the simulator (Administration → Organization identity & API).',
          'runtime',
        ),
        body: afterCreate(runtimeBody()),
      }),
      stage('portals', opened, {
        title: 'Exported files',
        help: sectionHelp(
          'exported files',
          'Every folder and file your project is built from: website exports (one project each), Solutions, canvas apps, scripts, deployment profiles and code apps.',
          'sources',
        ),
        body: afterCreate(portalsBody()),
      }),
      stage('packs', opened, {
        title: 'Sample data',
        help: sectionHelp(
          'sample data',
          'Files of your project that fill tables with example records, and whether the running preview loaded them.',
          'packs',
        ),
        body: afterCreate(packsBody()),
      }),
      stage('environments', opened, {
        title: 'Live environments (optional)',
        help: sectionHelp(
          'live environments',
          'Only for Lense, which shows your local files on your live website. The local preview does not use these addresses.',
          'environments',
        ),
        body: afterCreate(environmentsBody()),
      }),
      stage('personas', opened, {
        title: 'Test people & sign-in',
        help: sectionHelp('test people and sign-in', SCENARIOS_TEXT, 'personas'),
        body: afterCreate(personasBody()),
      }),
      stage('providers', opened, {
        title: 'Outside services (advanced)',
        help: kit.info({
          label: 'About connections and services',
          text: [
            'Optional. Skip this unless your project calls outside services.',
            helpText('setup.providers'),
            state.kind === 'catalogue'
              ? "Some provider keys are project-only: their rows are marked project:<target> and save to that target's linked Mirage project file."
              : '',
          ]
            .filter(Boolean)
            .join(' '),
          steps: providerHelp(),
          docs: HELP['setup.providers']?.doc ? [kit.docLink(HELP['setup.providers'].doc, state.docs)] : [],
        }),
        body: afterCreate(providersBody()),
      }),
      stage('identity', opened, {
        title: 'Web API access (advanced)',
        help: sectionHelp(
          'web API access',
          'Optional. Only for scripts and tests that call the Web API. Users and app secrets of a running preview are managed in the simulator (Administration → Organization identity & API); the settings file holds references only.',
          'identity',
        ),
        body: afterCreate(identityBody()),
      }),
      stage('settings', opened, {
        title: 'Project settings',
        help:
          state.kind === 'project'
            ? note(
                'Project-wide settings of this Mirage project file: locale, state folder and source watching. Saves apply on the next start.',
                'About project settings',
              )
            : note(
                'Defaults for terminal commands and Lense: where export paths start, the default project and the browser. The local preview works with these defaults. Shell PAQVILO_* variables and .env values override them. Saves apply on the next start.',
                'About project settings',
              ),
        body: afterCreate(settingsBody()),
      }),
      stage('advanced', opened, {
        title: 'Settings file (for developers)',
        help: note(
          'The whole settings file as text, for settings this page has no form for.',
          'About the settings file',
        ),
        body: advancedBody(),
      }),
      stage('guidance', opened, {
        title: 'Start & check',
        help: sectionHelp(
          'start and check',
          'Start the preview and open your website and apps, then check what the project needs. Terminal commands for developers are at the end.',
          'start',
        ),
        body: guidanceBody(),
      }),
    ].join('');
  protectRowNames();
  rememberSavedForms($('#content'));
  applyUiOpen($('#content'));
  afterSystem();
  syncRequirementCheck();
  if (state.canEdit === false)
    for (const button of document.querySelectorAll('#content form[data-form] button[type=submit]'))
      button.disabled = true;
}
function render() {
  const runtime = state.runtime,
    portalUrl =
      runtime?.links?.powerPages ??
      runtime?.portalUrl ??
      (runtime?.product === 'Mirage' && (!runtime.kind || runtime.kind === 'power-pages') ? '/' : null),
    simUrl = runtime?.portalUrl ? new URL('/_sim/', new URL(runtime.portalUrl, location.href)).href : '/_sim/',
    admin = runtime?.product === 'Mirage' ? (runtime.links?.administration ?? simUrl) : null;
  renderNavigation(runtime, portalUrl, admin);
  // Shell: top bar actions, the AREAS switch and the sidebar status follow the running preview.
  renderRuntimeShell(runtime, portalUrl, admin);
  const created = state.layers.shared.exists;
  const personal = state.layers.personal;
  if (!personal) layer = 'shared';
  specs.clear();
  lists.clear();
  // First render: the system map, the stage with the next step and the hash target are open (plus a project's runtime form).
  const next = (state.stages ?? []).find((item) => item.status === 'next');
  const nextSections = next
    ? state.findings
        .filter((item) => next.findings?.includes(item.code))
        .map((item) => String(item.section ?? '').slice(1))
    : [];
  nextSection = next && sectionOf(next) !== 'overview' ? sectionOf(next) : null;
  $('#breadcrumb').textContent = next ? next.title : 'Overview';
  const opened = new Set([
    !matchMedia('(max-width: 759px)').matches && 'system',
    nextSection,
    ...nextSections,
    state.kind === 'project' && 'runtime-configuration',
    fragmentId(),
  ]);
  renderView(created, personal, opened);
}
$('#content').addEventListener('input', (event) => {
  const target = event.target;
  if (target.matches('[data-table-search]')) {
    const key = target.dataset.tableSearch;
    pagers[key] = { ...pagers[key], search: target.value, page: 1 };
    return rerenderTable(key, true);
  }
  if (target.name === 'profile-id') {
    const choiceInput = target.closest('.profile-editor')?.querySelector('[data-profile-default]');
    if (choiceInput) choiceInput.value = target.value.trim();
    refreshProfileHint(target.form);
  }
  if (target.matches('input[name=preset]') && target.form.elements.presetConfiguration)
    target.form.elements.presetConfiguration.checked = false;
  if (!['layer', 'yaml-layer', 'run-site', 'quick-site'].includes(target.id))
    target.closest('form[data-form]')?.classList.add('is-changed');
  if (target.id === 'setup-requires') requirementCheck.query = target.value;
  if (target.id === 'setup-strict') requirementCheck.strict = target.checked;
});
function handleQuickSiteChange(target) {
  if (target.id !== 'quick-site') return false;
  if (!allowDiscard('Discard unsaved changes and select another project?')) {
    target.value = quickTarget()?.id ?? '';
    return true;
  }
  quickSite = target.value;
  quickEditing = null;
  resetRuntimeReadings();
  refreshQuick('edit');
  void pollDashboard();
  void loadRuntimeInfo().then(() => refreshQuick());
  return true;
}
function handleRunSiteChange(target) {
  if (target.id !== 'run-site') return false;
  quickSite = target.value;
  resetRuntimeReadings();
  liveChanged();
  renderPreservingContext();
  void pollDashboard();
  void loadRuntimeInfo().then(() =>
    whenReleased(() => {
      // as in setView: a draft started meanwhile, or a save under way, is not replaced
      if (quickSite === target.value && !pending && !$('#folder-picker').open) renderPreservingContext();
    }),
  );
  return true;
}
function handleFoundWebsiteChange(target) {
  if (target.name !== 'found-website') return;
  const form = target.closest('form'),
    name = form.querySelector('[name=id]');
  if (name && target.dataset.name) name.value = target.dataset.name;
  form.querySelector('[name=source]').closest('.pick-field').hidden = Boolean(target.value);
}
function handleRuntimePartChange(target) {
  if (!['part', 'use-found'].includes(target.name)) return;
  const form = target.closest('form'),
    ticked = (name) => Boolean(form.querySelector(`input[name="part"][value="${name}"]:checked`));
  const show = (selector, on) => {
    const node = form.querySelector(selector);
    if (node) node.hidden = !on;
  };
  show('[data-app-choice]', ticked('modelDriven'));
  show('[data-api-port]', ticked('api'));
  const usingFound = form.querySelector('[name="use-found"]:checked') && quick?.candidates?.portals?.length;
  show('[data-portal-source]', ticked('website') && !usingFound);
  show('[data-add-website]', ticked('website'));
  show('[data-website-model]', ticked('website'));
}
/* NOSONAR */ function handleLayerChange(target, yaml = false) {
  if (target.id !== (yaml ? 'yaml-layer' : 'layer')) return;
  if (yaml ? !Object.hasOwn(state.layers, target.value) : !['shared', 'personal'].includes(target.value)) return;
  if (
    !allowDiscard(
      yaml
        ? 'Discard unsaved form changes and open another document?'
        : 'Discard unsaved form changes and switch configuration layer?',
    )
  ) {
    if (yaml) {
      if (state.layers[yamlLayer]) target.value = yamlLayer;
      else target.value = layer;
    } else target.value = layer;
    return;
  }
  if (yaml) yamlLayer = target.value;
  else {
    layer = target.value === 'personal' ? 'personal' : 'shared';
    yamlLayer = null;
  }
  renderPreservingContext();
}
// Address and variable are distinct drafts despite sharing the same input on screen.
const otherServiceAddress = new WeakMap();
// A folder pasted from "Copy as path" is saved without its quotes. On Windows only: elsewhere they can belong to a name.
function handleCopiedPath(target) {
  if (!target.matches('.pick-field input, .pick-field textarea, [name=sourceRoot]')) return;
  if (!/^(?:[a-z]:|\\\\)/i.test(state.directory)) return;
  const text = target.value.split('\n').map(quickUi.copiedPath).join('\n');
  if (text === target.value) return;
  target.value = text;
  target.dispatchEvent(new Event('input', { bubbles: true }));
}
function handleContentChange(event) {
  const target = event.target;
  handleCopiedPath(target);
  if (target.matches('[name=svc-kind]')) {
    const row = target.closest('[data-service]');
    const bus = target.value === 'service-bus';
    if (row.querySelector('[data-service-probe]').hidden !== bus) {
      const address = row.querySelector('[name=svc-address]'),
        previous = address.value;
      address.value = otherServiceAddress.get(address) ?? '';
      otherServiceAddress.set(address, previous);
    }
    row.querySelector('[data-service-browser]').hidden = target.value !== 'http';
    row.querySelector('[data-service-probe]').hidden = bus;
    row.querySelector('[data-service-address-label]').textContent = bus
      ? 'Connection string variable'
      : 'Service address';
    row.querySelector('[data-service-address-help]').textContent = bus ? SERVICE_BUS_HELP : SERVICE_ADDRESS_HELP;
  }
  if (target.matches('[data-table-size]')) {
    const key = target.dataset.tableSize;
    pagers[key] = { ...pagers[key], size: Number(target.value), page: 1 };
    return rerenderTable(key);
  }
  if (!['layer', 'yaml-layer', 'run-site', 'quick-site'].includes(target.id))
    target.closest('form[data-form]')?.classList.add('is-changed');
  if (target.matches('select[name=preset]')) {
    const active = runtimeFor(quickUi.targetOf(state, target.form.dataset.site ?? quickTarget()?.id));
    const selected = quickUi.presetChoices(active).find((item) => item.id === target.value);
    target.form.querySelector('[data-preset-details]').innerHTML = quickUi.presetDetails(esc, selected);
    if (target.value && !target.form.elements.presetMode.value) target.form.elements.presetMode.value = 'bootstrap';
  }
  if (handleQuickSiteChange(target)) return;
  // The chosen project drives the stage marks and every simulator link on the page, so it all repaints.
  if (handleRunSiteChange(target)) return;
  handleFoundWebsiteChange(target);
  handleRuntimePartChange(target);
  handleLayerChange(target);
  handleLayerChange(target, true);
}
$('#content').addEventListener('change', handleContentChange);
function handleQuickEditClick(target) {
  const quickEdit = target.closest('[data-quick-edit]');
  // In All settings, Choose starting data goes to the Starting data field of Sample data.
  if (quickEdit && view !== 'quick' && quickEdit.dataset.quickEdit === 'data' && quickTarget()) {
    const id = `data-${slug(quickTarget().project ? 'project' : quickTarget().id)}-preset`;
    reveal(id, true);
    document.getElementById(id)?.focus({ preventScroll: true });
    return true;
  }
  if (quickEdit) {
    if (view !== 'quick' && !setView('quick')) return true;
    if (!quickEdit.dataset.quickEdit) {
      finishQuickEdit(quickEdit.closest('.quick-step')?.id);
      return true;
    }
    if (!allowDiscard('Discard unsaved changes and edit a different step?')) return true;
    quickEditing = quickEdit.dataset.quickEdit;
    refreshQuick('edit');
    const step = quickEditing ? document.getElementById(`quick-${quickEditing}`) : null;
    step?.querySelector('input:not([type=hidden]), select, button')?.focus({ preventScroll: true });
    step?.scrollIntoView({ block: 'nearest' });
    return true;
  }
  return false;
}
function appendRows(list, html, field) {
  const index = list.childElementCount;
  list.insertAdjacentHTML('beforeend', html);
  list.closest('form').classList.add('is-changed');
  list.children[index].querySelector(field).focus();
}
function removeRow(row, field, add) {
  const form = row.closest('form');
  const next = row.nextElementSibling?.querySelector(field) ?? form.querySelector(add);
  row.remove();
  form.classList.add('is-changed');
  next.focus();
}
function handlePickAndProfileClick(target) {
  const pick = target.closest('[data-pick-folder]');
  if (pick) {
    openPicker(pick.dataset.pickFolder, pick);
    return true;
  }
  const pickFile = target.closest('[data-pick-file]');
  if (pickFile) {
    openPicker(`${pickFile.dataset.pickFile}-file`, pickFile);
    return true;
  }
  const codeApps = target.closest('form')?.querySelector('[data-code-apps]');
  if (target.closest('[data-add-code-app]') && codeApps) {
    appendRows(codeApps, codeAppRow(), '[name=code-name]');
    return true;
  }
  if (target.closest('[data-remove-code-app]')) {
    removeRow(target.closest('[data-code-app]'), '[name=code-name]', '[data-add-code-app]');
    return true;
  }
  const profiles = target.closest('form')?.querySelector('[data-profiles]');
  if (target.closest('[data-add-profile]') && profiles) {
    appendRows(profiles, profileRow(profiles.dataset.key), '[name=profile-id]');
    return true;
  }
  if (target.closest('[data-remove-profile]')) {
    const form = target.closest('form');
    removeRow(target.closest('.profile-editor'), '[name=profile-id], [data-profile-default]', '[data-add-profile]');
    if (!form.querySelector('[name=profile-default]:checked'))
      form.querySelector('[name=profile-default]:not([data-profile-default])').checked = true;
    refreshProfileHint(form);
    return true;
  }
  const foundProfiles = target.closest('[data-add-found-profiles]');
  if (foundProfiles && profiles) {
    const rows = JSON.parse(foundProfiles.dataset.addFoundProfiles)
      .map((item) => profileRow(profiles.dataset.key, item.name, { pages: { source: item.file } }))
      .join('');
    appendRows(profiles, rows, '[name=profile-id]');
    refreshProfileHint(profiles.closest('form'));
    return true;
  }
  if (target.closest('[data-folder-remove]')) {
    removeRow(target.closest('li'), '[data-folder-remove]', '[data-pick-folder=solution]');
    return true;
  }
  const previewButton = target.closest('[data-preview]');
  if (previewButton) {
    void previewAction(previewButton.dataset.preview, previewButton.dataset.previewPid);
    return true;
  }
  return false;
}
function handleEnvironmentAndServiceClick(target) {
  if (target.closest('[data-add-env]')) {
    const form = target.closest('form');
    appendRows(form.querySelector('[data-environments]'), envRow('', {}, form.dataset.site), '[name=env-id]');
  }
  if (target.closest('[data-remove-env]')) {
    removeRow(target.closest('.environment-editor'), '[name=env-id]', '[data-add-env]');
  }
  if (target.closest('[data-add-service]')) {
    appendRows(target.closest('form').querySelector('[data-services]'), serviceRow(), '[name=svc-id]');
  }
  if (target.closest('[data-remove-service]')) {
    removeRow(target.closest('[data-service]'), '[name=svc-id]', '[data-add-service]');
  }
}
function handleTableAndNodeClick(target) {
  const page = target.closest('[data-table-page]');
  if (page) {
    const key = page.dataset.tablePage;
    pagers[key] = { ...pagers[key], page: Math.max(1, (pagers[key]?.page ?? 1) + Number(page.dataset.delta)) };
    rerenderTable(key);
    return true;
  }
  const copy = target.closest('[data-copy]');
  if (copy) {
    copyCommand(copy.dataset.copy);
    return true;
  }
  if (target.closest('[data-drawer-close]')) {
    const id = nodeId;
    nodeId = null;
    const slot = $('#dashboard-node-detail');
    if (slot) slot.innerHTML = '';
    if (id) document.querySelector(`[data-node="${CSS.escape(id)}"]`)?.focus();
    return true;
  }
  const node = target.closest('[data-node]');
  if (node) showNode(node.dataset.node);
  return Boolean(node);
}
$('#content').addEventListener('click', (event) => {
  const target = event.target;
  if (target.closest('[data-reload-draft]')) return reloadDraft(target.closest('form'));
  if (target.closest('[data-retry-setup]')) return void load();
  if (handleQuickEditClick(target)) return;
  if (handlePickAndProfileClick(target)) return;
  handleEnvironmentAndServiceClick(target);
  handleTableAndNodeClick(target);
});
function setupDisclosure(button, region) {
  const set = (open) => {
    region.classList.toggle('is-open', open);
    button.setAttribute('aria-expanded', String(open));
  };
  button.addEventListener('click', () => set(button.getAttribute('aria-expanded') === 'false'));
  document.addEventListener('click', (event) => {
    if (!region.contains(event.target)) set(false);
  });
  region.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && button.getAttribute('aria-expanded') === 'true' && button.offsetWidth) {
      set(false);
      button.focus();
    }
  });
  return set;
}
const setSetupNav = setupDisclosure($('#setup-menu'), $('.sidebar'));
const setSetupActions = setupDisclosure($('#setup-actions-toggle'), $('.topbar'));
$('#content').addEventListener('keydown', (event) => {
  const node = event.target.closest?.('[data-node]');
  if (node && (event.key === 'Enter' || event.key === ' ')) {
    event.preventDefault();
    showNode(node.dataset.node);
  }
});
// details 'toggle' does not bubble: capture it to remember kit section state and to start live polling when the map opens.
$('#content').addEventListener(
  'toggle',
  (event) => {
    if (event.target.dataset?.sectionKey === 'quick-map' && event.target.open !== quickMapOpen) {
      quickMapOpen = event.target.open;
      if (quickMapOpen) refreshQuick('status');
      return;
    }
    const key = event.target.dataset?.uiSection;
    if (key) uiOpen.set(key, event.target.open);
    if (event.target.id === 'system' && event.target.open) void pollDashboard();
  },
  true,
);
function openLinkedDocument(key) {
  if (!key || !state?.layers[key] || key === (state.layers[yamlLayer] ? yamlLayer : layer)) return true;
  if (!allowDiscard('Discard unsaved form changes and open another document?')) return false;
  yamlLayer = key;
  renderPreservingContext();
  return true;
}
document.addEventListener('click', (event) => {
  // An (i) button shows its guidance on focus; inside a section summary or a label it must not toggle the section or the control.
  const info = event.target.closest?.('.ui-info-button');
  if (info) {
    event.preventDefault();
    info.focus({ preventScroll: true });
    return;
  }
  const switcher = event.target.closest?.('[data-view]');
  if (switcher) return setView(switcher.dataset.view);
  const link = event.target.closest?.('a[href^="#"]');
  if (!link) return;
  const href = link.getAttribute('href');
  const id = fragmentId(href);
  // A Quick setup link into All settings, and the stage rail, switch to All settings first.
  if (
    state &&
    view === 'quick' &&
    /* NOSONAR: hasAttribute ignores inherited dataset properties */ (link.hasAttribute('data-quick-all') ||
      isAllSection(id)) &&
    !setView('all')
  )
    return event.preventDefault();
  // Links to a document (a linked-project finding, a references-only row) open it in the YAML editor first.
  if (!openLinkedDocument(link.dataset.yamlLayer)) return event.preventDefault();
  if (href === '#main' || !id || !document.getElementById(id)) return;
  event.preventDefault();
  if (location.hash !== href) history.pushState(null, '', href);
  if (link.closest('#setup-nav')) setSetupNav(false);
  reveal(id, true, true);
});
globalThis.addEventListener('hashchange', () => {
  const id = fragmentId();
  if (view === 'quick' && isAllSection(id) && !setView('all')) return;
  if (id !== 'main') reveal(id, true);
});
// A tooltip near the right edge opens leftwards, so it never widens the page; near the bottom it opens upwards.
for (const type of ['mouseover', 'focusin'])
  document.addEventListener(type, (event) => {
    const holder = event.target.closest?.('.ui-info'),
      box = holder?.getBoundingClientRect();
    if (holder) {
      const edge = document.documentElement.clientWidth;
      holder.classList.toggle('is-end', box.left > edge / 2);
      holder.classList.toggle('is-up', box.bottom > window.innerHeight - 280 && box.top > 280);
      holder.classList.remove('is-dismissed');
    }
  });
document.addEventListener('keydown', (event) => {
  const info = event.target.closest?.('.ui-info');
  if (event.key === 'Escape' && info) {
    info.querySelector('.ui-info-button').focus({ preventScroll: true });
    info.classList.add('is-dismissed');
  }
});
document.addEventListener('visibilitychange', () => {
  void pollPreview();
  void pollDashboard();
});
// A page restored from the browser history shows old state: read it again.
window.addEventListener('pageshow', (event) => {
  if (event.persisted) void load();
});
setInterval(pollDashboard, 5000);
setInterval(() => pollPreview(), 5000);
// ---- Form submissions: one handler per data-form. A handler saves itself, or returns the edits to save.
function nothingChanged(form, reason) {
  form.classList.remove('is-changed');
  notice(`Nothing to save: ${reason}.`);
}
const SUBMIT = {
  async 'source-profile'({ form, id, site, value, save }) {
    const environment = form.dataset.key || null;
    const profile = value('profile');
    const row = site.sourceChoices.rows.find((item) => item.environment === environment);
    if (row.override === profile) return nothingChanged(form, 'that personal source choice is already saved');
    await save({ layer: 'personal', sourceChoice: { site: id, environment, profile } });
  },
  async 'quick-create'({ data, value, save }) {
    const name = value('name');
    if (!identifier(name)) throw new Error('Use a project name made of letters, numbers, underscores or hyphens.');
    layer = 'shared';
    // Written as one guided edit per top-level key, so the new file is plain block YAML.
    const created = quickUi.createDocument({
      parts: chosenParts(data),
      name,
      project: state.kind === 'project',
      candidates: quick?.candidates,
      port: quick?.port ?? 8787,
      ports: quick?.ports ?? [],
      websites: quickUi.chosenWebsites(data, quick?.candidates),
      websitePath: value('portal-path'),
      dataModelOf: quickUi.chosenDataModel(data),
      packPaths: data.getAll('pack').map(String),
      apiPort: quick?.apiPort ?? null,
    });
    if (await save({ operations: Object.entries(created).map(([key, value]) => ({ op: 'set', path: [key], value })) }))
      notice(
        `Created ${fileName(state.layers.shared.file)} in ${state.directory}. Check the folders it uses in step 2.`,
      );
  },
  'quick-kind'(context) {
    const parts = chosenParts(context.data);
    context.edits.push(...quickUi.partsEdits(quickTarget(), parts, quick?.candidates));
    if (state.kind === 'project') projectPortalEdits(context, quickUi.kindFor(parts));
    return quickSave(context.edits, context.save);
  },
  'quick-files'(context) {
    const { data, value, save, edits } = context;
    const target = quickTarget(),
      website = value('website') || value('website-other'),
      dataModel = data.has('data-model') ? value('data-model') : undefined,
      solutions = data.getAll('solution').map(String);
    if (target.parts.website && !website) throw new Error('Choose the folder of your website export.');
    if (quickUi.needsSolutions(target.parts) && !solutions.length)
      throw new Error('Choose at least one Solution folder: your apps are built from it.');
    if (target.project) {
      if (target.parts.website)
        setPortalSource(
          state.sites.find((site) => site.id === target.id),
          website,
          context,
        );
      projectSolutionEdits(context, quickUi.selectedSolutions(target.solutionRoots, solutions));
      return quickSave(edits, save);
    }
    return quickSave(quickUi.filesEdits(target, { website, solutions, dataModel, layer }), save);
  },
  'quick-data': (context) => {
    const { data, value } = context;
    const edits = quickUi.dataEdits(quickTarget(), {
      ...startupFields(context),
      packs: data.getAll('pack').map(String),
      level: value('level'),
    });
    return quickSave(edits, () => saveData(context, edits));
  },
  yaml({ data, form, save }) {
    const current = state.layers[yamlLayer] ? yamlLayer : layer;
    if (form.elements.yaml.defaultValue !== (state.layers[current]?.text || '{}\n').replace(/\r\n?/g, '\n'))
      throw new Error(
        'Another form saved changes to this document. Copy your draft, refresh status, then apply your edits to the updated document.',
      );
    return save({ text: String(data.get('yaml')), layer: current });
  },
  template({ value, save }) {
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/i.test(value('id')))
      throw new Error('Use a target name of 1-63 letters, numbers or hyphens.');
    layer = 'shared';
    return save({ template: value('template'), values: { id: value('id'), root: value('root') }, layer: 'shared' });
  },
  setting({ form, data, save }) {
    const spec = specs.get(form.dataset.spec);
    if (!spec) throw new Error('Refresh status before saving this setting.');
    const { item, target } = spec,
      raw = String(data.get('value') ?? ''),
      text = raw.trim();
    // Rows without a shown current value, or with references only, render no form; refuse a stale one too.
    if (!target.known || referencesOnly(item, target.value))
      return notice(
        `Edit ${item.key} in the Settings file section; this page does not replace values it shows as references only.`,
        true,
      );
    const edit = makeSettingEdit(item, target, raw, text);
    if (!edit) return nothingChanged(form, `${item.key} is unchanged`);
    if (edit.op === 'delete' && target.value === undefined) return nothingChanged(form, `${item.key} is not set here`);
    if (edit.value !== undefined && JSON.stringify(edit.value) === JSON.stringify(target.value))
      return nothingChanged(form, `${item.key} is unchanged`);
    return save({ operations: [edit], layer: target.layer });
  },
  personas({ id, site, value, edits, save }) {
    const mirage = site.mirage ?? {},
      prefix = ['sites', id, 'mirage'],
      max = number(value('maxInstances'), 'Isolated persona contexts');
    if (max !== undefined && (!Number.isInteger(max) || max < 0 || max > 32))
      throw new Error('Isolated persona contexts must be a whole number from 0 to 32.');
    update(edits, [...prefix, 'personaContexts', 'maxInstances'], max, mirage.personaContexts?.maxInstances);
    update(
      edits,
      [...prefix, 'identityProvider', 'presentation'],
      value('presentation') || undefined,
      mirage.identityProvider?.presentation,
    );
    update(
      edits,
      [...prefix, 'identityProvider', 'title'],
      value('title') || undefined,
      mirage.identityProvider?.title,
    );
    if (!edits.length) return notice('Nothing to save: no persona setting changed.');
    return save({ operations: edits });
  },
  identity({ id, site, data, value, edits, set, save }) {
    const before = (site ? site.mirage?.dataverse : state.settings.dataverse) ?? {},
      prefix = site ? ['sites', id, 'mirage', 'dataverse'] : ['dataverse'];
    if (data.has('tls') !== (before.tls === true)) set([...prefix, 'tls'], data.has('tls'));
    update(edits, [...prefix, 'tlsPort'], number(value('tlsPort'), 'TLS port'), before.tlsPort);
    update(edits, [...prefix, 'tenantId'], value('tenantId') || undefined, before.tenantId);
    // Users, app registrations and service limits declared in the settings file are edited in the Settings file; this form never touches them.
    if (!edits.length) return notice('Nothing to save: no identity setting changed.');
    return save({ operations: edits });
  },
  // Services you run yourself; keys this form does not show (required, description) are kept. The server validates addresses.
  services({ form, site, edits, save }) {
    const project = state.kind === 'project',
      path = project ? ['localServices'] : ['sites', site.id, 'mirage', 'localServices'];
    const before =
        (project ? state.layers.shared.values?.localServices : (site.authoredMirage ?? site.mirage)?.localServices) ??
        {},
      services = readServices(form, before);
    updateRows(edits, path, services, before);
    if (!edits.length) return nothingChanged(form, 'no service changed');
    return save({ operations: edits });
  },
  'project-settings'({ value, edits, save }) {
    const settings = state.settings;
    if (value('lcid')) update(edits, ['lcid'], number(value('lcid'), 'Locale ID'), settings.lcid);
    if (value('stateDirectory')) update(edits, ['stateDirectory'], value('stateDirectory'), settings.stateDirectory);
    if (value('watch')) update(edits, ['watch'], value('watch') === 'true', settings.watch);
    if (!edits.length) return notice('Nothing to save: empty fields keep the values in the project file.');
    return save({ operations: edits });
  },
  async create({ data, value, save }) {
    const name = value('id');
    if (!identifier(name)) throw new Error('Use a project name made of letters, numbers, underscores or hyphens.');
    if (!quick) await loadQuick();
    // The same file Quick setup creates: what to run, the found exports (when chosen), a local address and dry run.
    const created = quickUi.createDocument({
      parts: chosenParts(data),
      name,
      project: state.kind === 'project',
      candidates: data.has('use-found') ? quick?.candidates : { packs: quick?.candidates?.packs },
      port: quick?.port ?? 8787,
      ports: quick?.ports ?? [],
      apiPort: quick?.apiPort ?? null,
      websites: quickUi.chosenWebsites(data, quick?.candidates),
      websitePath: value('portal-path'),
      dataModelOf: quickUi.chosenDataModel(data),
      packPaths: data.getAll('pack').map(String),
    });
    layer = 'shared';
    if (
      await save({
        operations: Object.entries(created).map(([key, item]) => ({ op: 'set', path: [key], value: item })),
      })
    )
      notice(
        `Saved. Created ${fileName(state.layers.shared.file)}. The stage marked “next step” on the left shows what to do now.`,
      );
  },
  runtime(context) {
    const { id, site, data, value, edits, set, save } = context;
    const before = site ? (site.effectiveMirage ?? site.mirage) : state.settings,
      prefix = site ? ['sites', id, 'mirage'] : [];
    const change = (path, next, previous) => {
      if (JSON.stringify(next ?? null) !== JSON.stringify(previous ?? null))
        next === undefined ? edits.push({ op: 'delete', path: [...prefix, ...path] }) : set([...prefix, ...path], next);
    };
    // What to run: the runtime kind and its switches, written as Quick setup writes them.
    const parts = chosenParts(data),
      kind = quickUi.kindFor(parts),
      defaultApp = value('defaultApp');
    edits.push(...quickUi.partsEdits(quickUi.targetOf(state, id), parts, quick?.candidates));
    if (parts.modelDriven) change(['runtime', 'defaultApp'], defaultApp || undefined, before.runtime?.defaultApp);
    else if (kind === 'dataverse-api' && before.runtime?.defaultApp)
      change(['runtime', 'defaultApp'], undefined, before.runtime.defaultApp);
    if (value('simulation-level') === 'local-state' && before.simulation && site?.inherited?.simulation)
      throw new Error(
        'Local state cannot override the simulation level inherited from defaults.mirage. Remove it from defaults in the Settings file, or choose another option.',
      );
    change(
      ['simulation'],
      value('simulation-level') === 'local-state' ? undefined : { level: value('simulation-level') },
      before.simulation,
    );
    change(
      ['modelDriven', 'trustedExtensions'],
      data.has('trusted-extensions'),
      before.modelDriven?.trustedExtensions ?? false,
    );
    if (parts.api) change(['dataverse', 'port'], Number(value('api-port') || 0), before.dataverse?.port ?? 0);
    if (site && value('port') !== String(site.mirage.port ?? ''))
      change(['port'], value('port') === '' ? undefined : number(value('port'), 'Local port'), site.mirage.port);
    if (state.kind === 'project') projectPortalEdits(context, kind);
    return save({ operations: edits });
  },
  add({ data, value, set, edits, save }) {
    if (!identifier(value('id')) || state.sites.some((site) => site.id === value('id')))
      throw new Error('Choose a new project name: letters, numbers and hyphens.');
    const parts = chosenParts(data),
      kind = quickUi.kindFor(parts),
      source = value('found-website') || value('source');
    if (parts.website && !source) throw new Error('Choose a website export found here, or the folder of another one.');
    // Another website is another project: its own local address (a free port), the deployment profiles in its export, dry run.
    const found = (quick?.candidates?.portals ?? []).find(
      (item) => quickUi.normalPath(item.value) === quickUi.normalPath(source),
    );
    const profiles = found?.profiles?.length
      ? {
          deploymentProfiles: {
            profiles: Object.fromEntries(found.profiles.map((item) => [item.name, { pages: { source: item.file } }])),
          },
        }
      : {};
    return save(async () => {
      const port = await request('/_setup/api/port')
        .then((body) => body.port)
        .catch(() => 0);
      set(['sites', value('id')], {
        ...(kind === 'power-pages'
          ? { source, defaultEnv: 'local', environments: { local: `http://127.0.0.1:${port || 8787}` } }
          : {}),
        mirage: {
          port,
          runtime: { kind },
          simulation: { level: 'dry-run' },
          ...quickUi.switchesFor(parts),
          ...(kind === 'power-pages' && value('data-model') ? { dataModel: value('data-model') } : {}),
          ...profiles,
        },
      });
      return { operations: edits };
    });
  },
  settings({ data, value, edits, set, save }) {
    // Only fields the user changed are written, so untouched keys keep their authored form.
    const settings = state.settings,
      browser = settings.browser ?? {},
      flag = (name, path, previous) => {
        if (data.has(name) !== (previous === true)) set(path, data.has(name));
      };
    update(edits, ['sourceRoot'], value('sourceRoot'), settings.sourceRoot);
    update(edits, ['defaultSite'], value('defaultSite') || undefined, settings.defaultSite || undefined);
    update(edits, ['browser', 'channel'], value('browser'), browser.channel);
    update(edits, ['portals'], value('portals'), settings.portals);
    for (const name of ['panel', 'liveReload']) flag(name, [name], settings[name]);
    flag('includeCaution', ['includeCaution'], settings.includeCaution);
    flag('headless', ['browser', 'headless'], browser.headless);
    flag('bypassCSP', ['browser', 'bypassCSP'], browser.bypassCSP);
    flag('agentEnabled', ['agent', 'enabled'], settings.agent?.enabled);
    flag('sourceMaps', ['sourceMaps'], settings.sourceMaps);
    for (const name of ['profileDir', 'profile', 'userDataDir', 'profileDirectory', 'cdpUrl'])
      update(edits, ['browser', name], value(name) || undefined, browser[name] ?? undefined);
    update(
      edits,
      ['browser', 'debugPort'],
      number(value('debugPort'), 'Remote debugging port'),
      browser.debugPort ?? undefined,
    );
    update(edits, ['editor'], value('editor') || undefined, settings.editor ?? undefined);
    if (!edits.length) return notice('Nothing to save: no default changed.');
    return save({ operations: edits });
  },
  // Exported files: folders, canvas app and script folders, deployment profiles and code apps of one project.
  files(context) {
    const { form, site, edits, save } = context,
      project = state.kind === 'project';
    const prefix = project ? [] : ['sites', site.id, 'mirage'],
      before = fileSettings(site);
    updateFileSource(context, project);
    if (project) projectSolutionEdits(context);
    else updateSolutionRoots(context, prefix, before);
    updateCanvasSources(context, prefix, before);
    updateClientSources(context, prefix, before);
    if (project) updateProjectCodeApps(form, edits);
    updateDeploymentProfiles(form, prefix, before, edits);
    if (!edits.length) return nothingChanged(form, 'no folder or file changed');
    return save({ operations: edits });
  },
  // Live environments (Lense) of one website.
  environments({ form, id, site, value, edits, set, save }) {
    const prefix = ['sites', id];
    if (value('defaultEnv')) set([...prefix, 'defaultEnv'], value('defaultEnv'));
    else if (site.defaultEnv) edits.push({ op: 'delete', path: [...prefix, 'defaultEnv'] });
    set([...prefix, 'startPath'], value('startPath') || '/');
    const environments = collectEnvironments(form, site);
    if (value('defaultEnv') && !Object.hasOwn(environments, value('defaultEnv')))
      invalidField(form.elements.defaultEnv, 'The default live environment must be one of the environments below.');
    writeEnvironments(prefix, environments, edits, set);
    deleteRemovedEnvironments(prefix, environments, site, edits);
    set([...prefix, 'scope'], value('scope'));
    // Route YAML is passed through the document editor's validator via a string operation.
    edits.push({ op: 'set', path: [...prefix, 'routes'], yaml: value('routes') || '[]' });
    const operations = changedOnly(site, edits);
    if (!operations.length) return nothingChanged(form, 'live environments unchanged');
    return save({ operations });
  },
  // Sample data: modules (a found one ticked in), the starting data and when it loads.
  data(context) {
    const { data, value, site, edits } = context;
    const project = state.kind === 'project',
      prefix = project ? [] : ['sites', site.id, 'mirage'],
      before = (project ? state.settings : site.mirage) ?? {};
    const text = [...lines(value('packs')), ...data.getAll('pack-found').map(String)].join('\n');
    // Compared as the lines shown, so a module registered by its path alone stays a path.
    if (lines(text).join('\n') !== lines(packText(before.dataPacks)).join('\n')) {
      // Keep an explicit empty list when the last module is cleared. Deleting
      // the key would expose the list inherited from the catalogue again.
      const authored = state.layers[layer]?.values;
      const key =
        project && authored?.presets !== undefined && authored.dataPacks === undefined ? 'presets' : 'dataPacks';
      const packs = packLines(text).map((pack) => {
        if (typeof pack === 'string' || !project) return pack;
        const index = (before.dataPacks ?? []).findIndex((item) => item.id === pack.id),
          original = before.dataPackEntries?.[index];
        return original && typeof original === 'object' ? { ...original, module: pack.module } : pack;
      });
      update(edits, [...prefix, key], packs, before.dataPacks);
    }
    edits.push(...quickUi.dataEdits(quickUi.targetOf(state, site?.id), startupFields(context)));
    if (!edits.length) return notice('Nothing to save: sample data unchanged.');
    return saveData(context, edits);
  },
};
function focusField(input) {
  for (let node = input.closest('details'); node; node = node.parentElement?.closest('details')) node.open = true;
  input.focus();
}
function invalidField(input, message) {
  focusField(input);
  throw new Error(message);
}
function environmentOrigin(input, name) {
  let origin;
  try {
    origin = new URL(input.value.trim());
  } catch {
    invalidField(input, `Enter a valid website address for ${name}.`);
  }
  if (
    !['http:', 'https:'].includes(origin.protocol) ||
    origin.username ||
    origin.password ||
    origin.pathname !== '/' ||
    origin.search ||
    origin.hash
  )
    invalidField(
      input,
      `For ${name}, use the start of the website address only (https://…), without sign-in links, paths or query text.`,
    );
  return origin;
}
function environmentFromRow(row, site, name) {
  const original = site.environments[row.querySelector('[name=env-id]').defaultValue] ?? {},
    address = row.querySelector('[name=env-url]'),
    origin = environmentOrigin(address, name);
  // Normalising an untouched inherited value (even just a trailing slash) would write it into this layer.
  const optional = (selector, previous) => {
    const raw = row.querySelector(selector).value;
    return raw === previous ? previous : raw.trim() || undefined;
  };
  return {
    deploymentProfile: original.deploymentProfile,
    sourceProfile: original.sourceProfile,
    expectedBranch: original.expectedBranch,
    url: address.value === original.url ? original.url : origin.origin,
    caution: row.querySelector('[name=env-caution]').checked,
    baseline: optional('[name=env-baseline]', original.baseline),
    startPath: optional('[name=env-start]', original.startPath),
    scope: optional('[name=env-scope]', original.scope),
  };
}
function collectEnvironments(form, site) {
  const environments = {};
  for (const row of form.querySelectorAll('.environment-editor')) {
    const input = row.querySelector('[name=env-id]'),
      name = input.value.trim();
    if (!identifier(name) || Object.hasOwn(environments, name))
      invalidField(input, 'Environment names must be valid and unique.');
    environments[name] = environmentFromRow(row, site, name);
  }
  return environments;
}
function writeEnvironments(prefix, environments, edits, set) {
  for (const [name, setting] of Object.entries(environments)) {
    set([...prefix, 'environments', name, 'url'], setting.url);
    set([...prefix, 'environments', name, 'caution'], setting.caution);
    for (const key of ['baseline', 'startPath', 'scope', 'deploymentProfile', 'sourceProfile', 'expectedBranch'])
      setting[key] === undefined
        ? edits.push({ op: 'delete', path: [...prefix, 'environments', name, key] })
        : set([...prefix, 'environments', name, key], setting[key]);
  }
}
function deleteRemovedEnvironments(prefix, environments, site, edits) {
  for (const name of Object.keys(site.environments))
    if (!Object.hasOwn(environments, name)) edits.push({ op: 'delete', path: [...prefix, 'environments', name] });
}
const listFormValues = (value, name) => [...new Set(lines(value(name)))];
function setPortalSource(site, source, { data, value, edits, set }) {
  const index = state.sites.indexOf(site);
  if (index < 0) return;
  const original = state.settings.portals[index];
  const model = data.has('data-model')
    ? quickUi.dataModelEdits(['portals', index, 'dataModel'], site.dataModel, value('data-model'))
    : [];
  // A portal written as a path alone has no place for its data model.
  if (typeof original === 'string' && model.length)
    return set(['portals', index], { id: site.id, path: source, dataModel: value('data-model') });
  edits.push(...model);
  if (source === site.source) return;
  if (typeof original === 'string') return set(['portals', index], source);
  const fieldName = ['path', 'source', 'sourceDir'].find((key) => Object.hasOwn(original, key));
  set(['portals', index, fieldName], source);
}
function updateFileSource(context, project) {
  const { form, data, value, site, edits, set } = context;
  if (!form.querySelector('[name=source]')) return;
  if (!value('source')) throw new Error('Choose the folder of your website export.');
  if (project) {
    setPortalSource(site, value('source'), context);
    return;
  }
  if (value('source') !== site.source) set(['sites', site.id, 'source'], value('source'));
  if (data.has('data-model'))
    edits.push(
      ...quickUi.dataModelEdits(['sites', site.id, 'mirage', 'dataModel'], site.dataModel, value('data-model'), layer),
    );
}
function updateSolutionRoots({ value, edits }, prefix, before) {
  const selected = listFormValues(value, 'solutions');
  if (!selected.length && !before.solutionRoots?.length) return;
  update(
    edits,
    [...prefix, 'solutionRoots'],
    selected.length || state.settings.solutionRoots?.length ? selected : undefined,
    before.solutionRoots?.length ? before.solutionRoots : undefined,
  );
}
function updateCanvasSources({ data, value, edits }, prefix, before) {
  const canvas = [...new Set([...listFormValues(value, 'canvas-sources'), ...data.getAll('canvas-found').map(String)])];
  update(
    edits,
    [...prefix, 'canvas', 'sources'],
    canvas.length ? canvas : undefined,
    before.canvas?.sources?.length ? before.canvas.sources : undefined,
  );
}
function updateClientSources({ value, edits }, prefix, before) {
  update(
    edits,
    [...prefix, 'modelDriven', 'clientSources'],
    listFormValues(value, 'client-sources').length ? listFormValues(value, 'client-sources') : undefined,
    before.modelDriven?.clientSources?.length ? before.modelDriven.clientSources : undefined,
  );
}
function updateProjectCodeApps(form, edits) {
  const originals = state.layers.shared.values?.codeApps ?? [];
  const apps = codeAppsOf(form, originals);
  update(edits, ['codeApps'], apps.length ? apps : undefined, originals.length ? originals : undefined);
}
// A catalogue can display a mixture of inherited, shared and personal values. Only write changed fields
// in existing rows so a sibling from a different layer never becomes part of this edit.
function updateRows(edits, path, rows, before) {
  for (const name of new Set([...Object.keys(before), ...Object.keys(rows)])) {
    if (!Object.hasOwn(rows, name)) edits.push({ op: 'delete', path: [...path, name] });
    else if (!Object.hasOwn(before, name)) edits.push(operation([...path, name], rows[name]));
    else {
      const previous = before[name],
        current = rows[name];
      for (const key of new Set([...Object.keys(previous), ...Object.keys(current)]))
        update(edits, [...path, name, key], current[key], previous[key]);
    }
  }
}
function updateDeploymentProfiles(form, prefix, before, edits) {
  const path = [...prefix, 'deploymentProfiles'],
    original = before.deploymentProfiles ?? {};
  const next = profilesOf(form, original);
  update(edits, [...path, 'default'], next.default, original.default);
  updateRows(edits, [...path, 'profiles'], next.profiles, original.profiles ?? {});
}
function serviceAddress(kind, address, probe) {
  if (kind === 'service-bus') return { connectionStringVariable: address };
  return { [kind === 'http' ? 'baseUrl' : 'blob']: address, ...(probe ? { probe } : {}) };
}
function readServices(form, before) {
  const services = {};
  for (const row of form.querySelectorAll('[data-service]')) {
    const read = (name) => row.querySelector(`[name=${name}]`).value.trim(),
      name = read('svc-id'),
      kind = read('svc-kind'),
      address = read('svc-address'),
      probe = read('svc-probe');
    if (!/^[a-z][a-z0-9-]{0,63}$/i.test(name) || Object.hasOwn(services, name))
      invalidField(
        row.querySelector('[name=svc-id]'),
        'Give each service its own name: a letter first, then letters, numbers and hyphens.',
      );
    if (!address)
      invalidField(
        row.querySelector('[name=svc-address]'),
        kind === 'service-bus' ? `Enter the connection string variable for ${name}.` : `Enter the address of ${name}.`,
      );
    const original = before[row.dataset.originalId];
    const kept = { ...original };
    for (const key of ['kind', 'baseUrl', 'blob', 'connectionStringVariable', 'probe', 'browserAccess'])
      delete kept[key];
    const browserAccess = row.querySelector('[name=svc-browser]').checked;
    services[name] = {
      kind,
      ...serviceAddress(kind, address, probe),
      ...kept,
      ...(kind === 'http' && (browserAccess || original?.browserAccess === false) ? { browserAccess } : {}),
    };
  }
  return services;
}
function makeSettingEdit(item, target, raw, text) {
  if (['list', 'object'].includes(item.kind)) {
    if (text === shownValue(target.value).trim()) return null;
    return text ? { op: 'set', path: target.path, yaml: raw } : { op: 'delete', path: target.path };
  }
  if (!text) return { op: 'delete', path: target.path };
  let nextValue;
  if (item.kind === 'number') nextValue = number(text, item.key);
  else if (item.kind === 'boolean') nextValue = text === 'true';
  else if (item.kind === 'choice') nextValue = quickUi.choiceValue(item.choices, text);
  else nextValue = text;
  return { op: 'set', path: target.path, value: nextValue };
}
// Deployment profiles of the Exported files form: rows of name, three files with their base, and the default. Rows that use a
// list of files or extend another profile are kept as they are; other keys (required, enabled) are kept.
/* NOSONAR: single-pass routine, splitting it would change shared state */ function addProfileRows(
  form,
  profiles,
  before,
) {
  for (const row of form.querySelectorAll('[data-profiles] .profile-editor:not([data-profile-locked])')) {
    const input = row.querySelector('[name=profile-id]'),
      id = input.value.trim();
    if (!identifier(id) || Object.hasOwn(profiles, id))
      invalidField(input, 'Deployment profile names must be valid and unique.');
    // The branch rule belongs to the original row, even when its name changes.
    const expectedBranch = before?.profiles?.[input.defaultValue]?.expectedBranch;
    const sources = expectedBranch === undefined ? {} : { expectedBranch };
    for (const [section] of PROFILE_SECTIONS) {
      const file = row.querySelector(`[name="profile-${section}"]`).value.trim(),
        base = row.querySelector(`[name="profile-${section}-base"]`).value;
      if (file) sources[section] = base ? { [base]: file } : file;
    }
    profiles[id] = sources;
  }
}
function profilesOf(form, before) {
  const profiles = {},
    kept = new Set([...form.querySelectorAll('[name=profile-keep]')].map((input) => input.value));
  for (const id of kept) profiles[id] = before?.profiles?.[id];
  addProfileRows(form, profiles, before);
  const chosen = form.querySelector('[name=profile-default]:checked')?.value || undefined;
  if (!chosen && before?.required?.length)
    invalidField(
      form.querySelector('[data-profile-default]') ?? form.querySelector('[data-add-profile]'),
      'Select a default deployment profile with the required file mappings.',
    );
  if (chosen && !Object.hasOwn(profiles, chosen))
    throw new Error('The default deployment profile must be one of the profiles above.');
  return { default: chosen, profiles };
}
// The website of a project file without one, added when What to run ticks the website.
function projectPortalEdits({ data, value, set }, kind) {
  if (kind === 'power-pages' && !state.sites.length) {
    const id = data.has('portal-id') ? value('portal-id') : 'portal';
    if (!identifier(id) || !value('portal-path'))
      throw new Error('Choose a website name and the folder of its export.');
    const dataModel = value('data-model');
    set(['portals'], [{ id, path: value('portal-path'), ...(dataModel ? { dataModel } : {}) }]);
    set(['defaultPortal'], id);
  }
}
// Project-file Solution folders (IDs kept for unchanged paths).
function projectSolutionEdits({ value, set }, selected) {
  const paths =
    selected ??
    value('runtime-solutions')
      .split(/\r?\n/)
      .map((text) => text.trim())
      .filter(Boolean);
  if (new Set(paths).size !== paths.length) throw new Error('Each Solution folder must be listed once.');
  const old = state.settings.solutions ?? [];
  if (JSON.stringify(paths) !== JSON.stringify(old.map((item) => item.path))) {
    const matched = paths.map((path) => old.find((item) => item.path === path));
    const claimed = new Set(matched.filter(Boolean).map((item) => item.id)),
      reserved = new Set(old.map((item) => item.id));
    let counter = 1;
    const solutions = paths.map((path, index) => {
      // Claim moved, unchanged paths first; a replacement can retain its
      // prior row ID only when another row has not already claimed it.
      const previous = matched[index] ?? (old[index] && !claimed.has(old[index].id) ? old[index] : null);
      if (previous) {
        claimed.add(previous.id);
        const original = state.settings.solutionEntries?.[old.indexOf(previous)],
          authored = original && typeof original === 'object' ? original : {};
        let key;
        if (Object.hasOwn(authored, 'path')) key = 'path';
        else if (Object.hasOwn(authored, 'source')) key = 'source';
        else if (Object.hasOwn(authored, 'root')) key = 'root';
        else key = 'path';
        // Explicit IDs keep shorthand entries stable when reordered.
        return { ...authored, id: previous.id, [key]: path };
      }
      let id;
      do {
        id = `solution-${counter++}`;
      } while (reserved.has(id));
      reserved.add(id);
      return { id, path };
    });
    set(['solutions'], solutions);
  }
}
// Only edits that change the site's value: inherited values and scalar environment comments stay untouched.
function changedOnly(site, edits) {
  return edits.filter((edit) => {
    const path = edit.path.slice(2);
    let previous = path.reduce((current, key) => current?.[key], site);
    if (path.join('.') === 'startPath') previous ??= '/';
    if (path.join('.') === 'scope') previous ??= 'all';
    if (path[0] === 'environments' && path[2] === 'caution') previous = Boolean(previous);
    if (path.join('.') === 'routes') previous ??= [];
    // An absent solutionRoots and an empty list are the same; neither writes `solutionRoots: []`.
    if (path.join('.') === 'mirage.solutionRoots') previous ??= [];
    if (edit.yaml !== undefined) return edit.yaml !== JSON.stringify(previous, null, 2);
    if (edit.op === 'delete') return previous !== undefined;
    return JSON.stringify(previous ?? null) !== JSON.stringify(edit.value);
  });
}
$('#content').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (pending) return;
  if (event.target.id === 'setup-check') return void checkRequirements(event.target);
  const form = event.target,
    data = new FormData(form),
    value = (name) => String(data.get(name) ?? '').trim(); // NOSONAR: stringification is intentional here
  const id = form.dataset.site,
    edits = [];
  const context = {
    form,
    data,
    value,
    id,
    site: state.sites.find((item) => item.id === id),
    edits,
    save: (payload) => save(payload, form),
    set: (path, next) => edits.push(operation(path, next)),
  };
  try {
    if (state.canEdit === false && form.matches('[data-form]'))
      throw new Error('This configuration is read-only here. Open Setup from the project folder to save changes.');
    if (form.closest('[data-unavailable-drafts]'))
      throw new Error('Restore the previous project settings or runtime type before saving this draft.');
    const reload = form.querySelector('[data-reload-draft]');
    if (reload) invalidField(reload, draftWarning);
    await SUBMIT[form.dataset.form]?.(context);
  } catch (error) {
    notice(error.message, true);
  }
});
$('#refresh').addEventListener('click', () => {
  if (!hasDraft() || ask('Discard unsaved form changes and reload status?')) {
    if ($('#setup-actions-toggle').offsetWidth) {
      setSetupActions(false);
      $('#setup-actions-toggle').focus();
    }
    void load();
  }
});
window.addEventListener('beforeunload', (event) => {
  if (hasDraft()) {
    event.preventDefault();
    event.returnValue = ''; // NOSONAR: deprecated API kept for compatibility
  }
});
void load(); // NOSONAR: module-level promise chain must not block evaluation
