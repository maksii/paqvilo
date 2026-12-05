// The tool host for Prism's own workbench: Refract methods go through Prism's /api/refract/rpc facade, connections
// come from Prism's connection manager, and dialogs use Prism's UI.
import { HostError } from '../tools/host-contract.mjs';
import { toolConnection } from '../tools/connection-shape.mjs';

/** Prism's JSON API client: same-origin, CSRF-protected, errors as HostError. */
export function prismApi(csrf) {
  return async function request(method, path, body) {
    const response = await fetch(path, {
      method,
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
export function prismHost({ request, kit, ui, connections, getConnection, onConnectionChange, theme, toolId }) {
  const settingsKey = (key) => `paqvilo-prism:${toolId}:${key}`;
  return {
    refract: {
      call: async (method, params = {}) => (await request('POST', '/api/refract/rpc', { method, params })).result,
      // Prism's facade implements the worker methods and the renderer extensions alike.
      supports: () => true,
    },
    kit,
    connections: {
      active: () => toolConnection(getConnection()),
      list: async () => connections().map(toolConnection),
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
