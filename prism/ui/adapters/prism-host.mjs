// The tool host for Prism's own workbench: Refract methods go through Prism's /api/refract/rpc facade, connections
// come from Prism's connection manager, and dialogs use Prism's UI.
import { HostError } from '../tools/host-contract.mjs';
import { toolConnection, toolConnections } from '../tools/connection-shape.mjs';

/** Prism's JSON API client: same-origin, CSRF-protected, errors as HostError. */
export function prismApi(csrf) {
  return async function request(method, path, body, { signal } = {}) {
    const response = await fetch(path, {
      method,
      signal,
      cache: 'no-store',
      headers: {
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(method === 'GET' ? {} : { 'x-paqvilo-prism-csrf': csrf }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const value = await response.json().catch(() => null);
    if (!response.ok)
      throw new HostError(value?.message ?? `Prism answered HTTP ${response.status}.`, {
        code: value?.code,
        status: value?.status ?? response.status,
        details: value?.details,
      });
    return value;
  };
}

/**
 * Builds the host for one tool tab. `connection` is the Prism connection the tab is bound to; `ui` supplies notify
 * and confirm; `kit` is the loaded Refract renderer kit.
 */
export function prismHost({
  request,
  kit,
  ui,
  connections,
  getConnection,
  onConnectionChange,
  theme,
  toolId,
  methods,
  attach,
}) {
  const supported = new Set(methods);
  const viewerId = crypto.randomUUID();
  const revisions = new Map();
  if (attach) revisions.set(attach.id, attach.bindingRevision ?? 0);
  const settingsKey = (key) => `paqvilo-prism:${toolId}:${key}`;
  return {
    refract: {
      async call(method, params = {}, { signal, connection } = {}) {
        // A picker or consent dialog may have been open while another page edited this connection.
        // Compare with a fresh listing immediately before dispatch. The server also rotates profile
        // ids on binding changes, so later edits cannot redirect a request already in flight.
        if (connection) {
          const current = toolConnection(
            (await connections({ refresh: true })).find((item) => item.id === connection.id),
          );
          if (
            !current ||
            current.refractConnectionId !== params.connectionId ||
            current.url !== connection.url ||
            current.name !== connection.name ||
            current.environment !== connection.environment
          )
            throw new HostError('The selected connection changed.', { code: 'connection_rebind_required' });
        }
        // Once open has been dispatched, keep its response. A tab closed before the worker was
        // registered must send a second close against the resulting session.
        if (method === 'refract/sessions/open') signal?.throwIfAborted();
        const options = method === 'refract/sessions/open' ? {} : { signal };
        if (params.sessionId && method.startsWith('refract/sessions/') && method !== 'refract/sessions/open')
          params = { ...params, viewerId, bindingRevision: revisions.get(params.sessionId) ?? 0 };
        const { result } = await request('POST', '/api/refract/rpc', { method, params }, options);
        if (method === 'refract/sessions/rebind' && result.session?.bindingRevision != null)
          revisions.set(params.sessionId, result.session.bindingRevision);
        return result;
      },
      supports: (method) => supported.has(method),
    },
    kit: {
      ...kit,
      scriptedDocumentUrl: async (html) => (await request('POST', '/api/prism/scripted-document', { html })).url,
    },
    connections: {
      active: () => toolConnection(getConnection()),
      list: async () => toolConnections(connections()),
      onChange: onConnectionChange,
    },
    ui,
    files: {
      url: (sessionId, file) =>
        `/api/refract/files/${encodeURIComponent(sessionId)}/${encodeURIComponent(file.id)}/${encodeURIComponent(file.name)}`,
      save: (sessionId, file) => {
        const link = document.createElement('a');
        link.href = `/api/refract/files/${encodeURIComponent(sessionId)}/${encodeURIComponent(file.id)}/${encodeURIComponent(file.name)}`;
        link.download = file.name;
        link.click();
      },
    },
    clipboard: { writeText: (text) => navigator.clipboard.writeText(text) },
    theme,
    settings: {
      get: (key) => {
        const value = localStorage.getItem(settingsKey(key));
        return value === null ? undefined : JSON.parse(value);
      },
      set: (key, value) => localStorage.setItem(settingsKey(key), JSON.stringify(value)),
    },
  };
}
