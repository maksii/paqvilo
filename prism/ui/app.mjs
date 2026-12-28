// Prism shell: navigation, the default-connection chip, runtime health and the workbench of original tool tabs. Each
// page lives in views/; this module owns the state they share.
import { prismApi, prismHost } from './adapters/prism-host.mjs';
import { featuredTool } from './tools/catalogue.mjs';
import { ENVIRONMENT_LABELS, toolConnection } from './tools/connection-shape.mjs';
import { mountOriginalTool } from './tools/original-tool.mjs';
import { h } from './tools/dom.mjs';
import { loadRefractKit } from './tools/kit.mjs';
import {
  button,
  closePopover,
  envChip,
  fill,
  icon,
  popover,
  refreshStatusAges,
  statusPill,
} from './tools/components.mjs';
import { homeView } from './views/home.mjs';
import { toolsView } from './views/tools.mjs';
import { connectionsView } from './views/connections.mjs';
import { settingsView } from './views/settings.mjs';

const $ = (id) => document.getElementById(id);
const VIEWS = {
  home: 'Home',
  tools: 'Tools',
  connections: 'Connections',
  workbench: 'Workbench',
  settings: 'Settings',
};
const RENDERERS = { home: homeView, tools: toolsView, connections: connectionsView, settings: settingsView };
const ACTIVE_KEY = 'paqvilo-prism:active-connection';
const THEME_KEY = 'paqvilo-prism:theme';
const message = (error) => error?.message ?? String(error);
const sameId = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

const state = {
  status: null,
  connections: [],
  installed: [],
  targets: [],
  folders: [],
  tabs: [],
  selectedTab: null,
  kit: null,
  request: null,
  stopped: false,
};

// ---------------------------------------------------------------- feedback and dialogs
let feedbackTimer;
const FEEDBACK_ICONS = { error: 'alert', success: 'check' };
function notify({ title, body = '', type = 'info' }) {
  const feedback = $('feedback');
  fill(
    feedback,
    icon(FEEDBACK_ICONS[type] ?? 'info'),
    h('div', { class: 'prism-feedback-text' }, h('strong', { text: title }), body ? h('span', { text: body }) : null),
    h(
      'button',
      {
        type: 'button',
        class: 'prism-feedback-close',
        'aria-label': 'Dismiss',
        onclick: () => (feedback.hidden = true),
      },
      icon('x'),
    ),
  );
  feedback.dataset.tone = type;
  feedback.hidden = false;
  clearTimeout(feedbackTimer);
  if (type !== 'error') feedbackTimer = setTimeout(() => (feedback.hidden = true), 6_000);
}
const failed = (error) => notify({ title: 'That did not work.', body: message(error), type: 'error' });

// One confirmation at a time: each request shows its own text and gets its own answer.
let confirmQueue = Promise.resolve();
function confirm(request) {
  const answer = confirmQueue.then(() => ask(request));
  confirmQueue = answer.catch(() => {});
  return answer;
}
function ask({ title, body = '', details = [], confirm: label = 'Continue', danger = false }) {
  const dialog = $('confirm');
  $('confirm-title').textContent = title;
  $('confirm-body').textContent = body;
  fill(
    $('confirm-details'),
    details.map(([term, value]) => {
      const link = term === 'Licence' && URL.canParse(value) && new URL(value).protocol === 'https:';
      return h(
        'div',
        { class: 'prism-kv-row' },
        h('dt', { text: term }),
        link
          ? h(
              'dd',
              {},
              h('a', {
                class: 'prism-link',
                href: value,
                target: '_blank',
                rel: 'noopener noreferrer',
                text: `Read the licence on ${new URL(value).hostname}`,
              }),
            )
          : h('dd', { text: value }),
      );
    }),
  );
  $('confirm-details').hidden = details.length === 0;
  const accept = $('confirm-accept');
  accept.textContent = label;
  accept.className = `prism-button prism-button-md prism-button-${danger ? 'danger' : 'primary'}`;
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise((resolve) =>
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'accept'), { once: true }),
  );
}

