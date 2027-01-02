import path from 'node:path';
import { existsSync } from 'node:fs';
import { parse } from 'parse5';
import { STAND_INS } from './local-resource-settings.mjs';
import { readLocalFile } from '../../lense/local-file.mjs';
import { portalContentSecurityPolicy } from './content-policy.mjs';
import { documentAnchors, insertAt, scriptMarker } from './document-injection.mjs';
import { TELEMETRY_SCRIPTS } from './telemetry-stand-ins.mjs';

export { localResourceSettings } from './local-resource-settings.mjs';

// Where the runtime serves local stand-ins for external page resources: `<root><entry number>/<element>`.
const LOCAL_RESOURCE_ROOT = '/_sim-local/resources/';
const CLIENT = LOCAL_RESOURCE_ROOT + 'client.js';
/** Where a page reports the external URLs that its confinement policy blocked. */
export const BLOCKED_REPORT = LOCAL_RESOURCE_ROOT + 'blocked';
/** The largest local file that answers for an external one. */
export const MAX_BYTES = 32 * 1024 * 1024;
const MAX_BLOCKED = 200;
const MAX_PAGES = 5;
const INTEGRITY = /^\s*sha(?:256|384|512)-[\w+/=-]+(?:\s+sha(?:256|384|512)-[\w+/=-]+)*\s*$/;

// What the page reads in a finding, per stand-in.
const STAND_IN_SERVICES = {
  telemetry: 'Application Insights, Google Tag Manager, Google Analytics and Microsoft Clarity',
  'report-embed': 'Power BI report frames',
};
const EMPTY = {
  script: ['text/javascript; charset=utf-8', '/* Local stand-in: the external script is not loaded. */\n'],
  link: ['text/css; charset=utf-8', '/* Local stand-in: the external style sheet is not loaded. */\n'],
  iframe: [
    'text/html; charset=utf-8',
    '<!doctype html><html lang="en"><title>Local stand-in</title><p>The external content is not loaded locally.</p></html>\n',
  ],
  // What a page script requests from a stand-in's address: the Application Insights loader reads its integrity file.
  data: ['application/json; charset=utf-8', '{}\n'],
};
const escapeAttribute = (value) => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
const SOURCE_ATTRIBUTE = { script: 'src', link: 'href', iframe: 'src' };

/**
 * The stand-ins of a project that chooses none itself. Confinement blocks these services anyway, and a page that waits for
 * one of them stops there, so both are answered while it is on: never without it, and not the external content that
 * `policy` admits.
 */
const derivedStandIn = (policy) => (entry) =>
  confines(policy) &&
  !(entry.standIn === 'report-embed' && new Set(policy.externalFrameOrigins).has('https://app.powerbi.com'));

// The local address of an external URL: `{ index, path }`, or null when no entry maps it. `rules` holds one
// [text, isPrefix, script name] list per entry, without the scheme and its default port. A URL configured without a
// query matches any query; the page's own query and fragment stay, so a framed file can read them. Runs here and, as its
// own text, in the page (clientScript): it uses nothing but its arguments.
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
  if (index < 0) return null;
  const script = tag === 'script' && rules[index].find(([text, prefix]) => prefix && target.startsWith(text))?.[2];
  return { index, path: `${root}${index}/${tag}${script ? '/' + script : ''}${url.search}${url.hash}` };
}

// The first directive names the policy that Mirage adds.
const CONFINEMENT = portalContentSecurityPolicy().split(';')[0];
const confines = (policy) => policy.confinePortalPages === true && policy.externalAssets !== true;

