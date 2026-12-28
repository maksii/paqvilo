import { createLookupDialog } from './lookup-dialog.mjs';
import { decodeModelDrivenProvenance } from './provenance-transport.mjs';
import { renderControl, hasControl } from './controls.mjs';
import { icon, navigationIcon, columnIcon } from './icons.mjs';
import { createFormClientRuntime, evaluateRibbonRules, pageRequest, webResourcePage } from './client-runtime.mjs';
import { renderPcfDataset } from './pcf-runtime.mjs';
import { createModelDrivenProvenanceRegistry, modelDrivenKey, modelDrivenControlKey } from './provenance-registry.mjs';
import { createGestureTrace } from '../trace-gesture.js';
import { clientDate, isCalendarDate, isDateOnlyFormat } from '../date-only-format.mjs';
import { dateText } from './date-control.mjs';

const totalLabel = (result) => `${result.total}${result.totalLimitExceeded ? '+' : ''}`;

const provenance = createModelDrivenProvenanceRegistry(document);
provenance.install();
const modelBinding = (kind, id, extra = {}) => ({
  key: modelDrivenKey(kind, id),
  kind,
  name: String(id ?? ''),
  ...extra,
});
const provenanceFormId = () => (formId === 'generated' ? `${table.entity}:generated` : formId);
const viewBinding = (source, id) =>
  modelBinding(
    'view',
    source.views?.find((view) => view.id === id)?.source === 'generated' ? `${source.entity}:${id}` : id,
    { entity: source.entity },
  );
const modelContexts = () => [
  ...(table?.entity ? [modelBinding('table', table.entity)] : []),
  ...(formId && !current ? [modelBinding('form', provenanceFormId())] : []),
  ...(current && query.view ? [viewBinding(table, query.view)] : []),
];
function bindModel(
  node,
  binding,
  {
    context = modelContexts(),
    facts = [],
    lifetime = 'ui',
    coverage = 'subtree',
    lease,
    sourceRefs = renderSourceRefs(binding.key),
    availability = [...(table?.provenanceAvailability ?? []), ...(catalogue?.provenanceAvailability ?? [])],
  } = {},
) {
  provenance.bind(
    node,
    { owner: binding, context, facts, lifetime, coverage, sourceKeys: [binding.key], sourceRefs, availability },
    lease,
  );
  return node;
}
const renderSourceRefs = (key) =>
  [...(table?.provenanceRefs ?? []), ...(catalogue?.provenanceRefs ?? [])].filter((ref) => ref.componentKey === key);
const controlBinding = (cell, region = 'body') => ({
  key: modelDrivenControlKey(provenanceFormId(), cell.sourceControl ?? cell.id ?? cell.name, region),
  kind: cell.subgrid ? 'subgrid' : 'control',
  name: cell.sourceControl?.id ?? cell.id ?? cell.name,
  formId,
  controlId: cell.sourceControl?.id ?? cell.id,
  uniqueId: cell.sourceControl?.uniqueId,
  region,
  ...(cell.name ? { attribute: cell.name } : {}),
});

const $ = (selector) => document.querySelector(selector);
const esc = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char],
  );
const csrf = $('meta[name="mirage-csrf"]').content;
const gestureTrace = createGestureTrace();
// The shell's root (http.mjs fills the metas): every call of the app joins the page trace (docs/design/tracing.md).
function pageTraceHeaders() {
  return gestureTrace.headersFor({
    traceId: $('meta[name="mirage-trace-id"]')?.content,
    spanId: $('meta[name="mirage-trace-parent"]')?.content,
  });
}
// Keys whose last write failed: their value lives in this page only.
const unstored = new Set();
const storage = {
  get(key, fallback) {
    try {
      return JSON.parse(localStorage.getItem('mirage.apps.' + key)) ?? fallback;
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem('mirage.apps.' + key, JSON.stringify(value));
      unstored.delete(key);
    } catch {
      unstored.add(key); // Session remains usable when browser storage is unavailable.
    }
  },
  /** Another tab may have saved since this page read `current`: apply the one change to the stored value. */
  change(key, current, apply) {
    const value = apply(unstored.has(key) ? current : storage.get(key, current));
    storage.set(key, value);
    return value;
  },
};
let catalogue,
  app,
  table,
  current,
  query = {},
  selected = new Set(),
  record,
  initialRecord,
  recordCapabilities,
  etag,
  formId,
  activeTab,
  activeArea,
  activeNavigationItem,
  controls = [],
  dirty = false,
  pending = false,
  generation = 0,
  tabObserver,
  commandObserver,
  commandRevision = 0,
  staffIdentity,
  staffSession,
  staffSessionGeneration = 0,
  switchingStaff = false,
  staffSessionError = '';
let recent = storage.get('recent', []),
  pinned = storage.get('pinned', []);
let touchedFields = new Set();
// A save rebuilds the form's tab and section objects, so script-set layout is keyed by the item's id (a tab) or by its
// tab's id and name (a section, since sections of different tabs may share a name); an item without the id or name it
// needs keeps its own identity.
const layoutKey = (item, tab) => {
  if (item.sections) return item.id ? `tab:${item.id}` : item;
  return item.name && tab?.id ? `section:${tab.id}/${item.name}` : item;
};
// Tab and section visibility changed by client scripts, for the open form only (tab.setVisible, section.setVisible).
const layoutState = new Map();
const layoutVisible = (item, tab) =>
  layoutState.has(layoutKey(item, tab)) ? layoutState.get(layoutKey(item, tab)) : item.visible !== false;
const layoutLabels = new Map();
const layoutLabel = (item, tab) => layoutLabels.get(layoutKey(item, tab)) ?? item.label;
let loadedFormType = 1;
let clientRuntime,
  clientReady = Promise.resolve(),
  clientChanges = Promise.resolve(),
  requestingSave = false;
let gridSearchTimer, dialogLifetime, formLifetime, dismissPicker;
const clientControlState = new Map();
const formCellLayouts = new WeakMap();
function setFieldLock(label, locked) {
  let lock = label.querySelector('.field-lock');
  if (!locked) {
    lock?.remove();
    return;
  }
  if (!lock) {
    lock = document.createElement('span');
    lock.className = 'field-lock';
    lock.setAttribute('aria-hidden', 'true');
    lock.innerHTML = icon('lock');
    label.append(lock);
  }
}
function reflowSectionFields(host) {
  if (!host || ![...host.children].some((element) => formCellLayouts.get(element)?.row !== undefined)) return;
  const rows = [
    ...new Set(
      [...host.children]
        .filter((element) => !element.hidden && !formCellLayouts.get(element)?.spacer)
        .map((element) => formCellLayouts.get(element)?.row)
        .filter((row) => row !== undefined),
    ),
  ].sort((left, right) => left - right);
  for (const element of host.children) {
    const cell = formCellLayouts.get(element);
    if (cell?.row === undefined) continue;
    if (cell.spacer) element.hidden = cell.visible === false || !rows.includes(cell.row);
    const row = rows.indexOf(cell.row);
    if (row < 0) continue;
    const span = Math.max(
      1,
      rows.filter((index) => index >= cell.row && index < cell.row + (cell.rowspan ?? 1)).length,
    );
    const spanSuffix = span > 1 ? ' / span ' + span : '';
    element.style.gridRow = `${row + 1}${spanSuffix}`;
  }
}
const disposeControls = () => {
  for (const entry of controls) entry.control.destroy?.();
  controls = [];
};
// Script-set layout, labels, control state and form notifications end with the runtime that set them.
function clearClientState() {
  layoutState.clear();
  layoutLabels.clear();
  clientControlState.clear();
  $('#form-notifications')?.remove();
}
// keepRuntime: an in-place reload of the open form (save, data.refresh) keeps the client runtime and the script-set state,
// so scripts' contexts and the state they set continue; the reload itself does not replay the form's OnLoad.
function disposeClient({ keepRuntime = false } = {}) {
  dismissPicker?.(false);
  clearTimeout(gridSearchTimer);
  formLifetime?.abort();
  tabObserver?.disconnect();
  if (!keepRuntime) {
    clientRuntime?.destroy();
    clientRuntime = undefined;
    clearClientState();
  }
  $('#record-status')?.remove();
  disposeControls();
  clientReady = Promise.resolve();
  clientChanges = Promise.resolve();
}
const notice = (text, error = false) => {
  const element = $('#notice');
  element.textContent = text;
  element.hidden = !text;
  element.classList.toggle('error', error);
};
// A script's change to a tab, section or label is drawn with the next frame. Until that render is on screen the
// document says so (data-mirage-layout="pending"): the form a reader sees is not yet the one the script asked for.
let layoutRenders = 0;
function scheduleLayoutRender() {
  const runtime = clientRuntime;
  layoutRenders += 1;
  document.documentElement.dataset.mirageLayout = 'pending';
  requestAnimationFrame(async () => {
    try {
      if (runtime === clientRuntime && record) {
        captureDraft();
        await renderRecord();
      }
    } finally {
      layoutRenders -= 1;
      if (!layoutRenders) delete document.documentElement.dataset.mirageLayout;
    }
  });
}
function contentLoading(text) {
  document.documentElement.dataset.mirageAppState = 'loading';
  notice('');
  let status = $('#app-loading');
  if (!status) {
    status = document.createElement('div');
    status.id = 'app-loading';
    status.className = 'app-loading';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    $('#workspace').append(status);
  }
  status.textContent = text;
  $('#content').setAttribute('aria-busy', 'true');
  $('#content').inert = true;
  $('#commands').inert = true;
  $('#commands').classList.remove('busy');
  $('#commands').setAttribute('aria-busy', 'true');
}
function contentLoaded() {
  document.documentElement.dataset.mirageAppState = 'ready';
  $('#app-loading')?.remove();
  $('#content').setAttribute('aria-busy', 'false');
  $('#content').inert = false;
  $('#commands').inert = false;
  $('#commands').setAttribute('aria-busy', 'false');
}
function loadFailed(error, retry) {
  contentLoaded();
  $('#content').inert = true;
  $('#commands').inert = true;
  document.documentElement.dataset.mirageAppState = 'error';
  notice(error.message, true);
  if (retry) $('#notice').append(document.createTextNode(' '), button('Try again', retry));
}
const NO_APP_MODULE_MESSAGE =
  'This solution has no app module, so there is no table to open. Add an app module to the solution and reload this page.';
/** Without an app module the picker has nothing to choose, so it says so and the message says what to add. */
function showMissingApplication() {
  if (catalogue.apps.length)
    throw new Error('This application is not imported. Choose an available application above.');
  $('#apps').innerHTML = `<span>No application</span>${icon('chevron', 'chevron')}`;
  loadFailed(new Error(NO_APP_MODULE_MESSAGE));
}
async function api(path = '', options = {}) {
  // x-mirage-app keys the staff session's mobile offline copy: while offline, the shell's records come from it.
  const response = await fetch('/_apps/api' + (path || '/index'), {
    ...options,
    headers: {
      'content-type': 'application/json',
      ...pageTraceHeaders(),
      'x-sim-csrf': csrf,
      'x-mirage-provenance-format': '1',
      ...(app?.id ? { 'x-mirage-app': app.id } : {}),
      ...options.headers,
    },
  });
  gestureTrace.noteAnswer(response);
  const body = await response.json();
  if (
    response.ok &&
    offlineState?.mode === 'offline' &&
    path.startsWith('/tables/') &&
    options.method &&
    options.method !== 'GET'
  )
    loadOffline().catch(() => {});
  if (!response.ok) {
    const code = body.error?.code,
      errorCode = (() => {
        if (typeof code === 'number') return code;
        if (/^0x[\da-f]+$/i.test(code ?? '')) return Number.parseInt(code, 16);
        return undefined;
      })();
    throw Object.assign(new Error(body.error?.message ?? `Request failed (${response.status}).`), {
      status: response.status,
      code,
      ...(Number.isFinite(errorCode) ? { errorCode } : {}),
    });
  }
  return !path || path === '/index' || path.startsWith('/metadata/') ? decodeModelDrivenProvenance(body) : body;
}
async function ensureMetadata(entity, { signal, refresh = false } = {}) {
  const owner = catalogue;
  if (!Object.hasOwn(owner.tables, entity)) return undefined;
  const candidate = owner.tables[entity];
  if (!candidate || (!refresh && candidate.metadata !== 'lazy')) return candidate;
  const result = await api('/metadata/' + encodeURIComponent(entity), { signal });
  // Only replace an imported own entry; defining its data property cannot invoke
  // an inherited setter for a route- or client-supplied table name.
  if (owner === catalogue)
    Object.defineProperty(owner.tables, entity, {
      value: result,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  return result;
}
async function staffRequest(options = {}) {
  const response = await fetch('/_sim/api/dataverse/session', {
    ...options,
    headers: { 'content-type': 'application/json', 'x-sim-csrf': csrf },
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error?.message ?? 'Staff session unavailable.');
  if (body.current?.kind === 'unavailable') throw Object.assign(new Error(body.current.message), { session: body });
  return body;
}
function renderStaffSession(session) {
  staffSession = session;
  staffSessionError = '';
  staffIdentity = session.current?.kind === 'staff' ? session.current.id : 'local-admin';
  const profile = $('#staff-profile');
  profile.textContent =
    session.current?.kind === 'staff'
      ? (session.current.name ?? '')
          .split(/\s+/)
          .map((word) => word[0])
          .slice(0, 2)
          .join('')
          .toUpperCase() || '#'
      : '#';
  profile.title = `${session.current?.name ?? 'Local administrator'} · ${session.current?.kind === 'staff' ? (session.current.roles ?? []).join(', ') || 'No roles' : 'Explicit local development administrator'}`;
}
async function loadStaffSession() {
  const token = ++staffSessionGeneration;
  try {
    const session = await staffRequest();
    if (token !== staffSessionGeneration) return false;
    renderStaffSession(session);
    return true;
  } catch (error) {
    if (token !== staffSessionGeneration) return false;
    staffSession = error.session;
    staffIdentity = undefined;
    staffSessionError = error.message;
    $('#staff-profile').title = 'Staff session unavailable. Select an identity explicitly.';
    notice(error.message, true);
    return false;
  }
}
async function staffProfile() {
  if (switchingStaff) return;
  await loadStaffSession();
  const body = document.createElement('div');
  body.innerHTML = `<p><strong>${esc(staffSession?.current?.name ?? 'Staff session unavailable')}</strong></p><p>${esc(staffSessionError || (staffSession?.current?.roles ?? []).join(', ') || 'No roles')}</p><p>Staff roles and field security apply to model-driven reads and changes. Local administrator is an explicit development bypass. Portal personas and API application tokens are separate.</p><label for="staff-actor">Organization staff</label>`;
  const select = document.createElement('select');
  select.id = 'staff-actor';
  select.add(new Option('Local administrator', 'local-admin'));
  for (const user of staffSession?.users ?? [])
    select.add(new Option(`${user.name} · ${(user.roles ?? []).join(', ') || 'No roles'}`, user.id));
  if (!staffIdentity) {
    select.add(new Option('Select an identity', ''));
    select.value = '';
  } else select.value = staffIdentity;
  body.append(select);
  const administration = document.createElement('p');
  administration.innerHTML = '<a href="/_sim/#dataverse">Manage organization identities</a>';
  body.append(administration);
  dialog('Staff profile', body, [
    ['Close', closeDialog],
    [
      'Use identity',
      async () => {
        const selection = select.value;
        if (!selection) return;
        closeDialog();
        if (!(await canLeave())) return;
        switchingStaff = true;
        const token = ++staffSessionGeneration;
        generation++;
        disposeClient();
        dirty = false;
        record = null;
        initialRecord = undefined;
        recordCapabilities = undefined;
        current = null;
        $('#commands').replaceChildren();
        $('#content').replaceChildren();
        $('#navigation').replaceChildren();
        contentLoading('Switching staff identity…');
        try {
          const session = await staffRequest(
            selection === 'local-admin'
              ? { method: 'DELETE' }
              : { method: 'POST', body: JSON.stringify({ userId: selection }) },
          );
          if (token !== staffSessionGeneration) return;
          renderStaffSession(session);
          catalogue = await api();
          await loadRoute({ identityChange: true });
        } catch (error) {
          loadFailed(error, staffProfile);
        } finally {
          switchingStaff = false;
        }
      },
      true,
    ],
  ]);
}
// Mobile offline (offline.mjs): an app with an offline profile shows an Online/Offline toggle; its dialog switches the
// staff session's mode, syncs and lists the queue, conflicts and sync errors. Scripts see the mode through
// Xrm.WebApi.offline and globalContext.client; the shell's grids, forms and subgrids read and write the same copy.
let offlineState = null,
  offlineTimer,
  offlineGeneration = 0;
const offlineApi = (body) => api('/offline', { method: 'POST', body: JSON.stringify({ app: app.id, ...body }) });
function offlineHost() {
  if (!app?.offlineProfiles?.length) return undefined;
  return {
    isOffline: () => offlineState?.mode === 'offline',
    tables: () => (offlineState?.tables ?? []).map((entry) => entry.entity),
    request: async (body) => {
      const result = await offlineApi(body);
      if (['create', 'update', 'delete'].includes(body.action)) loadOffline().catch(() => {});
      return result;
    },
  };
}
function renderOffline() {
  let toggle = $('#offline-mode');
  clearTimeout(offlineTimer);
  if (!app?.offlineProfiles?.length) {
    toggle?.remove();
    return;
  }
  if (!toggle) {
    toggle = document.createElement('button');
    toggle.id = 'offline-mode';
    toggle.type = 'button';
    $('#staff-profile').before(toggle);
    toggle.addEventListener('click', () => runButton(toggle, offlineDialog));
  }
  const offline = offlineState?.mode === 'offline',
    pending = offlineState?.queue?.length ?? 0,
    problems = (offlineState?.conflicts?.length ?? 0) + (offlineState?.errors?.length ?? 0);
  const pendingText = pending ? ' · ' + pending + ' pending' : '',
    problemText = problems ? ' · ' + problems + ' sync issues' : '';
  toggle.textContent = `${offline ? 'Offline' : 'Online'}${pendingText}${problemText}`;
  toggle.setAttribute('aria-pressed', String(offline));
  toggle.dataset.mode = offline ? 'offline' : 'online';
  toggle.title = offlineState?.error ?? offlineTitle();
  // The sync interval is how often a connected device syncs.
  if (!offline && offlineState?.nextSync)
    offlineTimer = setTimeout(
      () => offlineAction({ action: 'sync' }).catch((error) => notice(error.message, true)),
      Math.max(1000, Date.parse(offlineState.nextSync) - Date.now()),
    );
}
function offlineTitle() {
  const profile = offlineState?.profile ?? '';
  const profileText = `${profile}`;
  const lastSync = offlineState?.lastSync;
  const syncText = lastSync ? ` · last sync ${lastSync}` : ' · not synced';
  return `Mobile offline profile ${profileText}${syncText}`;
}
async function loadOffline() {
  const token = ++offlineGeneration,
    owner = app;
  if (!app?.offlineProfiles?.length) {
    offlineState = null;
    renderOffline();
    return;
  }
  try {
    const result = await api('/offline?app=' + encodeURIComponent(owner.id));
    if (token !== offlineGeneration || owner !== app) return;
    offlineState = result;
  } catch (error) {
    if (token !== offlineGeneration || owner !== app) return;
    offlineState = { error: error.message };
  }
  renderOffline();
}
async function offlineAction(body) {
  const token = ++offlineGeneration,
    owner = app;
  const result = await offlineApi(body);
  if (token !== offlineGeneration || owner !== app) return result;
  offlineState = result;
  renderOffline();
  return offlineState;
}
async function offlineDialog() {
  await loadOffline();
  const state = offlineState ?? {},
    offline = state.mode === 'offline';
  const list = (title, rows, line) => {
    if (!rows?.length) return '';
    const items = rows.map((row) => '<li>' + esc(line(row)) + '</li>').join('');
    return `<h3>${esc(title)}</h3><ul>${items}</ul>`;
  };
  const body = document.createElement('div');
  const description = () => {
    if (state.error != null) return state.error;
    if (state.lastSync) return 'Last sync ' + state.lastSync;
    return 'Not synchronized.';
  };
  body.innerHTML =
    `<p><strong>${esc(state.profile ?? 'Mobile offline')}</strong> · ${offline ? 'Offline' : 'Online'}</p><p>${esc(description())}</p>` +
    list('Available offline', state.tables, (row) => {
      const interval = row.syncIntervalMinutes ? `, sync every ${row.syncIntervalMinutes} minutes` : '';
      return `${row.entity}: ${row.rows} rows${interval}`;
    }) +
    list('Pending changes', state.queue, (row) => `${row.operation} ${row.entity} ${row.id}`) +
    list('Sync conflicts', state.conflicts, (row) => `${row.operation} ${row.entity} ${row.id}: ${row.message}`) +
    list('Sync errors', state.errors, (row) => `${row.operation} ${row.entity} ${row.id}: ${row.message}`) +
    list('Not evaluated', state.gaps, (row) => `${row.entity ?? 'profile'}: ${row.reason}`);
  dialog('Mobile offline', body, [
    ['Close', closeDialog],
    ...(offline
      ? []
      : [
          [
            'Sync now',
            async () => {
              closeDialog();
              await offlineAction({ action: 'sync' });
            },
          ],
        ]),
    // The page reloads from the other data source (the server or the offline copy).
    [
      offline ? 'Go online' : 'Go offline',
      async () => {
        closeDialog();
        if (!(await canLeave())) return;
        await offlineAction({ action: 'mode', mode: offline ? 'online' : 'offline' });
        await loadRoute();
      },
      true,
    ],
  ]);
}
const capability = (operation, source = recordCapabilities ?? table?.capabilities) => source?.[operation] !== false;
function controlDisabled(cell, field, requested) {
  const mode = record?.[table.idColumn] ? 'update' : 'create';
  return Boolean(
    (requested ?? (loadedFormType === 4 || cell?.disabled)) ||
    field?.isPrimaryId ||
    field?.[mode === 'update' ? 'validForUpdate' : 'validForCreate'] === false ||
    !capability(mode) ||
    recordCapabilities?.fields?.[field?.name]?.[mode] === false,
  );
}
const capabilityReason = (source) =>
  source?.reason ?? 'Your staff role or the configured DATA ownership does not allow this operation.';
const appComponents = (type, components) => {
  const ids = new Set(
    (app?.components ?? [])
      .filter((component) => component.type === type)
      .map((component) =>
        String(component.id ?? '')
          .replace(/[{}]/g, '')
          .toLowerCase(),
      ),
  );
  const matching = components.filter((component) => ids.has(String(component.id).replace(/[{}]/g, '').toLowerCase()));
  return matching.length ? matching : components;
};
const appForms = () => appComponents(60, table.forms);
const preferredFormKey = () => `form.${app.id}.${table.entity}`;
const rememberForm = (id) => storage.set(preferredFormKey(), id);
const appViews = () => appComponents(26, table.views);
function commandUnavailable(command) {
  if (!command.supported) return command.reason ?? 'This exported command is not supported locally.';
  if (catalogue.clientExtensions?.trusted !== true)
    return 'Trust local Solution client extensions in configuration to run this command.';
  const handlers = [
    ...command.actions,
    ...(command.enableRules ?? []).flatMap((rule) => rule.clauses.filter((clause) => clause.type === 'CustomRule')),
  ];
  const missing = handlers.find(
    (action) =>
      !catalogue.clientExtensions.resources?.some(
        (resource) =>
          resource.type === 'script' && resource.name === String(action.library ?? '').replace(/^\$webresource:/i, ''),
      ),
  );
  return missing ? `Import the command's JavaScript WebResource (${missing.library}) to run it locally.` : undefined;
}
const tablePath = (entity = table.entity, id) =>
  '/tables/' + encodeURIComponent(entity) + (id ? '/' + encodeURIComponent(id) : '');
function button(
  label,
  action,
  { disabled = false, title, className = '', iconName, iconOnly = false, chevron = false } = {},
) {
  const iconForLabel = {
    '⌂  Home': 'home',
    '＋ New': 'add',
    '＋ New related record': 'add',
    '↻ Refresh': 'refresh',
    '↻ Refresh related records': 'refresh',
    '▣ Save': 'save',
    '← Back': 'back',
    '▥ Edit columns': 'columns',
    '▽ Edit filters': 'filter',
    'Save & Close': 'saveClose',
    Delete: 'delete',
    'Show Chart': 'chart',
    'Visualize this view': 'powerbi',
    'Email a Link': 'email',
    Flow: 'flow',
    'Run Report': 'report',
    Share: 'share',
    Pin: 'pin',
    Unpin: 'pin',
  };
  const text = label.replace(/^(?:⌂\s+|＋\s+|↻\s+|▣\s+|←\s+|▥\s+|▽\s+)/, '');
  const graphic = iconName ?? iconForLabel[label];
  const element = document.createElement('button');
  element.type = 'button';
  element.innerHTML =
    (graphic ? icon(graphic) : '') +
    (iconOnly ? '' : `<span>${esc(text)}</span>`) +
    (chevron ? icon('chevron', 'chevron') : '');
  if (iconOnly) element.setAttribute('aria-label', text);
  element.disabled = disabled;
  element.className = className;
  if (title) element.title = title;
  if (action) element.addEventListener('click', () => runButton(element, action));
  return element;
}
async function runButton(element, action) {
  if (element.disabled || element.getAttribute('aria-busy') === 'true') return;
  const wasDisabled = element.disabled;
  element.disabled = true;
  element.setAttribute('aria-busy', 'true');
  try {
    await run(action);
  } finally {
    element.removeAttribute('aria-busy');
    // Solution actions own their state after a rule refresh, including a still pending evaluation.
    if (element.isConnected && !element.dataset.solutionCommand) element.disabled = wasDisabled;
  }
}
async function run(action) {
  try {
    await action();
  } catch (error) {
    notice(error.message, true);
  }
}
function dialog(title, content, actions) {
  dismissPicker?.(false);
  dialogLifetime?.abort();
  dialogLifetime = new AbortController();
  const lifetime = dialogLifetime;
  const element = $('#dialog');
  if (element.open) element.close();
  element.className = '';
  element.replaceChildren();
  element.addEventListener('cancel', () => queueMicrotask(() => lifetime.abort()), {
    once: true,
    signal: lifetime.signal,
  });
  element.addEventListener(
    'keydown',
    (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeDialog();
      }
    },
    { signal: lifetime.signal },
  );
  const heading = document.createElement('h2');
  heading.id = 'dialog-title';
  heading.textContent = title;
  const body = document.createElement('div');
  body.className = 'dialog-body';
  if (typeof content === 'string') body.innerHTML = content;
  else body.append(content);
  const footer = document.createElement('div');
  footer.className = 'dialog-actions';
  element.append(heading, body, footer);
  for (const [name, action, primary] of actions)
    footer.append(button(name, action, { className: primary ? 'primary' : 'secondary' }));
  element.showModal();
  return element;
}
const closeDialog = () => {
  dismissPicker?.(false);
  dialogLifetime?.abort();
  $('#dialog').close();
};
// Pickers are anchored to the activating control and release document listeners on
// dismissal or route changes. The menu uses roving focus rather than a browser select.
function picker(trigger, choices, { label, selected, choose, search = false, menuClass = '' } = {}) {
  dismissPicker?.(false);
  const lifetime = new AbortController(),
    menu = document.createElement('div');
  menu.className = `shell-picker ${menuClass}`;
  menu.id = 'shell-picker';
  menu.setAttribute('role', menuClass === 'column-picker' ? 'menu' : 'dialog');
  menu.setAttribute('aria-label', search ? 'View Options' : label);
  trigger.setAttribute('aria-expanded', 'true');
  trigger.setAttribute('aria-controls', menu.id);
  const close = (focus = true) => {
    lifetime.abort();
    menu.remove();
    trigger.setAttribute('aria-expanded', 'false');
    trigger.removeAttribute('aria-controls');
    if (dismissPicker === close) dismissPicker = undefined;
    if (focus && trigger.isConnected) trigger.focus();
  };
  dismissPicker = close;
  const list = document.createElement('div');
  list.className = 'picker-options';
  list.setAttribute('role', menuClass === 'column-picker' ? 'presentation' : 'menu');
  if (menuClass !== 'column-picker') list.setAttribute('aria-label', search ? 'Views' : label);
  menu.append(list);
  const render = (term = '') => {
    list.replaceChildren();
    for (const entry of choices.filter((entry) => entry.label.toLocaleLowerCase().includes(term.toLocaleLowerCase()))) {
      const item = button(
        entry.label,
        async () => {
          close();
          await choose(entry.value);
        },
        {
          className: (entry.value === selected ? 'selected ' : '') + (entry.separatorBefore ? 'picker-separator' : ''),
          disabled: entry.disabled,
          title: entry.reason,
        },
      );
      item.setAttribute('role', entry.role ?? 'menuitemradio');
      if (entry.role !== 'menuitem') item.setAttribute('aria-checked', String(entry.value === selected));
      item.tabIndex = -1;
      item.insertAdjacentHTML(
        'afterbegin',
        `<span class="picker-check">${entry.value === selected ? icon('check', 'picker-item-icon') : ''}</span>${entry.iconName ? icon(entry.iconName) : ''}`,
      );
      if (entry.isDefault) item.insertAdjacentHTML('beforeend', '<small>Default</small>');
      list.append(item);
    }
    if (!list.children.length) {
      const empty = document.createElement('p');
      empty.className = 'picker-empty';
      empty.textContent = 'No results found';
      list.append(empty);
    }
  };
  let input;
  if (search) {
    const box = document.createElement('div');
    box.className = 'picker-search';
    box.innerHTML = icon('search');
    input = document.createElement('input');
    input.type = 'search';
    input.placeholder = 'Search views';
    input.setAttribute('aria-label', 'Search views');
    input.addEventListener('input', () => render(input.value));
    box.append(input);
    menu.prepend(box);
  }
  render();
  if (menuClass === 'area-picker') {
    const heading = document.createElement('div');
    heading.className = 'area-picker-title';
    heading.textContent = label;
    menu.prepend(heading);
  }
  if (search) {
    const actions = document.createElement('div');
    actions.className = 'picker-actions';
    actions.setAttribute('role', 'menu');
    actions.setAttribute('aria-label', 'View Actions');
    const manage = button('Manage and share views', null, {
      disabled: true,
      iconName: 'settings',
      title: 'View sharing and management are not supported locally.',
    });
    manage.setAttribute('role', 'menuitem');
    actions.append(manage);
    menu.append(actions);
  }
  ($('#dialog').open ? $('#dialog') : document.body).append(menu);
  const position = () => {
    const rect = trigger.getBoundingClientRect(),
      above = menuClass === 'area-picker';
    let minimumWidth;
    if (menuClass === 'form-picker') minimumWidth = 203;
    else if (above) minimumWidth = 200;
    else minimumWidth = Math.max(rect.width, 280);
    menu.style.minWidth = `${Math.min(minimumWidth, innerWidth - 24)}px`;
    menu.style.maxHeight = `${Math.max(100, above ? rect.top - 12 : innerHeight - rect.bottom - 12)}px`;
    menu.style.left = `${Math.max(above ? 0 : 12, Math.min(rect.left, innerWidth - menu.offsetWidth - (above ? 0 : 12)))}px`;
    menu.style.top = `${above ? Math.max(12, rect.top - menu.offsetHeight) : rect.bottom}px`;
  };
  position();
  menu.addEventListener('keydown', (event) => {
    const items = [...list.querySelectorAll('button:not(:disabled)')],
      index = items.indexOf(document.activeElement);
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      let next;
      if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = items.length - 1;
      else next = (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      items[next]?.focus();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === 'Tab') close(false);
  });
  document.addEventListener(
    'pointerdown',
    (event) => {
      if (!menu.contains(event.target) && !trigger.contains(event.target)) close(false);
    },
    { signal: lifetime.signal },
  );
  window.addEventListener('resize', () => close(false), { signal: lifetime.signal });
  (input ?? list.querySelector('[aria-checked="true"]') ?? list.querySelector('button'))?.focus();
}
function pickerButton(label, choices, options) {
  const trigger = button(
    label,
    () => {
      if (trigger.getAttribute('aria-expanded') === 'true') dismissPicker?.();
      else picker(trigger, choices, options);
    },
    { chevron: true, className: options.className ?? '' },
  );
  trigger.setAttribute('aria-label', options.label);
  trigger.setAttribute('aria-haspopup', 'dialog');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      picker(trigger, choices, options);
    }
  });
  return trigger;
}
function chooseApplication() {
  if (!catalogue?.apps?.length) return;
  const ownerCatalogue = catalogue;
  let availableCatalogue = catalogue;
  const body = document.createElement('div');
  body.className = 'app-picker-content';
  const toolbar = document.createElement('div');
  toolbar.className = 'app-picker-toolbar';
  const searchBox = document.createElement('div');
  searchBox.className = 'app-picker-search';
  searchBox.innerHTML = icon('search');
  const search = document.createElement('input');
  search.type = 'search';
  search.placeholder = 'Search my apps...';
  search.setAttribute('aria-label', 'Search my apps');
  searchBox.append(search);
  toolbar.append(searchBox);
  toolbar.append(
    button('Create new App', null, {
      disabled: true,
      iconName: 'add',
      title: 'App authoring is not supported locally.',
    }),
    button(
      'Refresh',
      async () => {
        const refreshed = await api();
        if (catalogue !== ownerCatalogue) return;
        // The picker refreshes availability without invalidating the active route or its draft.
        // Adopt this coherent index only when an explicit application navigation is accepted.
        availableCatalogue = refreshed;
        render();
      },
      { iconName: 'refresh' },
    ),
    button('Filter', null, {
      disabled: true,
      iconName: 'filter',
      title: 'Additional application filters are not supported locally.',
    }),
  );
  const heading = document.createElement('h3');
  heading.className = 'app-picker-section';
  const list = document.createElement('div');
  list.className = 'app-cards';
  list.setAttribute('aria-label', 'Published Apps');
  const status = document.createElement('p');
  status.className = 'app-picker-empty';
  status.setAttribute('role', 'status');
  const render = () => {
    list.replaceChildren();
    const selectedCatalogue = availableCatalogue;
    for (const application of selectedCatalogue.apps.filter((application) =>
      (application.name ?? application.uniqueName ?? application.id)
        .toLocaleLowerCase()
        .includes(search.value.toLocaleLowerCase()),
    )) {
      const card = button(
        '',
        async () => {
          closeDialog();
          const destination = firstPage(application);
          await navigate(destination?.entity, {
            application,
            view: destination?.view,
            nextCatalogue: selectedCatalogue,
            ownerCatalogue,
          });
        },
        { className: 'app-card' },
      );
      const name = application.name ?? application.uniqueName ?? application.id;
      card.setAttribute('aria-label', name);
      if (application.id === app?.id) card.setAttribute('aria-current', 'true');
      const art = application.iconUrl?.startsWith('/_apps/resources/')
          ? `<img src="${esc(application.iconUrl)}" alt="">`
          : icon('pageGrid'),
        description = application.description
          ? '<span class="app-card-description">' + esc(application.description) + '</span>'
          : '';
      card.innerHTML = `<span class="app-card-art">${art}</span><span class="app-card-info"><strong>${esc(name)}</strong>${description}<span class="app-card-footer">UNIFIED INTERFACE</span></span>`;
      list.append(card);
    }
    heading.textContent = `Published Apps (${list.children.length})`;
    status.textContent = list.children.length ? '' : 'No apps found';
    status.hidden = Boolean(list.children.length);
  };
  const editing = document.createElement('h3');
  editing.className = 'app-picker-section';
  editing.textContent = 'Apps Being Edited (0)';
  editing.title = 'Local app authoring is not supported.';
  search.addEventListener('input', render);
  body.append(toolbar, heading, list, status, editing);
  render();
  const element = dialog('Apps', body, []);
  element.className = 'app-picker-dialog';
  const close = button('Close', closeDialog, { iconName: 'close', iconOnly: true, className: 'app-picker-close' });
  element.prepend(close);
  const expand = button(
    'Expand',
    () => {
      element.classList.toggle('expanded');
    },
    { iconName: 'open', iconOnly: true, className: 'app-picker-expand' },
  );
  element.prepend(expand);
  $('#apps').setAttribute('aria-expanded', 'true');
  dialogLifetime.signal.addEventListener('abort', () => $('#apps').setAttribute('aria-expanded', 'false'), {
    once: true,
  });
  search.focus();
}
// Replacing a modal must settle the old caller as a dismissal as well as remove
// its listeners. Successful actions settle first, before closing their modal.
const onDialogCancel = (_element, listener) =>
  dialogLifetime.signal.addEventListener('abort', listener, { once: true });
