// The tool host for a PPTB tool page (Power Platform ToolBox Desktop 1.2.8 contract, `@pptb/types`). Refract runs as
// the tool's .NET worker (`xrm-bridge rpc-stdio`, see paqvilo-refract docs/pptb-integration.md) and PPTB supplies
// connections, notifications, files and settings. Unverified inside PPTB Desktop: see docs/design/prism.md#pptb.
import { HostError } from '../tools/host-contract.mjs';
import { fromPptbConnection } from '../tools/connection-shape.mjs';

// Methods Refract's worker implements (paqvilo-refract docs/pptb-integration.md). A newer or older worker can pass its
// own list as `methods`; a view hides what the host does not support.
const WORKER_METHODS = new Set([
  'refract/status',
  'refract/store/list',
  'refract/plugins/list',
  'refract/plugins/install',
  'refract/plugins/update',
  'refract/plugins/inspect',
  'refract/plugins/approve',
  'refract/plugins/revoke',
  'refract/connections/list',
  'refract/connections/test',
  'refract/connections/browsers',
  'refract/connections/browserSignIn',
  'refract/sessions/open',
  'refract/sessions/list',
  'refract/sessions/state',
  'refract/sessions/load',
  'refract/sessions/rebind',
  'refract/sessions/event',
  'refract/sessions/fetch',
  'refract/sessions/message',
  'refract/sessions/rows',
  'refract/sessions/dialog',
  'refract/sessions/answer',
  'refract/sessions/close',
  'refract/sessions/requestClose',
  'refract/sessions/duplicate',
  'refract/sessions/paint',
  'refract/sessions/gridImage',
  'refract/sessions/listPaint',
  'refract/sessions/embeddedBrowser',
  'refract/sessions/clipboard',
  'refract/sessions/clipboardWrite',
  'refract/sessions/files',
  'refract/sessions/file',
  'refract/legacy/launch',
]);
const SESSION_ACTIONS = new Set(
  ['event', 'message', 'fetch', 'answer', 'clipboardWrite', 'load'].map((name) => `refract/sessions/${name}`),
);
const changed = (message = 'The selected PPTB connection changed. Reload controls and choose it again.') =>
  new HostError(message, { code: 'connection_changed', status: 409 });
const sameBinding = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Connects to the tool's Refract worker and builds the host. `workerId` is the worker id declared in the tool's
 * pptb.config.json; `toolbox` defaults to `window.toolboxAPI`; `methods` lets a newer worker advertise more methods.
 */
