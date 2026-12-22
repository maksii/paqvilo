import path from 'node:path';
import { existsSync } from 'node:fs';
import { parse } from 'parse5';
import { isLoopbackUrl } from './loopback-url.mjs';
import { readLocalFile } from '../../lense/local-file.mjs';
import { documentAnchors, insertAt, scriptMarker } from './document-injection.mjs';

// Where the runtime serves local stand-ins for external page resources: `<root><entry number>/<element>`.
const LOCAL_RESOURCE_ROOT = '/_sim-local/resources/';
const CLIENT = LOCAL_RESOURCE_ROOT + 'client.js';
const MAX_ENTRIES = 200;
const MAX_BYTES = 32 * 1024 * 1024;

// Well-known public services that `standIn` answers with an empty local resource, as host and path prefixes.
const STAND_INS = {
  telemetry: [
    'js.monitor.azure.com/',
    'az416426.vo.msecnd.net/',
    'www.googletagmanager.com/',
    'www.google-analytics.com/',
    'www.clarity.ms/',
  ],
  'report-embed': [
    'app.powerbi.com/reportEmbed',
    'app.powerbi.com/dashboardEmbed',
    'app.powerbi.com/rdlEmbed',
    'app.powerbi.com/view',
  ],
};
const EMPTY = {
  script: ['text/javascript; charset=utf-8', '/* Local stand-in: the external script is not loaded. */\n'],
  link: ['text/css; charset=utf-8', '/* Local stand-in: the external style sheet is not loaded. */\n'],
  iframe: [
    'text/html; charset=utf-8',
    '<!doctype html><html lang="en"><title>Local stand-in</title><p>The external content is not loaded locally.</p></html>\n',
  ],
};
const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const escapeAttribute = (value) => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
const SOURCE_ATTRIBUTE = { script: 'src', link: 'href', iframe: 'src' };

function externalUrl(value, label) {
  const url = typeof value === 'string' ? URL.parse(value) : null;
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash)
    throw new Error(`${label} must be an absolute HTTP(S) URL without credentials or fragment`);
  if (isLoopbackUrl(url.href)) throw new Error(`${label} must be an external URL`);
  return url.href;
}