async function confirm(title, text, yes = 'Continue') {
  return new Promise((resolve) => {
    const element = dialog(title, `<p>${esc(text)}</p>`, [
      [
        'Cancel',
        () => {
          resolve(false);
          closeDialog();
        },
      ],
      [
        yes,
        () => {
          resolve(true);
          closeDialog();
        },
        true,
      ],
    ]);
    onDialogCancel(element, () => resolve(false));
  });
}
async function canLeave() {
  return (
    !dirty ||
    (await confirm('Unsaved changes', 'Leave this record and discard your unsaved changes?', 'Discard changes'))
  );
}
const firstPage = (application) =>
  application.navigation
    .flatMap((area) => area.groups.flatMap((group) => group.items))
    .find((item) => item.supported && item.entity);
const firstEntity = (application) => firstPage(application)?.entity;
// A lookup default travels as the id plus the target's table and primary name, so the lookup control can show the name.
function lookupDefaults(field, { id, entity, name }) {
  return {
    [field]: id,
    [`${field}type`]: entity,
    ...(typeof name === 'string' ? { [`${field}name`]: name } : {}),
  };
}
function targetUrl(entity, { id, view, application = app, defaults, form } = {}) {
  const params = new URLSearchParams({
    appname: application.uniqueName ?? application.id,
    pagetype: id ? 'entityrecord' : 'entitylist',
    etn: entity,
  });
  if (id && id !== 'new') params.set('id', id);
  if (view) params.set('viewid', view);
  if (id && form) params.set('formid', form);
  if (defaults) params.set('extraqs', new URLSearchParams(defaults).toString());
  return '/main.aspx?' + params;
}
function gridSnapshot() {
  return {
    application: app.id,
    entity: table.entity,
    area: activeArea?.id,
    navigation: activeNavigationItem?.id,
    query: structuredClone(query),
  };
}
async function returnToGrid() {
  const origin = history.state?.returnGrid,
    application = catalogue.apps.find((app) => app.id === origin?.application);
  if (!application || !Object.hasOwn(catalogue.tables, origin?.entity)) return navigate(table.entity);
  return navigate(origin.entity, {
    application,
    view: origin.query?.view,
    area: origin.area,
    navigation: origin.navigation,
    grid: origin,
  });
}
async function navigate(
  entity,
  {
    id,
    view,
    application = app,
    replace = false,
    defaults,
    form,
    area,
    grid,
    navigation,
    nextCatalogue,
    ownerCatalogue,
    reload,
  } = {},
) {
  if (switchingStaff) return;
  if (!(await canLeave())) return;
  if (switchingStaff || (nextCatalogue && catalogue !== ownerCatalogue)) return;
  if (nextCatalogue) catalogue = nextCatalogue;
  if (area) storage.set(`area.${application.uniqueName}`, area);
  $('#sidebar').classList.remove('mobile-open');
  $('#mobile-navigation').setAttribute('aria-expanded', 'false');
  const origin = current ? gridSnapshot() : history.state?.returnGrid;
  if (current) history.replaceState({ ...history.state, grid: origin }, '', location.href);
  const url = targetUrl(entity, { id, view, application, defaults, form });
  const selectedPage =
    navigation ?? (application === app && entity === table?.entity ? activeNavigationItem?.id : undefined);
  let routeState;
  if (id) routeState = { returnGrid: origin };
  else if (grid) routeState = { grid };
  else routeState = {};
  history[replace ? 'replaceState' : 'pushState'](
    { ...routeState, ...(selectedPage ? { navigation: selectedPage } : {}) },
    '',
    url,
  );
  await loadRoute({ reload });
}
function remember(entry) {
  recent = storage.change('recent', recent, (stored) =>
    [entry, ...stored.filter((item) => item.url !== entry.url)].slice(0, 12),
  );
  renderNavigation();
}
function renderNavigation() {
  const nav = $('#navigation');
  nav.replaceChildren();
  const home = button('⌂  Home', () => navigate(firstEntity(app), { view: firstPage(app)?.view }), {
    className: 'quick',
    title: 'Home',
  });
  home.setAttribute('aria-label', 'Home');
  nav.append(home);
  renderNavigationHistory(nav);
  const routeParams = new URLSearchParams(location.search),
    requestedView = (routeParams.get('viewid') ?? (!routeParams.has('etn') ? firstPage(app)?.view : undefined))
      ?.replace(/[{}]/g, '')
      .toLowerCase(),
    view = !table
      ? undefined
      : (appViews().find((view) => view.id === requestedView)?.id ??
        appViews().find((view) => view.isDefault)?.id ??
        appViews()[0]?.id);
  const areaItems = activeArea?.groups.flatMap((group) => group.items) ?? [],
    activeItem =
      areaItems.find((item) => item === activeNavigationItem) ??
      areaItems.find((item) => item.supported && item.entity === table?.entity && item.view === view) ??
      areaItems.find((item) => item.supported && item.entity === table?.entity && !item.view);
  renderAreaNavigation(nav, activeItem);
  $('#area-selector')?.remove();
  renderAreaPicker();
}

function renderNavigationHistory(nav) {
  for (const [label, entries] of [
    ['Recent', recent],
    ['Pinned', pinned],
  ]) {
    const details = document.createElement('details'),
      summary = document.createElement('summary');
    summary.setAttribute('aria-label', label);
    summary.title = label;
    summary.innerHTML =
      icon(label === 'Recent' ? 'recent' : 'pin') + `<span>${label}</span>` + icon('chevron', 'chevron');
    details.append(summary);
    const history = document.createElement('div');
    history.className = 'navigation-history';
    details.append(history);
    for (const entry of entries.filter((entry) => entry.app === app.uniqueName))
      history.append(
        button(entry.label, async () => {
          if (!(await canLeave())) return;
          globalThis.history.pushState({}, '', entry.url);
          await loadRoute();
        }),
      );
    if (!history.querySelector('button')) {
      const empty = document.createElement('p');
      empty.textContent = 'No items.';
      empty.className = 'source-info';
      history.append(empty);
    }
    nav.append(details);
  }
}

function renderAreaNavigation(nav, activeItem) {
  for (const group of activeArea?.groups ?? []) {
    const heading = document.createElement('h2');
    heading.textContent = group.title;
    if (!nav.querySelector('h2')) heading.className = 'first-group';
    nav.append(heading);
    for (const item of group.items) {
      const entry = button(item.title, () => activateNavigationItem(item), {
        iconName: navigationIcon(item),
        disabled: !item.supported,
        title: item.reason ?? item.title,
        className: item === activeItem ? 'active' : '',
      });
      entry.setAttribute('aria-label', item.title);
      bindModel(entry, modelBinding('navigation', `${app.id ?? app.uniqueName}:${item.id}`, { entity: item.entity }), {
        lifetime: 'document',
        context: [modelBinding('app', app.id ?? app.uniqueName)],
      });
      if (item === activeItem) entry.setAttribute('aria-current', 'page');
      nav.append(entry);
    }
  }
}

function activateNavigationItem(item) {
  if (item.kind === 'webresource')
    return openPage({ pageType: 'webresource', webresourceName: item.webresource }, { target: 1 }, item);
  if (item.kind === 'dashboard')
    return openPage({ pageType: 'dashboard', dashboardId: item.dashboard }, { target: 1 }, item);
  if (item.kind === 'custom') return openPage({ pageType: 'custom', name: item.page }, { target: 1 }, item);
  const destinationApp = catalogue.apps.find((application) => application.id === item.targetApplicationId) ?? app;
  return navigate(item.entity, {
    view: item.view,
    navigation: item.id,
    application: destinationApp,
    ...(destinationApp === app ? { area: activeArea.id } : {}),
  });
}

function renderAreaPicker() {
  if (app.navigation.length > 1) {
    const footer = document.createElement('div');
    footer.id = 'area-selector';
    const choose = pickerButton(
      activeArea.title,
      app.navigation.map((area) => ({
        label: area.title,
        value: area.id,
        disabled: !area.groups.some((group) => group.items.some((item) => item.supported)),
        reason: 'This area has no imported supported page.',
      })),
      {
        label: 'Change area',
        selected: activeArea.id,
        menuClass: 'area-picker',
        className: 'area-chooser',
        choose: (id) => {
          const area = app.navigation.find((area) => area.id === id),
            item = area.groups
              .flatMap((group) => group.items)
              .find((item) => item.supported && catalogue.tables[item.entity]);
          return navigate(item?.entity ?? table.entity, { view: item?.view, area: id, navigation: item?.id });
        },
      },
    );
    const initial = document.createElement('i');
    initial.className = 'area-initial';
    initial.dataset.initial = activeArea.title.trim().slice(0, 1).toUpperCase();
    initial.setAttribute('aria-hidden', 'true');
    choose.prepend(initial);
    footer.append(choose);
    $('#sidebar').append(footer);
  }
}
function renderCommands(mode, { loading = false } = {}) {
  commandObserver?.disconnect();
  const commands = $('#commands');
  commands.replaceChildren();
  commands.classList.toggle('form-commands', mode === 'form');
  let firstFormAction;
  const separator = () => {
    const line = document.createElement('span');
    line.className = 'separator';
    commands.append(line);
  };
  commands.append(
    button('Back', mode === 'form' ? returnToGrid : null, {
      iconName: 'back',
      iconOnly: true,
      disabled: mode !== 'form',
    }),
  );
  separator();
  if (mode === 'form') firstFormAction = appendFormCommands(commands, separator);
  else appendGridCommands(commands);
  commands.append(
    button('Share', null, {
      disabled: true,
      className: 'share-command',
      chevron: true,
      title: 'Sharing is not supported locally.',
    }),
  );
  appendSolutionCommands(mode, commands, firstFormAction);
  if (!loading) void refreshCommandRules(mode);
  commandObserver = new ResizeObserver(() => fitCommands(commands));
  commandObserver.observe(commands);
  if (loading) fitCommands(commands);
  for (const [index, entry] of [...commands.querySelectorAll('button')].entries())
    if (!entry.dataset.solutionCommand)
      bindModel(entry, modelBinding('platform-command', `${mode}:${index}`, { sourceKind: 'platform' }));
}