export async function pptbHost({
  kit,
  workerId = 'refract',
  toolbox = globalThis.toolboxAPI,
  methods = WORKER_METHODS,
  toolId,
}) {
  if (!toolbox?.workers?.connect)
    throw new HostError('This page is not running inside PPTB.', { code: 'host_unavailable' });
  const worker = await toolbox.workers.connect(workerId, {});
  // The PPTB broker reserves platform/initialize and resolves ready only after the handshake succeeds.
  const supported = new Set(methods);

  // PPTB never hands a tool its tokens. Match the available slots to existing Refract profiles by organization URL.
  async function bind(connections) {
    const tools = connections.map((connection) => fromPptbConnection(connection)).filter(Boolean);
    if (!tools.length) return [];
    const profiles = await worker.request('refract/connections/list', {});
    return tools.map((tool) => {
      // The same organization can have several Refract identities. Never select one by list position.
      const matches = profiles.filter((profile) => new URL(profile.organizationUrl).origin === tool.url);
      const profile = matches.length === 1 ? matches[0] : null;
      return { connection: { ...tool, refractConnectionId: profile?.id ?? null }, profile };
    });
  }
  let active = null;
  let theme;
  const listeners = new Set();
  const themeListeners = new Set();
  const checkListeners = new Set();
  const additionalBindings = new Map();
  let bindingLost = false;
  let suspended = '';
  function suspend(message) {
    suspended = message;
    for (const listener of checkListeners) listener();
  }
  // Events can arrive faster than a lookup finishes: only the latest lookup is applied, and only a real change of
  // connection is announced.
  let lookup = 0;
  async function refresh(initial = false) {
    if (bindingLost) return;
    const sequence = ++lookup;
    suspend('Checking the selected connection…');
    let next;
    let problem = '';
    try {
      next = (await bind([await toolbox.connections.getActiveConnection()]))[0]?.connection ?? null;
      // Refract cannot detach an additional organization from a live tool. Keep that session paused until
      // its exact slots are restored or the user reopens the tool with the new selection.
      if (additionalBindings.size) {
        const slots = await bind(await toolbox.connections.getConnections());
        for (const expected of additionalBindings.values())
          if (!slots.some(({ connection }) => sameBinding(expected, connection)))
            problem = 'An additional PPTB connection changed. Restore it or close and reopen this tool.';
      }
    } catch (error) {
      if (initial) throw error;
      next = null;
      problem = 'Could not check the PPTB connections. Select the connection again.';
    }
    if (sequence !== lookup) return;
    const different = !sameBinding(next, active);
    active = next;
    suspend(problem);
    if (different) for (const listener of listeners) listener(active);
  }
  const onConnection = (_event, payload) => {
    if (['connection:updated', 'connection:created', 'connection:deleted'].includes(payload?.event)) return refresh();
  };
  let themeLookup = 0;
  const onSettings = async (_event, payload) => {
    if (payload?.event !== 'settings:updated') return;
    const sequence = ++themeLookup;
    try {
      const next = await toolbox.utils.getCurrentTheme();
      if (sequence !== themeLookup || next === theme) return;
      theme = next;
      for (const listener of themeListeners) listener(theme);
    } catch (error) {
      console.warn('Prism could not read the PPTB theme.', error);
    }
  };
  const dispose = async () => {
    ++lookup;
    ++themeLookup;
    toolbox.events.off?.(onConnection);
    toolbox.events.off?.(onSettings);
    listeners.clear();
    checkListeners.clear();
    themeListeners.clear();
    await worker.dispose();
  };
  try {
    await worker.ready;
    theme = await toolbox.utils.getCurrentTheme();
    toolbox.events.on(onConnection);
    toolbox.events.on(onSettings);
    await refresh(true);
  } catch (error) {
    await dispose().catch(() => {});
    throw error;
  }

  const ui = {
    notify: ({ title, body = '', type = 'info' }) => toolbox.utils.showNotification({ title, body, type }),
    confirm: confirmInPage,
  };
  const signedIn = new Set();
  async function prepareConnection({ connectionId, additional }, picked, sequence) {
    async function selected(expected) {
      const slots = additional
        ? await toolbox.connections.getConnections()
        : [await toolbox.connections.getActiveConnection()];
      const matches = (await bind(slots)).filter(({ profile }) => profile && profile.id === connectionId);
      if (sequence !== lookup || matches.length !== 1 || (expected && !sameBinding(expected, matches[0].connection)))
        throw changed();
      return matches[0];
    }
    const { connection, profile } = await selected(picked ?? (additional ? null : active));
    if (!profile.browserOAuthConfigured || signedIn.has(connectionId)) return connection;
    const confirmed = await ui.confirm({
      title: `Sign in to ${connection.name}?`,
      body: 'PPTB keeps its sign-in private. Refract needs to open your browser for Microsoft sign-in.',
      details: [
        ['Organization', connection.url],
        ['Profile', profile.name],
      ],
      confirm: 'Open browser',
    });
    if (!confirmed) throw new HostError('Browser sign-in was cancelled.', { code: 'declined' });
    await selected(connection);
    await worker.request('refract/connections/browserSignIn', { connectionId, confirmed: true });
    signedIn.add(connectionId);
    await selected(connection);
    return connection;
  }

  async function rebind(params) {
    try {
      return await worker.request('refract/sessions/rebind', params);
    } catch (error) {
      const code = error?.data?.code;
      if (
        [
          'connection_not_found',
          'plugin_connection_rejected',
          'additional_connection_required',
          'oauth_browser_sign_in_required',
        ].includes(code)
      )
        throw error;
      // Refract can switch organizations before saving its selection or returning the reply.
      // Another PPTB selection event cannot establish which binding the worker kept.
      bindingLost = true;
      lookup++;
      suspend('The connection switch could not be verified. Close and reopen this tool in PPTB.');
      throw new HostError(suspended, { code: 'session_binding_changed', status: 409 });
    }
  }

  async function dispatch(method, params, picked) {
    const selecting = method === 'refract/sessions/open' || method === 'refract/sessions/rebind';
    if (suspended && (selecting || SESSION_ACTIONS.has(method))) throw changed(suspended);
    const sequence = lookup;
    const binding = selecting && (await prepareConnection(params, picked, sequence));
    if (selecting && sequence !== lookup) throw changed();
    const result = method === 'refract/sessions/rebind' ? await rebind(params) : await worker.request(method, params);
    if (binding && params.additional) {
      additionalBindings.set(params.connectionId, binding);
      if (sequence !== lookup) await refresh();
    }
    if (method === 'refract/sessions/close' && result?.closed) additionalBindings.clear();
    return result;
  }

  return {
    refract: {
      async call(method, params = {}, { connection: picked } = {}) {
        if (!supported.has(method))
          throw new HostError(`This PPTB worker does not implement ${method}.`, {
            code: 'method_not_found',
            status: 404,
          });
        try {
          return await dispatch(method, params, picked);
        } catch (error) {
          if (error instanceof HostError) throw error;
          const data = error?.data ?? {};
          if (data.code === 'oauth_browser_sign_in_required') signedIn.clear();
          throw new HostError(error?.message ?? 'The Refract worker failed.', {
            code: data.code ?? 'worker_error',
            status: data.status ?? 500,
            details: data.details ?? null,
          });
        }
      },
      supports: (method) => supported.has(method),
    },
    kit,
    connections: {
      active: () => active,
      primaryRequestHint: 'Change the primary connection in PPTB.',
      suspended: () => suspended,
      onCheck: (listener) => {
        checkListeners.add(listener);
        return () => checkListeners.delete(listener);
      },
      list: async () => (await bind(await toolbox.connections.getConnections())).map(({ connection }) => connection),
      onChange: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    ui,
    files: {
      // PPTB pages have no download URL for worker files; save goes through PPTB's own file dialog.
      url: () => null,
      save: async (sessionId, file) => {
        const { name, data } = await worker.request('refract/sessions/file', {
          sessionId,
          fileId: file.id,
          name: file.name,
        });
        const bytes = Uint8Array.from(atob(data), (character) => character.codePointAt(0));
        return toolbox.fileSystem.saveFile(name, bytes);
      },
    },
    clipboard: { writeText: (text) => toolbox.utils.copyToClipboard(text) },
    theme: {
      current: () => theme,
      onChange: (listener) => {
        themeListeners.add(listener);
        return () => themeListeners.delete(listener);
      },
    },
    settings: {
      get: (key) => toolbox.settings.get(`${toolId}:${key}`),
      set: (key, value) => toolbox.settings.set(`${toolId}:${key}`, value),
    },
    dispose,
  };
}

function confirmInPage({ title, body, details = [], confirm = 'Continue', danger = false }) {
  return new Promise((resolve) => {
    const dialog = document.createElement('dialog');
    dialog.className = 'prism-confirm';
    const heading = document.createElement('h2');
    heading.textContent = title;
    heading.id = crypto.randomUUID();
    dialog.setAttribute('aria-labelledby', heading.id);
    const text = document.createElement('p');
    text.textContent = body;
    const facts = document.createElement('dl');
    for (const [label, value] of details) {
      const term = document.createElement('dt');
      term.textContent = label;
      const description = document.createElement('dd');
      description.textContent = value;
      facts.append(term, description);
    }
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = 'Cancel';
    const accept = document.createElement('button');
    accept.type = 'button';
    accept.className = danger ? 'danger' : 'primary';
    accept.textContent = confirm;
    const done = (value) => {
      dialog.close();
      dialog.remove();
      resolve(value);
    };
    cancel.addEventListener('click', () => done(false));
    accept.addEventListener('click', () => done(true));
    dialog.addEventListener('cancel', () => done(false));
    dialog.append(heading, text, facts, cancel, accept);
    document.body.append(dialog);
    dialog.showModal();
  });
}
