// The contract between a Prism tool view and the application hosting it (Prism's workbench or a PPTB tool page).
// A view receives one `host` object and uses nothing else, so the same module runs in both. The shape mirrors the
// parts of PPTB's `window.toolboxAPI` a view needs; docs/design/prism.md#portable-tool-views describes it.
//
// host.refract.call(method, params, { signal, connection })
//                                                 Rechecks the selected tool connection before opening or rebinding.
//                                                 Rejects with Refract's `code`, `status` and `details`.
// host.refract.supports(method)                   Whether this host implements a method.
// host.kit                                        { LiveControlView, OriginalDialogs, originalNavigationAction } from
//                                                 the Refract renderer kit served with the selected Refract build.
// host.kit.scriptedDocumentUrl(html)              Optional: stages an isolated document and returns its one-use URL.
// host.connections.active()                       The tool connection (connection-shape.mjs toolConnection) or null.
// host.connections.primaryRequestHint             Optional guidance when only the host can select a new primary.
// host.connections.list()                         Resolves to every connection this host offers, as tool connections.
// host.connections.onChange(listener)             Called with the new active connection; returns an unsubscribe.
// host.ui.notify({ title, body, type })           A transient message.
// host.ui.confirm({ title, body, details, confirm, danger }) Resolves true when the user accepts.
// host.ui.sessionOpened(snapshot)                Optional: shows a session another tool launched (Prism opens a tab).
// host.files.url(sessionId, file)                 A download URL for a file the original tool saved, or null.
// host.files.save(sessionId, file)                Saves that file through the host.
// host.clipboard.writeText(text)                  Copies text for the user.
// host.theme.current() / host.theme.onChange(fn)  'light' or 'dark'.
// host.settings.get(key) / host.settings.set(key, value)  Per-tool settings.

const REQUIRED = {
  refract: ['call', 'supports'],
  kit: ['LiveControlView', 'OriginalDialogs', 'originalNavigationAction'],
  connections: ['active', 'list', 'onChange'],
  ui: ['notify', 'confirm'],
  files: ['url', 'save'],
  clipboard: ['writeText'],
  theme: ['current', 'onChange'],
  settings: ['get', 'set'],
};

/** Throws a TypeError naming the first missing member, so a host adapter fails at startup rather than mid-session. */
export function assertHost(host) {
  for (const [area, members] of Object.entries(REQUIRED))
    for (const member of members)
      if (host?.[area]?.[member] === undefined) throw new TypeError(`Tool host is missing ${area}.${member}.`);
  return host;
}

/** An Error from a host call, keeping Refract's machine-readable fields. */
export class HostError extends Error {
  constructor(message, { code = 'host_error', status = 500, details = null } = {}) {
    super(message);
    this.name = 'HostError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}