function appendFormCommands(commands, separator) {
  commands.append(
    button('Open in new window', null, {
      iconName: 'open',
      iconOnly: true,
      disabled: true,
      title: 'Opening a separate record window is not supported locally.',
    }),
  );
  separator();
  const canSave = loadedFormType !== 4 && capability(record?.[table.idColumn] ? 'update' : 'create');
  const firstFormActionIndex = commands.children.length;
  commands.append(
    button('▣ Save', () => saveRecord(false), {
      disabled: !canSave,
      title: canSave ? undefined : capabilityReason(recordCapabilities ?? table.capabilities),
    }),
    button('Save & Close', () => saveRecord(true), { disabled: !canSave }),
    button('＋ New', () => navigate(table.entity, { id: 'new' }), {
      disabled: !capability('create', table.capabilities),
      title: capability('create', table.capabilities) ? undefined : capabilityReason(table.capabilities),
    }),
    button(loadedFormType === 4 ? 'Activate' : 'Deactivate', null, {
      iconName: 'deactivate',
      disabled: true,
      title: 'Record activation commands are not available in the local host.',
    }),
  );
  if (loadedFormType === 4)
    /* NOSONAR: snapshot copy guards against mutation while iterating */ for (const node of [...commands.children])
      if (['Save', 'Save & Close'].includes(node.textContent.trim())) node.remove();
  const firstFormAction = commands.children[firstFormActionIndex];
  if (record?.[table.idColumn])
    commands.append(
      button('Delete', () => deleteRecords([{ id: record[table.idColumn], etag }]), {
        disabled: !capability('delete') || table.protectedIds?.includes(record[table.idColumn]),
        title: formDeleteTitle(),
      }),
    );
  commands.append(
    button('↻ Refresh', async () => {
      if (await canLeave()) await loadRoute({ preserveContent: true });
    }),
    button('Check Access', null, {
      iconName: 'key',
      disabled: true,
      title: 'Access inspection command is not supported locally.',
    }),
  );
  if (Object.values(table.fields).some((field) => field.dataverseType === 'owner'))
    commands.append(
      button('Assign', null, {
        iconName: 'person',
        disabled: true,
        title: 'Assigning record ownership is not supported locally.',
      }),
    );
  commands.append(
    button('Flow', null, { disabled: true, chevron: true, title: 'Flow is not supported locally.' }),
    button('Word Templates', null, {
      iconName: 'pageForm',
      disabled: true,
      chevron: true,
      title: 'Word template generation is not supported locally.',
    }),
    button('Run Report', null, { disabled: true, chevron: true, title: 'Reports are not supported locally.' }),
  );
  commands.append(createOverflowCommand(commands, 'form'));
  return firstFormAction;
}

function formDeleteTitle() {
  if (table.protectedIds?.includes(record[table.idColumn]))
    return 'The source website cannot be deleted from its own running instance.';
  if (!capability('delete')) return capabilityReason(recordCapabilities ?? table.capabilities);
  return undefined;
}

/** The More commands menu lists the commands that did not fit the bar; a form's menu also opens its record commands. */
function createOverflowCommand(commands, mode) {
  const more = button(
    'More commands',
    () => {
      const hidden = [...commands.querySelectorAll('button[data-command-overflow]')];
      if (!hidden.length) {
        if (mode === 'form') showRecordCommands();
        return;
      }
      const recordEntries =
        mode === 'form' ? [{ label: 'Record commands', value: 'record', role: 'menuitem', separatorBefore: true }] : [];
      picker(
        more,
        [
          ...hidden.map((node, index) => ({
            label: node.getAttribute('aria-label') ?? node.textContent.trim(),
            value: index,
            role: 'menuitem',
            disabled: node.disabled,
            reason: node.title,
          })),
          ...recordEntries,
        ],
        {
          label: 'More commands',
          menuClass: 'column-picker',
          choose: (value) => (value === 'record' ? showRecordCommands() : hidden[value]?.click()),
        },
      );
    },
    { iconName: 'more', iconOnly: true },
  );
  more.setAttribute('aria-haspopup', 'menu');
  more.setAttribute('aria-expanded', 'false');
  return more;
}

function showRecordCommands() {
  const isPinned = pinned.some((item) => item.url === location.pathname + location.search);
  dialog('Record commands', '<p>Keep this local record in your pinned navigation.</p>', [
    ['Close', closeDialog],
    [
      isPinned ? 'Unpin' : 'Pin',
      () => {
        const url = location.pathname + location.search;
        const entry = { url, label: record?.[table.nameColumn] ?? table.singular, app: app.uniqueName };
        pinned = storage.change('pinned', pinned, (stored) => [
          ...stored.filter((item) => item.url !== url),
          ...(isPinned ? [] : [entry]),
        ]);
        closeDialog();
        renderNavigation();
      },
    ],
  ]);
}

function appendGridCommands(commands) {
  if (table.grid?.control === 'Microsoft.PowerApps.PowerAppsOneGrid')
    commands.append(
      button('Show As', null, {
        disabled: true,
        iconName: 'gridModes',
        chevron: true,
        title: 'Switching grid visualization modes is not supported locally.',
      }),
    );
  commands.append(
    button('Show Chart', null, { disabled: true, title: 'Charts are not available in the local host.' }),
    button('＋ New', () => navigate(table.entity, { id: 'new' }), {
      className: 'new-command',
      disabled: !capability('create', current?.capabilities ?? table.capabilities),
      title: capability('create', current?.capabilities ?? table.capabilities)
        ? 'Create a local record'
        : capabilityReason(current?.capabilities ?? table.capabilities),
    }),
    button('Delete', () => deleteRecords([...selected].map((id) => ({ id }))), {
      disabled:
        !selected.size ||
        !capability('delete', current?.capabilities ?? table.capabilities) ||
        [...selected].some(
          (id) => table.protectedIds?.includes(id) || current?.rowCapabilities?.[id]?.delete === false,
        ),
      title: selectedDeleteTitle(),
    }),
    button('↻ Refresh', () => refreshGrid()),
  );
  commands.append(
    button('Visualize this view', null, { disabled: true, title: 'Power BI is not supported locally.' }),
    button('Email a Link', null, { disabled: true, chevron: true, title: 'Email links are not supported locally.' }),
    button('Flow', null, { disabled: true, chevron: true, title: 'Flow is not supported locally.' }),
    button('Run Report', null, { disabled: true, chevron: true, title: 'Reports are not supported locally.' }),
    createOverflowCommand(commands, 'grid'),
  );
}

function selectedDeleteTitle() {
  if (
    !capability('delete', current?.capabilities ?? table.capabilities) ||
    [...selected].some((id) => current?.rowCapabilities?.[id]?.delete === false)
  )
    return capabilityReason(current?.capabilities ?? table.capabilities);
  if ([...selected].some((id) => table.protectedIds?.includes(id)))
    return 'The source website cannot be deleted from its own running instance.';
  return undefined;
}

function appendSolutionCommands(mode, commands, firstFormAction) {
  for (const command of table?.commands ?? []) {
    if (!command.locations?.includes(mode)) continue;
    const entry = button(
      command.label,
      async () => {
        const runtime = clientRuntime;
        const revision = commandRevision;
        await clientReady;
        if (!entry.isConnected || runtime !== clientRuntime || revision !== commandRevision) return;
        try {
          await runtime.command(command, mode === 'grid' ? [...selected] : []);
        } finally {
          // A command may already have called refreshRibbon, reloaded the page or navigated away.
          if (entry.isConnected && runtime === clientRuntime && revision === commandRevision)
            void refreshCommandRules(mode);
        }
      },
      { disabled: true },
    );
    entry.dataset.solutionCommand = command.id;
    bindModel(
      entry,
      modelBinding('command', `${table.entity}:${command.id}`, { entity: table.entity, commandId: command.id }),
    );
    commands.insertBefore(
      entry,
      (command.sourceKind ?? command.source) === 'appaction' && command.sequence === 0 && firstFormAction
        ? firstFormAction
        : commands.lastChild,
    );
  }
}
function fitCommands(commands) {
  const children = [...commands.children],
    more = children.find((node) => node.getAttribute('aria-label') === 'More commands'),
    share = commands.querySelector('.share-command');
  if (!more || !share) return;
  for (const node of children) {
    if (/* NOSONAR: hasAttribute ignores inherited dataset properties */ node.hasAttribute('data-command-overflow')) {
      node.hidden = node.dataset.ruleHidden !== undefined;
      node.removeAttribute('data-command-overflow'); // NOSONAR: preserve DOM attribute operations
    }
  }
  // A form keeps its first four commands on the bar; a list keeps only Back and its separator.
  const leading = commands.classList.contains('form-commands') ? 4 : 2,
    pinned = new Set([...children.slice(0, leading), more, share]),
    width = (node) => node.offsetWidth + (node.classList.contains('separator') ? 8 : 0);
  let remaining =
      innerWidth <= 650 ? 0 : commands.clientWidth - 14 - [...pinned].reduce((sum, node) => sum + width(node), 0),
    overflow = false;
  for (const node of children) {
    if (pinned.has(node) || node.hidden) continue;
    const needed = width(node);
    overflow ||= needed > remaining;
    if (overflow) {
      node.hidden = true;
      node.setAttribute('data-command-overflow', ''); // NOSONAR: preserve DOM attribute operations
    } else remaining -= needed;
  }
  setOverflowMenuState(more, commands);
}
// A list's More commands button is enabled only while a command overflows; a form's button always opens its record commands.
function setOverflowMenuState(more, commands) {
  if (commands.classList.contains('form-commands')) return;
  const overflowing = [...commands.children].some((node) => node.dataset.commandOverflow !== undefined);
  more.disabled = !overflowing;
  if (overflowing) more.removeAttribute('title');
  else more.title = 'No additional commands';
}
function commandState(node, enabled, reason) {
  node.disabled = !enabled;
  node.title = enabled
    ? 'Exported Solution command · local data only'
    : (reason ?? 'The exported enable rule is not satisfied.');
}

function customCommandResult(node, enabled, reason, hidden) {
  if (!node.isConnected) return;
  commandState(node, enabled, reason);
  // The command bar hides false results. Keep evaluation errors visible with a diagnostic.
  if (hidden) {
    node.toggleAttribute('data-rule-hidden', true);
    node.hidden = true;
    fitCommands(node.parentElement);
  }
}

function refreshCommandRules(mode, { preserve = false } = {}) {
  const commands = $('#commands');
  const context = {
    mode,
    entity: table.entity,
    selection: mode === 'grid' ? [...selected] : [],
    formType: mode === 'form' ? loadedFormType : undefined,
    existing: Boolean(record?.[table.idColumn]),
    read: (name) => record?.[name],
  };
  const entries = [];
  const definitions = new Map(table.commands?.map((command) => [command.id, command]));
  for (const node of commands.querySelectorAll('[data-solution-command]')) {
    const command = definitions.get(node.dataset.solutionCommand);
    if (!command) continue;
    const hidden = command.supported && !evaluateRibbonRules(command.displayRules, context);
    const unavailable = commandUnavailable(command);
    const clauses = [];
    const eligible = !hidden && !unavailable && evaluateRibbonRules(command.enableRules, context, clauses);
    if (eligible && clauses.length) {
      entries.push({
        key: node,
        clauses,
        begin: () => {
          node.toggleAttribute('data-rule-hidden', false);
          node.hidden = false;
          commandState(node, false, 'Checking the exported enable rule…');
        },
        update: (enabled, reason, hide) => customCommandResult(node, enabled, reason, hide),
      });
    } else {
      node.toggleAttribute('data-rule-hidden', hidden);
      node.hidden = hidden;
      commandState(node, eligible, unavailable);
    }
  }
  if (!preserve) commandRevision++;
  const started = clientRuntime?.evaluateRibbon(entries, context.selection, { preserve });
  fitCommands(commands);
  return started;
}
const preferenceKey = () => `view.${app.uniqueName}.${table.entity}.${query.view}`;
/** Another tab may have changed another choice of this view, so a change replaces only its own part of what is stored. */
function savePreferences(change) {
  const { columns, filters, widths } = query;
  storage.change(preferenceKey(), { columns, filters, widths }, change);
}
/** A User Local column shown as a date whose day the form reads in the browser's zone: the lists show that same day, while the
 * server, which knows no browser, formats the day of UTC. */
const browserDay = (value, field) =>
  field?.type === 'date' &&
  field.dateTimeBehavior === 'UserLocal' &&
  isDateOnlyFormat(field.format) &&
  typeof value === 'string' &&
  !catalogue.formatting;
function display(value, field, row, name) {
  if (browserDay(value, field)) {
    const date = clientDate(value, field);
    if (Number.isFinite(date.getTime())) return dateText(date);
  }
  const formatted = row?.[name + '@OData.Community.Display.V1.FormattedValue'];
  if (formatted !== undefined) return String(formatted);
  if (value == null) return '';
  if (typeof value === 'object') return value.name ?? value.label ?? value.id ?? JSON.stringify(value);
  if (field?.options?.length)
    return field.options.find((option) => String(option.value) === String(value))?.label ?? String(value);
  if (field?.type === 'boolean') return value ? 'Yes' : 'No';
  if (field?.type === 'date') {
    const date = clientDate(value, field);
    if (!Number.isFinite(date.getTime())) return String(value);
    return isDateOnlyFormat(field.format) || isCalendarDate(field) ? date.toLocaleDateString() : date.toLocaleString();
  }
  return String(value);
}
function gridCell(source, row, name, context = modelContexts()) {
  // Grid headers and cells carry their column name (data-id), so tools such as Lense X-ray can name the column.
  const cell = document.createElement('td'),
    field = source.fields[name],
    raw = row[name],
    text = display(raw, field, row, name);
  cell.title = text;
  cell.dataset.id = name;
  const columnBinding = modelBinding('column', `${source.entity}:${name}`, { entity: source.entity, attribute: name });
  bindModel(cell, columnBinding, {
    context,
    sourceRefs: (source.provenanceRefs ?? []).filter((ref) => ref.componentKey === columnBinding.key),
  });
  if (field?.type === 'number' && !field.options) cell.className = 'numeric-cell';
  if (name === source.nameColumn)
    cell.append(
      button(text || '(No name)', () => navigate(source.entity, { id: row[source.idColumn] }), {
        className:
          'link' + (source.grid?.control === 'Microsoft.PowerApps.PowerAppsOneGrid' ? ' primary-grid-link' : ''),
      }),
    );
  else if (field?.type === 'lookup' && raw != null && text)
    appendLookupGridCell(cell, source, row, name, field, raw, text);
  else cell.textContent = text;
  cell.addEventListener('dblclick', (event) => {
    if (event.target.closest('button,input,select,textarea,a,[contenteditable]')) return;
    event.preventDefault();
    void run(() => navigate(source.entity, { id: row[source.idColumn] }));
  });
  return cell;
}

function appendLookupGridCell(cell, source, row, name, field, raw, text) {
  const entity =
      raw?.entity ??
      row[name + '@Microsoft.Dynamics.CRM.lookuplogicalname'] ??
      row[`_${name}_value@Microsoft.Dynamics.CRM.lookuplogicalname`] ??
      (field.targets?.length === 1 ? field.targets[0] : undefined),
    id = raw?.id ?? raw?.value ?? raw;
  const target = entity && Object.hasOwn(catalogue.tables, entity) ? catalogue.tables[entity] : undefined;
  const available = Boolean(target && typeof id !== 'object' && target.capabilities?.read !== false);
  const link = button(text, available ? () => navigate(entity, { id: String(id).replace(/[{}]/g, '') }) : null, {
    className: 'link lookup-grid-link',
    disabled: !available,
    title: available ? undefined : 'The lookup target is not available to this local application.',
  });
  if (field.dataverseType === 'owner' || ['systemuser', 'team'].includes(entity)) {
    const avatar = document.createElement('span');
    avatar.className = 'grid-persona';
    avatar.setAttribute('aria-hidden', 'true');
    avatar.textContent = text
      .replace(/^[^\p{L}\p{N}]+/u, '')
      .split(/\s+/)
      .map((word) => word[0])
      .slice(0, 2)
      .join('')
      .toUpperCase();
    link.prepend(avatar);
  }
  cell.append(link);
}
async function refreshGrid() {
  // Refresh only this list's metadata; open dialogs retain their draft context.
  const owner = table,
    token = ++generation;
  $('#commands').replaceChildren();
  contentLoading('Refreshing table metadata…');
  try {
    const next = await ensureMetadata(owner.entity, { refresh: true });
    if (token !== generation || table !== owner) return;
    table = next;
    if (!appViews().some((view) => view.id === query.view)) query.view = appViews()[0]?.id;
    await loadGrid();
  } catch (error) {
    if (token === generation) loadFailed(error, refreshGrid);
  }
}
async function loadGrid() {
  if (table.grid?.pagination === false) query.page = 1;
  history.replaceState({ ...history.state, grid: gridSnapshot() }, '', location.href);
  const token = ++generation;
  selected = new Set();
  renderCommands('grid', { loading: true });
  contentLoading('Loading records…');
  try {
    const result = await api(tablePath() + '?query=' + encodeURIComponent(JSON.stringify(query)));
    if (token !== generation) return;
    current = result;
    // Grid rules need their own Xrm context and a populated page before their first evaluation.
    clientRuntime ??= createShellClient({ clientEvents: [], tabs: [] });
    renderGrid();
    contentLoaded();
    return true;
  } catch (error) {
    if (token === generation) loadFailed(error, loadGrid);
  }
}
function renderGrid() {
  provenance.beginUI();
  provenance.setContext({
    pageType: 'entitylist',
    entity: table.entity,
    viewId: query.view,
    appId: app.id,
    state: 'ready',
  });
  renderCommands('grid');
  clearTimeout(gridSearchTimer);
  document.title = `${table.label} ${table.views.find((view) => view.id === query.view)?.name ?? ''} - ${app.name} · Mirage`;
  const content = $('#content');
  bindModel(content, {
    ...viewBinding(table, query.view),
    sourceKind: table.views.find((item) => item.id === query.view)?.source ?? 'generated',
  });
  content.replaceChildren();
  content.className = 'grid-content';
  const header = document.createElement('div');
  header.className = 'grid-header';
  const viewLabel =
    (appViews().find((view) => view.id === query.view)?.name ?? 'Select a view') +
    (table.grid?.control === 'Microsoft.PowerApps.PowerAppsOneGrid' && query.search?.trim() ? '*' : '');
  const views = pickerButton(
    viewLabel,
    appViews().map((view) => ({ label: view.name, value: view.id, isDefault: view.isDefault })),
    {
      label: 'View',
      selected: query.view,
      choose: (view) => navigate(table.entity, { view }),
      search: true,
      className: 'view-select',
      menuClass: 'view-picker',
    },
  );
  views.title =
    table.views.find((view) => view.id === query.view)?.source === 'solution'
      ? 'Exported solution view'
      : 'Generated from available metadata';
  header.append(views, button('▥ Edit columns', editColumns), button('▽ Edit filters', editFilters));
  const search = document.createElement('input');
  search.type = 'search';
  search.className = 'search';
  search.placeholder = 'Filter by keyword';
  search.setAttribute('aria-label', 'Filter by keyword');
  search.value = query.search ?? '';
  const searchGeneration = generation;
  const applySearch = async () => {
    if (!search.isConnected || searchGeneration !== generation) return;
    query.search = search.value;
    query.page = 1;
    await loadGrid();
    $('.search')?.focus();
  };
  search.addEventListener('input', () => {
    clearTimeout(gridSearchTimer);
    gridSearchTimer = setTimeout(() => run(applySearch), 300);
  });
  search.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      clearTimeout(gridSearchTimer);
      void run(applySearch);
    }
  });
  const searchBox = document.createElement('div');
  searchBox.className = 'search-box';
  searchBox.innerHTML = icon('search');
  searchBox.append(search);
  header.append(searchBox);
  content.append(header);
  appendGridFilterSummary(content);
  const scroll = document.createElement('div');
  scroll.className = 'grid-scroll';
  scroll.dataset.paging = table.grid?.pagination === false ? 'infinite' : 'paged';
  const { grid, all } = buildGridTable(renderRows);
  scroll.append(grid);
  content.append(scroll);
  function renderRows() {
    const body = grid.querySelector('tbody');
    body.replaceChildren();
    for (const row of current.rows) {
      const id = String(row[table.idColumn]),
        tr = document.createElement('tr');
      tr.classList.toggle('selected', selected.has(id));
      const selectCell = document.createElement('td');
      bindModel(selectCell, modelBinding('platform-control', 'grid-row-selection', { sourceKind: 'platform' }));
      selectCell.className = 'selection';
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = selected.has(id);
      checkbox.setAttribute('aria-label', `Select ${display(row[table.nameColumn]) || id}`);
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) selected.add(id);
        else selected.delete(id);
        tr.classList.toggle('selected', checkbox.checked);
        all.checked = selected.size === current.rows.length;
        all.indeterminate = selected.size > 0 && !all.checked;
        renderCommands('grid');
      });
      selectCell.append(checkbox);
      tr.append(selectCell);
      for (const name of current.columns) tr.append(gridCell(table, row, name));
      body.append(tr);
    }
    grid.classList.toggle('empty-grid', !current.rows.length);
    if (!current.rows.length) {
      const tr = document.createElement('tr'),
        cell = document.createElement('td');
      cell.colSpan = current.columns.length + 1;
      cell.className = 'empty-state';
      const emptyGridRects = [50, 86, 122]
        .flatMap((y) => [37, 81, 125].map((x) => '<rect x="' + x + '" y="' + y + '" width="39" height="32" rx="1"/>'))
        .join('');
      cell.innerHTML = `<div class="empty-grid-panel"><svg viewBox="0 0 200 200" width="200" height="200" aria-hidden="true"><circle cx="100" cy="100" r="100" fill="#c9c9c9"/><g fill="#f7f7f7" stroke="#e6e6e6">${emptyGridRects}</g><g fill="#f7f7f7"><path d="m100 12 3 5 5 2-5 3-3 5-3-5-5-3 5-2zm13 12 4 7 7 4-7 4-4 7-4-7-7-4 7-4zm-25 0 2 4 4 2-4 2-2 4-2-4-4-2 4-2z"/></g></svg><p>We didn't find anything to show here</p></div>`;
      tr.append(cell);
      body.append(tr);
    }
  }
  renderRows();
  appendGridFooter(content, scroll, all, renderRows);
}

function appendGridFilterSummary(content) {
  if (!query.filters?.length) return;
  const summary = document.createElement('div');
  summary.className = 'filter-summary';
  summary.textContent = query.filters
    .map((filter) => `${table.fields[filter.field]?.label ?? filter.field} ${filter.operator} ${filter.value ?? ''}`)
    .join(' AND ');
  summary.append(
    button('Clear filters', () => {
      query.filters = [];
      query.page = 1;
      savePreferences((stored) => ({ ...stored, filters: query.filters }));
      return loadGrid();
    }),
  );
  content.append(summary);
}

function buildGridTable(renderRows) {
  const grid = document.createElement('table');
  grid.setAttribute('aria-label', table.label);
  const columnGroup = document.createElement('colgroup'),
    selectionColumn = document.createElement('col');
  selectionColumn.className = 'selection-column';
  columnGroup.append(selectionColumn);
  const viewWidths = table.views.find((view) => view.id === query.view)?.fields ?? [];
  const weights = current.columns.map((name) => viewWidths.find((field) => field.name === name)?.width ?? 150),
    totalWidth = weights.reduce((sum, width) => sum + width, 0);
  grid.style.minWidth = `${current.columns.reduce((sum, name, index) => sum + (query.widths?.[name] ?? weights[index]), 48)}px`;
  for (const [index, width] of weights.entries()) {
    const column = document.createElement('col');
    column.style.width = query.widths?.[current.columns[index]]
      ? `${query.widths[current.columns[index]]}px`
      : (width / totalWidth) * 100 + '%';
    columnGroup.append(column);
  }
  grid.append(columnGroup);
  const head = document.createElement('thead'),
    headings = document.createElement('tr'),
    selection = document.createElement('th');
  selection.className = 'selection';
  const all = document.createElement('input');
  all.type = 'checkbox';
  all.setAttribute('aria-label', 'Select all records');
  all.addEventListener('change', () => {
    selected = new Set(all.checked ? current.rows.map((row) => String(row[table.idColumn])) : []);
    renderRows();
    renderCommands('grid');
  });
  selection.append(all);
  headings.append(selection);
  for (const name of current.columns) {
    const th = document.createElement('th');
    th.scope = 'col';
    th.dataset.id = name;
    let direction = '';
    if (current.sort === name) direction = current.direction === 'desc' ? ' ↓' : ' ↑';
    const heading = button((table.fields[name]?.label ?? name) + direction, () => columnMenu(heading, name), {
      disabled: !table.fields[name],
      chevron: true,
    });
    heading.setAttribute('aria-haspopup', 'menu');
    heading.setAttribute('aria-expanded', 'false');
    th.append(heading);
    if (current.sort === name) th.setAttribute('aria-sort', current.direction === 'desc' ? 'descending' : 'ascending');
    headings.append(th);
    bindModel(th, modelBinding('column', `${table.entity}:${name}`, { entity: table.entity, attribute: name }));
  }
  head.append(headings);
  grid.append(head, document.createElement('tbody'));
  return { grid, all };
}

