import {
  loadPersonaReport,
  personaSessionPanel,
  personaManagementPanel,
  mountPersonaAdministration,
} from './persona-manager.mjs';
import * as kit from './ui-kit.mjs';
import { recordBaseline, recordChanges, conflictingFields, linkedRecord } from './record-edit.mjs';
import { rowSortKey, valueContains } from './record-list.mjs';
import { definitionPatch } from './definition-edit.mjs';
import { parseJson, stringifyJson } from './exact-json.mjs';
import { formatRoleNames, parseRoleNames } from './role-names.mjs';
import {
  KPIS,
  findingsTimeline,
  nodeActivity,
  renderDashboard,
  renderNodeDetail,
  timelineRange,
} from './dashboard-map.mjs';
import * as icons from './dashboard-icons.mjs';
import { HELP } from './help-content.mjs';
import { oneAtATime } from './view-common.mjs';
import { observedProfilesText, observedText, platformFactsText } from './observed-text.mjs';
import { view as servicesView } from './view-services.mjs';
import { view as flowsView } from './view-flows.mjs';
import { view as capabilitiesView } from './view-capabilities.mjs';
import { view as packsView } from './view-packs.mjs';
import { view as scenesView } from './view-scenes.mjs';
import { view as activityView } from './view-activity.mjs';
import { movedTimeText, view as timeView } from './view-time.mjs';
let personaCatalogue, selectedPersonaKey;
const API = '/__sim/api';
const $ = (selector, root = document) => root.querySelector(selector);
const escape = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char],
  );
const json = (value) => stringifyJson(value, 2);
const badge = (text, tone = '') => `<span class="badge ${tone}">${escape(text)}</span>`;
// View modules: DOM-free `{ id, label, icon, hosts, requires, load(ctx), render(ctx), handle(ctx, event) }`
// objects, plus the optional hooks `mounted(ctx)` (after each render) and `leave(ctx)` (when the view closes).
// Wiring another module is one import and one entry in this array.
const BOTH = ['power-pages', 'standalone'];
const modules = [
  dashboardModule(),
  servicesView,
  flowsView,
  capabilitiesView,
  packsView,
  scenesView,
  activityView,
  timeView,
];
// Built-in views: a view without `requires` exists on every host; otherwise its first route decides. When the
// host publishes `status.routes` (its mounted admin routes) the list answers without a request; otherwise built-in
// routes are probed on standalone hosts only (Power Pages hosts serve every built-in route) and module routes everywhere.
// Views of the portal source need the portal page-resources route (Power Pages hosts only).
const PORTAL_SOURCE = '/_sim/api/page-resources';
const builtInViews = [
  { id: 'home', label: 'Home', icon: '⌂' },
  { id: 'records', label: 'Data records', icon: '▤' },
  { id: 'portal', label: 'Portal configuration', icon: '✎', requires: [PORTAL_SOURCE] },
  { id: 'platform', label: 'Platform rules', icon: '⚙', requires: ['/_sim/api/platform-settings'] },
  { id: 'overrides', label: 'Settings & snippet overrides', icon: '✎', requires: [PORTAL_SOURCE] },
  { id: 'endpoints', label: 'Endpoints', icon: '⇄', requires: [PORTAL_SOURCE] },
  { id: 'operations', label: 'Backend operations', icon: '⚑' },
  { id: 'mappings', label: 'Entity mappings', icon: '◇', requires: [PORTAL_SOURCE] },
  { id: 'plugins', label: 'Plugins & presets', icon: '⌘', requires: [PORTAL_SOURCE] },
  { id: 'access', label: 'Portal identity & permissions', icon: '♙', requires: ['/_sim/api/personas'] },
  { id: 'dataverse', label: 'Organization identity & API', icon: '⬡' },
  { id: 'scenarios', label: 'Scenarios', icon: '▶', requires: ['/_sim/api/scenarios'] },
  { id: 'environment', label: 'Environment', icon: '⚙', requires: ['/_sim/api/environment'] },
  { id: 'connection', label: 'Live connection', icon: '↗', requires: [PORTAL_SOURCE] },
  { id: 'runtime', label: 'Runtime state', icon: '⟳' },
];
const views = [...modules.map((module) => ({ ...module, module })), ...builtInViews];
const NAV_GROUPS = [
  ['Workspace', ['home']],
  ['Monitor', ['health', 'activity']],
  ['Data', ['records', 'packs', 'plugins', 'scenes', 'mappings', 'endpoints']],
  ['Platform', ['services', 'flows', 'capabilities', 'operations', 'environment', 'platform', 'overrides', 'portal']],
  ['Identity', ['access', 'dataverse', 'scenarios']],
  ['Runtime', ['runtime', 'time', 'connection']],
];
const groupOf = (id) => NAV_GROUPS.find(([, ids]) => ids.includes(id))?.[0] ?? 'Platform';
const collapsedGroups = new Set();
let state;
// GET /status, read once per session when `/state` carries no `docs`; it may also carry `routes`.
let statusExtra;
const capabilities = () => state?.capabilities ?? state?.status?.capabilities ?? {};
const powerPages = () => capabilities().powerPages !== false;
const hostKind = () => (powerPages() ? 'power-pages' : 'standalone');
// Route probes: one GET per required route and session; only a 404 hides a view. A host that publishes
// `status.routes` answers from that list instead, so no probe request (and no 404 console noise) is made.
const probes = new Map();
const probeUrl = (route) => String(route).replace(/^\/_{1,2}sim\//, '/__sim/');
const probing = new Map();
const API_ROOT = '/__sim/api';
// Portal-only routes: a standalone host (powerPages === false) never serves them, so they are never probed there.
// /_sim/events is listed for hosts that do not publish `status.eventChannels`; a host that does answers from that list.
const PORTAL_ONLY =
  /^\/__sim\/(?:api\/(?:personas|session|scenarios|presets|portal-[a-z-]+|page-resources|audit|experiments)|events)(?:[/?]|$)/;
// `status.routes`: the mounted /_sim/api route prefixes ("/dashboard", "/flow-runs", …; full "/_sim/api/…" paths work too).
let publishedRoutes = null;
const readPublishedRoutes = () => {
  const routes = state?.status?.routes ?? state?.routes ?? statusExtra?.routes;
  return Array.isArray(routes)
    ? routes.map((route) => {
        const url = probeUrl(route);
        if (url.startsWith('/__sim/')) return url;
        const separator = url.startsWith('/') ? '' : '/';
        return `${API_ROOT}${separator}${url}`;
      })
    : null;
};
/** The /_sim/events channels the host streams (`status.eventChannels`), or null when it does not say. */
const eventChannels = () => {
  const channels = state?.status?.eventChannels ?? state?.eventChannels ?? statusExtra?.eventChannels;
  return Array.isArray(channels) ? channels : null;
};
/** What the host says without a request: the published list for /_sim/api routes and /_sim/events channels, `false` for portal-only routes on a standalone host; else undefined. */
const declared = (url) => {
  const channels = eventChannels();
  if (channels && /^\/__sim\/events(?:\?|$)/.test(url)) {
    const wanted = new URLSearchParams(url.split('?')[1] ?? '').get('channels');
    return wanted ? wanted.split(',').every((name) => channels.includes(name)) : channels.length > 0;
  }
  const list = publishedRoutes;
  if (list && url.startsWith(`${API_ROOT}/`))
    return list.some((prefix) => url === prefix || url.startsWith(`${prefix}/`));
  return !powerPages() && PORTAL_ONLY.test(url) ? false : undefined;
};
/** True when the host serves `route`: declared, else a probe answer, else served on Power Pages. */
const hasRoute = (route) => declared(probeUrl(route)) ?? probes.get(probeUrl(route)) ?? powerPages();
function probe(route) {
  const url = probeUrl(route);
  const answer = declared(url) ?? probes.get(url);
  if (answer !== undefined) return Promise.resolve(answer);
  if (!probing.has(url))
    probing.set(
      url,
      fetch(url, { cache: 'no-store', headers: { accept: 'application/json, text/event-stream' } })
        .then((response) => {
          response.body?.cancel().catch(() => {});
          probes.set(url, response.status !== 404);
          return probes.get(url);
        })
        .catch(() => false)
        .finally(() => probing.delete(url)),
    );
  return probing.get(url);
}
const probed = (view) => {
  if (!view.requires?.length) return true;
  const url = probeUrl(view.requires[0]);
  return declared(url) ?? ((!view.module && powerPages()) || probes.get(url) === true);
};
const viewAvailable = (view) => (view.hosts ?? BOTH).includes(hostKind()) && probed(view);
const probeViews = () =>
  Promise.all(
    views
      .filter(
        (view) => (view.hosts ?? BOTH).includes(hostKind()) && view.requires?.length && (view.module || !powerPages()),
      )
      .map((view) => probe(view.requires[0])),
  );
const availableViews = () => views.filter(viewAvailable);
const moduleFor = (id) => views.find((view) => view.id === id)?.module;
const runtimeLinks = () => state?.links ?? state?.status?.links ?? statusExtra?.links ?? {};
const docs = () => state?.docs ?? state?.status?.docs ?? statusExtra?.docs ?? {};
const docOf = (path) => (path ? kit.docLink(path, docs()) : undefined);
const helpKey = (key) => `help-${String(key).replace(/[^a-z0-9-]+/gi, '-')}`;
/** Help from help-content (`<view>.<panel>`): its first sentence, with the details and doc link behind an (i) tooltip. */
// a section's help is one (i) that the shell places next to the section heading (render()); no visible sentence.
const panelHelp = (key, title) =>
  HELP[key]
    ? `<span class="ui-help-inline" data-panel-help>${kit.info({
        id: helpKey(key),
        label: `About ${title ?? 'this section'}`,
        text: HELP[key].intro,
        steps: HELP[key].steps ?? [],
        example: HELP[key].example,
        docs: HELP[key].doc ? [docOf(HELP[key].doc)] : [],
      })}</span>`
    : '';
/** The view's "How this works" for the page chrome: `<view>.about`, else the view entry itself. */
const aboutOf = (key) => {
  const entry = HELP[`${key}.about`] ?? HELP[key];
  return entry
    ? { text: entry.intro, steps: entry.steps ?? [], example: entry.example, docs: entry.doc ? [docOf(entry.doc)] : [] }
    : null;
};
/** Visible help for one control from `HELP[key].fields[name]`; the control carries `aria-describedby="<id>-help"`. */
const controlHelp = (id, key, name) => kit.fieldHelp(id, HELP[key]?.fields?.[name] ?? '');
/** The `fields` legend of a help entry (audit kinds, log types, operation modes…) as a collapsed list. */
const legend = (key, title = 'What the values mean') =>
  HELP[key]?.fields
    ? kit.section({
        key: `legend:${key}`,
        title,
        body: `<ul class="help-list">${Object.values(HELP[key].fields)
          .map((text) => `<li>${escape(text)}</li>`)
          .join('')}</ul>`,
      })
    : '';
/**
 * Tie visible field help to its control (aria-describedby): help that sits in the same field wrapper as a
 * control gets the id `<control id>-help`; help built with `kit.fieldHelp` already carries it.
 */
function linkFieldHelp(root) {
  for (const help of root.querySelectorAll('form .field-help, form .ui-field-help')) {
    let control = null;
    for (
      let scope = help.parentElement, depth = 0;
      scope && !control && depth < 3 && !scope.matches('form');
      scope = scope.parentElement, depth++
    )
      control = scope.querySelector('input[id]:not([type=hidden]), select[id], textarea[id]');
    if (!control) continue;
    if (!help.id) help.id = `${control.id}-help`;
    const described = new Set((control.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean));
    if (!described.has(help.id)) control.setAttribute('aria-describedby', [...described, help.id].join(' '));
  }
}
// The context every view module receives (built once; getters read the current state).
const ctx = {
  request: (...args) => request(...args),
  refresh: (...args) => refresh(...args),
  notify: (...args) => notify(...args),
  setButtonPending: (...args) => setButtonPending(...args),
  askConfirmation: (...args) => askConfirmation(...args),
  render: () => render(),
  reloadView: () => loadView(),
  state: () => state,
  session: () => browserSession,
  data: {},
  pager: (key) => browserFor(key),
  open: (key) => openDisclosures.has(key) || sectionState.get(key) === true,
  toggle(key) {
    if (openDisclosures.has(key)) openDisclosures.delete(key);
    else openDisclosures.add(key);
    render();
  },
  help: HELP,
  docs,
  links: runtimeLinks,
  capabilities,
  escape,
  kit,
  view: () => activeView,
  group: () => groupOf(activeView),
  /** Scroll to and highlight `selector` after the next render (a details or a row the action just opened). */
  reveal: (selector) => {
    landing = { view: activeView, selector };
  },
  /** Forget the unsaved input of form `formId`: the view's state (a reset, a pivot, a deep link, a save) replaced it.
   * The live form is reset too, so the change event a focused control fires when the next render removes it cannot
   * remember the replaced value again. */
  forgetDraft: (formId) => {
    drafts.delete(formId);
    const form = document.getElementById(formId);
    if (form?.localName === 'form') form.reset();
  },
  /** The /_sim/events channels this host streams, or null when it does not publish them. */
  eventChannels: () => eventChannels(),
  /** An API path relative to /_sim/api, as passed to request(). */
  hasRoute: (path) => hasRoute(API_ROOT + path),
};
// Help can live inside a scrolling table, a wrapped toolbar or a section heading. Fit the open popover to
// the visible viewport so zoom and narrow screens cannot clip the explanation or its documentation links.
let inspectedHelp = null;
function fitInfoPopover(info) {
  if (!info?.isConnected) {
    if (inspectedHelp === info) inspectedHelp = null;
    return;
  }
  const button = info?.querySelector('.ui-info-button');
  const pop = info?.querySelector('.ui-info-pop');
  if (!button || !pop?.getClientRects().length || getComputedStyle(pop).visibility === 'hidden') return;
  const margin = 12;
  const trigger = button.getBoundingClientRect();
  Object.assign(pop.style, {
    position: 'fixed',
    left: '0px',
    right: 'auto',
    top: '0px',
    bottom: 'auto',
    maxWidth: Math.min(380, innerWidth - margin * 2) + 'px',
    maxHeight: Math.min(420, innerHeight - margin * 2) + 'px',
  });
  const rect = pop.getBoundingClientRect();
  const clamp = (value, size, viewport) => Math.max(margin, Math.min(value, viewport - size - margin));
  const below = trigger.bottom + 6;
  const above = below + rect.height > innerHeight - margin && trigger.top > innerHeight - trigger.bottom;
  const left = info.classList.contains('is-end') ? trigger.right - rect.width : trigger.left - 8;
  pop.style.left = clamp(left, rect.width, innerWidth) - rect.x + 'px';
  pop.style.top = clamp(above ? trigger.top - rect.height - 6 : below, rect.height, innerHeight) - rect.y + 'px';
  pop.classList.toggle('is-above', above);
  pop.classList.toggle('is-scrollable', pop.scrollHeight > pop.clientHeight);
  if (pop.classList.contains('is-scrollable')) pop.tabIndex = 0;
  else pop.removeAttribute('tabindex');
}
// Browsers can leave a partly visible sort or help button clipped at the edge of a scrolling table.
document.addEventListener('focusin', (event) => {
  if (event.target.matches('table[data-table^="portal-"] th button:focus-visible'))
    event.target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
});
for (const type of ['mouseover', 'focusin'])
  document.addEventListener(type, (event) => {
    const info = event.target.closest?.('.ui-info');
    if (!info) return;
    if (!info.contains(event.relatedTarget)) info.classList.remove('is-dismissed');
    inspectedHelp = info;
    fitInfoPopover(info);
  });
globalThis.addEventListener('resize', () => fitInfoPopover(inspectedHelp));
globalThis.addEventListener('scroll', () => fitInfoPopover(inspectedHelp), { capture: true, passive: true });
document.addEventListener('click', (event) => {
  event.target.closest?.('.ui-info-button')?.focus({ preventScroll: true });
});
document.addEventListener('keydown', (event) => {
  if (event.defaultPrevented || event.key !== 'Escape') return;
  const info = event.target.closest?.('.ui-info') ?? inspectedHelp;
  if (!info?.querySelector('.ui-info-pop')?.getClientRects().length) return;
  event.preventDefault();
  if (info.contains(document.activeElement)) info.querySelector('.ui-info-button')?.focus({ preventScroll: true });
  info.classList.add('is-dismissed');
});
// Delegated events reach the active view module first; `handle` returns true when it consumed the event.
for (const type of ['click', 'submit', 'change', 'input', 'keydown'])
  document.addEventListener(type, (event) => {
    // The one write of a table's rows per page: every table, Activity included, whose view may consume the change.
    if (type === 'change' && event.target?.dataset?.tableSize)
      rememberRows(event.target.dataset.tableSize, event.target.value);
    const module = moduleFor(activeView);
    if (!module?.handle || !$('#content')?.contains(event.target)) return;
    if (module.handle(ctx, event) === true) event.stopImmediatePropagation();
  });
const recordAccess = () => (state?.recordCapabilities ?? state?.status?.recordCapabilities)?.[selectedEntity] ?? {};
const disabledRecordAction = (operation) =>
  recordAccess()[operation] === false
    ? ` disabled title="${escape(recordAccess().reason ?? 'No pack DATA owner is declared for this table.')}"`
    : '';
let staffSession,
  staffSessionError = '';
async function loadStaffSession() {
  try {
    staffSession = await request('/dataverse/session');
    staffSessionError = '';
  } catch (error) {
    staffSession = undefined;
    staffSessionError = error.message;
  }
}
document.addEventListener('submit', async (event) => {
  if (event.target.id !== 'staff-session-form') return;
  event.preventDefault();
  const button = event.submitter;
  if (!setButtonPending(button, true)) return;
  try {
    staffSession = await request('/dataverse/session', {
      method: 'POST',
      body: JSON.stringify({ userId: $('#staff-user').value }),
    });
    staffSessionError = '';
    drafts.delete('staff-session-form');
    await loadView();
    render();
    notify('Staff session changed. Reload open model-driven tabs to use this identity.');
  } catch (error) {
    setButtonPending(button, false, true);
    notify(error.message, true);
  } finally {
    setButtonPending(button, false);
  }
});
document.addEventListener('click', async (event) => {
  const button = event.target.closest('[data-action="staff-reset"]');
  if (!button) return;
  if (!setButtonPending(button, true)) return;
  try {
    staffSession = await request('/dataverse/session', { method: 'DELETE' });
    staffSessionError = '';
    await loadView();
    render();
    notify('Local administrator selected. Reload open model-driven tabs to use this identity.');
  } catch (error) {
    setButtonPending(button, false, true);
    notify(error.message, true);
  } finally {
    setButtonPending(button, false);
  }
});
// Model-driven apps, Canvas apps and Code Apps all act as the staff session. The dashboard reports Canvas and Code Apps
// as `ready` only when the runtime has apps of that kind, so the selector follows the apps the runtime serves.
const STAFF_APP_SURFACES = new Set(['app:canvas', 'app:code']);
let appSurfaceNodes = [];
async function loadAppSurfaceNodes() {
  const payload = await request('/dashboard').catch(() => null);
  appSurfaceNodes = payload?.nodes ?? [];
}
function usesStaffSession() {
  if (capabilities().modelDriven !== false) return true;
  return appSurfaceNodes.some((surface) => STAFF_APP_SURFACES.has(surface.id) && surface.status === 'ready');
}
function staffSessionPanel() {
  if (!usesStaffSession()) return '';
  const current = staffSession?.current;
  let currentLabel = 'Session unavailable';
  if (current?.kind === 'staff') currentLabel = 'Staff user';
  else if (current?.kind === 'unavailable') currentLabel = 'Selection unavailable';
  else if (current) currentLabel = 'Local administrator';
  const unavailable = current?.kind === 'unavailable';
  const errorNotice = staffSessionError ? `<div class="notice warning">${escape(staffSessionError)}</div>` : '';
  const unavailableNotice = unavailable ? `<div class="notice warning">${escape(current.message)}</div>` : '';
  const userOptions =
    (staffSession?.users ?? [])
      .map(
        (user) =>
          `<option value="${escape(user.id)}" ${current?.id === user.id ? 'selected' : ''}>${escape(user.name)} · ${escape((user.roles ?? []).join(', ') || 'No roles')}</option>`,
      )
      .join('') || '<option>No eligible staff users; create an interactive user below.</option>';
  return `<section class="panel section-gap" data-panel="staff-session"><div class="panel-heading"><h2>Model-driven staff session</h2>${badge(currentLabel, current?.kind === 'staff' ? '' : 'amber')}</div>${panelHelp('dataverse.staff-session', 'the staff session')}${errorNotice}${unavailableNotice}${
    current && !unavailable
      ? facts([
          ['Current identity', `<strong>${escape(current.name)}</strong>`],
          ['Roles', escape((current.roles ?? []).join(', ') || 'No roles')],
        ])
      : ''
  }<form id="staff-session-form" class="form-grid"><div><label for="staff-user">Staff user</label><select id="staff-user" aria-describedby="staff-user-help" ${staffSession?.users?.length ? '' : 'disabled'}>${userOptions}</select>${controlHelp('staff-user', 'dataverse.staff-session', 'user')}</div><div class="toolbar"><button type="submit" class="button primary" ${staffSession?.users?.length ? '' : 'disabled'}>Use staff user</button><button type="button" class="button" data-action="staff-reset">Use local administrator</button></div></form></section>`;
}
// Plain words for the persistence values a runtime reports (lib/simulation-settings.mjs, simulation-persistence.mjs).
const PERSISTENCE = {
  memory: 'In memory only: gone when this runtime stops',
  'pack-data-files': 'The pack DATA files listed below',
  'local-state': "This runtime's private state file",
  'private-local-state': "This runtime's private state file",
};
/** One fact row: label with an (i) explanation, then the value. */
const fact = (label, valueHtml, tip) => {
  const info = tip ? kit.info({ label: `About ${label}`, text: tip }) : '';
  return `<div class="row"><span class="row-title">${escape(label)}${info}</span><span>${valueHtml}</span></div>`;
};
function simulationPanel() {
  const policy = state?.simulation ?? state?.status?.simulation;
  if (!policy) return '';
  const labels = {
    'dry-run': 'Dry run',
    simulation: 'Simulation',
    deep: 'Deep simulation',
    'local-state': 'Legacy local state',
  };
  const kind = state?.runtime?.kind ?? state?.status?.runtime?.kind ?? 'power-pages';
  const targets = policy.targets ?? [];
  let persistenceNote = '';
  if (policy.level !== 'dry-run')
    persistenceNote = policy.legacy
      ? '<p class="note">This configuration names no simulation level, so it keeps the older private state file. Choose a level in Project setup to write pack DATA files instead.</p>'
      : '<p class="note">Tables without a pack DATA file are read-only here.</p>';
  const dirtyTablesText = policy.dirtyTables?.length ? ` · ${escape(policy.dirtyTables.join(', '))}` : '';
  return (
    `<section class="panel section-gap" data-panel="persistence"><div class="panel-heading"><h2>Runtime & persistence</h2>${badge(labels[policy.level] ?? policy.level, policy.level === 'dry-run' ? 'green' : 'amber')}</div>${panelHelp('runtime.persistence', 'runtime and persistence')}<div class="detail-list">` +
    fact(
      'Runtime kind',
      escape(
        {
          'power-pages': 'Power Pages portal with its organization',
          'model-driven': 'Model-driven apps with their organization',
          'dataverse-api': 'Dataverse Web API only',
        }[kind] ?? kind,
      ),
      'What this runtime serves. It comes from the project configuration and changes only after a restart.',
    ) +
    fact(
      'Record changes are kept in',
      escape(PERSISTENCE[policy.recordPersistence] ?? policy.recordPersistence),
      'Where creates, updates and deletes of business records (accounts, contacts and other tables) go. Set by the simulation level in Project setup.',
    ) +
    fact(
      'Sign-ins, users and secrets are kept in',
      escape(
        PERSISTENCE[policy.controlPlanePersistence ?? (policy.level === 'dry-run' ? 'memory' : 'private-local-state')],
      ),
      'Where local registrations, staff users, password and secret hashes are stored. Never in your source files.',
    ) +
    fact(
      'Table and column changes',
      policy.schemaChanges ? 'Allowed' : 'Not allowed',
      'Whether this runtime may add tables or columns. Only deep simulation (or the legacy local state) allows it.',
    ) +
    `</div>${persistenceNote}` +
    (targets.length
      ? pagedTable('data-targets', targets, {
          caption: 'Pack DATA files that receive record changes',
          columns: [
            { label: 'Pack', render: (target) => `<strong>${escape(target.packId)}</strong>` },
            { label: 'File', render: (target) => `<span class="source-path">${escape(target.file)}</span>` },
            {
              label: 'Tables',
              info: 'The tables whose record changes this file receives. "schema destination" means it also receives table and column changes.',
              render: (target) =>
                `${escape(Array.isArray(target.tables) ? target.tables.join(', ') : JSON.stringify(target.tables ?? []))}${target.schema ? ' · schema destination' : ''}`,
            },
          ],
        })
      : '') +
    `${policy.ready === false ? '<div class="notice warning">Persistence is not ready. Review declared DATA files before writing.</div>' : ''}<p class="muted">${Number(policy.dirtyRecords ?? 0)} records changed since start${dirtyTablesText}.</p><a class="button" href="/_setup/#runtime-configuration">Change the level in Project setup</a></section>`
  );
}
// Old addresses (bookmarks, docs, Lense's "Requests for this page" and "Diagnostics") keep working: each maps to the
// view that replaced it, with its filters renamed to the Activity vocabulary. Unknown keys pass through unchanged.
const AUDIT_KEYS = {
  outcome: 'result',
  entity: 'table',
  search: 'q',
  kind: 'auditKind',
  status: 'httpStatus',
  correlationId: 'auditId',
};
const AUDIT_RESULTS = { success: 'ok', pending: 'running' };
function redirectAuditHash(params) {
  const next = new URLSearchParams();
  for (const [name, value] of params) {
    if (name === 'panel' || !value) continue;
    const key = AUDIT_KEYS[name] ?? name;
    next.set(key, key === 'result' ? (AUDIT_RESULTS[value] ?? value) : value);
  }
  return 'activity' + (String(next) ? '?' + next : '');
}
function redirectTraceHash(params) {
  const traceId = params.get('traceId'),
    spanId = traceId && params.get('spanId');
  if (traceId) for (const name of ['traceId', 'spanId']) params.delete(name);
  const ids = [traceId, spanId].filter(Boolean).map((id) => `/${encodeURIComponent(id)}`);
  return 'activity' + ids.join('') + (String(params) ? '?' + params : '');
}
/** The hash (without #) an old address now means, or null when `hash` is current. */
function redirectHash(hash) {
  const [path = '', query = ''] = String(hash).replace(/^#/, '').split('?');
  const params = new URLSearchParams(query),
    next = new URLSearchParams();
  const tail = (search) => (String(search) ? `?${search}` : '');
  switch (path) {
    case 'dashboard':
      // Health keeps the dashboard's section keys (dashboard-blocking, dashboard-configuration).
      if (params.get('panel') && !params.get('panel').startsWith('dashboard-'))
        params.set('panel', `dashboard-${params.get('panel')}`);
      return `health${tail(params)}`;
    case 'overview':
      return `home${tail(params)}`;
    case 'identity':
      return `access${tail(params)}`;
    case 'evidence':
      return 'activity?tab=pages';
    case 'logs':
      next.set('tab', 'log');
      if (params.get('type')) next.set('type', params.get('type'));
      return `activity?${next}`;
    case 'audit':
      return redirectAuditHash(params);
    case 'trace':
      return redirectTraceHash(params);
    default:
      return null;
  }
}
const decoded = (part) => {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
};
// Deep links are #view, #view?name=value or #view/<segment>…: records (entity, id), portal items (kind, name),
// access (contact), Activity (#activity/<traceId>/<spanId>?filters). An old address is first replaced in place
// (no history entry). An empty hash lands on Health; an unknown one on Home.
const parseHash = () => {
  const target = redirectHash(location.hash);
  if (target !== null) history.replaceState(history.state, '', `#${target}`);
  const [path = '', query = ''] = location.hash.slice(1).split('?');
  const [view = '', ...segments] = path.split('/');
  return {
    view: view || 'health',
    segments: segments.filter(Boolean).map(decoded),
    params: new URLSearchParams(query),
  };
};
let activeView = parseHash().view;
let pendingRoute = null,
  routeNotice = '',
  routeRevision = 0;
// Where a navigation lands: entering a view scrolls to its top and focuses its heading; `#view?panel=<key>` opens,
// scrolls to and highlights that panel once the view's data has loaded (so later content cannot push it away);
// ctx.reveal does the same for an element an action just rendered.
let landing = { view: activeView, top: true, panel: parseHash().params.get('panel') };
// The landed panel stays outlined for a moment, also across the re-renders of polling views.
let landed = null;
const panelTarget = (view, key) => {
  const content = $('#content'),
    quoted = CSS.escape(key);
  return (
    content.querySelector(
      [
        `[data-ui-section="${view}:${quoted}"]`,
        `[data-ui-section="${view}-${quoted}"]`,
        `[data-ui-section="${quoted}"]`,
        `[data-disclosure="${quoted}"]`,
        `[data-panel="${quoted}"]`,
      ].join(', '),
    ) ?? content.querySelector(`#${quoted}`)
  );
};
/** The element of a landed panel that takes the focus: the summary of a section, otherwise the panel itself. */
const landingFocus = (target) => (target?.localName === 'details' ? target.querySelector('summary') : target);
function land() {
  if (landed?.view === activeView) landed.find()?.classList.add('is-landed');
  if (landing?.view !== activeView) return;
  if (landing.top) {
    landing.top = false;
    window.scrollTo(0, 0);
    $('#view-title')?.focus({ preventScroll: true });
  }
  if (!landing.selector && !landing.panel) {
    landing = null;
    return;
  }
  if (!landing.selector && !landing.ready) return;
  const { selector, panel } = landing,
    find = () => (selector ? $('#content').querySelector(selector) : panelTarget(activeView, panel));
  const target = find();
  if (!target) return;
  landing = null;
  if (target.localName === 'details') target.open = true;
  target.scrollIntoView({ block: 'start' });
  if (!target.matches('a, button, input, select, textarea, summary, [tabindex]')) target.setAttribute('tabindex', '-1');
  landingFocus(target).focus({ preventScroll: true });
  target.classList.add('is-landed');
  const mark = (landed = { view: activeView, find });
  setTimeout(() => {
    if (landed !== mark) return;
    landed = null;
    mark.find()?.classList.remove('is-landed');
  }, 2500);
}
let selectedEntity = '';
let filter = '';
let editContext;
let editorVersion = 0;
let confirmAction;
let toastTimer;
let shellCaptureResult;
// Shell capture starts from the site home page; any other portal page can be entered.
let shellCapturePath = '/';
let managedControlPath = '';
const browsers = new Map();
// Rows per page of a table, remembered in this browser (a per-browser convenience; unavailable storage keeps the default).
const rowsKey = (key) => `paqvilo.sim.rows.${key}`;
const storedRows = (key) => {
  try {
    const size = Number(localStorage.getItem(rowsKey(key)));
    return kit.PAGE_SIZES.includes(size) ? size : null;
  } catch {
    return null;
  }
};
const rememberRows = (key, size) => {
  try {
    localStorage.setItem(rowsKey(key), String(size));
  } catch {
    /* storage unavailable: the choice lasts this page */
  }
};
const defaultRows = (key) => {
  if (key === 'activity-log') return kit.PAGE_SIZES.at(-1);
  return key === 'records' ? 20 : kit.PAGE_SIZES[0];
};
const browserFor = (key) => {
  if (!browsers.has(key))
    browsers.set(key, {
      page: 1,
      size: storedRows(key) ?? defaultRows(key),
      search: '',
    });
  return browsers.get(key);
};
const openDisclosures = new Set(),
  disclosureRenderers = new Map();
// Open state of kit sections (`details[data-ui-section]`) across re-renders, by key.
const sectionState = new Map();
function disclosure(key, label, renderer) {
  disclosureRenderers.set(key, renderer);
  return `<details class="panel section-gap disclosure" data-disclosure="${escape(key)}" ${openDisclosures.has(key) ? 'open' : ''}><summary>${escape(label)}</summary><div data-disclosure-body>${openDisclosures.has(key) ? renderer() : ''}</div></details>`;
}
// Unsaved form input belongs to the user until that form is submitted successfully or the
// view changes. Views re-render for lazy loads, refreshes and live updates; restore the
// controls the user changed instead of silently replacing them with stored values.
const drafts = new Map();
const membershipDrafts = new Map();
function rememberDraft(control) {
  const form = control?.closest?.('#content form[id], #content [data-draft-controls][id]');
  // File inputs cannot be restored programmatically; their contents are read immediately.
  if (!form || !control.id || !('value' in control) || control.type === 'file') return;
  if (control.id === 'persona-contact') return;
  if (control.dataset.contactRole) {
    const { contactId } = form.dataset;
    selectedPersona = contactId;
    membershipDrafts.set(contactId, membershipEdit(form));
    return;
  }
  if (
    /* NOSONAR: hasAttribute ignores inherited dataset properties */ form.hasAttribute('data-draft-controls') &&
    !form.dataset.draftControls.split(/\s+/).includes(control.id)
  )
    return;
  if (!drafts.has(form.id)) drafts.set(form.id, new Map());
  drafts
    .get(form.id)
    .set(
      control.id,
      control.type === 'checkbox' || control.type === 'radio' ? { checked: control.checked } : { value: control.value },
    );
}
function restoreDrafts() {
  for (const [formId, controls] of drafts) {
    const form = document.getElementById(formId);
    if (!form) continue;
    for (const [id, saved] of controls) {
      const control = form.querySelector(`#${CSS.escape(id)}`);
      if (!control) continue;
      if ('checked' in saved) control.checked = saved.checked;
      else control.value = saved.value;
    }
  }
  for (const input of $('#content').querySelectorAll('[data-contact-lookup]')) validateContactChoice(input);
}
const lazyValues = new Map();
function lazyJson(label, value) {
  const key = String(lazyValues.size);
  lazyValues.set(key, value);
  return `<details class="section-gap lazy-detail" data-lazy-json="${key}"><summary>${escape(label)}</summary><pre class="json-view"></pre></details>`;
}
/** Client-side paging over the kit (`pageItems`); the page state stays in `browsers` under `key`. */
function sliceRows(key, items, options) {
  const settings = browserFor(key),
    result = kit.pageItems(items, settings, options);
  settings.page = result.page;
  // Keep spaces between words when the search input is redrawn after each key.
  return { ...result, search: settings.search ?? result.search, settings };
}
/** The search box above a hand-built table: shown once the table has more than one page or a search. */
function tableBar(key, total, pages, { search = true } = {}) {
  const settings = browserFor(key);
  if (!search || (total <= kit.PAGE_SIZES[0] && !settings.search && settings.page <= 1)) return '';
  return `<div class="ui-table-bar"><input type="search" data-table-search="${escape(key)}" aria-label="Search ${escape(key)}" placeholder="Search…" value="${escape(settings.search)}"></div>`;
}
/** The bottom controls bar of a hand-built table: count, rows per page and Previous/Next. */
function tableFoot(key, total, pages) {
  const settings = browserFor(key);
  return total ? kit.tableFoot(key, { total, pages, page: settings.page, size: settings.size }) : '';
}
/** A paged kit table keyed by `key` (rows carry `data-table="key"`). */
// Ten rows or fewer need no search box or pager (the kit pages longer lists).
// the shared data table; columns with `sortKey` (and optional `sortValue`) sort client-side.
const pagedTable = (key, items, spec) => {
  const settings = browserFor(key);
  const columns = kit.sortable(spec.columns);
  const sorted = kit.sortItems(kit.filterItems(items, columns, settings.filters), columns, settings.sort);
  return kit.dataTable({
    id: key,
    // every table has its search box, its column filters and the bottom controls bar.
    filters: settings.filters ?? {},
    ...spec,
    columns,
    sort: settings.sort,
    search: spec.search ?? true,
    result: sliceRows(key, sorted, spec.text ? { text: spec.text } : undefined),
  });
};
/**
 * A text box that filters a long `<select>` (options) or checkbox list (`.checkbox-line`, `.checkbox-label`)
 * client-side; shown only for more than ten choices. `target` is the select id or the list container id.
 */
const listFilters = new Map();
function filterBox(target, count, label) {
  if (count <= 10) return '';
  return `<input type="search" autocomplete="off" class="list-filter" id="${escape(target)}-filter" data-filter-target="${escape(target)}" aria-label="${escape(label)}" placeholder="${escape(label)}…" value="${escape(listFilters.get(target) ?? '')}">`;
}
function applyListFilter(input) {
  const target = document.getElementById(input.dataset.filterTarget),
    needle = input.value.trim().toLowerCase();
  listFilters.set(input.dataset.filterTarget, input.value);
  if (!target) return;
  const items =
    target.localName === 'select'
      ? [...target.options]
      : [...target.querySelectorAll('.checkbox-line, .checkbox-label')];
  for (const item of items)
    item.hidden = Boolean(needle) && !item.selected && !item.textContent.toLowerCase().includes(needle);
}
let recordResult,
  recordLoading = false,
  recordError = '',
  recordRead,
  recordTimer;
function stopRecordRead() {
  clearTimeout(recordTimer);
  recordRead?.abort();
  recordRead = undefined;
  recordLoading = false;
}
function linkedPageOptions() {
  const link = pendingRoute?.view === 'records' ? pendingRoute.params : null;
  if (!filter || link?.get('id') !== filter) return {};
  return link.has('partitionid') ? { focus: 'id', partitionid: link.get('partitionid') } : { focus: 'id' };
}
/** Shows another table. Its page, search and sort start again: a column of the table left behind may not exist here. */
function selectEntity(name) {
  if (name === selectedEntity) return;
  const first = !selectedEntity; // a link's record ID is set before the first table is known
  selectedEntity = name;
  if (first) return;
  filter = '';
  const settings = browserFor('records');
  settings.page = 1;
  delete settings.sort;
}
function recordEntities() {
  const names = entities();
  if (!names.includes(selectedEntity)) selectEntity(preferredEntity(names));
  return names;
}
async function loadRecords({ loadingShown = false } = {}) {
  stopRecordRead();
  if (!state?.summaryMode) return;
  recordEntities();
  if (!selectedEntity) return;
  const controller = new AbortController();
  recordRead = controller;
  const settings = browserFor('records');
  recordLoading = true;
  recordError = '';
  if (!loadingShown) render();
  let unsorted = false;
  try {
    const result = await request(
      `/records/${encodeURIComponent(selectedEntity)}?` +
        new URLSearchParams({
          page: settings.page,
          pageSize: settings.size,
          search: filter,
          ...linkedPageOptions(),
          // The runtime sorts the whole table before paging (sortable headers).
          ...(settings.sort ? { sort: settings.sort.key, order: settings.sort.order } : {}),
        }),
      { signal: controller.signal },
    );
    if (recordRead === controller) {
      recordResult = result;
      settings.page = result.page;
    }
  } catch (error) {
    if (recordRead === controller) {
      // The sorted column is gone (another import or preset): show the table in its own order.
      unsorted = Boolean(settings.sort) && error.details?.error?.parameter === 'sort';
      recordError = error.message;
    }
  } finally {
    if (recordRead === controller) {
      recordRead = undefined;
      recordLoading = false;
      if (activeView === 'records' && !unsorted) render();
    }
  }
  if (unsorted) {
    delete settings.sort;
    await loadRecords();
  }
}
// Contacts for persona choices: one page of 20, never the whole table. When that page holds every
// contact the choices stay a `<select>`; otherwise each choice is a server-searched lookup (`contactLookup`).
const CONTACT_PAGE = 20;
let contactDirectory = { items: [], total: 0 };
const contactCache = new Map();
const rememberContacts = (rows) => {
  for (const row of rows) {
    const key = personaId(row.contactid);
    contactCache.delete(key);
    contactCache.set(key, row);
  }
  while (contactCache.size > 200) contactCache.delete(contactCache.keys().next().value);
  return rows;
};
const contactList = () => state?.data?.contact ?? contactDirectory.items;
const contactsComplete = () => Boolean(state?.data?.contact) || contactDirectory.items.length >= contactDirectory.total;
const findContact = (id) =>
  contactList().find((record) => personaId(record.contactid) === personaId(id)) ??
  (contactsComplete() ? undefined : contactCache.get(personaId(id)));
function clearContactChoices() {
  clearTimeout(lookupTimer);
  lookupGeneration++;
  lookupMatches.clear();
  contactCache.clear();
}
async function loadContacts(left) {
  if (state?.data?.contact) return;
  try {
    const result = await request(`/records/contact?page=1&pageSize=${CONTACT_PAGE}`);
    if (left()) return;
    clearContactChoices();
    contactDirectory = {
      items: rememberContacts(result.items ?? []),
      total: Number(result.total ?? result.items?.length ?? 0),
    };
    if (contactsComplete()) return;
    const wanted = [
      selectedPersona,
      sessionPick,
      browserSession?.contactId,
      state?.status?.effectiveIdentity?.contactId,
    ].filter((id) => id && !findContact(id));
    for (const id of new Set(wanted.map(personaId))) {
      const page = await request(`/records/contact?search=${encodeURIComponent(id)}&pageSize=${CONTACT_PAGE}`);
      if (left()) return;
      rememberContacts(page.items ?? []);
    }
  } catch (error) {
    if (left()) return;
    clearContactChoices();
    contactDirectory = { items: [], total: 0 };
    notify(error.message, true);
  }
}
// Lookup search: GET /records/contact?search=<q>&pageSize=20 fills the datalist; choosing an entry sets the hidden id.
let lookupTimer,
  lookupGeneration = 0;
const lookupMatches = new Map();
const lookupText = (record) => `${contactLabel(record)} (${record.contactid})`;
/**
 * A contact choice for `id`: a `<select>` when every contact is loaded, else a search box with a datalist
 * backed by the server and a hidden `#id` input holding the contact id. `fixed` adds leading choices
 * such as "Keep current persona" ([[value, label]]).
 */
function contactChoice(id, label, selectedId, { fixed = [], help = '' } = {}) {
  const describedBy = help ? ` aria-describedby="${escape(id)}-help"` : '';
  const fieldHelpHtml = help ? kit.fieldHelp(id, help) : '';
  if (contactsComplete()) {
    const options = [
      ...fixed.map(([value, text]) => [value, text]),
      ...contactList().map((record) => [record.contactid, contactLabel(record)]),
    ];
    const optionHtml = options
      .map(
        ([value, text]) =>
          `<option value="${escape(value)}" ${(personaId(value) === personaId(selectedId) && value !== '__keep') || value === selectedId ? 'selected' : ''}>${escape(text)}</option>`,
      )
      .join('');
    return `<label for="${escape(id)}">${escape(label)}</label><select id="${escape(id)}"${describedBy}>${optionHtml}</select>${fieldHelpHtml}`;
  }
  const chosen =
    fixed.find(([value]) => value === selectedId)?.[1] ??
    (findContact(selectedId) ? lookupText(findContact(selectedId)) : '');
  const matches = lookupMatches.get(id) ?? contactList();
  const fixedOptions = fixed
    .map(([value, text]) => `<option value="${escape(text)}" data-contact-value="${escape(value)}"></option>`)
    .join('');
  const matchOptions = matches
    .map(
      (record) =>
        `<option value="${escape(lookupText(record))}" data-contact-value="${escape(record.contactid)}"></option>`,
    )
    .join('');
  const helpText = help ? ` ${help}` : '';
  return (
    `<label for="${escape(id)}-search">${escape(label)}</label><input type="search" id="${escape(id)}-search" list="${escape(id)}-options" data-contact-lookup="${escape(id)}" autocomplete="off" value="${escape(chosen)}" placeholder="Type a name or contact id" aria-describedby="${escape(id)}-search-help">` +
    `<datalist id="${escape(id)}-options">${fixedOptions}${matchOptions}</datalist>` +
    `<input type="hidden" id="${escape(id)}" value="${escape(selectedId ?? '')}">` +
    kit.fieldHelp(
      `${id}-search`,
      `${contactDirectory.total} contacts: type to search the server (20 matches at a time), then pick an entry.${helpText}`,
    )
  );
}
function lookupOption(input) {
  return [...(input.list?.options ?? [])].find((option) => option.value === input.value);
}
function validateContactChoice(input) {
  const hidden = document.getElementById(input.dataset.contactLookup);
  const chosen = findContact(hidden.value);
  const valid =
    lookupOption(input)?.dataset.contactValue === hidden.value || (chosen && lookupText(chosen) === input.value);
  input.setCustomValidity(valid ? '' : 'Choose a contact or one of the listed options.');
}
function contactLookupInput(input) {
  rememberDraft(input);
  const id = input.dataset.contactLookup;
  const hidden = document.getElementById(id);
  clearTimeout(lookupTimer);
  const generation = ++lookupGeneration;
  const exact = lookupOption(input);
  if (exact) hidden.value = exact.dataset.contactValue;
  validateContactChoice(input);
  if (exact) {
    rememberDraft(hidden);
    contactChosen(id, hidden.value);
    return;
  }
  const query = input.value.trim();
  lookupTimer = setTimeout(async () => {
    try {
      const result = await request(`/records/contact?search=${encodeURIComponent(query)}&pageSize=${CONTACT_PAGE}`);
      if (generation !== lookupGeneration) return;
      lookupMatches.set(id, rememberContacts(result.items ?? []));
      const options = document.getElementById(`${id}-options`);
      if (options)
        options.innerHTML =
          [...options.querySelectorAll('[data-contact-value]')]
            .filter((option) => !findContact(option.dataset.contactValue))
            .map((option) => option.outerHTML)
            .join('') +
          lookupMatches
            .get(id)
            .map(
              (record) =>
                `<option value="${escape(lookupText(record))}" data-contact-value="${escape(record.contactid)}"></option>`,
            )
            .join('');
    } catch (error) {
      if (generation === lookupGeneration) notify(error.message, true);
    }
  }, 250);
}
/** The effect of choosing a contact, for selects and lookups alike. */
function contactChosen(id, value) {
  if (id === 'session-contact') {
    drafts.delete('session-picker');
    sessionPick = value;
    const button = document.querySelector('[data-action="session-sign-in"]');
    if (button) button.textContent = `Sign in as ${contactLabel(findContact(value)) || value}`;
  }
  if (id === 'persona-contact') {
    // An explicit picker change discards this contact's edits. Browser history keeps drafts by ID.
    membershipDrafts.delete($('#persona-form').dataset.contactId);
    choosePersona(value);
    render();
  }
}
let accessRules,
  accessRulesError = '';
async function loadAccessRules() {
  try {
    accessRules = await request('/portal-access-rules');
    accessRulesError = '';
  } catch (error) {
    accessRules = undefined;
    accessRulesError = error.message;
  }
  if (activeView === 'portal') render();
}
let environmentResult,
  environmentError = '',
  enrichmentReport = null;
async function loadEnvironment() {
  try {
    environmentResult = await request('/environment');
    environmentError = '';
  } catch (error) {
    environmentResult = undefined;
    environmentError = error.message;
  }
  if (activeView === 'environment') render();
}
// Module load state per view: a module renders only after its data arrived; a failed load shows its error.
const moduleLoads = new Map();
// The data of a view is read by one load at a time (a navigation and a refresh can both ask for it): a read that
// started before a change never answers after the read that follows the change. Each view has its own turn, so a view
// whose data is slow does not hold back the view the user opens next.
const viewLoads = new Map();
function loadView() {
  const view = activeView;
  // Opening Activity counts from the moment it is opened, also when the user leaves before its lists have arrived.
  if (activeView === 'activity')
    try {
      localStorage.setItem(ACTIVITY_SEEN, '1');
    } catch {
      /* storage unavailable: Home keeps the step open */
    }
  // Each turn belongs to an entry of the fixed `views` list, never to a name read from the address.
  const entry = views.find(({ id }) => id === view);
  if (!entry) return loadViewOnce(view).finally(beginRequest({}));
  let turn = viewLoads.get(entry);
  if (!turn) {
    turn = oneAtATime(() => loadViewOnce(view));
    viewLoads.set(entry, turn);
  }
  // The workspace stays marked busy for the whole load, also between its requests.
  return turn().finally(beginRequest({}));
}
/* NOSONAR: single-pass routine, splitting it would change shared state */ async function loadViewOnce(view) {
  // The user left this view (while its turn was waiting, or while one of its reads was unanswered): the view that is
  // open now has a load of its own, and this one neither renders it nor moves its focus.
  const revision = routeRevision;
  const left = () => activeView !== view || routeRevision !== revision;
  if (left()) return;
  const module = moduleFor(activeView),
    loading = activeView;
  if (module?.load) {
    try {
      await module.load(ctx);
      moduleLoads.set(loading, { loaded: true });
    } catch (error) {
      moduleLoads.set(loading, { loaded: moduleLoads.get(loading)?.loaded === true, error });
    }
    if (left()) return;
    // Health draws its own result, including errors and the starting state, on the first load and every poll.
    if (view !== 'health' || moduleLoads.get(view)?.error) render();
  }
  if (view === 'home') await loadHomeFacts();
  if (view === 'operations') {
    await loadOperations().catch((error) => notify(error.message, true));
    if (left()) return;
    if (!powerPages()) render();
  }
  if (view === 'records') await loadRecords({ loadingShown: !recordResult && !recordError });
  if (['access', 'scenarios'].includes(view)) {
    const catalogue = await loadPersonaReport(request);
    if (left()) return;
    personaCatalogue = catalogue.version === 1 ? catalogue : undefined;
    await loadContacts(left);
    if (left()) return;
    render();
  }
  if (view === 'access') {
    await loadExternalIdentities();
    if (left()) return;
    render();
  }
  if (view === 'portal') await loadAccessRules();
  if (view === 'environment') await loadEnvironment();
  if (view === 'dataverse') {
    const staff = async () => {
      if (capabilities().modelDriven === false) await loadAppSurfaceNodes();
      if (usesStaffSession()) await loadStaffSession();
    };
    await Promise.all([staff(), loadDataverse()]);
    if (!left()) render();
  }
  if (left()) return;
  await followRoute();
  // The view's data is in: a panel the link named either lands now or does not exist here.
  if (landing?.view === activeView) landing.ready = true;
  land();
  if (landing?.view === activeView) landing = null;
}
/** Filters and selections a deep link sets before its view loads. */
function applyRoute(view, params, segments = []) {
  routeRevision++;
  const has = [...params.keys()].length > 0;
  if (view === 'records') {
    stopRecordRead();
    recordError = '';
    if (params.get('entity')) {
      selectEntity(params.get('entity'));
      recordResult = undefined;
      browserFor('records').page = 1;
    }
    if (params.has('id')) {
      filter = params.get('id') ?? '';
      browserFor('records').page = 1;
    }
  }
  if (view === 'access' && params.get('contact')) choosePersona(params.get('contact'));
  if (view === 'operations' && params.get('key')) {
    selectedOperation = params.get('key');
    openDisclosures.add('operation-edit');
    landing = { ...(landing?.view === view ? landing : { view }), panel: 'operation-edit' };
  }
  moduleFor(view)?.route?.(ctx, params, segments);
  routeNotice = '';
  $('#editor-route').hidden = true;
  pendingRoute = has ? { view, params } : null;
}
function recordMapping() {
  const mapping = collection('mappings').find((item) => (item.logicalName || item.entity) === selectedEntity);
  return { ...mapping, idColumn: mapping?.idColumn || selectedEntity + 'id' };
}
function recordRows() {
  return state.summaryMode ? recordResult?.items || [] : state.data?.[selectedEntity] || [];
}
async function followRecord(route) {
  const table = route.params.get('entity');
  if (table && table !== selectedEntity) {
    routeNotice = `Table ${table} is unavailable. No record was opened.`;
    render();
    return;
  }
  const id = route.params.get('id');
  const mapping = recordMapping();
  const { idColumn } = mapping;
  const match = recordRows().find(linkedRecord(mapping, id, route.params.get('partitionid')));
  if (match) await openEditor('records', String(match[idColumn] ?? match.id), match.partitionid);
  else {
    routeNotice = `No ${selectedEntity} record has ID ${id}; the list shows records whose values contain it.`;
    render();
  }
}
/** Actions a deep link asks for once its data is loaded: open a record or portal item. */
async function followRoute() {
  const route = pendingRoute;
  if (route?.view !== activeView || !state) return;
  const linked =
    (route.view === 'records' && route.params.get('id')) || (route.view === 'portal' && route.params.get('name'));
  if (linked && $('#editor').open) {
    route.deferred = true;
    $('#editor-route').hidden = false;
    return;
  }
  pendingRoute = null;
  $('#editor-route').hidden = true;
  if (route.view === 'records' && route.params.get('id')) return followRecord(route);
  if (route.view === 'portal') {
    const editorName = {
      settings: 'portal-settings',
      snippets: 'portal-snippets',
      roles: 'portal-roles',
      'access-rules': 'portal-access-rules',
    }[route.params.get('kind')];
    if (editorName && route.params.get('name')) await openEditor(editorName, route.params.get('name'));
  }
}
const config = () => state?.config || {};
const collection = (name) => config()[name] || state?.[name] || [];
const entities = () =>
  [
    ...new Set([
      ...Object.keys(state?.data || {}),
      ...Object.keys(state?.status?.tableCounts || {}),
      ...collection('mappings')
        .map((item) => item.logicalName || item.entity)
        .filter(Boolean),
    ]),
  ].sort(/* NOSONAR: preserve default string coercion */);
const preferredEntity = (names) => {
  if (powerPages()) {
    const authored = new Set(
      collection('mappings')
        .filter((item) => !item.dataverseOnly && !item.modelDrivenSource)
        .map((item) => item.logicalName || item.entity),
    );
    const name = names.find((item) => authored.has(item));
    if (name) return name;
  }
  return names[0] || '';
};
// The page heading of a built-in view, followed by its guide. The heading is the sidebar label and the
// eyebrow its sidebar group, so the page names where a link landed; the guide intro is the one description, and
// `description` shows only for a view without a help entry.
const viewLabel = (id) => views.find((view) => view.id === id)?.label ?? id;
// no title block. The breadcrumb names the page; the hidden H1 keeps the focus target; "How this works" is
// the (i) after the breadcrumb; the view's actions (and its Filters toggle) are one toolbar row above the content.
const heading = (description, action = '', options = {}) =>
  kit.pageChrome({
    breadcrumb: { section: groupOf(activeView), page: viewLabel(activeView) },
    help: aboutOf(activeView) ?? (description ? { text: description } : null),
    actions: action,
    ...options,
  });
const EFFECTS = {
  data: ['Changes local data', 'amber'],
  saves: ['Saves a definition only', ''],
  sources: ['Re-reads source files', ''],
  browser: ['This browser only', ''],
  read: ['Read only', 'neutral'],
};
/**
 * The ordered steps of a view: each links to the panel that does it (`#view?panel=key`), says what happens and
 * whether it changes local data (`effect`: data, browser or read).
 */
// a step reads as its link and effect; what it does is its tooltip and (i), not a visible sentence.
const steps = (key, items) => {
  const rows = items
    .map(({ label, href, detail, effect }) => {
      const link = href
        ? `<a href="${escape(href)}" title="${escape(detail)}">${escape(label)}</a>`
        : `<strong title="${escape(detail)}">${escape(label)}</strong>`;
      const effectBadge = badge(...EFFECTS[effect]);
      const info = kit.info({ label: `About ${label}`, text: detail });
      return `<li>${link}${effectBadge}${info}</li>`;
    })
    .join('');
  return `<ol class="sim-steps" data-steps="${escape(key)}" aria-label="Steps">${rows}</ol>`;
};
/** Actions side by side with what each does and whether it changes local data (`[[buttonHtml, detail, effect]]`). */
// each action is its button and its effect badge; what it does is behind the (i).
const actionList = (rows) => {
  const items = rows
    .map(([button, detail, effect]) => {
      const effectBadge = badge(...EFFECTS[effect]);
      return `<div class="action-row">${button}${effectBadge}${kit.info({ label: 'What this does', text: detail })}</div>`;
    })
    .join('');
  return `<div class="action-list">${items}</div>`;
};
const addButton = (name, label) =>
  `<button class="button primary" type="button" data-add="${name}" aria-label="${escape(label)}"${name === 'records' ? disabledRecordAction('create') : ''}>+ ${escape(label)}</button>`;
const empty = (title, description, action = '') =>
  `<div class="empty"><div class="empty-icon" aria-hidden="true">◇</div><h2>${escape(title)}</h2><p>${escape(description)}</p>${action}</div>`;
const partitionQuery = (partition) => (partition == null ? '' : '?partitionid=' + encodeURIComponent(partition));
const rowActions = (name, id, partition) => {
  const identity = `data-id="${escape(id)}"` + (partition == null ? '' : ` data-partition="${escape(partition)}"`);
  return `<button class="button small" type="button" data-edit="${name}" ${identity} data-row-open${name === 'records' ? disabledRecordAction('update') : ''}>Edit</button><button class="button small quiet" type="button" data-delete="${name}" ${identity} aria-label="Delete ${escape(id)}"${name === 'records' ? disabledRecordAction('delete') : ''}>Delete</button>`;
};
const objectValue = (value) => {
  if (value === undefined || value === null) return '—';
  return typeof value === 'object' ? stringifyJson(value) : String(value);
};
const previewValue = (value) => {
  const text = objectValue(value);
  return text.length > 140 ? text.slice(0, 137) + '…' : text;
};

// Keep feedback outside the rendered panel so lazy loading and chained saves do not
// erase it. Counts represent actual outstanding requests, including overlapping reads.
let pendingRequests = 0,
  pendingWrites = 0;
function beginRequest(options) {
  const writing = options.method && !['GET', 'HEAD'].includes(options.method.toUpperCase());
  pendingRequests++;
  if (writing) pendingWrites++;
  const update = () => {
    const feedback = $('#activity-feedback');
    feedback.hidden = pendingRequests === 0;
    let message = '';
    if (pendingWrites) message = 'Applying local changes…';
    else if (pendingRequests) message = 'Loading workspace data…';
    if (feedback.textContent !== message) feedback.textContent = message;
    $('#content').setAttribute('aria-busy', String(pendingRequests > 0));
  };
  update();
  return () => {
    pendingRequests--;
    if (writing) pendingWrites--;
    update();
  };
}
const pendingButtons = new WeakMap(),
  pendingScopes = new Map();
const operationScope = (node) => {
  const scope = node?.closest(
    'form, [data-operation-scope], #persona-session-panel, #persona-management-panel, #persona-scenarios-panel',
  );
  // Row actions and their nested role/password forms share one mutation boundary.
  return scope?.closest('[data-operation-scope]') ?? scope;
};
const intersectsPendingScope = (scope) =>
  Boolean(
    scope &&
    [...pendingScopes.values()].some((operation) => {
      const pending = operation.id ? document.getElementById(operation.id) : operation.currentScope;
      // A row and the editor opened for the same record carry the same named scope and share one lock.
      const named = scope.dataset?.operationScope;
      return (
        pending &&
        (scope.contains(pending) || pending.contains(scope) || (named && named === pending.dataset?.operationScope))
      );
    }),
  );
const controlIdentity = (node, index) =>
  node.id || JSON.stringify([node.localName, node.name, node.type, { ...node.dataset }, index]);
const controlValue = (node) => ({
  value: node.value,
  checked: node.checked,
  ...(node.localName === 'select'
    ? {
        selected: [...node.selectedOptions].map((option) => ({
          value: option.value,
          text: option.textContent,
          data: { ...option.dataset },
          index: option.index,
        })),
      }
    : {}),
});
const applyControlValue = (node, value) => {
  if (!value || node.type === 'file') return;
  if (node.localName === 'select' && Array.isArray(value.selected)) {
    const options = [...node.options],
      used = new Set();
    const sameData = (left, right) =>
      Object.keys(left).length === Object.keys(right).length &&
      Object.entries(left).every(([key, item]) => right[key] === item);
    const selected = value.selected
      .map((saved) => {
        const candidates = options.filter((option) => !used.has(option) && option.value === saved.value);
        const match =
          candidates.find((option) => sameData(saved.data, option.dataset) && option.textContent === saved.text) ??
          candidates.find((option) => sameData(saved.data, option.dataset)) ??
          candidates.find((option) => option.textContent === saved.text) ??
          candidates.find((option) => option.index === saved.index) ??
          candidates[0];
        if (match) used.add(match);
        return match;
      })
      .filter(Boolean);
    if (selected.length || value.selected.length === 0) {
      if (node.multiple) for (const option of options) option.selected = used.has(option);
      else node.selectedIndex = selected[0]?.index ?? -1;
    }
  } else if (typeof value.value === 'string') node.value = value.value;
  if (typeof value.checked === 'boolean') node.checked = value.checked;
};
function lockOperationScope(operation) {
  const scope = operation.id ? document.getElementById(operation.id) : operation.scope;
  if (!scope?.isConnected) return;
  if (operation.currentScope === scope) return;
  // A row and the editor opened for the same record carry the same named scope and lock together.
  const named = scope.dataset.operationScope;
  const linked = named
    ? [...document.querySelectorAll(`[data-operation-scope="${CSS.escape(named)}"]`)].filter((node) => node !== scope)
    : [];
  const controls = [scope, ...linked].flatMap((root) => [...root.querySelectorAll('input, textarea, select, button')]);
  operation.current = controls.map((node, index) => {
    const key = controlIdentity(node, index),
      previous = { node, disabled: node.disabled, value: controlValue(node), text: node.textContent };
    const sameContact = operation.scope.dataset.contactId === scope.dataset.contactId;
    if (sameContact) applyControlValue(node, operation.values.get(key));
    node.disabled = true;
    if (key === operation.buttonKey) {
      node.textContent = 'Working…';
      node.setAttribute('aria-busy', 'true');
    }
    return { ...previous, key: sameContact ? key : undefined };
  });
  operation.currentScope = scope;
  operation.linkedScopes = linked;
  for (const node of [scope, ...linked]) {
    node.dataset.pendingAction = 'true';
    node.setAttribute('aria-busy', 'true');
  }
}
/* NOSONAR */ function finishPendingButton(button, failed) {
  const operation = pendingButtons.get(button);
  if (!operation) return false;
  for (const previous of operation.current) {
    const { node } = previous;
    if (!node.isConnected) continue;
    node.disabled = previous.disabled;
    applyControlValue(node, failed ? operation.values.get(previous.key) : previous.value);
    if (node.localName === 'button') {
      node.textContent = previous.text;
      node.removeAttribute('aria-busy');
    }
  }
  for (const scope of [operation.currentScope, ...(operation.linkedScopes ?? [])])
    if (scope) {
      delete scope.dataset.pendingAction;
      scope.removeAttribute('aria-busy');
    }
  if (operation.id) pendingScopes.delete(operation.id);
  pendingButtons.delete(button);
  if (document.activeElement === document.body) {
    const focus = operation.focused?.isConnected
      ? operation.focused
      : operation.current.find((item) => item.key === operation.buttonKey)?.node;
    if (focus?.isConnected && !focus.disabled) focus.focus({ preventScroll: true });
  }
  return true;
}
function restorePendingScopes() {
  for (const operation of pendingScopes.values()) lockOperationScope(operation);
}
function setButtonPending(button, pending, failed = false) {
  if (!button) return true;
  if (pending) {
    if (pendingButtons.has(button)) return false;
    const scope = operationScope(button),
      controls = scope ? [...scope.querySelectorAll('input, textarea, select, button')] : [button];
    if (intersectsPendingScope(scope)) return false;
    const values = new Map(controls.map((node, index) => [controlIdentity(node, index), controlValue(node)]));
    const operation = {
      scope: scope ?? button,
      id: scope?.id,
      buttonKey: controlIdentity(button, controls.indexOf(button)),
      values,
      current: [],
      focused: document.activeElement,
    };
    pendingButtons.set(button, operation);
    if (operation.id) pendingScopes.set(operation.id, operation);
    if (scope) lockOperationScope(operation);
    else {
      operation.current = [{ node: button, disabled: button.disabled, text: button.textContent }];
      button.disabled = true;
      button.textContent = 'Working…';
      button.setAttribute('aria-busy', 'true');
    }
  } else if (!finishPendingButton(button, failed)) return;
  return true;
}

document.addEventListener(
  'submit',
  (event) => {
    if (event.target.closest('[data-pending-action]') || intersectsPendingScope(operationScope(event.target))) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  },
  true,
);
document.addEventListener(
  'click',
  (event) => {
    if (event.target.closest('[data-pending-action]') || intersectsPendingScope(operationScope(event.target))) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  },
  true,
);
document.addEventListener(
  'cancel',
  (event) => {
    if (event.target.matches('dialog') && event.target.querySelector('[data-pending-action]')) event.preventDefault();
  },
  true,
);

async function readSimResponse(response) {
  const text = await response.text();
  let result;
  try {
    result = text ? parseJson(text) : {};
  } catch {
    throw new Error(`Simulator returned invalid JSON (${response.status}).`);
  }
  if (response.ok) return result;
  const message = typeof result.error === 'string' ? result.error : result.error?.message;
  throw Object.assign(new Error(message || result.message || `Request failed (${response.status}).`), {
    details: result,
    status: response.status,
  });
}

async function request(path, options = {}, { download = false, background = false } = {}) {
  // A periodic status read must not mark the whole workspace busy or interrupt screen readers.
  const finish = background ? null : beginRequest(options);
  const deadline = AbortSignal.timeout(120_000);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  try {
    const response = await fetch(`${API}${path}`, {
      ...options,
      signal,
      headers: {
        'Content-Type': 'application/json',
        ...(options.method && options.method !== 'GET' && state?.csrf ? { 'X-Sim-CSRF': state.csrf } : {}),
        ...options.headers,
      },
      cache: 'no-store',
    });
    if (download && response.ok) return await response.blob();
    return await readSimResponse(response);
  } catch (error) {
    if (deadline.aborted)
      throw new Error(
        options.method && !['GET', 'HEAD'].includes(options.method.toUpperCase())
          ? 'The local operation timed out. Its result may be unknown; refresh the workspace and check before retrying.'
          : 'The local request timed out. Refresh the workspace to try again.',
        { cause: error },
      );
    throw error;
  } finally {
    finish?.();
  }
}

function notify(message, error = false) {
  clearTimeout(toastTimer);
  const el = $('#notification');
  el.setAttribute('role', error ? 'alert' : 'status');
  el.textContent = message;
  el.classList.toggle('error', error);
  el.hidden = false;
  toastTimer = setTimeout(
    () => {
      el.hidden = true;
    },
    error ? 9000 : 4500,
  );
}

// This browser's own sign-in session: a cookie the Mirage sets on the browser that asks.
// It is separate from the default persona that the local sign-in page offers.
let browserSession = null,
  sessionPick = '';
async function loadSession() {
  try {
    const session = await request('/session');
    browserSession = {
      signedIn: Boolean(session.signedIn),
      contactId: session.contactId ?? null,
      name: session.name ?? null,
      roles: Array.isArray(session.roles) ? session.roles : [],
      roleSource: session.roleSource ?? 'memberships',
      accountId: session.accountId ?? null,
      identityProvider:
        session.identityProvider && typeof session.identityProvider === 'object' ? session.identityProvider : null,
    };
  } catch (error) {
    browserSession = { signedIn: false, roles: [], error: error.message };
  }
  // The classic publishing preview cookie of this browser (GET /session/preview); null when the Mirage does not report it.
  browserSession.preview = await request('/session/preview').catch(() => null);
}
// External identity records (GET /session/identities: { table, identities, registrations }),
// for the access view; null when this Mirage does not report them.
let externalIdentities;
async function loadExternalIdentities() {
  try {
    const result = await request('/session/identities');
    externalIdentities = {
      table: typeof result?.table === 'string' ? result.table : null,
      identities: Array.isArray(result?.identities) ? result.identities : [],
    };
  } catch {
    externalIdentities = null;
  }
}
/** The provider the portal's sign-in uses (its default one), or null: the local sign-in page. */
function signInProvider() {
  const idp = browserSession?.identityProvider;
  if (!idp?.available) return null;
  const providers = Array.isArray(idp.providers) ? idp.providers : [];
  return providers.find((item) => item?.default) || providers[0] || null;
}
/** How the portal signs in, as label/value rows: the provider, its callback and the local identity provider. */
function signInRoute() {
  const idp = browserSession?.identityProvider;
  const provider = signInProvider();
  if (!provider) {
    const reason = idp?.reason ? ` (${idp.reason})` : '';
    return [['Sign-in', `Local sign-in page${reason}`]];
  }
  const typeText = provider.type ? ` (${provider.type})` : '';
  const portText = idp.port ? ` (port ${idp.port})` : '';
  let localIdp = 'Not reported';
  if (idp.origin) localIdp = `${idp.origin}${portText}`;
  else if (idp.port) localIdp = `Port ${idp.port}`;
  return [
    ['Identity provider', `${provider.caption || provider.name || provider.id}${typeText}`],
    ['Callback path', provider.callbackPath || 'Not reported'],
    ['Local identity provider', localIdp],
  ];
}
/**
 * The portal's own sign-in for this browser, as a person runs it: the administration mints a single-use ticket
 * (the identity provider's login with a login_hint when the site has one, otherwise the local persona sign-in) and
 * navigates to it. The portal spends the ticket and comes back to this view; the session cookie is set by the portal.
 */
async function signInThroughPortal(contactId) {
  const { url } = await request('/session/portal-ticket', {
    method: 'POST',
    body: JSON.stringify({
      action: 'sign-in',
      contactId,
      provider: signInProvider()?.id ?? null,
      returnHash: location.hash || '#access',
    }),
  });
  location.assign(url);
}
/** The portal's sign-out through a ticket: the portal ends the session (through the provider's end-session) and comes back. */
async function signOutThroughPortal() {
  const { url } = await request('/session/portal-ticket', {
    method: 'POST',
    body: JSON.stringify({ action: 'sign-out', returnHash: location.hash || '#access' }),
  });
  location.assign(url);
}
/** The simulation override: explicit web roles for this browser's signed-in session; null clears it. */
async function setSessionRoles(roles) {
  await request('/session/roles', { method: 'POST', body: JSON.stringify({ roles }) });
  if (!(await refresh()))
    throw new Error('The web roles were saved, but the workspace could not be read back. Select Refresh to try again.');
}
/**
 * The simulation override: explicit web-role names for this browser's signed-in session instead
 * of the contact's memberships. It applies on top of a real sign-in and never signs in by itself.
 */
function sessionOverrideForm() {
  const session = browserSession || {};
  const override = session.roleSource === 'override';
  const disabled = session.signedIn ? '' : ' disabled';
  return `<section class="advanced-content"><div class="panel-heading"><h2>Simulation override</h2>${badge(override ? 'Override active' : 'No override', override ? 'amber' : '')}</div>${panelHelp('access.session-override', 'the simulation override')}${session.signedIn ? '' : '<div class="notice section-gap">Sign this browser in through the portal first.</div>'}<form id="session-override-form" class="form-grid"><div><label for="override-roles">Web roles for ${escape(session.signedIn ? session.name || session.contactId : "this browser's session")}</label><input id="override-roles" value="${escape(override ? formatRoleNames(session.roles || [], knownRoleNames()) : '')}" placeholder="Authenticated Users, Administrators"${disabled}><p class="note field-help">${ROLE_NAMES_HELP}</p></div><div class="toolbar"><button class="button primary" type="submit"${disabled}>Apply override</button>${override ? '<button class="button" type="button" data-action="session-override-clear">Clear override</button>' : ''}</div></form></section>`;
}
/**
 * The classic publishing preview toggle (Enable / Disable preview): only a signed-in contact whose web roles hold the
 * Preview Unpublished Entities website access permission sees it. Without the cookie preview is on; Use the default clears it.
 */
function publishingPreviewPanel() {
  const preview = browserSession?.preview;
  if (!preview?.eligible) return '';
  const on = preview.enabled === true;
  const next = on ? 'false' : 'true';
  const clear =
    preview.cookie?.value == null
      ? ''
      : '<button class="button" type="button" data-action="publishing-preview" data-enabled="null">Use the default</button>';
  return `<section class="panel"><div class="panel-heading"><h2>Publishing preview</h2>${badge(on ? 'Preview on' : 'Preview off', on ? 'green' : '')}</div>${panelHelp('access.publishing-preview', 'publishing preview')}<p class="note">${on ? 'This browser sees unpublished pages, content snippets and web files.' : 'This browser sees only published content, as a visitor without the right does.'}</p><div class="toolbar"><button class="button primary" type="button" data-action="publishing-preview" data-enabled="${next}">${on ? 'Turn preview off' : 'Turn preview on'}</button>${clear}</div></section>`;
}
const sessionSummary = () => {
  if (!browserSession) return "Loading this browser's session";
  if (browserSession.signedIn) return `Signed in as ${browserSession.name || browserSession.contactId}`;
  return 'Anonymous: this browser is not signed in';
};
const contactLabel = (record) =>
  record ? record.fullname || [record.firstname, record.lastname].filter(Boolean).join(' ') || record.contactid : '';
function sessionPanel() {
  if (personaCatalogue?.enabled) return personaSessionPanel(personaCatalogue, browserSession, selectedPersonaKey);
  const session = browserSession || { signedIn: false, roles: [] };
  const contacts = contactList();
  const wanted = personaId(
    sessionPick || (session.signedIn ? session.contactId : '') || selectedPersona || contacts[0]?.contactid,
  );
  const chosen = findContact(wanted) || contacts[0];
  const signOut = session.signedIn
    ? '<button class="button" type="button" data-action="session-sign-out">Sign out</button>'
    : '';
  const provider = signInProvider();
  const roleNote = session.roleSource === 'override' ? ' (simulation override)' : '';
  const sessionFacts = facts([
    ['This browser', `<strong>${escape(sessionSummary())}</strong>`],
    ['Web roles', `${escape((session.roles || []).join(', ') || 'No roles')}${roleNote}`],
    session.accountId ? ['Account', escape(session.accountId)] : null,
  ]);
  const signOutToolbar = signOut ? `<div class="toolbar">${signOut}</div>` : '';
  return `<section class="panel"><div class="panel-heading"><h2>This browser's session</h2>${session.roleSource === 'override' ? badge('Simulation override', 'amber') : ''}${badge(session.signedIn ? 'Signed in' : 'Anonymous', session.signedIn ? 'green' : '')}</div>${panelHelp('access.session', "this browser's session")}<p class="note">Sign in runs ${provider ? "the exported identity provider's login, answered by the local identity provider," : 'the local sign-in page'} and comes back here.</p>${sessionFacts}<div class="detail-list section-gap" id="sign-in-route">${signInRoute()
    .map(
      ([title, value]) =>
        `<div class="row"><span class="row-title">${escape(title)}</span><span class="row-detail source-path">${escape(value)}</span></div>`,
    )
    .join('')}</div>${session.error ? `<div class="notice warning section-gap">${escape(session.error)}</div>` : ''}${
    contacts.length
      ? `<div class="form-grid section-gap" id="session-picker" data-draft-controls="session-contact session-contact-search"><div>${contactChoice('session-contact', 'Persona for this browser', chosen?.contactid)}</div></div><div class="toolbar"><button class="button primary" type="button" data-action="session-sign-in">Sign in as ${escape(contactLabel(chosen))}</button>${signOut}</div>`
      : `<div class="notice section-gap">No local contacts to sign in as yet: create a persona below.</div>${signOutToolbar}`
  }</section>`;
}
/** The lists the state summary only counts (`listed`), read from their own routes into the place the views read them. */
async function readListed(next) {
  const target = next.config ?? next;
  await Promise.all(
    Object.entries(next.listed ?? {}).map(async ([name, { count, route }]) => {
      const answer = count ? await request(route.slice('/_sim/api'.length)) : [];
      target[name] = answer.items ?? answer;
    }),
  );
}
/** The header says a moved server time on every page. */
async function showServerTime() {
  const route = '/__sim/api/time';
  const status = hasRoute(route) ? await request('/time').catch(() => null) : null;
  const text = movedTimeText(status);
  const link = $('#moved-time');
  link.hidden = !text;
  if (text) link.textContent = text;
}
async function refreshOnce() {
  try {
    const next = await request('/state?summary=1');
    await readListed(next);
    state = next;
    state.summaryMode = state.summaryMode === true || !state.data;
    if (powerPages()) await loadSession();
    else browserSession = undefined;
    if (!state.docs && !state.status?.docs && statusExtra === undefined)
      statusExtra = await request('/status').catch(() => null);
    publishedRoutes = readPublishedRoutes();
    await probeViews();
    await showServerTime();
    if (!availableViews().some(({ id }) => id === activeView)) {
      leaveCurrentView();
      showUnavailableView(activeView);
    }
    personaCatalogue = undefined;
    recordResult = undefined;
    $('#connection-dot').className = 'status-dot ready';
    $('#connection-label').textContent = 'Simulator connected';
    render();
    return await loadView().then(
      () => true,
      (error) => {
        notify(error.message, true);
        return false;
      },
    );
  } catch (error) {
    $('#connection-dot').className = 'status-dot error';
    $('#connection-label').textContent = 'Connection interrupted';
    if (!state)
      $('#content').innerHTML = empty(
        'Unable to load the workspace',
        error.message,
        '<button class="button primary" data-action="retry">Try again</button>',
      );
    notify(error.message, true);
    return false;
  }
}
let refreshInFlight,
  refreshAgain = false,
  refreshAnnounce = false;
function refresh({ announce = false } = {}) {
  refreshAgain = true;
  refreshAnnounce ||= announce;
  if (refreshInFlight) return refreshInFlight;
  $('#refresh').disabled = true;
  // The workspace stays marked busy for the whole refresh, also while views are probed and between its requests.
  const settled = beginRequest({});
  refreshInFlight = (async () => {
    let success;
    do {
      refreshAgain = false;
      success = await refreshOnce();
    } while (refreshAgain);
    if (success && refreshAnnounce) notify('Workspace refreshed.');
    return success;
  })().finally(() => {
    refreshInFlight = undefined;
    refreshAnnounce = false;
    $('#refresh').disabled = false;
    settled();
  });
  return refreshInFlight;
}

/** Key/value facts as a definition grid: rows `[label, valueHtml, tip, actionHtml]`; the tip is an (i). */
const facts = (rows) =>
  `<dl class="ui-kv ui-facts">${rows
    .filter(Boolean)
    .map(([label, value, tip, extra = '']) => {
      const info = tip ? kit.info({ label: `About ${label}`, text: tip }) : '';
      const action = extra ? ` <span class="ui-kv-action">${extra}</span>` : '';
      return `<div class="ui-kv-row"><dt>${escape(label)}${info}</dt><dd>${value}${action}</dd></div>`;
    })
    .join('')}</dl>`;
/** A small link to a view (or one of its panels), named by its sidebar label. */
const goTo = (view, panel) => {
  const query = panel ? `?panel=${panel}` : '';
  return `<a class="button small" href="#${view}${query}">${escape(viewLabel(view))} →</a>`;
};
const hasView = (id) => availableViews().some((view) => view.id === id);
/** Where-next rows `[hash, title, detail]` for the views this host has. */
const nextSteps = (rows) =>
  rows
    .filter(([hash]) => hasView(hash.split('?')[0]))
    .map(
      ([hash, title, desc]) =>
        `<div class="row" title="${escape(desc)}"><div class="row-title">${escape(title)}</div><a class="button small" href="#${escape(hash)}" title="${escape(desc)}">${escape(viewLabel(hash.split('?')[0]))} →</a></div>`,
    )
    .join('');
const MONITOR_NEXT = [
  [
    'activity',
    'See what happened',
    'Every request, job and flow run as one list of activities, with its steps, log lines and findings.',
  ],
  [
    'health',
    'Check that everything is ready',
    'The parts of this runtime, whether each one answers and how much it did since start.',
  ],
];
// Facts Home reads on entry: the portal requests since start, from the Health payload (works with tracing off).
const homeFacts = { portalRequests: 0 };
async function loadHomeFacts() {
  if (!hasRoute('/_sim/api/dashboard')) return;
  const payload = await request('/dashboard').catch(() => null);
  homeFacts.portalRequests = Number(payload?.activity?.requests?.total ?? 0);
  if (activeView === 'home') render();
}
// This browser opened Activity (a per-browser convenience; unavailable storage reads as not yet).
const ACTIVITY_SEEN = 'paqvilo.sim.activitySeen';
const activitySeen = () => {
  try {
    return localStorage.getItem(ACTIVITY_SEEN) === '1';
  } catch {
    return false;
  }
};
function homeContentChecklist({
  pageCount,
  pageWord,
  rows,
  recordWord,
  tableCount,
  tableWord,
  requests,
  requestWord,
  portal,
}) {
  return [
    {
      done: pageCount > 0,
      title: 'Portal sources loaded',
      fact: pageCount ? `${pageCount} ${pageWord} in the export` : 'No page in the export',
      tip: 'The portal export this runtime loaded; without pages, check the source folder in Project setup.',
      action: pageCount ? goTo('runtime') : '<a class="button small" href="/_setup/">Project setup →</a>',
    },
    {
      done: rows > 0,
      title: 'Records to work with',
      fact: rows ? `${rows} ${recordWord} · ${tableCount} ${tableWord}` : 'No records yet',
      tip: 'Create records or apply a preset, so pages, lists and Web API calls have data.',
      action: goTo('records'),
    },
    {
      done: requests > 0,
      title: 'Open the portal',
      fact: requests > 0 ? `${requests} portal ${requestWord} since start` : 'No request yet',
      tip: 'Browse a few pages; each page and Web API call becomes an activity.',
      action: `<a class="button small" href="${escape(portal)}" target="_blank" rel="noopener">Open portal ↗</a>`,
    },
  ];
}
function homeIdentityChecklist({ signedIn, requests, diagnostics, findingWord, findingsLink }) {
  return [
    {
      done: signedIn,
      title: 'Sign in as a test person',
      fact: signedIn ? sessionSummary() : 'Not signed in',
      tip: 'See the portal as a contact with its web roles; this browser only.',
      action: hasView('access') ? goTo('access', 'session') : '',
    },
    {
      done: requests > 0 && activitySeen(),
      title: 'See what happened',
      fact: diagnostics.length ? `${diagnostics.length} ${findingWord} to review` : 'No findings',
      tip: 'Activity lists every request with its steps, log lines and findings.',
      action: hasView('activity') ? `<a class="button small" href="#activity">Activity →</a>${findingsLink}` : '',
    },
  ];
}
function homeIdentityFacts() {
  return [
    [
      'This browser',
      `${escape(sessionSummary())} · ${escape((browserSession?.roles || []).join(', ') || 'No roles')}`,
      'The portal sign-in of this browser only. Other browsers keep their own.',
      hasView('access') ? goTo('access', 'session') : '',
    ],
    ...signInRoute().map(([title, value]) => [
      title === 'Sign-in' ? 'Sign-in route' : title,
      escape(value),
      title === 'Sign-in' || title === 'Identity provider'
        ? "How the portal's Sign in button works locally: the exported identity provider answered by a local stand-in, or the local sign-in page."
        : '',
    ]),
    [
      'Sign-in page default',
      escape(config().identity?.name || config().identity?.contactId || config().identity?.id || 'No default person'),
      'The test person the local sign-in page offers first, and the identity of scripts that send no browser cookie.',
    ],
  ];
}
/** Home: the first-run checklist, how this browser signs in and where to go next. Runtime facts live in Runtime state. */
function home() {
  const status = state.status || {};
  const modelDrivenLink = runtimeLinks().modelDriven
    ? `<a class="button primary" href="${escape(runtimeLinks().modelDriven)}">Open model-driven apps</a>`
    : '';
  if (!powerPages())
    return (
      heading(
        'Run solution-based apps and integrations against one local organization. Configure staff identities, application credentials and declared DATA persistence.',
      ) +
      `<section class="panel section-gap" data-panel="start"><h2>Start working</h2>${panelHelp('home.next', 'where to go next')}<div class="toolbar">${modelDrivenLink}<button class="button" data-view="dataverse">Organization identity & API</button><button class="button" data-view="records">Manage data records</button><a class="button" href="/_setup/">Project setup</a></div><p class="note">This runtime has no Power Pages rendering or portal visitor personas.</p>${nextSteps([...MONITOR_NEXT, ['runtime', 'See where changes are kept', 'Persistence, fingerprints, and state export and import.']])}</section>`
    );
  const rows = Object.values(
    status.tableCounts ||
      Object.fromEntries(Object.entries(state.data || {}).map(([name, items]) => [name, items.length])),
  ).reduce((sum, count) => sum + Number(count || 0), 0);
  const diagnostics = state.diagnostics || status.diagnostics || [];
  const pages = status.pages || state.pages || [];
  const pageCount = (Array.isArray(pages) ? pages.length : pages) || status.pageCount || 0;
  const signedIn = Boolean(browserSession?.signedIn);
  const portal = runtimeLinks().powerPages || '/';
  // Every step's state comes from a fact: the export, the records, the portal requests since start (Health's counter),
  // this browser's sign-in, and whether this browser opened Activity after there was something to see.
  const requests = homeFacts.portalRequests;
  const pageWord = pageCount === 1 ? 'page' : 'pages';
  const tableCount = entities().length;
  const recordWord = rows === 1 ? 'record' : 'records';
  const tableWord = tableCount === 1 ? 'table' : 'tables';
  const requestWord = requests === 1 ? 'request' : 'requests';
  const findingWord = diagnostics.length === 1 ? 'finding' : 'findings';
  const findingsLink = diagnostics.length
    ? ' <a class="button small" href="#activity?tab=findings">Findings →</a>'
    : '';
  const checklist = [
    ...homeContentChecklist({
      pageCount,
      pageWord,
      rows,
      recordWord,
      tableCount,
      tableWord,
      requests,
      requestWord,
      portal,
    }),
    ...homeIdentityChecklist({ signedIn, requests, diagnostics, findingWord, findingsLink }),
  ];
  const mark = (done) => (done ? badge('Done', 'green') : badge('To do', 'amber'));
  const doneBadge = badge(`${checklist.filter((item) => item.done).length} of ${checklist.length} done`);
  return (
    heading('Start here: what to do first, how this browser signs in and where to go next.') +
    // The checklist is the content: no other block above it.
    `<section class="panel section-gap" data-panel="checklist"><div class="panel-heading"><h2>First run</h2>${doneBadge}</div>${panelHelp('home.checklist', 'the first-run checklist')}<ol class="home-checklist">${checklist
      .map(
        (item) =>
          `<li class="row" title="${escape(item.tip)}"><div class="row-title">${mark(item.done)} ${escape(item.title)} <span class="row-fact">${escape(item.fact)}</span></div><div class="row-actions">${item.action}</div></li>`,
      )
      .join('')}</ol></section>` +
    `<div class="grid-two"><section class="panel" data-panel="sign-in"><div class="panel-heading"><h2>How this browser signs in</h2>${badge(signedIn ? 'Signed in' : 'Anonymous', signedIn ? 'green' : '')}</div>${panelHelp('home.sign-in', 'how this browser signs in')}` +
    facts(homeIdentityFacts()) +
    `</section><section class="panel" data-panel="next"><div class="panel-heading"><h2>Where to go next</h2></div>${panelHelp('home.next', 'where to go next')}${nextSteps(
      [
        ...MONITOR_NEXT,
        ['records', 'Add or change records', 'Create the records your pages, lists and Web API calls read.'],
        [
          'plugins',
          'Add plugin rules',
          'Declarative rules that validate saves and fill fields. Exported plug-in steps run under Backend operations.',
        ],
        [
          'operations',
          'Choose how plug-in steps and flows run',
          'Run the exported logic, a mock answer or a placeholder.',
        ],
        [
          'scenarios',
          'Switch whole setups',
          'Save data, person and permission choices as a scenario and apply it in one step.',
        ],
        [
          'runtime',
          'See where changes are kept',
          'Persistence, workspace configuration, fingerprints, and state export and import.',
        ],
      ],
    )}</section></div>`
  );
}
/** How this runtime answers requests (Runtime state): rendering, data source, stylesheets and source folder. */
function workspacePanel() {
  const status = state.status || {};
  const styles =
    status.platformStyles?.mode === 'captured'
      ? `Captured ${escape(status.platformStyles.capturedAt)} from ${escape(status.platformStyles.origin)}`
      : 'Not captured: Mirage uses its own basic form styles';
  const missingStyles = status.platformStyles?.missingHeadStylesheets?.length
    ? ` · Missing: ${escape(status.platformStyles.missingHeadStylesheets.join(', '))}`
    : '';
  return (
    `<section class="panel section-gap" data-panel="workspace"><div class="panel-heading"><h2>Workspace configuration</h2>${badge(config().mode === 'live' ? 'Live data' : 'Local data', config().mode === 'live' ? 'amber' : 'green')}</div>${panelHelp('runtime.workspace', 'the workspace configuration')}` +
    facts([
      [
        'Page rendering',
        `${badge(config().pageMode === 'live' ? 'Live' : 'Local')} ${config().pageMode === 'live' ? 'Pages from the connected environment' : 'Liquid and portal metadata from local sources'}`,
        'Who renders portal pages: this runtime from your local sources, or the connected online environment.',
      ],
      [
        'Data source',
        escape(
          config().mode === 'live'
            ? config().live?.origin || 'Live environment selected'
            : 'Local records and plugin rules of this runtime',
        ),
        'Where Web API and Liquid data reads go. Change it under Live connection.',
        hasView('connection') ? goTo('connection', 'routing') : '',
      ],
      [
        'Platform stylesheets',
        `${styles}${missingStyles}`,
        'The Power Pages platform CSS. Capture it from a reference portal with Capture page shell under Live connection; until then pages use local basic form styles.',
      ],
      [
        'Portal source folder',
        `<span class="source-path">${escape(status.repo || status.source || status.sourceDir || state.repo || 'See simulator launch configuration')}</span>`,
      ],
      config().activeScenario
        ? ['Active scenario', escape(config().activeScenario.name || config().activeScenario.id), '', goTo('scenarios')]
        : null,
    ]) +
    '</section>'
  );
}

function recordsBodyFor(selectedEntity, rows, page, columns, mapping) {
  if (!selectedEntity)
    return empty(
      'No tables are available',
      'Import a Solution or configure the data sources, then restart the simulator.',
      hasView('mappings')
        ? '<a class="button primary" href="#mappings">Configure entity mappings</a>'
        : '<a class="button primary" href="/_setup/#sources">Open project sources</a>',
    );
  if (recordError)
    return empty(
      'Could not load records',
      recordError,
      '<button class="button" data-action="retry-records">Retry records</button>',
    );
  if (!rows.length) {
    if (filter.trim()) return empty('No matching records', 'Try another search or clear the current filter.');
    return empty('This table is empty', 'Use Create record to add data to the simulator.');
  }
  return recordsTable(rows, page, columns, mapping);
}

function recordsAccessNote() {
  const access = recordAccess();
  if (selectedEntity && access.create === false && access.update === false) {
    const reason = access.reason ?? 'no pack DATA file is declared for this table.';
    return `<div class="notice section-gap">${escape(selectedEntity)} is read-only here: ${escape(reason)} Create, Edit and Delete are switched off.</div>`;
  }
  return '';
}

function records() {
  const names = recordEntities();
  const all = recordRows();
  const query = filter.trim().toLowerCase();
  const rows = state.summaryMode ? all : all.filter((item) => !query || valueContains(item, query));
  const page = state.summaryMode
    ? {
        items: all,
        total: recordResult?.total || 0,
        pages: recordResult?.pageCount || 1,
      }
    : null;
  const mapping = recordMapping();
  const { idColumn } = mapping;
  const identity = mapping.tableType === 'Elastic' ? [idColumn, 'partitionid'] : [idColumn];
  const columns = [...new Set([...identity, ...all.flatMap((item) => Object.keys(item))])].slice(0, 6);
  const entityOptions = names
    .map((name) => `<option ${name === selectedEntity ? 'selected' : ''}>${escape(name)}</option>`)
    .join('');
  const searchBox = selectedEntity
    ? `<input id="record-search" class="ui-chrome-search" type="search" autocomplete="off" placeholder="Search records…" aria-label="Search record values" aria-describedby="record-search-help" value="${escape(filter)}">${controlHelp('record-search', 'records.table', 'search')}`
    : '';
  const routeNoticeText = routeNotice ? `<div class="notice warning">${escape(routeNotice)}</div>` : '';
  const isLoading = recordLoading || (Boolean(selectedEntity) && state.summaryMode && !recordResult && !recordError);
  const recordsBody = isLoading && !rows.length ? '' : recordsBodyFor(selectedEntity, rows, page, columns, mapping);
  return (
    // one toolbar line with the table switcher, the record search (any column; summary-mode workspaces
    // search on the runtime), Create and, for more than ten tables, Filters with the table finder; the count and paging
    // are under the table.
    heading(
      'Manage mock records used by local data requests and form/list schemas.',
      `<label class="nowrap" for="entity-select">Table</label><select id="entity-select" aria-describedby="entity-select-help">${entityOptions}</select>${controlHelp('entity-select', 'records.table', 'entity')}${searchBox}${selectedEntity ? addButton('records', 'Create record') : ''}`,
      {
        filters: names.length > 10 ? { count: 0, drawerId: 'records-filters' } : undefined,
        chips: filter ? { items: [{ label: `Search: ${filter}`, attrs: { 'data-records-unfilter': 'search' } }] } : '',
      },
    ) +
    (names.length > 10
      ? kit.filterDrawer({
          id: 'records-filters',
          title: 'Find a table',
          body: `<div class="ui-form"><label for="entity-select-filter">Find a table</label>${filterBox('entity-select', names.length, 'Filter tables')}</div>`,
        })
      : '') +
    (config().mode === 'live'
      ? '<div class="notice section-gap">This editor changes local records. Selecting live data does not turn record administration into live environment administration.</div>'
      : '') +
    recordsAccessNote() +
    `${isLoading ? '<p role="status" class="muted">Loading records…</p>' : ''}${routeNoticeText}` +
    `<div id="record-results" aria-busy="${isLoading}">${recordsBody}</div>`
  );
}
/** The record list as the shared table: one sortable column per shown field, the row actions pinned right. */
function recordsTable(rows, page, columns, mapping) {
  const settings = browserFor('records');
  const activityAvailable = hasView('activity');
  const spec = {
    caption: `${selectedEntity} records`,
    // The record search sits in the toolbar row; a summary-mode workspace searches and pages on the runtime.
    search: false,
    filters: null,
    columns: [
      ...columns.map((column) => ({
        label: column,
        sortKey: column,
        sortValue: (record) => rowSortKey(record, column),
        render: (record) => {
          const value = escape(previewValue(record[column]));
          return `<span title="${value}">${value}</span>`;
        },
      })),
      {
        label: 'Actions',
        className: 'actions',
        render: (record) => {
          const id = record[mapping.idColumn] ?? record.id;
          if (!String(id ?? '').trim()) return `<span class="muted">Missing ${escape(mapping.idColumn)}</span>`;
          const activity = activityAvailable
            ? `<a class="button small quiet" href="#activity?${escape(new URLSearchParams({ table: selectedEntity, recordId: String(id) }))}" aria-label="Activity of record ${escape(id)}">Activity →</a>`
            : '';
          return `${rowActions('records', id, mapping.tableType === 'Elastic' ? record.partitionid : undefined)}${activity}`;
        },
      },
    ],
  };
  // A summary-mode workspace pages and sorts its records on the runtime; the page holds one server page.
  return state.summaryMode
    ? kit.dataTable({
        id: 'records',
        ...spec,
        sort: settings.sort,
        result: { items: page.items, total: page.total, pages: page.pages, page: settings.page, size: settings.size },
      })
    : pagedTable('records', rows, spec);
}

function pluginUnsupportedBehavior(item, value) {
  let unsupportedBehavior =
    'The selected execution mode rejects this unsupported registration with LocalPluginUnsupported.';
  if (!item.enabled) unsupportedBehavior = 'This registration is inactive in the export and does not execute.';
  else if (value.mode === 'disabled') unsupportedBehavior = 'Disabled mode does not execute this registration.';
  else if (value.mode === 'mock')
    unsupportedBehavior = 'Configured mock status controls local acceptance; original logic is not executed.';
  else if (value.mode === 'placeholder')
    unsupportedBehavior = 'Placeholder mode skips this registration with a diagnostic.';
  return unsupportedBehavior;
}
function pluginMockHelp(message, stage, pre) {
  let mockHelp = 'This stage supports an explicit error; it cannot persist target changes.';
  if (message === 'retrievemultiple') {
    mockHelp =
      stage === 20
        ? 'Use {"query":{...}} with a typed QueryExpression, QueryByAttribute or FetchExpression for this source table.'
        : 'Use {"collection":{"$type":"EntityCollection","entities":[],"moreRecords":false,"totalRecordCount":-1,"pagingCookie":null}} to replace the read result.';
  } else if (message === 'retrieve' && stage === 40)
    mockHelp = 'Use {"entityResult":{...}} with a typed Entity retaining this table and record identity.';
  else if (['createmultiple', 'updatemultiple'].includes(message) && pre)
    mockHelp =
      'Use {"targets":[...]} with typed Entity values retaining the submitted table, count and existing identities.';
  else if (['create', 'update'].includes(message) && pre)
    mockHelp = 'Use {"target":{"column":"value"}} to change submitted fields.';
  return mockHelp;
}
function pluginNotices(item, unsupportedBehavior) {
  let unsupportedNotice = '';
  if (item.unsupported)
    unsupportedNotice = `<p class="notice">${escape(item.unsupported)} ${escape(unsupportedBehavior)}</p>`;
  else if (!item.enabled) unsupportedNotice = '<p class="notice">This registration is disabled in the export.</p>';
  let codeSourceNotice = '';
  if (item.codeSourceFile)
    codeSourceNotice = `<p class="data-line"><span class="data-label">Mapped C# source</span> <code>${escape(item.codeSourceFile)}</code></p>`;
  else if (item.codeSourceDiagnostic) codeSourceNotice = `<p class="notice">${escape(item.codeSourceDiagnostic)}</p>`;
  return { unsupportedNotice, codeSourceNotice };
}
// The cases of a step whose mode depends on the record, in the order they are tried.
function pluginCases(item) {
  if (!item.cases) return '';
  const cases = item.cases.map((entry) => `<li>${escape(entry.condition)} ${badge(entry.mode)}</li>`).join('');
  return `<div class="data-line"><span class="data-label">Mode by record: the first case that matches</span><ol>${cases}</ol></div>`;
}
function pluginOperation(item, index) {
  const value = item.configuration ?? { mode: item.mode, status: 200, body: {} };
  const unsupportedBehavior = pluginUnsupportedBehavior(item, value);
  const disabled = item.configurable ? '' : ' disabled';
  const modes = [
    ['placeholder', 'Placeholder (skip with diagnostic)'],
    ['disabled', 'Disabled locally'],
    ['mock', 'Configured target changes or rejection'],
    ['handler', 'Trusted project JavaScript model'],
    ['clr', 'Execute trusted original CLR assembly'],
  ];
  const message = String(item.message ?? '').toLowerCase(),
    pre = [10, 20].includes(item.stage);
  const mockHelp = pluginMockHelp(message, item.stage, pre);
  const { unsupportedNotice, codeSourceNotice } = pluginNotices(item, unsupportedBehavior);
  return `<section class="panel section-gap"><div class="panel-heading"><h2>${escape(item.name)}</h2>${badge('plugin-step')}${badge(item.mode)}</div>
    <p class="muted">${escape(item.entity ?? 'Unresolved table')} ${escape(item.message ?? 'Unknown message')} · ${escape(item.stageName)} · rank ${escape(item.rank ?? 'unknown')}${item.filteringAttributes.length ? ` · input attributes: ${escape(item.filteringAttributes.join(', '))}` : ''}</p>
    <p class="data-line"><code>${escape(item.typeName ?? 'Unresolved type')} · ${escape(item.assemblyName ?? 'Unresolved assembly')}</code></p>
    ${unsupportedNotice}
    ${[item.sourceFile, item.typeSourceFile, item.assemblySourceFile]
      .filter(Boolean)
      .map((file) => `<p class="data-line"><span class="data-label">Metadata</span> <code>${escape(file)}</code></p>`)
      .join('')}${codeSourceNotice}
    ${pluginCases(item)}<form id="operation-form-${index}" data-operation-key="${escape(item.key)}" class="form-grid">
      ${item.cases ? `<div><label class="checkbox-label"><input type="checkbox" name="keepCases" checked${disabled}> Keep the cases by record</label><p class="note field-help">Clear it to use the mode below for every record.</p></div>` : ''}
      <div><label for="operation-mode-${index}">${item.cases ? 'Local behaviour when no case matches' : 'Local behaviour'}</label><select id="operation-mode-${index}" name="mode"${disabled}>${modes.map(([mode, label]) => `<option value="${mode}"${value.mode === mode ? ' selected' : ''}${(mode === 'handler' && !item.registered) || (mode === 'clr' && !item.clrAvailable) ? ' disabled' : ''}>${label}</option>`).join('')}</select></div>
      <div><label for="operation-status-${index}">Mock result status</label><input id="operation-status-${index}" name="status" type="number" min="200" max="599" value="${escape(value.status ?? 200)}"${disabled}><p class="note field-help">400 or above rejects the write and rolls back the local transaction.</p></div>
      <div><label for="operation-body-${index}">Mock result (JSON)</label><textarea id="operation-body-${index}" name="body" class="code-editor" rows="6" spellcheck="false"${disabled}>${escape(json(value.body ?? {}))}</textarea><p class="note field-help">${escape(mockHelp)} Use {"error":{"message":"Rejected"}} to reject explicitly.</p></div>
      <div class="toolbar"><button class="button primary" type="submit"${disabled}>Save local behaviour</button>${item.configuration ? `<button class="button" type="button" data-operation-reset="${escape(item.key)}">Use source default</button>` : ''}</div>
    </form>${item.clrProvenance ? lazyJson('Original CLR assembly and SDK provenance', item.clrProvenance) : ''}<p class="note field-help">CLR mode executes the explicitly trusted original DLL in a separate local process. JavaScript handlers and mocks remain models. Top-level PreValidation SDK writes commit independently; PreOperation/PostOperation and nested PreValidation join their caller transaction. Read observers cannot write through the SDK bridge; backend calls require a separate project security profile. Traces, skips and failures appear in Diagnostics. This is trusted code execution, not a security sandbox.</p></section>`;
}

// One operation's edit panel (cloud flows, server logic, workflows); plug-in steps use `pluginOperation`.
function operationPanel(item, index) {
  const value = item.configuration ?? { mode: item.mode, status: 200, body: {} };
  const disabled = !item.configurable ? ' disabled' : '';
  let consumerText =
    'No exported portal consumer. Add a consumer with its web-role grants before invoking this request workflow.';
  if (item.path) consumerText = escape(item.path);
  else if (item.contract?.trigger?.kind === 'dataverse')
    consumerText =
      'Automatic imported Dataverse row trigger: ' +
      escape(item.contract.trigger.table ?? 'unresolved table') +
      '. No portal consumer is required.';
  let sourceLine = '<p class="note field-help">No executable definition in the selected sources.</p>';
  if (item.sourceFile)
    sourceLine = `<p class="data-line"><span class="data-label">Source</span> <code>${escape(item.sourceFile)}</code></p>`;
  const localActivationChecked = value.activation === 'local-enabled' ? ' checked' : '';
  const cloudFlowFields =
    item.kind === 'cloud-flow'
      ? `<div><label class="checkbox-label"><input type="checkbox" name="localActivation"${localActivationChecked}${disabled}> Explicitly activate this source locally</label><p class="note field-help">Draft or unknown exported activation stays unchanged. This choice only enables the local trigger and is recorded in traces.</p></div><div><label for="operation-steps-${index}">Per-action choices (JSON)</label><textarea id="operation-steps-${index}" name="steps" class="code-editor" rows="6"${disabled}>${escape(json(value.steps ?? {}))}</textarea><p class="note field-help">Use exact action keys from the contract: {"Action":{"mode":"mock","outputs":{"body":{}}}} or mode disabled. Unknown actions are rejected; external calls do not execute implicitly.</p></div>`
      : '';
  const resetButton = item.configuration
    ? `<button class="button" type="button" data-operation-reset="${escape(item.key)}">Use source default</button>`
    : '';
  return `<section class="panel section-gap"><div class="panel-heading"><h2>${escape(item.name)}</h2>${badge(item.kind)}${badge(item.mode)}</div><p class="muted">${consumerText}</p>${sourceLine}${item.contract ? lazyJson('Input schema and exported actions', item.contract) : ''}<form id="operation-form-${index}" data-operation-key="${escape(item.key)}" class="form-grid"><div><label for="operation-mode-${index}">Local behaviour</label><select id="operation-mode-${index}" name="mode"${disabled}>${[
    ['placeholder', 'Placeholder (501)'],
    ['disabled', 'Disabled locally'],
    ['mock', 'Configured response'],
    ['exported', 'Execute exported definition'],
    ['handler', 'Trusted project handler'],
  ]
    .map(
      ([mode, label]) =>
        `<option value="${mode}"${value.mode === mode ? ' selected' : ''}${(mode === 'handler' && !item.registered) || (mode === 'exported' && !item.definitionAvailable) ? ' disabled' : ''}>${label}</option>`,
    )
    .join(
      '',
    )}</select></div><div><label for="operation-status-${index}">Mock response status</label><input id="operation-status-${index}" name="status" type="number" min="200" max="599" value="${escape(value.status ?? 200)}"${disabled}><p class="note field-help">Server logic uses its native success envelope; status 400 or above simulates failure.</p></div><div><label for="operation-body-${index}">Mock response body (JSON)</label><textarea id="operation-body-${index}" name="body" class="code-editor" rows="6" spellcheck="false"${disabled}>${escape(json(Object.hasOwn(value, 'body') ? value.body : {}))}</textarea></div>${cloudFlowFields}<div class="toolbar"><button class="button primary" type="submit"${disabled}>Save local behaviour</button>${resetButton}</div></form><p class="note field-help">Exported web-role grants still apply. A mock response does not test the flow's business logic or connector behaviour.</p></section>`;
}
let selectedOperation = '',
  standaloneOperations = [];
// Power Pages hosts list operations in /state; standalone hosts answer GET /operations and take overrides
// through PATCH /config { operations } (the whole override map).
const operationItems = () => (powerPages() ? (config().operations ?? []) : standaloneOperations);
const operationCases = (key) => operationItems().find((item) => item.key === key)?.configuration?.cases;
async function loadOperations() {
  if (!powerPages()) standaloneOperations = (await request('/operations')).items ?? [];
}
async function saveOperation(key, value) {
  if (powerPages()) {
    await request(
      `/operations/${encodeURIComponent(key)}`,
      value === null ? { method: 'DELETE' } : { method: 'PATCH', body: stringifyJson(value) },
    );
    return;
  }
  const overrides = Object.fromEntries(
    standaloneOperations
      .filter((item) => item.configuration && item.key !== key)
      .map((item) => [item.key, item.configuration]),
  );
  if (value !== null) overrides[key] = value;
  await request('/config', { method: 'PATCH', body: stringifyJson({ operations: overrides }) });
  await loadOperations();
}
/**
 * The Activity filter of one backend operation: plug-in steps and flows by their actor (with `whoName`, the label the
 * Who chip shows; it filters nothing), the rest by kind and name.
 */
function operationActivity(item) {
  /* NOSONAR: identical bodies capture different state */ const id = (value) =>
    String(value ?? '')
      .replace(/[{}]/g, '')
      .toLowerCase();
  let query = { kind: item.kind === 'server-logic' ? 'server-logic' : 'workflow', q: item.name };
  if (item.kind === 'plugin-step')
    query = { kind: 'plugin-step', actorKind: 'plugin', actorId: item.id, whoName: item.name };
  else if (item.kind === 'cloud-flow')
    query = { kind: 'flow-run', actorKind: 'flow', actorId: id(item.processId ?? item.id), whoName: item.name };
  return `#activity?${new URLSearchParams(Object.entries(query).filter(([, value]) => value))}`;
}
function operations() {
  const items = operationItems();
  const position = new Map(items.map((item, index) => [item.key, index]));
  const selected = items.find((item) => item.key === selectedOperation);
  return (
    // The operations list starts under the toolbar; the modes legend is the (i) of its column.
    // The list's search box and Filters sit in the toolbar row, so the first row stays right under it.
    heading(
      'Server logic, flows and plugin registrations discovered from the selected portal and solution exports. Local choices stay in simulator state.',
      kit.tableSearch('operations', browserFor('operations').search) +
        kit.filtersToggle(
          'operations',
          Object.values(browserFor('operations').filters ?? {}).filter((value) => String(value).trim()).length,
        ),
    ) +
    `<section class="ui-card" data-panel="list" aria-label="Operations">${pagedTable('operations', items, {
      caption: 'Backend operations',
      bar: false,
      emptyText:
        'No exported operations. Include server logic, cloud-flow consumers, solution Workflows or plugin registrations in the selected sources.',
      text: (item) =>
        [item.name, item.kind, item.mode, item.configuration?.mode, item.path, item.entity, item.message]
          .filter(Boolean)
          .join(' '),
      rowAttrs: (item) => ({
        'data-operation-row': item.key,
        class: item.key === selectedOperation ? 'is-selected' : undefined,
      }),
      columns: [
        {
          label: 'Operation',
          sortKey: 'name',
          render: (item) =>
            `<strong>${escape(item.name)}</strong><div class="row-detail">${escape(item.path ?? [item.entity, item.message].filter(Boolean).join(' ') ?? '')}</div>`,
        },
        {
          label: 'Kind',
          sortKey: 'kind',
          info: 'server-logic: exported server logic under /_api/serverlogics. cloud-flow: a Power Automate flow. workflow: a classic Solution workflow. plugin-step: a registered Dataverse plug-in step.',
          render: (item) => badge(item.kind),
        },
        {
          label: 'Local behaviour',
          sortKey: 'mode',
          sortValue: (item) => item.configuration?.mode ?? item.mode,
          info: `How this runtime answers the operation. ${Object.values(HELP.operations?.fields ?? {}).join(' ')} Local override means you changed it here; Edit, then Use source default removes it.`,
          render: (item) => {
            const override = item.configuration ? ` ${badge('Local override', 'amber')}` : '';
            const byRecord = item.cases ? ` ${badge('by record')}` : '';
            return `${badge(item.configuration?.mode ?? item.mode)}${byRecord}${override}`;
          },
        },
        {
          label: 'Actions',
          className: 'actions',
          render: (item) => {
            const activity = hasView('activity')
              ? ` <a class="button small quiet" href="${escape(operationActivity(item))}" aria-label="Recent activity of ${escape(item.name)}">Recent activity →</a>`
              : '';
            return `<button class="button small" type="button" data-operation-select="${escape(item.key)}" aria-label="Edit ${escape(item.name)}">Edit</button>${activity}`;
          },
        },
      ],
    })}</section>` +
    (selected
      ? disclosure('operation-edit', `Edit ${selected.name}`, () =>
          (selected.kind === 'plugin-step' ? pluginOperation : operationPanel)(selected, position.get(selected.key)),
        )
      : '')
  );
}

const definitions = {
  mappings: {
    title: 'Entity mappings',
    description: 'Connect logical names to Web API entity sets, primary IDs, and relationships.',
    label: 'Add mapping',
    help: 'Use the same logical names and ID columns as your exported portal. The mapping ID equals its logical name. Relationships may be added to resolve linked queries.',
    sample: () => ({
      logicalName: 'account',
      entitySet: 'accounts',
      idColumn: 'accountid',
      relationships: {},
    }),
    empty:
      'Add a mapping for each table your pages, lists or Web API calls use that the imported metadata does not already map.',
    columns: [
      ['Table', 'logicalName', null, 'The table logical name from your export, for example account.'],
      [
        'Web API name',
        'entitySet',
        null,
        'The entity set name the Web API uses in /_api/<name>, usually the plural, for example accounts.',
      ],
      ['Primary ID column', 'idColumn', null, "The column that holds each record's unique ID, for example accountid."],
    ],
  },
  endpoints: {
    title: 'Endpoints',
    description: 'Define custom responses or route individual requests to the connected environment.',
    label: 'Add endpoint',
    help: 'Match a request path and HTTP method. Local endpoints return the configured status and body; live endpoints use the connected environment.',
    sample: () => ({
      id: crypto.randomUUID(),
      path: '/api/example',
      method: 'GET',
      mode: 'local',
      status: 200,
      body: { value: [] },
    }),
    empty:
      'Add an endpoint to answer one request path and method with your own status and body (local), or to send it to the connected environment (live).',
    columns: [
      ['Path', 'path'],
      ['Method', 'method'],
      [
        'Answered by',
        'mode',
        null,
        'local: this runtime answers with the configured status and body. live: the request goes to the connected environment.',
      ],
      ['Status', 'status'],
    ],
  },
  plugins: {
    title: 'Plugins & presets',
    description: 'Simulate backend validations, computed fields, and repeatable data scenarios.',
    label: 'Add plugin',
    help: 'Plugin rules run on the configured operations. Validate inputs and set or default fields using declarative expressions.',
    sample: () => ({
      id: crypto.randomUUID(),
      name: 'Require account name',
      entity: 'account',
      enabled: true,
      operations: ['create', 'update'],
      validate: [{ field: 'name', required: true, message: 'Account name is required.' }],
      defaults: {},
      set: {},
      secondary: [],
    }),
    empty:
      "Add a rule to require fields or fill values when a table's records are created or updated through this runtime.",
    columns: [
      ['Rule', 'name'],
      ['Table', 'entity'],
      ['Runs on', 'operations', null, 'The record operations that trigger the rule: create, update or delete.'],
      // A startup profile switches a rule without changing it.
      [
        'Switched on',
        'enabled',
        (item) => {
          const byProfile = config().ruleSwitches?.[item.id];
          return ((byProfile ?? item.enabled !== false) ? 'Yes' : 'No') + (byProfile === undefined ? '' : ' (profile)');
        },
      ],
    ],
  },
  permissions: {
    title: 'Table permissions',
    description: 'Define which roles can read or mutate each simulated table.',
    label: 'Add permission',
    help: 'Assign operations and roles to a table. Contact and account scopes use the configured identity and optional relationship field.',
    sample: () => ({
      id: crypto.randomUUID(),
      entity: 'account',
      operations: ['read'],
      roles: ['Authenticated Users'],
      scope: 'global',
    }),
    columns: [
      ['Table', 'entity'],
      [
        'Operations',
        'operations',
        null,
        "What the roles may do with the table's records: read, create, update, delete, append or appendTo.",
      ],
      ['Web roles', 'roles'],
      [
        'Scope',
        'scope',
        null,
        "Which records the permission covers: global (all), contact or account (the person's own or their account's), parent or self.",
      ],
    ],
  },
  presets: {
    title: 'Simulation presets',
    description: 'Save data and configuration scenarios and apply them to the workspace.',
    label: 'Add preset',
    help: 'A preset can seed tables and configure mappings, permissions, plugins, and settings for a repeatable scenario. Applying a preset changes simulator state.',
    sample: () => ({
      id: crypto.randomUUID(),
      name: 'Example account',
      tables: {
        account: [{ accountid: crypto.randomUUID(), name: 'Contoso local' }],
      },
      mappings: { account: { entitySet: 'accounts', idColumn: 'accountid' } },
    }),
    columns: [
      ['Preset', 'name'],
      ['What it does', 'description'],
    ],
  },
  scenarios: {
    title: 'Scenarios',
    description: 'Combine a preset, a persona and permission settings, then apply them in one step.',
    label: 'Add scenario',
    help: 'A scenario applies its optional preset first, then its persona and permission settings, in one local state change. persona is null for an anonymous visitor or {"contactId": "..."} for a local contact; permissionMode is enforce or permissive; permissionSource is configured, exported or combined. Omitted parts keep the current setup.',
    sample: () => ({
      id: 'example-scenario',
      name: 'Example scenario',
      description: '',
      preset: state?.status?.availablePresets?.[0]?.id ?? null,
      persona: null,
      permissionMode: 'enforce',
    }),
    columns: [
      ['Scenario', 'name'],
      ['Data preset', 'preset', (item) => item.preset || 'Keep current data'],
      [
        'Persona',
        'persona',
        (item) => {
          if (item.persona === undefined) return 'Keep current persona';
          if (item.persona === null) return 'Anonymous visitor';
          return item.persona.contactId;
        },
      ],
      [
        'Permissions',
        'permissionMode',
        (item) => item.permissionMode || 'Keep current',
        'enforce applies table permissions as the portal does; permissive lets every local request through.',
      ],
    ],
  },
};

function collectionTable(name) {
  const def = definitions[name];
  const items = collection(name);
  if (!items.length)
    return empty(`No ${def.title.toLowerCase()} yet`, def.empty ?? def.description, addButton(name, def.label));
  const valueOf = (item, field, format) => {
    if (format) return format(item);
    const value = item[field];
    if (value !== undefined && value !== null) return value;
    if (field === 'name') return item.id;
    return field === 'enabled' ? true : '—';
  };
  const text = (value) => (Array.isArray(value) ? value.join(', ') : value);
  return pagedTable(name, items, {
    caption: def.title,
    columns: [
      ...def.columns.map(([label, field, format, tip], index) => ({
        label,
        info: tip,
        sortKey: field,
        sortValue: (item) => text(valueOf(item, field, format)),
        className: index === 0 ? 'item-title' : undefined,
        render: (item) => {
          const value = valueOf(item, field, format);
          if (field === 'mode') return badge(value, value === 'live' ? 'amber' : 'green');
          return escape(previewValue(text(value)));
        },
      })),
      {
        label: 'Actions',
        className: 'actions',
        render: (item) => {
          let applyButton = '';
          if (name === 'presets')
            applyButton = `<button class="button small" data-apply="${escape(item.id)}" data-row-open>Apply</button> `;
          else if (name === 'scenarios')
            applyButton = `<button class="button small" data-apply-scenario="${escape(item.id)}" data-row-open>Apply</button> `;
          return `${applyButton}${rowActions(name, item.id)}`;
        },
      },
    ],
  });
}

function configurationView(name) {
  const def = definitions[name];
  const pluginHeading =
    name === 'plugins'
      ? `<div class="panel-heading"><h2>Plugin rules</h2></div>${panelHelp('plugins.plugins', def.title)}`
      : '';
  return (
    heading(def.description, addButton(name, def.label)) +
    `<section class="${name === 'plugins' ? 'section-gap' : 'ui-card'}" data-panel="${name === 'plugins' ? 'rules' : 'table'}">${pluginHeading}${collectionTable(name)}</section>` +
    (name === 'plugins'
      ? `<section class="section-gap" data-panel="presets"><div class="panel-heading"><div><h2>Simulation presets</h2></div>${addButton('presets', 'Add preset')}</div>${panelHelp('plugins.presets', 'simulation presets')}${collectionTable('presets')}</section>${presetPicker()}`
      : '') +
    (name === 'mappings'
      ? solutionMetadataPanel() +
        `<section class="panel section-gap"><div class="panel-heading"><div><h2>Form & view schema overrides</h2><p class="note">Imported solution schemas apply automatically. Define overrides for unresolved or custom components.</p></div><button class="button" data-add="componentSchemas">Edit schemas</button></div>${panelHelp('mappings.schema-overrides')}${lazyJson('Inspect schema overrides', config().componentSchemas || {})}</section>`
      : '')
  );
}

function solutionMetadataPanel() {
  const metadata = state.status?.solutionMetadata;
  const counts =
    metadata?.counts ||
    (metadata
      ? {
          ...metadata.resolved,
          ...metadata.data,
          solutionForms: metadata.forms ?? 'Not reported',
          solutionViews: metadata.views ?? 'Not reported',
          unresolved:
            typeof metadata.unresolved === 'number' ? metadata.unresolved : (metadata.unresolved || []).length,
        }
      : {});
  const sources = metadata?.sources || metadata?.roots || [];
  const unresolved = metadata?.unresolved || metadata?.diagnostics || [];
  const hasSources = Array.isArray(sources) && sources.length > 0;
  let importStatus = 'No import status';
  if (metadata) importStatus = hasSources ? 'Sources reported' : 'No solution sources';
  const unresolvedPanel =
    Array.isArray(unresolved) && unresolved.length
      ? `<h3 class="section-gap">Unresolved metadata</h3>${diagnosticGroups(unresolved, 'unresolved')}`
      : '';
  return `<section class="panel section-gap"><div class="panel-heading"><h2>Imported solution metadata</h2>${badge(importStatus, 'amber')}</div>${panelHelp('mappings.solution-metadata', 'imported solution metadata')}${
    metadata
      ? `${kit.section({
          key: 'solution-metadata-counts',
          title: 'Imported counts',
          summary: `${Object.keys(counts).length} kinds`,
          body: `<div class="detail-list">${Object.entries(counts)
            .map(
              ([key, value]) =>
                `<div class="row"><span class="row-title">${escape(key)}</span><span class="row-detail">${escape(objectValue(value))}</span></div>`,
            )
            .join('')}</div>`,
        })}${lazyJson('Metadata sources', sources)}${unresolvedPanel}${lazyJson('Full import status', metadata)}`
      : '<p class="note">The server has not reported an import summary. Inspect the configured solution roots and runtime diagnostics.</p>'
  }</section>`;
}

function presetPicker() {
  const presets = state.status?.availablePresets || collection('presets');
  if (!presets.length) return '';
  const presetOptions = presets
    .map((preset) => {
      const invalid = (state.diagnostics ?? []).some(
        (d) => d.preset === preset.id && d.code?.startsWith('PACK_CONFIGURATION_PRESET_LINK'),
      );
      const warning = invalid ? ' · ⚠ invalid configuration link' : '';
      const configuration = preset.configurationPreset ? ` · configuration: ${escape(preset.configurationPreset)}` : '';
      return `<option value="${escape(preset.id)}">${escape(preset.name || preset.id)}${warning}${configuration}</option>`;
    })
    .join('');
  return kit.section({
    key: 'preset-picker',
    title: 'Apply a preset',
    summary: `${presets.length} presets · changes local data`,
    help: panelHelp('plugins.apply', 'applying a preset'),
    body: `<div class="toolbar" id="preset-picker-controls" data-draft-controls="available-preset preset-apply-configuration"><label for="available-preset">Available preset</label>${filterBox('available-preset', presets.length, 'Filter presets')}<select id="available-preset" aria-describedby="available-preset-help">${presetOptions}</select><label><input type="checkbox" id="preset-apply-configuration" aria-describedby="preset-apply-configuration-help"> Also apply the data preset’s configuration preset (if provided)</label><button class="button" data-apply-selected>Apply selected preset</button></div><details class="field-hints"><summary>What these fields do</summary><p>${controlHelp('available-preset', 'plugins.apply', 'preset')} ${controlHelp('preset-apply-configuration', 'plugins.apply', 'configuration')}</p></details>`,
  });
}

let selectedPersona = null;
/* NOSONAR: identical bodies capture different state */ const personaId = (value) =>
  String(value ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();
function choosePersona(value) {
  selectedPersona = personaId(value);
  drafts.delete('persona-form');
}
const contactRoleId = (input) => input.dataset.contactRole;
function membershipEdit(form) {
  const { contactId } = form.dataset;
  const roles = [...form.querySelectorAll('[data-contact-role]')];
  return {
    contactId,
    before: membershipDrafts.get(contactId)?.before ?? roles.filter((input) => input.defaultChecked).map(contactRoleId),
    roleIds: roles.filter((input) => input.checked).map(contactRoleId),
  };
}
function contactMemberships(model, chosen, active) {
  const assignments = model.memberships || config().contactRoles || [];
  const saved = new Set(assignments.filter((row) => personaId(row.contactId) === chosen).map((row) => row.roleId));
  const roles = (model.webRoles || state.status?.webRoles || []).filter((role) => role.id);
  const draft = membershipDrafts.get(chosen);
  const known = new Set(roles.map((role) => role.id));
  const conflict =
    draft &&
    (saved.size !== draft.before.length ||
      draft.before.some((id) => !saved.has(id)) ||
      draft.roleIds.some((id) => !known.has(id)));
  let notice = '';
  if (!active)
    notice = '<div class="notice" role="alert">This contact is unavailable or inactive. Choose another contact.</div>';
  else if (conflict)
    notice =
      '<div class="notice" role="alert">Roles changed since you started editing. Note your draft choices, then use the saved roles and reapply your edits. <button class="button" type="button" data-action="use-saved-roles">Use saved roles</button></div>';
  return {
    roles,
    notice,
    disabled: !active || conflict ? 'disabled' : '',
    assigned: draft ? new Set(draft.roleIds) : saved,
  };
}
function personaPanel() {
  const model = state.status?.permissionModel || {};
  const contacts = contactList();
  const identity = state.status?.effectiveIdentity || config().identity || {};
  const desired = personaId(selectedPersona || identity.contactId || identity.id);
  const chosen = selectedPersona || (findContact(desired) ? desired : personaId(contacts[0]?.contactid));
  const contact = findContact(chosen);
  const active = contact && Number(contact.statecode?.value ?? contact.statecode ?? 0) === 0;
  const { roles, notice, disabled, assigned } = contactMemberships(model, chosen, active);
  const selection = contact?.contactid ?? '';
  const contactField =
    contacts.length &&
    (personaCatalogue?.enabled
      ? `<label>Local contact</label><input type="hidden" id="persona-contact" value="${escape(selection)}"><strong>${escape(contactLabel(contact))}</strong> <button type="button" class="button" data-persona-contact-chooser data-contact-id="${escape(selection)}">Choose persona</button>`
      : contactChoice('persona-contact', 'Local contact', selection, {
          fixed: contact || !contactsComplete() ? [] : [['', 'Choose a contact']],
        }));
  const activityLink =
    contact && hasView('activity')
      ? `<a class="button small quiet" href="#activity?${escape(new URLSearchParams({ who: chosen }))}">Activity of ${escape(contactLabel(contact) || chosen)} →</a>`
      : '';
  return `<section class="panel section-gap" data-panel="personas"><div class="panel-heading"><h2>Contact personas</h2>${badge(identity.roleSource === 'memberships' ? 'Contact memberships' : 'Role override', identity.roleSource === 'memberships' ? 'green' : 'amber')}</div>${panelHelp('access.personas', 'contact personas')}${
    (contacts.length &&
      `<form id="persona-form" class="form-grid" data-contact-id="${escape(chosen)}"><div>${contactField}<p class="data-line"><span class="data-label">Account</span> ${escape(contact?.parentcustomerid?.name || contact?.parentcustomerid?.id || contact?.parentcustomerid || 'None')}</p>${activityLink}${notice}</div><fieldset class="role-picker" id="persona-roles" ${disabled}><legend>Contact web-role memberships</legend><p class="note field-help" id="persona-roles-help">Assignments use the imported role IDs. Authenticated and anonymous roles marked in the export apply automatically.</p>${filterBox('persona-roles', roles.length, 'Filter web roles')}${roles
        .map((role) => {
          const id = 'contact-role-' + escape(encodeURIComponent(role.id));
          let note = '';
          if (role.authenticated) note = ' · authenticated default';
          else if (role.anonymous) note = ' · anonymous default';
          return `<div class="checkbox-line"><input type="checkbox" id="${id}" data-contact-role="${escape(role.id)}" aria-describedby="persona-roles-help" ${assigned.has(role.id) ? 'checked' : ''}><label for="${id}">${escape(role.name)}${note}</label></div>`;
        })
        .join(
          '',
        )}</fieldset><div class="toolbar"><button class="button" type="submit" value="memberships" ${disabled}>Save contact roles</button><button class="button primary" type="submit" value="select" ${disabled}>Save roles and make default</button><button class="button" type="button" data-action="persona-sign-in" ${active ? '' : 'disabled'}>Make default on the sign-in page</button><button class="button quiet" type="button" data-action="persona-sign-out">No default persona</button></div></form>`) ||
    '<div class="notice">No local contacts are available. Add contact records under Data records or apply a persona preset.</div>'
  }${facts([
    ['Sign-in page default', escape(identity.name || 'No default persona')],
    ['Web roles', escape((identity.roles || []).join(', ') || 'No roles')],
    ['Account', escape(identity.accountId || 'None')],
  ])}</section>`;
}
/**
 * External identities per contact: the identity records the local identity provider signs each
 * contact in with (provider, username and where the record came from).
 */
function externalIdentitiesPanel() {
  if (externalIdentities === undefined) return '';
  const provider = signInProvider();
  const report = externalIdentities;
  let body = '<div class="notice">This Mirage does not report external identities.</div>';
  if (report) {
    const byContact = new Map();
    for (const item of report.identities) {
      const key = personaId(item.contactId);
      if (!byContact.has(key)) byContact.set(key, { name: item.contactName, rows: [] });
      byContact.get(key).rows.push(item);
    }
    // Contacts with identity records; when every contact is loaded (at most one page), also those without one.
    const entries = contactsComplete()
      ? contactList().map((record) => [personaId(record.contactid), contactLabel(record)])
      : [];
    for (const [key, value] of byContact)
      if (!entries.some(([id]) => id === key)) entries.push([key, value.name || key]);
    const describe = (item) => {
      const inactiveText = item.active === false ? 'inactive' : '';
      const detail =
        item.origin || item.active === false
          ? ` (${escape([item.origin, inactiveText].filter(Boolean).join(', '))})`
          : '';
      return `${escape(item.providerName || item.provider)}: ${escape(item.username)}${detail}`;
    };
    body = pagedTable('external-identities', entries, {
      caption: 'External identities per contact',
      emptyText: 'No local contacts to sign in as.',
      text: ([key, name]) => {
        const providers = (byContact.get(key)?.rows || []).map((item) => `${item.provider} ${item.username}`).join(' ');
        return `${name} ${key} ${providers}`;
      },
      rowAttrs: ([key]) => ({ 'data-contact-id': key }),
      columns: [
        { label: 'Contact', render: ([, name]) => `<strong>${escape(name)}</strong>` },
        {
          label: 'Identity records',
          render: ([key]) =>
            `<span class="source-path">${(byContact.get(key)?.rows || []).map(describe).join('; ') || 'None recorded yet: the first sign-in through the provider records one'}</span>`,
        },
      ],
    });
  }
  return disclosure(
    'external-identities',
    `External identities (${report?.identities?.length ?? 0} records)`,
    () =>
      `<section id="external-identities"><div class="panel-heading"><h2>External identities</h2>${badge(provider ? provider.caption || provider.name || 'Identity provider' : 'Local sign-in page', provider ? 'green' : '')}</div><p class="note">The local identity provider offers the active contacts. A contact signs in with its external identity record for the provider (${escape(report?.table || 'adx_externalidentity, or mspp_externalidentity in enhanced exports')}); the first sign-in of a contact without one records it.</p>${panelHelp('access.external-identities')}${body}</section>`,
  );
}
function createPersonaForm() {
  const roles = (state.status?.permissionModel?.webRoles || state.status?.webRoles || []).filter((role) => role.id);
  const roleCheckboxes =
    roles
      .map((role) => {
        const id = 'new-persona-role-' + escape(encodeURIComponent(role.id));
        return `<div class="checkbox-line"><input type="checkbox" id="${id}" data-new-persona-role="${escape(role.id)}"><label for="${id}">${escape(role.name)}</label></div>`;
      })
      .join('') || '<p class="note field-help">The export defines no web roles.</p>';
  return `<section class="advanced-content">${panelHelp('access.create-persona')}<p class="note">Create a local contact with exported web-role memberships. Backend plugin rules apply to the contact record. The live browser identity is not affected.</p><form id="create-persona-form" class="form-grid"><div class="inline-fields"><div><label for="new-persona-first">First name</label><input id="new-persona-first" autocomplete="off"></div><div><label for="new-persona-last">Last name</label><input id="new-persona-last" required autocomplete="off"></div></div><div class="inline-fields"><div><label for="new-persona-email">Email</label><input id="new-persona-email" type="email" autocomplete="off"></div><div><label for="new-persona-account">Account ID</label><input id="new-persona-account" placeholder="Optional parent account ID" autocomplete="off"></div></div><fieldset class="role-picker" id="new-persona-roles"><legend>New persona web roles</legend>${filterBox('new-persona-roles', roles.length, 'Filter web roles')}${roleCheckboxes}</fieldset><div class="checkbox-line"><input type="checkbox" id="new-persona-select" checked><label for="new-persona-select">Sign this browser in as the new persona</label></div><div><button class="button primary" type="submit">Create persona</button></div></form></section>`;
}
function permissionTree() {
  const model = state.status?.permissionModel;
  if (!model) return '';
  const rows = model.tree || [],
    byId = new Map(rows.map((row) => [row.id, row]));
  const depth = (row) => {
    let level = 0,
      parent = row.parentId;
    const visited = new Set([row.id]);
    while (parent && byId.has(parent) && !visited.has(parent) && level < 6) {
      visited.add(parent);
      level++;
      parent = byId.get(parent).parentId;
    }
    return level;
  };
  return `<section class="panel section-gap" data-panel="permissions"><div class="panel-heading"><h2>Effective permission hierarchy</h2>${badge(model.source || 'Configured')}</div>${panelHelp('access.permissions', 'the effective permission hierarchy')}<form id="permission-source-form" class="toolbar"><label for="permission-source">Grant source</label><select id="permission-source" aria-describedby="permission-source-help"><option value="configured" ${config().permissionSource === 'configured' || !config().permissionSource ? 'selected' : ''}>Configured local rules</option><option value="exported" ${config().permissionSource === 'exported' ? 'selected' : ''}>Imported portal grants</option><option value="combined" ${config().permissionSource === 'combined' ? 'selected' : ''}>Imported grants + local additions</option></select><button class="button" type="submit">Apply grant source</button>${controlHelp('permission-source', 'access.permissions', 'source')}</form>${pagedTable(
    'grant tree',
    rows,
    {
      caption: 'Effective permission hierarchy',
      emptyText: 'No grants were reported.',
      columns: [
        {
          label: 'Permission / parent',
          sortKey: 'name',
          sortValue: (row) => row.name || row.entity,
          render: (row) => {
            const parent = row.parentId ? ` · parent ${escape(byId.get(row.parentId)?.name || row.parentId)}` : '';
            return `<div class="depth-${depth(row)}"><strong>${escape(row.name || row.entity)}</strong><div class="row-detail">${escape(row.entity)}${parent}</div><div class="row-detail">${escape(row.relationshipName || '')} · ${escape(row.provenance?.type || 'Configured')}</div></div>`;
          },
        },
        {
          label: 'Scope',
          sortKey: 'scope',
          info: "Which records the grant covers: global (all), contact or account (the person's own or their account's), parent (through the parent grant's records) or self.",
          render: (row) => escape(row.scope),
        },
        {
          label: 'Operations / roles',
          sortKey: 'operations',
          sortValue: (row) => (row.operations || []).join(', '),
          render: (row) =>
            `${escape((row.operations || []).join(', '))}<div class="row-detail">${escape((row.roles || []).join(', '))}${row.inheritedRoles ? ' · inherited' : ''}</div>`,
        },
        {
          label: 'Accessible records',
          sortKey: 'visible',
          sortValue: (row) => model.visibleCounts?.[row.entity] ?? null,
          info: 'How many local records of the table the current person can reach through this grant, as the runtime reports it.',
          render: (row) => escape(model.visibleCounts?.[row.entity] ?? 'Not reported'),
        },
        {
          label: 'Status',
          sortKey: 'enabled',
          sortValue: (row) => (row.enabled ? 'Enabled' : 'Disabled'),
          render: (row) => {
            const reason = row.disabledReason ? `<div class="row-detail">${escape(row.disabledReason)}</div>` : '';
            return `${badge(row.enabled ? 'Enabled' : 'Disabled', row.enabled ? 'green' : 'amber')}${reason}`;
          },
        },
      ],
    },
  )}${model.diagnostics?.length ? lazyJson(model.diagnostics.length + ' permission observations', model.diagnostics) : ''}</section>`;
}
const ROLE_NAMES_HELP = 'Separate role names with commas. Put a name that contains a comma in double quotes.';
/** Every web role name the forms offer: the portal's, those of local permissions and the configured identity's. */
function knownRoleNames() {
  return [
    ...new Set(
      [
        ...(state.status?.webRoles || []).map((role) => (typeof role === 'string' ? role : role.name)),
        ...collection('permissions').flatMap((permission) => permission.roles || []),
        ...(config().identity?.roles || []),
      ].filter(Boolean),
    ),
  ].sort(/* NOSONAR: preserve default string coercion */);
}
function access() {
  const identity = config().identity || {};
  const roleNames = knownRoleNames();
  const roleItems = roleNames
    .map(
      (role, index) =>
        `<div class="checkbox-line"><input type="checkbox" id="role-choice-${index}" data-role-choice="${escape(role)}" ${(identity.roles || []).includes(role) ? 'checked' : ''}><label for="role-choice-${index}">${escape(role)}</label></div>`,
    )
    .join('');
  const rolePicker = roleNames.length
    ? `<fieldset class="role-picker" id="identity-role-choices"><legend>Available web roles</legend><p class="note field-help">Select imported role names, then save the identity. These roles affect local simulation; the connected browser retains its own live permissions.</p>${filterBox('identity-role-choices', roleNames.length, 'Filter web roles')}${roleItems}</fieldset>`
    : '';
  return (
    heading('Test portal behaviour for the current contact, account, and web roles.') +
    steps('access', [
      {
        label: 'Sign in as a test person',
        href: '#access?panel=session',
        detail: "Pick a contact; this browser signs in through the portal's own sign-in and comes back here.",
        effect: 'browser',
      },
      {
        label: "Adjust that person's web roles",
        href: '#access?panel=personas',
        detail: "Save the contact's web-role memberships, or override roles for this browser only.",
        effect: 'data',
      },
      {
        label: 'Check what they can reach',
        href: '#access?panel=permissions',
        detail: 'Read the effective permission hierarchy; Apply grant source switches which grants count.',
        effect: 'read',
      },
      {
        label: 'Open the portal',
        href: runtimeLinks().powerPages || '/',
        detail: 'Pages in this browser now render for that person.',
        effect: 'read',
      },
      ...(hasView('activity')
        ? [
            {
              label: 'See what they did',
              href: browserSession?.signedIn
                ? `#activity?${new URLSearchParams({ who: browserSession.contactId })}`
                : '#activity',
              detail: "Activity of this browser's person: each page, Web API call and what it ran, with the result.",
              effect: 'read',
            },
          ]
        : []),
    ]) +
    `<div data-panel="session">${sessionPanel()}</div>` +
    `<div data-panel="publishing-preview">${publishingPreviewPanel()}</div>` +
    personaPanel() +
    (personaCatalogue ? personaManagementPanel(personaCatalogue) : '') +
    externalIdentitiesPanel() +
    disclosure('create-persona', 'Create a persona', createPersonaForm) +
    disclosure('session-override', 'Simulation override', sessionOverrideForm) +
    disclosure(
      'manual-identity',
      'Advanced: configured identity (sign-in default and scripts)',
      () =>
        `<section class="advanced-content"><div class="panel-heading"><h2>Configured identity</h2>${badge(identity.id || identity.contactId ? 'Authenticated' : 'Anonymous', identity.id || identity.contactId ? 'green' : '')}</div>${panelHelp('access.manual-identity', 'the configured identity')}<form id="identity-form" class="form-grid"><div class="inline-fields"><div><label for="identity-id">Contact ID</label><input id="identity-id" value="${escape(identity.contactId || identity.id || '')}" placeholder="Leave empty for anonymous">${kit.fieldHelp('identity-id', 'The contact id requests without a browser session use; empty means anonymous.')}</div><div><label for="identity-name">Display name</label><input id="identity-name" value="${escape(identity.name || '')}" placeholder="Local tester">${kit.fieldHelp('identity-name', 'The name Liquid sees as user.name for this configured identity.')}</div></div><div class="inline-fields"><div><label for="identity-account">Account ID</label><input id="identity-account" value="${escape(identity.accountId || '')}">${kit.fieldHelp('identity-account', 'The parent account id used for account-scoped table permissions.')}</div><div><label for="identity-roles">Web roles</label><input id="identity-roles" value="${escape(formatRoleNames(identity.roles || [], knownRoleNames()))}" placeholder="Authenticated Users, Administrators"><p class="note field-help">${ROLE_NAMES_HELP}</p></div></div>${rolePicker}<div><label for="permission-mode">Permission enforcement</label><select id="permission-mode"><option value="permissive" ${config().permissionMode !== 'enforce' ? 'selected' : ''}>Permissive sandbox</option><option value="enforce" ${config().permissionMode === 'enforce' ? 'selected' : ''}>Enforce configured permissions</option></select>${kit.fieldHelp('permission-mode', 'Permissive lets every local request through for experiments; enforce applies table permissions as the portal does.')}</div><div><button class="button primary" type="submit">Save identity</button></div></form></section>`,
    ) +
    permissionTree() +
    presetPicker() +
    disclosure(
      'raw-permissions',
      `Edit local table permission rules (${collection('permissions').length})`,
      () =>
        `<section class="section-gap"><div class="panel-heading"><div><h2>Table permissions</h2><p class="note">Read and mutation access for the simulated identity.</p></div>${addButton('permissions', 'Add permission')}</div>${panelHelp('access.raw-permissions')}${['exported', 'combined'].includes(config().permissionSource) ? '<div class="notice section-gap">Imported grants are source controlled. Choose configured local rules to edit their local copies, or imported grants + local additions to create separately identified local rules.</div>' : ''}${collectionTable('permissions')}</section>`,
    )
  );
}

function connectionBrowserConnected(live) {
  return state.status?.liveConnected || state.status?.live?.connected || live.connected || state.live?.connected;
}

function shellCaptureDisclosure() {
  const report = shellCaptureResult
    ? `<details class="section-gap" open><summary class="muted">Page shell capture report</summary><pre class="json-view" id="shell-capture-report">${escape(json(shellCaptureResult))}</pre></details>`
    : '';
  return `<section><div class="panel-heading"><h2>Capture page shell</h2>${badge('Read-only live page')}</div>${panelHelp('connection.shell', 'capturing the page shell')}<form id="shell-capture-form" class="form-grid"><div><label for="shell-page-path">Portal page path</label><input id="shell-page-path" value="${escape(shellCapturePath)}" placeholder="/" required></div><div><label for="managed-control-path">Managed editor page (optional)</label><input id="managed-control-path" value="${escape(managedControlPath)}" placeholder="/_portal/modal-form-template-path/…"><p class="note field-help">Read an explicitly known native rich-text page to capture static PCF manifests. This GET saves no record values; existing connected pages supply observed font resource URLs.</p></div><div><button class="button" type="submit">Capture and replace shell</button></div></form>${report}</section>`;
}

/* NOSONAR: single-pass routine, splitting it would change shared state */ function connection() {
  const live = config().live || {};
  const connected = connectionBrowserConnected(live);
  return (
    heading('Choose local simulation or data and pages from an authenticated online environment.') +
    `<div class="grid-two"><section class="panel" data-panel="routing"><div class="panel-heading"><h2>Request routing</h2>${badge(config().mode === 'live' ? 'Live data selected' : 'Local data selected', config().mode === 'live' ? 'amber' : 'green')}</div>${panelHelp('connection.routing')}<form id="connection-form" class="form-grid"><div class="inline-fields"><div><label for="data-mode">Data provider</label><select id="data-mode"><option value="local" ${config().mode !== 'live' ? 'selected' : ''}>Local mock</option><option value="live" ${config().mode === 'live' ? 'selected' : ''}>Live environment</option></select>${kit.fieldHelp('data-mode', 'Where Web API and Liquid data reads go. Live reads use the connected browser; writes still need the switch below.')}</div><div><label for="page-mode">Page provider</label><select id="page-mode"><option value="local" ${config().pageMode !== 'live' ? 'selected' : ''}>Local Liquid rendering</option><option value="live" ${config().pageMode === 'live' ? 'selected' : ''}>Live rendered pages</option></select>${kit.fieldHelp('page-mode', 'Local renders Liquid from your sources; live passes rendered pages through from the reference.')}</div></div><div><label for="live-origin">Environment origin</label><input id="live-origin" type="url" value="${escape(live.origin || '')}" placeholder="https://your-portal.powerappsportals.com"><p class="note field-help">Use the portal origin. Individual endpoint routes can override the data provider.</p></div><div><label for="fetchxml-path">Live FetchXML endpoint override</label><input id="fetchxml-path" value="${escape(live.fetchXmlPath || '')}" placeholder="/fetch-data/?query={fetchXml}"><p class="note field-help">Leave blank for native /_api/&lt;mappedSet&gt;?fetchXml= reads. An optional existing same-origin JSON endpoint must include {fetchXml}.</p></div><div class="checkbox-line"><input id="live-writes" type="checkbox" ${live.allowWrites && state.status?.liveWrites !== 'disabled' ? 'checked' : ''}${state.status?.liveWrites === 'disabled' ? ' disabled aria-describedby="live-writes-disabled"' : ''}><label for="live-writes">Allow create, update, and delete requests to the live environment.<br><span class="field-help">These requests affect actual environment data.</span>${state.status?.liveWrites === 'disabled' ? '<br><span class="field-help" id="live-writes-disabled">Disabled for this runtime: start the Mirage with --allow-live-writes (mirage dev and start pass it through) to allow it.</span>' : ''}</label></div><div class="checkbox-line"><input id="confine-portal-pages" type="checkbox" ${config().confinePortalPages ? 'checked' : ''}><label for="confine-portal-pages">Confine local pages to loopback.<br><span class="field-help">Adds a Content-Security-Policy that keeps local portal pages on this loopback origin. When off, pages carry only the headers the portal's site settings define, as they do online.</span></label></div><fieldset id="confinement-options" class="confinement-options${config().confinePortalPages ? '' : ' is-off'}" ${config().confinePortalPages ? '' : 'disabled'}><legend>Exceptions while confined</legend><div class="checkbox-line"><input id="external-assets" type="checkbox" ${config().externalAssets ? 'checked' : ''}><label for="external-assets">Allow external assets in local portal pages.<br><span class="field-help">Enable when your exported styles, fonts, or images use online URLs.</span></label></div><div><label for="external-frame-origins">Online embedded content</label><textarea id="external-frame-origins" class="full-width" rows="2" placeholder="https://app.powerbi.com">${escape((config().externalFrameOrigins || []).join('\n'))}</textarea><p class="note field-help">One exact HTTPS origin per line. These frames use the selected online service even when portal API and data stay local. Leave blank to block online embedded content.</p></div><p class="note">These apply only while local pages are confined to loopback.</p></fieldset><div><button class="button primary" type="submit">Save routing</button></div></form></section>
    <section class="panel" data-panel="browser"><div class="panel-heading"><h2>Authenticated browser</h2>${badge(connected ? 'Connected' : 'Not connected', connected ? 'green' : '')}</div>${panelHelp('connection.browser')}<p class="note">Connect to an existing browser through its local debugging address. Sign-in stays in that browser; simulator configuration contains no credentials.</p><form id="live-connect-form" class="form-grid"><div><label for="cdp-url">Browser debugging address</label><input id="cdp-url" type="url" value="http://127.0.0.1:9222" required><p class="note field-help">Use the free debugging port reported by your development session.</p></div><div class="toolbar"><button class="button" type="submit">Connect browser</button>${connected ? '<button class="button quiet" type="button" data-action="live-disconnect">Disconnect browser</button>' : ''}</div></form><p class="note">Provider settings apply to requests reaching this mirage. Live page passthrough is online output, not proof of local rendering parity. Hardcoded online URLs in portal scripts remain browser requests.</p></section></div>` +
    disclosure('shell-capture', 'Capture page shell (reads the live page)', shellCaptureDisclosure) +
    disclosure(
      'asset-capture',
      'Capture static portal assets',
      () =>
        `<section><div class="panel-heading"><h2>Capture static portal assets</h2>${badge('Explicit files only')}</div>${panelHelp('connection.assets', 'capturing static assets')}<form id="asset-capture-form" class="form-grid"><div><label for="asset-paths">Static file paths</label><textarea id="asset-paths" class="full-width" rows="4" placeholder="/xrm-adx/js/jquery-ui-1.11.4.min.js" required></textarea></div><div><label class="checkbox-label"><input id="observe-stylesheets" type="checkbox"> Observe selected stylesheet versions</label><p class="note field-help">CSS files only. Explicit native versions apply while their exported source hashes are unchanged; local edits win.</p><button class="button" type="submit">Capture assets</button></div></form></section>`,
    ) +
    `<section class="panel section-gap"><div class="panel-heading"><div><h2>Portal shell resources</h2><p class="note">Match the observed stylesheet and script order around local page templates.</p></div><button class="button" data-add="shellProfile">Edit shell profile</button></div>${panelHelp('connection.shell-resources')}${lazyJson('Inspect shell profile', config().shellProfile || {})}</section>`
  );
}

function richTextBaselines() {
  const rows = state.status?.richTextConfigurations || [];
  if (!rows.length) return '';
  return disclosure('rich-text-baselines', `Rich-text JSON baselines (${rows.length})`, () => {
    const observationBadge = badge(`${rows.length} deployment observations`);
    return `<section><div class="panel-heading"><h2>Versioned rich-text JSON baselines</h2>${observationBadge}</div>${panelHelp('mappings.rich-text')}<p class="note">Captured JSON applies only while its mapped source file hash is unchanged. Edited local source wins. Capture records an observed deployment configuration; it does not identify the deployed commit.</p>${pagedTable(
      'rich-text baselines',
      rows,
      {
        caption: 'Versioned rich-text JSON baselines',
        columns: [
          {
            label: 'Local resource / source',
            sortKey: 'url',
            render: (row) => `<code>${escape(row.url)}</code><div class="row-detail">${escape(row.sourceFile)}</div>`,
          },
          {
            label: 'Observed origin / path',
            sortKey: 'origin',
            render: (row) => `${escape(row.origin)}<div class="row-detail">${escape(row.observedPath)}</div>`,
          },
          {
            label: 'Source binding',
            sortKey: 'status',
            render: (row) => {
              let label = 'Invalid baseline';
              if (row.status === 'eligible') label = 'Source unchanged';
              else if (row.status === 'stale') label = 'Local source wins';
              const diagnostic = row.diagnostic
                ? `<div class="row-detail">${escape(row.diagnostic.message)}</div>`
                : '';
              return `${badge(label, row.status === 'eligible' ? 'green' : 'amber')}${diagnostic}`;
            },
          },
          { label: 'Provenance', sortKey: false, render: (row) => lazyJson('Inspect versioned provenance', row) },
        ],
      },
    )}</section>`;
  });
}

function observedStylesheetBaselines() {
  const rows = state.status?.observedStylesheets ?? config().shellProfile?.observedStylesheets ?? [];
  if (!rows.length) return '';
  return disclosure('stylesheet-baselines', `Observed stylesheet versions (${rows.length})`, () => {
    return (
      '<section><div class="panel-heading"><h2>Observed stylesheet versions</h2>' +
      badge(rows.length + ' source-bound observations') +
      '</div><p class="note">These exact static native bytes apply only while mapped local source and cache hashes match. Local edits win; source/native differences remain inspectable.</p>' +
      pagedTable('stylesheet baselines', rows, {
        caption: 'Observed stylesheet versions',
        columns: [
          {
            label: 'Mapped CSS / source',
            sortKey: 'path',
            render: (row) => `<code>${escape(row.path)}</code><div class="row-detail">${escape(row.sourceFile)}</div>`,
          },
          {
            label: 'Source binding',
            sortKey: 'state',
            render: (row) => {
              let label = row.state ?? 'Captured; checked on request';
              if (row.state === 'observed') label = 'Observed bytes active';
              else if (row.state === 'source-edited') label = 'Local source wins';
              return (
                badge(label, row.state === 'observed' ? 'green' : '') +
                (row.diagnostic ? `<div class="row-detail">${escape(row.diagnostic.message)}</div>` : '')
              );
            },
          },
          { label: 'Provenance', sortKey: false, render: (row) => lazyJson('Inspect source/native hashes', row) },
        ],
      }) +
      '</section>'
    );
  });
}
function snippetCompositionControls() {
  const rows = config().shellProfile?.snippetCompositions ?? [];
  return disclosure(
    'snippet-compositions',
    `Observed snippet compositions (${rows.length})`,
    () =>
      `<section>${panelHelp('mappings.snippet-compositions', 'observed snippet compositions')}<form id="snippet-composition-form" class="form-grid"><div><label for="composition-page">Observed page path</label><input id="composition-page" placeholder="/catalogue/" required></div><div><label for="composition-parent">Parent snippet name</label><input id="composition-parent" required></div><div><label for="composition-child">Existing action snippet name</label><input id="composition-child" required></div><div><button class="button" type="submit">Observe static composition</button></div></form>${lazyJson('Inspect source-bound compositions', rows)}</section>`,
  );
}

// Diagnostics grouped by code: the groups and the items inside each group page through the kit.
function diagnosticItem(item) {
  const where = item.path || item.page || item.file;
  const route =
    typeof item.path === 'string' && /^\/(?!\/)/.test(item.path) && !/^\/_{1,2}sim(?:\/|$)/.test(item.path)
      ? item.path
      : null;
  let links = '';
  if (route)
    links = `<div class="diagnostic-links"><a class="button small" href="${escape(route)}" target="_blank" rel="noopener">Open page ↗</a><a class="button small" href="#activity?path=${escape(encodeURIComponent(route))}">Activity for this page →</a></div>`;
  else if (item.file)
    links = `<div class="diagnostic-links"><button class="button small" data-copy-text="${escape(item.file)}">Copy source path</button></div>`;
  const whereLine = where ? `<div class="row-detail source-path">${escape(where)}</div>` : '';
  return `<div class="diagnostic"><p>${escape(item.message || (typeof item === 'string' ? item : JSON.stringify(item)))}</p>${whereLine}${links}</div>`;
}
function diagnosticGroups(diagnostics, scope = 'diagnostics') {
  const grouped = new Map();
  for (const item of diagnostics) {
    const key = item.code || item.type || item.severity || 'Observation';
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(item);
  }
  const groups = sliceRows(
    `${scope}-groups`,
    [...grouped].sort((a, b) => b[1].length - a[1].length),
    { text: ([key, items]) => `${key} ${items.map((item) => item.message ?? '').join(' ')}` },
  );
  return (
    tableBar(`${scope}-groups`, groups.total, groups.pages) +
    groups.items
      .map(([key, items]) => {
        const pagerKey = `${scope}:${key}`,
          page = sliceRows(pagerKey, items);
        const countBadge = badge(
          `${items.length}`,
          items.some((item) => /error|fail/i.test(item.severity || item.level || '')) ? 'red' : 'amber',
        );
        return `<details class="diagnostic-group" data-ui-section="${escape(pagerKey)}"><summary><code>${escape(key)}</code>${countBadge}</summary><div class="diagnostic-items">${items.length > 10 ? tableBar(pagerKey, page.total, page.pages) : ''}${page.items.map(diagnosticItem).join('')}${items.length > 10 ? tableFoot(pagerKey, page.total, page.pages) : ''}</div></details>`;
      })
      .join('') +
    (groups.total > kit.PAGE_SIZES[0] ? tableFoot(`${scope}-groups`, groups.total, groups.pages) : '') +
    `<p class="note">Every observation is listed here; <a href="/__sim/api/diagnostics" target="_blank" rel="noopener">open the diagnostics API</a> to see them all as JSON.</p>`
  );
}

function portal(overridesOnly = false) {
  if (overridesOnly)
    return (
      heading(
        'Per-instance values replace exported settings/snippets without editing source files. Reset restores the current source. False and True remain portal strings.',
      ) +
      experimentPanel() +
      portalValuePanels(true)
    );
  return (
    heading(
      'Experiment with local settings, snippets and web roles. Changes persist in this simulator workspace and refresh the portal.',
    ) +
    portalValuePanels(false) +
    accessRulesPanel()
  );
}
function portalValueText(value) {
  return typeof value === 'object' ? JSON.stringify(value) : String(value ?? '');
}

function portalSourceValue(row) {
  if (row.sourceValue == null) return 'Not in source';
  return portalValueText(row.sourceValue);
}

function portalBlank(text) {
  if (text.trim()) return '';
  return text ? 'Whitespace only' : 'Empty string';
}

function portalValueNote(text, absent) {
  const status = absent || portalBlank(text);
  return status ? '<span class="ui-sr-only">Value status </span>' + badge(status) : '';
}

// Limit only the list preview. Cutting escaped markup can split an entity, and UTF-16 can split an emoji.
function portalPreview(text, limit, absent) {
  const note = portalValueNote(text, absent);
  if (note) return note;
  if (text.length <= limit) return escape(text);
  const end = /[\uD800-\uDBFF]/.test(text[limit - 1]) ? limit - 1 : limit;
  return escape(text.slice(0, end)) + '…';
}

function portalActionSelector(button) {
  if (!button?.closest('.portal-actions')) return null;
  return ['[data-portal-read]', '[data-edit]', '[data-portal-toggle]', '[data-delete]'].find((selector) =>
    button.matches(selector),
  );
}

function showPortalValue(element, value, absent) {
  const text = absent ? '' : portalValueText(value);
  const note = portalValueNote(text, absent);
  if (note) element.insertAdjacentHTML('beforebegin', note);
  if (text) element.textContent = text;
  else element.remove();
}

function viewPortalValues(row, opener) {
  const revision = routeRevision;
  const rowId = opener.closest('tr').id;
  const dialog = document.createElement('dialog');
  dialog.id = 'portal-values';
  dialog.setAttribute('aria-labelledby', 'portal-value-title');
  dialog.innerHTML = `<form method="dialog" class="dialog-heading"><h2 id="portal-value-title"></h2><button class="button">Close</button></form>
    <h3 id="effective-value">Effective value</h3><pre class="json-view" tabindex="0" role="region" aria-labelledby="effective-value"></pre>
    <h3 id="source-value">Source value</h3><pre class="json-view" tabindex="0" role="region" aria-labelledby="source-value"></pre>`;
  dialog.querySelector('h2').textContent = row.name;
  const [effective, source] = dialog.querySelectorAll('pre');
  showPortalValue(effective, row.value, row.deleted && 'Removed locally');
  showPortalValue(source, row.sourceValue, row.sourceValue == null && 'Not in source');
  // Loading access rules redraws #content. Keep the dialog and restore focus to the new copy of its opener.
  dialog.addEventListener(
    'close',
    () => {
      dialog.remove();
      if (!opener.isConnected && routeRevision === revision)
        document.getElementById(rowId)?.querySelector('[data-portal-read]')?.focus();
    },
    { once: true },
  );
  document.body.append(dialog);
  dialog.showModal();
}

const portalOrigin = (row) => (row.overridden ? 'Local override' : 'Exported source');

function portalValuePanels(overridesOnly) {
  return [
    ['portal-settings', 'Site settings', 'portalSettings'],
    ['portal-snippets', 'Content snippets', 'portalSnippets'],
    ...(overridesOnly ? [] : [['portal-roles', 'Web roles', 'portalRoles']]),
  ]
    .map(([kind, title, key]) => {
      const rows = config()[key] ?? [];
      const displayValue = (row) => {
        if (row.deleted) return 'Removed locally';
        if (kind !== 'portal-roles') return String(row.value ?? '');
        return (
          [
            row.value?.authenticatedUsersRole && 'Signed-in contacts',
            row.value?.anonymousUsersRole && 'Anonymous visitors',
          ]
            .filter(Boolean)
            .join(', ') || 'Assigned through contact memberships'
        );
      };
      let addNoun = 'snippet';
      if (title === 'Site settings') addNoun = 'setting';
      else if (title === 'Web roles') addNoun = 'role';
      const panelKey = `${overridesOnly ? 'overrides' : 'portal'}.${kind.slice(7)}`;
      return `<section class="panel section-gap" data-panel="${kind.slice(7)}"><div class="panel-heading"><h2>${title}</h2><button class="button" data-add="${kind}">Add ${addNoun}</button></div>${panelHelp(panelKey, title.toLowerCase())}${pagedTable(
        kind,
        rows,
        {
          caption: title,
          searchLabel: title.toLowerCase(),
          text: (row) => {
            const value = displayValue(row);
            const source = portalSourceValue(row);
            return [
              JSON.stringify(row),
              portalOrigin(row),
              portalBlank(value) || value,
              portalBlank(source) || source,
            ].join(' ');
          },
          rowAttrs: (row) => ({ id: `portal-value-${kind}-${row.id}`, 'data-operation-scope': true }),
          columns: [
            { label: 'Name', sortKey: 'name', className: 'portal-name', render: (row) => escape(row.name) },
            {
              className: 'portal-preview',
              compactLabel: true,
              label: kind === 'portal-roles' ? 'Membership' : 'Effective value',
              info:
                kind === 'portal-roles'
                  ? 'Who gets the role without an explicit membership: every signed-in contact, every anonymous visitor, or only contacts assigned to it.'
                  : 'The value portal pages and Liquid read now: your local override when there is one, otherwise the exported value.',
              sortKey: 'value',
              sortValue: displayValue,
              render: (row) => portalPreview(displayValue(row), 160, row.deleted && 'Removed locally'),
            },
            {
              label: 'Source value',
              compactLabel: true,
              className: 'portal-preview',
              info: 'The value in your exported portal source files. Local changes never edit these files.',
              sortKey: 'sourceValue',
              sortValue: portalSourceValue,
              render: (row) => portalPreview(portalSourceValue(row), 300, row.sourceValue == null && 'Not in source'),
            },
            {
              label: 'Origin',
              className: 'portal-origin',
              info: 'Exported source: the value comes from your files. Local override: changed here; Reset restores the exported value.',
              sortKey: 'overridden',
              sortValue: portalOrigin,
              render: (row) => badge(portalOrigin(row)),
            },
            {
              label: 'Actions',
              className: 'actions portal-controls',
              render: (row) => {
                let toggleButton = '';
                if (kind !== 'portal-roles' && !row.deleted && /^(true|false)$/i.test(String(row.value))) {
                  const next = String(row.value).toLowerCase() === 'true' ? 'False' : 'True';
                  toggleButton = `<button class="button small" data-portal-toggle="${escape(row.id)}" data-portal-kind="${kind}" data-portal-value="${next}">Set ${next}</button>`;
                }
                const resetButton = row.overridden
                  ? `<button class="button small" data-delete="${kind}" data-id="${escape(row.id)}">Reset</button>`
                  : '';
                const view = `<button class="button small" type="button" data-portal-read="${key}" data-id="${escape(row.id)}" aria-haspopup="dialog" aria-label="View values for ${escape(row.name)}">View</button>`;
                return `<div class="portal-actions">${view}${toggleButton}<button class="button small" data-edit="${kind}" data-id="${escape(row.id)}" data-row-open>Edit</button>${resetButton}</div>`;
              },
            },
          ],
        },
      )}</section>`;
    })
    .join('');
}

const experimentOwnership = (p) => {
  if (p.readOnly) return 'pack';
  return p.builtin ? 'builtin' : 'saved';
};
function selectedExperiment() {
  const select = document.querySelector('#experiment-select'),
    option = select?.selectedOptions[0];
  return config().experimentPresets?.find(
    (p) =>
      p.id === select?.value &&
      String(p.source ?? '') === option?.dataset.source &&
      experimentOwnership(p) === option?.dataset.ownership,
  );
}
document.addEventListener('change', (event) => {
  if (event.target.id !== 'experiment-select') return;
  const selected = selectedExperiment(),
    button = document.querySelector('[data-experiment="delete"]'),
    apply = document.querySelector('[data-experiment="apply"]');
  if (button) button.disabled = !selected || selected.builtin || selected.readOnly;
  if (apply) apply.disabled = !selected || selected.shadowed === true;
});
function experimentPanel() {
  const presetLabel = (p) => {
    if (p.shadowed) return ' · saved collision (pack takes precedence)';
    if (p.readOnly) return ` · pack: ${escape(p.source)}`;
    return p.builtin ? ' · built-in' : ' · local';
  };
  const presetOptions = (config().experimentPresets ?? [])
    .map(
      (p) =>
        `<option value="${escape(p.id)}" data-source="${escape(p.source ?? '')}" data-ownership="${experimentOwnership(p)}">${escape(p.name)}${presetLabel(p)}</option>`,
    )
    .join('');
  return `<section id="configuration-presets-panel" data-operation-scope class="panel"><h2>Configuration presets</h2>${panelHelp(activeView === 'overrides' ? 'overrides.presets' : 'platform.presets', 'these presets')}<div class="toolbar">${filterBox('experiment-select', (config().experimentPresets ?? []).length, 'Filter configuration presets')}<select id="experiment-select" aria-label="Configuration preset" aria-describedby="experiment-select-help">${presetOptions}</select><button class="button" data-experiment="apply">Apply preset</button><button class="button" data-experiment="delete" disabled>Delete saved preset</button></div><div class="toolbar"><input id="experiment-name" aria-label="Preset name" placeholder="Preset name" aria-describedby="experiment-name-help"><input id="experiment-id" aria-label="Preset ID" placeholder="preset-id" aria-describedby="experiment-id-help"><button class="button" data-experiment="save">Save current overrides</button><button class="button" data-experiment="export">Export selected JSON</button></div><details class="field-hints"><summary>What these fields do</summary><p>${controlHelp('experiment-select', 'platform.presets', 'select')} ${controlHelp('experiment-name', 'platform.presets', 'name')} ${controlHelp('experiment-id', 'platform.presets', 'id')}</p></details><details><summary>Import preset JSON</summary><textarea id="experiment-import" aria-label="Preset JSON" rows="6" aria-describedby="experiment-import-help"></textarea>${controlHelp('experiment-import', 'platform.presets', 'import')}<button class="button" data-experiment="import">Import preset</button></details><p>Active: ${escape(config().activeExperiment?.name ?? 'Custom / source defaults')}</p></section>`;
}
function platformRules() {
  const rows = config().platformSettings ?? [];
  return (
    heading(
      'Local Dataverse/platform experiments. The access column describes real administration; coverage states exactly what Mirage enforces. No control updates a connected organization.',
    ) +
    (powerPages() || hasRoute('/_sim/api/experiments') ? experimentPanel() : '') +
    `<section class="panel section-gap" data-panel="settings"><h2>Platform settings</h2>${panelHelp('platform.settings', 'platform settings')}${pagedTable(
      'platform-settings',
      rows,
      {
        caption: 'Platform settings',
        rowAttrs: (d) => ({ id: `platform-rule-${d.key}`, 'data-operation-scope': true }),
        columns: [
          {
            label: 'Setting / documentation',
            sortKey: 'key',
            render: (d) => {
              const source = d.source
                ? `<a href="${escape(d.source)}" target="_blank" rel="noreferrer">Microsoft documentation</a>`
                : '';
              return `<strong>${escape(d.key)}</strong><p class="row-detail" id="platform-${escape(d.key)}-help">${escape(d.description)}</p>${source}`;
            },
          },
          {
            label: 'Real administration',
            info: 'Who changes this setting in a real environment: a Microsoft support request, an organization setting, the catalogue only, or a simulator-only safety bound.',
            sortKey: 'access',
            render: (d) => escape(d.access),
          },
          {
            label: 'Simulation coverage',
            info: 'Exactly which local requests this runtime limits or checks with the setting.',
            sortKey: 'coverage',
            render: (d) => escape(d.coverage),
          },
          {
            label: 'Source / effective value',
            info: 'Source: the value from the exported organization row or the catalogue default. Effective: the value requests use now, including your override.',
            sortKey: 'origin',
            render: (d) =>
              `${escape(d.origin)}<br>Source: ${escape(d.sourceValue ?? 'Not configured')}<br>Effective: ${escape(d.value ?? 'Not configured')}`,
          },
          {
            label: 'Instance override',
            sortKey: false,
            info: "A value for this runtime only. Save override stores it in this runtime's state; Use source/default removes it.",
            render: (d) => {
              let control;
              if (d.type === 'boolean')
                control = `<select id="platform-${escape(d.key)}" aria-describedby="platform-${escape(d.key)}-help"><option value="false" ${d.value !== true ? 'selected' : ''}>False</option><option value="true" ${d.value === true ? 'selected' : ''}>True</option></select>`;
              else {
                const range = d.type === 'integer' ? `min="${d.min}" max="${d.max}"` : '';
                control = `<input id="platform-${escape(d.key)}" aria-describedby="platform-${escape(d.key)}-help" type="${d.type === 'integer' ? 'number' : 'text'}" value="${escape(d.value ?? '')}" ${range}>`;
              }
              const resetButton = d.overridden
                ? `<button class="button small" data-platform-reset="${escape(d.key)}">Use source/default</button>`
                : '';
              return `<label for="platform-${escape(d.key)}">${escape(d.key)}</label>${control}<button class="button small" data-platform-save="${escape(d.key)}">Save override</button>${resetButton}`;
            },
          },
        ],
      },
    )}</section>`
  );
}

function accessRulesPanel() {
  const pages = new Map((state.status?.pages || []).map((page) => [String(page.id).toLowerCase(), page]));
  const roles = new Map((state.status?.webRoles || []).map((role) => [String(role.id).toLowerCase(), role.name]));
  const head = `<div class="panel-heading" data-panel="access-rules"><div><h2>Page access rules</h2><p class="note">Grant change (1) and restrict read (2) rules decide which web roles may open a page branch. Local overrides apply immediately to page access, navigation and files; reset restores the export.</p></div><button class="button" data-add="portal-access-rules">Add rule</button></div>${panelHelp('portal.access-rules')}`;
  if (accessRulesError)
    return `<section class="panel section-gap">${head}<div class="notice warning">${escape(accessRulesError)}</div></section>`;
  if (!accessRules)
    return `<section class="panel section-gap">${head}<p role="status" class="muted">Loading page access rules…</p></section>`;
  const describe = (row) => {
    const value = row.value;
    if (!value) return ['Removed locally', '—', '—'];
    const target = pages.get(String(value.webPageId).toLowerCase());
    let right = 'Unresolved';
    if (value.right === 1) right = 'Grant change';
    else if (value.right === 2) right = 'Restrict read';
    return [
      target ? `${target.name || target.url} (${target.url || target.path})` : `Unknown page ${value.webPageId}`,
      `${right} · ${value.scope === 2 ? 'exclude direct child files' : 'all content'}`,
      (value.roleIds || [])
        .map((roleId) => roles.get(String(roleId).toLowerCase()) || `${roleId} (unknown)`)
        .join(', ') || 'No roles',
    ];
  };
  const originLabel = (row) => {
    if (row.deleted) return 'Removed locally';
    return row.overridden ? 'Local override' : 'Exported source';
  };
  return `<section class="panel section-gap">${head}${pagedTable('portal-access-rules', accessRules, {
    caption: 'Page access rules',
    emptyText: 'The export defines no page access rules.',
    columns: [
      { label: 'Rule', sortKey: 'name', className: 'item-title', render: (row) => escape(row.name) },
      {
        label: 'Page',
        sortKey: 'page',
        sortValue: (row) => describe(row)[0],
        render: (row) => escape(describe(row)[0]),
      },
      {
        label: 'Right / scope',
        sortKey: 'right',
        sortValue: (row) => describe(row)[1],
        render: (row) => escape(describe(row)[1]),
      },
      {
        label: 'Web roles',
        sortKey: 'roles',
        sortValue: (row) => describe(row)[2],
        render: (row) => escape(describe(row)[2]),
      },
      {
        label: 'Origin',
        sortKey: 'origin',
        sortValue: (row) => originLabel(row),
        render: (row) => badge(originLabel(row), row.overridden ? 'amber' : ''),
      },
      {
        label: 'Actions',
        className: 'actions',
        render: (row) => {
          const resetButton = row.overridden
            ? `<button class="button small" data-delete="portal-access-rules" data-id="${escape(row.id)}">Reset</button>`
            : '';
          return `<button class="button small" data-edit="portal-access-rules" data-id="${escape(row.id)}" data-row-open>Edit</button>${resetButton}`;
        },
      },
    ],
  })}</section>`;
}

/** A free ID from the scenario's name; a name without usable letters (another script) gives scenario-1, scenario-2, … */
function derivedScenarioId(name) {
  const slug = kit.scenarioSlug(name);
  const usable = /[^.]/.test(slug);
  const taken = new Set(collection('scenarios').map((scenario) => scenario.id));
  if (usable && !taken.has(slug)) return slug;
  let number = usable ? 2 : 1;
  const candidate = () => {
    const suffix = '-' + number;
    return (usable ? slug : 'scenario').slice(0, 80 - suffix.length) + suffix;
  };
  while (taken.has(candidate())) number++;
  return candidate();
}
// Three kinds of scenario: state scenarios saved here, persona-catalogue scenarios and preflight scenario files.
function scenarioForm() {
  const presets = (state.status?.availablePresets || []).filter((preset) => !preset.unavailable);
  const option = (value, label) => `<option value="${escape(value)}">${escape(label)}</option>`;
  return `<section>${panelHelp('scenarios.save')}<p class="note">Choose what the scenario changes. Parts left on “keep” stay as they are when it is applied. Applying a preset first replaces the data sections that preset defines; the persona must exist afterwards.</p><form id="scenario-form" class="form-grid"><div class="inline-fields"><div><label for="scenario-name">Scenario name</label><input id="scenario-name" required placeholder="Reviewer with enforced permissions">${kit.fieldHelp('scenario-name', 'Shown in the scenarios table and in the active scenario notice.')}</div><div><label for="scenario-id">Scenario ID</label><input id="scenario-id" placeholder="reviewer-enforced"><p class="note field-help">Letters, numbers, dots, underscores or hyphens. Derived from the name when empty.</p></div></div><div><label for="scenario-preset">Preset</label>${filterBox('scenario-preset', presets.length, 'Filter presets')}<select id="scenario-preset">${option('', 'Keep current data')}${presets.map((preset) => option(preset.id, preset.name || preset.id)).join('')}</select>${kit.fieldHelp('scenario-preset', 'A data preset applied first; it replaces the tables it defines.')}</div><div>${contactChoice(
    'scenario-persona',
    'Persona',
    '__keep',
    {
      fixed: [
        ['__keep', 'Keep current persona'],
        ['', 'Anonymous visitor'],
      ],
      help: 'Applying signs this browser in as the persona, or out for an anonymous visitor.',
    },
  )}</div><div><label for="scenario-permission-mode">Permission enforcement</label><select id="scenario-permission-mode">${option('', 'Keep current')}${option('enforce', 'Enforce table permissions')}${option('permissive', 'Permissive sandbox')}</select>${kit.fieldHelp('scenario-permission-mode', 'Enforce applies table permissions; permissive lets every local request through.')}</div><div><button class="button primary" type="submit">Save scenario</button></div></form></section>`;
}
function scenarios() {
  const active = config().activeScenario;
  const health = availableViews().some(({ id }) => id === 'health');
  const healthLink = health ? `<a class="button" href="#health?panel=dashboard-blocking">Health: Preflight →</a>` : '';
  const savedBadge = badge(`${collection('scenarios').length} saved`);
  return (
    heading(
      'Name a combination of preset, persona and permission enforcement, then switch between them in one step.',
      addButton('scenarios', 'Add scenario') +
        (availableViews().some(({ id }) => id === 'scenes') ? '<a class="button" href="#scenes">Run scenes</a>' : ''),
    ) +
    steps('scenarios', [
      {
        label: 'Save a scenario',
        href: '#scenarios?panel=scenario-save',
        detail:
          'Name a data preset, a test person and permission enforcement to apply together. Saving changes nothing else.',
        effect: 'saves',
      },
      {
        label: 'Apply it',
        href: '#scenarios?panel=saved',
        detail:
          "Apply loads the preset's tables, signs this browser in as the person and sets enforcement; parts left on keep stay as they are.",
        effect: 'data',
      },
      {
        label: 'Or launch a catalogue scenario',
        href: '#scenarios?panel=persona-scenarios-panel',
        detail:
          'Signs a persona in and opens its start page; one with its own preset or setup runs in an isolated copy.',
        effect: 'browser',
      },
      {
        label: 'Reset when you are done',
        href: '#scenarios?panel=reset',
        detail: 'Restores the imported records, configuration, identity and permissions. Saved scenarios are kept.',
        effect: 'data',
      },
    ]) +
    (active
      ? `<div class="notice">Active scenario: <strong>${escape(active.name || active.id)}</strong> · applied ${escape(active.appliedAt || '')}</div>`
      : '') +
    `<section class="panel section-gap" data-panel="saved"><div class="panel-heading"><h2>Saved scenarios</h2>${savedBadge}</div>${panelHelp('scenarios.saved', 'saved scenarios')}${collectionTable('scenarios')}</section>` +
    disclosure('scenario-save', 'Save a scenario', scenarioForm) +
    (personaCatalogue
      ? personaManagementPanel(personaCatalogue)
      : `<section class="panel section-gap" id="persona-scenarios-panel"><h2>Catalogue scenarios</h2>${panelHelp('scenarios.catalogue', 'catalogue scenarios')}<p class="note">No persona catalogue is loaded in this runtime, so there are no catalogue scenarios. A data pack or local state supplies the catalogue.</p></section>`) +
    `<section class="panel section-gap" data-panel="preflight"><h2>Preflight scenario files</h2>${panelHelp('scenarios.preflight', 'preflight scenario files')}<p class="note">They stay in your project; this runtime does not load or list them.${health ? ' You can run the same check from Health.' : ''}</p>${healthLink}</section>` +
    `<section class="panel section-gap" data-panel="reset"><div class="panel-heading"><h2>Reset the workspace</h2>${badge('Changes local data', 'amber')}</div>${panelHelp('scenarios.reset', 'reset')}<button class="button danger" data-action="reset-workspace">Reset to imported defaults</button></section>`
  );
}

/** A profile in the list, with the profile whose files come first. */
const profileLabel = ({ id, extends: ancestors }) => (ancestors ? `${id} (extends ${ancestors[0]})` : id);

function deploymentProfileControls(selection) {
  if (!powerPages())
    return `<p>${selection?.profiles?.length ? 'To change the active profile, set the default in your project configuration and restart.' : 'This project has no configured deployment profiles.'} <a href="/_setup/#settings">Open project settings</a></p>`;
  if (!selection?.profiles?.length)
    return '<p class="note">Configure <code>mirage.deploymentProfiles</code> to select and pin mapped profiles here. Without them, <code>--deployment-profile NAME</code> selects a profile file of the export.</p>';
  const labels = {
    pages: 'Pages',
    environmentVariables: 'Environment variables',
    connectionReferences: 'Connection references',
  };
  const option = (value, label, selected) =>
    `<option value="${escape(value)}" ${selected ? 'selected' : ''}>${escape(label)}</option>`;
  return `<form id="deployment-profile-form" class="form-grid section-gap"><div><label for="deployment-profile-id">Profile</label><select id="deployment-profile-id">${option('', 'No profile', !selection.profile)}${selection.profiles.map((profile) => option(profile.id, profileLabel(profile), selection.profile === profile.id)).join('')}</select></div><div>${Object.entries(
    labels,
  )
    .map(
      ([section, label]) =>
        `<label><input type="checkbox" data-profile-section="${section}" ${selection.enabled[section] ? 'checked' : ''} ${selection.required.includes(section) ? 'disabled' : ''}> ${label}${selection.required.includes(section) ? ' (required)' : ''}</label>`,
    )
    .join(
      '',
    )}</div><div class="toolbar"><button class="button primary" type="submit">Apply and pin locally</button><button class="button" type="submit" value="reset">Use configured defaults</button></div><p class="muted">${selection.pinned ? 'Pinned for this workspace.' : 'Following configured defaults.'} Default: ${escape(selection.default ?? 'None')}. Manual site and variable overrides take precedence. Connection references are local simulated records.</p></form>`;
}

const CORRECTION_STATUS = {
  applied: ['Applied', 'green'],
  'not-needed': ['No longer needed', 'amber'],
  'source-changed': ['Source changed', 'amber'],
  'target-missing': ['Record missing', 'amber'],
  'file-missing': ['File missing', 'amber'],
  pending: ['Checked at the start', ''],
  'not-selected': ['Not selected', ''],
};
const CORRECTION_PURPOSE = {
  'matches-live': 'Matches the hosted site',
  'fixes-defect': 'Fixes a defect',
  'local-only': 'Local only',
};

// The path tells apart the corrections of one flow.
const correctionRecord = ({ target, field }) => {
  const record = `${target.table} ${target.record}`;
  return target.table === 'flow' ? `${record}, ${field}` : record;
};

function correctionsSwitch(corrections) {
  if (!powerPages()) return '';
  const choices = { all: 'All', faithful: 'All but repaired defects', none: 'None' };
  const options = Object.entries(choices)
    .map(
      ([value, label]) =>
        `<option value="${value}" ${corrections.apply === value ? 'selected' : ''}>${escape(label)}</option>`,
    )
    .join('');
  return `<form id="corrections-form" class="toolbar section-gap"><label for="corrections-apply">Corrections to apply</label><select id="corrections-apply">${options}</select><button class="button primary" type="submit">Apply corrections</button></form>`;
}

function correctionsPanel(corrections) {
  if (!corrections?.configured) return '';
  const table = pagedTable('corrections', corrections.entries, {
    caption: 'Corrections',
    columns: [
      { label: 'Correction', className: 'item-title', render: (item) => `<code>${escape(item.id)}</code>` },
      {
        label: 'Status',
        render: (item) =>
          badge(...CORRECTION_STATUS[item.status]) +
          (item.changesAccess ? ` ${badge('Changes access', 'amber')}` : '') +
          (item.message ? `<p class="muted">${escape(item.message)}</p>` : ''),
      },
      { label: 'Purpose', render: (item) => escape(CORRECTION_PURPOSE[item.purpose]) },
      { label: 'Reason', render: (item) => escape(item.reason) },
      { label: 'Record', render: (item) => escape(correctionRecord(item)) },
      { label: 'File', render: (item) => `<code>${escape(item.file)}</code>` },
    ],
  });
  const { applied, configured } = corrections;
  const count = badge(`${applied.length} of ${configured} applied`, applied.length ? 'green' : '');
  return `<section class="panel section-gap" data-panel="corrections"><div class="panel-heading"><h2>Corrections</h2>${count}</div>${panelHelp('environment.corrections')}<p class="note">${escape(corrections.line)}</p>${correctionsSwitch(corrections)}${table}</section>`;
}

function referenceEnvironmentsPanel(project, live) {
  const references = Array.isArray(project?.references) ? project.references : [];
  const referenceTable = () =>
    pagedTable('references', references, {
      caption: 'Reference environments',
      columns: [
        { label: 'Reference', className: 'item-title', render: (reference) => escape(reference.name || reference.id) },
        { label: 'Origin', render: (reference) => `<code>${escape(reference.origin)}</code>` },
        {
          label: 'State',
          render: (reference) =>
            `${reference.origin === live.origin ? badge('Selected', 'green') : ''}${reference.default || reference.id === (project?.defaultReference?.id ?? project?.defaultReference) ? badge('Default') : ''}`,
        },
        {
          label: 'Actions',
          className: 'actions',
          render: (reference) =>
            `<button class="button small" data-reference-origin="${escape(reference.origin)}">Use for live routing</button>`,
        },
      ],
    });
  let liveWritesText = 'Blocked';
  if ((live.liveWrites ?? state.status?.liveWrites) === 'disabled')
    liveWritesText = 'Disabled for this runtime (start the Mirage with --allow-live-writes)';
  else if (live.allowWrites) liveWritesText = 'Allowed';
  const referenceRows = references.length
    ? referenceTable()
    : '<p class="note">Configure reference environments in the Mirage project file under <code>references</code>.</p>';
  return `<section class="panel" data-panel="references"><div class="panel-heading"><h2>Reference environments</h2>${badge(live.connected ? 'Browser connected' : 'Not connected', live.connected ? 'green' : '')}</div>${panelHelp('environment.references')}<p class="note">Selecting a reference sets the origin used for live routing and enrichment. It never connects by itself: connect the intended signed-in browser under Live connection.</p>${referenceRows}<div class="detail-list section-gap"><div class="row"><span class="row-title">Live origin</span><span class="row-detail">${escape(live.origin || 'Not set')}</span></div><div class="row"><span class="row-title">Live writes</span><span class="row-detail">${escape(liveWritesText)}</span></div></div><a class="button small section-gap" href="#connection?panel=browser">Connect a reference browser →</a></section>`;
}

function environmentVariablesPanel(variables) {
  const noDefinitions = '<div class="notice">Import Solution environment variables to edit their values here.</div>';
  const readOnly =
    variables?.available && !variables.valuesMapped
      ? '<p class="notice">Values are read-only. Import the environment variable values table to enable editing.</p>'
      : '';
  const variablesBadge = badge(
    variables?.available ? `${variables.definitions.length} definitions` : 'Not imported',
    variables?.available ? 'green' : '',
  );
  const valueCell = (value) => {
    if (value == null) return '—';
    return value === '' ? 'Empty text' : String(value);
  };
  const table = variables?.available
    ? pagedTable('environment-variables', variables.definitions, {
        caption: 'Environment variables',
        emptyText: 'No environment variable definitions are stored.',
        columns: [
          {
            label: 'Schema name',
            className: 'item-title',
            render: (item) => `<code>${escape(item.schemaName)}</code>`,
          },
          { label: 'Display name', render: (item) => escape(item.displayName || '') },
          { label: 'Default', render: (item) => escape(item.secret ? '—' : valueCell(item.defaultValue)) },
          {
            label: 'Current value',
            render: (item) => {
              const secret = item.reference ? 'Key Vault reference' : 'Secret';
              const current = escape(item.secret ? secret : valueCell(item.value));
              const override = item.overridden ? ` ${badge('Local override', 'amber')}` : '';
              return `${current}${override}`;
            },
          },
          { label: 'Effective', render: (item) => escape(item.secret ? '—' : valueCell(item.effectiveValue)) },
          {
            label: 'Actions',
            className: 'actions',
            render: (item) => {
              const resetLabel = item.overridden ? 'Reset local value' : 'Remove current value';
              const removeAttr = item.overridden ? '' : ' data-remove-imported-value';
              const resetButton =
                item.overridden || item.valueId
                  ? `<button class="button small quiet" data-reset-variable="${escape(item.schemaName)}"${removeAttr}>${resetLabel}</button>`
                  : '';
              if (!variables.valuesMapped || !item.schemaName) return '';
              const label = item.secret ? 'Edit reference' : 'Edit value';
              return `<button class="button small" data-edit="environment-variable" data-id="${escape(item.schemaName)}">${label}</button>${resetButton}`;
            },
          },
        ],
      })
    : noDefinitions;
  return `<section class="panel section-gap" data-panel="variables"><div class="panel-heading"><h2>Environment variables</h2>${variablesBadge}</div>${panelHelp('environment.variables')}${legend('environment.variables', 'Secret variables')}<p class="note">Edit local overrides here. Resetting an override restores the Solution value or the definition default.</p>${readOnly}${table}</section>`;
}

function environment() {
  const env = environmentResult;
  const project = state.status?.project;
  const portal = powerPages();
  const live = env?.live || state.status?.live || {};
  const profileNames = env?.profileSelection?.profiles?.map(({ id }) => id) ?? env?.deploymentProfiles ?? [];
  return (
    heading(
      'Reference environments, environment variables, deployment profile and reference enrichment for this workspace.',
      '<button class="button" data-action="reload-environment">Refresh environment</button>',
    ) +
    (environmentError ? kit.notice(environmentError, 'bad') : '') +
    (!env && !environmentError ? '<p role="status" class="muted">Loading environment…</p>' : '') +
    `<div class="${portal ? 'grid-two' : 'section-gap'}">` +
    (portal ? referenceEnvironmentsPanel(project, live) : '') +
    `<section class="panel" data-panel="profile"><div class="panel-heading"><h2>Deployment profile</h2>${badge(env?.profileSelection?.profile || env?.deploymentProfile || 'None applied')}</div>${panelHelp('environment.profile')}<div class="detail-list"><div class="row"><span class="row-title">Profile field changes</span><span class="row-detail">${escape(env?.profileChanges ?? 0)}</span></div><div class="row"><span class="row-title">Available profiles</span><span class="row-detail">${escape(profileNames.join(', ') || 'None')}</span></div></div>${observedRestartNotice(env?.profileSelection)}${deploymentProfileControls(env?.profileSelection)}<p class="note">Profiles apply locally and do not identify the deployed commit.</p></section></div>` +
    correctionsPanel(env?.corrections) +
    environmentVariablesPanel(env?.environmentVariables) +
    // Reference reads and enrichment exist on the Power Pages host only.
    (!portal
      ? ''
      : disclosure('reference-enrichment', 'Reference enrichment (reads the selected reference)', () => {
          const enrichmentPanel = enrichmentReport
            ? `<details class="section-gap" open><summary class="muted">Enrichment report</summary><pre class="json-view" id="enrichment-report">${escape(json(enrichmentReport))}</pre></details>`
            : '';
          const importsPanel = (env?.referenceImports || []).length
            ? lazyJson(`${env.referenceImports.length} recorded reference imports`, env.referenceImports)
            : '';
          return String.raw`<section><div class="panel-heading"><h2>Reference enrichment</h2>${badge('Reads the selected reference', 'amber')}</div>${panelHelp('environment.enrichment', 'reference enrichment')}<form id="enrichment-form" class="form-grid"><div><label for="enrichment-plan">Enrichment plan (JSON array)</label><textarea id="enrichment-plan" class="code-editor" rows="8" spellcheck="false" placeholder='[{"entity":"account","fetchXml":"<fetch><entity name=\"account\"><attribute name=\"name\"/></entity></fetch>","pageSize":100,"maxPages":1}]'></textarea>${kit.fieldHelp('enrichment-plan', 'A JSON array of { entity, fetchXml, pageSize?, maxPages?, mode? } reads; Validate checks it without reading the reference.')}</div><div><label for="enrichment-file">Load plan file</label><input id="enrichment-file" type="file" accept="application/json,.json"></div><div class="toolbar"><button class="button" type="submit" value="validate">Validate plan</button><button class="button primary" type="submit" value="run" ${live.connected ? '' : 'disabled'}>Run plan</button></div></form>${enrichmentPanel}${importsPanel}</section>`;
        })) +
    ((project &&
      `<section class="panel section-gap" data-panel="project"><div class="panel-heading"><h2>Project</h2>${badge(project.configFile ? 'Project file' : 'No project file')}</div>${panelHelp('environment.project')}<div class="detail-list"><div class="row"><span class="row-title">Configuration</span><span class="row-detail source-path">${escape(project.configFile || 'Started from a portal source without --project')}</span></div><div class="row"><span class="row-title">Portals</span><span class="row-detail source-path">${escape((project.portals || []).map((item) => (typeof item === 'string' ? item : item.id || item.sourceDir || '')).join(', '))}</span></div><div class="row"><span class="row-title">Solutions</span><span class="row-detail source-path">${escape((project.solutions || []).map((item) => (typeof item === 'string' ? item : item.id || item.root || '')).join(', ') || 'None')}</span></div><div class="row"><span class="row-title">Data packs in the project file${kit.info({ label: 'About data packs in the project file', text: 'Packs listed in the Mirage project file. Packs registered in the catalogue site show under Data packs.' })}</span><span class="row-detail">${escape((project.dataPacks || []).map((item) => (typeof item === 'string' ? item : item.id || item.module || '')).join(', ') || 'None')}</span></div></div>${lazyJson('Full project configuration', project)}</section>`) ||
      '')
  );
}

function runtimeSignInText(signIn) {
  if (!signIn?.path) return null;
  let source = 'platform default';
  if (signIn.source === 'site-setting') source = 'exported LoginPath setting';
  else if (signIn.source === 'observed') source = 'observed';
  return `${signIn.path} (${source})`;
}

function runtimeStartupText(timings) {
  if (!Number.isFinite(timings.startupMs)) return null;
  const solutions = Number.isFinite(timings.solutionsMs) ? ` (Solutions ${timings.solutionsMs} ms)` : '';
  return `${timings.startupMs} ms${solutions}`;
}

// The values per deployment profile. After a switch the profile of the start stays in force until a restart.
function observedProfilesRow(report) {
  if (!report) return '';
  const waiting = report.restartRequired?.length
    ? `. Restart Mirage to apply those of the selected profile: ${report.restartRequired.join(', ')}`
    : '';
  return `<div class="row" data-observed-profiles><span class="row-title">Observed settings per deployment profile</span><span class="row-detail source-path">${escape(observedProfilesText(report) + waiting)}</span></div>`;
}
/** The notice of the profile panel when the selected profile has observed settings that the running host did not read. */
function observedRestartNotice(selection) {
  const reason = selection?.observed?.restartReason;
  return reason ? kit.notice(reason, 'warn') : '';
}

function runtimeState() {
  const status = state.status || {};
  if (!powerPages())
    return (
      heading('The active organization, imported Solutions and administration capabilities.') +
      simulationPanel() +
      `<section class="panel section-gap"><div class="detail-list"><div class="row"><span class="row-title">Runtime revision</span><span>${escape(status.revision ?? 'Not reported')}</span></div><div class="row"><span class="row-title">Solution roots</span><span class="source-path">${escape((status.solutionRoots ?? []).join(', ') || 'None')}</span></div></div>${lazyJson('Inspect runtime status', status)}<p class="note">Change the runtime surface, imports and persistence level in Project setup, then restart. State import/reset and portal rendering controls are unavailable in this profile.</p><a class="button" href="/_setup/">Project setup</a></section>`
    );
  // status.bootstrap reports what the runtime loaded: Solution roots, layers in load order, timings.
  const bootstrap = status.bootstrap || {};
  const roots =
    Array.isArray(bootstrap.solutionRoots) && bootstrap.solutionRoots.length
      ? bootstrap.solutionRoots
      : status.solutionMetadata?.roots || status.solutionMetadata?.sources || [];
  const layers = Array.isArray(bootstrap.layers) ? bootstrap.layers : [];
  const timings = bootstrap.timings || {};
  const lastReload = timings.lastReload;
  // The local sign-in page and the platform behaviour recorded for this site.
  const signIn = bootstrap.signInPath;
  const signInText = runtimeSignInText(signIn);
  const observed = bootstrap.observed && typeof bootstrap.observed === 'object' ? bootstrap.observed : null;
  const observedLine = observed ? observedText(observed) : 'None recorded';
  const profileRow = observedProfilesRow(bootstrap.observedProfiles);
  const row = (title, value) =>
    `<div class="row"><span class="row-title">${escape(title)}</span><span class="row-detail source-path">${escape(value ?? 'Not reported')}</span></div>`;
  const layerLabel = (layer) => {
    const version = layer.version ? ` ${layer.version}` : '';
    const type = layer.type ? ` (${layer.type})` : '';
    return `${layer.solution || layer.dir || 'Solution'}${version}${type}`;
  };
  const startupText = runtimeStartupText(timings);
  const reloadText = lastReload
    ? `${kit.clock(lastReload.at) || lastReload.at} · ${lastReload.durationMs} ms · ${lastReload.changedCount ?? 0} changed files`
    : 'None since start';
  return (
    heading('Fingerprints, reloads and portable copies of this local workspace state.') +
    simulationPanel() +
    workspacePanel() +
    disclosure(
      'runtime-fingerprints',
      `Fingerprints and bootstrap facts${status.implementationChanged ? ' · restart to load edited runtime code' : ''}`,
      () =>
        `<section><div class="panel-heading"><h2>Fingerprints</h2>${badge(status.implementationChanged ? 'Restart to load edited runtime code' : 'Runtime code current', status.implementationChanged ? 'amber' : 'green')}</div>${panelHelp('runtime.fingerprints')}<div class="detail-list">${row('Runtime revision', status.revision)}${row('Source fingerprint', status.sourceFingerprint)}${row('Loaded implementation', status.loadedImplementationFingerprint)}${row('Current implementation', status.implementationFingerprint)}${row('Source directory', status.sourceDir)}${row('Solution roots', roots.join(', ') || 'None')}${row('Solution layers', layers.map(layerLabel).join(' → ') || 'None')}${row('Environment variable definitions', String(bootstrap.environmentVariables ?? 0))}${row('Sign-in page', signInText)}${row('Platform facts', bootstrap.platformFacts ? platformFactsText(bootstrap.platformFacts) : null)}${row('Observed platform behaviour', observedLine)}${profileRow}${row('Startup', startupText)}${row('Last source reload', reloadText)}</div>${
          layers.length
            ? pagedTable('solution-layers', layers, {
                caption: 'Solution layers in load order',
                columns: [
                  { label: 'Solution', render: (layer) => escape(layer.solution || layer.dir || 'Solution') },
                  { label: 'Version', render: (layer) => escape(layer.version ?? '') },
                  { label: 'Type', render: (layer) => escape(layer.type ?? '') },
                ],
              })
            : ''
        }<p class="note">Evidence binds these fingerprints. A source save reloads the runtime and changes the source fingerprint; editing Mirage code requires a restart.</p></section>`,
    ) +
    `<section class="panel section-gap" data-panel="state"><div class="panel-heading"><h2>Workspace state</h2>${badge('Local only')}</div>${panelHelp('runtime.state', 'workspace state')}${actionList(
      [
        [
          '<button class="button" data-action="reload-sources">Reload sources</button>',
          'Reads your portal and Solution source files again, as saving a source file does.',
          'sources',
        ],
        [
          '<button class="button" data-action="export-state">Export state JSON</button>',
          'Downloads records, mappings, presets, rules and configuration as one JSON file. Nothing changes here.',
          'read',
        ],
        [
          '<button class="button" type="button" data-action="pick-state-file">Import state JSON</button><input id="state-import-file" type="file" accept="application/json,.json" hidden>',
          'Replaces the whole local state with the file (saved scenarios are kept) and reloads open portal pages.',
          'data',
        ],
        [
          '<button class="button danger" data-action="reset-workspace">Reset to imported defaults</button>',
          'Restores the records, configuration, identity and permissions imported at start.',
          'data',
        ],
      ],
    )}</section>`
  );
}

// ---- Dataverse API view: /_sim/api/dataverse status, registrations, users and the request ring buffer.
let dataverseResult,
  // The requests of the last 300 seconds by application and query; null while a runtime does not answer them.
  dataverseGroups = null,
  dataverseError = '',
  dataverseDisabled = false,
  // A created secret lives only in this page until dismissed; GET payloads never carry it.
  dataverseSecret = null,
  // The application whose edit row is open (its appId).
  dataverseEditing = null;
async function loadDataverse() {
  try {
    const [result, groups] = await Promise.all([
      request('/dataverse?summary=1'),
      request('/dataverse/requests/groups').catch(() => null),
    ]);
    dataverseGroups = Array.isArray(groups?.groups) ? groups : null;
    if (!result.requestCounts) {
      const recent = (await request('/dataverse/requests').catch(() => result)).requests ?? [];
      result.requestCounts = { retained: recent.length, failed: recent.filter((entry) => entry.status >= 400).length };
    }
    dataverseResult = result;
    dataverseError = '';
    dataverseDisabled = false;
  } catch (error) {
    dataverseResult = undefined;
    dataverseDisabled = error.details?.error?.code === 'DataverseDisabled';
    dataverseError = dataverseDisabled ? '' : error.message;
  }
}
const requestApplication = ({ appId, displayName }) =>
  appId
    ? `${escape(displayName ?? 'Unknown application')}<div class="row-detail"><code>${escape(appId)}</code></div>`
    : 'No application';
const requestShape = ({ method, path, query, operation, parts }) => {
  const lines = [
    ...(operation ? [escape(operation)] : []),
    ...(query ? [`<code>${escape(query)}</code>`] : []),
    ...(parts ?? []).map(({ request: part, count }) => `${count} × <code>${escape(part)}</code>`),
  ];
  const details = lines.map((line) => `<div class="row-detail">${line}</div>`).join('');
  return `<code>${escape(method + ' ' + path)}</code>${details}`;
};
// Which requests an application repeats, and what they use of the request limit of one user.
function requestGroups(result) {
  if (!result?.groups.length) return result ? '<p class="note">No requests in the last 5 minutes.</p>' : '';
  const share = ({ limitShare, busiestUserRequests }) =>
    limitShare === null
      ? 'No limit set'
      : `${(limitShare * 100).toFixed(1)} %<div class="row-detail">${busiestUserRequests} of ${result.requestLimit}</div>`;
  const numbers = [
    { label: 'Last 5 minutes', render: ({ count }) => String(count) },
    {
      label: 'Failed',
      render: ({ failed, failedItems }) =>
        String(failed) + (failedItems ? `<div class="row-detail">${failedItems} failed in batches</div>` : ''),
    },
    { label: 'Request limit used', render: share },
  ];
  const application = { label: 'Application', render: requestApplication };
  const partial = result.complete
    ? ''
    : kit.notice(
        'The log no longer holds every request of the last 5 minutes: the counts are too low. Raise dataverse.requestLogSize.',
        'amber',
      );
  return `${partial}<h3>By application</h3>${pagedTable('dv-request-applications', result.applications, {
    caption: 'Requests of the last 5 minutes by application',
    columns: [application, ...numbers],
  })}<h3>By application and query</h3>${pagedTable('dv-request-groups', result.groups, {
    caption: 'Requests of the last 5 minutes by application and query',
    columns: [application, { label: 'Request', render: requestShape }, ...numbers],
  })}`;
}
// The user and workflow whose single edit form is open.
let dataverseUserEditing = null,
  dataverseWorkflowEditing = null;
const ACCESS_MODES = {
  0: 'Read-Write',
  1: 'Administrative',
  2: 'Read',
  3: 'Support user',
  4: 'Non-interactive',
  5: 'Delegated admin',
};
/* NOSONAR: single-pass routine, splitting it would change shared state */ function dataverse() {
  const title = heading(
    'Local organization staff, simulated Entra application registrations, credentials and token authority. Staff sessions, application tokens and portal personas remain separate. Nothing here reaches a real environment.',
    '<button class="button" data-action="reload-dataverse">Refresh</button>',
  );
  if (dataverseDisabled)
    return (
      title +
      staffSessionPanel() +
      empty(
        'Organization HTTP API is disabled',
        'Staff sessions can still serve model-driven apps. Enable the HTTP API in Project setup and restart to connect integration clients.',
        '<a class="button" href="/_setup/#runtime-configuration">Configure API</a>',
      )
    );
  if (dataverseError) return title + `<div class="notice warning">${escape(dataverseError)}</div>`;
  const result = dataverseResult;
  if (!result) return title + '<p role="status" class="muted">Loading Dataverse API status…</p>';
  const roles = result.roles ?? [];
  const value = (text) => (text ? `<code>${escape(text)}</code>` : '—');
  const roleChoices = (prefix, selected) => {
    const filter = filterBox(`${prefix}-list`, roles.length, 'Filter security roles');
    const options = roles
      .map(
        (role) =>
          `<label class="checkbox-label"><input type="checkbox" id="${escape(prefix)}-${escape(role.roleid)}" data-dv-role="${escape(role.name)}" ${selected.includes(role.name) ? 'checked' : ''}> ${escape(role.name)}</label>`,
      )
      .join('');
    return `<div class="dv-roles" id="${escape(prefix)}-list">${filter}${options}</div>`;
  };
  const grantChoices = (prefix, selected) => {
    const options = (result.grantTypes ?? [])
      .map(
        (name) =>
          `<label class="checkbox-label"><input type="checkbox" id="${escape(prefix)}-${escape(name)}" data-dv-grant="${escape(name)}" ${selected.includes(name) ? 'checked' : ''}> ${escape(name)}</label>`,
      )
      .join('');
    return `<div class="dv-roles">${options}</div>`;
  };
  const grantHelp = (id) =>
    kit.fieldHelp(id, 'Grant types this application may redeem; see Grant types above for what each allows.');
  // Inline edit row under the application it changes; the same fields as registration, minus the secret.
  const editRow = (app) =>
    `<tr><td colspan="5"><form id="dv-app-edit-${escape(app.appId)}" class="form-grid" data-dv-edit-form="${escape(app.appId)}"><div><label for="dv-edit-name">Edit display name</label><input id="dv-edit-name" value="${escape(app.displayName)}" required></div><div><label>Allowed grants</label>${grantChoices('dv-edit-grant', app.allowedGrants ?? [])}${grantHelp('dv-edit-grant')}</div><div><label class="checkbox-label"><input id="dv-edit-public" type="checkbox" ${app.publicClient ? 'checked' : ''}> Public client (no secret)</label></div><div><label for="dv-edit-redirect">Redirect URIs (one per line)</label><textarea id="dv-edit-redirect" rows="3" spellcheck="false">${escape((app.redirectUris ?? []).join('\n'))}</textarea>${kit.fieldHelp('dv-edit-redirect', 'http(s) URLs the authorization code and device flows may return to.')}</div><div class="toolbar"><button class="button primary" type="submit">Save application</button><button class="button quiet" type="button" data-dv-cancel-edit>Cancel edit</button></div></form></td></tr>`;
  const appOptions = (result.applications ?? [])
    .map((app) => `<option value="${escape(app.appId)}">${escape(app.displayName)} (${escape(app.appId)})</option>`)
    .join('');
  const secretPanel = dataverseSecret
    ? `<section class="panel section-gap one-time-secret" aria-live="polite"><div class="panel-heading"><h2>${escape(dataverseSecret.label)}</h2>${badge('Shown once', 'amber')}</div>${panelHelp('dataverse.secret')}<div class="notice warning">Copy this secret now. It is stored hashed and is not shown again; later listings show only its first characters.</div><code id="dv-secret">${escape(dataverseSecret.secret)}</code><div class="toolbar"><button class="button small" type="button" data-copy-text="${escape(dataverseSecret.secret)}">Copy secret</button><button class="button small quiet" type="button" data-action="dismiss-dataverse-secret">Dismiss</button></div></section>`
    : '';
  const status = `<section class="panel"><div class="panel-heading"><h2>Status</h2>${badge(result.enabled === false ? 'HTTP API disabled · organization available' : 'Listening', result.enabled === false ? '' : 'green')}</div>${panelHelp('dataverse.status')}<div class="detail-list">${[
    ['HTTPS origin', result.tlsOrigin],
    ['Authority', result.authority],
    ['Tenant id', result.tenantId],
    ['Organization id', result.organizationId],
    ['Certificate file', result.certificateFile],
    ['Trust certificate file', result.trustCertificateFile],
    ['Certificate fingerprint', result.certificateFingerprint],
    ...(result.readWorkers
      ? [
          [
            'Read workers',
            `${result.readWorkers.ready} of ${result.readWorkers.workers} ready, ${Math.round(result.readWorkers.memoryBytes / 1024 / 1024)} MB`,
          ],
        ]
      : []),
  ]
    .map(
      ([label, text]) =>
        `<div class="row"><div class="row-title">${escape(label)}</div><div class="row-detail">${value(text)}</div></div>`,
    )
    .join('')}</div></section>`;
  // Clients connect to the origin; the Origin itself is listed here rather than in Status.
  const tdsEnabled = result.tdsPort !== null && result.tdsPort !== undefined;
  const customServiceClientPort = (() => {
    try {
      const url = new URL(result.origin);
      return url.protocol === 'http:' && Boolean(url.port) && url.port !== '80';
    } catch {
      return false;
    }
  })();
  const serviceClientPortNote = customServiceClientPort
    ? '<p class="notice" data-serviceclient-port>Microsoft.PowerPlatform.Dataverse.Client drops custom HTTP ports. <a href="/_setup/#runtime-configuration">Configure the organization API port as 80</a>, then restart Mirage before using these ServiceClient connection strings.</p>'
    : '';
  const connectionLines = () =>
    (result.applications ?? [])
      .map((app) => {
        const connection = `AuthType=ClientSecret;Url=${result.origin};ClientId=${app.appId};ClientSecret=<client secret>`;
        return `<div class="row-detail"><code>${escape(connection)}</code></div>`;
      })
      .join('') || '<p class="note">Register an application to get a connection string.</p>';
  const connect = disclosure(
    'dv-connect',
    `Connect${tdsEnabled ? ' · TDS (SQL) endpoint on' : ''}`,
    () =>
      `<section><div class="panel-heading"><h2>Connect</h2>${badge(tdsEnabled ? 'TDS (SQL) endpoint on' : 'TDS (SQL) endpoint off', tdsEnabled ? 'green' : '')}</div>${panelHelp('dataverse.connect')}<p class="note">Addresses for clients and tools. Each application signs in with its own client secret, which is shown only once when it is created, so the connection strings keep a placeholder.</p><div class="detail-list">${[
        ['Org URL', result.origin],
        ['Token endpoint', result.authority ? `${result.authority}/oauth2/v2.0/token` : null],
        ['Scope', result.origin ? `${result.origin}/.default` : null],
        ['TDS endpoint (SQL queries)', tdsEnabled ? `127.0.0.1,${result.tdsPort}` : null],
      ]
        .map(
          ([label, text]) =>
            `<div class="row"><div class="row-title">${escape(label)}</div><div class="row-detail">${value(text)}</div></div>`,
        )
        .join(
          '',
        )}</div><h3>ServiceClient connection strings</h3>${serviceClientPortNote}${connectionLines()}</section>`,
  );
  const applicationsBadge = badge(`${(result.applications ?? []).length} registered`);
  const applications = `<section class="panel section-gap"><div class="panel-heading"><h2>Applications</h2>${applicationsBadge}</div>${panelHelp('dataverse.applications')}${legend('dataverse.applications', 'Grant types')}${pagedTable(
    'dv-applications',
    result.applications ?? [],
    {
      caption: 'Applications',
      emptyText: 'No application registered yet.',
      rowAttrs: (app) => ({ id: `dv-app-row-${app.appId}`, 'data-operation-scope': true }),
      // The edit form of an application opens as the row under it.
      afterRow: (app) => (dataverseEditing === app.appId ? editRow(app) : ''),
      columns: [
        {
          label: 'Application',
          sortKey: 'displayName',
          className: 'item-title',
          render: (app) => {
            const userLine = app.systemuserid ? `<div class="row-detail">User ${escape(app.systemuserid)}</div>` : '';
            const redirects = (app.redirectUris ?? [])
              .map((uri) => `<div class="row-detail">Redirect <code>${escape(uri)}</code></div>`)
              .join('');
            return `${escape(app.displayName)}<div class="row-detail"><code>${escape(app.appId)}</code></div>${userLine}${redirects}`;
          },
        },
        {
          label: 'Secrets',
          sortKey: 'secrets',
          sortValue: (app) => (app.secrets ?? []).length,
          render: (app) =>
            (app.secrets ?? [])
              .map(
                (secret) =>
                  `<div class="row-detail"><code>${escape(secret.hint)}…</code> expires ${escape(String(secret.expiresOn ?? '').slice(0, 10))} <button class="button small quiet" type="button" data-dv-delete-secret="${escape(secret.id)}" data-dv-app="${escape(app.appId)}">Remove</button></div>`,
              )
              .join('') || 'None',
        },
        {
          label: 'Certificates',
          sortKey: 'certificates',
          sortValue: (app) => (app.certificates ?? []).length,
          render: (app) =>
            (app.certificates ?? [])
              .map(
                (certificate) =>
                  `<div class="row-detail"><code>SHA-1 ${escape(certificate.thumbprint)}</code> <button class="button small quiet" type="button" data-dv-remove-cert="${escape(certificate.thumbprint)}" data-dv-app="${escape(app.appId)}" aria-label="Remove certificate ${escape(certificate.thumbprint)}">Remove</button></div><div class="row-detail"><code>SHA-256 ${escape(certificate.thumbprint256)}</code></div>`,
              )
              .join('') || 'None',
        },
        {
          label: 'Grants',
          sortKey: 'allowedGrants',
          sortValue: (app) => (app.allowedGrants ?? []).join(', '),
          render: (app) => {
            const grants = escape((app.allowedGrants ?? []).join(', '));
            const publicBadge = app.publicClient ? ` ${badge('Public client')}` : '';
            return `${grants}${publicBadge}`;
          },
        },
        {
          label: 'Actions',
          className: 'actions',
          render: (app) =>
            `<button class="button small quiet" type="button" data-dv-edit-app="${escape(app.appId)}" data-row-open>Edit</button><button class="button small" type="button" data-dv-add-secret="${escape(app.appId)}">Add secret</button><button class="button small quiet" type="button" data-dv-remove-app="${escape(app.appId)}" data-dv-name="${escape(app.displayName)}">Remove</button>`,
        },
      ],
    },
  )}</section>`;
  const allUsers = result.users ?? [];
  const editingUser = allUsers.find((user) => user.systemuserid === dataverseUserEditing);
  let userEditor = '';
  if (editingUser) {
    const rolesFieldId = `dv-roles-${editingUser.systemuserid}`;
    const passwordFieldId = `dv-password-input-${editingUser.systemuserid}`;
    const clearButton = editingUser.passwordSet
      ? `<button class="button small quiet" type="button" data-dv-clear-password="${escape(editingUser.systemuserid)}" data-dv-name="${escape(editingUser.fullname)}">Clear password</button>`
      : '';
    userEditor = `<section class="panel section-gap" id="dv-user-editor-${escape(editingUser.systemuserid)}" data-dv-user-editor="${escape(editingUser.systemuserid)}" data-operation-scope="dv-user-${escape(editingUser.systemuserid)}"><div class="panel-heading"><h3>Edit ${escape(editingUser.fullname)}</h3><button class="button small quiet" type="button" data-dv-close-user>Close</button></div><form id="dv-roles-${escape(editingUser.systemuserid)}" class="form-grid" data-dv-user="${escape(editingUser.systemuserid)}"><div><label>Security roles</label>${roleChoices(rolesFieldId, editingUser.roles ?? [])}${kit.fieldHelp(rolesFieldId, "Roles decide what this user's tokens can read or change through the API.")}</div><div><button class="button small" type="submit">Save roles</button></div></form><form id="dv-password-${escape(editingUser.systemuserid)}" class="dv-password form-grid" data-dv-password="${escape(editingUser.systemuserid)}"><div><label for="dv-password-input-${escape(editingUser.systemuserid)}">New password for ${escape(editingUser.fullname)}</label><input id="dv-password-input-${escape(editingUser.systemuserid)}" type="password" autocomplete="new-password" minlength="8" maxlength="256" required aria-describedby="dv-password-input-${escape(editingUser.systemuserid)}-help">${kit.fieldHelp(passwordFieldId, '8 to 256 characters for the password (ROPC) grant; stored hashed and never shown.')}</div><div class="toolbar"><button class="button small" type="submit">${editingUser.passwordSet ? 'Replace password' : 'Set password'}</button>${clearButton}</div></form></section>`;
  }
  const usersBadge = badge(`${allUsers.length} users`);
  const users = disclosure(
    'dv-users',
    `Users (${allUsers.length})`,
    () =>
      `<section><div class="panel-heading"><h2>Users</h2>${usersBadge}</div>${panelHelp('dataverse.users')}${legend('dataverse.users', 'Access modes')}<p class="note">Security roles decide what a token holder can read or change through this API. They never apply to the portal.</p>${pagedTable(
        'dv-users',
        allUsers,
        {
          caption: 'Users',
          emptyText: 'No users.',
          rowAttrs: (user) => ({
            id: `dv-user-row-${user.systemuserid}`,
            'data-operation-scope': `dv-user-${user.systemuserid}`,
          }),
          columns: [
            {
              label: 'User',
              sortKey: 'fullname',
              className: 'item-title',
              render: (user) => {
                const detail = user.domainname || (user.applicationid ? `Application ${user.applicationid}` : '');
                return `${escape(user.fullname)}<div class="row-detail">${escape(detail)}</div><div class="row-detail"><code>${escape(user.systemuserid)}</code></div>`;
              },
            },
            {
              label: 'Access mode',
              sortKey: 'accessmode',
              sortValue: (user) => ACCESS_MODES[user.accessmode] ?? String(user.accessmode),
              render: (user) => escape(ACCESS_MODES[user.accessmode] ?? String(user.accessmode)),
            },
            {
              label: 'State',
              sortKey: 'isdisabled',
              sortValue: (user) => (user.isdisabled ? 'Disabled' : 'Enabled'),
              render: (user) => {
                const stateBadge = badge(user.isdisabled ? 'Disabled' : 'Enabled', user.isdisabled ? 'red' : 'green');
                const passwordBadge = user.passwordSet ? ` ${badge('Password set')}` : '';
                return `${stateBadge}${passwordBadge}`;
              },
            },
            {
              label: 'Roles',
              sortKey: 'roles',
              sortValue: (user) => (user.roles ?? []).join(', '),
              render: (user) => escape((user.roles ?? []).join(', ') || 'No roles'),
            },
            {
              label: 'Actions',
              className: 'actions',
              render: (user) =>
                `<button class="button small quiet" type="button" data-dv-edit-user="${escape(user.systemuserid)}" data-row-open aria-label="Edit ${escape(user.fullname)}">Edit</button><button class="button small" type="button" data-dv-toggle-user="${escape(user.systemuserid)}" data-dv-disabled="${user.isdisabled ? 'false' : 'true'}">${user.isdisabled ? 'Enable' : 'Disable'}</button>`,
            },
          ],
        },
      )}${userEditor}</section>`,
  );
  const register = disclosure(
    'dv-register',
    'Register an application',
    () =>
      `<section>${panelHelp('dataverse.register')}<form id="dv-app-form" class="form-grid"><div><label for="dv-app-name">Display name</label><input id="dv-app-name" required>${kit.fieldHelp('dv-app-name', "Shown in sign-in pages and as the application user's name.")}</div><div><label for="dv-app-id">Application id (optional GUID)</label><input id="dv-app-id" placeholder="Generated when empty">${kit.fieldHelp('dv-app-id', 'The client id clients send; a new GUID is generated when empty.')}</div><div><label>Roles for the application user</label>${roleChoices('dv-app-role', ['System Administrator'])}</div><div><label>Allowed grants</label>${grantChoices('dv-app-grant', ['client_credentials'])}${grantHelp('dv-app-grant')}</div><div><label class="checkbox-label"><input id="dv-app-public" type="checkbox"> Public client (no secret)</label><p class="note field-help">A public client gets no secret; it signs in with a grant such as authorization_code and a redirect URI.</p></div><div><label for="dv-app-redirect">Redirect URIs (one per line)</label><textarea id="dv-app-redirect" rows="3" spellcheck="false" placeholder="https://client.example.test/callback"></textarea>${kit.fieldHelp('dv-app-redirect', 'http(s) URLs the authorization code and device flows may return to.')}</div><div><button class="button primary" type="submit">Register application</button></div></form></section>`,
  );
  const createUser = disclosure(
    'dv-create-user',
    'Create an interactive user',
    () =>
      `<section>${panelHelp('dataverse.users')}<form id="dv-user-form" class="form-grid"><div><label for="dv-user-name">Full name</label><input id="dv-user-name" required>${kit.fieldHelp('dv-user-name', 'The systemuser full name shown in model-driven apps and sign-in pickers.')}</div><div><label for="dv-user-domain">Sign-in name (domainname)</label><input id="dv-user-domain" placeholder="maker@example.test" required>${kit.fieldHelp('dv-user-domain', 'The user principal name used to sign in locally.')}</div><div><label for="dv-user-object">Entra object id (optional GUID)</label><input id="dv-user-object" placeholder="Generated when empty">${kit.fieldHelp('dv-user-object', "The oid claim of this user's tokens; generated when empty.")}</div><div><label for="dv-user-password">Password for ROPC sign-in (optional, 8 to 256 characters)</label><input id="dv-user-password" type="password" autocomplete="new-password" minlength="8" maxlength="256"><p class="note field-help">Stored hashed and never shown. Leave empty to refuse the password grant for this user.</p></div><div><label>Roles</label>${roleChoices('dv-user-role', ['Basic User'])}</div><div><button class="button primary" type="submit">Create user</button></div></form></section>`,
  );
  const certificate = disclosure(
    'dv-certificate',
    'Add a certificate',
    () =>
      `<section>${panelHelp('dataverse.certificates')}<form id="dv-cert-form" class="form-grid"><div><label for="dv-cert-app">Application</label><select id="dv-cert-app" required ${appOptions ? '' : 'disabled'}>${appOptions || "<option value=''>Register an application first</option>"}</select>${kit.fieldHelp('dv-cert-app', 'The application that signs client assertions with the matching private key.')}</div><div><label for="dv-cert-pem">Certificate or public key (PEM)</label><textarea id="dv-cert-pem" class="code-editor" rows="6" spellcheck="false" placeholder="-----BEGIN CERTIFICATE-----" required></textarea><p class="note field-help">Paste the certificate (recommended, its SHA-1 and SHA-256 fingerprints become the x5t and x5t#S256 thumbprints MSAL sends) or a bare public key. Only public material is stored; the client signs its assertion with the matching private key.</p></div><div><button class="button" type="submit" ${appOptions ? '' : 'disabled'}>Add certificate</button></div></form></section>`,
  );
  const federatedRows = (result.applications ?? []).flatMap((app) =>
    (app.federatedCredentials ?? []).map((credential) => ({ app, credential })),
  );
  const federatedBadge = badge(`${federatedRows.length} trusted`);
  const federated = disclosure(
    'dv-federated',
    `Federated credentials (${federatedRows.length})`,
    () =>
      `<section><div class="panel-heading"><h2>Federated credentials</h2>${federatedBadge}</div>${panelHelp('dataverse.federated')}<p class="note">Workload identity federation: tokens from an external issuer sign in as the application. Only the issuer's public keys are stored.</p>${pagedTable(
        'dv-federated',
        federatedRows,
        {
          caption: 'Federated credentials',
          emptyText: 'No federated credential yet.',
          rowAttrs: ({ app, credential }) => ({
            id: `dv-federated-row-${app.appId}-${encodeURIComponent(credential.issuer)}-${encodeURIComponent(credential.subject)}`,
            'data-operation-scope': true,
          }),
          columns: [
            {
              label: 'Application',
              sortKey: 'application',
              sortValue: ({ app }) => app.displayName,
              className: 'item-title',
              render: ({ app }) => escape(app.displayName),
            },
            {
              label: 'Issuer',
              sortKey: 'issuer',
              sortValue: ({ credential }) => credential.issuer,
              render: ({ credential }) => `<code>${escape(credential.issuer)}</code>`,
            },
            {
              label: 'Subject',
              sortKey: 'subject',
              sortValue: ({ credential }) => credential.subject,
              render: ({ credential }) => `<code>${escape(credential.subject)}</code>`,
            },
            {
              label: 'Audience',
              sortKey: 'audiences',
              sortValue: ({ credential }) => (credential.audiences ?? []).join(', '),
              render: ({ credential }) => escape((credential.audiences ?? []).join(', ')),
            },
            {
              label: 'Actions',
              className: 'actions',
              render: ({ app, credential }) =>
                `<button class="button small quiet" type="button" data-dv-remove-federated data-dv-app="${escape(app.appId)}" data-dv-issuer="${escape(credential.issuer)}" data-dv-subject="${escape(credential.subject)}">Remove</button>`,
            },
          ],
        },
      )}<form id="dv-federated-form" class="form-grid section-gap"><div><label for="dv-fed-app">Application</label><select id="dv-fed-app" required ${appOptions ? '' : 'disabled'}>${appOptions || "<option value=''>Register an application first</option>"}</select></div><div><label for="dv-fed-issuer">Issuer (https URL)</label><input id="dv-fed-issuer" type="url" placeholder="https://issuer.example.test/tenant" required>${kit.fieldHelp('dv-fed-issuer', 'The iss claim of the external tokens.')}</div><div><label for="dv-fed-subject">Subject</label><input id="dv-fed-subject" placeholder="repo:example/app:ref:refs/heads/main" required>${kit.fieldHelp('dv-fed-subject', 'The sub claim that must match exactly.')}</div><div><label for="dv-fed-audience">Audience</label><input id="dv-fed-audience" value="api://AzureADTokenExchange" required>${kit.fieldHelp('dv-fed-audience', 'The aud claim the external token carries.')}</div><div><label for="dv-fed-jwks">Issuer JWKS (public keys, JSON)</label><textarea id="dv-fed-jwks" class="code-editor" rows="5" spellcheck="false" placeholder='{"keys":[]}' required></textarea><p class="note field-help">The issuer's public JSON Web Key Set. A key with a private part is refused.</p></div><div><button class="button" type="submit" ${appOptions ? '' : 'disabled'}>Add federated credential</button></div></form></section>`,
  );
  // Managed identity endpoint summary: mode and endpoint only; the identity header is never rendered.
  const summary = result.managedIdentity ?? {};
  const identitySummary = summary.enabled
    ? kit.kv([
        ['Mode', escape(summary.mode ?? 'appservice')],
        ['Endpoint', summary.endpoint ? `<code>${escape(summary.endpoint)}</code>` : 'Not reported'],
        ['Identity header', 'Configured for the managed identity endpoint; its value is not displayed here.'],
      ])
    : kit.notice(
        'The managed identity endpoint is off for this runtime. Configure managedIdentity in the mirage settings and restart to serve it.',
        'neutral',
      );
  const identityRows = result.managedIdentities ?? [];
  const identityBadge = badge(`${identityRows.length} identities`);
  const identities = disclosure(
    'dv-managed-identities',
    `Managed identities (${identityRows.length})`,
    () =>
      `<section><div class="panel-heading"><h2>Managed identities</h2>${identityBadge}</div>${panelHelp('dataverse.managed-identities')}${identitySummary}<p class="note">Azure-hosted identities that obtain tokens from this simulator's managed identity endpoints. Each becomes an application user; identities from the settings are removed there.</p>${pagedTable(
        'dv-managed-identities',
        identityRows,
        {
          caption: 'Managed identities',
          emptyText: 'No managed identity yet.',
          columns: [
            {
              label: 'Identity',
              className: 'item-title',
              render: (identity) =>
                `${escape(identity.displayName)}<div class="row-detail"><code>${escape(identity.clientId)}</code></div>`,
            },
            { label: 'Principal id', render: (identity) => `<code>${escape(identity.principalId ?? '')}</code>` },
            { label: 'Roles', render: (identity) => escape((identity.roles ?? []).join(', ')) },
            {
              label: 'Source',
              render: (identity) =>
                identity.source === 'settings' ? badge('From settings') : badge('Added here', 'green'),
            },
            {
              label: 'Actions',
              className: 'actions',
              render: (identity) =>
                identity.source === 'settings'
                  ? ''
                  : `<button class="button small quiet" type="button" data-dv-remove-identity="${escape(identity.clientId)}" data-dv-name="${escape(identity.displayName)}">Remove</button>`,
            },
          ],
        },
      )}<form id="dv-identity-form" class="form-grid section-gap"><div><label for="dv-identity-name">Identity name</label><input id="dv-identity-name" required>${kit.fieldHelp('dv-identity-name', 'The display name of the identity and its application user.')}</div><div><label for="dv-identity-client">Client id (optional GUID)</label><input id="dv-identity-client" placeholder="Generated when empty">${kit.fieldHelp('dv-identity-client', 'The client_id a workload sends to the endpoint; generated when empty.')}</div><div><label for="dv-identity-principal">Principal id (optional GUID)</label><input id="dv-identity-principal" placeholder="Generated when empty">${kit.fieldHelp('dv-identity-principal', 'The oid claim of the issued tokens; generated when empty.')}</div><div><label>Roles</label>${roleChoices('dv-identity-role', ['Basic User'])}</div><div><button class="button" type="submit">Add managed identity</button></div></form></section>`,
  );
  // The runtime keeps the newest requests (dataverse.requestLogSize); the requests themselves are read in Activity, one activity per request.
  const { retained, failed: failedRequests } = result.requestCounts;
  const keptBadge = badge(`${retained} retained`);
  const failedBadge = failedRequests ? badge(`${failedRequests} failed`, 'red') : '';
  const failedLink = failedRequests
    ? '<a class="button" href="#activity?host=dataverse-api&amp;result=error,denied">Failed requests →</a>'
    : '';
  const activityLinks = hasView('activity')
    ? `<div class="toolbar"><a class="button" href="#activity?host=dataverse-api">Activity of the Dataverse API →</a>${failedLink}</div>`
    : '';
  const requestSummary = retained ? '' : '<p>No requests have reached the Dataverse API yet.</p>';
  const requests = `<section class="panel section-gap" data-panel="dv-requests"><div class="panel-heading"><h2>Recent requests</h2>${keptBadge}${failedBadge}</div>${panelHelp('dataverse.requests')}${requestSummary}${activityLinks}${requestGroups(dataverseGroups)}</section>`;
  const reset = powerPages()
    ? `<section class="panel section-gap"><div class="panel-heading"><h2>Reset</h2>${badge('Local state change', 'amber')}</div>${panelHelp('dataverse.reset')}<p class="note">Rebuild the workspace from the imported sources, the startup preset and the datasets of the startup profile. Application registrations, users with their passwords and role assignments are kept; the other security tables are seeded again.</p><button class="button danger" data-action="reset-workspace">Reset to imported defaults</button></section>`
    : '';
  // Runtime settings the API reads per request, then the values only a restart can change.
  const env = result.environment ?? null;
  const restart = env?.restartRequired ?? {};
  const environment = env
    ? disclosure(
        'dv-environment',
        'Environment settings',
        () =>
          `<section><div class="panel-heading"><h2>Environment settings</h2>${badge('Applies now', 'green')}</div>${panelHelp('dataverse.environment')}<p class="note">Changes take effect on the next request, with no restart. Auditing and duplicate detection are organization settings; the others act on the Dataverse API.</p><form id="dv-environment-form" class="form-grid"><div><label class="checkbox-label"><input id="dv-env-auditing" type="checkbox" ${env.auditing ? 'checked' : ''}> Audit record changes</label><p class="note field-help">Records create, update and delete changes in the audit table.</p></div><div><label class="checkbox-label"><input id="dv-env-duplicates" type="checkbox" ${env.duplicateDetection ? 'checked' : ''}> Duplicate detection</label><p class="note field-help">Runs published duplicate detection rules on create and update.</p></div><div><label class="checkbox-label"><input id="dv-env-tds" type="checkbox" ${env.tdsEnabled ? 'checked' : ''}> Enable TDS endpoint</label><p class="note field-help">TDS is the SQL Server protocol that SQL tools use to query Dataverse tables. Off keeps the listener and the sign-in, but every query is refused.</p></div><div><label for="dv-env-plugin-timeout">Plug-in timeout (seconds)</label><input id="dv-env-plugin-timeout" type="number" min="1" max="3600" step="1" required value="${escape(String(env.pluginTimeoutSeconds))}">${kit.fieldHelp('dv-env-plugin-timeout', 'A plug-in step that runs longer fails with a timeout error.')}</div><div><label for="dv-env-requests">Requests per 300 seconds, per user</label><input id="dv-env-requests" type="number" min="1" step="1" value="${escape(env.requestsPer300s === null ? '' : String(env.requestsPer300s))}" placeholder="Off"><p class="note field-help">Empty turns the limit off. Over the limit, Web API requests answer 429.</p></div><div><label for="dv-env-execution">Execution time per 300 seconds, per user (milliseconds)</label><input id="dv-env-execution" type="number" min="1" step="1" value="${escape(env.executionMsPer300s === null ? '' : String(env.executionMsPer300s))}" placeholder="Off"><p class="note field-help">Empty turns the limit off. Over the combined time of a user's requests, Web API requests answer 429.</p></div><div><label for="dv-env-concurrent">Concurrent requests, per user</label><input id="dv-env-concurrent" type="number" min="1" step="1" value="${escape(env.concurrentRequests === null ? '' : String(env.concurrentRequests))}" placeholder="Off"><p class="note field-help">Empty turns the limit off. A request beside this many running ones answers 429.</p></div><div class="toolbar"><button class="button primary" type="submit">Save environment settings</button></div></form><h3>Restart required</h3><p class="note">Read when the Dataverse API starts. Change them in the mirage settings and restart.</p><div class="detail-list">${[
            ['Port (0 is ephemeral)', String(restart.port)],
            ['TLS', restart.tls ? 'On' : 'Off'],
            ['Tenant id', restart.tenantId],
            ['Organization id', restart.organizationId],
            ['Locale id', String(restart.localeId ?? '')],
            ['Base currency', restart.currencyCode],
          ]
            .map(
              ([label, text]) =>
                `<div class="row"><div class="row-title">${escape(label)}</div><div class="row-detail">${value(text)}</div></div>`,
            )
            .join('')}</div></section>`,
      )
    : '';
  const workflows = workflowsPanel(result.workflows ?? []);
  return (
    title +
    staffSessionPanel() +
    secretPanel +
    status +
    (result.enabled === false
      ? '<p class="notice">The organization core serves model-driven apps. Enable the HTTP API in <a href="/_setup/#runtime-configuration">Project setup</a> and restart for token-based integration clients.</p>'
      : connect) +
    applications +
    register +
    certificate +
    users +
    createUser +
    workflows +
    environment +
    federated +
    identities +
    requests +
    reset
  );
}
// Classic workflows: the run mode each one takes when it starts. XAML is never executed; the mock result is used by a mock run only.
const WORKFLOW_MODES = {
  handler: 'Pack handler, else placeholder',
  placeholder: 'Placeholder',
  mock: 'Mock result',
  disabled: 'Disabled',
};
function workflowsPanel(rows) {
  const triggerText = (row) =>
    [
      row.trigger.create ? 'create' : null,
      row.trigger.delete ? 'delete' : null,
      ...row.trigger.updateAttributes.map((name) => `update ${name}`),
    ]
      .filter(Boolean)
      .join(', ') || 'on demand only';
  const mockText = (row) =>
    JSON.stringify(
      row.override?.mode === 'mock'
        ? { status: row.override.status, message: row.override.message }
        : { status: 30, message: 'Simulator: mock workflow result.' },
      null,
      2,
    );
  const editing = rows.find((row) => row.workflowid === dataverseWorkflowEditing);
  const name = (row) => row.name ?? row.uniquename ?? row.workflowid;
  const editor = editing
    ? `<section class="panel section-gap" data-dv-workflow-editor="${escape(editing.workflowid)}"><div class="panel-heading"><h3>Run mode for ${escape(name(editing))}</h3><button class="button small quiet" type="button" data-dv-close-workflow>Close</button></div><form id="dv-workflow-${escape(editing.workflowid)}" class="form-grid" data-dv-workflow="${escape(editing.workflowid)}"><div><label for="dv-workflow-mode">Run mode for ${escape(name(editing))}</label><select id="dv-workflow-mode" aria-describedby="dv-workflow-mode-help">${Object.entries(
        WORKFLOW_MODES,
      )
        .map(
          ([mode, label]) =>
            `<option value="${mode}" ${(editing.override?.mode ?? 'handler') === mode ? 'selected' : ''}>${escape(label)}</option>`,
        )
        .join(
          '',
        )}</select>${kit.fieldHelp('dv-workflow-mode', 'Placeholder ends the job Canceled, a pack handler runs trusted code, mock returns the result below, disabled skips the workflow.')}</div><div><label for="dv-workflow-mock">Mock result as JSON for ${escape(name(editing))}</label><textarea id="dv-workflow-mock" class="code-editor" rows="3" spellcheck="false" aria-describedby="dv-workflow-mock-help">${escape(mockText(editing))}</textarea>${kit.fieldHelp('dv-workflow-mock', 'Used by mock runs only: { status, message }.')}</div><div><button class="button small" type="submit">Save run mode</button></div></form></section>`
    : '';
  const table = () =>
    pagedTable('dv-workflows', rows, {
      caption: 'Workflows',
      emptyText: 'No classic workflow in the Solution.',
      text: (row) => `${name(row)} ${row.primaryentity ?? ''} ${row.processMode ?? ''}`,
      columns: [
        {
          label: 'Workflow',
          sortKey: 'name',
          sortValue: name,
          className: 'item-title',
          render: (row) => `${escape(name(row))}<div class="row-detail"><code>${escape(row.workflowid)}</code></div>`,
        },
        {
          label: 'Table and timing',
          sortKey: 'primaryentity',
          render: (row) => {
            const modeBadge = badge(row.processMode);
            const activation = row.statecode === 1 ? '' : ` ${badge('Not activated', 'amber')}`;
            return `${escape(row.primaryentity ?? '')}<div class="row-detail">${modeBadge}${activation}</div>`;
          },
        },
        { label: 'Trigger', sortKey: 'trigger', sortValue: triggerText, render: (row) => escape(triggerText(row)) },
        {
          label: 'Run mode',
          sortKey: 'mode',
          sortValue: (row) => WORKFLOW_MODES[row.override?.mode ?? 'handler'],
          render: (row) => escape(WORKFLOW_MODES[row.override?.mode ?? 'handler']),
        },
        {
          label: 'Actions',
          className: 'actions',
          render: (row) =>
            `<button class="button small quiet" type="button" data-dv-edit-workflow="${escape(row.workflowid)}" data-row-open aria-label="Edit run mode for ${escape(name(row))}">Edit</button>`,
        },
      ],
    });
  const workflowBadge = badge(`${rows.length} classic`);
  return disclosure(
    'dv-workflows',
    `Workflows (${rows.length} classic)`,
    () =>
      `<section><div class="panel-heading"><h2>Workflows</h2>${workflowBadge}</div>${panelHelp('dataverse.workflows')}<p class="note">Classic workflows of the Solution. Their XAML is never executed: a placeholder ends a background job Canceled, a pack handler runs the trusted code, and a mock returns the result above. Only the run mode changes here; the triggers come from the workflow.</p>${table()}${editor}</section>`,
  );
}
const dvRoles = (form) => [...form.querySelectorAll('[data-dv-role]:checked')].map((input) => input.dataset.dvRole);
const dvGrants = (form) => [...form.querySelectorAll('[data-dv-grant]:checked')].map((input) => input.dataset.dvGrant);
const dvLines = (value) =>
  value
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
async function dataverseWrite(path, options, done) {
  const result = await request(path, options);
  await loadView();
  if (done) notify(done);
  return result;
}

function handleDataverseEdit(data) {
  if (data.action === 'reload-dataverse') return { handled: true, result: loadView() };
  if (data.action === 'dismiss-dataverse-secret') {
    dataverseSecret = null;
    render();
    return { handled: true };
  }
  if (data.dvEditApp !== undefined) {
    dataverseEditing = data.dvEditApp;
    render();
    return { handled: true };
  }
  if (data.dvCancelEdit !== undefined) {
    dataverseEditing = null;
    render();
    return { handled: true };
  }
  if (data.dvEditUser !== undefined || data.dvCloseUser !== undefined) {
    dataverseUserEditing = data.dvEditUser ?? null;
    render();
    return { handled: true };
  }
  if (data.dvEditWorkflow !== undefined || data.dvCloseWorkflow !== undefined) {
    dataverseWorkflowEditing = data.dvEditWorkflow ?? null;
    render();
    return { handled: true };
  }
  return { handled: false };
}

function hasDataverseMutation(data) {
  return !(
    data.dvAddSecret === undefined &&
    data.dvDeleteSecret === undefined &&
    data.dvToggleUser === undefined &&
    data.dvRemoveApp === undefined &&
    data.dvRemoveCert === undefined &&
    data.dvRemoveFederated === undefined &&
    data.dvRemoveIdentity === undefined &&
    data.dvClearPassword === undefined
  );
}

/* NOSONAR */ document.addEventListener('submit', async (event) => {
  const form = event.target;
  if (!String(form.id ?? '').startsWith('dv-')) return;
  event.preventDefault();
  const button = event.submitter;
  if (!setButtonPending(button, true)) return;
  try {
    switch (true) {
      case form.id === 'dv-app-form': {
        const created = await dataverseWrite('/dataverse/applications', {
          method: 'POST',
          body: JSON.stringify({
            displayName: $('#dv-app-name').value.trim(),
            ...($('#dv-app-id').value.trim() ? { appId: $('#dv-app-id').value.trim() } : {}),
            roles: dvRoles(form),
            allowedGrants: dvGrants(form),
            publicClient: $('#dv-app-public').checked,
            redirectUris: dvLines($('#dv-app-redirect').value),
          }),
        });
        dataverseSecret = { label: `Client secret for ${created.appId}`, secret: created.secret };
        drafts.delete(form.id);
        render();
        notify('Application registered. Copy the secret now.');
        break;
      }
      case form.id === 'dv-user-form': {
        const password = $('#dv-user-password').value;
        await dataverseWrite(
          '/dataverse/users',
          {
            method: 'POST',
            body: JSON.stringify({
              fullname: $('#dv-user-name').value.trim(),
              domainname: $('#dv-user-domain').value.trim(),
              ...($('#dv-user-object').value.trim() ? { objectId: $('#dv-user-object').value.trim() } : {}),
              roles: dvRoles(form),
              ...(password ? { password } : {}),
            }),
          },
          'User created.',
        );
        drafts.delete(form.id);
        render();
        break;
      }
      case form.id === 'dv-cert-form': {
        const pem = $('#dv-cert-pem').value;
        const payload = /-----BEGIN CERTIFICATE-----/.test(pem) ? { certificatePem: pem } : { publicKeyPem: pem };
        await dataverseWrite(
          `/dataverse/applications/${encodeURIComponent($('#dv-cert-app').value)}/certificates`,
          { method: 'POST', body: JSON.stringify(payload) },
          'Certificate added.',
        );
        drafts.delete(form.id);
        render();
        break;
      }
      case Boolean(form.dataset.dvEditForm): {
        const appId = form.dataset.dvEditForm;
        await dataverseWrite(
          `/dataverse/applications/${encodeURIComponent(appId)}`,
          {
            method: 'PATCH',
            body: JSON.stringify({
              displayName: $('#dv-edit-name').value.trim(),
              allowedGrants: dvGrants(form),
              publicClient: $('#dv-edit-public').checked,
              redirectUris: dvLines($('#dv-edit-redirect').value),
            }),
          },
          'Application saved.',
        );
        dataverseEditing = null;
        drafts.delete(form.id);
        render();
        break;
      }
      case form.id === 'dv-federated-form': {
        let jwks;
        try {
          jwks = JSON.parse($('#dv-fed-jwks').value);
        } catch {
          throw new Error('The issuer JWKS must be valid JSON.');
        }
        await dataverseWrite(
          `/dataverse/applications/${encodeURIComponent($('#dv-fed-app').value)}/federated-credentials`,
          {
            method: 'POST',
            body: JSON.stringify({
              issuer: $('#dv-fed-issuer').value.trim(),
              subject: $('#dv-fed-subject').value.trim(),
              audiences: [$('#dv-fed-audience').value.trim()],
              jwks,
            }),
          },
          'Federated credential added.',
        );
        drafts.delete(form.id);
        render();
        break;
      }
      case form.id === 'dv-identity-form': {
        const clientId = $('#dv-identity-client').value.trim();
        const principalId = $('#dv-identity-principal').value.trim();
        await dataverseWrite(
          '/dataverse/managed-identities',
          {
            method: 'POST',
            body: JSON.stringify({
              displayName: $('#dv-identity-name').value.trim(),
              ...(clientId ? { clientId } : {}),
              ...(principalId ? { principalId } : {}),
              roles: dvRoles(form),
            }),
          },
          'Managed identity added.',
        );
        drafts.delete(form.id);
        render();
        break;
      }
      case form.id === 'dv-environment-form': {
        // An empty field turns its limit off.
        const limit = (id) => {
          const value = $(id).value.trim();
          return value ? Number(value) : null;
        };
        await dataverseWrite(
          '/dataverse/environment',
          {
            method: 'PATCH',
            body: JSON.stringify({
              auditing: $('#dv-env-auditing').checked,
              duplicateDetection: $('#dv-env-duplicates').checked,
              tdsEnabled: $('#dv-env-tds').checked,
              pluginTimeoutSeconds: Number($('#dv-env-plugin-timeout').value),
              requestsPer300s: limit('#dv-env-requests'),
              executionMsPer300s: limit('#dv-env-execution'),
              concurrentRequests: limit('#dv-env-concurrent'),
            }),
          },
          'Environment settings saved.',
        );
        break;
      }
      case Boolean(form.dataset.dvPassword): {
        const password = form.querySelector('input[type=password]').value;
        await dataverseWrite(
          `/dataverse/users/${encodeURIComponent(form.dataset.dvPassword)}`,
          { method: 'PATCH', body: JSON.stringify({ password }) },
          'Password set.',
        );
        break;
      }
      case Boolean(form.dataset.dvUser): {
        await dataverseWrite(
          `/dataverse/users/${encodeURIComponent(form.dataset.dvUser)}`,
          { method: 'PATCH', body: JSON.stringify({ roles: dvRoles(form) }) },
          'Roles saved.',
        );
        drafts.delete(form.id);
        render();
        break;
      }
      case Boolean(form.dataset.dvWorkflow): {
        const mode = form.querySelector('select').value;
        let mock;
        if (mode === 'mock') {
          try {
            mock = parseJson(form.querySelector('textarea').value);
          } catch {
            throw new Error('The mock result must be valid JSON.');
          }
        }
        await dataverseWrite(
          `/dataverse/workflows/${encodeURIComponent(form.dataset.dvWorkflow)}`,
          { method: 'PATCH', body: stringifyJson({ mode, ...(mock ? { mock } : {}) }) },
          'Run mode saved.',
        );
        break;
      }
    }
  } catch (error) {
    setButtonPending(button, false, true);
    notify(error.message, true);
  } finally {
    if (button) setButtonPending(button, false);
  }
});
document.addEventListener('click', async (event) => {
  const target = event.target.closest('button');
  if (!target) return;
  const data = target.dataset;
  const edit = handleDataverseEdit(data);
  if (edit.handled) return edit.result;
  if (!hasDataverseMutation(data)) return;
  if (data.dvRemoveApp !== undefined)
    return askConfirmation(
      'Remove application?',
      `Remove ${data.dvName} and its application user. Tokens already issued stop working.`,
      async () => {
        await dataverseWrite(
          `/dataverse/applications/${encodeURIComponent(data.dvRemoveApp)}`,
          { method: 'DELETE' },
          'Application removed.',
        );
      },
      'Remove application',
    );
  if (data.dvRemoveIdentity !== undefined)
    return askConfirmation(
      'Remove managed identity?',
      `Remove ${data.dvName} and its application user.`,
      async () => {
        await dataverseWrite(
          `/dataverse/managed-identities/${encodeURIComponent(data.dvRemoveIdentity)}`,
          { method: 'DELETE' },
          'Managed identity removed.',
        );
      },
      'Remove managed identity',
    );
  if (!setButtonPending(target, true)) return;
  try {
    if (data.dvAddSecret !== undefined) {
      const created = await dataverseWrite(`/dataverse/applications/${encodeURIComponent(data.dvAddSecret)}/secrets`, {
        method: 'POST',
        body: '{}',
      });
      dataverseSecret = { label: `New client secret for ${data.dvAddSecret}`, secret: created.secret };
      render();
      notify('Secret added. Copy it now.');
    } else if (data.dvDeleteSecret !== undefined)
      await dataverseWrite(
        `/dataverse/applications/${encodeURIComponent(data.dvApp)}/secrets/${encodeURIComponent(data.dvDeleteSecret)}`,
        { method: 'DELETE' },
        'Secret removed.',
      );
    else if (data.dvToggleUser !== undefined)
      await dataverseWrite(
        `/dataverse/users/${encodeURIComponent(data.dvToggleUser)}`,
        { method: 'PATCH', body: JSON.stringify({ isdisabled: data.dvDisabled === 'true' }) },
        data.dvDisabled === 'true' ? 'User disabled.' : 'User enabled.',
      );
    else if (data.dvClearPassword !== undefined)
      await dataverseWrite(
        `/dataverse/users/${encodeURIComponent(data.dvClearPassword)}`,
        { method: 'PATCH', body: JSON.stringify({ password: null }) },
        'Password cleared.',
      );
    else if (data.dvRemoveCert !== undefined)
      await dataverseWrite(
        `/dataverse/applications/${encodeURIComponent(data.dvApp)}/certificates/${encodeURIComponent(data.dvRemoveCert)}`,
        { method: 'DELETE' },
        'Certificate removed.',
      );
    else if (data.dvRemoveFederated !== undefined)
      await dataverseWrite(
        `/dataverse/applications/${encodeURIComponent(data.dvApp)}/federated-credentials`,
        { method: 'DELETE', body: JSON.stringify({ issuer: data.dvIssuer, subject: data.dvSubject }) },
        'Federated credential removed.',
      );
  } catch (error) {
    setButtonPending(target, false, true);
    notify(error.message, true);
  } finally {
    setButtonPending(target, false);
  }
});

function renderView(view) {
  const module = moduleFor(view);
  if (module) {
    const load = moduleLoads.get(view),
      label = views.find(({ id }) => id === view)?.label ?? view;
    let failure = '';
    if (load?.error) {
      const httpStatus = load.error.status ? ` (HTTP ${load.error.status})` : '';
      failure = kit.notice(
        `${label} could not be loaded: ${load.error.message}${httpStatus}. Use Refresh to try again.`,
        'bad',
      );
    }
    // Health and Activity place loading details inside their own view chrome.
    if (module.load && !['health', 'activity'].includes(view) && !load?.loaded)
      return heading('') + (failure || `<p role="status" class="muted">Loading ${escape(label)}…</p>`);
    return failure + module.render(ctx);
  }
  switch (view) {
    case 'home':
      return (unavailableView ? kit.notice(unavailableView, 'info') : '') + home();
    case 'records':
      return records();
    case 'portal':
      return portal();
    case 'overrides':
      return portal(true);
    case 'platform':
      return platformRules();
    case 'endpoints':
      return configurationView('endpoints');
    case 'operations':
      return operations();
    case 'mappings':
      return configurationView('mappings');
    case 'plugins':
      return configurationView('plugins');
    case 'access':
      return access();
    case 'scenarios':
      return scenarios();
    case 'environment':
      return environment();
    case 'dataverse':
      return dataverse();
    case 'connection':
      return connection();
    case 'runtime':
      return runtimeState();
    default:
      return home();
  }
}

// The open state each section was last rendered with or last reported by a `toggle` event.
const shownOpen = new WeakMap();
const sections = () => document.querySelectorAll('#content details, #navigation details');
/**
 * Records the sections the user opened or closed whose `toggle` event has not arrived. The browser sends that event
 * after the click; when the view is rendered again first, the event goes to the replaced section and is lost, so a
 * render reads the sections that differ from the state they were shown with.
 */
function rememberOpenSections() {
  for (const detail of sections()) {
    if (!shownOpen.has(detail) || shownOpen.get(detail) === detail.open) continue;
    toggleSectionState(detail);
    toggleNavigationGroup(detail);
    if (detail.dataset.disclosure) {
      if (detail.open) openDisclosures.add(detail.dataset.disclosure);
      else openDisclosures.delete(detail.dataset.disclosure);
    }
  }
}
const scrollRegions = new ResizeObserver((entries) => {
  for (const { target } of entries) {
    const frame = target.closest('[data-scroll-table]');
    if (!frame?.isConnected) {
      scrollRegions.unobserve(target);
      continue;
    }
    if (frame.scrollWidth - frame.clientWidth > 2 && frame.clientWidth) {
      frame.tabIndex = 0;
      frame.setAttribute('role', 'region');
      frame.setAttribute('aria-label', `Scrollable table: ${frame.dataset.scrollLabel}`);
    } else {
      frame.removeAttribute('tabindex');
      frame.removeAttribute('role');
      frame.removeAttribute('aria-label');
    }
  }
});
let navigationSignature;
function renderShell() {
  const links = runtimeLinks();
  for (const [id, key, fallback] of [
    ['open-portal', 'powerPages', powerPages() ? '/' : null],
    ['open-model-driven', 'modelDriven', capabilities().modelDriven === false ? null : '/main.aspx'],
    ['open-canvas', 'canvas', null],
    ['open-code', 'codeApps', '/_apps/code/'],
  ]) {
    const anchor = document.getElementById(id);
    if (!anchor) continue;
    const address = Object.hasOwn(links, key) ? links[key] : fallback;
    anchor.hidden = !address;
    if (address && anchor.getAttribute('href') !== address) anchor.href = address;
  }
  const available = availableViews();
  const signature = [activeView, ...available.map(({ id }) => id)].join(' ');
  if (signature === navigationSignature) return;
  navigationSignature = signature;
  const kind = $('#workspace-kind');
  if (kind) kind.textContent = powerPages() ? 'PORTAL SIMULATOR' : 'MIRAGE SIMULATOR';
  $('#navigation').innerHTML = NAV_GROUPS.map(([group, ids]) => {
    const items = ids.map((id) => available.find((view) => view.id === id)).filter(Boolean);
    if (!items.length) return '';
    const open = !collapsedGroups.has(group) || ids.includes(activeView);
    const navItem = ({ id, label, icon }) => {
      const current = activeView === id;
      return `<a class="nav-item ${current ? 'active' : ''}" href="#${escape(id)}" ${current ? 'aria-current="page"' : ''}><span class="nav-icon" aria-hidden="true">${escape(icon)}</span>${escape(label)}</a>`;
    };
    return `<details class="nav-group" data-nav-group="${escape(group)}"${open ? ' open' : ''}><summary>${escape(group)}</summary>${items.map(navItem).join('')}</details>`;
  }).join('');
  $('#refresh').hidden = activeView === 'health';
  $('#breadcrumb').textContent = viewLabel(activeView);
  const crumbGroup = $('#breadcrumb-group');
  if (crumbGroup) crumbGroup.textContent = groupOf(activeView);
  document.title = `${viewLabel(activeView)} · Paqvilo simulator workspace`;
}

/* NOSONAR: single-pass routine, splitting it would change shared state */ function render() {
  rememberOpenSections();
  const focused = document.activeElement;
  // A landed panel keeps the focus across the renders that follow its landing (a second read of the same view).
  const landedFocused = landed?.view === activeView && Boolean(focused) && landingFocus(landed.find()) === focused;
  const tableFrame = focused?.closest('[data-scroll-table]');
  const tableOffset = tableFrame?.scrollLeft ?? 0;
  const rowAction = portalActionSelector(focused);
  let focusKey = null;
  if (rowAction) focusKey = `#${CSS.escape(focused.closest('tr').id)} ${rowAction}`;
  else if (focused === tableFrame && tableFrame)
    focusKey = `[data-scroll-table="${CSS.escape(tableFrame.dataset.scrollTable)}"]`;
  else if (focused?.id && $('#content').contains(focused)) focusKey = `#${CSS.escape(focused.id)}`;
  else if (focused?.dataset?.tableSearch) focusKey = `[data-table-search="${CSS.escape(focused.dataset.tableSearch)}"]`;
  else if (focused?.dataset?.tableSize) focusKey = `[data-table-size="${CSS.escape(focused.dataset.tableSize)}"]`;
  else if (focused?.dataset?.tablePage && $('#content').contains(focused))
    focusKey = `[data-table-page="${CSS.escape(focused.dataset.tablePage)}"][data-delta="${CSS.escape(focused.dataset.delta ?? '')}"]`;
  else if (focused?.dataset?.tableSort)
    focusKey = `[data-table-sort="${CSS.escape(focused.dataset.tableSort)}"][data-sort-key="${CSS.escape(focused.dataset.sortKey)}"]`;
  else if (focused?.matches('summary') && $('#content').contains(focused)) {
    const { disclosure, uiSection } = focused.parentElement.dataset;
    const section = disclosure ?? uiSection;
    const key = disclosure === undefined ? 'data-ui-section' : 'data-disclosure';
    if (section !== undefined) focusKey = `details[${key}="${CSS.escape(section)}"] > summary`;
  }
  const selection = {
    start: focused?.selectionStart,
    end: focused?.selectionEnd,
    direction: focused?.selectionDirection,
  };
  const scroll = { top: focused?.scrollTop, left: focused?.scrollLeft };
  lazyValues.clear();
  inspectedHelp = null;
  scrollRegions.disconnect();
  renderShell();
  moduleFor(activeView)?.replacing?.();
  $('#content').innerHTML = renderView(activeView);
  if (activeView === 'connection' || activeView === 'mappings')
    $('#content').insertAdjacentHTML(
      'beforeend',
      richTextBaselines() + observedStylesheetBaselines() + snippetCompositionControls(),
    );
  if (personaCatalogue && ['access', 'scenarios'].includes(activeView))
    mountPersonaAdministration($('#content'), personaCatalogue, {
      request,
      refresh,
      notify,
      setButtonPending,
      askConfirmation,
      session: browserSession,
      selectedKey: selectedPersonaKey,
      onSelected: (key) => {
        selectedPersonaKey = key;
      },
      onContact: (persona) => {
        choosePersona(persona.contactId);
        render();
        if (!findContact(selectedPersona)) void loadView().catch((error) => notify(error.message, true));
      },
    });
  placeChrome();
  moduleFor(activeView)?.mounted?.(ctx);
  for (const section of $('#content').querySelectorAll('details[data-ui-section]'))
    if (sectionState.has(section.dataset.uiSection)) section.open = sectionState.get(section.dataset.uiSection);
  for (const detail of sections()) shownOpen.set(detail, detail.open);
  restoreDrafts();
  for (const input of $('#content').querySelectorAll('[data-filter-target]')) applyListFilter(input);
  linkFieldHelp($('#content'));
  syncConfinement();
  restorePendingScopes();
  if (landedFocused) {
    const target = landed.find();
    if (target && !target.matches('a, button, input, select, textarea, summary, [tabindex]'))
      target.setAttribute('tabindex', '-1');
    landingFocus(target)?.focus({ preventScroll: true });
  } else if (focusKey) {
    let replacement = $('#content').querySelector(focusKey);
    // At either boundary the button just used is disabled. Keep focus in this table's pager.
    const pager = focused.dataset.tablePage;
    if (pager && replacement?.disabled) {
      const key = CSS.escape(pager);
      replacement = $(`[data-table-page="${key}"]:enabled`) ?? $(`[data-table-size="${key}"]`);
    }
    // Lazy data can arrive between focus and the next keystroke, before an input event saves a
    // draft. Keep editing in the replacement control without moving the operator's viewport.
    if (replacement?.matches('[data-scroll-table]')) replacement.tabIndex = 0;
    replacement?.focus({ preventScroll: !pager && !focused.dataset.tableSize });
    const frame = replacement?.closest('[data-scroll-table]');
    if (frame) frame.scrollLeft = tableOffset;
    if (
      typeof replacement?.setSelectionRange === 'function' &&
      typeof replacement.selectionStart === 'number' &&
      typeof selection.start === 'number' &&
      typeof selection.end === 'number'
    ) {
      try {
        replacement.setSelectionRange(selection.start, selection.end, selection.direction);
      } catch {
        /* A changed control type may no longer support text selection. */
      }
      replacement.scrollTop = scroll.top;
      replacement.scrollLeft = scroll.left;
    }
  }
  land();
}

/* NOSONAR: single-pass routine, splitting it would change shared state */ async function openEditor(
  name,
  id,
  partition,
) {
  if (name === 'records' && recordAccess()[id === undefined ? 'create' : 'update'] === false) {
    notify(recordAccess().reason ?? 'This table has no declared pack DATA owner and is read-only.', true);
    return;
  }
  const version = ++editorVersion;
  const revision = routeRevision;
  const current = () => editorVersion === version && routeRevision === revision;
  const context = { name, id };
  let item;
  let help;
  let title;
  if (name === 'portal-access-rules') {
    const existing = (accessRules ?? []).find((row) => row.id === id);
    if (id !== undefined && !existing) {
      notify('This page access rule is not available. Refresh the workspace.', true);
      return;
    }
    item =
      id === undefined
        ? {
            id: crypto.randomUUID(),
            value: {
              name: 'Local page rule',
              webPageId: state.status?.pages?.[0]?.id ?? '',
              right: 2,
              scope: 1,
              roleIds: [],
            },
          }
        : { id, value: existing.value };
    title = `${id === undefined ? 'Add' : 'Edit'} page access rule`;
    const webRoleList = (state.status?.webRoles || []).map((role) => `${role.name}=${role.id}`).join(', ') || 'none';
    help = `right 1 grants change (and read) to the roles on that page branch; right 2 restricts reading the branch to the roles. scope 1 covers all content, scope 2 excludes direct child web files. webPageId and roleIds are exported IDs (roles: ${webRoleList}). A null value removes the rule locally; Reset restores the export.`;
  } else if (name === 'environment-variable') {
    const variable = environmentResult?.environmentVariables?.definitions?.find((entry) => entry.schemaName === id);
    if (!variable) {
      notify('This environment variable is not available. Refresh the environment.', true);
      return;
    }
    item = variable.secret ? (variable.reference ?? '') : (variable.value ?? variable.defaultValue ?? '');
    title = `Edit ${variable.displayName || id}`;
    help = variable.secret
      ? `${id} accepts a Key Vault secret reference. Enter the reference only. The secret itself stays in Key Vault.`
      : `${id} stores a text value for this local runtime. Leave the field empty to save an empty string. Use Reset local value on the table to remove an override.`;
    context.secret = variable.secret;
  } else if (['portal-settings', 'portal-snippets', 'portal-roles'].includes(name)) {
    let key = 'portalSnippets';
    if (name === 'portal-settings') key = 'portalSettings';
    else if (name === 'portal-roles') key = 'portalRoles';
    const existing = (config()[key] ?? []).find((row) => row.id === id);
    if (id !== undefined) item = { name: existing?.name, value: existing?.value };
    else if (name === 'portal-roles')
      item = {
        id: crypto.randomUUID(),
        value: { name: 'Local role', authenticatedUsersRole: false, anonymousUsersRole: false },
      };
    else item = { name: '', value: '' };
    let noun = 'content snippet';
    if (name === 'portal-settings') noun = 'site setting';
    else if (name === 'portal-roles') noun = 'web role';
    title = `${id === undefined ? 'Add' : 'Edit'} ${noun}`;
    help =
      name === 'portal-roles'
        ? 'Edit the role name and automatic membership flags inside value. Null removes the role locally. Imported permission/page rules and contact memberships resolve these roles by ID; reset restores the source.'
        : 'Enter name and string value. A null value removes this value locally. Reset restores the exported source. Snippets support Liquid. Local overrides persist across source reloads.';
  } else if (name === 'shellProfile') {
    item = config().shellProfile || {};
    title = 'Edit portal shell profile';
    help =
      'Set stylesheets, headScripts, and bodyScripts arrays in the observed live resource order. Use portal-relative paths or HTTP(S) URLs. Script entries can be objects with src and defer. An empty object keeps the default shell resource selection. Example: {"stylesheets":["/bootstrap.min.css","/theme.css"],"headScripts":["/jquery.min.js"],"bodyScripts":[]}.';
    context.configField = true;
  } else if (name === 'componentSchemas') {
    item = config().componentSchemas || {};
    title = 'Edit form & view schemas';
    help =
      'Key each schema by the exported form or list name or ID. Example: {"Contact form":{"entity":"contact","title":"Contact","fields":[{"name":"firstname","label":"First name","type":"text","required":true}]}}. List schemas use the same entity and fields, with optional query parameters. Explicit schemas enable simulation; they do not prove the live layout matches.';
    context.configField = true;
  } else if (name === 'records') {
    const mapping = recordMapping();
    const { idColumn } = mapping;
    item =
      id === undefined
        ? { [idColumn]: crypto.randomUUID() }
        : recordRows().find(
            (record) =>
              String(record[idColumn] ?? record.id) === id &&
              (mapping.tableType !== 'Elastic' || (record.partitionid ?? null) === (partition ?? null)),
          );
    title = `${id === undefined ? 'Create' : 'Edit'} ${selectedEntity} record`;
    help =
      'Edit local field values as JSON, even when live routing is selected. Backend plugin rules apply. Admin edits bypass portal table permissions; test role access through the portal.';
    context.entity = selectedEntity;
    if (id !== undefined && item) {
      context.original = item;
      context.mapping = mapping;
      help += ' Only changed fields are saved. Keep the ID and all field names. Set a value to null to clear it.';
    }
  } else {
    const def = definitions[name];
    item = id === undefined ? def.sample() : collection(name).find((entry) => String(entry.id) === id);
    title = `${id === undefined ? 'Add' : 'Edit'} ${name === 'presets' ? 'preset' : name.slice(0, -1)}`;
    help = def.help;
  }
  if (name === 'presets' && id !== undefined) {
    try {
      item = await request(`/presets/${encodeURIComponent(id)}`);
    } catch (error) {
      if (current()) notify(error.message, true);
      return;
    }
  }
  if (!current()) return;
  if (item == null) {
    notify('This item is no longer available. Refresh the workspace.', true);
    return;
  }
  context.original ??= item;
  editContext = context;
  clearRecordConflict();
  $('#editor-title').textContent = title;
  $('#editor-category').textContent = name === 'records' ? 'LOCAL DATA' : 'CONFIGURATION';
  $('#editor-description').textContent = help;
  const plain = name === 'environment-variable';
  const valueLabel = context.secret ? 'Key Vault reference' : 'Local value';
  $('#editor-label').textContent = plain ? valueLabel : 'JSON definition';
  const field = $('#editor-json');
  field.required = !plain || editContext.secret;
  field.classList.toggle('code-editor', !plain);
  field.rows = plain ? 4 : 12;
  field.value = plain ? String(item) : json(item);
  field.removeAttribute('aria-invalid');
  $('#editor-error').hidden = true;
  $('#editor').showModal();
  field.focus();
}

function askConfirmation(title, message, action, label = 'Delete') {
  $('#confirm-title').textContent = title;
  $('#confirm-message').textContent = message;
  $('#confirm-error').hidden = true;
  $('#confirm-submit').textContent = label;
  confirmAction = action;
  $('#confirm').showModal();
  $('#confirm-cancel').focus();
}

async function saveConfig(patch, { form } = {}) {
  await request('/config', { method: 'PATCH', body: stringifyJson(patch) });
  // After a successful save the values come from the simulator; a failed save keeps the draft.
  if (patch.contactRoleEdit) membershipDrafts.delete(patch.contactRoleEdit.contactId);
  if (form) drafts.delete(form);
  await refresh();
  notify('Configuration saved.');
}

/* NOSONAR */ document.addEventListener('click', async (event) => {
  const control = event.target.closest(
    '[data-platform-save],[data-platform-reset],[data-experiment],[data-portal-toggle]',
  );
  if (control) {
    event.preventDefault();
    if (!setButtonPending(control, true)) return;
    try {
      if (control.dataset.portalToggle) {
        await request('/' + control.dataset.portalKind + '/' + encodeURIComponent(control.dataset.portalToggle), {
          method: 'PATCH',
          body: JSON.stringify({ value: control.dataset.portalValue }),
        });
      } else if (control.dataset.platformSave) {
        const key = control.dataset.platformSave,
          d = config().platformSettings.find((d) => d.key === key),
          input = document.getElementById('platform-' + key);
        if (d.type === 'integer' && !input.value.trim()) throw new Error('Enter an integer or use source/default.');
        let value = input.value;
        if (d.type === 'integer') value = Number(input.value);
        else if (d.type === 'boolean') value = input.value === 'true';
        await request('/platform-settings', { method: 'PATCH', body: JSON.stringify({ [key]: value }) });
      } else if (control.dataset.platformReset)
        await request('/platform-settings/' + encodeURIComponent(control.dataset.platformReset), { method: 'DELETE' });
      else {
        const action = control.dataset.experiment,
          id = $('#experiment-select').value,
          preset = selectedExperiment();
        if (action === 'apply')
          await request('/experiments/' + encodeURIComponent(id) + '/apply', { method: 'POST', body: '{}' });
        else if (action === 'delete') await request('/experiments/' + encodeURIComponent(id), { method: 'DELETE' });
        else if (action === 'save')
          await request('/experiments', {
            method: 'POST',
            body: JSON.stringify({
              id: $('#experiment-id').value,
              name: $('#experiment-name').value,
              platformOverrides: config().platformOverrides ?? {},
              portalOverrides: {
                settings: config().portalOverrides?.settings ?? {},
                snippets: config().portalOverrides?.snippets ?? {},
              },
            }),
          });
        else if (action === 'import')
          await request('/experiments', {
            method: 'POST',
            body: stringifyJson(parseJson($('#experiment-import').value)),
          });
        else if (action === 'export') {
          if (!preset) throw new Error('Select a preset.');
          const { builtin, source, readOnly, shadowed, diagnostics, ...portable } = preset,
            url = URL.createObjectURL(new Blob([json(portable)], { type: 'application/json' })),
            a = document.createElement('a');
          a.href = url;
          a.download = id + '.json';
          a.click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
          notify('Configuration preset exported.');
          return;
        }
      }
      await refresh();
      notify('Local configuration updated.');
    } catch (error) {
      setButtonPending(control, false, true);
      notify(error.message, true);
    } finally {
      setButtonPending(control, false);
    }
    return;
  }
  const target = event.target.closest('button');
  if (!target) return;
  if (target.dataset.portalRead) {
    const row = config()[target.dataset.portalRead]?.find((item) => item.id === target.dataset.id);
    if (row) viewPortalValues(row, target);
    return;
  }
  if (target.dataset.operationReset) {
    if (!setButtonPending(target, true)) return;
    try {
      await saveOperation(target.dataset.operationReset, null);
      drafts.clear();
      await refresh();
      notify('Source operation default restored.');
    } catch (error) {
      setButtonPending(target, false, true);
      notify(error.message, true);
    } finally {
      setButtonPending(target, false);
    }
    return;
  }
  if (target.dataset.copyText !== undefined) {
    try {
      await navigator.clipboard.writeText(target.dataset.copyText);
      notify('Copied.');
    } catch (error) {
      notify(error.message, true);
    }
    return;
  }
  if (target.dataset.tablePage) {
    browserFor(target.dataset.tablePage).page += Number(target.dataset.delta);
    if (target.dataset.tablePage === 'records' && state.summaryMode) await loadRecords();
    else render();
    return;
  }
  if (target.dataset.applyScenario) {
    const id = target.dataset.applyScenario;
    const scenario = collection('scenarios').find((item) => item.id === id);
    const presetNote = scenario?.preset ? `Preset ${scenario.preset} replaces the local data it defines, then ` : '';
    askConfirmation(
      'Apply this scenario?',
      `${presetNote}the persona and permission settings of “${scenario?.name ?? id}” apply in one change. Open portal pages reload.`,
      async () => {
        // The scenario applies first (its preset can create the persona). A scenario persona
        // (null = anonymous) then signs this browser in or out through the portal, which comes
        // back to this view.
        const persona = Boolean(scenario?.persona !== undefined);
        const contactId = scenario?.persona?.contactId ?? null;
        await request(`/scenarios/${encodeURIComponent(id)}/apply`, {
          method: 'POST',
          body: '{}',
        });
        await refresh();
        const current = browserSession?.signedIn ? browserSession.contactId : null;
        if (persona && personaId(current) !== personaId(contactId)) {
          notify(
            `Scenario applied. ${contactId ? 'Signing this browser in as its persona' : 'Signing this browser out'} through the portal ...`,
          );
          if (contactId) await signInThroughPortal(contactId);
          else signOutThroughPortal().catch((error) => notify(error.message, true));
          return;
        }
        notify(persona ? `Scenario applied. ${sessionSummary()}.` : 'Scenario applied.');
      },
      'Apply scenario',
    );
    return;
  }
  if (target.dataset.referenceOrigin) {
    try {
      await request('/environment/reference', {
        method: 'POST',
        body: JSON.stringify({ origin: target.dataset.referenceOrigin }),
      });
      await refresh();
      notify('Reference origin selected for live routing. Connect its signed-in browser to read from it.');
    } catch (error) {
      notify(error.message, true);
    }
    return;
  }
  if (target.dataset.resetVariable) {
    const schemaName = target.dataset.resetVariable;
    const remove = async () => {
      await request(`/environment/variables/${encodeURIComponent(schemaName)}`, {
        method: 'PUT',
        body: JSON.stringify({ value: null }),
      });
      await loadView();
      notify('Local value removed; the Solution value or definition default applies.');
    };
    if (Object.hasOwn(target.dataset, 'removeImportedValue')) {
      askConfirmation(
        'Remove the current value?',
        `Remove the current local value of ${schemaName}? The definition default or the value supplied by the Solution can then apply.`,
        remove,
        'Remove current value',
      );
      return;
    }
    if (!setButtonPending(target, true)) return;
    try {
      await remove();
    } catch (error) {
      notify(error.message, true);
    } finally {
      setButtonPending(target, false);
    }
    return;
  }
  if (target.dataset.action === 'reset-workspace') {
    askConfirmation(
      'Reset the workspace?',
      'Rebuild the workspace as a new start makes it: the imported sources, the startup preset and the datasets of the startup profile. Local records, overrides, identity and rules are replaced; saved scenarios are kept. Open portal pages reload.',
      async () => {
        await request('/reset?summary=1', { method: 'POST', body: '{}' });
        await refresh();
        notify('Workspace reset to imported defaults.');
      },
      'Reset workspace',
    );
    return;
  }
  if (target.dataset.action === 'reload-sources') {
    try {
      await request('/reload?summary=1', { method: 'POST', body: '{}' });
      await refresh();
      notify('Sources reloaded.');
    } catch (error) {
      notify(error.message, true);
    }
    return;
  }
  if (target.dataset.action === 'reload-environment') {
    await loadView();
    return;
  }
  if (target.dataset.action === 'pick-state-file') {
    $('#state-import-file').click();
    return;
  }
  if (target.dataset.action === 'export-state') {
    if (!setButtonPending(target, true)) return;
    try {
      const exported = await request('/state/export', {}, { download: true });
      const url = URL.createObjectURL(exported),
        link = document.createElement('a');
      link.href = url;
      link.download = 'simulator-state.json';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      notify(error.message, true);
    } finally {
      setButtonPending(target, false);
    }
    return;
  }
  if (target.dataset.action === 'use-saved-roles') {
    membershipDrafts.delete($('#persona-form').dataset.contactId);
    render();
    $('#persona-roles input')?.focus();
    return;
  }
  if (target.dataset.action === 'persona-sign-in' || target.dataset.action === 'persona-sign-out') {
    if (target.dataset.action === 'persona-sign-in' && $('#persona-contact-search')?.reportValidity() === false) return;
    const contactId =
      target.dataset.action === 'persona-sign-in' ? personaId($('#persona-contact')?.value) || null : null;
    if (target.dataset.action === 'persona-sign-in' && !contactId) return;
    try {
      await request('/personas/select', {
        method: 'POST',
        body: JSON.stringify({ contactId }),
      });
      await refresh();
      notify(
        contactId
          ? 'The sign-in page now offers the selected contact first.'
          : 'The sign-in page offers no default persona.',
      );
    } catch (error) {
      notify(error.message, true);
    }
    return;
  }
  if (target.dataset.action === 'session-sign-in' || target.dataset.action === 'session-sign-out') {
    const signIn = target.dataset.action === 'session-sign-in';
    if (signIn && $('#session-contact-search')?.reportValidity() === false) return;
    const contactId = signIn ? personaId($('#session-contact')?.value) || null : null;
    if (signIn && !contactId) return;
    try {
      const provider = signInProvider();
      const providerLabel = provider
        ? provider.caption || provider.name || 'the identity provider'
        : 'the local sign-in page';
      notify(signIn ? `Signing in through ${providerLabel} ...` : 'Signing out through the portal ...');
      if (signIn) await signInThroughPortal(contactId);
      else signOutThroughPortal().catch((error) => notify(error.message, true));
    } catch (error) {
      notify(error.message, true);
    }
    return;
  }
  if (target.dataset.action === 'publishing-preview') {
    const enabled = { true: true, false: false }[target.dataset.enabled] ?? null;
    try {
      await request('/session/preview', { method: 'POST', body: JSON.stringify({ enabled }) });
      await refresh();
      const words = { true: 'on', false: 'off' };
      notify(
        enabled === null
          ? 'Publishing preview is back to the default (on) for this browser.'
          : `Publishing preview is ${words[enabled]} for this browser.`,
      );
    } catch (error) {
      notify(error.message, true);
    }
    return;
  }
  if (target.dataset.action === 'session-override-clear') {
    try {
      await setSessionRoles(null);
      notify("The simulation override is cleared: the session uses the contact's web roles again.");
    } catch (error) {
      notify(error.message, true);
    }
    return;
  }
  if (target.dataset.operationSelect) {
    selectedOperation = target.dataset.operationSelect;
    openDisclosures.add('operation-edit');
    drafts.clear();
    render();
    document.querySelector('[data-disclosure="operation-edit"]')?.scrollIntoView({ block: 'nearest' });
    return;
  }
  if (target.dataset.action === 'live-disconnect') {
    if (!setButtonPending(target, true)) return;
    try {
      await request('/live/disconnect', { method: 'POST', body: '{}' });
      await refresh();
      notify('Authenticated browser disconnected. Live routing stays configured until you change it.');
    } catch (error) {
      setButtonPending(target, false, true);
      notify(error.message, true);
    } finally {
      setButtonPending(target, false);
    }
    return;
  }
  if (target.dataset.view) location.hash = target.dataset.view;
  if (target.dataset.action === 'retry') await refresh();
  if (target.dataset.action === 'retry-records') await loadRecords();
  if (target.dataset.add) await openEditor(target.dataset.add);
  if (target.dataset.edit) await openEditor(target.dataset.edit, target.dataset.id, target.dataset.partition);
  if (target.dataset.delete) {
    const { delete: name, id, partition } = target.dataset;
    const description = partition === undefined ? id : `${id} in partition "${partition}"`;
    const entity = selectedEntity;
    const reset = ['portal-settings', 'portal-snippets', 'portal-roles', 'portal-access-rules'].includes(name);
    const noun = name === 'records' ? 'record' : 'configuration item';
    askConfirmation(
      reset ? 'Reset local override?' : `Delete ${noun}?`,
      reset
        ? `Reset ${id} to its exported source value?`
        : `Delete ${description}? This removes it from the local simulator.`,
      async () => {
        const base = name === 'records' ? `records/${encodeURIComponent(entity)}` : name;
        await request(`/${base}/${encodeURIComponent(id)}${partitionQuery(partition)}`, { method: 'DELETE' });
        await refresh();
        notify(reset ? 'Local override reset.' : 'Item deleted.');
      },
    );
  }
  if (
    target.dataset.apply ||
    /* NOSONAR: hasAttribute ignores inherited dataset properties */ target.hasAttribute('data-apply-selected')
  ) {
    const id = target.dataset.apply || $('#available-preset').value;
    const applyConfiguration = $('#preset-apply-configuration')?.checked === true;
    askConfirmation(
      'Apply this preset?',
      'The preset will update simulator records and configuration according to its definition. The datasets of the startup profile are then added again.',
      async () => {
        try {
          await request(`/presets/${encodeURIComponent(id)}/apply?summary=1`, {
            method: 'POST',
            body: JSON.stringify({ applyConfiguration }),
          });
        } catch (error) {
          if (error.details?.error?.code?.startsWith('PackConfigurationPresetLink')) {
            await refresh();
            if ($('#available-preset')) $('#available-preset').value = id;
            if ($('#preset-apply-configuration')) $('#preset-apply-configuration').checked = applyConfiguration;
          }
          throw error;
        }
        drafts.delete('preset-picker-controls');
        await refresh();
        notify('Preset applied.');
      },
      'Apply preset',
    );
  }
});

// ---- Page chrome: the view's (i) sits after the breadcrumb; section (i)s join their heading; filter drawers
// open from their toolbar toggle and stay open across re-renders (by id, not in the address).
const openDrawers = new Set();
/** The heading (h2/h3) of the panel heading right before `node`, if there is one. */
const headingBefore = (node) => {
  const sibling = node.previousElementSibling;
  if (sibling?.matches?.('.panel-heading')) return sibling.querySelector('h2, h3');
  if (sibling?.matches?.('h2, h3')) return sibling;
  return null;
};
/** The heading of the block that holds `node` (its panel, section, card or form), if it has one. */
const blockHeading = (node) => {
  for (let block = node.parentElement; block && block.id !== 'content'; block = block.parentElement) {
    if (!block.matches('section, details, .panel, .ui-section, form, fieldset, .advanced-content')) continue;
    const heading = [...block.querySelectorAll('h2, h3, legend')].find(
      (item) => item.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING,
    );
    if (heading) return heading;
  }
  return null;
};
/** The (i) right after `heading` (its section help), if there already is one. */
const helpAfter = (heading) => {
  const next = heading?.localName === 'legend' ? heading.lastElementChild : heading?.nextElementSibling;
  return next?.matches?.('.ui-help-inline, .ui-note') ? next.querySelector('.ui-info-pop') : null;
};
/**
 * an (i) after a legend would sit on a line of its own (the legend is drawn in the fieldset's border), so it
 * goes inside the legend; the fieldset keeps the legend's text, without the (i), as its name.
 */
let legendTexts = 0;
function placeInLegend(legend, help) {
  if (!legend.querySelector(':scope > .ui-legend-text')) {
    const text = document.createElement('span');
    text.className = 'ui-legend-text';
    text.id = `legend-text-${++legendTexts}`;
    text.append(...legend.childNodes);
    legend.append(text);
    legend.parentElement?.setAttribute('aria-labelledby', text.id);
  }
  legend.append(help);
}
/** The label of the control that `help` explains: the label in the same field, else the label of the control before it. */
const labelOf = (help) => {
  const field = help.parentElement;
  const control = help.previousElementSibling?.matches?.('input, select, textarea')
    ? help.previousElementSibling
    : field?.querySelector?.(':scope > :is(input, select, textarea)');
  return (
    (control?.id && field?.querySelector?.(`label[for="${CSS.escape(control.id)}"]`)) ||
    // a label bound to another control is not this control's label (the record search has none: its (i)
    // stays beside it).
    field?.querySelector?.(control?.id ? ':scope > label:not([for])' : ':scope > label') ||
    null
  );
};
/** A new (i) with `content` (moved nodes) in its popover. */
function infoOf(content, { field = false, id = '' } = {}) {
  const wrap = document.createElement('span'),
    button = document.createElement('button'),
    pop = document.createElement('span');
  wrap.className = `ui-info ui-note${field ? ' ui-field-info' : ''}`;
  button.type = 'button';
  button.className = 'ui-info-button';
  button.textContent = 'i';
  button.setAttribute('aria-label', field ? 'About this field' : 'More about this');
  pop.className = `ui-info-pop${field ? ' field-help' : ''}`;
  pop.setAttribute('role', 'tooltip');
  if (id) {
    pop.id = id;
    button.setAttribute('aria-describedby', id);
  }
  pop.append(...content);
  wrap.append(button, pop);
  return wrap;
}
/** Places a section (i) next to its heading; with no heading in reach it folds into the block heading's (i). */
function attachSectionHelp(help) {
  const heading = headingBefore(help) ?? blockHeading(help);
  if (!heading) return;
  const existing = helpAfter(heading);
  if (existing && !existing.closest('.ui-help-inline, .ui-note')?.contains(help)) {
    const text = document.createElement('span');
    text.className = 'ui-info-text';
    text.append(...(help.querySelector('.ui-info-pop')?.childNodes ?? help.childNodes));
    existing.append(text);
    help.remove();
  } else if (heading.localName === 'legend') placeInLegend(heading, help);
  else heading.after(help);
}
/**
 * Notes (`p.note`): the explanatory text of a panel or field behind an (i) (links inside stay usable: the
 * popover stays open while focus is inside it). A field's note sits next to its label; a panel's note joins the panel
 * heading's (i), or becomes it (after the heading element, so the heading's accessible name stays its title).
 */
function convertNotes(root) {
  for (const note of root.querySelectorAll('p.note')) {
    const field = note.classList.contains('field-help');
    const wrap = infoOf([...note.childNodes], { field, id: note.id });
    note.replaceWith(wrap);
    if (field) {
      const label = labelOf(wrap);
      if (label) label.after(wrap);
      // A group's note without a label (a checkbox list): beside the group's legend.
      else if (wrap.previousElementSibling?.localName === 'legend') placeInLegend(wrap.previousElementSibling, wrap);
    } else attachSectionHelp(wrap);
  }
  // Field (i)s built by the kit (kit.fieldHelp) follow their control: they sit next to the control's label instead.
  for (const info of root.querySelectorAll('.ui-field-info')) {
    const label = labelOf(info);
    if (label && label.nextElementSibling !== info) label.after(info);
  }
}
function placeChrome() {
  const slot = $('#breadcrumb-help');
  if (slot) slot.replaceChildren(...[$('#content [data-chrome-help]')].filter(Boolean));
  for (const help of $('#content').querySelectorAll('[data-panel-help]')) attachSectionHelp(help);
  convertNotes($('#content'));
  placeTableDrawers($('#content'));
}
/** A table's column-filter drawer sits beside the page like the page's own, open as it was. */
function placeTableDrawers(root) {
  for (const frame of root.querySelectorAll('[data-scroll-table]')) {
    scrollRegions.observe(frame);
    const table = frame.querySelector('table');
    if (table) scrollRegions.observe(table);
  }
  for (const drawer of root.querySelectorAll('.ui-filter-drawer')) {
    if (drawer.parentElement.classList.contains('ui-data-table')) $('#content').append(drawer);
    setDrawer(drawer.id, openDrawers.has(drawer.id));
  }
}
function setDrawer(id, open, { focus = false } = {}) {
  const drawer = document.getElementById(id);
  if (open) openDrawers.add(id);
  else openDrawers.delete(id);
  if (!drawer) return;
  drawer.hidden = !open;
  const toggle = document.querySelector(`[data-filter-toggle="${CSS.escape(id)}"]`);
  toggle?.setAttribute('aria-expanded', String(open));
  if (focus && open)
    (
      drawer.querySelector('input:not([type="hidden"]), select, textarea') ??
      drawer.querySelector('button:not([data-filter-drawer-close])')
    )?.focus();
  else if (focus) toggle?.focus();
}
document.addEventListener('click', (event) => {
  if (handleTableSortClick(event)) return;
  if (handleTableUnfilterClick(event)) return;
  if (handleRecordsUnfilterClick(event)) return;
  handleDrawerClick(event);
  closeDrawersOutsideClick(event);
});

function handleTableSortClick(event) {
  // A sortable header of a client-side shared table: ascending, then descending; the first page again.
  const sort = event.target.closest?.('[data-table-sort]');
  if (!sort) return false;
  const settings = browserFor(sort.dataset.tableSort);
  const key = sort.dataset.sortKey;
  settings.sort = { key, order: settings.sort?.key === key && settings.sort.order === 'asc' ? 'desc' : 'asc' };
  settings.page = 1;
  if (sort.dataset.tableSort === 'records' && state.summaryMode) void loadRecords();
  else render();
  document
    .querySelector(`[data-table-sort="${CSS.escape(sort.dataset.tableSort)}"][data-sort-key="${CSS.escape(key)}"]`)
    ?.focus();
  return true;
}

function handleTableUnfilterClick(event) {
  // A table's filter chip removes its column filter; Clear all removes every one.
  const unfilter = event.target.closest?.('[data-table-unfilter]');
  if (!unfilter) return false;
  const key = unfilter.dataset.tableUnfilter;
  const settings = browserFor(key);
  if (unfilter.dataset.filterKey) delete settings.filters?.[unfilter.dataset.filterKey];
  else settings.filters = {};
  settings.page = 1;
  render();
  setDrawer(kit.filtersId(key), false, { focus: true });
  return true;
}

function handleRecordsUnfilterClick(event) {
  if (!event.target.closest?.('[data-records-unfilter]')) return false;
  filter = '';
  browserFor('records').page = 1;
  if (state.summaryMode) void loadRecords();
  else render();
  return true;
}

function handleDrawerClick(event) {
  const toggle = event.target.closest?.('[data-filter-toggle]');
  if (toggle) setDrawer(toggle.dataset.filterToggle, !openDrawers.has(toggle.dataset.filterToggle), { focus: true });
  const close = event.target.closest?.('[data-filter-drawer-close]');
  if (close) setDrawer(close.dataset.filterDrawerClose, false, { focus: true });
}

function closeDrawersOutsideClick(event) {
  // A click outside an open drawer (and outside its toggle) closes it; picks inside it keep it open.
  for (const id of openDrawers)
    if (!event.target.closest?.(`#${CSS.escape(id)}, [data-filter-toggle="${CSS.escape(id)}"]`)) setDrawer(id, false);
}
document.addEventListener('keydown', (event) => {
  const drawer = event.key === 'Escape' && event.target.closest?.('.ui-filter-drawer');
  if (drawer) setDrawer(drawer.id, false, { focus: true });
  // Shared tables: ↑/↓ move to the same control of the previous/next row; Enter on a row opens it.
  const row = event.target.closest?.('.ui-data-table tbody tr');
  if (!row || event.defaultPrevented || event.target.matches('input, select, textarea')) return;
  if (event.key === 'Enter' && event.target === row) {
    row.querySelector('[data-row-open]')?.click();
    return;
  }
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  const next = event.key === 'ArrowDown' ? row.nextElementSibling : row.previousElementSibling;
  if (!next) return;
  const controls = (tr) => [...tr.querySelectorAll('a[href], button:not([disabled])')];
  const index = Math.max(0, controls(row).indexOf(event.target));
  // Optional toggle and reset actions change the button order. Never move Edit onto a write action.
  const portalAction = portalActionSelector(event.target);
  const sameAction = portalAction ? next.querySelector(portalAction + ':enabled') : controls(next)[index];
  const target = sameAction ?? controls(next)[0] ?? (next.hasAttribute('tabindex') ? next : null);
  if (!target) return;
  event.preventDefault();
  target.focus();
});
// A table's column filters apply on submit: the non-empty boxes become the table's filters, from its first page.
document.addEventListener('submit', (event) => {
  const form = event.target.closest?.('form[data-table-filters]');
  if (!form) return;
  event.preventDefault();
  const settings = browserFor(form.dataset.tableFilters);
  settings.filters = Object.fromEntries(
    [...new FormData(form)]
      .filter(([, value]) => String(value).trim()) // NOSONAR: stringification is intentional here
      .map(([key, value]) => [key, String(value).trim()]), // NOSONAR: stringification is intentional here
  );
  settings.page = 1;
  render();
  setDrawer(kit.filtersId(form.dataset.tableFilters), false, { focus: true });
});
// Applying the filters closes the drawer, after the view handled its form (capture runs first; the close waits).
document.addEventListener(
  'submit',
  (event) => {
    const drawer = event.target.closest?.('.ui-filter-drawer');
    if (drawer) queueMicrotask(() => setDrawer(drawer.id, false));
  },
  true,
);
/** Confinement exceptions look and act disabled while local pages are not confined. */
function syncConfinement() {
  const toggle = $('#confine-portal-pages'),
    options = $('#confinement-options');
  if (!toggle || !options) return;
  options.disabled = !toggle.checked;
  options.classList.toggle('is-off', !toggle.checked);
}
const fileReads = new Map();
async function readSelectedFile(input, apply) {
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  const version = Symbol();
  const revision = routeRevision;
  fileReads.set(input.id, version);
  const current = () => fileReads.get(input.id) === version && routeRevision === revision;
  try {
    const text = await file.text();
    if (current()) apply(text, file);
  } catch (error) {
    if (current()) notify(`Could not open ${file.name}: ${error.message}`, true);
  } finally {
    if (fileReads.get(input.id) === version) fileReads.delete(input.id);
  }
}
/* NOSONAR */ document.addEventListener('change', (event) => {
  if (event.target.id === 'deployment-profile-id') {
    const sources =
      environmentResult?.profileSelection?.profiles.find((profile) => profile.id === event.target.value)?.sources ?? {};
    for (const control of document.querySelectorAll('[data-profile-section]')) {
      control.checked =
        Boolean(sources[control.dataset.profileSection]) &&
        (environmentResult.profileSelection.defaults[control.dataset.profileSection] ?? true);
      control.disabled =
        !sources[control.dataset.profileSection] ||
        environmentResult.profileSelection.required.includes(control.dataset.profileSection);
    }
  }
  if (event.target.id === 'confine-portal-pages') syncConfinement();
  if (event.target.id === 'session-contact') {
    contactChosen('session-contact', event.target.value);
    return;
  }
  if (event.target.dataset.contactLookup) return;
  if (event.target.id === 'state-import-file') {
    void readSelectedFile(event.target, (body, file) => {
      if ($('#confirm').open) return;
      askConfirmation(
        'Import this state?',
        `Replace the current workspace state with ${file.name}? This keeps saved scenarios and reloads open portal pages.`,
        async () => {
          const { missingObjects } = await request('/state/import', { method: 'POST', body });
          const updated = await refresh();
          if (missingObjects)
            notify(
              `State imported, but ${missingObjects} note, attachment or file ${missingObjects === 1 ? 'body is' : 'bodies are'} missing: the file names them without their bytes.`,
              true,
            );
          else if (updated) notify('State imported.');
        },
        'Import state',
      );
    });
    return;
  }
  if (event.target.id === 'enrichment-file') {
    void readSelectedFile(event.target, (text) => {
      const plan = $('#enrichment-plan');
      if (!plan) return;
      plan.value = text;
      rememberDraft(plan);
    });
    return;
  }
  if (event.target.dataset.tableSize) {
    browserFor(event.target.dataset.tableSize).size = Number(event.target.value);
    browserFor(event.target.dataset.tableSize).page = 1;
    if (event.target.dataset.tableSize === 'records' && state.summaryMode) void loadRecords();
    else render();
    return;
  }
  rememberDraft(event.target);
  if (event.target.id === 'persona-contact') contactChosen('persona-contact', event.target.value);
  if (/* NOSONAR: hasAttribute ignores inherited dataset properties */ event.target.hasAttribute('data-role-choice')) {
    const role = event.target.dataset.roleChoice;
    const values = new Set(parseRoleNames($('#identity-roles').value, knownRoleNames()));
    if (event.target.checked) values.add(role);
    else values.delete(role);
    $('#identity-roles').value = formatRoleNames([...values], knownRoleNames());
    rememberDraft($('#identity-roles'));
  }

  if (event.target.id === 'entity-select') {
    selectEntity(event.target.value);
    recordResult = undefined;
    if (state.summaryMode) void loadRecords();
    else render();
  }
});
document.addEventListener('input', (event) => {
  if (event.target.id === 'enrichment-plan') fileReads.delete('enrichment-file');
  if (event.target.dataset.filterTarget) {
    applyListFilter(event.target);
    return;
  }
  if (event.target.dataset.contactLookup) {
    contactLookupInput(event.target);
    return;
  }
  if (event.target.dataset.tableSearch) {
    const key = event.target.dataset.tableSearch,
      value = event.target.value;
    browserFor(key).search = value;
    browserFor(key).page = 1;
    render();
    const input = document.querySelector(`[data-table-search="${CSS.escape(key)}"]`);
    input.focus();
    return;
  }
  rememberDraft(event.target);
  if (event.target.id === 'identity-roles') {
    const values = new Set(parseRoleNames(event.target.value, knownRoleNames()));
    document.querySelectorAll('[data-role-choice]').forEach((input) => {
      input.checked = values.has(input.dataset.roleChoice);
      rememberDraft(input);
    });
  }

  if (event.target.id === 'record-search') {
    const input = event.target;
    const position = input.selectionStart;
    filter = input.value;
    browserFor('records').page = 1;
    if (state.summaryMode) {
      stopRecordRead();
      recordResult = undefined;
      recordError = '';
      recordLoading = true;
      const results = $('#record-results');
      results.setAttribute('aria-busy', 'true');
      results.inert = true;
      recordTimer = setTimeout(() => void loadRecords(), 180);
      return;
    }
    render();
    $('#record-search').focus();
    try {
      $('#record-search').setSelectionRange(position, position);
    } catch {
      /* Search inputs may not support selection ranges. */
    }
  }
});

function clearRecordConflict() {
  if (editContext) editContext.conflict = undefined;
  $('#record-conflict').hidden = true;
  $('#record-saved').value = '';
}

function resolveRecordConflict(keepMine) {
  const { latest, patch, keys } = editContext.conflict;
  if (!keepMine) for (const key of keys) delete patch[key];
  editContext.original = latest;
  $('#editor-json').value = json({ ...latest, ...patch });
  clearRecordConflict();
  $('#editor-error').hidden = true;
  $('#editor-json').removeAttribute('aria-invalid');
  $('#editor-json').focus();
}

$('#record-use-saved').addEventListener('click', () => resolveRecordConflict(false));
$('#record-keep-draft').addEventListener('click', () => resolveRecordConflict(true));
$('#editor-json').addEventListener('input', clearRecordConflict);

async function saveRecord(path, context, draft) {
  const patch = recordChanges(context, draft);
  const baseline = await recordBaseline(context.mapping, context.original, patch);
  const target = context.mapping.tableType === 'Elastic' ? path + partitionQuery(context.original.partitionid) : path;
  try {
    await request(target, { method: 'PATCH', body: stringifyJson(patch), headers: { 'X-Sim-Record-Base': baseline } });
  } catch (error) {
    if (error.status !== 409 || error.details?.error?.code !== 'RecordConflict') throw error;
    const latest = await request(target).catch((error_) => {
      if (error_.status === 404) return null;
      throw error_;
    });
    if (!latest)
      throw new Error('This record no longer exists. Copy your draft before closing the editor.', { cause: error });
    const { keys, fields } = conflictingFields(context, latest, patch);
    if (!keys.length)
      throw new Error('The record or mapping changed. Copy your draft and reopen the record.', { cause: error });
    const saved = fields.map((key) => [key, Object.hasOwn(latest, key) ? latest[key] : '(field absent)']);
    context.conflict = { latest, patch, keys, saved: json(Object.fromEntries(saved)) };
    throw new Error('Changed elsewhere: ' + fields.join(', ') + '. Your draft has not been saved.', { cause: error });
  }
}

/* NOSONAR */ $('#editor-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = event.submitter;
  if (!setButtonPending(button, true)) return;
  try {
    const { name, id, entity, configField, secret } = editContext;
    $('#editor-error').hidden = true;
    clearRecordConflict();
    const raw = $('#editor-json').value;
    const body = name === 'environment-variable' ? { value: secret ? raw.trim() : raw } : parseJson(raw);
    if (!body || Array.isArray(body) || typeof body !== 'object')
      throw new Error('Enter a JSON object with named fields.');
    // The editor closes after the view behind it shows the saved values, so stale rows are never open to use.
    if (name === 'mappings') {
      if (!body.logicalName) throw new Error('Mappings require a logicalName.');
      if ((body.id && body.id !== body.logicalName) || (id !== undefined && id !== body.logicalName))
        throw new Error('The mapping ID must equal its logicalName. To rename an entity, create a new mapping.');
      body.id = body.logicalName;
    }
    if (name === 'environment-variable') {
      await request(`/environment/variables/${encodeURIComponent(id)}`, {
        method: 'PUT',
        body: JSON.stringify({ value: body.value }),
      });
      await loadView();
      $('#editor').close();
      notify('Environment variable saved.');
      return;
    }
    if (configField) {
      await request('/config', {
        method: 'PATCH',
        body: stringifyJson({ [name]: body }),
      });
      const current = await refresh();
      $('#editor').close();
      if (current) notify(name === 'shellProfile' ? 'Shell profile saved.' : 'Schemas saved.');
      else notify('Changes saved, but the workspace could not be read back. Select Refresh to try again.', true);
      return;
    }
    const base = name === 'records' ? `records/${encodeURIComponent(entity)}` : name;
    const suffix = id === undefined ? '' : `/${encodeURIComponent(id)}`;
    const path = `/${base}${suffix}`;
    if (name === 'records' && id !== undefined) await saveRecord(path, editContext, body);
    else
      await request(path, {
        method: id === undefined ? 'POST' : 'PATCH',
        body: stringifyJson(id === undefined ? body : definitionPatch(editContext, body)),
      });
    const current = await refresh();
    $('#editor').close();
    if (current) notify('Changes saved.');
    else notify('Changes saved, but the workspace could not be read back. Select Refresh to try again.', true);
  } catch (error) {
    setButtonPending(button, false, true);
    // Unlocking restores the controls' previous values, so populate the comparison afterwards.
    if (editContext.conflict) {
      $('#record-saved').value = editContext.conflict.saved;
      $('#record-conflict').hidden = false;
    }
    $('#editor-error').textContent = error.message;
    $('#editor-error').hidden = false;
    $('#editor-json').setAttribute('aria-invalid', 'true');
  } finally {
    setButtonPending(button, false);
  }
});

$('#confirm-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = event.submitter;
  if (!setButtonPending(button, true)) return;
  try {
    await confirmAction();
    $('#confirm').close();
  } catch (error) {
    setButtonPending(button, false, true);
    $('#confirm-error').textContent = error.message;
    $('#confirm-error').hidden = false;
  } finally {
    setButtonPending(button, false);
  }
});
$('#confirm').addEventListener('close', () => {
  if ($('#confirm').open) return;
  confirmAction = undefined;
  $('#confirm-error').textContent = '';
});
$('#editor').addEventListener('close', () => {
  if ($('#editor').open) return;
  editContext = undefined;
  clearRecordConflict();
  $('#editor-json').value = '';
  $('#editor-error').textContent = '';
  if (pendingRoute?.deferred) followRoute().catch((error) => notify(error.message, true));
});
for (const selector of ['#editor-close', '#editor-cancel'])
  $(selector).addEventListener('click', () => $('#editor').close());
$('#confirm-cancel').addEventListener('click', () => $('#confirm').close());
$('#refresh').addEventListener('click', () => refresh({ announce: true }));
// The sidebar and top-bar menus are in shell-menu.js (a classic script loaded before this module).
// Views that summarize live runtime state fetch it again when they are opened.
const FRESH_VIEWS = new Set([
  'home',
  'environment',
  'runtime',
  ...modules.filter((module) => module.fresh).map((module) => module.id),
]);
function leaveCurrentView() {
  moduleFor(activeView)?.leave?.(ctx);
  membershipDrafts.clear();
  if (activeView === 'records') stopRecordRead();
  clearTimeout(lookupTimer);
  lookupGeneration++;
}
let unavailableView = '';
function showUnavailableView(view) {
  routeRevision++;
  unavailableView = views.some(({ id }) => id === view)
    ? `${viewLabel(view)} is unavailable on this runtime.`
    : 'This workspace link does not match a view.';
  activeView = 'home';
  pendingRoute = null;
  $('#editor-route').hidden = true;
  landing = { view: activeView, top: true };
  history.replaceState(history.state, '', '#home');
}

globalThis.addEventListener('hashchange', () => {
  if (location.hash === '#main') return;
  $('#portal-values')?.close();
  const { view, params, segments } = parseHash();
  if (!state) {
    activeView = view;
    applyRoute(view, params, segments);
    landing = { view, top: true, panel: params.get('panel') };
    return;
  }
  unavailableView = '';
  if (!availableViews().some(({ id }) => id === view)) {
    if (activeView !== 'home') {
      leaveCurrentView();
      drafts.clear();
      dataverseSecret = null;
    }
    showUnavailableView(view);
    render();
    loadView().catch((error) => notify(error.message, true));
    return;
  }
  const entered = view !== activeView;
  if (entered) {
    leaveCurrentView();
    drafts.clear();
    dataverseSecret = null;
  }
  activeView = view;
  filter = '';
  if (entered || params.has('panel')) landing = { view, top: entered, panel: params.get('panel') };
  applyRoute(view, params, segments);
  if (entered && FRESH_VIEWS.has(view)) {
    refresh();
    return;
  }
  render();
  loadView().catch((error) => notify(error.message, true));
});

function toggleLazyJson(detail) {
  if (detail.open && detail.dataset?.lazyJson !== undefined) {
    const value = lazyValues.get(detail.dataset.lazyJson);
    detail.querySelector('pre').textContent = json(value);
  }
}
function toggleSectionState(detail) {
  if (detail.dataset?.uiSection) sectionState.set(detail.dataset.uiSection, detail.open);
}
function toggleNavigationGroup(detail) {
  if (!detail.dataset?.navGroup) return;
  if (detail.open) collapsedGroups.delete(detail.dataset.navGroup);
  else collapsedGroups.add(detail.dataset.navGroup);
}
function toggleDisclosure(detail) {
  if (!detail.dataset?.disclosure) return;
  const key = detail.dataset.disclosure;
  if (detail.open) {
    openDisclosures.add(key);
    const body = detail.querySelector('[data-disclosure-body]');
    if (!body.children.length) {
      body.innerHTML = disclosureRenderers.get(key)?.() || '';
      for (const help of body.querySelectorAll('[data-panel-help]')) attachSectionHelp(help);
      convertNotes(body);
      linkFieldHelp(body);
      placeTableDrawers(body);
      restoreDrafts();
    }
  } else openDisclosures.delete(key);
}
document.addEventListener(
  'toggle',
  (event) => {
    const detail = event.target;
    shownOpen.set(detail, detail.open);
    toggleLazyJson(detail);
    toggleSectionState(detail);
    toggleNavigationGroup(detail);
    toggleDisclosure(detail);
  },
  true,
);
/* NOSONAR */ document.addEventListener('submit', async (event) => {
  if (
    ![
      'identity-form',
      'connection-form',
      'live-connect-form',
      'snippet-composition-form',
      'asset-capture-form',
      'shell-capture-form',
      'persona-form',
      'permission-source-form',
      'scenario-form',
      'create-persona-form',
      'enrichment-form',
      'session-override-form',
      'deployment-profile-form',
      'corrections-form',
    ].includes(event.target.id) &&
    !event.target.matches('form[data-operation-key]')
  )
    return;
  event.preventDefault();
  const button = event.submitter;
  if (!setButtonPending(button, true)) return;
  try {
    if (event.target.id === 'deployment-profile-form') {
      const pin =
        button.value === 'reset'
          ? null
          : {
              profile: $('#deployment-profile-id').value || null,
              enabled: Object.fromEntries(
                [...document.querySelectorAll('[data-profile-section]')].map((control) => [
                  control.dataset.profileSection,
                  control.checked,
                ]),
              ),
            };
      const applied = await request('/environment/profiles', { method: 'PUT', body: JSON.stringify(pin) });
      drafts.delete('deployment-profile-form');
      const updated = await refresh();
      const reason = applied.observed?.restartReason;
      const waiting = reason ? ` ${reason}` : '';
      if (updated)
        notify((pin ? 'Deployment profile pinned locally.' : 'Configured profile defaults restored.') + waiting);
    } else if (event.target.id === 'corrections-form') {
      const corrections = $('#corrections-apply').value;
      await request('/environment/profiles', { method: 'PUT', body: JSON.stringify({ corrections }) });
      drafts.delete('corrections-form');
      if (await refresh()) notify('Choice of corrections pinned locally.');
    } else if (event.target.matches('form[data-operation-key]')) {
      const form = event.target;
      const cases = form.elements.keepCases?.checked && operationCases(form.dataset.operationKey);
      await saveOperation(form.dataset.operationKey, {
        mode: form.elements.mode.value,
        ...(cases ? { cases } : {}),
        status: Number(form.elements.status.value),
        body: parseJson(form.elements.body.value),
        ...(form.elements.steps ? { steps: parseJson(form.elements.steps.value) } : {}),
        ...(form.elements.localActivation?.checked ? { activation: 'local-enabled' } : {}),
      });
      drafts.delete(form.id);
      await refresh();
      notify('Local operation saved.');
    } else if (event.target.id === 'session-override-form') {
      const roles = parseRoleNames($('#override-roles').value, knownRoleNames());
      if (!roles.length) throw new Error('Enter at least one web role, or clear the override.');
      await setSessionRoles(roles);
      drafts.delete('session-override-form');
      notify(
        `Simulation override: ${browserSession.name || browserSession.contactId} has ${roles.join(', ')} in this browser.`,
      );
    } else if (event.target.id === 'identity-form') {
      await saveConfig(
        {
          permissionMode: $('#permission-mode').value,
          identity: {
            roleSource: 'override',
            id: $('#identity-id').value.trim(),
            contactId: $('#identity-id').value.trim(),
            name: $('#identity-name').value.trim(),
            accountId: $('#identity-account').value.trim(),
            roles: parseRoleNames($('#identity-roles').value, knownRoleNames()),
          },
        },
        { form: 'identity-form' },
      );
    } else if (event.target.id === 'persona-form') {
      const edit = membershipEdit(event.target);
      if (
        $('#persona-roles').disabled ||
        edit.contactId !== personaId($('#persona-contact').value) ||
        !findContact(edit.contactId)
      )
        throw new Error('Refresh and choose a contact before saving roles.');
      await saveConfig({ contactRoleEdit: { ...edit, makeDefault: button.value === 'select' } });
    } else if (event.target.id === 'permission-source-form') {
      await saveConfig(
        {
          permissionSource: $('#permission-source').value,
          permissionMode: 'enforce',
        },
        { form: 'permission-source-form' },
      );
    } else if (event.target.id === 'connection-form') {
      const origin = $('#live-origin').value.trim();
      if (origin && !/^https?:\/\//i.test(origin)) throw new Error('Enter an HTTP or HTTPS environment origin.');
      const externalFrameOrigins = [
        ...new Set(
          $('#external-frame-origins')
            .value.split(/\r?\n/)
            .map((value) => value.trim())
            .filter(Boolean)
            .map((value) => {
              let url;
              try {
                url = new URL(value);
              } catch {
                throw new Error('Online embedded content requires one exact HTTPS origin per line.');
              }
              if (
                url.protocol !== 'https:' ||
                url.username ||
                url.password ||
                url.pathname !== '/' ||
                url.search ||
                url.hash
              )
                throw new Error(
                  'Online embedded content requires exact HTTPS origins without credentials, paths, queries or fragments.',
                );
              return url.origin;
            }),
        ),
      ];
      await saveConfig(
        {
          mode: $('#data-mode').value,
          pageMode: $('#page-mode').value,
          confinePortalPages: $('#confine-portal-pages').checked,
          externalAssets: $('#external-assets').checked,
          externalFrameOrigins,
          live: {
            ...config().live,
            origin,
            fetchXmlPath: $('#fetchxml-path').value.trim() || null,
            // A runtime started without --allow-live-writes refuses true; its switch stays off.
            allowWrites: state.status?.liveWrites !== 'disabled' && $('#live-writes').checked,
          },
        },
        { form: 'connection-form' },
      );
    } else if (event.target.id === 'scenario-form') {
      const name = $('#scenario-name').value.trim();
      const id = $('#scenario-id').value.trim() || derivedScenarioId(name);
      const persona = $('#scenario-persona').value;
      const body = { id, name };
      if ($('#scenario-preset').value) body.preset = $('#scenario-preset').value;
      if (persona !== '__keep') body.persona = persona ? { contactId: persona } : null;
      if ($('#scenario-permission-mode').value) body.permissionMode = $('#scenario-permission-mode').value;
      await request('/scenarios', { method: 'POST', body: JSON.stringify(body) });
      drafts.delete('scenario-form');
      await refresh();
      notify('Scenario saved.');
    } else if (event.target.id === 'create-persona-form') {
      const signIn = $('#new-persona-select').checked;
      const created = await request('/personas', {
        method: 'POST',
        body: JSON.stringify({
          firstname: $('#new-persona-first').value.trim(),
          lastname: $('#new-persona-last').value.trim(),
          emailaddress1: $('#new-persona-email').value.trim(),
          accountId: $('#new-persona-account').value.trim(),
          roleIds: [...document.querySelectorAll('[data-new-persona-role]:checked')].map(
            (input) => input.dataset.newPersonaRole,
          ),
        }),
      });
      drafts.delete('create-persona-form');
      const contactId = created.contact?.contactid;
      if (contactId) {
        choosePersona(contactId);
        sessionPick = contactId;
      }
      await refresh();
      if (signIn && contactId) {
        notify(
          `Persona ${created.contact?.fullname ?? ''} created; signing this browser in as it through the portal ...`,
        );
        await signInThroughPortal(contactId);
      } else notify(`Persona ${created.contact?.fullname ?? ''} created.`);
    } else if (event.target.id === 'enrichment-form') {
      let plan;
      try {
        plan = parseJson($('#enrichment-plan').value);
      } catch {
        throw new Error('The enrichment plan must be a JSON array of table queries.');
      }
      if (button.value === 'run') {
        askConfirmation(
          'Run this enrichment plan?',
          'The connected browser reads the listed records from the selected reference origin. Complete results replace or merge into local tables in one change; open portal pages reload.',
          async () => {
            try {
              enrichmentReport = await request('/reference/enrich', {
                method: 'POST',
                body: stringifyJson({ plan }),
              });
            } catch (error) {
              enrichmentReport = error.details ?? { error: error.message };
              render();
              throw error;
            }
            await refresh();
            notify('Reference records imported into local state.');
          },
          'Run plan',
        );
      } else {
        try {
          enrichmentReport = await request('/reference/enrich/validate', {
            method: 'POST',
            body: stringifyJson({ plan }),
          });
        } catch (error) {
          enrichmentReport = error.details ?? { error: error.message };
          render();
          throw error;
        }
        render();
        notify('The plan is valid. No reference reads were made.');
      }
    } else if (event.target.id === 'shell-capture-form') {
      const path = $('#shell-page-path').value.trim();
      shellCapturePath = path;
      managedControlPath = $('#managed-control-path').value.trim();
      if (!/^\/(?!\/)/.test(path) || path.includes('\\')) throw new Error('Enter a portal-relative page path.');
      try {
        shellCaptureResult = await request('/assets/capture-shell', {
          method: 'POST',
          body: JSON.stringify({
            path,
            managedControlPath: managedControlPath || undefined,
          }),
        });
      } catch (error) {
        shellCaptureResult = error.details?.report || error.details || { error: error.message };
        render();
        throw error;
      }
      drafts.delete(event.target.id);
      await refresh();
      notify(
        `Page shell ${shellCaptureResult.applied === false ? 'not replaced' : 'replaced'}. Captured ${shellCaptureResult.captured?.length ?? 0} static files.${shellCaptureResult.complete === false ? ' Dependencies remain incomplete; inspect the capture report.' : ''}`,
        shellCaptureResult.complete === false,
      );
    } else if (event.target.id === 'snippet-composition-form') {
      await request('/assets/capture-snippet-composition', {
        method: 'POST',
        body: JSON.stringify({
          path: $('#composition-page').value.trim(),
          parentName: $('#composition-parent').value.trim(),
          childName: $('#composition-child').value.trim(),
        }),
      });
      drafts.delete(event.target.id);
      await refresh();
      notify('Observed composition verified against both local snippets.');
    } else if (event.target.id === 'asset-capture-form') {
      const paths = $('#asset-paths')
        .value.split(/\r?\n/)
        .map((item) => item.trim())
        .filter(Boolean);
      if (!paths.length || paths.some((item) => !/^\/(?!\/)/.test(item) || item.includes('\\')))
        throw new Error('Enter portal-relative static file paths, one per line.');
      const observingStylesheets = $('#observe-stylesheets')?.checked;
      if (observingStylesheets && paths.some((item) => !item.endsWith('.css')))
        throw new Error('Stylesheet observations require mapped CSS paths only.');
      const result = await request(observingStylesheets ? '/assets/capture-stylesheets' : '/assets/capture', {
        method: 'POST',
        body: JSON.stringify({ paths }),
      });
      drafts.delete(event.target.id);
      await refresh();
      const failures = result.failures || result.errors || [];
      const captured = result.captured?.length ?? (failures.length ? 0 : paths.length);
      const describeFailure = (item) => `${item.path || ''} ${item.message || item}`;
      const failureText = failures.length
        ? ` ${failures.length} failed: ${failures.map(describeFailure).join('; ')}`
        : '';
      const countOf = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;
      notify(
        `Captured ${countOf(captured, 'file')} for ${countOf(paths.length, 'requested path')}.${failureText}`,
        failures.length > 0,
      );
    } else {
      await request('/live/connect', {
        method: 'POST',
        body: JSON.stringify({ cdpUrl: $('#cdp-url').value.trim() }),
      });
      drafts.delete(event.target.id);
      await refresh();
      notify('Authenticated browser connected.');
    }
  } catch (error) {
    setButtonPending(button, false, true);
    notify(error.message, true);
  } finally {
    setButtonPending(button, false);
  }
});

// ---- Health (the infrastructure dashboard): GET /__sim/api/dashboard, polled every 5 s while visible and active;
// Power Pages hosts also refetch on the SSE `reload` event. A 404 (older host) hides the view.
const REFRESH_NOW =
  '<button class="ui-button ui-small" type="button" id="dashboard-refresh" data-dashboard-refresh>Refresh now</button>';
function dashboardModule() {
  let payload = null,
    previousActivity = null,
    problem = null,
    timer = 0,
    events = null,
    selected = null,
    preflight = null,
    preflightError = '',
    lastSnapshot = null,
    roundController = null,
    // The trace stats of the banner's errors and p95 (hosts that serve /trace), and whether the tiles show graphs.
    stats = null,
    expanded = false,
    // The tile graphs while expanded: stats-route timelines per tile and findings over time.
    timelines = null,
    timelineRevision = 0;
  const history = []; // ring of earlier activity snapshots, oldest first (sparklines)
  // The open drawer's nodes and the node payload they show: a poll re-render re-attaches them unchanged, so
  // focus (restored by id in render()) and the drawer's scroll position survive while the node's facts did not change.
  let drawer = null;
  let held = null; // the focus and scroll position of the open drawer while a render replaces the content
  const route = '/_sim/api/dashboard';
  const active = () => activeView === 'health';
  function dashboardResponseProblem(response, body) {
    if (response.status === 503) {
      problem = { starting: true };
      return true;
    }
    if (response.ok) return false;
    problem = {
      error:
        typeof body?.error === 'string'
          ? body.error
          : (body?.error?.message ?? `The dashboard answered HTTP ${response.status}.`),
    };
    return true;
  }
  function rememberDashboardActivity() {
    previousActivity = payload?.activity ?? null;
    if (previousActivity) {
      history.push(previousActivity);
      if (history.length > 12) history.shift();
    }
  }
  // One round at a time (ADM-7): a request made during a pending round shares one follow-up round, run when it settles.
  let pendingRound = null;
  let followUp = false;
  function fetchPayload() {
    if (pendingRound) {
      followUp = true;
      return pendingRound;
    }
    pendingRound = fetchRound().finally(() => {
      pendingRound = null;
      const again = followUp && active();
      followUp = false;
      if (again) void fetchPayload();
    });
    return pendingRound;
  }
  function snapshotOf(body) {
    const minutes = Math.floor((Date.now() - Date.parse(body.runtime.startedAt)) / 60_000);
    return JSON.stringify([
      { ...body, generatedAt: undefined, runtime: { ...body.runtime, uptimeMs: undefined } },
      previousActivity,
      stats?.roots?.failed,
      stats?.roots?.p95,
      minutes,
    ]);
  }
  async function fetchRound() {
    const controller = new AbortController();
    roundController = controller;
    const deadline = AbortSignal.timeout(30_000);
    const signal = AbortSignal.any([controller.signal, deadline]);
    try {
      const response = await fetch(API + '/dashboard', {
        signal,
        cache: 'no-store',
        headers: { accept: 'application/json' },
      });
      const body = await response.json().catch(() => ({}));
      if (controller.signal.aborted) return;
      if (response.status === 404) {
        probes.set(probeUrl(route), false);
        stop();
        if (active()) location.hash = 'home';
        return;
      }
      if (dashboardResponseProblem(response, body)) {
        if (active()) render();
        return;
      }
      await showSnapshot(body, signal, controller.signal);
    } catch (error) {
      if (controller.signal.aborted) return;
      problem = { error: deadline.aborted ? 'The Health request timed out.' : error.message };
      if (active()) render();
    } finally {
      if (roundController === controller) roundController = null;
    }
  }
  async function showSnapshot(body, signal, stopSignal) {
    if (!body.runtime || !Array.isArray(body.nodes) || !Array.isArray(body.edges) || !body.activity)
      throw new Error('The runtime returned an incomplete Health snapshot.');
    const nextStats = hasRoute('/_sim/api/trace') ? await request('/trace/stats', { signal }).catch(() => null) : null;
    if (stopSignal.aborted) return;
    rememberDashboardActivity();
    payload = { ...body, generatedAt: new Date().toISOString() };
    stats = nextStats;
    const signature = snapshotOf(body);
    const redraw = Boolean(problem) || lastSnapshot !== signature;
    lastSnapshot = signature;
    problem = null;
    const revision = timelineRevision;
    if (expanded && redraw) {
      const answer = await fetchTimelines(signal);
      if (stopSignal.aborted) return;
      if (revision === timelineRevision) timelines = answer;
    }
    if (active() && redraw) render();
    else if (active()) {
      const freshness = document.querySelector('[data-dashboard-freshness]');
      if (freshness) freshness.textContent = 'Updated at ' + new Date(payload.generatedAt).toLocaleTimeString();
    }
  }
  /** Each tile's activity counts per bucket since the runtime started, and the findings per bucket. */
  async function fetchTimelines(signal) {
    const range = timelineRange(payload?.runtime?.startedAt);
    if (!range) return { reason: 'the runtime reports no start time' };
    const span = `&from=${range.from}&to=${range.to}&bucketMs=${range.bucketMs}`;
    const traced = hasRoute('/_sim/api/trace');
    const series = Object.fromEntries(
      await Promise.all(
        KPIS.filter((kpi) => kpi.timeline).map(async (kpi) => [
          kpi.key,
          traced
            ? await request(`/trace/stats?${kpi.timeline}${span}`, { signal })
                .then((answer) => answer.timeline.map((bucket) => bucket.count))
                .catch(() => null)
            : null,
        ]),
      ),
    );
    const findings = hasRoute('/_sim/api/diagnostics')
      ? await request('/diagnostics', { signal })
          .then((answer) => findingsTimeline(answer.diagnostics, range))
          .catch(() => null)
      : null;
    return { bucketMs: range.bucketMs, series, findings };
  }
  function stop() {
    clearInterval(timer);
    timer = 0;
    events?.close();
    events = null;
    roundController?.abort();
    selected = null;
    drawer = null;
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && active() && timer) void fetchPayload();
  });
  function preflightResult() {
    const previousResult = preflight ? ' Showing the previous result.' : '';
    const errorNotice = preflightError ? kit.notice(`Preflight failed: ${preflightError}${previousResult}`, 'bad') : '';
    const heading = `<div id="dashboard-preflight-summary" tabindex="-1">${errorNotice}`;
    if (!preflight) return errorNotice ? heading + '</div>' : '';
    const summary = preflight.summary ?? {};
    const statusCell = (item) => {
      let tone = 'warn';
      if (item.status === 'satisfied') tone = 'ok';
      else if (item.blocking) tone = 'bad';
      const badge = kit.badge(item.status, tone);
      return item.blocking ? `${badge} ${kit.badge('blocking', 'bad')}` : badge;
    };
    const filters = preflight.scope?.requires ?? [];
    const scope = filters.length ? filters.join(', ') : 'All requirements';
    return (
      heading +
      kit.notice(
        `${summary.total ?? 0} requirements · ${summary.blocking ?? 0} blocking${preflight.scope?.strict ? ' (strict)' : ''}.`,
        summary.blocking ? 'bad' : 'ok',
      ) +
      `<p class="muted source-path">Scope: ${escape(scope)}</p></div>` +
      pagedTable('dashboard-preflight', preflight.requirements ?? [], {
        search: true,
        text: (item) => `${item.id} ${item.kind} ${item.status} ${item.message ?? ''}`,
        caption: 'Preflight requirements',
        emptyText: 'No requirement matched.',
        columns: [
          { label: 'Requirement', render: (item) => `<code>${escape(item.id)}</code>` },
          { label: 'Kind', render: (item) => escape(item.kind ?? '') },
          {
            label: 'Status',
            render: statusCell,
          },
          { label: 'Detail', render: (item) => escape(item.message ?? item.resolution?.level ?? '') },
        ],
      })
    );
  }
  function select(id, focusDrawer) {
    selected = id;
    render();
    if (focusDrawer) document.getElementById('dashboard-drawer')?.focus();
  }
  function close() {
    const id = selected;
    selected = null;
    render();
    document.querySelector(`[data-node="${CSS.escape(id ?? '')}"]`)?.focus();
  }
  function runPreflight(event) {
    event.preventDefault();
    const form = event.target,
      button = event.submitter ?? document.getElementById('dashboard-preflight-submit');
    if (!setButtonPending(button, true)) return;
    const query = new URLSearchParams();
    for (const requirement of form.elements.requires.value
      .trim()
      .split(/[\s,]+/)
      .filter(Boolean))
      query.append('requires', requirement);
    if (form.elements.strict.checked) query.set('strict', 'true');
    browserFor('dashboard-preflight').page = 1;
    request(`/preflight?${query}`)
      .then((report) => {
        preflight = report;
        preflightError = '';
        setButtonPending(button, false);
      })
      .catch((error) => {
        preflightError = error.message;
        setButtonPending(button, false, true);
        setButtonPending(button, false);
      })
      .finally(() => {
        if (!active()) return;
        render();
        if (!selected) document.getElementById('dashboard-preflight-summary')?.focus();
      });
  }
  function expandDashboard() {
    expanded = !expanded;
    const revision = ++timelineRevision;
    timelines = null;
    render();
    document.querySelector('[data-dashboard-expand]')?.focus();
    if (expanded)
      void fetchTimelines(AbortSignal.timeout(20_000)).then((answer) => {
        if (revision !== timelineRevision) return;
        timelines = answer;
        if (active()) render();
      });
  }
  const scrolledIn = (modal) => [modal, modal.querySelector('#dashboard-drawer')];
  const DRAWER_CONTROLS = 'a[href], button, summary';
  /** Puts the focus and scroll position of the drawer before the render back, also when its facts were built again. */
  function restoreDrawer(modal) {
    if (!held) return;
    const { modal: previous, focused, scroll } = held;
    if (previous !== modal && previous.querySelector('#dashboard-drawer')?.dataset.nodeDetail !== selected) return;
    const facts = (item) => [item.tagName, item.id, item.getAttribute('href'), item.textContent].join('\n');
    if (focused === previous) modal.focus({ preventScroll: true });
    else if (focused) {
      const target = modal.contains(focused)
        ? focused
        : [...modal.querySelectorAll(DRAWER_CONTROLS)].find((item) => facts(item) === facts(focused));
      (target ?? modal.querySelector('#dashboard-drawer-close')).focus({ preventScroll: true });
    }
    for (const [index, item] of scrolledIn(modal).entries()) item.scrollTop = scroll[index];
  }
  function buildDashboardModal(node, docs) {
    const modal = document.createElement('dialog');
    modal.className = 'dm-node-modal';
    modal.setAttribute('aria-labelledby', 'dashboard-node-detail-title');
    modal.addEventListener('cancel', (event) => {
      event.preventDefault();
      close();
    });
    modal.innerHTML = renderNodeDetail(node, docs, { kit, icons, payload }) + panelHelp('health.drawer', 'these facts');
    // Resolve old view addresses before displaying the link's destination in the drawer.
    for (const link of modal.querySelectorAll('.ui-drawer-actions a[href^="#"]')) {
      const target = redirectHash(link.getAttribute('href'));
      if (target !== null) link.setAttribute('href', `#${target}`);
      link.textContent = `Open ${viewLabel(link.getAttribute('href').slice(1).split(/[/?]/)[0])} →`;
    }
    modal.querySelector('#dashboard-drawer h3').id = 'dashboard-node-detail-title';
    modal.querySelector('[data-drawer-close]').id = 'dashboard-drawer-close';
    return modal;
  }
  return {
    id: 'health',
    label: 'Health',
    icon: '◉',
    hosts: BOTH,
    requires: [route],
    async load() {
      if (!timer)
        timer = setInterval(() => {
          if (document.visibilityState === 'visible' && active()) void fetchPayload();
        }, 5000);
      if (powerPages() && hasRoute('/_sim/events') && !events && typeof EventSource === 'function') {
        events = new EventSource('/__sim/events');
        events.addEventListener('reload', () => {
          if (document.visibilityState === 'visible') void fetchPayload();
        });
      }
      await fetchPayload();
    },
    leave: stop,
    render(context) {
      const head = kit.pageChrome({
        breadcrumb: { section: groupOf('health'), page: 'Health' },
        help: aboutOf('health'),
        // While there is no payload (starting, an error) Refresh now sits in the toolbar row; then the hero carries it.
        actions: payload ? '' : REFRESH_NOW,
      });
      let notices = '';
      if (problem?.starting)
        notices = kit.notice(
          'The runtime is still starting. This view keeps polling and fills in once the organization is ready.',
          'info',
        );
      else if (problem?.error)
        notices = kit.notice(`Could not refresh Health. ${problem.error} Use Refresh now to try again.`, 'bad');
      if (!payload)
        return head + notices + (problem ? '' : '<p role="status" class="muted">Loading the system map…</p>');
      return (
        head +
        notices +
        renderDashboard(payload, {
          mode: 'live',
          docs: context.docs(),
          previousActivity,
          history,
          help: HELP,
          kit,
          icons,
          parts: { guide: false },
          arrangement: 'health',
          // The hero carries the page's action.
          actions: REFRESH_NOW,
          stale: Boolean(problem),
          stats,
          expanded,
          timelines: expanded ? (timelines ?? { loading: true }) : null,
          preflight,
          site: state?.status?.site ?? null,
        })
      );
    },
    // Replacing the content closes the drawer, which loses the focus and the scroll position inside it.
    replacing() {
      const modal = drawer?.modal;
      const focused = modal?.open && modal.contains(document.activeElement) ? document.activeElement : null;
      held = modal?.open ? { modal, focused, scroll: scrolledIn(modal).map((item) => item.scrollTop) } : null;
    },
    mounted(context) {
      const node = payload?.nodes?.find((item) => item.id === selected);
      const slot = document.getElementById('dashboard-node-detail');
      const key = node ? JSON.stringify([node, nodeActivity(node, payload), payload.edges]) : null;
      if (slot && node) {
        if (drawer?.key !== key) drawer = { key, modal: buildDashboardModal(node, context.docs()) };
        const { modal } = drawer;
        if (modal.open) modal.close();
        slot.replaceChildren(modal);
        modal.showModal();
        restoreDrawer(modal);
      }
      held = null;
      if (!node) {
        if (selected) slot?.closest('details')?.querySelector('summary')?.focus();
        selected = null;
        drawer = null;
      }
      const result = document.getElementById('dashboard-preflight-result');
      if (result) {
        result.innerHTML = preflightResult();
        placeTableDrawers(result);
      }
    },
    handle(context, event) {
      const node = event.target.closest?.('[data-node]');
      if (event.type === 'click' && node) {
        select(node.dataset.node, true);
        return true;
      }
      if (event.type === 'click' && event.target.closest('[data-drawer-close]')) {
        close();
        return true;
      }
      if (event.type === 'click' && event.target.closest('[data-dashboard-expand]')) {
        expandDashboard();
        return true;
      }
      if (event.type === 'click' && event.target.closest('[data-dashboard-refresh]')) {
        void fetchPayload();
        return true;
      }
      if (event.type === 'submit' && event.target.id === 'dashboard-preflight') {
        runPreflight(event);
        return true;
      }
      return false;
    },
  };
}

applyRoute(activeView, parseHash().params, parseHash().segments);
await refresh();