// Ends the use of the shared editor dialog. The browser reports a close later, when another use may have begun.
let settleEditor = () => {};
$('editor').addEventListener('close', () => {
  if (!$('editor').open) settleEditor();
});

/** Shows `body` in the shared editor dialog; `onClose` runs when that dialog closes, however it closes. */
function editor(title, body, { wide = true, onClose } = {}) {
  const dialog = $('editor');
  if (dialog.open) dialog.close();
  settleEditor();
  dialog.classList.toggle('prism-editor-wide', wide);
  $('editor-title').textContent = title;
  fill($('editor-body'), body);
  dialog.showModal();
  const controller = new AbortController();
  settleEditor = () => {
    settleEditor = () => {};
    controller.abort();
    onClose?.();
  };
  return {
    close: () => {
      if (!controller.signal.aborted) dialog.close();
    },
    get active() {
      return dialog.open && !controller.signal.aborted;
    },
    dialog,
    signal: controller.signal,
    setTitle: (text) => ($('editor-title').textContent = text),
  };
}
$('editor-close').addEventListener('click', () => $('editor').close());

// ---------------------------------------------------------------- data
const api = (method, path, body) => state.request(method, path, body);
const rpc = async (method, params = {}) => (await api('POST', '/api/refract/rpc', { method, params })).result;

// An earlier poll must never overwrite a later save or refresh.
let connectionSequence = 0;
let appliedConnections = 0;
async function loadConnections() {
  const sequence = ++connectionSequence;
  const connections = await api('GET', '/api/prism/connections');
  if (sequence < appliedConnections) return state.connections;
  appliedConnections = sequence;
  const choices = connections.map(toolConnection);
  const changed = JSON.stringify(choices) !== JSON.stringify(state.connections.map(toolConnection));
  state.connections = connections;
  if (changed) for (const tab of state.tabs) tab.controller?.syncConnections(choices);
  renderChrome();
  return state.connections;
}
async function loadInstalled() {
  state.installed = await rpc('refract/plugins/list');
  return state.installed;
}
async function loadTargets() {
  const found = await api('GET', '/api/prism/mirage/targets');
  state.targets = found.targets;
  state.folders = found.folders;
  return found;
}
const installedPackage = (packageId) => state.installed.find((item) => sameId(item.packageId, packageId)) ?? null;
/** The default connection for new tools: the one the user chose, never a silent fallback. */
const activeConnection = () => state.connections.find((item) => item.id === localStorage.getItem(ACTIVE_KEY)) ?? null;
function setActive(id) {
  // An empty value is an explicit choice to ask each time, including after a reload.
  localStorage.setItem(ACTIVE_KEY, id ?? '');
  renderChrome();
}
function defaultFirstConnection(id) {
  if (localStorage.getItem(ACTIVE_KEY) === null && !state.connections.some((item) => item.id !== id)) setActive(id);
}

function refreshDefault() {
  renderChrome();
  if (['home', 'connections'].includes(currentView())) void render();
}

// ---------------------------------------------------------------- chrome: navigation, connection chip, runtime
function currentView() {
  const view = location.hash.slice(1);
  if (view.startsWith('tools/')) return 'tools';
  return Object.hasOwn(VIEWS, view) ? view : 'home';
}