function appendGridFooter(content, scroll, all, renderRows) {
  const footer = document.createElement('div');
  footer.className = 'grid-footer';
  const count = document.createElement('span');
  count.textContent = current.total >= 0 ? `Rows: ${totalLabel(current)}` : `Rows on this page: ${current.rows.length}`;
  const info = document.createElement('span');
  info.className = 'page-info';
  info.textContent = `Page ${current.page}`;
  const size = document.createElement('select');
  size.setAttribute('aria-label', 'Rows per page');
  for (const count of [25, 50, 100]) size.add(new Option(String(count), String(count)));
  size.value = String(query.pageSize ?? 50);
  size.addEventListener('change', () =>
    run(() => {
      query.pageSize = Number(size.value);
      query.page = 1;
      return loadGrid();
    }),
  );
  footer.append(count);
  if (table.grid?.pagination === true) appendPagedGridFooter(footer, count, info);
  else if (table.grid?.pagination !== false && (current.more || current.page > 1 || current.total > 25))
    appendDefaultGridFooter(footer, info, size);
  content.append(footer);
  if (table.grid?.pagination === false) enableInfiniteGrid(scroll, footer, all, count, renderRows);
}

function appendPagedGridFooter(footer, count, info) {
  const first = current.rows.length ? (current.page - 1) * (query.pageSize ?? 50) + 1 : 0,
    last = first ? first + current.rows.length - 1 : 0;
  const totalText = current.total >= 0 ? ' of ' + totalLabel(current) : '';
  count.textContent = `Rows: ${first} - ${last}${totalText}`;
  const pager = document.createElement('div');
  pager.className = 'native-grid-pager';
  pager.setAttribute('role', 'group');
  pager.setAttribute('aria-label', 'Grid pages');
  const firstPage = button(
    'Load first page',
    () => {
      query.page = 1;
      return loadGrid();
    },
    { iconName: 'back', iconOnly: true, disabled: current.page <= 1, className: 'first-page' },
  );
  pager.append(
    firstPage,
    button(
      'Previous page',
      () => {
        query.page--;
        return loadGrid();
      },
      { iconName: 'back', iconOnly: true, disabled: current.page <= 1 },
    ),
    info,
    button(
      'Next page',
      () => {
        query.page++;
        return loadGrid();
      },
      { iconName: 'back', iconOnly: true, disabled: !current.more, className: 'next-page' },
    ),
  );
  footer.append(pager);
}

function appendDefaultGridFooter(footer, info, size) {
  footer.append(
    info,
    size,
    button(
      '‹ Previous',
      () => {
        query.page--;
        return loadGrid();
      },
      { disabled: current.page <= 1 },
    ),
    button(
      'Next ›',
      () => {
        query.page++;
        return loadGrid();
      },
      { disabled: !current.more },
    ),
  );
}

function enableInfiniteGrid(scroll, footer, all, count, renderRows) {
  const token = generation;
  let loading = false,
    failed = false;
  const loadMore = async () => {
    if (loading || failed || !current.more || token !== generation || !scroll.isConnected) return;
    loading = true;
    scroll.setAttribute('aria-busy', 'true');
    try {
      const result = await api(
        tablePath() + '?query=' + encodeURIComponent(JSON.stringify({ ...query, page: current.page + 1 })),
      );
      if (token !== generation || !scroll.isConnected) return;
      const ids = new Set(current.rows.map((row) => String(row[table.idColumn])));
      current = {
        ...result,
        rows: [...current.rows, ...result.rows.filter((row) => !ids.has(String(row[table.idColumn])))],
        more: result.more && result.rows.length > 0,
      };
      renderRows();
      void refreshCommandRules('grid');
      all.checked = selected.size === current.rows.length;
      all.indeterminate = selected.size > 0 && !all.checked;
      count.textContent = current.total >= 0 ? `Rows: ${totalLabel(current)}` : `Rows loaded: ${current.rows.length}`;
    } catch (error) {
      if (token !== generation || !scroll.isConnected) return;
      failed = true;
      const retry = button(
        'Retry loading records',
        () => {
          failed = false;
          retry.remove();
          return loadMore();
        },
        { title: error.message },
      );
      footer.append(retry);
    } finally {
      loading = false;
      scroll.removeAttribute('aria-busy');
    }
  };
  scroll.addEventListener('scroll', () => {
    if (scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 100) void run(loadMore);
  });
}
function editColumns() {
  let chosen = [...current.columns],
    resetWidths = false,
    dragged;
  const body = document.createElement('div'),
    toolbar = document.createElement('div');
  toolbar.className = 'columns-toolbar';
  const list = document.createElement('div');
  list.className = 'columns-list';
  list.setAttribute('aria-label', 'View columns');
  body.append(toolbar, list);
  let apply, reset;
  const defaults = (table.views.find((view) => view.id === query.view)?.fields ?? []).map((field) => field.name);
  const changed = () => {
    if (apply) apply.disabled = !resetWidths && JSON.stringify(chosen) === JSON.stringify(current.columns);
    if (reset) reset.disabled = JSON.stringify(chosen) === JSON.stringify(defaults) && (!query.widths || resetWidths);
  };
  const move = (name, offset) => {
    const index = chosen.indexOf(name),
      next = index + offset;
    if (next < 0 || next >= chosen.length) return;
    [chosen[index], chosen[next]] = [chosen[next], chosen[index]];
    render();
  };
  function render() {
    list.replaceChildren();
    for (const [index, name] of chosen.entries()) {
      const label = table.fields[name]?.label ?? name,
        row = document.createElement('div');
      row.className = 'column-card';
      row.draggable = true;
      row.tabIndex = 0;
      row.innerHTML = `${icon(columnIcon(table.fields[name]))}<span>${esc(label)}</span>`;
      row.addEventListener('dragstart', (event) => {
        dragged = name;
        event.dataTransfer.setData('text/plain', name);
      });
      row.addEventListener('dragover', (event) => {
        if (dragged && dragged !== name) event.preventDefault();
      });
      row.addEventListener('drop', (event) => {
        event.preventDefault();
        if (!dragged || dragged === name) return;
        chosen.splice(chosen.indexOf(dragged), 1);
        chosen.splice(index, 0, dragged);
        dragged = undefined;
        render();
      });
      row.addEventListener('dragend', () => {
        dragged = undefined;
      });
      row.addEventListener('keydown', (event) => {
        if (event.altKey && ['ArrowUp', 'ArrowDown'].includes(event.key)) {
          event.preventDefault();
          move(name, event.key === 'ArrowUp' ? -1 : 1);
          list.children[chosen.indexOf(name)]?.focus();
        }
      });
      const more = button(
        `${label} column options`,
        () =>
          picker(
            more,
            [
              { label: 'Move up', value: 'up', role: 'menuitem', disabled: index === 0, iconName: 'sortUp' },
              {
                label: 'Move down',
                value: 'down',
                role: 'menuitem',
                disabled: index === chosen.length - 1,
                iconName: 'sortDown',
              },
              { label: 'Remove', value: 'remove', role: 'menuitem', disabled: chosen.length === 1, iconName: 'delete' },
            ],
            {
              label: `${label} column options`,
              menuClass: 'column-picker',
              choose: (value) => {
                if (value === 'remove') {
                  chosen = chosen.filter((column) => column !== name);
                  render();
                } else move(name, value === 'up' ? -1 : 1);
              },
            },
          ),
        { iconName: 'more', iconOnly: true },
      );
      more.setAttribute('aria-haspopup', 'menu');
      more.setAttribute('aria-expanded', 'false');
      row.append(more);
      list.append(row);
    }
    changed();
  }
  const addColumns = button(
    'Add columns',
    () => {
      const panel = document.createElement('dialog');
      panel.className = 'add-column-browser';
      panel.setAttribute('aria-labelledby', 'add-columns-title');
      const title = document.createElement('h3');
      title.id = 'add-columns-title';
      title.textContent = 'Add columns';
      const close = () => {
        lifetime.signal.removeEventListener('abort', close);
        panel.close();
        panel.remove();
        if (!lifetime.signal.aborted && addColumns.isConnected) addColumns.focus();
      };
      const lifetime = dialogLifetime;
      lifetime.signal.addEventListener('abort', close, { once: true });
      panel.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          close();
        }
      });
      panel.addEventListener('cancel', (event) => {
        event.preventDefault();
        close();
      });
      const tabs = document.createElement('div');
      tabs.className = 'add-column-tabs';
      tabs.setAttribute('role', 'tablist');
      const primary = button(table.singular, null);
      primary.setAttribute('role', 'tab');
      primary.setAttribute('aria-selected', 'true');
      const related = button('Related', null, {
        disabled: true,
        title: 'Adding columns from related tables is not supported locally.',
      });
      related.setAttribute('role', 'tab');
      related.setAttribute('aria-selected', 'false');
      tabs.append(primary, related);
      const searchBox = document.createElement('div');
      searchBox.className = 'add-column-search';
      const search = document.createElement('input');
      search.type = 'search';
      search.placeholder = 'Search';
      search.setAttribute('aria-label', 'Search columns');
      searchBox.innerHTML = icon('search');
      searchBox.append(
        search,
        button('All', null, { disabled: true, chevron: true, title: 'All available local columns are shown.' }),
      );
      const options = document.createElement('div');
      options.className = 'add-column-options';
      const renderOptions = () => {
        options.replaceChildren();
        for (const field of Object.values(table.fields)
          .filter(
            (field) =>
              field.validForGrid !== false &&
              !chosen.includes(field.name) &&
              (field.label ?? field.name).toLocaleLowerCase().includes(search.value.toLocaleLowerCase()),
          )
          .sort((left, right) => (left.label ?? left.name).localeCompare(right.label ?? right.name)))
          options.append(
            button(
              field.label ?? field.name,
              () => {
                chosen.push(field.name);
                render();
                renderOptions();
              },
              { iconName: columnIcon(field) },
            ),
          );
      };
      const footer = document.createElement('div');
      footer.className = 'add-column-footer';
      footer.append(button('Close', close, { className: 'secondary' }));
      search.addEventListener('input', renderOptions);
      panel.append(
        title,
        button('Close', close, { iconName: 'close', iconOnly: true, className: 'side-panel-close' }),
        tabs,
        searchBox,
        options,
        footer,
      );
      $('#dialog').append(panel);
      renderOptions();
      panel.showModal();
      search.focus();
    },
    { iconName: 'add' },
  );
  reset = button(
    'Reset to default',
    () => {
      chosen = [...defaults];
      resetWidths = Boolean(query.widths);
      render();
    },
    { iconName: 'reset' },
  );
  toolbar.append(
    addColumns,
    reset,
    button('Download LayoutXML', null, {
      iconName: 'download',
      disabled: true,
      title: 'Downloading an edited view definition is not supported locally.',
    }),
  );
  render();
  const element = dialog(`Edit columns: ${table.label}`, body, [
    [
      'Apply',
      async () => {
        query.columns = chosen;
        if (resetWidths) query.widths = undefined;
        query.page = 1;
        savePreferences(({ widths, ...stored }) => ({
          ...stored,
          columns: chosen,
          widths: resetWidths ? undefined : widths,
        }));
        closeDialog();
        await loadGrid();
      },
      true,
    ],
    ['Cancel', closeDialog],
  ]);
  element.classList.add('side-panel', 'columns-panel');
  const close = button('Close', closeDialog, { iconName: 'close', iconOnly: true, className: 'side-panel-close' });
  element.prepend(close);
  apply = element.querySelector('.primary');
  changed();
}
function columnMenu(trigger, name) {
  const index = current.columns.indexOf(name),
    choices = [
      { label: 'A to Z', value: 'asc', iconName: 'sortUp' },
      { label: 'Z to A', value: 'desc', iconName: 'sortDown' },
      {
        label: 'Group by',
        value: 'group',
        role: 'menuitem',
        separatorBefore: true,
        disabled: true,
        iconName: 'group',
        reason: 'Grouping records is not supported locally.',
      },
      { label: 'Filter by', value: 'filter', role: 'menuitem', iconName: 'filter' },
      { label: 'Column width', value: 'width', role: 'menuitem', separatorBefore: true, iconName: 'columns' },
      {
        label: 'Move right',
        value: 'right',
        role: 'menuitem',
        iconName: 'arrowRight',
        disabled: index === current.columns.length - 1,
      },
    ];
  picker(trigger, choices, {
    label: `${table.fields[name]?.label ?? name} column options`,
    selected: current.sort === name ? (current.direction ?? 'asc') : undefined,
    menuClass: 'column-picker',
    choose: async (value) => {
      if (value === 'asc' || value === 'desc') {
        query.sort = name;
        query.direction = value;
        query.page = 1;
        await loadGrid();
      } else if (value === 'filter') editFilters(name);
      else if (value === 'right') {
        query.columns = [...current.columns];
        [query.columns[index], query.columns[index + 1]] = [query.columns[index + 1], query.columns[index]];
        savePreferences((stored) => ({ ...stored, columns: query.columns }));
        await loadGrid();
      } else if (value === 'width') {
        const body = document.createElement('label');
        body.textContent = 'Width (pixels)';
        const input = document.createElement('input');
        input.type = 'number';
        input.min = '40';
        input.max = '2000';
        input.value = String(query.widths?.[name] ?? Math.round(trigger.closest('th').getBoundingClientRect().width));
        input.setAttribute('aria-label', 'Width (pixels)');
        body.append(input);
        dialog('Column width', body, [
          ['Cancel', closeDialog],
          [
            'Apply',
            async () => {
              if (!input.reportValidity()) return;
              const width = { [name]: Number(input.value) };
              query.widths = { ...query.widths, ...width };
              savePreferences((stored) => ({ ...stored, widths: { ...stored.widths, ...width } }));
              closeDialog();
              await loadGrid();
            },
            true,
          ],
        ]);
      }
    },
  });
}
function editFilters(initialField) {
  const filters = structuredClone(query.filters ?? []),
    body = document.createElement('div');
  let valueControls = [];
  const disposeValues = () => {
    for (const control of valueControls) control.destroy?.();
    valueControls = [];
  };
  if (initialField && !filters.some((filter) => filter.field === initialField))
    filters.push({ field: initialField, operator: 'eq', value: '' });
  const toolbar = document.createElement('div');
  toolbar.className = 'filters-toolbar';
  toolbar.append(
    button(
      'Reset to default',
      () => {
        filters.splice(0);
        render();
      },
      { iconName: 'reset' },
    ),
    button('Download FetchXML', null, {
      disabled: true,
      iconName: 'download',
      title: 'Downloading an edited query definition is not supported locally.',
    }),
    button(
      'Delete all filters',
      () => {
        filters.splice(0);
        render();
      },
      { iconName: 'filter' },
    ),
  );
  const dataMode = document.createElement('div');
  dataMode.className = 'filter-data-mode';
  dataMode.append(
    document.createTextNode('Showing local data'),
    button('Change to retained data', null, {
      disabled: true,
      title: 'Retained Dataverse data is not available in the local simulator.',
    }),
  );
  dataMode.insertAdjacentHTML('beforeend', icon('info'));
  const headings = document.createElement('div');
  headings.className = 'filter-headings';
  headings.innerHTML = '<span>Field</span><span>Operator</span><span>Value</span>';
  const group = button('AND', null, { disabled: true, chevron: true, title: 'All local conditions must match.' });
  group.className = 'filter-group';
  const list = document.createElement('div');
  list.className = 'filter-conditions';
  body.append(toolbar, dataMode, group, headings, list);
  const comparisons = [
      ['eq', 'Equals'],
      ['ne', 'Does not equal'],
    ],
    emptyOperators = [
      ['null', 'Does not contain data'],
      ['not-null', 'Contains data'],
    ];
  const operatorsFor = (field) => [
    ...comparisons,
    ...((field?.type === 'number' && !field.options) || field?.type === 'date'
      ? [
          ['gt', 'Greater than'],
          ['ge', 'Greater than or equal'],
          ['lt', 'Less than'],
          ['le', 'Less than or equal'],
        ]
      : []),
    ...(['text', 'textarea'].includes(field?.type) && !field.options
      ? [
          ['contains', 'Contains'],
          ['not-contains', 'Does not contain'],
          ['begins-with', 'Begins with'],
          ['ends-with', 'Ends with'],
        ]
      : []),
    ...emptyOperators,
  ];
  function render() {
    disposeValues();
    list.replaceChildren();
    for (const [index, filter] of filters.entries()) {
      const row = document.createElement('div');
      row.className = 'filter-row';
      const definition = table.fields[filter.field],
        operators = operatorsFor(definition);
      // Keep explicitly authored like/not-like filters of saved preferences editable.
      if (['like', 'not-like'].includes(filter.operator))
        operators.splice(2, 0, [
          filter.operator,
          filter.operator === 'like' ? 'Matches pattern' : 'Does not match pattern',
        ]);
      const field = pickerButton(
        definition?.label ?? filter.field,
        Object.values(table.fields).map((definition) => ({
          label: definition.label ?? definition.name,
          value: definition.name,
        })),
        {
          label: `Filter ${index + 1} column`,
          selected: filter.field,
          choose: (name) => {
            filter.field = name;
            filter.value = '';
            if (!operatorsFor(table.fields[name]).some(([value]) => value === filter.operator)) filter.operator = 'eq';
            render();
          },
          className: 'filter-picker',
        },
      );
      const operator = pickerButton(
        operators.find(([value]) => value === filter.operator)?.[1] ?? filter.operator,
        operators.map(([value, label]) => ({ label, value })),
        {
          label: `Filter ${index + 1} operator`,
          selected: filter.operator,
          choose: (value) => {
            filter.operator = value;
            render();
          },
          className: 'filter-picker',
        },
      );
      const noValue = ['null', 'not-null'].includes(filter.operator),
        value = document.createElement('div');
      value.className = 'filter-value';
      // Filter values use the same source-typed scalar editors as the record form.
      // Query bounds are independent of the table's write bounds and required level.
      const typed = definition && ['number', 'boolean', 'date'].includes(definition.type);
      let control;
      if (typed)
        control = renderControl(
          {
            ...definition,
            name: `filter-${index + 1}-value`,
            label: `Filter ${index + 1} value`,
            required: !noValue,
            minValue: undefined,
            maxValue: undefined,
          },
          filter.value === '' ? null : filter.value,
          { disabled: noValue },
        );
      if (control) {
        valueControls.push(control);
        value.append(control.element);
        const read = () => {
          try {
            const next = control.read();
            filter.value = definition.type === 'boolean' && next != null ? Number(next) : next;
          } catch {
            /* The editor retains its own validation while a value is incomplete. */
          }
        };
        control.element.addEventListener('input', read);
        control.element.addEventListener('change', read);
      } else {
        const input = document.createElement('input');
        input.setAttribute('aria-label', `Filter ${index + 1} value`);
        input.value = filter.value ?? '';
        input.disabled = noValue;
        input.addEventListener('input', () => {
          filter.value = input.value;
        });
        value.append(input);
      }
      row.append(
        field,
        operator,
        value,
        button(
          'Remove condition',
          () => {
            filters.splice(index, 1);
            render();
          },
          { title: 'Remove condition', iconName: 'delete', iconOnly: true },
        ),
      );
      list.append(row);
    }
  }
  const addRow = () => {
    filters.push({ field: table.nameColumn, operator: 'eq', value: '' });
    render();
  };
  const split = document.createElement('div');
  split.className = 'add-filter-split';
  const add = button('Add', addRow, { iconName: 'add' });
  add.setAttribute('aria-label', 'Add condition');
  const more = button(
    'Add options',
    () =>
      picker(
        more,
        [
          { label: 'Add row', value: 'row', role: 'menuitem', iconName: 'add' },
          {
            label: 'Add group',
            value: 'group',
            role: 'menuitem',
            disabled: true,
            reason: 'Nested filter groups are not supported locally.',
          },
        ],
        { label: 'Add filter options', menuClass: 'column-picker', choose: addRow },
      ),
    { chevron: true, iconOnly: true },
  );
  split.append(add, more);
  body.append(split);
  render();
  const element = dialog(`Edit filters: ${table.label}`, body, [
    [
      'Apply',
      async () => {
        if (valueControls.some((control) => !(control.primary ?? control.element).reportValidity())) return;
        query.filters = filters;
        query.page = 1;
        savePreferences((stored) => ({ ...stored, filters }));
        closeDialog();
        await loadGrid();
      },
      true,
    ],
    ['Cancel', closeDialog],
  ]);
  dialogLifetime.signal.addEventListener('abort', disposeValues, { once: true });
  element.classList.add('side-panel', 'filters-panel');
  element.prepend(button('Close', closeDialog, { iconName: 'close', iconOnly: true, className: 'side-panel-close' }));
}
async function lookup(field) {
  const lifetime = formLifetime;
  await Promise.all((field.targets ?? []).map((entity) => ensureMetadata(entity, { signal: lifetime?.signal })));
  if (lifetime?.signal.aborted) return null;
  return createLookupDialog(field, {
    tables: catalogue.tables,
    api,
    tablePath,
    display,
    dialog,
    closeDialog,
    onDialogCancel,
    pickerButton,
    getLifetime: () => dialogLifetime,
  });
}
async function lookupSuggestions(field, search, { signal } = {}) {
  const targets = (field.targets ?? []).filter((entity) => Object.hasOwn(catalogue.tables, entity));
  const results = await Promise.all(
    targets.map(async (entity) => {
      const destination = await ensureMetadata(entity, { signal }),
        view = (destination.lookupViews ?? destination.views)?.[0];
      const secondary = view?.fields?.find(
        (column) =>
          ![destination.nameColumn, destination.idColumn].includes(column.name) &&
          Object.hasOwn(destination.fields, column.name),
      )?.name;
      const found = await api(
        tablePath(entity) +
          '?query=' +
          encodeURIComponent(
            JSON.stringify({
              search,
              columns: [destination.nameColumn, ...(secondary ? [secondary] : [])],
              ...(view?.id ? { view: view.id } : { scope: 'table' }),
              pageSize: 5,
            }),
          ),
        { signal },
      );
      return found.rows.map((row) => ({
        id: row[destination.idColumn],
        entity,
        name: display(
          row[destination.nameColumn],
          destination.fields[destination.nameColumn],
          row,
          destination.nameColumn,
        ),
        tableLabel: destination.label,
        ...(secondary ? { description: display(row[secondary], destination.fields[secondary], row, secondary) } : {}),
      }));
    }),
  );
  return results.flat().slice(0, 5);
}
async function loadRecord(id, loadState = 1) {
  const token = ++generation;
  contentLoading(id ? 'Loading record and form…' : 'Preparing new record…');
  try {
    const result = id
      ? await api(tablePath(table.entity, id))
      : {
          row: Object.fromEntries(
            Object.values(table.fields)
              .filter((field) => field.defaultValue !== undefined)
              .map((field) => [field.name, field.defaultValue]),
          ),
        };
    if (token !== generation) return;
    record = result.row;
    touchedFields = new Set();
    recordCapabilities = result.capabilities ?? table.capabilities;
    setLoadedFormType(id);
    if (!id) applyNewRecordDefaults();
    initialRecord = structuredClone(record);
    const requestedTab = selectRecordForm(result.etag, loadState);
    await renderRecord({ loaded: true, loadState });
    if (token !== generation) return;
    if (id)
      remember({
        label: record[table.nameColumn] ?? table.singular,
        url: location.pathname + location.search,
        app: app.uniqueName,
      });
    contentLoaded();
    if (requestedTab) $('#content [role="tab"][aria-selected="true"]')?.focus();
  } catch (error) {
    if (token === generation)
      loadFailed(error, () => {
        disposeClient();
        dirty = false;
        return loadRecord(id, loadState);
      });
  }
}