function resourceFile(value, label, base) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} must be a file path`);
  if (!base || path.isAbsolute(value)) return value;
  const file = path.resolve(base, value);
  if (path.relative(base, file).split(path.sep)[0] === '..')
    throw new Error(`${label} must stay inside the folder of its configuration file, or be an absolute path`);
  return file;
}

/** Checks `localResources`: `{ url, file, contentType }` maps one URL, `{ standIn }` answers a well-known service quietly. */
export function localResourceSettings(value, label = 'localResources', base = undefined) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > MAX_ENTRIES)
    throw new Error(`${label} must be an array of at most ${MAX_ENTRIES} entries`);
  return value.map((entry, index) => {
    const field = `${label}[${index}]`;
    const keys = isPlainObject(entry) ? Object.keys(entry) : [];
    if (keys.length === 1 && keys[0] === 'standIn') {
      if (!Object.hasOwn(STAND_INS, entry.standIn))
        throw new Error(`${field}.standIn must be ${Object.keys(STAND_INS).join(' or ')}`);
      return { standIn: entry.standIn };
    }
    if (!keys.length || keys.some((key) => !['url', 'file', 'contentType'].includes(key)))
      throw new Error(`${field} must be { url, file, contentType } or { standIn }`);
    if (entry.contentType !== undefined && !/^[\w.+-]+\/[\w.+-]+(?:; ?charset=[\w-]+)?$/.test(entry.contentType))
      throw new Error(`${field}.contentType must be a content type such as text/html`);
    return {
      url: externalUrl(entry.url, `${field}.url`),
      file: resourceFile(entry.file, `${field}.file`, base),
      ...(entry.contentType && { contentType: entry.contentType }),
    };
  });
}

// The local address of an external URL: `{ index, path }`, or null when no entry maps it. `rules` holds one
// [text, isPrefix] list per entry, without the scheme and its default port. A URL configured without a query matches any
// query; the page's own query and fragment stay, so a framed file can read them. Runs here and, as its own text, in the
// page (clientScript): it uses nothing but its arguments.
function localAddress(rules, root, tag, value) {
  const external = /^\s*(https?:)?\/\/(.*)$/is.exec(String(value ?? ''));
  const url = external && URL.parse((external[1] ?? 'https:') + '//' + external[2].trim());
  if (!url) return null;
  const target = url.host + url.pathname;
  let index = rules.findIndex((list) => list.some(([text, prefix]) => !prefix && text === target + url.search));
  if (index < 0)
    index = rules.findIndex((list) =>
      list.some(([text, prefix]) => (prefix ? target.startsWith(text) : text === target)),
    );
  return index < 0 ? null : { index, path: `${root}${index}/${tag}${url.search}${url.hash}` };
}

const rulesOf = (entry) =>
  entry.standIn
    ? STAND_INS[entry.standIn].map((text) => [text, true])
    : [[entry.url.replace(/^https?:\/\//, ''), false]];

// Elements that page scripts create get the same local URLs, before the browser requests anything.
function installInPage(rules, root, address, attributes) {
  const localized = new WeakSet();
  const local = (element, name, value) => {
    const tag = element.localName;
    if (attributes[tag] !== name) return value;
    const found = address(rules, root, tag, value);
    if (!found) return value;
    localized.add(element);
    element.removeAttribute('integrity');
    return found.path;
  };
  const setAttribute = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name, value) {
    const key = String(name).toLowerCase();
    if (key === 'integrity' && localized.has(this)) return;
    setAttribute.call(this, name, local(this, key, value));
  };
  const setAttributeNS = Element.prototype.setAttributeNS;
  Element.prototype.setAttributeNS = function (namespace, name, value) {
    // These attributes have no namespace, and this method keeps the letter case of a name.
    const key = namespace ? '' : String(name);
    if (key === 'integrity' && localized.has(this)) return;
    setAttributeNS.call(this, namespace, name, local(this, key, value));
  };
  for (const [type, name] of [
    [HTMLScriptElement, 'src'],
    [HTMLLinkElement, 'href'],
    [HTMLIFrameElement, 'src'],
    [HTMLScriptElement, 'integrity'],
    [HTMLLinkElement, 'integrity'],
  ]) {
    const property = Object.getOwnPropertyDescriptor(type.prototype, name);
    Object.defineProperty(type.prototype, name, {
      ...property,
      set(value) {
        if (name === 'integrity' && localized.has(this)) return;
        property.set.call(this, local(this, name, value));
      },
    });
  }
}

// The text without the `integrity` attribute: the stand-in has other bytes than the external file.
function replacementsOf(node, rules) {
  const name = SOURCE_ATTRIBUTE[node.tagName];
  const at = name && node.sourceCodeLocation?.startTag?.attrs;
  if (!at?.[name]) return null;
  const value = node.attrs.find((attribute) => attribute.name === name)?.value;
  const found = localAddress(rules, LOCAL_RESOURCE_ROOT, node.tagName, value);
  if (!found) return null;
  const edits = [[at[name], `${name}="${escapeAttribute(found.path)}"`]];
  if (at.integrity) edits.push([at.integrity, '']);
  return { index: found.index, edits };
}

/** The runtime's side of `localResources`: rewrites documents, answers the local URLs and reports what was replaced. */
export function createLocalResources(entries, { projectRoot, mime, diagnostics, recordDiagnostic }) {
  const rules = entries.map(rulesOf);
  const shown = (entry) => path.relative(projectRoot, entry.file).replaceAll('\\', '/');
  // A query can carry a key: reports name the URL without it.
  const address = (entry) => entry.url.split('?')[0];
  const reported = (code, entry) =>
    diagnostics
      .list()
      .filter((item) => item.code === code && item.url === address(entry) && item.file === shown(entry));

  function report(code, severity, entry, message) {
    if (!reported(code, entry).length)
      recordDiagnostic({ code, severity, url: address(entry), file: shown(entry), message });
  }
  function reportMissing(entry) {
    report(
      'LOCAL_RESOURCE_MISSING',
      'warning',
      entry,
      `The local file ${shown(entry)} for ${address(entry)} cannot be read. Pages get 404 for it; the external URL is not requested.`,
    );
  }
  function reportReplaced(entry) {
    if (entry.standIn) {
      if (!diagnostics.some((item) => item.code === 'LOCAL_RESOURCE_STAND_IN' && item.standIn === entry.standIn))
        recordDiagnostic({
          code: 'LOCAL_RESOURCE_STAND_IN',
          severity: 'info',
          standIn: entry.standIn,
          message: `Pages get an empty local stand-in for external ${entry.standIn} URLs.`,
        });
      return;
    }
    report(
      'LOCAL_RESOURCE_REPLACED',
      'info',
      entry,
      `Pages load the local file ${shown(entry)} instead of ${address(entry)}.`,
    );
  }

  function localize(html, { injectedScripts = null } = {}) {
    if (!entries.length) return html;
    const pending = [parse(html, { sourceCodeLocationInfo: true })],
      edits = [];
    while (pending.length) {
      const node = pending.pop();
      pending.push(...(node.childNodes ?? []));
      if (node.content) pending.push(node.content);
      const found = replacementsOf(node, rules);
      if (!found) continue;
      edits.push(...found.edits);
      reportReplaced(entries[found.index]);
    }
    let text = html;
    for (const [location, replacement] of edits.toSorted((a, b) => b[0].startOffset - a[0].startOffset))
      text = text.slice(0, location.startOffset) + replacement + text.slice(location.endOffset);
    const head = documentAnchors(text).headStart;
    if (head < 0 || text.includes(`src="${CLIENT}"`)) return text;
    return insertAt(
      text,
      head,
      `<script${scriptMarker(injectedScripts)} data-sim-local-only="resources" src="${CLIENT}"></script>`,
    );
  }

  const clientScript = () =>
    `(${installInPage})(${JSON.stringify(rules)}, ${JSON.stringify(LOCAL_RESOURCE_ROOT)}, ${localAddress}, ${JSON.stringify(SOURCE_ATTRIBUTE)});\n`;

  async function fileAnswer(entry) {
    try {
      // The file's own folder bounds it: a link that leads elsewhere is refused.
      const body = await readLocalFile(entry.file, { root: path.dirname(entry.file), maxBytes: MAX_BYTES });
      diagnostics.remove(reported('LOCAL_RESOURCE_MISSING', entry));
      reportReplaced(entry);
      return { status: 200, contentType: entry.contentType ?? mime(entry.file), body };
    } catch {
      reportMissing(entry);
      return {
        status: 404,
        contentType: 'text/plain; charset=utf-8',
        body: Buffer.from(`The local file for ${address(entry)} is missing.\n`),
      };
    }
  }

  /** The answer to a local resource URL, or null when the path names none. The request selects an entry, never a file. */
  async function answer(pathname) {
    if (!entries.length || !pathname.startsWith(LOCAL_RESOURCE_ROOT)) return null;
    if (pathname === CLIENT) return { status: 200, contentType: EMPTY.script[0], body: Buffer.from(clientScript()) };
    const [, number, element] =
      /^(\d{1,3})\/(script|link|iframe)$/.exec(pathname.slice(LOCAL_RESOURCE_ROOT.length)) ?? [];
    const entry = entries[number];
    if (!entry) return null;
    if (!entry.standIn) return fileAnswer(entry);
    reportReplaced(entry);
    const [contentType, body] = EMPTY[element];
    return { status: 200, contentType, body: Buffer.from(body) };
  }

  return {
    localize,
    answer,
    /** Reports every configured file that does not exist, before a page asks for it. */
    check() {
      for (const entry of entries) if (entry.file && !existsSync(entry.file)) reportMissing(entry);
    },
    status: () =>
      entries.map((entry) =>
        entry.standIn
          ? { standIn: entry.standIn }
          : { url: address(entry), file: shown(entry), available: existsSync(entry.file) },
      ),
  };
}