/** Connections to pick from; `askLabel` adds a first choice that picks none (Prism then asks each time). */
function connectionList(onPick, { current, askLabel, onManage } = {}) {
  const check = (selected) =>
    selected
      ? h('span', { class: 'prism-option-check', title: 'Current' }, icon('check'))
      : h('span', { class: 'prism-icon-space' });
  const entries = [...(askLabel && state.connections.length ? [null] : []), ...state.connections];
  const options = entries.map((item) => {
    const selected = item ? item.id === current : !current;
    const option = item
      ? h(
          'li',
          { role: 'option', tabindex: 0, 'aria-selected': String(selected), class: 'prism-connection-option' },
          h('span', { class: 'prism-connection-option-name', text: item.name }),
          envChip(item.environment, ENVIRONMENT_LABELS[item.environment]),
          statusPill(item.health, { withTime: false }),
          check(selected),
        )
      : h(
          'li',
          { role: 'option', tabindex: 0, 'aria-selected': String(selected), class: 'prism-connection-option' },
          h('span', { class: 'prism-connection-option-name', text: askLabel }),
          check(selected),
        );
    // Record the choice before closing: closing settles a pending chooser with whatever was picked.
    const pick = () => {
      onPick(item);
      closePopover();
    };
    option.addEventListener('click', pick);
    option.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        pick();
      } else if (event.key === 'ArrowDown') option.nextElementSibling?.focus();
      else if (event.key === 'ArrowUp') option.previousElementSibling?.focus();
    });
    return option;
  });
  return h(
    'div',
    { class: 'prism-connection-menu' },
    options.length
      ? h('ul', { role: 'listbox', 'aria-label': 'Connections' }, ...options)
      : h('p', { class: 'prism-muted', text: 'No connections yet.' }),
    h(
      'a',
      {
        href: '#connections',
        class: 'prism-link',
        onclick: () => {
          closePopover();
          onManage?.();
        },
      },
      'Manage connections',
    ),
  );
}