function setLoadedFormType(id) {
  const stateField = Object.values(table.fields).find(
    (field) =>
      field.dataverseType === 'state' &&
      field.options?.length === 2 &&
      field.options.every((option) => [0, 1].includes(Number(option.value))),
  );
  if (!id) loadedFormType = 1;
  else if (stateField && Number(record[stateField.name]) === 1) loadedFormType = 4;
  else loadedFormType = 2;
  if (loadedFormType === 4) dropDisabledOverrides();
}
// An inactive record keeps its default read-only presentation, so script-set disabled state does not apply to it.
function dropDisabledOverrides() {
  for (const states of clientControlState.values()) states.delete('disabled');
}
// Script-set state for a control that the rendered form no longer has is dropped; the names match the runtime's controlName.
function dropRemovedControlState(form) {
  const cells = form.tabs.flatMap((tab) => tab.sections.flatMap((section) => section.fields));
  const present = new Set([
    ...cells.map((cell) => cell.sourceControl?.id ?? cell.name),
    ...(form.regionControls ?? []).map((control) => control.id),
  ]);
  const known = [...clientControlState.keys()];
  for (const name of known) if (!present.has(name)) clientControlState.delete(name);
}

// The lookup default that lookupDefaults wrote: the id with the target table and primary name, as a picked value holds them.
// A table named in the link is used only when the field targets it (or targets no table) and the catalogue has it; a link
// naming any other table falls back to the field's single target, and with several targets the default is dropped.
function lookupDefault(field, defaults) {
  const typed = defaults.get(`${field.name}type`);
  const single = field.targets?.length === 1 ? field.targets[0] : undefined;
  const entity = typed === undefined ? single : (lookupTableFrom(field, typed) ?? single);
  if (typed !== undefined && entity === undefined) return undefined;
  const name = defaults.get(`${field.name}name`);
  return {
    id: defaults.get(field.name),
    entity,
    ...(name === undefined ? {} : { name }),
  };
}
function lookupTableFrom(field, entity) {
  const targeted = !field.targets?.length || field.targets.includes(entity);
  return targeted && Object.hasOwn(catalogue.tables, entity) ? entity : undefined;
}
function applyNewRecordDefaults() {
  const principal = staffSession?.current,
    principalId = principal?.principalId ?? principal?.id;
  if (principalId && Object.hasOwn(catalogue.tables, 'systemuser'))
    for (const field of Object.values(table.fields)) {
      if (
        field.dataverseType === 'owner' &&
        field.defaultValue === undefined &&
        !Object.hasOwn(record, field.name) &&
        field.targets?.includes('systemuser')
      )
        record[field.name] = { id: principalId, entity: 'systemuser', name: principal.name ?? principalId };
    }
  const defaults = new Map(new URLSearchParams(new URLSearchParams(location.search).get('extraqs') ?? ''));
  const initialValues = Object.values(table.fields)
    .filter(
      (field) => defaults.has(field.name) && !field.isPrimaryId && field.validForCreate !== false && hasControl(field),
    )
    .map((field) => {
      const value = defaults.get(field.name);
      let initialValue;
      if (field.type === 'number') initialValue = Number(value);
      else if (field.type === 'boolean') initialValue = value === 'true';
      else if (field.type === 'lookup') initialValue = lookupDefault(field, defaults);
      else initialValue = value;
      return [field.name, initialValue];
    });
  record = { ...record, ...Object.fromEntries(initialValues) };
}

function selectRecordForm(resultEtag, loadState) {
  const requestedForm = new URLSearchParams(location.search).get('formid')?.replace(/[{}]/g, '').toLowerCase();
  const availableForms = appForms(),
    preferredForm = requestedForm === undefined ? storage.get(preferredFormKey()) : requestedForm;
  const matchesPreferredForm = (form) =>
    String(form.id).replace(/[{}]/g, '').toLowerCase() ===
    String(preferredForm ?? '')
      .replace(/[{}]/g, '')
      .toLowerCase();
  const selectedForm = availableForms.find(matchesPreferredForm);
  if (requestedForm && !selectedForm && !table.forms.some(matchesPreferredForm))
    throw Object.assign(new Error('The requested form is unavailable in the selected exported app.'), {
      code: 'FormUnavailable',
    });
  etag = resultEtag;
  formId = selectedForm?.id ?? availableForms[0]?.id;
  if (formId) rememberForm(formId);
  const requestedTab = new URLSearchParams(location.search).get('tabname');
  if (
    requestedTab &&
    !availableForms
      .find((form) => form.id === formId)
      ?.tabs.some((tab) => tab.id === requestedTab && tab.visible !== false)
  )
    throw new Error('The requested form tab is unavailable in the selected exported form.');
  // A save (2) or a refresh (3) keeps the selected tab, even when the URL names another; an open takes the URL's tab.
  const keepsTab = loadState === 2 || loadState === 3;
  activeTab = keepsTab && activeTab ? activeTab : requestedTab;
  return requestedTab;
}
// A render that follows a data load (loaded) runs OnLoad with that load state: 2 after a save, 3 after data.refresh.
// A plain re-render (tab, layout) runs no OnLoad; the first render of the form runs it once.
async function renderRecord({ loaded = false, loadState = 1 } = {}) {
  provenance.beginUI();
  renderRecordStatus();
  setFormNotification(null, undefined, REQUIRED_FIELDS_NOTIFICATION);
  const {
    renderGeneration,
    content,
    existing,
    recordCard,
    header,
    availableForms,
    selectedForm,
    actualForm,
    renderingForm,
    renderingLifetime,
  } = prepareRecordSurface();
  await ensureRecordSubgridMetadata(selectedForm);
  if (renderGeneration !== generation || renderingForm !== formId || renderingLifetime.signal.aborted) return;
  provenance.setContext({
    pageType: 'entityrecord',
    entity: table.entity,
    formId: selectedForm.id,
    appId: app.id,
    state: 'ready',
  });
  normalizeRecordFormUrl(selectedForm);
  appendRecordFormPicker(header, availableForms, selectedForm);
  appendRecordScriptWarning(header, selectedForm);
  const availableTabs = createRecordTabs(selectedForm, recordCard, content);
  const { form, tab, columns } = createRecordForm(actualForm, availableTabs);
  renderRecordSections(tab, columns, selectedForm, existing);
  attachRecordFormEvents(form);
  content.append(form);
  recordCard.title =
    selectedForm.source === 'solution'
      ? 'Exported solution form · unsupported controls remain read-only.'
      : 'Form generated from available metadata.';
  const initializing = !clientRuntime;
  if (initializing) clientRuntime = createShellClient(selectedForm);
  const runtime = clientRuntime;
  const ready = Promise.all(controls.map((entry) => entry.control.ready));
  // An in-place reload keeps the runtime: only its script-added OnLoad handlers run again, with the reload's load state.
  const runsOnLoad = initializing || loaded;
  if (catalogue.clientExtensions?.trusted === true)
    clientReady = ready
      .then(() => (initializing ? runtime.prepare() : undefined))
      .then(() => runtime === clientRuntime && renderGeneration === generation && refreshCommandRules('form'))
      .then(() => {
        if (runsOnLoad && runtime === clientRuntime && renderGeneration === generation)
          return runtime.dispatch('onload', undefined, loadState, { formHandlers: initializing });
      });
  else await ready;
  await clientReady;
  if (runtime !== clientRuntime || renderGeneration !== generation) return;
  dropRemovedControlState(selectedForm);
  for (const [name, states] of clientControlState)
    for (const [key, value] of states) applyControlState(name, key, value);
  // OnLoad may have changed a field. Recheck built-in conditions without launching custom handlers twice.
  await refreshCommandRules('form', { preserve: true });
}

function renderRecordStatus() {
  if (loadedFormType === 4) {
    let banner = $('#record-status');
    if (!banner) {
      banner = document.createElement('div');
      banner.id = 'record-status';
      banner.setAttribute('role', 'status');
      ($('#form-notifications') ?? $('#commands')).before(banner);
    }
    const state = Object.values(table.fields).find((field) => field.dataverseType === 'state');
    const label =
      state?.options?.find((option) => String(option.value) === String(record?.[state.name]))?.label ??
      String(record?.[state?.name] ?? '');
    const glyph = document.createElement('span');
    glyph.innerHTML = icon('lock');
    glyph.setAttribute('aria-hidden', 'true');
    banner.replaceChildren(glyph, document.createTextNode(`Read-only This record’s status: ${label}`));
  } else $('#record-status')?.remove();
}

function prepareRecordSurface() {
  const renderGeneration = generation;
  formLifetime?.abort();
  formLifetime = new AbortController();
  tabObserver?.disconnect();
  disposeControls();
  const content = $('#content');
  content.replaceChildren();
  content.className = 'record-content';
  const existing = Boolean(record[table.idColumn]);
  document.title = `${existing ? (record[table.nameColumn] ?? table.singular) : 'New ' + table.singular} - ${app.name} · Mirage`;
  renderCommands('form', { loading: true });
  const recordCard = document.createElement('div');
  recordCard.className = 'record-card';
  content.append(recordCard);
  const header = document.createElement('div');
  header.className = 'record-header';
  const recordTitle = esc(existing ? (record[table.nameColumn] ?? '(No name)') : 'New ' + table.singular);
  let savedState;
  if (dirty) savedState = 'Unsaved changes';
  else if (existing) savedState = 'Saved';
  else savedState = 'New record';
  header.innerHTML = `<div class="record-identity"><div class="record-title"><h1>${recordTitle}</h1><span class="record-saved" id="save-status"> - ${savedState}</span></div><div class="record-subtitle"><small>${esc(table.singular)}</small></div></div>`;
  recordCard.append(header);
  const availableForms = appForms();
  const selectedForm = availableForms.find((form) => form.id === formId) ?? availableForms[0];
  const actualForm = modelBinding(
    'form',
    selectedForm.id === 'generated' ? `${table.entity}:generated` : selectedForm.id,
    { entity: table.entity, sourceKind: selectedForm.source },
  );
  provenance.bind(recordCard, { context: [actualForm, modelBinding('table', table.entity)] });
  bindModel(header, modelBinding('platform-shell', 'record-header', { sourceKind: 'platform' }));
  const renderingForm = formId,
    renderingLifetime = formLifetime;
  return {
    renderGeneration,
    content,
    existing,
    recordCard,
    header,
    availableForms,
    selectedForm,
    actualForm,
    renderingForm,
    renderingLifetime,
  };
}

function ensureRecordSubgridMetadata(selectedForm) {
  return Promise.all(
    [
      ...new Set(
        selectedForm.tabs
          .flatMap((tab) => tab.sections.flatMap((section) => section.fields))
          .map((cell) => cell.subgrid?.entity)
          .filter(Boolean),
      ),
    ].map((entity) => ensureMetadata(entity)),
  );
}

function normalizeRecordFormUrl(selectedForm) {
  if (new URLSearchParams(location.search).has('formid')) {
    const url = new URL(location.href);
    url.searchParams.set('formid', selectedForm.id);
    history.replaceState(history.state, '', url);
  }
}

function appendRecordFormPicker(header, availableForms, selectedForm) {
  if (availableForms.length > 1) {
    const separator = document.createElement('span');
    separator.textContent = '·';
    separator.setAttribute('aria-hidden', 'true');
    header.querySelector('.record-subtitle').append(
      separator,
      pickerButton(
        selectedForm.name,
        [...availableForms]
          .sort((left, right) => Number(right.id === selectedForm.id) - Number(left.id === selectedForm.id))
          .map((form) => ({ label: form.name, value: form.id })),
        {
          label: 'Record form',
          selected: selectedForm.id,
          className: 'form-chooser',
          menuClass: 'form-picker',
          choose: async (id) => {
            const changingForm = id !== formId;
            captureDraft();
            disposeClient();
            formId = id;
            rememberForm(id);
            const url = new URL(location.href);
            url.searchParams.set('formid', id);
            if (changingForm) url.searchParams.delete('tabname');
            history.replaceState(history.state, '', url);
            await renderRecord();
          },
        },
      ),
    );
  }
}

function appendRecordScriptWarning(header, selectedForm) {
  if (selectedForm.hasScripts) {
    const warning = document.createElement('span');
    warning.className = 'script-indicator';
    warning.textContent = catalogue.clientExtensions?.trusted ? 'Local Solution scripts' : 'Local scripts disabled';
    warning.title = catalogue.clientExtensions?.trusted
      ? 'Explicitly trusted exported scripts execute against the bounded local client API.'
      : 'Trust local Solution client extensions in configuration to run exported form events.';
    header.append(warning);
  }
}

function createRecordTabs(selectedForm, recordCard, content) {
  const tabs = document.createElement('div');
  tabs.className = 'tabs';
  tabs.setAttribute('role', 'tablist');
  const availableTabs = selectedForm.tabs.filter((tab) => layoutVisible(tab));
  activeTab = availableTabs.some((tab) => tab.id === activeTab) ? activeTab : availableTabs[0]?.id;
  const chooseTab = async (tab, focus = false) => {
    captureDraft();
    activeTab = tab.id;
    await renderRecord();
    if (focus) $('#content [role="tab"][aria-selected="true"]')?.focus();
  };
  for (const [index, tab] of availableTabs.entries()) {
    const tabButton = button(layoutLabel(tab), () => chooseTab(tab));
    tabButton.id = `record-tab-${index}`;
    tabButton.dataset.id = `tablist-${tab.id}`;
    bindModel(tabButton, modelBinding('tab', `${provenanceFormId()}:${tab.id}`));
    tabButton.setAttribute('role', 'tab');
    tabButton.setAttribute('aria-controls', 'record-form');
    tabButton.setAttribute('aria-selected', String(tab.id === activeTab));
    tabButton.tabIndex = tab.id === activeTab ? 0 : -1;
    tabs.append(tabButton);
  }
  const tabButtons = [...tabs.children];
  const moreTabs = button(
    'More tabs',
    () =>
      picker(
        moreTabs,
        availableTabs.map((tab) => ({ label: layoutLabel(tab), value: tab.id })),
        {
          label: 'Record tabs',
          selected: activeTab,
          choose: (id) =>
            chooseTab(
              availableTabs.find((tab) => tab.id === id),
              true,
            ),
        },
      ),
    { iconName: 'more', iconOnly: true },
  );
  moreTabs.setAttribute('aria-haspopup', 'dialog');
  moreTabs.setAttribute('aria-expanded', 'false');
  moreTabs.hidden = true;
  tabs.addEventListener('keydown', (event) => handleRecordTabKeydown(event, availableTabs, chooseTab));
  const assist = button('Form assist', null, {
    iconName: 'pageForm',
    disabled: true,
    className: 'form-assist',
    title: 'Form assist is not supported locally.',
  });
  tabs.append(moreTabs, assist);
  recordCard.append(tabs);
  tabObserver = new ResizeObserver(() => fitRecordTabLayout({ tabButtons, moreTabs, tabs, assist, content }));
  tabObserver.observe(tabs);
  tabObserver.observe(content);
  return availableTabs;
}

function handleRecordTabKeydown(event, availableTabs, chooseTab) {
  if (event.target.getAttribute('role') !== 'tab' || !['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key))
    return;
  event.preventDefault();
  const index = availableTabs.findIndex((tab) => tab.id === activeTab);
  let next;
  if (event.key === 'Home') next = 0;
  else if (event.key === 'End') next = availableTabs.length - 1;
  else next = (index + (event.key === 'ArrowRight' ? 1 : -1) + availableTabs.length) % availableTabs.length;
  void run(() => chooseTab(availableTabs[next], true));
}

function fitRecordTabLayout({ tabButtons, moreTabs, tabs, assist, content }) {
  tabButtons.forEach((button) => {
    button.hidden = false;
  });
  moreTabs.hidden = true;
  const gap = 22,
    budget = tabs.clientWidth - 42 - assist.offsetWidth - gap;
  const selected = tabButtons.find((entry) => entry.getAttribute('aria-selected') === 'true');
  let used = (selected?.offsetWidth ?? 0) + gap,
    overflow = false;
  for (const entry of tabButtons) {
    if (entry === selected) continue;
    const width = entry.offsetWidth + gap;
    const fits = innerWidth > 650 && used + width <= budget - 45;
    entry.hidden = !fits;
    if (fits) used += width;
    else overflow = true;
  }
  moreTabs.hidden = !overflow;
  const form = content.querySelector('.form-layout');
  if (form)
    form.style.setProperty(
      '--form-usable-height',
      Math.max(
        0,
        content.clientHeight -
          (form.getBoundingClientRect().top - content.getBoundingClientRect().top + content.scrollTop) -
          20,
      ) + 'px',
    );
}

function createRecordForm(actualForm, availableTabs) {
  const form = document.createElement('form');
  form.id = 'record-form';
  bindModel(form, actualForm, { coverage: 'self' });
  form.className = 'form-layout';
  form.setAttribute('role', 'tabpanel');
  form.setAttribute('aria-labelledby', `record-tab-${availableTabs.findIndex((tab) => tab.id === activeTab)}`);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void run(() => saveRecord(false));
  });
  const tab = availableTabs.find((tab) => tab.id === activeTab);
  const widths = tab?.columnWidths?.length ? tab.columnWidths : [100];
  form.dataset.columns = String(widths.length);
  widths.forEach((width, index) => form.style.setProperty('--column-' + (index + 1), Math.max(1, width) + 'fr'));
  form.style.gridTemplateColumns = widths.map((width) => `${Math.max(1, width)}fr`).join(' ');
  const columns = widths.map(() => {
    const column = document.createElement('div');
    column.className = 'form-column';
    form.append(column);
    return column;
  });
  return { form, tab, columns };
}

function renderRecordSections(tab, columns, selectedForm, existing) {
  for (const section of tab?.sections ?? []) {
    if (!layoutVisible(section, tab)) continue;
    // Native-style markers (data-id) name each section, field and subgrid as the exported form does, for tools such as Lense X-ray.
    const panel = document.createElement('section');
    panel.className = 'form-section';
    bindModel(
      panel,
      modelBinding(
        'section',
        `${provenanceFormId()}:${section.sourceStructure?.id ?? section.name ?? section.column}`,
        { formId: selectedForm.id },
      ),
      { coverage: 'self' },
    );
    if (section.name) panel.dataset.id = section.name;
    if (layoutLabel(section, tab) && section.showLabel !== false) {
      const title = document.createElement('h2');
      title.textContent = layoutLabel(section, tab);
      panel.append(title);
    }
    if (section.labelPosition) panel.dataset.labelPosition = section.labelPosition;
    if (section.labelAlignment) panel.dataset.labelAlignment = section.labelAlignment;
    const fields = document.createElement('div');
    fields.className = 'section-fields';
    fields.dataset.columns = String(section.columns ?? 1);
    panel.append(fields);
    for (const cell of section.fields) appendRecordCell(cell, section, fields, existing);
    reflowSectionFields(fields);
    columns[Math.max(0, section.column ?? 0)]?.append(panel);
  }
}

function appendRecordCell(cell, section, fields, existing) {
  const position = (element) => {
    element.hidden =
      clientControlState.get(cell.sourceControl?.id ?? cell.name)?.get('hidden') ?? cell.visible === false;
    if (cell.column !== undefined)
      element.style.gridColumn = `${cell.column + 1} / span ${Math.min(cell.colspan ?? 1, section.columns ?? 1)}`;
    formCellLayouts.set(element, cell);
    fields.append(element);
  };
  if (cell.spacer) {
    const spacer = document.createElement('div');
    spacer.className = 'form-spacer';
    spacer.setAttribute('aria-hidden', 'true');
    position(spacer);
    return;
  }
  if (cell.subgrid) {
    position(renderSubgrid(cell));
    return;
  }
  if (!cell.supported || !table.fields[cell.name]) {
    const unsupported = document.createElement('p');
    unsupported.className = 'unsupported';
    unsupported.textContent = `${cell.label ?? 'Control'}: ${cell.reason ?? 'Unsupported control'}`;
    bindModel(unsupported, controlBinding(cell), {
      availability: [{ capability: 'control-rendering', reason: 'unsupported-local-control' }],
    });
    position(unsupported);
    return;
  }
  const field = { ...table.fields[cell.name], label: cell.label ?? table.fields[cell.name].label };
  const disabled = controlDisabled(
    cell,
    field,
    clientControlState.get(cell.sourceControl?.id ?? field.name)?.get('disabled'),
  );
  const wrapper = document.createElement('div');
  wrapper.className = 'field';
  bindModel(wrapper, controlBinding(cell));
  const label = document.createElement('label');
  label.htmlFor = 'field-' + (cell.sourceControl?.id ?? field.name);
  label.textContent = field.label;
  if (field.required) {
    const required = document.createElement('span');
    required.className = 'required';
    required.setAttribute('aria-hidden', 'true');
    required.textContent = '*';
    label.append(required);
  }
  if (cell.showLabel === false) label.className = 'sr-only';
  setFieldLock(
    label,
    disabled && (cell.disabled || field.isPrimaryId || field[existing ? 'validForUpdate' : 'validForCreate'] === false),
  );
  const name = cell.sourceControl?.id ?? field.name;
  const control = renderFieldControl(cell, field, disabled);
  wrapper.dataset.id = name;
  control.element.dataset.id ??= `${name}.fieldControl-${field.type}`;
  wrapper.append(label, control.element);
  position(wrapper);
  controls.push({ name: field.name, controlName: name, cell, wrapper, label, control, disabled });
}

/** Shows (message) or removes (null) a form notification, keyed by id, in the form notification host. */
function setFormNotification(message, level, id) {
  let host = $('#form-notifications'),
    element = [...(host?.children ?? [])].find((element) => element.dataset.formNotification === id);
  if (message == null) {
    element?.remove();
    return;
  }
  if (!host) {
    host = document.createElement('div');
    host.id = 'form-notifications';
    $('#commands').before(host);
  }
  if (!element) {
    element = document.createElement('p');
    element.dataset.formNotification = id;
    element.setAttribute('role', 'status');
    host.append(element);
  }
  if (level === 'ERROR') element.className = 'error';
  else if (level === 'WARNING') element.className = 'warning';
  else element.className = 'info';
  element.replaceChildren();
  const glyph = document.createElement('span');
  glyph.innerHTML = icon('info');
  glyph.setAttribute('aria-hidden', 'true');
  element.append(glyph, document.createTextNode(message));
}

function attachRecordFormEvents(form) {
  const markDirty = (event) => {
    const entry = controls.find(
      (entry) => entry.control.element === event.target || entry.control.element.contains(event.target),
    );
    if (!entry || entry.disabled || !entry.control.supported) return;
    touchedFields.add(entry.name);
    dirty = true;
    notice('');
    $('#save-status').textContent = ' - Unsaved changes';
  };
  form.addEventListener('input', (event) => {
    markDirty(event);
    clearRequiredMessage(event.target);
  });
  form.addEventListener('change', (event) => {
    handleRecordFormChange(event, markDirty);
    clearRequiredMessage(event.target);
  });
}

// The native rejection text of a save with a missing business-required field.
const REQUIRED_FIELDS_MESSAGE = 'Please make sure all the field requirements are met.';
const REQUIRED_FIELDS_NOTIFICATION = 'required-fields';
let requiredMessageSequence = 0;

const openForm = () => table.forms.find((candidate) => candidate.id === formId);

/** Checks the controls of the open tab and marks those that keep the record from being saved. A required column the user
 * cannot see (its control, section or tab is hidden) does not: nobody could fill it in. */
function reportRecordValidity() {
  const form = $('#record-form');
  form.inert = false;
  const tab = openForm()?.tabs.find((candidate) => candidate.id === activeTab);
  // A section or tab that a script just hid stays on the page until the next frame draws the form again.
  const leaving = new Set(
    tab?.sections
      .filter((section) => !layoutVisible(tab) || !layoutVisible(section, tab))
      .flatMap((item) => item.fields),
  );
  const primaries = controls
    .filter((entry) => entry.wrapper.hidden || leaving.has(entry.cell))
    .map((entry) => entry.control.primary ?? entry.control.element)
    .filter((primary) => primary.required);
  for (const primary of primaries) primary.required = false;
  try {
    const valid = form.reportValidity();
    if (!valid) markMissingFields(form);
    return valid;
  } finally {
    for (const primary of primaries) primary.required = true;
  }
}

