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
  await worker.ready;
  await worker.request('platform/initialize', { protocol: 'jsonrpc-stdio-v1', protocolVersion: 1 });
  const supported = new Set(methods);

  // PPTB never hands a tool its tokens, so Refract signs in itself: each PPTB connection is matched to a Refract
  // profile by organization URL (created with Refract's own browser sign-in on first use).
  async function bind(connection) {
    const tool = fromPptbConnection(connection);
    if (!tool) return null;
    const profiles = await worker.request('refract/connections/list', {});
    const match = profiles.find((profile) => new URL(profile.organizationUrl).origin === tool.url);
    return { ...tool, refractConnectionId: match?.id ?? null };
  }
  let active = await bind(await toolbox.connections.getActiveConnection());
  const listeners = new Set();
  // Events can arrive faster than a lookup finishes: only the latest lookup is applied, and only a real change of
  // connection is announced.
  let lookup = 0;
  const onConnection = async (_event, payload) => {
    if (!['connection:updated', 'connection:created', 'connection:deleted'].includes(payload?.event)) return;
    const sequence = ++lookup;
    try {
      const next = await bind(await toolbox.connections.getActiveConnection());
      if (sequence !== lookup) return;
      const changed = next?.id !== active?.id || next?.refractConnectionId !== active?.refractConnectionId;
      active = next;
      if (changed) for (const listener of listeners) listener(active);
    } catch (error) {
      console.warn('Prism could not read the active PPTB connection.', error);
    }
  };
  toolbox.events.on(onConnection);
  const themeListeners = new Set();
  let theme = await toolbox.utils.getCurrentTheme();
  const onSettings = async (_event, payload) => {
    if (payload?.event !== 'settings:updated') return;
    try {
      const next = await toolbox.utils.getCurrentTheme();
      if (next === theme) return;
      theme = next;
      for (const listener of themeListeners) listener(theme);
    } catch (error) {
      console.warn('Prism could not read the PPTB theme.', error);
    }
  };
  toolbox.events.on(onSettings);

  return {
    refract: {
      async call(method, params = {}) {
        if (!supported.has(method))
          throw new HostError(`This PPTB worker does not implement ${method}.`, {
            code: 'method_not_found',
            status: 404,
          });
        try {
          return await worker.request(method, params);
        } catch (error) {
          const data = error?.data ?? {};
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
      list: async () => (await toolbox.connections.getConnections()).filter(Boolean).map(fromPptbConnection),
      onChange: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    ui: {
      notify: ({ title, body, type = 'info' }) => toolbox.utils.showNotification({ title, body, type }),
      // PPTB has no confirmation API; the tool page shows its own modal.
      confirm: (request) => confirmInPage(request),
    },
    files: {
      // PPTB pages have no download URL for worker files; save goes through PPTB's own file dialog.
      url: () => null,
      save: async (sessionId, file) => {
        const { name, data } = await worker.request('refract/sessions/file', { sessionId, fileId: file.id });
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
    dispose: () => {
      toolbox.events.off?.(onConnection);
      toolbox.events.off?.(onSettings);
      listeners.clear();
      themeListeners.clear();
      worker.dispose();
    },
  };
}

function confirmInPage({ title, body, details = [], confirm = 'Continue', danger = false }) {
  return new Promise((resolve) => {
    const dialog = document.createElement('dialog');
    dialog.className = 'prism-confirm';
    const heading = document.createElement('h2');
    heading.textContent = title;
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