const rulesOf = (entry) =>
  entry.standIn
    ? Object.entries(STAND_INS[entry.standIn]).map(([text, script]) => [text, true, script])
    : [[entry.url.replace(/^https?:\/\//, ''), false]];

// The text with each [start, end, replacement] applied. Runs here and in the page.
function replaceAt(text, edits) {
  let result = text;
  for (const [start, end, replacement] of edits.toSorted((a, b) => b[0] - a[0]))
    result = result.slice(0, start) + replacement + result.slice(end);
  return result;
}

// Returns a function that rewrites the mapped tags in markup which a page script is about to insert, so that the browser
// never requests the external URL; every other character stays. A tag counts only when a parser without scripts and
// requests finds it as an element, not in text, a comment or an attribute value. `local(tag, value)` returns the local
// address, or null. Runs in the page only.
function markupRewriter(attributes, local, replace) {
  const TAG = /<(script|link|iframe)(?=[\s/])(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
  const VALUE = /"[^"]*"|'[^']*'|[^\s>]+/;
  const ATTRIBUTE = new RegExp(String.raw`([^\s"'>/=]+)(?:\s*=\s*(?:${VALUE.source}))?`, 'g');
  const MARK = 'data-sim-resource-';
  const inert = document.implementation.createHTMLDocument('');
  const parseInto = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML').set;

  function candidate(match) {
    const tag = match[1].toLowerCase();
    const start = match.index + 1 + tag.length;
    const found = new Map();
    // The first attribute of a name counts, as in the parser.
    for (const { 0: text, 1: name, index } of match[0].slice(1 + tag.length, -1).matchAll(ATTRIBUTE)) {
      const key = name.toLowerCase();
      const at = start + index;
      if (!found.has(key)) found.set(key, { start: at, nameEnd: at + name.length, end: at + text.length });
    }
    return { source: found.get(attributes[tag]), integrity: found.get('integrity') };
  }
  function elementsOf(text) {
    const template = inert.createElement('template');
    parseInto.call(template, text);
    const pending = [template.content],
      elements = [];
    while (pending.length)
      for (const element of pending.pop().querySelectorAll('script, link, iframe, template'))
        if (element.localName === 'template') pending.push(element.content);
        else if (!element.closest('noscript')) elements.push(element); // Text, where scripts run.
    return elements;
  }

  return (text) => {
    const candidates = Array.from(text.matchAll(TAG), candidate).filter(({ source }) => source);
    if (!candidates.length) return text;
    // Each address attribute gets a name of its own, which tells what became of it and gives its decoded value.
    const marked = replace(
      text,
      candidates.map(({ source }, index) => [source.start, source.nameEnd, MARK + index]),
    );
    const edits = [];
    for (const element of elementsOf(marked)) {
      const mark = element.getAttributeNames().find((name) => name.startsWith(MARK));
      const path = mark && local(element.localName, element.getAttribute(mark));
      const { source, integrity } = (path && candidates[mark.slice(MARK.length)]) || {};
      if (!source) continue;
      const value = path.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
      edits.push([source.start, source.end, `${attributes[element.localName]}="${value}"`]);
      if (integrity) edits.push([integrity.start, integrity.end, '']);
    }
    return replace(text, edits);
  };
}

// A page can require that the address of a script is an object of a trusted type, and name the policies that may create
// one. So the page's own policies give the local address: each checks the external one as before.
function installPolicies(root, local) {
  const factory = globalThis.trustedTypes;
  if (!factory) return; // An older browser.
  const createPolicy = factory.createPolicy;
  Object.getPrototypeOf(factory).createPolicy = function (name, rules) {
    const create = rules?.createScriptURL;
    if (typeof create !== 'function') return createPolicy.call(this, name, rules);
    const createScriptURL = (value, ...rest) => {
      if (value.startsWith(root)) return value; // What the policy named `default` gets for a mapped string.
      const url = create(value, ...rest);
      return local('script', url) ?? url;
    };
    return createPolicy.call(this, name, Object.create(rules, { createScriptURL: { value: createScriptURL } }));
  };
}

// Markup that page scripts insert as text.
function installMarkup(rewrite) {
  const TEXT_ONLY = /^(?:script|style|textarea|title|xmp|noscript|noembed|noframes|iframe|plaintext)$/;
  let policy = null;
  // `value` is a string, or a TrustedHTML object, which a page can require.
  function rewritten(value) {
    if (value == null) return value;
    const text = String(value);
    const changed = rewrite(text);
    if (changed === text) return value;
    if (typeof value === 'string') return changed;
    try {
      policy ??= globalThis.trustedTypes.createPolicy('paqvilo-local-resources', { createHTML: (html) => html });
      return policy.createHTML(changed);
    } catch {
      return value; // The page allows no other policy.
    }
  }
  // Only what enters this document: a script can inspect markup in another one, and its nodes are mapped on insertion.
  // `target` is a node or a range.
  const inPage = (target) => {
    const node = target.startContainer ?? target;
    return (node.ownerDocument ?? node) === document;
  };
  const isText = (target, place) =>
    TEXT_ONLY.test(target.localName ?? '') && !/^(?:beforebegin|afterend)$/i.test(place);

  for (const [type, name] of [
    [Element, 'innerHTML'],
    [Element, 'outerHTML'],
    [ShadowRoot, 'innerHTML'],
  ]) {
    const property = Object.getOwnPropertyDescriptor(type.prototype, name);
    Object.defineProperty(type.prototype, name, {
      ...property,
      set(value) {
        const place = name === 'outerHTML' ? 'beforebegin' : '';
        property.set.call(this, inPage(this) && !isText(this, place) ? rewritten(value) : value);
      },
    });
  }
  for (const [type, name, position] of [
    [Element, 'insertAdjacentHTML', 1],
    [Element, 'setHTMLUnsafe', 0],
    [ShadowRoot, 'setHTMLUnsafe', 0],
    [Range, 'createContextualFragment', 0],
  ]) {
    const method = type.prototype[name];
    if (!method) continue; // An older browser.
    type.prototype[name] = function (...args) {
      if (args.length > position && inPage(this) && !isText(this, position ? args[0] : ''))
        args[position] = rewritten(args[position]);
      return method.apply(this, args);
    };
  }
  for (const name of ['write', 'writeln']) {
    const method = Document.prototype[name];
    Document.prototype[name] = function (...parts) {
      // A tag can continue in the next argument.
      const whole = parts.length > 1 && parts.every((part) => typeof part === 'string') ? [parts.join('')] : parts;
      return method.apply(this, inPage(this) ? whole.map(rewritten) : parts);
    };
  }
}

// Nodes of another document, such as one that DOMParser made or the content of a template, when they enter this one.
function installAdoption(attributes, local) {
  const selector = Object.entries(attributes)
    .map(([tag, name]) => `${tag}[${name}]`)
    .join(',');
  function mapTree(node) {
    const elements = node.querySelectorAll ? [...node.querySelectorAll(selector)] : [];
    if (node.matches?.(selector)) elements.push(node);
    for (const element of elements) {
      const name = attributes[element.localName];
      const value = element.getAttribute(name);
      if (local(element.localName, value)) element.setAttribute(name, value);
    }
    return node;
  }
  const isForeign = (value) => value instanceof Node && value.ownerDocument !== document;
  for (const [type, names] of [
    [Node, ['appendChild', 'insertBefore', 'replaceChild']],
    [Element, ['append', 'prepend', 'replaceChildren', 'before', 'after', 'replaceWith', 'insertAdjacentElement']],
    [CharacterData, ['before', 'after', 'replaceWith']],
    [DocumentFragment, ['append', 'prepend', 'replaceChildren']],
    [Range, ['insertNode']],
    [Document, ['adoptNode']],
  ])
    for (const name of names) {
      const method = type.prototype[name];
      type.prototype[name] = function (...args) {
        const target = this.startContainer ?? this; // A range, or a node.
        if ((target.ownerDocument ?? target) === document) args.filter(isForeign).forEach(mapTree);
        return method.apply(this, args);
      };
    }
  const importNode = Document.prototype.importNode;
  Document.prototype.importNode = function (...args) {
    const copy = importNode.apply(this, args);
    return this === document ? mapTree(copy) : copy;
  };
}

// Elements that page scripts create get the same local URLs, before the browser requests anything.
function installInPage(rules, root, address, attributes) {
  const isLocal = (element) => Boolean(element.getAttribute(attributes[element.localName])?.startsWith(root));
  const local = (element, name, value) => {
    const tag = element.localName;
    if (attributes[tag] !== name) return value;
    const path = address(rules, root, tag, value)?.path;
    // An object of a trusted type has the local address already (installPolicies).
    if (path || String(value).startsWith(root)) element.removeAttribute('integrity');
    return path ?? value;
  };
  const setAttribute = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name, value) {
    const key = String(name).toLowerCase();
    if (key === 'integrity' && isLocal(this)) return;
    setAttribute.call(this, name, local(this, key, value));
  };
  const setAttributeNS = Element.prototype.setAttributeNS;
  Element.prototype.setAttributeNS = function (namespace, name, value) {
    // These attributes have no namespace, and this method keeps the letter case of a name.
    const key = namespace ? '' : String(name);
    if (key === 'integrity' && isLocal(this)) return;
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
        if (name === 'integrity' && isLocal(this)) return;
        property.set.call(this, local(this, name, value));
      },
    });
  }
}