const emptyColumn = (value) => value == null || value === '' || (Array.isArray(value) && !value.length);

/** The first other tab the user can open that shows an empty required column in a visible, enabled control. */
function tabWithMissingColumn() {
  const missing = (cell) => {
    const name = cell.sourceControl?.id ?? cell.name,
      field = table.fields[cell.name];
    if (!field || !cell.supported || cell.readOnlyText || !emptyColumn(record[cell.name])) return false;
    const state = clientControlState.get(name);
    // The platform fills an omitted system-required column of a new row, and a Yes/No column always has a value.
    const byMetadata =
      field.required &&
      field.type !== 'boolean' &&
      (record[table.idColumn] || String(field.requiredLevel ?? '').toLowerCase() !== 'systemrequired');
    const required = state?.get('required') ?? (byMetadata ? 'required' : 'none');
    return (
      required === 'required' &&
      !(state?.get('hidden') ?? cell.visible === false) &&
      !controlDisabled(cell, field, state?.get('disabled'))
    );
  };
  return openForm()?.tabs.find(
    (tab) =>
      tab.id !== activeTab &&
      layoutVisible(tab) &&
      tab.sections.some((section) => layoutVisible(section, tab) && section.fields.some(missing)),
  );
}

/** Names each missing field beside its control, notifies the form and moves focus to the first missing control. */
function markMissingFields(form) {
  const missing = [...form.querySelectorAll('input,select,textarea')].filter(
    (input) => input.willValidate && !input.validity.valid,
  );
  for (const input of missing) showRequiredMessage(input);
  setFormNotification(REQUIRED_FIELDS_MESSAGE, 'ERROR', REQUIRED_FIELDS_NOTIFICATION);
  missing[0]?.focus();
  missing[0]?.scrollIntoView({ block: 'center' });
}

function showRequiredMessage(input) {
  const message = document.createElement('p');
  message.id = `required-message-${++requiredMessageSequence}`;
  message.className = 'field-message';
  message.dataset.requiredMessage = '';
  message.textContent = REQUIRED_FIELDS_MESSAGE;
  setDescribedBy(input, [...withoutRequiredMessages(input), message.id]);
  input.setAttribute('aria-invalid', 'true');
  (input.closest('.field') ?? input.parentElement).append(message);
}

/** A marked control that now holds a valid value loses its message; the form notice goes with the last one. */
function clearRequiredMessage(target) {
  if (!target.willValidate || target.getAttribute('aria-invalid') !== 'true' || !target.validity.valid) return;
  setDescribedBy(target, withoutRequiredMessages(target));
  target.removeAttribute('aria-invalid');
  if (!$('#record-form [aria-invalid="true"]')) setFormNotification(null, undefined, REQUIRED_FIELDS_NOTIFICATION);
}

/** The ids a control references through aria-describedby, minus the required messages this code added. */
function withoutRequiredMessages(input) {
  const ids = (input.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean);
  return ids.filter((id) => !removeRequiredMessage(id));
}

/** Removes the element with this id when this code created it as a required message; reports whether it did. */
function removeRequiredMessage(id) {
  const element = document.getElementById(id);
  if (!element?.hasAttribute('data-required-message')) return false;
  element.remove();
  return true;
}

/** Writes the token list, or drops the attribute when no reference is left. */
function setDescribedBy(input, ids) {
  if (ids.length) input.setAttribute('aria-describedby', ids.join(' '));
  else input.removeAttribute('aria-describedby');
}

function handleRecordFormChange(event, markDirty) {
  markDirty(event);
  const entry = controls.find(
    (entry) => entry.control.element === event.target || entry.control.element.contains(event.target),
  );
  if (!entry || entry.disabled) return;
  const runtime = clientRuntime,
    ready = clientReady;
  clientChanges = clientChanges
    .catch(() => {})
    .then(async () => {
      await ready;
      if (runtime !== clientRuntime) return;
      captureDraft();
      await runtime?.dispatch('onchange', entry.name);
      refreshCommandRules('form');
    });
  clientChanges.catch((error) => notice(error.message, true));
}
function bindPcfState(
  { element, state, componentName, formFactor, constructorName, viewId },
  placement,
  lease,
  { context = modelContexts(), viewTable } = {},
) {
  const binding =
    state === 'mounted'
      ? modelBinding('pcf', componentName, {
          formFactor,
          mountState: state,
          constructorName,
          namespace: constructorName?.includes('.')
            ? constructorName.slice(0, constructorName.lastIndexOf('.'))
            : undefined,
        })
      : modelBinding('platform-control', `pcf-${state}`, { sourceKind: 'platform', mountState: state });
  provenance.update(
    element,
    {
      owner: binding,
      context: [
        placement,
        ...context,
        ...(state !== 'mounted' && componentName
          ? [modelBinding('pcf', componentName, { relationship: 'configured-implementation' })]
          : []),
        ...(viewId && viewTable ? [{ ...viewBinding(viewTable, viewId), relationship: 'current-view' }] : []),
      ],
      facts:
        state === 'mounted'
          ? [
              {
                subject: binding.key,
                predicate: 'mounted-form-factor',
                dimension: 'context',
                proof: 'mirage-registry',
                binding,
                reason: `pcf-form-factor-${Number.isSafeInteger(formFactor) ? formFactor : 'unknown'}`,
              },
            ]
          : [],
      sourceKeys: [binding.key],
      sourceRefs: renderSourceRefs(binding.key),
      availability: [{ capability: 'component-mount', reason: state }],
    },
    lease,
  );
}
function renderFieldControl(cell, field, disabled) {
  const lease = provenance.currentLease();
  return renderControl(field, record[field.name], {
    controlId: cell.sourceControl?.id ?? field.name,
    provenance: (event) => bindPcfState(event, controlBinding(cell), lease),
    disabled,
    tables: catalogue.tables,
    lookup,
    lookupSuggestions,
    formatting: catalogue.formatting,
    readOnlyText: cell.readOnlyText,
    rows: cell.rowspan,
    pcf: cell.pcf,
    clientExtensions: catalogue.clientExtensions,
    record,
    fields: table.fields,
    entity: table.entity,
    recordId: record[table.idColumn],
    webAPI: () => clientRuntime?.Xrm.WebApi,
    isOffline: () => offlineState?.mode === 'offline',
    staffContext: staffSession?.current?.context,
    fieldRights: recordCapabilities?.fields,
    user: staffSession?.current
      ? { id: staffSession.current.principalId ?? staffSession.current.id, name: staffSession.current.name }
      : undefined,
    formatted: record[field.name + '@OData.Community.Display.V1.FormattedValue'],
    logicalName: record[field.name + '@Microsoft.Dynamics.CRM.lookuplogicalname'],
  });
}
function applyControlState(name, key, value) {
  const entry = controls.find((entry) => entry.controlName === name);
  if (!entry) return;
  switch (key) {
    case 'hidden':
      entry.wrapper.hidden = value;
      reflowSectionFields(entry.wrapper.parentElement);
      break;
    case 'options':
      if (entry.cell?.pcf) break;
      entry.control.setOptions(value.map((option) => ({ label: option.text, value: option.value })));
      break;
    case 'label':
      applyLabelState(entry, value);
      break;
    case 'focus':
      (entry.control.primary ?? entry.control.element).focus();
      break;
    case 'required':
      applyRequiredState(entry, value);
      break;
    case 'disabled':
      applyDisabledState(entry, value);
      break;
    default:
      if (key.startsWith('notification:')) applyClientNotification(name, entry, key, value);
  }
}

function applyLabelState(entry, value) {
  const locked = Boolean(entry.label.querySelector('.field-lock')),
    required = entry.label.querySelector('.required');
  entry.label.textContent = value;
  if (required) entry.label.append(required);
  setFieldLock(entry.label, locked);
  (entry.control.primary ?? entry.control.element).setAttribute('aria-label', value);
}

function applyRequiredState(entry, value) {
  (entry.control.primary ?? entry.control.element).required = value === 'required';
  if (value !== 'required') entry.label.querySelector('.required')?.remove();
  else if (!entry.label.querySelector('.required')) {
    const marker = document.createElement('span');
    marker.className = 'required';
    marker.setAttribute('aria-hidden', 'true');
    marker.textContent = '*';
    entry.label.append(marker);
  }
}

function applyDisabledState(entry, value) {
  entry.disabled = controlDisabled(entry.cell, table.fields[entry.name], value);
  if (entry.control.setDisabled) entry.control.setDisabled(entry.disabled);
  else
    for (const node of [
      entry.control.element,
      ...entry.control.element.querySelectorAll('input,textarea,select,button'),
    ])
      if ('disabled' in node) node.disabled = entry.disabled;
  const field = table.fields[entry.name];
  setFieldLock(
    entry.label,
    entry.disabled &&
      (entry.cell.disabled ||
        field.isPrimaryId ||
        field[record?.[table.idColumn] ? 'validForUpdate' : 'validForCreate'] === false),
  );
}

function applyClientNotification(name, entry, key, value) {
  const id = key.slice(13);
  let message = [...entry.wrapper.querySelectorAll('[data-client-notification]')].find(
    (element) => element.dataset.clientNotification === id,
  );
  if (value == null) message?.remove();
  else {
    if (!message) {
      message = document.createElement('p');
      message.className = 'unsupported';
      message.dataset.clientNotification = id;
      entry.wrapper.append(message);
    }
    message.textContent = value;
  }
  const primary =
    entry.control.primary ??
    (entry.control.element.matches('input,select,textarea')
      ? entry.control.element
      : entry.control.element.querySelector('input,select,textarea'));
  const messages = [...(clientControlState.get(name) ?? [])]
    .filter(([key, value]) => key.startsWith('notification:') && value != null)
    .map(([, value]) => value);
  primary?.setCustomValidity?.(messages.join('\n'));
}
function createShellClient(selectedForm) {
  const requiredLevels = new Map();
  const cells = selectedForm.tabs
    .flatMap((tab) => tab.sections.flatMap((section) => section.fields))
    .filter((cell) => cell.name && cell.supported);
  const controlName = (cell) => cell.sourceControl?.id ?? cell.name;
  const regionControls = (selectedForm.regionControls ?? []).filter((control) => table.fields[control.name]);
  // The record, table and loaded baseline are read at each call: a save reloads the open form in place.
  const runtime = createFormClientRuntime({
    get table() {
      return table;
    },
    tables: catalogue.tables,
    form: selectedForm,
    get record() {
      return record ?? {};
    },
    get initialRecord() {
      return initialRecord;
    },
    extensions: catalogue.clientExtensions,
    ribbonGrid: () =>
      record ? undefined : { rows: current?.rows ?? [], columns: current?.columns, selected, total: current?.total },
    refreshRibbon: () => {
      if (runtime === clientRuntime) void refreshCommandRules(record ? 'form' : 'grid');
    },
    metadata: (entity) => ensureMetadata(entity),
    getFormType: () => loadedFormType,
    staffContext: staffSession?.current?.context,
    user: staffSession?.current
      ? { id: staffSession.current.principalId ?? staffSession.current.id, name: staffSession.current.name }
      : undefined,
    webApi: (request) => api('/webapi', { method: 'POST', body: JSON.stringify(request) }),
    offline: offlineHost(),
    openPage,
    sidePanes,
    dashboards: app.dashboards,
    pageContext: () =>
      record
        ? {
            pageType: 'entityrecord',
            entityName: table.entity,
            entityId: record[table.idColumn] ?? null,
            formId: selectedForm.id ?? null,
          }
        : { pageType: 'entitylist', entityName: table.entity, viewId: query.view ?? null, viewType: 'savedquery' },
    layoutVisible,
    layoutLabel,
    setLayoutLabel: (item, label, tab) => {
      layoutLabels.set(layoutKey(item, tab), label);
      scheduleLayoutRender();
    },
    setLayoutVisible: (item, visible, tab) => {
      layoutState.set(layoutKey(item, tab), visible);
      scheduleLayoutRender();
    },
    read: (name) => {
      const entry = controls.find((entry) => entry.name === name);
      return entry?.control.supported ? entry.control.read() : record?.[name];
    },
    write: (name, value, { changed = true } = {}) => {
      const field = table.fields[name],
        cell =
          cells.find((cell) => cell.name === name) ?? (selectedForm.attributes?.includes(name) ? { name } : undefined),
        mode = record?.[table.idColumn] ? 'update' : 'create';
      if (
        !record ||
        !cell ||
        field.isPrimaryId ||
        field[mode === 'update' ? 'validForUpdate' : 'validForCreate'] === false ||
        !capability(mode) ||
        recordCapabilities?.fields?.[name]?.[mode] === false
      )
        throw new Error(`Column ${name} cannot be changed by this client extension.`);
      record[name] = value;
      if (changed) {
        touchedFields.add(name);
        dirty = true;
      }
      for (const entry of controls.filter((entry) => entry.name === name)) {
        if (entry.control.setValue) entry.control.setValue(value);
        else {
          const replacement = renderFieldControl(
            entry.cell,
            { ...field, label: entry.cell.label ?? field.label },
            entry.disabled,
          );
          entry.control.element.replaceWith(replacement.element);
          entry.control.destroy?.();
          entry.control = replacement;
        }
        for (const [key, state] of clientControlState.get(entry.controlName) ?? [])
          applyControlState(entry.controlName, key, state);
      }
      if (dirty && $('#save-status')) $('#save-status').textContent = ' - Unsaved changes';
    },
    isDirty: (name) => (name ? touchedFields.has(name) : dirty),
    isValid: (report) => {
      let firstInvalid;
      for (const entry of controls) {
        if (entry.disabled || !entry.control.supported || !entry.wrapper.checkVisibility()) continue;
        const element = entry.control.element,
          inputs = [element, ...element.querySelectorAll('input,select,textarea')].filter((node) => node.willValidate);
        for (const input of inputs) {
          if (report) input.setAttribute('aria-invalid', String(!input.validity.valid));
          if (!input.validity.valid) firstInvalid ??= input;
        }
      }
      if (report) firstInvalid?.reportValidity();
      return !firstInvalid;
    },
    required: (name, value) => {
      if (value !== undefined) {
        requiredLevels.set(name, value);
        for (const cell of cells.filter((cell) => cell.name === name)) {
          const states = clientControlState.get(controlName(cell)) ?? new Map();
          states.set('required', value);
          clientControlState.set(controlName(cell), states);
          applyControlState(controlName(cell), 'required', value);
        }
      }
      const current = requiredLevels.get(name);
      if (current != null) return current;
      if (table.fields[name]?.required) return 'required';
      if (table.fields[name]?.requiredLevel === 'recommended') return 'recommended';
      return 'none';
    },
    controlNames: (name) => [
      ...cells.filter((cell) => !name || cell.name === name).map(controlName),
      ...regionControls.filter((control) => !name || control.name === name).map((control) => control.id),
    ],
    controlField: (name) =>
      cells.find((cell) => controlName(cell) === name)?.name ??
      regionControls.find((control) => control.id === name)?.name,
    isPcfControl: (name) => Boolean(cells.find((cell) => controlName(cell) === name)?.pcf),
    controlState: (name, key, value) => readClientControlState(name, key, value, regionControls, cells, controlName),
    syncChoiceOptions: (caller, fieldName, options, blank) => {
      const sharedPcfBinding = cells.some((cell) => cell.name === fieldName && cell.pcf);
      for (const cell of cells) {
        const name = controlName(cell);
        if (cell.name !== fieldName || cell.readOnlyText || (name !== caller && !sharedPcfBinding)) continue;
        const states = clientControlState.get(name) ?? new Map();
        states.set('optionPlaceholder', blank);
        clientControlState.set(name, states);
        if (name === caller) continue;
        if (cell.pcf) {
          states.set('options', options);
          continue;
        }
        const entry = controls.find((control) => control.controlName === name);
        if (entry && typeof entry.control.setOptions !== 'function') continue;
        readClientControlState(name, 'options', options, regionControls, cells, controlName);
      }
    },
    notification: setFormNotification,
    request: async (entity, id, options = {}) => {
      if (!Object.hasOwn(catalogue.tables, entity)) throw new Error(`Table ${entity} is not imported.`);
      return api(
        tablePath(entity, id ? String(id).replace(/[{}]/g, '') : undefined) +
          (options.query ? '?query=' + encodeURIComponent(JSON.stringify(options.query)) : ''),
        {
          method: options.method ?? 'GET',
          ...(options.etag ? { headers: { 'if-match': options.etag } } : {}),
          ...(options.data ? { body: JSON.stringify(options.data) } : {}),
        },
      );
    },
    save: (close, mode) => saveRecord(close, mode),
    // The context saved as saveandnew is detached by the runtime; the open form becomes a new record with a new context.
    // Only the runtime this host belongs to may open the new record: a runtime replaced since the save started has no claim.
    openNewRecord: () => {
      if (clientRuntime !== runtime) return undefined;
      clientRuntime = undefined;
      return navigate(table.entity, { id: 'new', form: formId });
    },
    refresh: () =>
      loadRoute({
        preserveContent: true,
        reload: { loadState: 3, keepFor: routeKeys(new URLSearchParams(location.search)) },
      }),
    close: returnToGrid,
    openForm: (options) => {
      if (!options || !catalogue.tables[options.entityName]) throw new Error('The target form table is not imported.');
      if (options.useQuickCreateForm || options.openInNewWindow)
        throw new Error('Quick create and separate form windows are not supported locally.');
      return navigate(options.entityName, { id: options.entityId ?? 'new', form: options.formId });
    },
    alert: (text, title) =>
      new Promise((resolve) => {
        const body = document.createElement('p');
        body.textContent = text;
        const element = dialog(title, body, [
          [
            'OK',
            () => {
              resolve();
              closeDialog();
            },
            true,
          ],
        ]);
        onDialogCancel(element, () => resolve());
      }),
    confirm: (text, title) => confirm(title, text),
  });
  globalThis.Xrm = runtime.Xrm;
  return runtime;
}

function readClientControlState(name, key, value, regionControls, cells, controlName) {
  const region = regionControls.find((control) => control.id === name);
  if (region) {
    if (value !== undefined)
      throw new Error(
        `Mirage client API does not support changing the ${region.region} control ${name}: header and footer controls are not rendered locally.`,
      );
    if (key === 'disabled') return true;
    if (key === 'hidden') return false;
    if (key === 'label') return table.fields[region.name]?.label;
    return undefined;
  }
  const entry = controls.find((entry) => entry.controlName === name);
  if (value === undefined) return readCurrentControlState(name, key, entry, cells, controlName);
  if (key === 'options') {
    const cell = cells.find((cell) => controlName(cell) === name);
    if (cell?.readOnlyText || (!cell?.pcf && entry && typeof entry.control.setOptions !== 'function'))
      throw new Error(`Mirage client API does not support changing options for control ${name}.`);
  }
  const states = clientControlState.get(name) ?? new Map();
  states.set(key, value);
  clientControlState.set(name, states);
  applyControlState(name, key, value);
  return true;
}

function readCurrentControlState(name, key, entry, cells, controlName) {
  const cell = cells.find((cell) => controlName(cell) === name);
  if (key === 'disabled')
    return entry?.disabled ?? controlDisabled(cell, table.fields[cell?.name], clientControlState.get(name)?.get(key));
  const current = clientControlState.get(name)?.get(key);
  if (current != null) return current;
  if (key === 'options' && cell)
    return (table.fields[cell.name]?.options ?? []).map((option) => ({ text: option.label, value: option.value }));
  if (key === 'optionPlaceholder' && cell) return true;
  if (key === 'hidden') return entry?.wrapper.hidden ?? cell?.visible === false;
  if (key === 'label') return cell?.label ?? table.fields[cell?.name]?.label;
  return undefined;
}
/** A form sub-grid, or a dashboard list (`cell.dashboard`: the same grid over the view query without a parent record). */
function renderSubgrid(cell) {
  const panel = document.createElement('section');
  const lease = provenance.currentLease();
  const placement = cell.dashboard
    ? {
        key: `dashboard-${modelDrivenControlKey(cell.dashboardId, cell.sourceControl ?? cell.id)}`,
        kind: 'dashboard-control',
        dashboardId: cell.dashboardId,
      }
    : controlBinding(cell);
  const enclosing = cell.dashboard ? [modelBinding('dashboard', cell.dashboardId)] : modelContexts();
  bindModel(panel, placement, { lease, context: enclosing });
  panel.className = 'related-grid';
  if (cell.sourceControl?.id) panel.dataset.id = `dataSetRoot_${cell.sourceControl.id}`;
  const target = catalogue.tables[cell.subgrid.entity],
    parentId = cell.dashboard ? null : record[table.idColumn];
  const label = cell.label?.trim() || target?.label || 'Related records';
  const heading = document.createElement('h3');
  heading.textContent = label;
  const headingRow = document.createElement('div');
  headingRow.className = 'subgrid-heading';
  headingRow.append(heading);
  panel.append(headingRow);
  const unavailable = (message) => subgridUnavailable(panel, message);
  if (!parentId && !cell.dashboard) return unavailable('Save this record to view related records.');
  if (!target) return unavailable('The related table metadata is unavailable.');
  const { field, error: fieldError } = resolveSubgridField(cell, target);
  if (fieldError) return unavailable(fieldError);
  const parentFilters = field ? [{ field, operator: 'eq', value: parentId }] : [];
  let view =
    target.views.find((view) => view.id === cell.subgrid.view) ??
    (cell.dashboard && !cell.subgrid.view
      ? (target.views.find((view) => view.isDefault) ?? target.views[0])
      : undefined);
  if (!view) return unavailable('The exported subgrid view is unavailable.');
  const bindView = (state = 'ready') =>
    provenance.update(
      panel,
      {
        owner: placement,
        context: [
          ...enclosing,
          ...(state === 'ready' ? [{ ...viewBinding(target, view.id), relationship: 'current-view' }] : []),
        ],
        sourceKeys: [placement.key],
        sourceRefs: renderSourceRefs(placement.key),
        availability: state === 'ready' ? [] : [{ capability: 'subgrid-current-view', reason: state }],
      },
      lease,
    );
  bindView();
  if (cell.pcf)
    return renderPcfSubgrid({ cell, panel, placement, lease, enclosing, target, view, parentFilters, bindView });
  let page = 1,
    sort,
    direction = 'asc',
    sequence = 0,
    timer;
  const lifetime = formLifetime;
  lifetime.signal.addEventListener(
    'abort',
    () => {
      clearTimeout(timer);
      sequence++;
    },
    { once: true },
  );
  if (cell.subgrid.viewPickerEnabled) {
    const views = target.views.filter(
      (candidate) =>
        candidate.id === view.id || !cell.subgrid.views?.length || cell.subgrid.views.includes(candidate.id),
    );
    const viewOptions = {
      label: `View for ${label}`,
      selected: view.id,
      search: true,
      menuClass: 'view-picker',
      className: 'subgrid-view-picker',
      choose: async (id) => {
        view = views.find((candidate) => candidate.id === id);
        bindView('pending');
        page = 1;
        sort = undefined;
        direction = 'asc';
        viewOptions.selected = view.id;
        chooseView.querySelector('span').textContent = view.name;
        await load();
      },
    };
    const chooseView = pickerButton(
      view.name,
      views.map((candidate) => ({ label: candidate.name, value: candidate.id, isDefault: candidate.isDefault })),
      viewOptions,
    );
    heading.replaceWith(chooseView);
  }
  const selectedRelated = new Set();
  // Rows a refused bulk delete left selected; the next page load selects them again.
  let keepSelected = new Set();
  const toolbar = document.createElement('div'),
    results = document.createElement('div'),
    footer = document.createElement('div');
  footer.className = 'grid-footer';
  results.className = 'related-results';
  const newRelated = button(
    `New ${target.singular}`,
    () =>
      navigate(target.entity, {
        id: 'new',
        ...(field && parentId
          ? { defaults: lookupDefaults(field, { id: parentId, entity: table.entity, name: record[table.nameColumn] }) }
          : {}),
      }),
    {
      iconName: 'add',
      disabled: target.capabilities?.create === false,
      title: target.capabilities?.create === false ? capabilityReason(target.capabilities) : undefined,
    },
  );
  newRelated.dataset.action = 'new-related';
  const deleteRelated = button('Delete', async () => {
    if (
      !(await confirm(
        'Delete local records',
        `Delete ${selectedRelated.size} selected related records from this Mirage instance?`,
        'Delete',
      ))
    )
      return;
    const outcome = await deleteEach(
      target.entity,
      [...selectedRelated].map((id) => ({ id })),
    );
    keepSelected = new Set(outcome.failed.map((entry) => entry.id));
    try {
      catalogue = await api();
      await load();
    } finally {
      keepSelected = new Set();
    }
    if (outcome.failed.length) throw deletionFailure(outcome);
  });
  deleteRelated.hidden = true;
  toolbar.append(
    newRelated,
    deleteRelated,
    button('Refresh', load, { iconName: 'refresh' }),
    button('Flow', null, { disabled: true, chevron: true, title: 'Flow is not supported locally.' }),
    button('More commands', null, { disabled: true, iconOnly: true, iconName: 'more' }),
  );
  headingRow.append(toolbar);
  const search = document.createElement('input');
  search.type = 'search';
  search.placeholder = 'Filter by keyword';
  search.setAttribute('aria-label', `Filter ${label} by keyword`);
  addSubgridSearch({
    enabled: cell.subgrid.searchEnabled,
    panel,
    search,
    clearTimer: () => clearTimeout(timer),
    resetPage: () => (page = 1),
    setTimer: (value) => (timer = value),
    load,
  });
  panel.append(results, footer);
  let pageLoaded;
  async function load() {
    const token = ++sequence;
    if (!panel.isConnected || lifetime.signal.aborted) return;
    bindView('pending');
    results.setAttribute('aria-busy', 'true');
    results.inert = true;
    footer.textContent = 'Loading related records…';
    try {
      const result = await api(
        tablePath(target.entity) +
          '?query=' +
          encodeURIComponent(
            JSON.stringify({
              view: view.id,
              search: search.value,
              filters: parentFilters,
              pageSize: cell.subgrid.pageSize,
              page,
              sort,
              direction,
            }),
          ),
      );
      if (!panel.isConnected || token !== sequence) return;
      renderSubgridResult({
        result,
        label,
        target,
        view,
        enclosing,
        results,
        footer,
        deleteRelated,
        selectedRelated,
        keepSelected,
        page,
        load,
        previousPage: () => {
          page--;
          return load();
        },
        nextPage: () => {
          page++;
          return load();
        },
        setDirection: (value) => (direction = value),
        setSort: (value) => (sort = value),
        bindView,
      });
      if (pageLoaded)
        void run(async () => {
          await clientReady;
          if (token === sequence && panel.isConnected)
            await pageLoaded({
              table: target,
              rows: result.rows,
              columns: result.columns,
              total: result.total,
              selected: selectedRelated,
            });
        });
    } catch (error) {
      if (panel.isConnected && token === sequence) {
        bindView('error');
        footer.textContent = error.message + ' ';
        footer.append(button('Try again', load));
      }
    } finally {
      if (panel.isConnected && token === sequence) {
        results.setAttribute('aria-busy', 'false');
        results.inert = false;
      }
    }
  }
  queueMicrotask(() => {
    if (!cell.dashboard && !lifetime.signal.aborted)
      pageLoaded = clientRuntime?.bindSubgrid(cell.sourceControl?.id, { refresh: load, signal: lifetime.signal });
    void run(load);
  });
  return panel;
}