function renderChrome() {
  const view = currentView();
  $('page-title').textContent = VIEWS[view];
  document.title = `${VIEWS[view]} · Prism`;
  for (const link of document.querySelectorAll('#navigation .nav-item')) {
    const current = link.dataset.view === view;
    link.classList.toggle('active', current);
    if (current) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  const attention = state.connections.filter((item) =>
    ['error', 'signin', 'offline', 'unreachable'].includes(item.health?.state),
  );
  fill(
    $('connections-count'),
    attention.length
      ? h('span', {
          class: 'prism-count prism-count-warn',
          title: `${attention.length} need attention`,
          text: String(attention.length),
        })
      : null,
  );
  fill(
    $('workbench-count'),
    state.tabs.length ? h('span', { class: 'prism-count', text: String(state.tabs.length) }) : null,
  );
  const active = activeConnection();
  const chip = $('connection-chip');
  chip.dataset.environment = active?.environment ?? 'none';
  fill(
    chip,
    h(
      'span',
      { class: 'prism-chip-label' },
      h('span', { class: 'prism-chip-label-long', text: 'New tools open on' }),
      h('span', { class: 'prism-chip-label-short', text: 'Default' }),
    ),
    active
      ? h(
          'span',
          { class: 'prism-chip-value' },
          envChip(active.environment, ENVIRONMENT_LABELS[active.environment]),
          h('strong', { text: active.name }),
          statusPill(active.health, { withTime: false }),
        )
      : h(
          'span',
          { class: 'prism-chip-value' },
          h('strong', { text: state.connections.length ? 'Not chosen: Prism asks' : 'No connection yet' }),
        ),
    icon('down', { size: 14 }),
  );
}

$('connection-chip').addEventListener('click', () => {
  popover(
    $('connection-chip'),
    h(
      'div',
      { class: 'prism-popover-body' },
      h('strong', { text: 'Default connection for new tools' }),
      h('p', { class: 'prism-muted', text: 'Open tools keep their own connection; switch one from its tool bar.' }),
      connectionList(
        (item) => {
          setActive(item?.id ?? null);
          refreshDefault();
        },
        {
          current: activeConnection()?.id,
          askLabel: 'None: ask when a tool opens',
        },
      ),
    ),
    { label: 'Default connection', align: 'end', className: 'prism-popover-wide' },
  );
});

function focusReplacement(node, focused) {
  const { focusKey } = focused.dataset;
  if (focusKey)
    return [...node.querySelectorAll('[data-focus-key]')].find((item) => item.dataset.focusKey === focusKey);
  if (focused.id) return $(focused.id);
  const key = focused.getAttribute('aria-label');
  return [...node.querySelectorAll('button, a')].find((item) =>
    key ? item.getAttribute('aria-label') === key : item.textContent === focused.textContent,
  );
}

// Each render has a sequence number: a slow page that finishes after the user moved on is dropped.
let renderSequence = 0;
let renderedHealth;
let renderedHash;
async function render() {
  closePopover();
  const sequence = ++renderSequence;
  const view = currentView();
  renderChrome();
  document.body.dataset.view = view;
  $('workbench').hidden = view !== 'workbench';
  $('content').hidden = view === 'workbench';
  if (view === 'workbench') return renderWorkbench();
  const content = $('content');
  try {
    const node = await RENDERERS[view](context);
    if (sequence === renderSequence) {
      const navigating = renderedHash !== location.hash;
      const focused = !navigating && content.contains(document.activeElement) ? document.activeElement : null;
      fill(content, node);
      renderedHash = location.hash;
      renderedHealth = healthKey();
      if (navigating && location.hash.startsWith('#tools/')) {
        const card = $(`featured-${location.hash.slice('#tools/'.length)}`);
        card?.focus();
        card?.scrollIntoView({ block: 'center' });
      } else if (focused) {
        (focusReplacement(node, focused) ?? $('main')).focus({ preventScroll: true });
      }
    }
  } catch (error) {
    if (sequence === renderSequence)
      fill(
        content,
        h(
          'div',
          { class: 'prism-callout', 'data-tone': 'bad', role: 'alert' },
          icon('alert'),
          h('span', { text: message(error) }),
          button('Retry', render, { onError: failed }),
        ),
      );
  }
}
document.querySelector('.skip-link').addEventListener('click', (event) => {
  event.preventDefault();
  $('main').focus();
});

// Connection health and Mirage runtimes change on their own (sign-in, restarts); the visible page follows them.
const healthKey = () =>
  JSON.stringify([
    state.connections.map((item) => [
      item.id,
      item.health?.state,
      item.health?.message,
      item.health?.checkedAt,
      item.url,
      item.name,
      item.environment,
      item.auth,
      item.refract?.connectionId,
    ]),
    state.targets,
    state.folders,
  ]);
let refreshing = false;
async function refreshLive() {
  if (refreshing || state.stopped || document.hidden || !state.request) return;
  refreshing = true;
  try {
    const view = currentView();
    const live = ['home', 'connections'].includes(view);
    if (live) refreshStatusAges();
    await Promise.all([loadConnections(), live && loadTargets()]);
    const quiet = !$('editor').open && !$('confirm').open && !document.querySelector('.prism-popover');
    if (live && view === currentView() && quiet && renderedHealth !== healthKey()) await render();
  } catch {
    // The runtime watch reports a stopped Prism.
  } finally {
    refreshing = false;
  }
}

$('stopped').addEventListener('cancel', (event) => event.preventDefault());
$('retry-runtime').addEventListener('click', () => void watchRuntime(true));
async function watchRuntime(manual = false) {
  if (manual) $('retry-result').textContent = 'Checking…';
  try {
    const response = await fetch('/api/prism/status', { cache: 'no-store', signal: AbortSignal.timeout(8000) });
    if (response.status === 401) {
      $('stopped-detail').textContent = 'Prism restarted. Open the link printed by paqvilo prism status to reconnect.';
      throw new Error('New session');
    }
    if (!response.ok) throw new Error(String(response.status));
    const status = await response.json();
    if (!status.refract?.ready) throw new Error('Refract unavailable');
    // A replacement session may already have set a new cookie in another tab.
    if (state.stopped || status.csrf !== state.status.csrf) location.reload();
  } catch {
    if (manual) $('retry-result').textContent = 'Still disconnected';
    if (state.stopped) return;
    state.stopped = true;
    closePopover();
    $('runtime-dot').className = 'status-dot';
    $('runtime-label').textContent = 'Prism disconnected';
    $('stopped').showModal();
  }
}

// ---------------------------------------------------------------- workbench
// One theme source for every tool tab, following both the system and the Settings choice.
const theme = (() => {
  const media = matchMedia('(prefers-color-scheme: dark)');
  const listeners = new Set();
  const current = () => {
    const chosen = document.documentElement.dataset.uiTheme;
    return chosen === 'dark' || (chosen === 'auto' && media.matches) ? 'dark' : 'light';
  };
  const changed = () => {
    document.documentElement.dataset.uiScheme = current();
    listeners.forEach((listener) => listener(current()));
  };
  media.addEventListener('change', changed);
  return {
    current,
    changed,
    onChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
})();

/** Asks which connection to open a tool on when no default is set; offers to remember the choice. */
function pickConnection(title) {
  return new Promise((resolve) => {
    let picked = null;
    const remember = h('input', { type: 'checkbox', checked: localStorage.getItem(ACTIVE_KEY) !== '' });
    const dialog = editor(
      `Open ${title} on`,
      h(
        'div',
        { class: 'prism-form' },
        connectionList(
          (item) => {
            picked = item;
            if (remember.checked) {
              setActive(item.id);
              refreshDefault();
            }
            dialog.close();
          },
          { onManage: () => dialog.close() },
        ),
        h('label', { class: 'prism-check' }, remember, h('span', { text: 'Use it for new tools from now on' })),
      ),
      { wide: false, onClose: () => resolve(picked) },
    );
  });
}

function chooseConnectionFor(anchor, current) {
  return new Promise((resolve) => {
    let picked = null;
    popover(
      anchor,
      h(
        'div',
        { class: 'prism-popover-body' },
        h('strong', { text: 'Switch this tool to' }),
        connectionList(
          (item) => {
            if (item.health?.state !== 'ready')
              notify({
                title: `${item.name} is not connected.`,
                body: item.health?.message ?? 'Check it on the Connections page.',
                type: 'error',
              });
            else picked = { ...item, refractConnectionId: item.refract?.connectionId };
          },
          { current: current?.id },
        ),
      ),
      { label: 'Switch connection', className: 'prism-popover-wide', onClose: () => resolve(picked) },
    );
  });
}

/** The connection a new tab opens on: the one chosen, the default or one the user picks; null when they stop. */
async function connectionForNewTab(packageId, chosen) {
  if (!state.connections.length) {
    notify({
      title: 'Add a connection first.',
      body: 'Original tools open on a Dataverse organization.',
      type: 'error',
    });
    location.hash = '#connections';
    return null;
  }
  const picked = chosen ?? activeConnection() ?? (await pickConnection(featuredTool(packageId)?.name ?? packageId));
  if (!picked) return null;
  // Another page may have changed the connection since the picker opened.
  const connection = (await loadConnections()).find((item) => item.id === picked.id);
  if (
    !connection ||
    picked.url !== connection.url ||
    picked.environment !== connection.environment ||
    picked.refract?.connectionId !== connection.refract?.connectionId ||
    picked.name !== connection.name
  )
    throw new Error('The selected connection changed. Review it in Connections and open the tool again.');
  if (!connection.refract?.connectionId)
    throw new Error('This connection has no Refract profile yet. Check it in Connections before opening a tool.');
  if (connection.health?.state === 'ready') return connection;
  const go = await confirm({
    title: `${connection.name} is not connected`,
    body: `${connection.health?.message ?? 'Its last check did not succeed.'} Open the tool anyway?`,
    confirm: 'Open anyway',
  });
  return go ? connection : null;
}

// An attached session keeps the connection it runs with; it never takes the default.
function attachedConnection({ connectionId }) {
  if (!connectionId) return { id: 'none', name: 'No connection', environment: 'none' };
  return (
    state.connections.find((item) => item.refract?.connectionId === connectionId) ?? {
      id: 'unknown',
      name: 'Unknown connection',
      environment: 'none',
      refractConnectionId: connectionId,
    }
  );
}

async function openTool(packageId, { attach = null, connection: chosen = null, restoring = false } = {}) {
  const connection = attach ? attachedConnection(attach) : await connectionForNewTab(packageId, chosen);
  if (!connection) return;
  const tool = featuredTool(packageId);
  const id = crypto.randomUUID();
  const panel = h('div', {
    class: 'prism-tab-panel',
    role: 'tabpanel',
    id: `panel-${id}`,
    'aria-labelledby': `tab-${id}`,
  });
  const tab = {
    id,
    packageId,
    ordinal:
      1 + Math.max(0, ...state.tabs.filter((item) => sameId(item.packageId, packageId)).map((item) => item.ordinal)),
    connection,
    panel,
    start: new AbortController(),
    controller: null,
    title: tool?.name ?? packageId,
  };
  state.tabs.push(tab);
  $('workbench-panels').append(panel);
  selectTab(id);
  if (!restoring && currentView() !== 'workbench') location.hash = '#workbench';
  const host = prismHost({
    attach,
    methods: state.status.methods,
    request: state.request,
    kit: state.kit,
    ui: {
      notify,
      confirm,
      sessionOpened: (snapshot) => openTool(snapshot.session.packageId, { attach: snapshot.session }),
    },
    connections: ({ refresh } = {}) => (refresh ? loadConnections() : state.connections),
    getConnection: () => (tab.connection.id === 'none' ? null : tab.connection),
    onConnectionChange: () => () => {},
    theme,
    toolId: tool?.id ?? packageId,
  });
  try {
    tab.controller = await mountOriginalTool(panel, host, {
      packageId,
      title: tab.title,
      attach,
      signal: tab.start.signal,
      chooseConnection: chooseConnectionFor,
      onConnectionChanged: (next) => {
        tab.connection = next;
        renderTabs();
      },
      menuItems: [
        { label: 'Close tool', iconName: 'x', run: () => closeTab(tab) },
        { label: 'Force close', iconName: 'alert', danger: true, run: () => closeTab(tab, { force: true }) },
      ],
    });
    // The tab was closed while the tool was starting: end the session that just opened.
    if (!state.tabs.includes(tab)) {
      try {
        await tab.controller.close({ force: true });
      } finally {
        tab.controller.destroy();
      }
    } else tab.controller.syncConnections(state.connections.map(toolConnection));
    void loadInstalled().catch(failed);
    return state.tabs.includes(tab) && tab.controller.ready;
  } catch (error) {
    if (state.tabs.includes(tab)) removeTab(tab);
    if (error?.code !== 'declined' && error?.name !== 'AbortError') failed(error);
  }
}

function tabTitle(tab) {
  const numbered = tab.ordinal > 1 || state.tabs.some((item) => item !== tab && sameId(item.packageId, tab.packageId));
  return numbered ? `${tab.ordinal} · ${tab.title}` : tab.title;
}

function renderTabs() {
  renderChrome();
  const tabs = $('workbench-tabs');
  const focused = tabs.contains(document.activeElement);
  tabs.setAttribute('role', state.tabs.length ? 'tablist' : 'group');
  // The tab names its connection only when open tools use different ones.
  const mixed = new Set(state.tabs.map((tab) => tab.connection.id)).size > 1;
  fill(
    tabs,
    state.tabs.map((tab) => {
      const selected = tab.id === state.selectedTab;
      const title = tabTitle(tab);
      return h(
        'div',
        { class: 'prism-tab', 'data-selected': String(selected), 'data-environment': tab.connection.environment },
        h(
          'button',
          {
            type: 'button',
            class: 'prism-tab-button',
            role: 'tab',
            id: `tab-${tab.id}`,
            tabindex: selected ? 0 : -1,
            'aria-selected': String(selected),
            'aria-label': `${title} · ${tab.connection.name}`,
            'aria-controls': `panel-${tab.id}`,
            title: `${title} · ${tab.connection.name}`,
            onclick: () => selectTab(tab.id, true),
            onkeydown: (event) => {
              const index = state.tabs.indexOf(tab);
              if (event.key === 'ArrowRight') selectTab(state.tabs[(index + 1) % state.tabs.length].id, true);
              else if (event.key === 'ArrowLeft')
                selectTab(state.tabs[(index - 1 + state.tabs.length) % state.tabs.length].id, true);
              else if (event.key === 'Home') selectTab(state.tabs[0].id, true);
              else if (event.key === 'End') selectTab(state.tabs.at(-1).id, true);
              else if (event.key === 'Delete') void closeTab(tab).catch(failed);
              else return;
              event.preventDefault();
            },
            onauxclick: (event) => event.button === 1 && void closeTab(tab).catch(failed),
          },
          h(
            'span',
            { class: 'prism-tab-label' },
            title !== tab.title ? h('span', { class: 'prism-tab-number', text: `${tab.ordinal} · ` }) : null,
            h('span', { class: 'prism-tab-name', text: tab.title }),
          ),
          mixed ? h('span', { class: 'prism-tab-connection', text: tab.connection.name }) : null,
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'prism-tab-close',
            'aria-label': `Close ${title}`,
            title: `Close ${title}`,
            onclick: () => void closeTab(tab).catch(failed),
          },
          icon('x', { size: 14 }),
        ),
      );
    }),
    openToolButton(),
  );
  const selected = tabs.querySelector('[aria-selected=true]') ?? tabs.querySelector('.prism-tab-add');
  if (focused) selected.focus();
  (selected.closest('.prism-tab') ?? selected).scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function openToolButton() {
  const trigger = h(
    'button',
    {
      type: 'button',
      class: 'prism-tab-add',
      'aria-label': 'Open a tool',
      title: 'Open a tool',
      'aria-haspopup': 'dialog',
    },
    icon('plus'),
  );
  trigger.addEventListener('click', async () => {
    try {
      await loadInstalled();
    } catch (error) {
      return failed(error);
    }
    if (!trigger.isConnected || currentView() !== 'workbench') return;
    popover(
      trigger,
      h(
        'div',
        { class: 'prism-popover-body' },
        h('strong', { text: 'Open a tool' }),
        state.installed.length
          ? h(
              'ul',
              { class: 'prism-plain-list' },
              ...state.installed.map((item) =>
                h(
                  'li',
                  {},
                  button(
                    featuredTool(item.packageId)?.name ?? item.packageId,
                    () => {
                      closePopover();
                      return openTool(item.packageId);
                    },
                    {
                      variant: 'quiet',
                      iconName: 'window',
                      onError: failed,
                    },
                  ),
                ),
              ),
            )
          : h('p', { class: 'prism-muted', text: 'No tool is installed yet.' }),
        h('a', { href: '#tools', class: 'prism-link', onclick: () => closePopover() }, 'Browse tools'),
      ),
      { label: 'Open a tool' },
    );
  });
  return trigger;
}

function selectTab(id, focus = false) {
  state.selectedTab = id;
  for (const tab of state.tabs) tab.panel.hidden = tab.id !== id;
  renderTabs();
  $('workbench-empty').hidden = state.tabs.length > 0;
  if (focus) document.getElementById(`tab-${id}`)?.focus();
}

async function closeTab(tab, { force = false } = {}) {
  if (
    force &&
    !(await confirm({
      title: `Force close ${tabTitle(tab)}?`,
      body: `This ends the tool session on ${tab.connection.name}. Unsaved changes in the tool will be lost.`,
      confirm: 'Force close',
      danger: true,
    }))
  )
    return;
  if (tab.controller) {
    const closed = await tab.controller.close({ force });
    if (!closed)
      return notify({
        title: `${tab.title} kept its tab open.`,
        body: 'Use Force close from its ⋯ menu to end the session.',
      });
  }
  removeTab(tab);
}

function removeTab(tab) {
  tab.start.abort();
  tab.controller?.destroy();
  tab.panel.remove();
  const index = state.tabs.indexOf(tab);
  if (index < 0) return;
  state.tabs.splice(index, 1);
  if (state.selectedTab === tab.id) state.selectedTab = (state.tabs[index] ?? state.tabs.at(-1))?.id ?? null;
  if (state.selectedTab) selectTab(state.selectedTab);
  else void renderWorkbench();
}

/** Other versions of the same package may still be running. */
function closeTabsOf(sessionIds) {
  for (const tab of state.tabs.filter((item) => sessionIds.includes(item.controller?.sessionId))) removeTab(tab);
}

async function renderWorkbench() {
  renderTabs();
  const empty = $('workbench-empty');
  empty.hidden = state.tabs.length > 0;
  if (state.tabs.length) return;
  await loadInstalled().catch(failed);
  fill(
    empty,
    icon('window', { size: 40 }),
    h('h2', { text: 'No tool is open' }),
    h('p', { class: 'prism-muted', text: 'Tools open here as tabs. Each tab keeps its own connection.' }),
    h(
      'div',
      { class: 'prism-quick-open' },
      ...state.installed.map((item) =>
        button(featuredTool(item.packageId)?.name ?? item.packageId, () => openTool(item.packageId), {
          variant: 'primary',
          size: 'md',
          iconName: 'window',
          onError: failed,
        }),
      ),
      h(
        'a',
        {
          class: `prism-button prism-button-${state.installed.length ? 'secondary' : 'primary'} prism-button-md`,
          href: '#tools',
        },
        icon('tools'),
        h('span', { text: state.installed.length ? 'Browse more tools' : 'Browse tools' }),
      ),
    ),
  );
}

// Tools keep running in Refract when this page reloads; they come back as tabs.
async function restoreSessions() {
  // A starting session may be waiting for a dialog answer. Reattach to restart dialog polling.
  const running = (await rpc('refract/sessions/list')).filter((session) =>
    ['starting', 'running'].includes(session.status),
  );
  let reopened = 0;
  for (const session of running)
    if (await openTool(session.packageId, { attach: session, restoring: true })) reopened++;
  if (reopened && currentView() === 'home') await render();
  if (reopened && reopened === running.length)
    notify({ title: `Reopened ${running.length} running tool${running.length === 1 ? '' : 's'}.`, type: 'success' });
}

// ---------------------------------------------------------------- start
const context = {
  state,
  api,
  rpc,
  notify,
  confirm,
  failed,
  editor,
  render,
  openTool,
  closeTabsOf,
  loadConnections,
  loadInstalled,
  loadTargets,
  installedPackage,
  activeConnection,
  setActive,
  defaultFirstConnection,
  theme: {
    set: (value) => {
      localStorage.setItem(THEME_KEY, value);
      document.documentElement.dataset.uiTheme = value;
      theme.changed();
    },
    get: () => document.documentElement.dataset.uiTheme,
  },
};

async function start() {
  document.documentElement.dataset.uiTheme = localStorage.getItem(THEME_KEY) ?? 'auto';
  theme.changed();
  for (const link of document.querySelectorAll('#navigation .nav-item')) {
    link.prepend(icon(link.dataset.icon));
    link.title = link.textContent.trim();
  }
  $('editor-close').replaceChildren(icon('x'));
  for (;;) {
    const response = await fetch('/api/prism/status', { cache: 'no-store' });
    state.status = await response.json();
    if (!response.ok) throw new Error(state.status.message ?? `Prism answered HTTP ${response.status}.`);
    if (state.status.refract?.ready) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  state.request = prismApi(state.status.csrf);
  $('runtime-dot').classList.add('ready');
  $('runtime-label').textContent = 'Refract running';
  $('runtime-detail').textContent = `Prism ${state.status.version} · ${state.status.refract.status?.runtime ?? ''}`;
  if (!state.status.refract.kit)
    throw new Error('The Refract build has no renderer kit (wwwroot). Publish Refract again.');
  state.kit = await loadRefractKit(new URL('/kit/', location.origin));
  await loadConnections();
  if (state.connections.length === 1) defaultFirstConnection(state.connections[0].id);
  globalThis.addEventListener('hashchange', () => void render());
  globalThis.addEventListener('storage', (event) => {
    if (event.key === ACTIVE_KEY || event.key === null) refreshDefault();
  });
  await render();
  setInterval(() => void refreshLive(), 4_000);
  setInterval(() => void watchRuntime(), 10_000);
  globalThis.addEventListener('focus', () => void refreshLive());
  // Last: a tool that left a dialog open comes back only when the person answers it.
  await restoreSessions().catch(failed);
}

try {
  await start();
} catch (error) {
  $('runtime-dot').className = 'status-dot error';
  $('runtime-label').textContent = 'Prism could not start';
  $('runtime-detail').textContent = '';
  $('navigation').inert = true;
  $('connection-chip').disabled = true;
  fill(
    $('content'),
    h(
      'div',
      { class: 'prism-callout', 'data-tone': 'bad', role: 'alert' },
      icon('alert'),
      h('span', { text: `Prism could not start. ${message(error)}` }),
      button('Retry', () => location.reload()),
    ),
  );
}