// Requests that page scripts make to a stand-in's address. Those to the address of a mapped file stay external.
function installRequests(rules, root, address) {
  const standIns = rules.map((list) => list.filter(([, prefix]) => prefix));
  const local = (url) => address(standIns, root, 'data', url)?.path;
  const { fetch, XMLHttpRequest } = globalThis;
  globalThis.fetch = function (...args) {
    const path = local(args[0]?.url ?? args[0]);
    return path ? fetch.call(this, path) : fetch.apply(this, args);
  };
  const open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (...args) {
    const path = local(args[1]);
    return open.apply(this, path ? ['GET', path, ...args.slice(2)] : args);
  };
  const sendBeacon = Navigator.prototype.sendBeacon;
  Navigator.prototype.sendBeacon = function (...args) {
    return local(args[0]) ? true : sendBeacon.apply(this, args);
  };
}

// Tells the runtime which external URLs the confinement policy blocked. The browser reports them after it decided to
// request them, so a URL that is only text in the page never counts. The values of a query stay in the page.
function installReporter(endpoint, attributes, confinement) {
  const TAGS = { 'script-src-elem': 'script', 'style-src-elem': 'link', 'frame-src': 'iframe' };
  const { fetch } = globalThis;
  const sent = new Set();
  const send = (url, directive, tag, integrity) => {
    const address = url.origin + url.pathname;
    const key = directive + ' ' + address;
    if (sent.has(key) || sent.size >= 200) return;
    sent.add(key);
    const page = location.pathname;
    const body = { url: address, query: Boolean(url.search), element: tag, directive, integrity, page };
    fetch(endpoint, {
      method: 'POST',
      keepalive: true,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }).catch(() => {});
  };
  document.addEventListener('securitypolicyviolation', ({ blockedURI, effectiveDirective, originalPolicy }) => {
    const url = /^https?:/i.test(blockedURI) && URL.parse(blockedURI);
    // Another policy of the page is the site's own: it blocks the URL on the live site too.
    if (!url || !originalPolicy.startsWith(confinement)) return;
    const tag = TAGS[effectiveDirective] ?? null;
    const elements = tag ? [...document.querySelectorAll(tag)] : [];
    if (tag !== 'iframe') {
      const element = elements.find((item) => item[attributes[tag]] === blockedURI);
      return send(url, effectiveDirective, tag, element?.integrity || null);
    }
    // Chromium names only the origin of a blocked frame.
    for (const { src } of elements) {
      const frame = URL.parse(src);
      if (frame?.origin === url.origin) send(frame, effectiveDirective, tag, null);
    }
  });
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

// Markup before the doctype (faceted search) makes the browser imply the head and body. A real body tag at either
// end still distinguishes a document from a fragment. Install the client before any script can request an external URL.
function clientPosition(html) {
  const { headStart, bodyStart, bodyEnd, firstScript } = documentAnchors(html, { scripts: true });
  if (headStart >= 0) return headStart;
  if (bodyStart < 0 && bodyEnd < 0) return -1;
  return bodyStart >= 0 && bodyStart < firstScript ? bodyStart : firstScript;
}

/**
 * The runtime's side of `localResources`: rewrites documents, answers the local URLs and reports what was replaced.
 * `stated` is the checked setting, or undefined when the project states none. `policy()` reads the current content policy;
 * a caller that has read it passes it, because each read copies the simulator's state.
 */
export function createLocalResources(
  stated,
  { projectRoot, mime, diagnostics, recordDiagnostic, policy = () => ({}) },
) {
  // Mapping files says nothing about stand-ins: only an empty list or a stand-in entry chooses them.
  const chosen = stated !== undefined && (!stated.length || stated.some((entry) => entry.standIn));
  const derived = chosen ? [] : Object.keys(STAND_INS).map((standIn) => ({ standIn, derived: true }));
  // Derived ones come last, so a mapped file wins over the stand-in of its address.
  const entries = [...(stated ?? []).filter((entry) => entry.standIn !== 'none'), ...derived];
  // Confinement can be switched while the runtime serves. An entry keeps its number, and has no rules while it is off.
  const selection = (current) => {
    const admitted = derivedStandIn(current ?? policy());
    return (entry) => !entry.derived || admitted(entry);
  };
  const activeEntries = (current) => entries.filter(selection(current));
  const rulesFor = (active) => entries.map((entry) => (active.includes(entry) ? rulesOf(entry) : []));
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
  function reportDerived(active) {
    if (diagnostics.some((item) => item.code === 'LOCAL_RESOURCE_STAND_IN')) return;
    const standIns = active.filter((entry) => entry.derived).map(({ standIn }) => standIn);
    const off = stated === undefined ? 'localResources: []' : 'A { standIn: none } entry in localResources';
    recordDiagnostic({
      code: 'LOCAL_RESOURCE_STAND_IN',
      severity: 'info',
      standIn: standIns.join(', '),
      message: `confinePortalPages blocks external content, so Mirage answers these services locally: ${standIns
        .map((name) => STAND_IN_SERVICES[name])
        .join('; ')}. Pages get a stand-in, not the service, and nothing is sent. ${off} switches it off.`,
    });
  }
  function reportReplaced(entry, active) {
    if (entry.derived) return reportDerived(active);
    if (entry.standIn) {
      if (!diagnostics.some((item) => item.code === 'LOCAL_RESOURCE_STAND_IN' && item.standIn === entry.standIn))
        recordDiagnostic({
          code: 'LOCAL_RESOURCE_STAND_IN',
          severity: 'info',
          standIn: entry.standIn,
          message: `Pages get a local stand-in for external ${entry.standIn} URLs; nothing is sent.`,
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

  function localize(html, { injectedScripts = null, contentPolicy } = {}) {
    const active = activeEntries(contentPolicy);
    if (!active.length) return html;
    const rules = rulesFor(active);
    const pending = [parse(html, { sourceCodeLocationInfo: true })],
      edits = [];
    while (pending.length) {
      const node = pending.pop();
      pending.push(...(node.childNodes ?? []));
      if (node.content) pending.push(node.content);
      const found = replacementsOf(node, rules);
      if (!found) continue;
      edits.push(...found.edits);
      reportReplaced(entries[found.index], active);
    }
    const text = replaceAt(
      html,
      edits.map(([location, replacement]) => [location.startOffset, location.endOffset, replacement]),
    );
    const position = clientPosition(text);
    if (position < 0 || text.includes(`src="${CLIENT}"`)) return text;
    return insertAt(
      text,
      position,
      `<script${scriptMarker(injectedScripts)} data-sim-local-only="resources" src="${CLIENT}"></script>`,
    );
  }

  const reporter = () =>
    `(${installReporter})(${JSON.stringify(BLOCKED_REPORT)}, ${JSON.stringify(SOURCE_ATTRIBUTE)}, ${JSON.stringify(CONFINEMENT)});\n`;
  const clientScript = (active) => `{
const rules = ${JSON.stringify(rulesFor(active))}, root = ${JSON.stringify(LOCAL_RESOURCE_ROOT)}, attributes = ${JSON.stringify(SOURCE_ATTRIBUTE)};
const address = ${localAddress};
const local = (tag, value) => address(rules, root, tag, value)?.path ?? null;
(${installPolicies})(root, local);
(${installMarkup})((${markupRewriter})(attributes, local, ${replaceAt}));
(${installInPage})(rules, root, address, attributes);
(${installAdoption})(attributes, local);
${active.some((entry) => entry.standIn) ? `(${installRequests})(rules, root, address);` : ''}
}
`;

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
    if (!pathname.startsWith(LOCAL_RESOURCE_ROOT)) return null;
    const active = activeEntries();
    if (!active.length) return null;
    if (pathname === CLIENT) {
      const script = (confines(policy()) ? reporter() : '') + clientScript(active);
      return { status: 200, contentType: EMPTY.script[0], body: Buffer.from(script) };
    }
    const [, number, element, script] =
      /^(\d{1,3})\/(script|link|iframe|data)(?:\/([a-z-]+))?$/.exec(pathname.slice(LOCAL_RESOURCE_ROOT.length)) ?? [];
    const entry = entries[number];
    if (!active.includes(entry)) return null;
    if (!entry.standIn) return script || element === 'data' ? null : fileAnswer(entry);
    const scripts =
      entry.standIn === 'telemetry' && element === 'script' ? TELEMETRY_SCRIPTS : { '': EMPTY[element][1] };
    if (!Object.hasOwn(scripts, script ?? '')) return null;
    reportReplaced(entry, active);
    return { status: 200, contentType: EMPTY[element][0], body: Buffer.from(scripts[script ?? '']) };
  }

  const blocked = new Map();
  /** Records what a page reported (BLOCKED_REPORT). The page is not trusted: anything unexpected is left out. */
  function reportBlocked({ url, query, element, directive, integrity, page }) {
    const parsed = typeof url === 'string' && url.length <= 2048 ? URL.parse(url) : null;
    if (!parsed || !/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password) return false;
    if (typeof directive !== 'string' || !/^[a-z-]{1,40}$/.test(directive)) return false;
    const address = parsed.origin + parsed.pathname;
    const key = `${directive} ${address}`;
    if (!blocked.has(key) && blocked.size >= MAX_BLOCKED) return false;
    const entry = blocked.get(key) ?? {
      url: address,
      query: query === true,
      element: Object.hasOwn(SOURCE_ATTRIBUTE, element) ? element : null,
      directive,
      integrity: null,
      pages: [],
    };
    if (typeof integrity === 'string' && integrity.length <= 1024 && INTEGRITY.test(integrity))
      entry.integrity ??= integrity.trim();
    const path = typeof page === 'string' && /^\/[^?#]{0,500}$/.test(page) ? page : null;
    if (path && entry.pages.length < MAX_PAGES && !entry.pages.includes(path)) entry.pages.push(path);
    blocked.set(key, entry);
    return true;
  }

  return {
    localize,
    answer,
    reportBlocked,
    /** The external URLs that confinement blocked in this run. A page without any entry is unchanged and reports none. */
    blocked: () => ({
      recording: confines(policy()) && activeEntries().length > 0,
      blocked: structuredClone([...blocked.values()]),
    }),
    /** Reports every configured file that does not exist, before a page asks for it. */
    check() {
      for (const entry of entries) if (entry.file && !existsSync(entry.file)) reportMissing(entry);
    },
    status: (contentPolicy) =>
      activeEntries(contentPolicy).map((entry) =>
        entry.standIn
          ? { standIn: entry.standIn, ...(entry.derived && { derived: true }) }
          : { url: address(entry), file: shown(entry), available: existsSync(entry.file) },
      ),
  };
}