function addSubgridSearch({ enabled, panel, search, clearTimer, resetPage, setTimer, load }) {
  if (!enabled) return;
  const searchRow = document.createElement('div');
  searchRow.className = 'subgrid-search';
  const searchBox = document.createElement('div');
  searchBox.className = 'search-box';
  searchBox.innerHTML = icon('search');
  searchBox.append(search);
  searchRow.append(searchBox);
  panel.append(searchRow);
  search.addEventListener('input', () => {
    clearTimer();
    resetPage();
    setTimer(setTimeout(() => run(load), 250));
  });
}

function subgridUnavailable(panel, message) {
  const text = document.createElement('p');
  text.className = 'unsupported';
  text.textContent = message;
  panel.append(text);
  return panel;
}

function resolveSubgridField(cell, target) {
  if (cell.dashboard) return { field: undefined };
  const candidates = Object.values(target.fields).filter(
    (field) => field.type === 'lookup' && field.targets?.includes(table.entity),
  );
  const relationshipName = cell.subgrid.relationship?.toLowerCase();
  const relationship =
    relationshipName &&
    Object.entries(table.relationships ?? {}).find(
      ([name, relation]) =>
        (name.toLowerCase() === relationshipName || relation.schemaName?.toLowerCase() === relationshipName) &&
        relation.entity === target.entity &&
        relation.many === true &&
        relation.from === table.idColumn,
    )?.[1];
  let boundField;
  if (relationshipName) boundField = candidates.find((field) => field.name === relationship?.to);
  else if (candidates.length === 1) boundField = candidates[0];
  if (!boundField) return { error: 'The related table has no unambiguous exported lookup to this record.' };
  return { field: boundField.name };
}

function renderPcfSubgrid({ cell, panel, placement, lease, enclosing, target, view, parentFilters, bindView }) {
  const component = renderPcfDataset(cell, {
    provenance: (event) => {
      bindView(event.state === 'mounted' ? 'ready' : event.state);
      bindPcfState(event, placement, lease, { context: enclosing, viewTable: target });
    },
    clientExtensions: catalogue.clientExtensions,
    staffContext: staffSession?.current?.context,
    webAPI: () => clientRuntime?.Xrm.WebApi,
    isOffline: () => offlineState?.mode === 'offline',
    table: target,
    tables: catalogue.tables,
    view,
    baseFilters: parentFilters,
    query: (input) => api(tablePath(target.entity) + '?query=' + encodeURIComponent(JSON.stringify(input))),
    openRecord: (entity, id) => navigate(entity, { id }),
  });
  formLifetime.signal.addEventListener('abort', () => component.destroy(), { once: true });
  panel.append(component.element);
  return panel;
}

function renderSubgridResult({
  result,
  label,
  target,
  view,
  enclosing,
  results,
  footer,
  deleteRelated,
  selectedRelated,
  keepSelected,
  page,
  load,
  previousPage,
  nextPage,
  setDirection,
  setSort,
  bindView,
}) {
  selectedRelated.clear();
  restoreRelatedSelection(result, target, selectedRelated, keepSelected);
  deleteRelated.hidden = true;
  results.replaceChildren();
  bindView();
  const grid = document.createElement('table');
  grid.setAttribute('aria-label', label);
  appendSubgridColumns(grid, result, view);
  const head = document.createElement('thead'),
    headings = document.createElement('tr'),
    selection = document.createElement('th');
  selection.className = 'selection';
  const gridContext = [
    ...enclosing,
    modelBinding('table', target.entity),
    { ...viewBinding(target, view.id), relationship: 'current-view' },
  ];
  bindModel(selection, modelBinding('platform-control', 'subgrid-selection', { sourceKind: 'platform' }), {
    context: gridContext,
  });
  const all = document.createElement('input');
  all.type = 'checkbox';
  all.setAttribute('aria-label', `Select all ${label}`);
  selection.append(all);
  headings.append(selection);
  appendSubgridHeadings(headings, result, target, gridContext, load, setDirection, setSort);
  head.append(headings);
  grid.append(head);
  const body = renderSubgridRows(result, { target, gridContext, selectedRelated, deleteRelated, all });
  if (selectedRelated.size) updateRelatedSelection(result, target, selectedRelated, deleteRelated, all);
  if (!result.rows.length) {
    const empty = document.createElement('p');
    empty.textContent = 'No related records.';
    results.append(empty);
  } else {
    grid.append(body);
    results.append(grid);
  }
  appendSubgridFooter(footer, result, page, previousPage, nextPage);
}

function appendSubgridColumns(grid, result, view) {
  const columnGroup = document.createElement('colgroup'),
    selectionColumn = document.createElement('col');
  selectionColumn.className = 'selection-column';
  columnGroup.append(selectionColumn);
  const weights = result.columns.map((name) => view.fields.find((field) => field.name === name)?.width ?? 150),
    total = weights.reduce((sum, width) => sum + width, 0);
  grid.style.minWidth = `${total + 48}px`;
  for (const width of weights) {
    const column = document.createElement('col');
    column.style.width = `${(width / total) * 100}%`;
    columnGroup.append(column);
  }
  grid.append(columnGroup);
}

function appendSubgridHeadings(headings, result, target, gridContext, load, setDirection, setSort) {
  for (const name of result.columns) {
    const th = document.createElement('th');
    let arrow = '';
    if (result.sort === name) arrow = result.direction === 'desc' ? ' ↓' : ' ↑';
    th.dataset.id = name;
    const binding = modelBinding('column', `${target.entity}:${name}`, { entity: target.entity, attribute: name });
    bindModel(th, binding, {
      context: gridContext,
      sourceRefs: (target.provenanceRefs ?? []).filter((ref) => ref.componentKey === binding.key),
    });
    th.append(
      button(
        (target.fields[name]?.label ?? name) + arrow,
        () => {
          setDirection(result.sort === name && result.direction !== 'desc' ? 'desc' : 'asc');
          setSort(name);
          return load();
        },
        { chevron: true, disabled: !target.fields[name] },
      ),
    );
    headings.append(th);
  }
}

function renderSubgridRows(result, { target, gridContext, selectedRelated, deleteRelated, all }) {
  const body = document.createElement('tbody');
  const updateSelection = () => updateRelatedSelection(result, target, selectedRelated, deleteRelated, all);
  for (const row of result.rows) {
    const tr = document.createElement('tr');
    const id = String(row[target.idColumn]),
      selection = document.createElement('td');
    selection.className = 'selection';
    bindModel(selection, modelBinding('platform-control', 'subgrid-row-selection', { sourceKind: 'platform' }), {
      context: gridContext,
    });
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.setAttribute('aria-label', `Select ${display(row[target.nameColumn]) || id}`);
    checkbox.checked = selectedRelated.has(id);
    tr.classList.toggle('selected', checkbox.checked);
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) selectedRelated.add(id);
      else selectedRelated.delete(id);
      tr.classList.toggle('selected', checkbox.checked);
      updateSelection();
    });
    selection.append(checkbox);
    tr.append(selection);
    for (const name of result.columns) tr.append(gridCell(target, row, name, gridContext));
    body.append(tr);
  }
  all.addEventListener('change', () => {
    selectedRelated.clear();
    for (const [index, row] of result.rows.entries()) {
      if (all.checked) selectedRelated.add(String(row[target.idColumn]));
      const tr = body.children[index];
      tr.classList.toggle('selected', all.checked);
      tr.querySelector('input').checked = all.checked;
    }
    updateSelection();
  });
  return body;
}

/** Selects the rows of a freshly loaded page that a refused bulk delete kept selected. */
function restoreRelatedSelection(result, target, selectedRelated, keepSelected) {
  for (const row of result.rows) {
    const id = String(row[target.idColumn]);
    if (keepSelected.has(id)) selectedRelated.add(id);
  }
}

function updateRelatedSelection(result, target, selectedRelated, deleteRelated, all) {
  deleteRelated.hidden = !selectedRelated.size;
  deleteRelated.disabled =
    result.capabilities?.delete === false ||
    [...selectedRelated].some(
      (id) => result.rowCapabilities?.[id]?.delete === false || target.protectedIds?.includes(id),
    );
  deleteRelated.title = deleteRelated.disabled ? capabilityReason(result.capabilities ?? target.capabilities) : '';
  all.checked = Boolean(result.rows.length && selectedRelated.size === result.rows.length);
  all.indeterminate = selectedRelated.size > 0 && !all.checked;
}

function appendSubgridFooter(footer, result, page, previousPage, nextPage) {
  footer.replaceChildren(
    document.createTextNode(`Rows: ${result.total >= 0 ? totalLabel(result) : result.rows.length}`),
  );
  if (result.more || page > 1)
    footer.append(
      button('‹ Previous related records', previousPage, { disabled: page === 1 }),
      button('Next related records ›', nextPage, { disabled: !result.more }),
    );
}
function captureDraft() {
  for (const entry of controls)
    if (!entry.disabled && entry.control.supported) record[entry.name] = entry.control.read();
}
// Resolves with the save outcome persistRecord reports; a call made while a save is in flight resolves 'busy'.
async function saveRecord(close, mode) {
  if (requestingSave) return 'busy';
  requestingSave = true;
  const form = $('#record-form'),
    status = $('#save-status'),
    saveGeneration = generation;
  if (form) form.inert = true;
  if (status) {
    status.textContent = ' - Saving…';
    status.setAttribute('role', 'status');
  }
  $('#commands').classList.add('busy');
  $('#commands').setAttribute('aria-busy', 'true');
  try {
    return await persistRecord(close, mode);
  } finally {
    requestingSave = false;
    if (saveGeneration === generation) {
      $('#commands').classList.remove('busy');
      $('#commands').setAttribute('aria-busy', 'false');
      if (form?.isConnected) form.inert = false;
      if (status?.isConnected) {
        let savedState;
        if (dirty) savedState = 'Unsaved changes';
        else if (record?.[table.idColumn]) savedState = 'Saved';
        else savedState = 'New record';
        status.textContent = ' - ' + savedState;
      }
    }
  }
}
/* NOSONAR: preserve asynchronous lifecycle and concurrent operation ordering */ async function persistRecord(
  close,
  mode,
) {
  const saveGeneration = generation;
  await clientReady;
  await clientChanges;
  if (saveGeneration !== generation) return;
  const save = await clientRuntime?.dispatch('onsave', undefined, mode ?? (close ? 2 : 1));
  if (save?.prevented) {
    notice('Save cancelled by the exported form event.');
    return 'cancelled';
  }
  if (saveGeneration !== generation) return;
  if (pending || !capability(record?.[table.idColumn] ? 'update' : 'create')) return 'denied';
  if (!reportRecordValidity()) return 'invalid';
  captureDraft();
  const incomplete = tabWithMissingColumn();
  if (incomplete) {
    activeTab = incomplete.id;
    await renderRecord();
    if (saveGeneration !== generation) return;
    if (!reportRecordValidity()) return 'invalid';
  }
  $('#record-form').inert = true;
  notice('');
  const existing = Boolean(record[table.idColumn]),
    values = {},
    submitModes = new Map(
      clientRuntime?.formContext.data.entity.attributes
        .get()
        .map((attribute) => [attribute.getName(), attribute.getSubmitMode()]),
    );
  // Client scripts may explicitly write source-disabled presentation controls.
  // Column permissions and staff capabilities still govern the resulting write.
  // Header and footer columns are form attributes like body columns (formContext.data.entity.attributes: every
  // column bound on the form); a header-only column a client script set is saved on the same path.
  const savedForm = table.forms.find((form) => form.id === formId);
  const layoutFields = new Set([
    ...(savedForm?.tabs
      .flatMap((tab) => tab.sections.flatMap((section) => section.fields))
      .filter((field) => field.supported)
      .map((field) => field.name) ?? []),
    ...(savedForm?.regionControls ?? []).map((control) => control.name),
  ]);
  for (const [name, value] of Object.entries(record)) {
    const field = table.fields[name],
      submitMode = submitModes.get(name) ?? 'dirty',
      attributeDirty = clientRuntime?.formContext.getAttribute(name)?.getIsDirty() ?? touchedFields.has(name),
      mode = existing ? 'update' : 'create';
    if (
      submitMode !== 'never' &&
      ((submitMode === 'always' && dirty) || !existing || attributeDirty) &&
      field &&
      hasControl(field) &&
      !field.isPrimaryId &&
      field[existing ? 'validForUpdate' : 'validForCreate'] !== false &&
      recordCapabilities?.fields?.[name]?.[mode] !== false &&
      layoutFields.has(name)
    )
      values[name] = value;
  }
  // Dirty state clears only for the values persisted: a changed column the save could not carry stays unsaved and named.
  const unsaved = [...touchedFields].filter(
    (name) =>
      !Object.hasOwn(values, name) &&
      submitModes.get(name) !== 'never' &&
      (clientRuntime?.formContext.getAttribute(name)?.getIsDirty() ?? true),
  );
  if (existing && !Object.keys(values).length) {
    if (unsaved.length) {
      notice(`These changed columns cannot be saved locally: ${unsaved.join(', ')}.`, true);
      return 'unsupported';
    }
    dirty = false;
    touchedFields.clear();
    setFormNotification(null, undefined, REQUIRED_FIELDS_NOTIFICATION);
    if (close) await returnToGrid();
    else notice('No record changes to save.');
    return 'unchanged';
  }
  pending = true;
  $('#commands').classList.add('busy');
  try {
    const result = await api(tablePath(table.entity, existing ? record[table.idColumn] : undefined), {
      method: existing ? 'PATCH' : 'POST',
      headers: existing ? { 'if-match': etag } : {},
      body: JSON.stringify(values),
    });
    if (saveGeneration !== generation) return;
    // A partial save still runs the normal path (Save & Close navigation, the post-save form refresh from the stored row);
    // the notice then names the changed columns the save could not carry.
    const notCarried = unsaved.length ? ` These changed columns cannot be saved locally: ${unsaved.join(', ')}.` : '';
    dirty = false;
    touchedFields.clear();
    record = result.row;
    etag = result.etag;
    const refreshed = await api();
    if (saveGeneration !== generation) return;
    catalogue = refreshed;
    table = catalogue.tables[table.entity];
    if (close) {
      await returnToGrid();
      if (notCarried) notice(`Record saved locally.${notCarried}`, true);
    } else {
      const savedEntity = table.entity,
        savedId = record[table.idColumn];
      await navigate(savedEntity, {
        id: savedId,
        form: formId,
        replace: true,
        reload: { loadState: 2, keepFor: { entity: savedEntity, id: savedId, formId } },
      });
      if (!switchingStaff && table?.entity === savedEntity && record?.[table.idColumn] === savedId)
        for (const [name, mode] of submitModes) clientRuntime?.formContext.getAttribute(name)?.setSubmitMode(mode);
      notice(`Record saved locally.${notCarried}`, Boolean(notCarried));
    }
    setFormNotification(null, undefined, REQUIRED_FIELDS_NOTIFICATION);
    return 'saved';
  } finally {
    pending = false;
  }
}

async function deleteRecords(rows) {
  if (!rows.length || pending || requestingSave) return;
  const entity = table.entity,
    deleteGeneration = generation;
  if (
    !(await confirm(
      'Delete local records',
      `Delete ${rows.length} selected record${rows.length === 1 ? '' : 's'} from this Mirage instance?`,
      'Delete',
    ))
  )
    return;
  if (deleteGeneration !== generation) return;
  pending = true;
  contentLoading(`Deleting ${rows.length} local record${rows.length === 1 ? '' : 's'}…`);
  try {
    const outcome = await deleteEach(entity, rows);
    if (deleteGeneration !== generation) return;
    if (outcome.deleted.length) await reloadGridAfterDelete(outcome);
    if (outcome.failed.length) throw deletionFailure(outcome);
    notice(`${outcome.deleted.length} record${outcome.deleted.length === 1 ? '' : 's'} deleted locally.`);
  } finally {
    pending = false;
    if (deleteGeneration === generation) contentLoaded();
  }
}
/** Deletes the rows one at a time. A refused row is recorded and the rows after it are still deleted. */
async function deleteEach(entity, rows) {
  const outcome = { deleted: [], failed: [] };
  for (const row of rows) {
    try {
      await deleteRow(entity, row);
      outcome.deleted.push(row.id);
    } catch (error) {
      outcome.failed.push({ id: row.id, error });
    }
  }
  return outcome;
}
/** Reads the etag when the caller has none. A row that is already gone (404) counts as deleted. */
async function deleteRow(entity, { id, etag }) {
  const path = tablePath(entity, id);
  try {
    const ifMatch = etag ?? (await api(path)).etag;
    await api(path, { method: 'DELETE', headers: { 'if-match': ifMatch } });
  } catch (error) {
    if (error.status !== 404) throw error;
  }
}
/** Reloads the list after deletes; the rows that were refused stay selected so a retry targets only them. */
async function reloadGridAfterDelete({ failed }) {
  dirty = false;
  catalogue = await api();
  const entity = table.entity;
  table = catalogue.tables[entity];
  await navigate(entity);
  if (!failed.length) return;
  selected = new Set(failed.map((entry) => entry.id));
  renderGrid();
}
function deletionFailure({ deleted, failed }) {
  const [first] = failed;
  return new Error(`${deleted.length} deleted, ${failed.length} failed: ${first.error.message}`, {
    cause: first.error,
  });
}
/** The local address of a navigateTo page input (the native main.aspx page types). */
function pageUrl(input) {
  const params = new URLSearchParams({ appname: app.uniqueName ?? app.id, pagetype: input.pageType });
  switch (input.pageType) {
    case 'webresource':
      params.set('webresourceName', input.webresourceName);
      if (input.data !== undefined) params.set('data', input.data);
      break;
    case 'dashboard':
      params.set('id', input.dashboardId);
      break;
    case 'custom':
      params.set('name', input.name);
      if (input.entityName) params.set('entityName', input.entityName);
      if (input.recordId) params.set('recordId', input.recordId);
      break;
    default:
      appendEntityPageParams(params, input);
  }
  return '/main.aspx?' + params;
}

function appendEntityPageParams(params, input) {
  params.set('etn', input.entityName);
  if (input.entityId) params.set('id', input.entityId);
  if (input.formId) params.set('formid', input.formId);
  if (input.tabName !== undefined) params.set('tabname', input.tabName);
  if (input.viewId) params.set('viewid', input.viewId);
  if (input.pageType === 'entitylist' && (input.viewId || input.viewType))
    params.set('viewtype', { savedquery: '1039', userquery: '4230' }[input.viewType ?? 'savedquery'] ?? input.viewType);
  if (input.data && typeof input.data === 'object')
    params.set(
      'extraqs',
      new URLSearchParams(
        Object.entries(input.data)
          .filter(([, value]) => value == null || typeof value !== 'object')
          .map(([key, value]) => [key, value ?? '']),
      ).toString(),
    );
}
/** Xrm.Navigation.navigateTo and SiteMap web resource pages: inline pages replace the workspace; dialogs (center or
 * side) host the same local page in a frame and resolve when closed. */
