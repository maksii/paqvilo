// The default tool view: an original XrmToolBox tool rendered by the Refract kit under one compact Prism toolbar.
// Portable: it talks only to the `host` described in host-contract.mjs.
import { assertHost } from './host-contract.mjs';
import { ENVIRONMENT_LABELS, isProtected } from './connection-shape.mjs';
import { featuredTool } from './catalogue.mjs';
import { h } from './dom.mjs';
import { badge, button, envChip, fill, icon, menu, popover } from './components.mjs';

const message = (error) => error?.message ?? String(error);
const PASSIVE = new Set(['cell-move', 'cell-leave', 'layout', 'scroll']);
const CONNECTION_FAILURE = /^(?:oauth_|network_error|connection_|token_)/;
const declined = (text) => Object.assign(new Error(text), { code: 'declined' });

const REQUEST_PURPOSES = { target: 'a target organization', additional: 'another organization' };

/**
 * Opens an original tool session for `packageId` on the host's active connection and renders it in `target`, or with
 * `attach` renders a session that is already running (after a page reload).
 *
 * Options: `chooseConnection(anchor)` lets the user pick another connection for this tool (resolves to a tool
 * connection or null); `onConnectionChanged(connection)` reports a switch; `menuItems` adds host actions (close) to the
 * tool's menu. Resolves to `{ sessionId, rebind(connection), close({ force }), destroy() }`; rejects only when the user
 * declines consent. A session that fails to open shows why and offers to try again.
 */
