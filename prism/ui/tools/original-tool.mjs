// The default tool view: an original XrmToolBox tool rendered by the Refract kit under one compact Prism toolbar.
// Portable: it talks only to the `host` described in host-contract.mjs.
import { assertHost } from './host-contract.mjs';
import { ENVIRONMENT_LABELS, isProtected } from './connection-shape.mjs';
import { featuredTool, qualifiedTool } from './catalogue.mjs';
import { h } from './dom.mjs';
import { badge, writeBadge, button, envChip, fill, icon, menu, popover } from './components.mjs';

const message = (error) => error?.message ?? String(error);
const PASSIVE = new Set(['cell-move', 'cell-leave', 'layout', 'scroll', 'hover', 'leave', 'list-pointer']);
const CONNECTION_FAILURE = /^(?:oauth_|network_error|connection_|token_)/;
const declined = (text) => Object.assign(new Error(text), { code: 'declined' });
const ended = (snapshot) => ['closed', 'stopped'].includes(snapshot.session?.status);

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
    signal = null,
  } = {},
) {
  assertHost(host);
  const { LiveControlView, OriginalDialogs, originalNavigationAction } = host.kit;
  const featured = featuredTool(packageId);
  const name = title ?? featured?.name ?? packageId;
  async function call(method, params, options) {
    const binding = bindingSequence;
    try {
      return await host.refract.call(method, params, options);
    } catch (error) {
      // Another workbench has switched the same worker. Retire this view only, so closing
      // the stale tab cannot close the worker the other page is now using.
      if (
        error?.code === 'session_binding_changed' &&
        params.sessionId === sessionId &&
        !destroyed &&
        binding === bindingSequence &&
        (!switching || method === 'refract/sessions/rebind')
      ) {
        retireView();
        showAlert(message(error));
      }
      throw error;
    }
  }
  let bindingSequence = 0;
  let connection = host.connections.active();
  let stale = false;
  const checkActive = () => {
    if (signal?.aborted) throw declined('The tool tab was closed.');
  };
  checkActive();

  // Consent: the exact package identity, as Refract's worker requires before it runs original code. An attached session
  // already runs, so it needs no new consent.
  factory ??= attach?.factory ?? null;
  const identity = attach
    ? { packageId, version: attach.version, sha256: attach.packageSha256, approved: true }
    : await call('refract/plugins/inspect', { packageId });
  const qualified = qualifiedTool(identity);
  checkActive();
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
    checkActive();
    await call('refract/plugins/approve', { ...pick(identity), confirmed: true });
  }
  // Only the exact qualified package can be exempt from a production prompt.
  async function confirmProduction(next, action, pkg = identity) {
    if (!isProtected(next) || qualifiedTool(pkg)?.writes === false) return;
    const tool = featuredTool(pkg.packageId);
    const production = next.environment === 'prod';
    const accepted = await host.ui.confirm({
      title: `${action} ${tool?.name ?? pkg.packageId} on ${next.name}?`,
      body: production
        ? 'This Production connection can change real data. Closing the tool will not undo changes.'
        : 'The environment is unknown. This tool could change production data.',
      confirm: production ? `${action} on Production` : `${action} anyway`,
      danger: true,
    });
    if (!accepted) throw declined('Opening on Production was cancelled.');
  }
  checkActive();
  if (!attach) await confirmProduction(connection, 'Open');
  checkActive();

  let sessionId = attach?.id ?? crypto.randomUUID();
  let loaded = false;
  let closed = false;
  let failedStart = false;
  let destroyed = false;
  let switching = false;
  let duplicating = false;
  let requestSequence = 0;
  let refreshState;
  let busyCount = 0;
  let shell = null;
  let commands = {};
  let eventSequence = 0;
  let refreshTimer = null;
  let filesRequest = 0;
  let lastSpeech = 0;
  let savedFiles = [];
  let lastNavigation = 0;
  let navigation = [];

  // ---- chrome: one toolbar row, an alert line, the host notes, then the original control surface
  const connectionSlot = h('span', { class: 'prism-tool-connection' });
  const filesSlot = h('span');
  const helpSlot = h('span');
  const menuSlot = h('span');
  const coverage = qualified ? 'Known gaps' : 'Untested build';
  const warning = writeBadge(featured, qualified, 'alert');
  const info = h(
    'button',
    { type: 'button', class: 'prism-tool-title', 'aria-haspopup': 'dialog', title: 'About this tool' },
    h('strong', { text: name }),
    h('span', { class: 'prism-tool-version', text: identity.version }),
    qualified?.fullyVerified ? null : badge(coverage, 'warn'),
  );
  info.addEventListener('click', () =>
    popover(
      info,
      h(
        'div',
        { class: 'prism-popover-body' },
        h('strong', { text: `${name} ${identity.version}` }),
        featured ? h('p', { text: featured.summary }) : null,
        warning ? h('p', {}, warning) : null,
        qualified
          ? h('p', { class: 'prism-muted', text: `Known gaps: ${qualified.openCoverage.replace(/\.$/, '')}.` })
          : null,
        qualified
          ? h(
              'a',
              { class: 'prism-link', href: qualified.evidenceUrl, target: '_blank', rel: 'noopener noreferrer' },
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

  function report(error) {
    if (error?.code === 'declined' || destroyed) return;
    if (error?.code === 'connection_rebind_required')
      showAlert(`${message(error)} Choose the connection again or reopen the tool.`);
    else showAlert(message(error));
  }

  function showConnection() {
    const content = connection
      ? [
          envChip(connection.environment, ENVIRONMENT_LABELS[connection.environment]),
          h('span', { class: 'prism-tool-connection-name', text: connection.name }),
          stale ? badge('Changed', 'warn') : null,
        ]
      : [h('span', { text: 'No connection' })];
    if (!chooseConnection) return fill(connectionSlot, h('span', { class: 'prism-connection-pill' }, ...content));
    const trigger = h(
      'button',
      {
        type: 'button',
        class: 'prism-connection-pill prism-connection-pill-button',
        'aria-haspopup': 'dialog',
        title: stale
          ? 'The saved connection changed. Choose a connection to switch this tool.'
          : 'Switch this tool to another connection',
      },
      ...content,
      icon('down', { size: 14 }),
    );
    trigger.addEventListener('click', async () => {
      const next = await chooseConnection(trigger, connection);
      if (next) await rebind(next).catch(report);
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
      commands.duplicate ? { label: 'Duplicate tab', iconName: 'window', run: () => duplicate() } : null,
      host.refract.supports('refract/sessions/clipboard')
        ? { label: 'Tool clipboard', iconName: 'copy', run: clipboard }
        : null,
      { label: 'Reload controls', iconName: 'refresh', run: () => refresh() },
    ];
    fill(
      menuSlot,
      failedStart && !menuItems.length
        ? null
        : menu([...(failedStart ? [] : tool), !failedStart && menuItems.length ? 'separator' : null, ...menuItems], {
            label: `${name} actions`,
            onError: report,
          }),
    );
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

  async function clipboard() {
    const snapshot = await call('refract/sessions/clipboard', { sessionId });
    if (closed || destroyed) return;
    const input = h('textarea', { rows: 4, 'aria-label': 'Text for the tool' });
    const text = snapshot?.fromPlugin && typeof snapshot.text === 'string' ? snapshot.text : null;
    const status = h('span', { role: 'status' });
    const onError = (error) => {
      status.textContent = message(error);
    };
    const body = h(
      'div',
      { class: 'prism-popover-body' },
      h('strong', { text: 'Tool clipboard' }),
      text == null
        ? h('span', { text: 'The tool has not copied any text.' })
        : [
            h('textarea', { readonly: true, rows: 4, text, 'aria-label': 'Text copied by the tool' }),
            button(
              'Copy tool text',
              async () => {
                await host.clipboard.writeText(text);
                status.textContent = 'Copied.';
              },
              { onError },
            ),
          ],
      host.refract.supports('refract/sessions/clipboardWrite')
        ? [
            h('label', {}, 'Text for the tool', input),
            button(
              'Send text to tool',
              async () => {
                await call('refract/sessions/clipboardWrite', { sessionId, text: input.value });
                status.textContent = 'Use Paste in the tool.';
              },
              { onError },
            ),
          ]
        : null,
      status,
    );
    popover(menuSlot.querySelector('button'), body, { label: 'Tool clipboard', align: 'end' });
  }

  const fileKey = (file) => `${file.id}/${file.name}`;

  function fileList() {
    const id = sessionId;
    return h(
      'ul',
      { class: 'prism-file-list' },
      ...savedFiles.map((file) => {
        const url = host.files.url(id, file);
        const size = new Intl.NumberFormat(undefined, { style: 'unit', unit: 'byte', notation: 'compact' }).format(
          file.length,
        );
        return h(
          'li',
          {},
          url
            ? h('a', { href: url, download: file.name, text: file.name })
            : button(file.name, () => host.files.save(id, file), {
                variant: 'quiet',
                onError: (error) =>
                  host.ui.notify({ title: 'Could not save file.', body: message(error), type: 'error' }),
              }),
          h('span', { class: 'prism-muted', text: size }),
        );
      }),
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
      popover(trigger, fileList(), { label: 'Files the tool saved', align: 'end' }),
    );
    fill(filesSlot, trigger);
  }

  function dialogs(id) {
    return new OriginalDialogs(
      () => call('refract/sessions/dialog', { sessionId: id }),
      (dialogId, answer) => call('refract/sessions/answer', { sessionId: id, dialogId, answer }),
      launch,
      { scriptedDocumentUrl: host.kit.scriptedDocumentUrl },
    );
  }

  // A new session can show a dialog before its opening call resolves. Poll with its own id from the outset.
  async function launch(uri) {
    if (!host.ui.sessionOpened)
      throw new Error('This host shows one tool at a time. Open the requested tool separately.');
    const args = { arguments: [uri] };
    const inspected = await call('refract/legacy/inspect', args);
    if (!inspected.approved) throw new Error(`Open and approve ${inspected.packageId} first.`);
    let next;
    if (inspected.connectionId) {
      next = (await host.connections.list()).find((item) => item.refractConnectionId === inspected.connectionId);
      if (!next) throw new Error('The shortcut names an unknown connection.');
      await confirmProduction(next, 'Open', inspected);
    }
    if (closed || destroyed) return;
    const id = crypto.randomUUID();
    const opened = await dialogs(id).during(() =>
      call(
        'refract/legacy/launch',
        {
          ...args,
          ...pick(inspected),
          connectionId: inspected.connectionId,
          sessionId: id,
        },
        { connection: next },
      ),
    );
    return host.ui.sessionOpened(opened);
  }

  async function duplicate() {
    if (closed || destroyed || duplicating) return;
    duplicating = true;
    try {
      const next = commands.duplicateNeedsConnection
        ? await chooseConnection(menuSlot.querySelector('button'), null)
        : connection;
      if (commands.duplicateNeedsConnection && !next) return;
      await confirmProduction(next, 'Duplicate');
      if (closed || destroyed) return;
      const id = crypto.randomUUID();
      const opened = await during(() =>
        dialogs(id).during(() =>
          call(
            'refract/sessions/duplicate',
            {
              sessionId,
              newSessionId: id,
              connectionId: next?.refractConnectionId ?? null,
            },
            { connection: next },
          ),
        ),
      );
      await host.ui.sessionOpened(opened);
      if (!closed && !destroyed) await refresh();
    } finally {
      duplicating = false;
    }
  }

  // The target stays visible after the original request is fulfilled, even on a restored tab.
  const secondary = h('span', { class: 'prism-tool-connection' });
  let secondaryKey = '';
  async function showSecondary(targetId, additional) {
    const ids = [...new Set([targetId, ...additional].filter(Boolean))];
    const key = JSON.stringify([targetId, ids]);
    if (key === secondaryKey) return;
    secondaryKey = key;
    fill(secondary);
    if (!ids.length) return;
    const choices = await host.connections.list().catch(() => []);
    if (key !== secondaryKey || closed || destroyed) return;
    fill(
      secondary,
      ...ids.map((id) => {
        const match = choices.find((item) => item?.refractConnectionId === id);
        return h(
          'span',
          { class: 'prism-connection-pill' },
          id === targetId ? 'Target' : 'Additional',
          envChip(match?.environment ?? 'unknown', ENVIRONMENT_LABELS[match?.environment ?? 'unknown']),
          h('span', { class: 'prism-tool-connection-name', text: match?.name ?? 'Unknown connection' }),
        );
      }),
    );
  }

  // An original tool can ask for another organization (a second source or a target). The user picks one here.
  async function connectionRequest(kind, additionalIds, sequence) {
    if (kind === 'primary' && host.connections.primaryRequestHint) {
      fill(hostRequest, icon('plug'), h('span', { text: host.connections.primaryRequestHint }));
      return;
    }
    const choices = (await host.connections.list()).filter(
      (item) =>
        item?.refractConnectionId &&
        (kind === 'target' ||
          (item.refractConnectionId !== connection?.refractConnectionId &&
            (kind !== 'additional' || !additionalIds.includes(item.refractConnectionId)))),
    );
    if (sequence !== requestSequence || closed || destroyed) return;
    const previous = hostRequest.querySelector('select')?.value;
    const select = h(
      'select',
      { 'aria-label': 'Connection for the tool' },
      ...choices.map((item) =>
        h('option', {
          value: item.id,
          selected: item.id === previous,
          text: `${item.name} · ${ENVIRONMENT_LABELS[item.environment]}`,
        }),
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
            () =>
              rebind(
                choices.find((item) => item.id === select.value),
                kind !== 'primary',
              ),
            { variant: 'primary', onError: report },
          )
        : null,
    );
  }
  const hostRequest = h('div', { class: 'prism-tool-request' });
  let prompts = dialogs(sessionId);
  const during = (operation) => prompts.during(operation);

  const setBusy = (active) => {
    busyCount += active ? 1 : -1;
    const busy = busyCount > 0;
    surface.setAttribute('aria-busy', String(busy));
    target.dataset.busy = String(busy);
    controls?.setPaintingPaused(busy);
  };

  function navigationAction(request) {
    const file = request.file;
    if (request.kind === 'open-file' && file && !host.files.url(sessionId, file))
      return button(`Save ${file.name}`, () => host.files.save(sessionId, file), { onError: report });
    if (request.kind === 'reveal-folder' && request.folder?.scope === 'plugin-logs')
      return h('span', { text: 'The tool requested its local log folder. Open it from the Refract profile.' });
    return originalNavigationAction(
      { externalNavigation: [request] },
      'prism-button prism-button-secondary prism-button-sm',
      (uri) => launch(uri).catch(report),
      {
        url: (entry) => host.files.url(sessionId, entry),
        reveal: async () => {
          await refreshFiles();
          const trigger = filesSlot.querySelector('button');
          if (trigger) trigger.click();
          else showAlert('The tool has no saved files yet.', { tone: 'info' });
        },
      },
    );
  }

  function speakRequests(data, fulfil) {
    for (const request of data?.speechRequests ?? []) {
      if (request.sequence <= lastSpeech) continue;
      lastSpeech = request.sequence;
      if (fulfil && globalThis.speechSynthesis && typeof globalThis.SpeechSynthesisUtterance === 'function') {
        const voices = globalThis.speechSynthesis.getVoices().filter((voice) => voice.localService);
        if (!voices.length) continue;
        const utterance = new globalThis.SpeechSynthesisUtterance(request.text);
        utterance.voice = voices.find((voice) => voice.default) ?? voices[0];
        globalThis.speechSynthesis.speak(utterance);
      }
    }
  }

  function updateCommands(data) {
    const next = {
      shortcuts: Boolean(data?.commands?.shortcuts && shell?.events?.includes('key')),
      duplicate: Boolean(
        data?.supportsDuplication &&
        host.ui.sessionOpened &&
        host.refract.supports('refract/sessions/duplicate') &&
        (!data.duplicateNeedsConnection || chooseConnection),
      ),
      duplicateNeedsConnection: Boolean(data?.duplicateNeedsConnection),
      settings: Boolean(data?.commands?.settings && shell?.events?.includes('settings')),
      about: Boolean(data?.commands?.about && shell?.events?.includes('about')),
      help: data?.commands?.help ?? null,
      gitHub: data?.commands?.gitHub ?? null,
    };
    if (JSON.stringify(next) !== JSON.stringify(commands)) {
      commands = next;
      showMenu();
    }
  }

  function showHost(state, fulfil) {
    const data = state?.host ?? state?.control?.host;
    shell = state?.control ?? state;
    speakRequests(data, fulfil);
    updateCommands(data);
    const items = [];
    const requested = (shell?.externalNavigation ?? []).filter((entry) => entry.sequence > lastNavigation);
    if (requested.length) {
      lastNavigation = requested.at(-1).sequence;
      navigation = requested.map((request) => navigationAction(request)).filter(Boolean);
    }
    items.push(...navigation);
    if (commands.duplicate && data?.duplicateRequested)
      items.push(
        button(commands.duplicateNeedsConnection ? 'Choose connection for duplicate' : 'Duplicate tab', duplicate, {
          onError: report,
        }),
      );
    void showSecondary(data?.targetConnectionId, data?.additionalConnectionIds ?? []);
    if (data?.targetConnectionId || data?.additionalConnectionIds?.length) items.push(secondary);
    requestSequence++;
    if (data?.connectionRequested) {
      void connectionRequest(
        data.connectionRequestKind ?? 'primary',
        data.additionalConnectionIds ?? [],
        requestSequence,
      ).catch(report);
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
    if (
      value === 'loaded' ||
      state?.loaded === true ||
      state?.controlLoaded === true ||
      state?.control?.loaded === true
    )
      loaded = true;
  }

  function scheduleRefresh(state) {
    refreshState = state;
    clearTimeout(refreshTimer);
    const root = state?.control ?? state;
    const due = root?.workPending ? 300 : root?.refreshAfterMilliseconds;
    if (closed || destroyed || !loaded || !due || due <= 0) return;
    refreshTimer = setTimeout(async () => {
      const sequence = eventSequence;
      try {
        const current = await during(() => call('refract/sessions/state', { sessionId }));
        if (sequence !== eventSequence || closed || destroyed) return;
        if (ended(current)) return await finish('The original tool closed itself.');
        present(current.state, true);
      } catch (error) {
        if (sequence === eventSequence && !closed) report(error);
      }
    }, due);
  }

  async function refreshFiles() {
    if (!host.refract.supports('refract/sessions/files')) return;
    const request = ++filesRequest;
    const list = await call('refract/sessions/files', { sessionId }).catch(() => null);
    if (destroyed || request !== filesRequest || !Array.isArray(list)) return;
    const previous = new Set(savedFiles.map((file) => fileKey(file)));
    const added = list.filter((file) => !previous.has(fileKey(file)));
    if (!added.length && list.length === savedFiles.length) return;
    savedFiles = list;
    showFiles();
    if (!closed && added.length)
      host.ui.notify({ title: `${name} saved a file.`, body: added.at(-1).name, type: 'success' });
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
      if (!loaded || closed || destroyed || switching) return null;
      const sequence = ++eventSequence;
      clearTimeout(refreshTimer);
      const passive = PASSIVE.has(event);
      if (!passive) setBusy(true);
      try {
        const snapshot = await during(() =>
          call('refract/sessions/event', { sessionId, action: { controlId, event, value, waitForOperations: false } }),
        );
        if (closed || destroyed || sequence !== eventSequence) return null;
        if (ended(snapshot)) {
          await finish('The original tool closed itself.');
          return null;
        }
        rememberLoaded(snapshot.state);
        showHost(snapshot.state, true);
        scheduleRefresh(snapshot.state);
        if (!passive) showAlert('');
        return snapshot.state?.control ?? snapshot.state;
      } catch (error) {
        if (sequence === eventSequence) scheduleRefresh(refreshState);
        throw error;
      } finally {
        if (!passive) {
          setBusy(false);
          if (
            !closed &&
            !destroyed &&
            event !== 'focus' &&
            (event !== 'surface-pointer' || value?.kind?.endsWith('click')) &&
            (event !== 'drag' || value?.phase !== 'over')
          )
            void refreshFiles();
        }
      }
    },
    report,
    {
      scriptedDocumentUrl: host.kit.scriptedDocumentUrl,
      readRows: (controlId, offset, limit, signal) =>
        call('refract/sessions/rows', { sessionId, controlId, offset, limit }, { signal }),
      readGridImage: optional('refract/sessions/gridImage', (controlId, column, row, signal) =>
        call('refract/sessions/gridImage', { sessionId, controlId, column, row }, { signal }),
      ),
      paint: optional('refract/sessions/paint', (controlId, signal) =>
        call('refract/sessions/paint', { sessionId, controlId }, { signal }),
      ),
      readListPaint: optional('refract/sessions/listPaint', (controlId, { column, row } = {}, signal) =>
        call('refract/sessions/listPaint', { sessionId, controlId, column, row }, { signal }),
      ),
      openEmbeddedBrowser: optional('refract/sessions/embeddedBrowser', (controlId, revision) =>
        call('refract/sessions/embeddedBrowser', { sessionId, controlId, revision }),
      ),
    },
  );

  function shortcut(event) {
    if (
      !loaded ||
      closed ||
      !commands.shortcuts ||
      event.key !== 'F5' ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    )
      return;
    event.preventDefault();
    event.stopPropagation();
    if (!busyCount && !event.repeat) controls.transact(shell, 'key', { code: 116 });
  }
  target.addEventListener('keydown', shortcut, true);

  async function refresh() {
    if (closed || destroyed || failedStart) return;
    const sequence = ++eventSequence;
    clearTimeout(refreshTimer);
    setBusy(true);
    try {
      const current = await during(() => call('refract/sessions/state', { sessionId }));
      if (sequence !== eventSequence || closed || destroyed) return;
      if (ended(current)) return await finish('The original tool closed itself.');
      present(current.state);
      showAlert('');
    } catch (error) {
      if (sequence === eventSequence) report(error);
    } finally {
      setBusy(false);
    }
  }

  function retireView() {
    closed = true;
    clearTimeout(refreshTimer);
    surface.hidden = hostStatus.hidden = true;
    fill(menuSlot);
    fill(helpSlot);
    fill(connectionSlot);
  }

  async function finish(text) {
    retireView();
    showAlert(text, { tone: 'ok' });
    // Save dialogs can create exports during graceful close. Their lifetime exceeds that of the tab.
    const before = new Set(savedFiles.map((file) => fileKey(file)));
    await refreshFiles();
    if (destroyed || !savedFiles.some((file) => !before.has(fileKey(file)))) return;
    const dialog = h(
      'dialog',
      { class: 'prism-dialog', 'aria-label': 'Saved files' },
      h('h2', { text: `Files saved while closing ${name}` }),
      fileList(),
      button('Done', () => dialog.close()),
    );
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    document.body.append(dialog);
    dialog.showModal();
  }

  function changeConnection(next) {
    stale = false;
    connection = next;
    showConnection();
    onConnectionChanged?.(next);
  }

  // Renames follow the same profile. A replacement profile cannot relabel a running worker.
  function syncConnections(choices) {
    if (destroyed || (closed && !failedStart)) return;
    if (connection?.refractConnectionId) {
      const current = choices.find((item) => item.refractConnectionId === connection.refractConnectionId);
      const changed = !current || current.environment !== connection.environment || current.url !== connection.url;
      if (!changed && (stale || current.name !== connection.name)) changeConnection(current);
      else if (changed && !stale) {
        stale = true;
        showConnection();
      }
    }
    const data = refreshState?.host ?? refreshState?.control?.host;
    if (data?.targetConnectionId || data?.additionalConnectionIds?.length) {
      secondaryKey = '';
      void showSecondary(data.targetConnectionId, data.additionalConnectionIds ?? []);
    }
    if (data?.connectionRequested)
      void connectionRequest(
        data.connectionRequestKind ?? 'primary',
        data.additionalConnectionIds ?? [],
        ++requestSequence,
      ).catch(report);
  }

  async function rebind(next, additional = false) {
    if (!next?.refractConnectionId) throw new Error('Choose a connection that is ready in this host.');
    if (destroyed || (closed && !failedStart)) throw new Error('The original tool is closed.');
    if (switching) throw new Error('A connection change is already in progress.');
    bindingSequence++;
    switching = true;
    try {
      await confirmProduction(next, additional ? 'Connect' : 'Switch');
      if (destroyed) return;
      if (failedStart && closed) {
        changeConnection(next);
        return await retry();
      }
      if (closed) return;
      eventSequence++;
      clearTimeout(refreshTimer);
      setBusy(true);
      try {
        showAlert(`Connecting to ${next.name}…`, { tone: 'info' });
        const snapshot = await during(() =>
          call(
            'refract/sessions/rebind',
            { sessionId, connectionId: next.refractConnectionId, additional },
            { connection: next },
          ),
        );
        if (closed || destroyed) return;
        if (ended(snapshot)) return await finish('The original tool closed itself.');
        if (!additional) changeConnection(next);
        if (failedStart) return await retry();
        present(snapshot.state);
        showAlert('');
        host.ui.notify({ title: `${name} connected to ${next.name}.`, type: 'success' });
      } catch (error) {
        report(error);
        scheduleRefresh(refreshState);
        throw error;
      } finally {
        setBusy(false);
      }
    } finally {
      switching = false;
      bindingSequence++;
    }
  }

  async function retry() {
    if (!failedStart || destroyed) return;
    if (closed) {
      if (attach && !switching) await confirmProduction(connection, 'Open');
      if (destroyed) return;
      sessionId = crypto.randomUUID();
      prompts = dialogs(sessionId);
      attach = null;
      lastSpeech = lastNavigation = 0;
      navigation = [];
      secondaryKey = '';
      savedFiles = [];
      showFiles();
    }
    await start();
  }

  async function startupFailed(error) {
    failedStart = true;
    clearTimeout(refreshTimer);
    requestSequence++;
    filesRequest++;
    surface.hidden = hostStatus.hidden = true;
    showMenu();
    // Reading an existing session can fail transiently. Keep its identity for retry and for close.
    // A failed original Load, on the other hand, cannot run again on that control.
    if (error?.code === 'session_not_found') closed = true;
    else if (!attach || ['plugin_load_failed', 'plugin_load_already_failed'].includes(error?.code)) {
      try {
        await call('refract/sessions/close', { sessionId });
        closed = true;
      } catch (error_) {
        closed = error_?.code === 'session_not_found';
        if (!closed) attach = { id: sessionId };
      }
    }
    const connectionProblem = CONNECTION_FAILURE.test(error?.code ?? '');
    const text = connectionProblem
      ? `${name} could not use ${connection?.name ?? 'the connection'}: ${message(error)} Check it on the Connections page, or choose another connection.`
      : `${name} did not start: ${message(error)}`;
    showAlert(text, {
      actions: [button('Try again', retry, { variant: 'secondary', onError: report })],
    });
  }

  // Opens (or reads the attached) session and runs the original Load; a failure shows why and how to go on.
  async function start() {
    failedStart = loaded = closed = false;
    commands = {};
    showMenu();
    setBusy(true);
    showAlert(attach ? 'Reading the running tool…' : `Starting ${name}…`, { tone: 'info' });
    try {
      const opened = await during(() =>
        attach
          ? call('refract/sessions/state', { sessionId })
          : call(
              'refract/sessions/open',
              {
                ...pick(identity),
                factory: factory ?? featured?.factory ?? null,
                connectionId: connection?.refractConnectionId ?? null,
                sessionId,
              },
              { connection, signal },
            ),
      );
      if (destroyed || closed) {
        await call('refract/sessions/close', { sessionId });
        return;
      }
      if (ended(opened)) return await finish('The original tool closed itself.');
      present(opened.state);
      if (!loaded) {
        showAlert('Running the original Load…', { tone: 'info' });
        const result = await during(() => call('refract/sessions/load', { sessionId }));
        if (destroyed || closed) return;
        if (ended(result)) return await finish('The original tool closed itself.');
        loaded = true;
        present(result.state);
      }
      showAlert('');
    } catch (error) {
      if (destroyed || closed) return;
      await startupFailed(error);
    } finally {
      setBusy(false);
    }
  }

  showConnection();
  const cancelStart = () => {
    destroyed = closed = true;
    clearTimeout(refreshTimer);
    void call('refract/sessions/close', { sessionId }).catch(() => null);
  };
  signal?.addEventListener('abort', cancelStart, { once: true });
  try {
    await start();
  } finally {
    signal?.removeEventListener('abort', cancelStart);
  }

  return {
    get ready() {
      return loaded && !failedStart && !closed && !destroyed;
    },
    get sessionId() {
      return sessionId;
    },
    get connection() {
      return connection;
    },
    syncConnections,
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
        if (error?.code === 'session_binding_changed') return true;
        if (error?.code !== 'session_not_found') throw error;
        result = { closed: true };
      }
      if (typeof result?.closed !== 'boolean') throw new Error('Refract did not confirm the close request.');
      if (result.closed) await finish('Closed.');
      return result.closed;
    },
    destroy() {
      destroyed = closed = true;
      target.removeEventListener('keydown', shortcut, true);
      clearTimeout(refreshTimer);
    },
  };
}

function pick({ packageId, version, sha256 }) {
  return { packageId, version, sha256 };
}