/* NOSONAR */ async function openPage(input, options = { target: 1 }, navigationItem) {
  if (input.pageType === 'custom') await customPageExists(input.name);
  if (input.pageType === 'webresource') {
    const page = webResourcePage(catalogue.clientExtensions, input.webresourceName);
    if (!page.url) throw new Error(page.reason);
  }
  if (options.target !== 2) {
    if (!(await canLeave())) return undefined;
    history.pushState(navigationItem ? { navigation: navigationItem.id } : {}, '', pageUrl(input));
    await loadRoute();
    return undefined;
  }
  return new Promise((resolve) => {
    const element = document.createElement('dialog');
    element.className = `page-dialog${options.position === 2 ? ' side' : ''}`;
    element.setAttribute(
      'aria-label',
      options.title ??
        (input.pageType === 'custom' ? input.name : input.entityName) ??
        input.webresourceName ??
        app.dashboards?.find((dashboard) => dashboard.id === input.dashboardId)?.name ??
        'Dashboard',
    );
    const size = (value) => {
      if (typeof value === 'number') return `${value}px`;
      if (value && typeof value === 'object' && Number.isFinite(value.value) && ['px', '%'].includes(value.unit))
        return `${value.value}${value.unit}`;
      return null;
    };
    if (size(options.width)) element.style.width = size(options.width);
    if (size(options.height)) element.style.height = size(options.height);
    const heading = document.createElement('div');
    heading.className = 'page-dialog-heading';
    const title = document.createElement('h2');
    title.textContent = options.title ?? '';
    const frame = document.createElement('iframe');
    if (input.pageType === 'webresource') bindModel(frame, modelBinding('resource', input.webresourceName));
    frame.title = element.getAttribute('aria-label');
    const frameSource = () => {
      if (input.pageType !== 'webresource') return pageUrl(input);
      const url = webResourcePage(catalogue.clientExtensions, input.webresourceName).url;
      return input.data !== undefined ? url + '?data=' + encodeURIComponent(input.data) : url;
    };
    frame.src = frameSource();
    const close = () => element.close();
    heading.append(title, button('Close', close, { iconName: 'close', iconOnly: true, className: 'side-panel-close' }));
    element.append(heading, frame);
    document.body.append(element);
    element.addEventListener(
      'close',
      () => {
        // navigateTo: only a record opened in create mode resolves with savedEntityReference, once it was saved (the frame
        // address gained an id); other pages resolve with no value.
        // ponytail: the saved record is read from the frame's final address; a record saved and then left inside the dialog is not reported. Upgrade: the framed form posts its saves to the opener.
        let saved;
        try {
          const params = new URLSearchParams(frame.contentWindow.location.search);
          if (input.pageType === 'entityrecord' && !input.entityId && params.get('id'))
            saved = {
              savedEntityReference: [
                {
                  entityType: params.get('etn'),
                  id: `{${params.get('id')}}`,
                  name: frame.contentDocument.querySelector('.record-title h1')?.textContent ?? '',
                },
              ],
            };
        } catch {
          saved = undefined;
        }
        element.remove();
        resolve(saved);
      },
      { once: true },
    );
    element.showModal();
  });
}
/** A Solution dashboard (catalogue `app.dashboards`): its lists render as sub-grids over the view query as the staff
 * user; every component the local host does not render (charts, web resources, IFRAMEs, other controls) is listed by name and reason. */
async function renderDashboardPage(id) {
  const wanted = String(id ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();
  const dashboard = wanted ? app.dashboards?.find((candidate) => candidate.id === wanted) : app.dashboards?.[0];
  activeNavigationItem = app.navigation
    .flatMap((area) => area.groups.flatMap((group) => group.items))
    .find((item) => item.kind === 'dashboard' && item.dashboard === dashboard?.id);
  activeArea =
    app.navigation.find((area) => area.groups.some((group) => group.items.includes(activeNavigationItem))) ??
    activeArea ??
    app.navigation[0];
  renderNavigation();
  $('#commands').replaceChildren();
  const content = $('#content');
  content.replaceChildren();
  content.className = 'dashboard-content';
  document.title = `${dashboard?.name ?? 'Dashboard'} - ${app.name ?? app.uniqueName} · Mirage`;
  if (!dashboard) {
    contentLoaded();
    notice(`Dashboard ${id || '(default)'} is not in this app's Solution sources.`, true);
    return;
  }
  const routeGeneration = ++generation,
    grids = dashboard.components.filter((component) => component.kind === 'grid' && component.supported);
  contentLoading('Loading dashboard…');
  try {
    await Promise.all([...new Set(grids.map((component) => component.entity))].map((entity) => ensureMetadata(entity)));
  } catch (error) {
    if (routeGeneration === generation) loadFailed(error, loadRoute);
    return;
  }
  if (routeGeneration !== generation) return;
  formLifetime?.abort();
  formLifetime = new AbortController();
  provenance.setContext({ pageType: 'dashboard', dashboardId: dashboard.id, appId: app.id, state: 'ready' });
  bindModel(content, modelBinding('dashboard', dashboard.id), { coverage: 'self', context: [] });
  const heading = document.createElement('h1');
  heading.className = 'dashboard-title';
  heading.textContent = dashboard.name;
  content.append(heading);
  const unsupported = dashboard.components.filter((component) => component.supported === false);
  if (unsupported.length) {
    const section = document.createElement('section');
    section.className = 'dashboard-unsupported';
    section.setAttribute('aria-label', 'Components not rendered locally');
    const title = document.createElement('h2');
    title.textContent = 'Not rendered locally';
    const list = document.createElement('ul');
    for (const component of unsupported) {
      const item = document.createElement('li');
      item.dataset.component = component.kind;
      item.textContent = `${component.name}: ${component.reason}`;
      list.append(item);
    }
    section.append(title, list);
    content.append(section);
  }
  for (const component of grids)
    content.append(
      renderSubgrid({
        dashboard: true,
        dashboardId: dashboard.id,
        sourceControl: component.sourceControl,
        id: component.id,
        label: component.name,
        subgrid: {
          entity: component.entity,
          view: component.view,
          pageSize: component.pageSize,
          searchEnabled: component.searchEnabled,
          viewPickerEnabled: component.viewPickerEnabled,
          views: component.views,
        },
      }),
    );
  contentLoaded();
  remember({
    label: dashboard.name,
    app: app.uniqueName,
    url: pageUrl({ pageType: 'dashboard', dashboardId: dashboard.id }),
  });
}
/** A custom page is a canvas app; its logical name is the canvas app's
 * unique name. The page must be one of this app's own type-300 components that the canvas host holds (the catalogue's
 * app.customPages, model-driven/solution.mjs customPageResolution); any other name answers the shell's missing-page
 * error with the failed check, as a missing dashboard does. */
const customPageMissing = (name, reason) =>
  Object.assign(
    new Error(reason ?? `Custom page ${name} is not a canvas app component of this app (MD_NAV_CUSTOM_PAGE).`),
    { code: 'CustomPageNotFound' },
  );
async function customPageExists(name) {
  const resolved = app.customPages?.[String(name).toLowerCase()];
  if (!resolved?.supported) throw customPageMissing(name, resolved?.reason);
  const response = await fetch('/_apps/canvas/api/' + encodeURIComponent(name), {
    headers: { accept: 'application/json', ...pageTraceHeaders() },
  });
  gestureTrace.noteAnswer(response);
  if (response.status === 404) {
    const body = await response.json().catch(() => ({}));
    if (body.error?.code === 'CanvasAppsDisabled')
      throw Object.assign(new Error(body.error.message), { code: body.error.code });
    throw customPageMissing(name, `Custom page ${name} has no canvas app in the canvas sources (MD_NAV_CUSTOM_PAGE).`);
  }
  if (!response.ok) throw new Error(`The custom page ${name} could not be read (${response.status}).`);
}
/** The custom page route: the page's canvas app starts in the headless canvas host (canvas-runtime.mjs) with its
 * recordId and entityName as Param values, so App.OnStart and the start screen's OnVisible run as the staff user; the
 * page is not rendered (canvas:rendering), the shell shows the evaluated screen data instead. */
async function renderCustomPage(name, parameters) {
  activeNavigationItem = app.navigation
    .flatMap((area) => area.groups.flatMap((group) => group.items))
    .find((item) => item.kind === 'custom' && item.page === name);
  activeArea =
    app.navigation.find((area) => area.groups.some((group) => group.items.includes(activeNavigationItem))) ??
    activeArea ??
    app.navigation[0];
  renderNavigation();
  $('#commands').replaceChildren();
  const content = $('#content');
  content.replaceChildren();
  content.className = 'custom-page-content';
  document.title = `${activeNavigationItem?.title ?? name} - ${app.name ?? app.uniqueName} · Mirage`;
  const routeGeneration = ++generation;
  contentLoading('Starting custom page…');
  let snapshot;
  try {
    await customPageExists(name);
    ({ snapshot } = await api('/canvas/' + encodeURIComponent(name), {
      method: 'POST',
      body: JSON.stringify({ action: 'reset', parameters }),
    }));
  } catch (error) {
    if (routeGeneration === generation) {
      contentLoaded();
      notice(error.message, true);
    }
    return;
  }
  if (routeGeneration !== generation) return;
  const heading = document.createElement('h1');
  heading.className = 'custom-page-title';
  heading.textContent = snapshot.name ?? name;
  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  status.className = 'custom-page-status';
  status.textContent =
    "This custom page is not rendered locally. Its canvas app ran headlessly (App.OnStart and the start screen's OnVisible); the evaluated screen data is shown below.";
  const host = document.createElement('a');
  host.href = '/_apps/canvas/' + encodeURIComponent(name);
  host.textContent = 'Open the headless canvas host';
  const section = (title, value) => {
    const element = document.createElement('section');
    element.setAttribute('aria-label', title);
    const label = document.createElement('h2');
    label.textContent = title;
    const body = document.createElement('pre');
    body.textContent = JSON.stringify(value, null, 2);
    element.append(label, body);
    return element;
  };
  const screen = snapshot.screens?.find((item) => item.current);
  const screenData = screen
    ? {
        screen: screen.name,
        properties: screen.properties,
        controls: Object.fromEntries(screen.controls.map((control) => [control.name, control.properties])),
      }
    : null;
  content.append(
    heading,
    status,
    host,
    section('Current screen', screenData),
    section('Variables', snapshot.variables),
    section('Context variables', snapshot.context),
    section('Collections', snapshot.collections),
    section('Notifications', snapshot.notifications ?? []),
    section('Errors', snapshot.errors ?? []),
  );
  contentLoaded();
  remember({
    label: activeNavigationItem?.title ?? snapshot.name ?? name,
    app: app.uniqueName,
    url: pageUrl({ pageType: 'custom', name, ...parameters }),
  });
}
function renderWebResourcePage(name, data) {
  provenance.beginUI();
  const page = webResourcePage(catalogue.clientExtensions, name);
  activeNavigationItem = app.navigation
    .flatMap((area) => area.groups.flatMap((group) => group.items))
    .find((item) => item.kind === 'webresource' && item.webresource?.toLowerCase() === String(name).toLowerCase());
  activeArea =
    app.navigation.find((area) => area.groups.some((group) => group.items.includes(activeNavigationItem))) ??
    activeArea ??
    app.navigation[0];
  renderNavigation();
  $('#commands').replaceChildren();
  const content = $('#content');
  content.replaceChildren();
  content.className = 'webresource-content';
  document.title = `${activeNavigationItem?.title ?? name} - ${app.name ?? app.uniqueName} · Mirage`;
  if (!page.url) {
    contentLoaded();
    notice(page.reason, true);
    return;
  }
  const frame = document.createElement('iframe');
  bindModel(frame, modelBinding('resource', name));
  frame.className = 'webresource-page';
  frame.title = activeNavigationItem?.title ?? name;
  frame.src = page.url + (data != null ? '?data=' + encodeURIComponent(data) : '');
  content.append(frame);
  contentLoaded();
}
/** Xrm.App.sidePanes: panes beside the workspace that host the same page types. */
const panes = [];
let selectedPane;
let nextPaneId = 0;
const sidePanes = {
  get state() {
    const host = $('#side-panes');
    return host && !host.hidden && !host.classList.contains('collapsed') ? 1 : 0;
  },
  set state(value) {
    const host = $('#side-panes');
    if (host) host.classList.toggle('collapsed', value === 0);
  },
  createPane(options = {}) {
    let paneId = options.paneId;
    if (paneId == null)
      do {
        paneId = `pane-${++nextPaneId}`;
      } while (panes.some((pane) => pane.paneId === paneId));
    if (panes.some((pane) => pane.paneId === paneId))
      return Promise.reject(new Error(`A side pane with id ${paneId} already exists.`));
    let host = $('#side-panes');
    if (!host) {
      host = document.createElement('aside');
      host.id = 'side-panes';
      host.className = 'side-panes';
      host.setAttribute('aria-label', 'Side panes');
      $('.shell').append(host);
    }
    const element = document.createElement('section');
    element.className = 'side-pane';
    element.dataset.paneId = paneId;
    element.setAttribute('aria-label', options.title ?? paneId);
    const heading = document.createElement('div');
    heading.className = 'page-dialog-heading';
    heading.hidden = Boolean(options.hideHeader);
    const title = document.createElement('h2');
    title.textContent = options.title ?? '';
    heading.append(title);
    const frame = document.createElement('iframe');
    frame.title = options.title ?? paneId;
    element.append(heading, frame);
    host.append(element);
    host.hidden = false;
    if (options.width) element.style.width = `${Number(options.width)}px`;
    const pendingNavigations = new Set();
    const closedError = () => Object.assign(new Error(`Side pane ${paneId} is closed.`), { code: 'PaneClosed' });
    const pane = {
      paneId,
      get title() {
        return title.textContent;
      },
      set title(value) {
        title.textContent = String(value ?? '');
        element.setAttribute('aria-label', title.textContent || paneId);
        frame.title = title.textContent || paneId;
      },
      canClose: options.canClose !== false,
      badge: options.badge ?? null,
      keepBadgeOnSelect: Boolean(options.keepBadgeOnSelect),
      get width() {
        return element.offsetWidth;
      },
      set width(value) {
        element.style.width = `${Number(value)}px`;
      },
      get hidden() {
        return element.hidden;
      },
      set hidden(value) {
        element.hidden = Boolean(value);
      },
      navigate(pageInput) {
        try {
          if (!panes.includes(pane)) throw closedError();
          const [input] = pageRequest(pageInput, {}, catalogue.tables, app.dashboards);
          let url;
          if (input.pageType === 'webresource') {
            const page = webResourcePage(catalogue.clientExtensions, input.webresourceName);
            if (!page.url) throw new Error(page.reason);
            url = page.url + (input.data !== undefined ? '?data=' + encodeURIComponent(input.data) : '');
          } else url = pageUrl(input);
          return new Promise((resolve, reject) => {
            const loaded = () => {
              pendingNavigations.delete(cancel);
              resolve();
            };
            const cancel = () => {
              frame.removeEventListener('load', loaded);
              pendingNavigations.delete(cancel);
              reject(closedError());
            };
            pendingNavigations.add(cancel);
            frame.addEventListener('load', loaded, { once: true });
            frame.src = url;
          });
        } catch (error) {
          return Promise.reject(error);
        }
      },
      select() {
        if (!panes.includes(pane)) return;
        selectedPane = pane;
        for (const entry of host.children) entry.classList.toggle('selected', entry === element);
        host.classList.remove('collapsed');
        if (!pane.keepBadgeOnSelect) pane.badge = null;
      },
      close() {
        const index = panes.indexOf(pane);
        if (index < 0) return;
        for (const cancel of pendingNavigations) cancel();
        element.remove();
        panes.splice(index, 1);
        if (selectedPane === pane) {
          selectedPane = undefined;
          panes.findLast((entry) => !entry.hidden)?.select();
        }
        if (!panes.length) host.hidden = true;
      },
    };
    if (pane.canClose)
      heading.append(
        button('Close', () => pane.close(), { iconName: 'close', iconOnly: true, className: 'side-panel-close' }),
      );
    if (options.hidden) element.hidden = true;
    panes.push(pane);
    if (options.isSelected !== false) pane.select();
    return Promise.resolve(pane);
  },
  getAllPanes: () => ({
    get: (key) => {
      if (key === undefined) return [...panes];
      if (typeof key === 'number') return panes[key];
      return panes.find((pane) => pane.paneId === key);
    },
    getLength: () => panes.length,
    forEach: (callback) => panes.forEach(callback), // NOSONAR: the native forEach validates the callback even for an empty list
  }),
  getPane: (paneId) => panes.find((pane) => pane.paneId === paneId),
  getSelectedPane: () => selectedPane,
};
// The record and form a route opens, read from the query it is loaded with.
const routeKeys = (params) => ({ entity: params.get('etn'), id: params.get('id'), formId: params.get('formid') });
// Braces and letter case do not change which record or form a route names.
const routeValue = (value) =>
  String(value ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();
/** A reload keeps the open runtime only when the route being loaded opens the record and form it was started for. */
function reloadKeepsRuntime(reload) {
  if (!reload || !clientRuntime) return false;
  const target = routeKeys(new URLSearchParams(location.search));
  return ['entity', 'id', 'formId'].every((key) => routeValue(target[key]) === routeValue(reload.keepFor[key]));
}
/* NOSONAR: preserve asynchronous lifecycle and concurrent operation ordering */ async function loadRoute({
  identityChange = false,
  preserveContent = false,
  reload,
} = {}) {
  provenance.beginUI();
  if (switchingStaff && !identityChange) return;
  const routeGeneration = ++generation,
    routeCatalogue = catalogue;
  disposeClient({ keepRuntime: reloadKeepsRuntime(reload) });
  // The form or grid context is gone until the route renders again (a mode switch reloads from the other data source).
  $('#commands').replaceChildren();
  if (!preserveContent) $('#content').replaceChildren();
  contentLoading('Loading application…');
  dirty = false;
  touchedFields.clear();
  notice('');
  const params = new URLSearchParams(location.search),
    application = params.get('appname') ?? params.get('appid');
  app = application
    ? catalogue.apps.find((app) => app.id === application || app.uniqueName === application)
    : catalogue.apps.find((app) => app.id === catalogue.defaultApp);
  if (!app) return showMissingApplication();
  $('#apps').innerHTML = `<span>${esc(app.name ?? app.uniqueName)}</span>${icon('chevron', 'chevron')}`;
  $('#apps').title = 'Select an app';
  $('#source-label').textContent = app.name ?? app.uniqueName;
  await loadOffline();
  if (routeGeneration !== generation || routeCatalogue !== catalogue) return;
  if (params.get('pagetype') === 'webresource')
    return renderWebResourcePage(params.get('webresourceName'), params.get('data'));
  if (params.get('pagetype') === 'dashboard') return renderDashboardPage(params.get('id'));
  if (params.get('pagetype') === 'custom')
    return renderCustomPage(
      params.get('name') ?? '',
      Object.fromEntries(
        ['entityName', 'recordId'].filter((key) => params.get(key)).map((key) => [key, params.get(key)]),
      ),
    );
  const entity = params.get('etn') ?? firstEntity(app);
  contentLoading('Loading table metadata…');
  let nextTable;
  try {
    nextTable = await ensureMetadata(entity, { refresh: true });
    if (!nextTable)
      throw new Error('No table metadata is available for this application. Import its solution and local mappings.');
  } catch (error) {
    if (routeGeneration === generation) loadFailed(error, loadRoute);
    return;
  }
  if (routeGeneration !== generation || routeCatalogue !== catalogue) return;
  table = nextTable;
  const preferredArea = storage.get(`area.${app.uniqueName}`, undefined),
    requestedViewId = (params.get('viewid') ?? (!params.has('etn') ? firstPage(app)?.view : undefined))
      ?.replace(/[{}]/g, '')
      .toLowerCase(),
    containsEntity = (area) =>
      area.groups.some((group) => group.items.some((item) => item.supported && item.entity === entity));
  const containsView = (area) =>
    Boolean(
      requestedViewId &&
      area.groups.some((group) =>
        group.items.some((item) => item.supported && item.entity === entity && item.view === requestedViewId),
      ),
    );
  activeArea =
    app.navigation.find((area) => area.id === preferredArea && containsView(area)) ??
    app.navigation.find(containsView) ??
    app.navigation.find((area) => area.id === preferredArea && containsEntity(area)) ??
    app.navigation.find(containsEntity) ??
    app.navigation.find((area) => area.id === preferredArea) ??
    app.navigation[0];
  if (activeArea) storage.set(`area.${app.uniqueName}`, activeArea.id);
  const pageItems =
    activeArea?.groups.flatMap((group) => group.items).filter((item) => item.supported && item.entity === entity) ?? [];
  activeNavigationItem =
    pageItems.find((item) => item.id === history.state?.navigation) ??
    pageItems.find((item) => item.view && item.view === requestedViewId) ??
    pageItems.find((item) => !item.view) ??
    pageItems[0];
  renderNavigation();
  record = null;
  initialRecord = undefined;
  recordCapabilities = undefined;
  current = null;
  etag = null;
  if (params.get('pagetype') === 'entityrecord') await loadRecord(params.get('id'), reload?.loadState);
  else {
    const availableViews = appViews(),
      requestedView = requestedViewId;
    if (
      params.has('viewtype') &&
      (!['1039', 'savedquery'].includes(params.get('viewtype')) ||
        (requestedView && !availableViews.some((view) => view.id === requestedView)))
    ) {
      loadFailed(new Error('The selected view is not available in the imported saved-view catalogue.'), loadRoute);
      return;
    }
    const view =
      availableViews.find((view) => view.id === requestedView)?.id ??
      availableViews.find((view) => view.isDefault)?.id ??
      availableViews[0].id;
    const saved = history.state?.grid,
      restore =
        saved?.application === app.id && saved?.entity === entity && saved?.query?.view === view ? saved.query : {};
    query = { page: 1, pageSize: 50, ...storage.get(`view.${app.uniqueName}.${entity}.${view}`, {}), ...restore, view };
    if (!(await loadGrid())) return;
    remember({ label: table.label, app: app.uniqueName, url: targetUrl(entity, { view }) });
  }
}

/* NOSONAR */

$('#mobile-navigation').addEventListener('click', () => {
  const sidebar = $('#sidebar');
  sidebar.classList.toggle('mobile-open');
  $('#mobile-navigation').setAttribute('aria-expanded', String(sidebar.classList.contains('mobile-open')));
});
$('#collapse').addEventListener('click', () => {
  $('#sidebar').classList.toggle('collapsed');
  $('#collapse').setAttribute('aria-expanded', String(!$('#sidebar').classList.contains('collapsed')));
});
for (const element of document.querySelectorAll('[data-icon]')) element.innerHTML = icon(element.dataset.icon);
$('#apps').addEventListener('click', chooseApplication);
globalThis.addEventListener('popstate', () =>
  run(async () => {
    if (await canLeave()) await loadRoute();
    else history.forward();
  }),
);
window.addEventListener('beforeunload', (event) => {
  if (dirty) {
    event.preventDefault();
    event.returnValue = ''; // NOSONAR: deprecated API kept for compatibility
  }
});
$('#staff-profile').addEventListener('click', () => runButton($('#staff-profile'), staffProfile));
let checkingStaff = false;
window.addEventListener('focus', () =>
  run(async () => {
    if (!catalogue || checkingStaff || switchingStaff) return;
    checkingStaff = true;
    try {
      const previous = JSON.stringify(staffSession?.current);
      if (!(await loadStaffSession()) || switchingStaff) return;
      if (previous === JSON.stringify(staffSession?.current)) return;
      generation++;
      disposeClient();
      if (dirty) {
        for (const element of document.querySelectorAll(
          '#record-form input,#record-form select,#record-form textarea,#record-form button,#commands button',
        ))
          element.disabled = true;
        notice(
          'The staff session changed in another tab. Reload or choose a profile to discard this draft before continuing.',
          true,
        );
        return;
      }
      $('#commands').replaceChildren();
      $('#content').replaceChildren();
      $('#navigation').replaceChildren();
      if (staffSession) {
        const refreshGeneration = generation;
        let refreshed;
        try {
          refreshed = await api();
        } catch (error) {
          if (refreshGeneration === generation) loadFailed(error, initialize);
          return;
        }
        // An explicit route may have started while the focus-triggered identity read was pending.
        if (refreshGeneration !== generation) return;
        catalogue = refreshed;
        await loadRoute();
      }
    } finally {
      checkingStaff = false;
    }
  }),
);
// The shell names its portal in a meta tag: an empty value means the host has no portal to link to.
function showPortalLink() {
  const portal = $('#open-portal'),
    target = document.querySelector('meta[name="mirage-portal"]')?.content ?? '';
  portal.hidden = !target;
  if (target) portal.href = target;
}
async function initialize() {
  contentLoading('Loading application and staff identity…');
  try {
    await loadStaffSession();
    showPortalLink();
    catalogue = await api();
    $('#apps').disabled = !catalogue.apps.length;
    await loadRoute();
  } catch (error) {
    loadFailed(error, initialize);
  }
}
await initialize();