export async function mountOriginalTool(
  target,
  host,
  {
    packageId,
    factory = null,
    title = null,
    attach = null,
    chooseConnection = null,
    onConnectionChanged = null,
    menuItems = [],
  } = {},
) {
  assertHost(host);
  const { LiveControlView, OriginalDialogs, originalNavigationAction } = host.kit;
  const featured = featuredTool(packageId);
  const name = title ?? featured?.name ?? packageId;
  const call = (method, params) => host.refract.call(method, params);
  let connection = host.connections.active();

  // Consent: the exact package identity, as Refract's worker requires before it runs original code. An attached session
  // already runs, so it needs no new consent.
  const identity = attach
    ? { packageId, version: attach.version, sha256: attach.packageSha256, approved: true }
    : await call('refract/plugins/inspect', { packageId });
  if (!identity.approved) {
    const accepted = await host.ui.confirm({
      title: `Run ${name}?`,
      body: `${identity.warning} Approve this exact package once; a new version or download asks again.`,
      details: [
        ['Package', identity.packageId],
        ['Version', identity.version],
        ['SHA-256', identity.sha256],
        ['Source', identity.repositoryName ?? identity.sourceKind ?? 'local'],
      ],
      confirm: 'Approve and run',
    });
    if (!accepted) throw declined('The original tool was not approved.');
    await call('refract/plugins/approve', { ...pick(identity), confirmed: true });
  }
  if (!attach && featured?.writes && isProtected(connection)) {
    const accepted = await host.ui.confirm({
      title: `${name} can change data in ${connection.name}`,
      body: `This is a ${ENVIRONMENT_LABELS.prod} connection. Changes made by the original tool are real and are not undone by closing it.`,
      confirm: 'Open on Production',
      danger: true,
    });
    if (!accepted) throw declined('Opening on Production was cancelled.');
  }

  let sessionId = attach?.id ?? crypto.randomUUID();
  let loaded = false;
  let closed = false;
  let shell = null;
  let commands = {};
  let eventSequence = 0;
  let refreshTimer = null;
  let filesRequest = 0;
  let lastSpeech = 0;
  let savedFiles = [];

  // ---- chrome: one toolbar row, an alert line, the host notes, then the original control surface
  const connectionSlot = h('span', { class: 'prism-tool-connection' });
  const filesSlot = h('span');
  const helpSlot = h('span');
  const menuSlot = h('span');
  const info = h(
    'button',
    { type: 'button', class: 'prism-tool-title', 'aria-haspopup': 'dialog', title: 'About this tool' },
    h('strong', { text: name }),
    h('span', { class: 'prism-tool-version', text: identity.version }),
    featured && !featured.fullyVerified ? badge('Known gaps', 'warn') : null,
  );
  info.addEventListener('click', () =>
    popover(
      info,
      h(
        'div',
        { class: 'prism-popover-body' },
        h('strong', { text: `${name} ${identity.version}` }),
        featured ? h('p', { text: featured.summary }) : null,
        featured?.writes ? h('p', {}, badge('Changes data', 'warn', 'alert')) : null,
        featured
          ? h('p', { class: 'prism-muted', text: `Known gaps: ${featured.openCoverage.replace(/\.$/, '')}.` })
          : null,
        featured
          ? h(
              'a',
              { class: 'prism-link', href: featured.evidenceUrl, target: '_blank', rel: 'noopener noreferrer' },
              'Test report ',
              icon('external', { size: 12 }),
            )
          : null,
        h('p', { class: 'prism-muted prism-mono', text: `${identity.packageId} · SHA-256 ${identity.sha256}` }),
      ),
      { label: `About ${name}` },
    ),
  );
  const toolbar = h(
    'div',
    { class: 'prism-tool-bar', role: 'toolbar', 'aria-label': `${name} tool bar` },
    info,
    connectionSlot,
    h('span', { class: 'prism-tool-spacer' }),
    filesSlot,
    helpSlot,
    menuSlot,
  );
  const alert = h('div', { class: 'prism-tool-alert', role: 'alert', hidden: true });
  const hostStatus = h('div', { class: 'prism-tool-host', role: 'status', 'aria-live': 'polite', hidden: true });
  const surface = h('div', { class: 'live-surface prism-live-surface', hidden: true });
  fill(target, toolbar, alert, hostStatus, surface);
  target.classList.add('prism-tool');

  function showAlert(text, { tone = 'bad', actions = [] } = {}) {
    alert.hidden = !text;
    alert.dataset.tone = tone;
    if (text) fill(alert, icon(tone === 'ok' ? 'check' : 'alert'), h('span', { text }), ...actions);
  }

  function showConnection() {
    const content = connection
      ? [
          envChip(connection.environment, ENVIRONMENT_LABELS[connection.environment]),
          h('span', { class: 'prism-tool-connection-name', text: connection.name }),
        ]
      : [h('span', { text: 'No connection' })];
    if (!chooseConnection) return fill(connectionSlot, h('span', { class: 'prism-connection-pill' }, ...content));
    const trigger = h(
      'button',
      {
        type: 'button',
        class: 'prism-connection-pill prism-connection-pill-button',
        'aria-haspopup': 'dialog',
        title: 'Switch this tool to another connection',
      },
      ...content,
      icon('down', { size: 14 }),
    );
    trigger.addEventListener('click', async () => {
      const next = await chooseConnection(trigger, connection);
      if (next && next.id !== connection?.id) await rebind(next).catch(() => {});
    });
    fill(connectionSlot, trigger);
  }

  function showMenu() {
    const tool = [
      commands.settings
        ? { label: 'Tool settings', iconName: 'gear', run: () => controls.transact(shell, 'settings') }
        : null,
      commands.about
        ? { label: 'About the original tool', iconName: 'info', run: () => controls.transact(shell, 'about') }
        : null,
      commands.gitHub
        ? {
            label: 'Report an issue',
            iconName: 'external',
            run: () => window.open(commands.gitHub, '_blank', 'noopener,noreferrer'),
          }
        : null,
      { label: 'Reload controls', iconName: 'refresh', run: () => refresh() },
    ];
    fill(menuSlot, menu([...tool, menuItems.length ? 'separator' : null, ...menuItems], { label: `${name} actions` }));
    fill(
      helpSlot,
      commands.help
        ? h(
            'a',
            {
              class: 'prism-button prism-button-quiet prism-button-sm prism-button-icon',
              href: commands.help,
              target: '_blank',
              rel: 'noopener noreferrer',
              title: 'Help for this tool',
              'aria-label': 'Help for this tool',
            },
            icon('help'),
          )
        : null,
    );
  }

  function showFiles() {
    if (!savedFiles.length) return fill(filesSlot);
    const trigger = h(
      'button',
      { type: 'button', class: 'prism-button prism-button-quiet prism-button-sm', 'aria-haspopup': 'dialog' },
      icon('file'),
      h('span', { text: `Saved files (${savedFiles.length})` }),
    );
    trigger.addEventListener('click', () =>
      popover(
        trigger,
        h(
          'ul',
          { class: 'prism-file-list' },
          ...savedFiles.map((file) => {
            const url = host.files.url(sessionId, file);
            const size = new Intl.NumberFormat(undefined, { style: 'unit', unit: 'byte', notation: 'compact' }).format(
              file.length,
            );
            return h(
              'li',
              {},
              url
                ? h('a', { href: url, download: file.name, text: file.name })
                : h('button', {
                    type: 'button',
                    class: 'prism-link',
                    onclick: () => host.files.save(sessionId, file),
                    text: file.name,
                  }),
              h('span', { class: 'prism-muted', text: size }),
            );
          }),
        ),
        { label: 'Files the tool saved', align: 'end' },
      ),
    );
    fill(filesSlot, trigger);
  }

  // A tool may ask to open another tool. The host shows the new session; a host that cannot (one tool per page) gets
  // it closed again rather than left running unseen.
  async function launch(uri) {
    const opened = await call('refract/legacy/launch', { arguments: [uri], sessionId: crypto.randomUUID() });
    if (host.ui.sessionOpened) return host.ui.sessionOpened(opened);
    await call('refract/sessions/close', { sessionId: opened.session.id }).catch(() => null);
    host.ui.notify({
      title: 'This host shows one tool at a time.',
      body: 'Open the requested tool on its own.',
      type: 'warning',
    });
  }

  // An original tool can ask for another organization (a second source or a target). The user picks one here.
  async function connectionRequest(kind) {
    const choices = (await host.connections.list()).filter(
      (item) => item.refractConnectionId && item.id !== connection?.id,
    );
    const select = h(
      'select',
      { 'aria-label': 'Connection for the tool' },
      ...choices.map((item) =>
        h('option', { value: item.id, text: `${item.name} · ${ENVIRONMENT_LABELS[item.environment]}` }),
      ),
    );
    const purpose = REQUEST_PURPOSES[kind] ?? 'a connection';
    fill(
      hostRequest,
      icon('plug'),
      h('span', { text: `${name} asks for ${purpose}.` }),
      choices.length ? select : h('span', { class: 'prism-muted', text: 'Add another connection first.' }),
      choices.length
        ? button(
            'Connect',
            async () => {
              const next = choices.find((item) => item.id === select.value);
              const snapshot = await during(() =>
                call('refract/sessions/rebind', {
                  sessionId,
                  connectionId: next.refractConnectionId,
                  additional: kind !== 'primary',
                }),
              );
              if (kind === 'primary') {
                connection = next;
                showConnection();
                onConnectionChanged?.(next);
              }
              present(snapshot.state);
            },
            { variant: 'primary', onError: (error) => showAlert(message(error)) },
          )
        : null,
    );
  }
  const hostRequest = h('div', { class: 'prism-tool-request' });

  const prompts = new OriginalDialogs(
    () => call('refract/sessions/dialog', { sessionId }),
    (dialogId, answer) => call('refract/sessions/answer', { sessionId, dialogId, answer }),
    (uri) => launch(uri),
  );
  const during = (operation) => prompts.during(operation);

  const setBusy = (busy) => {
    surface.setAttribute('aria-busy', String(busy));
    target.dataset.busy = String(busy);
    controls?.setPaintingPaused(busy);
  };

  function showHost(state, fulfil) {
    const data = state?.host ?? state?.control?.host;
    shell = state?.control ?? state;
    for (const request of data?.speechRequests ?? []) {
      if (request.sequence <= lastSpeech) continue;
      lastSpeech = request.sequence;
      if (fulfil && globalThis.speechSynthesis && typeof globalThis.SpeechSynthesisUtterance === 'function')
        globalThis.speechSynthesis.speak(new globalThis.SpeechSynthesisUtterance(request.text));
    }
    const next = {
      settings: Boolean(data?.commands?.settings && shell?.events?.includes('settings')),
      about: Boolean(data?.commands?.about && shell?.events?.includes('about')),
      help: data?.commands?.help ?? null,
      gitHub: data?.commands?.gitHub ?? null,
    };
    if (JSON.stringify(next) !== JSON.stringify(commands)) {
      commands = next;
      showMenu();
    }
    const items = [];
    const navigation = originalNavigationAction(
      shell,
      'prism-button prism-button-secondary prism-button-sm',
      (uri) => launch(uri),
      {
        url: (file) => host.files.url(sessionId, file),
        reveal: () => filesSlot.querySelector('button')?.click(),
      },
    );
    if (navigation) items.push(navigation);
    if (data?.connectionRequested) {
      void connectionRequest(data.connectionRequestKind ?? 'primary');
      items.push(hostRequest);
    }
    if (data?.statusMessage) items.push(h('span', { text: data.statusMessage }));
    if (Number.isFinite(data?.progress) && data.progress >= 0 && data.progress <= 100)
      items.push(h('progress', { max: 100, value: data.progress, 'aria-label': 'Original tool progress' }));
    if (data?.closeRequested) items.push(h('span', { text: 'The original tool asked to close.' }));
    fill(hostStatus, ...items);
    hostStatus.hidden = items.length === 0;
  }

  function rememberLoaded(state) {
    const value = state?.loadStatus ?? state?.control?.loadStatus;
    if (value === 'loaded' || state?.control?.loaded === true) loaded = true;
  }

  function scheduleRefresh(state) {
    clearTimeout(refreshTimer);
    const root = state?.control ?? state;
    const due = root?.workPending ? 300 : root?.refreshAfterMilliseconds;
    if (closed || !due || due <= 0) return;
    refreshTimer = setTimeout(async () => {
      const sequence = eventSequence;
      try {
        const current = await during(() => call('refract/sessions/state', { sessionId }));
        if (sequence === eventSequence && !closed) present(current.state, true);
      } catch (error) {
        if (!closed) showAlert(message(error));
      }
    }, due);
  }

  async function refreshFiles() {
    if (!host.refract.supports('refract/sessions/files')) return;
    const request = ++filesRequest;
    const list = await call('refract/sessions/files', { sessionId }).catch(() => null);
    if (request !== filesRequest || !Array.isArray(list)) return;
    const added = list.length > savedFiles.length;
    savedFiles = list;
    showFiles();
    if (added) host.ui.notify({ title: `${name} saved a file.`, body: list.at(-1).name, type: 'success' });
  }

  function present(state, fulfil = false) {
    rememberLoaded(state);
    showHost(state, fulfil);
    scheduleRefresh(state);
    void refreshFiles();
    const root = state?.control ?? state;
    if (!root?.type && !root?.kind) {
      surface.hidden = true;
      return;
    }
    surface.hidden = false;
    controls.update(root, loaded);
  }

  const optional = (method, read) => (host.refract.supports(method) ? read : undefined);
  const controls = new LiveControlView(
    surface,
    async (controlId, event, value) => {
      if (!loaded || closed) return null;
      eventSequence++;
      const passive = PASSIVE.has(event);
      if (!passive) setBusy(true);
      try {
        const snapshot = await during(() =>
          call('refract/sessions/event', { sessionId, action: { controlId, event, value, waitForOperations: false } }),
        );
        if (snapshot.session?.status === 'closed') {
          finish('The original tool closed itself.');
          return null;
        }
        rememberLoaded(snapshot.state);
        showHost(snapshot.state, true);
        scheduleRefresh(snapshot.state);
        if (!passive) showAlert('');
        return snapshot.state?.control ?? snapshot.state;
      } finally {
        if (!passive) {
          setBusy(false);
          void refreshFiles();
        }
      }
    },
    (error) => showAlert(message(error)),
    {
      readRows: (controlId, offset, limit) => call('refract/sessions/rows', { sessionId, controlId, offset, limit }),
      readGridImage: optional('refract/sessions/gridImage', (controlId, column, row) =>
        call('refract/sessions/gridImage', { sessionId, controlId, column, row }),
      ),
      paint: optional('refract/sessions/paint', (controlId) =>
        call('refract/sessions/paint', { sessionId, controlId }),
      ),
      readListPaint: optional('refract/sessions/listPaint', (controlId, { column, row } = {}) =>
        call('refract/sessions/listPaint', { sessionId, controlId, column, row }),
      ),
      openEmbeddedBrowser: optional('refract/sessions/embeddedBrowser', (controlId, revision) =>
        call('refract/sessions/embeddedBrowser', { sessionId, controlId, revision }),
      ),
    },
  );

  async function refresh() {
    setBusy(true);
    try {
      present((await during(() => call('refract/sessions/state', { sessionId }))).state);
      showAlert('');
    } catch (error) {
      showAlert(message(error));
    } finally {
      setBusy(false);
    }
  }

  function finish(text) {
    closed = true;
    clearTimeout(refreshTimer);
    surface.hidden = true;
    fill(menuSlot);
    fill(filesSlot);
    showAlert(text, { tone: 'ok' });
  }

  async function rebind(next) {
    if (!next?.refractConnectionId) throw new Error('Choose a connection that is ready in this host.');
    if (featured?.writes && isProtected(next)) {
      const accepted = await host.ui.confirm({
        title: `Move ${name} to ${next.name}?`,
        body: `This is a ${ENVIRONMENT_LABELS.prod} connection. Changes made by the original tool are real and are not undone by closing it.`,
        confirm: 'Switch to Production',
        danger: true,
      });
      if (!accepted) throw declined('Switching to Production was cancelled.');
    }
    setBusy(true);
    showAlert(`Switching to ${next.name}…`, { tone: 'info' });
    try {
      const snapshot = await during(() =>
        call('refract/sessions/rebind', { sessionId, connectionId: next.refractConnectionId }),
      );
      connection = next;
      showConnection();
      onConnectionChanged?.(next);
      present(snapshot.state);
      showAlert('');
      host.ui.notify({ title: `${name} now uses ${next.name}.`, type: 'success' });
    } catch (error) {
      showAlert(message(error));
      throw error;
    } finally {
      setBusy(false);
    }
  }

  // Opens (or reads the attached) session and runs the original Load; a failure shows why and how to go on.
  async function start() {
    setBusy(true);
    showAlert(attach ? 'Reading the running tool…' : `Starting ${name}…`, { tone: 'info' });
    try {
      const opened = await during(() =>
        attach
          ? call('refract/sessions/state', { sessionId })
          : call('refract/sessions/open', {
              ...pick(identity),
              factory: factory ?? featured?.factory ?? null,
              connectionId: connection?.refractConnectionId ?? null,
              sessionId,
            }),
      );
      closed = false;
      present(opened.state);
      if (!loaded) {
        showAlert('Running the original Load…', { tone: 'info' });
        present((await during(() => call('refract/sessions/load', { sessionId }))).state);
      }
      showAlert('');
    } catch (error) {
      if (!attach) await call('refract/sessions/close', { sessionId }).catch(() => null);
      closed = true;
      const connectionProblem = CONNECTION_FAILURE.test(error?.code ?? '');
      const text = connectionProblem
        ? `${name} could not use ${connection?.name ?? 'the connection'}: ${message(error)} Check it on the Connections page, or choose another connection.`
        : `${name} did not start: ${message(error)}`;
      showAlert(text, {
        actions: [
          button(
            'Try again',
            () => {
              sessionId = crypto.randomUUID();
              attach = null;
              return start();
            },
            { variant: 'secondary' },
          ),
        ],
      });
    } finally {
      setBusy(false);
    }
  }

  showConnection();
  showMenu();
  await start();

  return {
    get sessionId() {
      return sessionId;
    },
    get connection() {
      return connection;
    },
    rebind,
    async close({ force = false } = {}) {
      if (closed) return true;
      let result;
      try {
        result = force
          ? await call('refract/sessions/close', { sessionId })
          : await during(() => call('refract/sessions/requestClose', { sessionId }));
      } catch (error) {
        // The session already ended (Refract restarted, approval revoked): the tab can go.
        if (error?.code !== 'session_not_found') throw error;
        result = { closed: true };
      }
      if (result?.closed !== false) finish('Closed.');
      return result?.closed !== false;
    },
    destroy() {
      closed = true;
      clearTimeout(refreshTimer);
    },
  };
}

function pick({ packageId, version, sha256 }) {
  return { packageId, version, sha256 };
}
