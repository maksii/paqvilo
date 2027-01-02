// The local Power Pages client API ($pages) and the modern list adapter.
// It runs inside the page runtime script (platform.mjs injectRuntime, PAGES_CLIENT_API_SOURCE), before authored
// scripts. Learn: power-pages/configure/client-api.
//
// Levels:
// - readiness: Microsoft.PowerPages.onPagesClientApiReady calls back and resolves once the document is
//   parsed (next tick when it already is); the deprecated Microsoft.Dynamic365.Portal alias warns once.
// - currentPage.lists: behaviour. Modern lists (platform.mjs renderModernList) load through the list's own
//   secured grid query with page continuation on scroll and raise loaded/rowclick/cellclick; traditional
//   lists answer isModern false, empty rows/columns and no-op on/off, as Learn documents.
// - ajax.request, webAPI record and file-column methods: behaviour over the local /_api and server endpoints.
// - user.signIn/signOut, languages: behaviour over the local sign-in routes, page languages and language-prefixed paths.
// - currentPage.forms: behaviour over the rendered basic and multistep forms (formOf below).
// - Opaque form controls and the legacy `agents` namespace report unsupported members.
// - `agent.SendActivity` follows the hosted route sequence (BotConfiguration, portal user token, Direct Line token) on
//   the page's own origin; a project-configured local endpoint stands in for Copilot Studio.
(function () {
  'use strict';
  if (globalThis.__paqviloPages) return;
  function replaceNamePlaceholders(text, replacement) {
    let cursor = 0;
    let search = 0;
    let result = '';
    while (search < text.length) {
      const start = text.indexOf('{', search);
      if (start < 0) break;
      const end = text.indexOf('}', start + 1);
      if (end < 0) break;
      if (end === start + 1) {
        search = start + 1;
        continue;
      }
      result += text.slice(cursor, start) + replacement(text.slice(start + 1, end));
      cursor = end + 1;
      search = cursor;
    }
    return result + text.slice(cursor);
  }
  const warned = new Set();
  // A header sort of a modern list: the chosen column leads and the earlier order follows ("x_text DESC,x_name ASC",
  // hosted-f2 summary-F2 LIST-01f); an earlier clause on the same column is dropped.
  function leadingSort(expression, column, descending) {
    const clauses = [`${column} ${descending ? 'DESC' : 'ASC'}`];
    for (const part of String(expression ?? '').split(',')) {
      const clause = part.trim();
      if (clause && clause.split(/\s+/)[0] !== column) clauses.push(clause);
    }
    return clauses.join(',');
  }
  class PagesClientApiUnsupported extends Error {
    constructor(member) {
      super(`PagesClientApiUnsupported: $pages.${member} is not available in the local runtime.`);
      this.name = 'PagesClientApiUnsupported';
      this.member = member;
      this.code = 'PAGES_CLIENT_API_MEMBER_UNSUPPORTED';
    }
  }
  const unsupported = (member) =>
    function () {
      if (!warned.has(member)) {
        warned.add(member);
        console.error(`PAGES_CLIENT_API_MEMBER_UNSUPPORTED: $pages.${member} is not supported by the local runtime.`);
      }
      throw new PagesClientApiUnsupported(member);
    };
  // Undocumented member names (the agents area) are unsupported by name; `then` stays undefined so awaiting the area works.
  const unsupportedAny = (area) =>
    new Proxy(
      {},
      {
        get: (_target, key) =>
          typeof key === 'symbol' || key === 'then' || key === 'toJSON'
            ? undefined
            : unsupported(`${area}.${String(key)}`),
      },
    );

  // DOM attributes are data, including when they describe a local navigation target.
  // Keep the parsed scheme and origin: a non-HTTP URL's pathname can itself begin with javascript:.
  function portalNavigationUrl(value) {
    if (typeof value !== 'string' || !value.trim()) return null;
    try {
      const url = new URL(value, location.href);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
      if (url.origin !== location.origin) return null;
      return url.href;
    } catch {
      return null;
    }
  }

  // A portal route named by a response (a list configuration): a site-relative path below `prefix` on this origin, or
  // null. Protocol-relative and absolute URLs are refused before parsing; the prefix is checked after the path is
  // normalised, so ".." cannot leave it.
  function portalRoute(value, prefix) {
    if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || value.includes('\\'))
      return null;
    const target = portalNavigationUrl(value);
    if (!target) return null;
    const url = new URL(target);
    return url.pathname.startsWith(prefix) ? url.pathname + url.search : null;
  }

  // ---- Ajax: CSRF token, credentials and x-requested-with on every request (Learn, client-api/ajax).
  let tokenRequest = null;
  const tokenFailure = (error) =>
    error?.name === 'AbortError'
      ? canceled(error)
      : ajaxError('Network request to /_layout/tokenhtml failed.', 0, null, undefined);
  // The shared token fetch carries no caller's signal, so one caller's abort cannot fail it for the others.
  async function fetchToken() {
    const response = await fetch('/_layout/tokenhtml', {
      credentials: 'same-origin',
      headers: { 'x-requested-with': 'XMLHttpRequest' },
    }).catch((error) => {
      throw tokenFailure(error);
    });
    const text = await response.text().catch((error) => {
      throw tokenFailure(error);
    });
    const value = /value="([^"]+)"/.exec(text)?.[1];
    if (!response.ok || !value)
      throw ajaxError(
        'Anti-forgery token request failed.',
        response.status,
        null,
        response.headers.get('x-ms-request-id') ?? undefined,
      );
    return value;
  }
  // Wraps a resolver so that it first stops listening for the caller's abort.
  const settleOnce = (signal, abort, done) => (value) => {
    signal.removeEventListener('abort', abort);
    done(value);
  };
  // The caller's own abort rejects only that caller's wait; the shared request keeps running for the others.
  function untilCallerAborts(shared, signal) {
    if (!signal) return shared;
    return new Promise((resolve, reject) => {
      const abort = () => reject(canceled(undefined, signal));
      shared.then(settleOnce(signal, abort, resolve), settleOnce(signal, abort, reject));
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    });
  }
  const tokenFromHolder = () =>
    document.querySelector?.('#antiforgerytoken input[name="__RequestVerificationToken"]')?.value;
  // An explicit shell refresh updates the holder, which takes precedence over a cached fetch.
  // A failed fetch clears the promise and concurrent callers still share one in-flight fetch.
  const token = (signal) => {
    const current = tokenFromHolder();
    if (current) return untilCallerAborts(Promise.resolve(current), signal);
    tokenRequest ??= fetchToken()
      .then((value) => tokenFromHolder() || value)
      .catch((error) => {
        tokenRequest = null;
        throw error;
      });
    return untilCallerAborts(tokenRequest, signal);
  };
  const parse = async (response) => {
    const text = await response.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  };
  const headerObject = (headers) => {
    const result = {};
    headers.forEach((value, name) => {
      result[name] = value;
    });
    return result;
  };
  const WEB_API_ACCEPT = { Accept: 'application/json, text/plain, */*' };
  const ajaxError = (message, status, body, requestId) =>
    Object.assign(new Error(message), { name: 'AjaxError', status, body, requestId });
  const canceled = (error, signal) =>
    Object.assign(new Error('The request was canceled.'), { name: 'CanceledError', cause: signal?.reason ?? error });
  // An abort that lands while the body streams is a cancellation; any other body error is rethrown unchanged.
  const bodyFailure = (error, signal) =>
    error?.name === 'AbortError' || signal?.aborted ? canceled(error, signal) : error;
  function validateRequestUrl(options) {
    if (!options || typeof options.url !== 'string' || !options.url)
      throw new TypeError('$pages.ajax.request needs options.url.');
  }
  function requestMethod(options, hasBody) {
    const method = String(options.method ?? (hasBody ? 'POST' : 'GET')).toUpperCase();
    if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method))
      throw new TypeError(`$pages.ajax.request does not support ${method}.`);
    return method;
  }
  function ajaxHeaders(supplied, sendBody) {
    const headers = {};
    for (const [name, value] of Object.entries(supplied ?? {}))
      if (!/^(?:__requestverificationtoken|x-requested-with)$/i.test(name)) headers[name] = value;
    if (sendBody && !Object.keys(headers).some((name) => name.toLowerCase() === 'content-type'))
      headers['content-type'] = 'application/json';
    return headers;
  }
  async function request(options, localOnly = false) {
    validateRequestUrl(options);
    const hasBody = options.body !== undefined;
    const method = requestMethod(options, hasBody);
    const url = new URL(options.url, location.href);
    for (const [name, value] of Object.entries(options.params ?? {})) url.searchParams.append(name, String(value));
    // ponytail: browsers refuse a GET body (fetch and XMLHttpRequest drop or reject it), so a GET sends its body only as documented intermediaries do: not at all.
    const sendBody = hasBody && method !== 'GET';
    const headers = ajaxHeaders(options.headers, sendBody);
    if (url.origin === location.origin) headers.__RequestVerificationToken = await token(options.signal);
    headers['x-requested-with'] = 'XMLHttpRequest';
    if (localOnly) headers['x-paqvilo-local-only'] = 'true';
    let response;
    try {
      response = await fetch(url.href, {
        method,
        headers,
        credentials: 'same-origin',
        ...(localOnly ? { mode: 'same-origin', redirect: 'error' } : {}),
        body: sendBody ? JSON.stringify(options.body) : undefined,
        signal: options.signal,
      });
    } catch (error) {
      if (error?.name === 'AbortError' || options.signal?.aborted) throw canceled(error, options.signal);
      throw ajaxError(`Network request to ${url.pathname} failed.`, 0, null, undefined);
    }
    let data;
    try {
      data = await parse(response);
    } catch (error) {
      throw bodyFailure(error, options.signal);
    }
    const requestId = response.headers.get('x-ms-request-id') ?? undefined;
    if (!response.ok)
      throw ajaxError(`Request failed with status ${response.status}.`, response.status, data, requestId);
    return { data, status: response.status, ok: true, headers: headerObject(response.headers) };
  }

  // ---- webAPI over the local portal Web API (/_api), with the requests the platform library sends (dec17-portal
  // r4-spare-a-1797651277754 and r4-spare-b-1797651408711 pages-client-webapi-wire:calls): Accept and the OData version
  // headers on every record request, the anti-forgery token and x-requested-with only on a write, the path as given. A
  // refused request rejects with the answer's error object (code, message and cdscode when sent), not an Error.
  const query = (options) => (options ? '?' + String(options).replace(/^\?/, '') : '');
  const key = (id) => String(id ?? '').replace(/[{}]/g, '');
  async function api(method, path, body) {
    const headers = { ...WEB_API_ACCEPT, 'OData-MaxVersion': '4.0', 'OData-Version': '4.0' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (method !== 'GET') Object.assign(headers, await writeHeaders());
    const response = await webApiFetch(method, path, {
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data = await parse(response);
    return { data, status: response.status, ok: true, headers: headerObject(response.headers) };
  }
  const FILE_CHUNK_SIZE = 4 * 1024 * 1024;
  const webAPI = {
    async createRecord(entitySetName, data) {
      const response = await api('POST', entitySetName, data ?? {});
      const entityId = response.headers['odata-entityid'] ?? response.headers.location ?? '';
      return (
        /\(([0-9a-f-]{36})\)/i.exec(entityId)?.[1] ??
        response.data?.[Object.keys(response.data ?? {}).find((name) => /id$/i.test(name))] ??
        null
      );
    },
    async retrieveRecord(entitySetName, id, options) {
      return (await api('GET', `${entitySetName}(${key(id)})${query(options)}`)).data;
    },
    async retrieveMultipleRecords(entitySetName, options) {
      return (await api('GET', `${entitySetName}${query(options)}`)).data;
    },
    async updateRecord(entitySetName, id, data) {
      await api('PATCH', `${entitySetName}(${key(id)})`, data ?? {});
    },
    async deleteRecord(entitySetName, id) {
      await api('DELETE', `${entitySetName}(${key(id)})`);
    },
    async updateSingleProperty(entitySetName, id, property, value) {
      await api('PUT', `${entitySetName}(${key(id)})/${property}`, { value });
    },
    async deleteSingleProperty(entitySetName, id, property) {
      await api('DELETE', `${entitySetName}(${key(id)})/${property}`);
    },
    async associateRecord(entitySetName, id, navigationProperty, relatedEntitySetName, relatedId) {
      await api('POST', `${entitySetName}(${key(id)})/${navigationProperty}/$ref`, {
        '@odata.id': `${location.origin}/_api/${relatedEntitySetName}(${key(relatedId)})`,
      });
    },
    // The platform library names the related row in $id, for a collection-valued and a single-valued navigation alike
    // (dec17-portal r7-spare-config-ab-1797662242300 pages-client-associate-disassociate listed.a and listed.b).
    async disassociateRecord(entitySetName, id, navigationProperty, relatedEntitySetName, relatedId) {
      await api(
        'DELETE',
        `${entitySetName}(${key(id)})/${navigationProperty}/$ref?$id=${location.origin}/_api/${relatedEntitySetName}(${key(relatedId)})`,
      );
    },
    async getRecordCount(entitySetName) {
      return Number((await api('GET', `${entitySetName}/$count`)).data);
    },
    // File and image columns (Learn, client-api/dataverse) over the portal Web API's file-column routes
    // (webapi-handler.mjs fileColumnRequest). ponytail: one request per file, no 4-MB chunks.
    // The platform library PUTs the bytes with the name in the x-ms-file-name header (dec17-portal
    // r4-spare-config-ab-1797651643360 pages-client-file-columns:calls after.a and after.b), without the characters a header
    // cannot carry (above U+00FF): pqgap-ä€.txt went as pqgap-ä.txt (r7-spare-config-ab-1797662242300
    // pages-client-upload-sizes:non-ascii listed.a and listed.b).
    async uploadFileToColumn(entitySetName, id, columnName, file) {
      if (!(file instanceof Blob)) throw new TypeError('$pages.webAPI.uploadFileToColumn needs a File.');
      const name = Array.from(file.name || columnName)
        .filter((character) => character.codePointAt(0) <= 0xff)
        .join('');
      await binary('PUT', `${entitySetName}(${key(id)})/${columnName}`, {
        body: file,
        headers: { 'Content-Type': 'application/octet-stream', 'x-ms-file-name': name },
      });
    },
    async downloadFileFromColumn(entitySetName, id, columnName, options) {
      const size = options?.size === 'thumbnail' ? 'thumbnail' : 'full';
      return downloadFile(`${entitySetName}(${key(id)})/${columnName}/$value?size=${size}`);
    },
  };

  async function downloadFile(path) {
    const fileBytes = (response) =>
      response.arrayBuffer().catch((error) => {
        throw bodyFailure(error);
      });
    const read = (start, etag) =>
      binary('GET', path, {
        headers: { Range: `bytes=${start}-${start + FILE_CHUNK_SIZE - 1}`, ...(etag ? { 'If-Match': etag } : {}) },
      });
    const read0 = await binary('GET', path, { headers: { Range: `bytes=0-${FILE_CHUNK_SIZE - 1}` } }, [416]);
    // A stored zero-byte file cannot satisfy even the first range.
    const first = read0.status === 416 ? await binary('GET', path) : read0;
    const responseType = (response) => response.headers.get('mimetype') ?? response.headers.get('content-type') ?? '';
    const type = responseType(first);
    const firstBytes = await fileBytes(first);
    if (first.status !== 206) return new Blob([firstBytes], { type });

    const etag = first.headers.get('etag');
    const total = checkedFileRange(first, firstBytes, 0);
    if (!etag && firstBytes.byteLength < total) {
      // One whole response prevents a replacement from mixing two unvalidated byte ranges.
      const whole = await binary('GET', path);
      if (whole.status !== 200)
        throw ajaxError('The server did not return the whole file.', whole.status, null, undefined);
      return new Blob([await fileBytes(whole)], { type: responseType(whole) });
    }
    const parts = [firstBytes];
    let offset = firstBytes.byteLength;
    while (offset < total) {
      const response = await read(offset, etag);
      const bytes = await fileBytes(response);
      checkedFileRange(response, bytes, offset, total);
      parts.push(bytes);
      offset += bytes.byteLength;
    }
    return new Blob(parts, { type });
  }

  function checkedFileRange(response, bytes, offset, expectedTotal) {
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') ?? '');
    const [start, end, total] = (match?.slice(1) ?? []).map(Number);
    if (
      response.status !== 206 ||
      start !== offset ||
      !Number.isSafeInteger(total) ||
      (expectedTotal != null && total !== expectedTotal) ||
      end >= total ||
      !bytes.byteLength ||
      bytes.byteLength !== end - start + 1
    )
      throw ajaxError('The file response has an invalid byte range.', response.status, null, undefined);
    return total;
  }

  // A file read sends Accept and its Range only; an upload adds the write headers (pages-client-file-columns:calls).
  async function binary(method, path, init = {}, tolerated = []) {
    const headers = { ...WEB_API_ACCEPT, ...init.headers };
    if (method !== 'GET') Object.assign(headers, await writeHeaders());
    return webApiFetch(method, path, { ...init, headers }, tolerated);
  }
  async function writeHeaders() {
    return { 'x-requested-with': 'XMLHttpRequest', __RequestVerificationToken: await token() };
  }
  async function webApiFetch(method, path, init, tolerated = []) {
    let response;
    try {
      response = await fetch('/_api/' + path, { method, credentials: 'same-origin', ...init });
    } catch {
      throw ajaxError(`Network request to /_api/${path.split('?')[0]} failed.`, 0, null, undefined);
    }
    if (!response.ok && !tolerated.includes(response.status)) throw webApiFailure(response, await parse(response));
    return response;
  }
  function webApiFailure(response, data) {
    if (data?.error && typeof data.error === 'object' && !Array.isArray(data.error)) return { ...data.error };
    return ajaxError(
      `Request failed with status ${response.status}.`,
      response.status,
      data,
      response.headers.get('x-ms-request-id') ?? undefined,
    );
  }

  // ---- Lists (Learn, client-api/lists).
  const lists = new WeakMap();
  // The grid service sends a DateTime as its wire form, "/Date(ms)/" with an optional +hhmm or -hhmm offset.
  const WIRE_DATE = /^\/Date\((-?\d+)(?:[+-]\d{4})?\)\/$/;
  const wireDate = (value) => {
    const match = WIRE_DATE.exec(value);
    if (!match) return value;
    const date = new Date(Number(match[1]));
    return Number.isFinite(date.getTime()) ? date : null;
  };
  const rawValue = (attribute) => {
    const value = attribute?.Value;
    if (value == null) return null;
    if (Array.isArray(value)) return null;
    if (typeof value === 'object') return typeof value.Value === 'number' ? value.Value : null;
    if (typeof value === 'string') return wireDate(value);
    return value;
  };
  const styleOnto = (element, style) => {
    for (const [name, value] of Object.entries(style ?? {})) element.style[name] = value;
  };
  const classes = (value) =>
    String(value ?? '')
      .split(/\s+/)
      .filter(Boolean);
  function traditionalList(element) {
    return {
      id: element.id || element.closest('[id]')?.id || '',
      isModern: false,
      get rows() {
        return [];
      },
      get columns() {
        return [];
      },
      getVisible: () => !element.hidden && element.style.display !== 'none',
      setVisible: (visible) => {
        element.style.display = visible ? '' : 'none';
      },
      getHtmlElement: () => element,
      getColumn: () => undefined,
      on() {},
      off() {},
    };
  }
  function modernList(element) {
    // The list's configuration comes from GET /_services/portal/GetListViewConfiguration/<list>, its rows from the
    // configuration's data URL, as the hosted data_grid control reads them (platform.mjs renderModernList). Views,
    // search, metadata filter, sorting and actions reuse the classic grid engine: the same layouts (with the list's
    // action links) and grid, delete, download and modal form routes.
    let layouts = [],
      layout = { Columns: [] },
      pageSize = 10,
      website = '',
      dataUrl = '',
      formTemplateUrl = '',
      configured = null;
    const table = element.querySelector('table');
    const head = table.querySelector('thead tr');
    const body = table.querySelector('tbody');
    const sentinel = element.querySelector('[data-pp-modern-list-more]');
    const dialog = element.querySelector('[data-pp-modern-list-dialog]');
    const filterPanel = element.querySelector('[data-pp-modern-list-filter]');
    let definitions = [];
    const handlers = { loaded: new Set(), rowclick: new Set(), cellclick: new Set() };
    const rows = [],
      byElement = new WeakMap();
    let page = 0,
      more = true,
      loading = null,
      observer = null,
      generation = 0,
      search = '',
      // renderListFilter prefills the controls from this serialized query before the grid starts.
      metaFilter = filterPanel ? (new URLSearchParams(location.search).get('mf') ?? '') : '',
      sortExpression = layout.SortExpression ?? '',
      disabled = [];
    const headerCell = (name) => head.querySelector(`th[data-logical-name="${CSS.escape(name)}"]`);
    const text = (html) => {
      const template = document.createElement('template');
      template.innerHTML = String(html ?? '');
      return template.content.textContent.trim();
    };
    const configuration = () => layout.Configuration ?? {};
    const itemActions = () => {
      const links = [...(configuration().ItemActionLinks ?? [])];
      const details = configuration().DetailsActionLink;
      if (details?.Enabled && !links.some((link) => link.Type === 1)) links.unshift(details);
      return links.filter((link) => link.Enabled !== false && [1, 2, 4, 7].includes(link.Type));
    };
    const formUrl = (link, id) => {
      if (link.URL?.PathWithQueryString) {
        const target = portalNavigationUrl(link.URL.PathWithQueryString);
        if (!target) return null;
        const url = new URL(target);
        if (id) url.searchParams.set(link.QueryStringIdParameterName || 'id', id);
        return url.href;
      }
      if (!link.EntityForm?.Id || !formTemplateUrl) return null;
      const url = new URL(formTemplateUrl, location.href);
      url.searchParams.set('entityformid', link.EntityForm.Id);
      if (id) url.searchParams.set('id', id);
      return portalNavigationUrl(url.href);
    };
    // A form action opens its page (URL target) or the basic form in the list's dialog (modal form route); closing it reloads.
    const openForm = (link, id) => {
      const target = formUrl(link, id);
      if (!target) return;
      if (link.URL?.PathWithQueryString) {
        location.assign(target);
        return;
      }
      dialog.querySelector('iframe').src = target;
      dialog.showModal();
    };
    dialog?.querySelector('[data-pp-modern-list-close]').addEventListener('click', () => dialog.close());
    dialog?.addEventListener('close', () => {
      dialog.querySelector('iframe').src = 'about:blank';
      void restart();
    });
    const post = async (service, payload, headers = {}) =>
      fetch(`/_services/${service}/${website}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'x-requested-with': 'XMLHttpRequest',
          __RequestVerificationToken: await token(),
          ...headers,
        },
        body: JSON.stringify(payload),
      });
    const removeMessageBar = () => element.querySelector('.ms-MessageBar')?.remove();
    // The message bar of a Delete or a workflow. Its markup and texts are recorded; its place above the table is not.
    const messageBar = (modifier, message, live = {}) => {
      const bar = document.createElement('div');
      bar.className = `ms-MessageBar ${modifier}`;
      bar.setAttribute('role', 'region');
      const content = document.createElement('div');
      content.className = 'ms-MessageBar-text';
      for (const [name, value] of Object.entries(live)) content.setAttribute(name, value);
      content.textContent = message;
      bar.append(content);
      removeMessageBar();
      table.before(bar);
    };
    // Delete sends at once, without a confirmation. A refusal keeps the rows and does not show the server's message
    // (recorded 2026-12-24 for a signed-in contact, two runs).
    async function deleteRow(id) {
      messageBar('ms-MessageBar-singleline', 'Deleting record ...');
      let response;
      try {
        response = await post('entity-grid-delete', {
          EntityReference: { Id: id, LogicalName: configuration().EntityName ?? layout.EntityName },
        });
      } catch (error) {
        console.error(error);
      }
      // A visitor who is not signed in gets the refusal as 200 with the real status in this header. What the page shows
      // to that visitor is not recorded: the list shows its error view.
      if (response?.headers.get('x-responded-json')) {
        removeMessageBar();
        show('.view-error');
        return;
      }
      if (!response?.ok) {
        messageBar('ms-MessageBar--error', 'Record deletion failed', { role: 'alert', 'aria-live': 'assertive' });
        return;
      }
      messageBar('ms-MessageBar--success', 'Record deleted successfully');
      void restart();
    }
    // The dialog of a workflow (recorded 2026-12-24, two runs): its texts are fixed, and the visitor reads the tags of the
    // Confirmation. Resolves whether the visitor confirmed. The markup around the texts is local.
    const confirmWorkflow = (question) =>
      new Promise((resolve) => {
        const asked = document.createElement('dialog');
        asked.className = 'ms-Dialog-main';
        asked.setAttribute('aria-label', 'Workflow');
        const add = (tag, content, value) => {
          const child = document.createElement(tag);
          child.textContent = content;
          if (tag === 'button') {
            child.type = 'button';
            child.value = value;
          }
          asked.append(child);
          return child;
        };
        add('h2', 'Workflow');
        add('button', '×', '').setAttribute('aria-label', 'Close');
        add('p', question);
        add('button', 'Confirm', 'confirm').className = 'ms-Button--primary';
        add('button', 'Cancel', '');
        asked.addEventListener('click', ({ target }) => {
          if (target.localName === 'button') asked.close(target.value);
        });
        asked.addEventListener('close', () => {
          asked.remove();
          resolve(asked.returnValue === 'confirm');
        });
        element.append(asked);
        asked.showModal();
      });
    // A workflow runs for a reader too and shows its success (recorded 2026-12-24 for a signed-in contact, two runs each).
    // A refusal is not recorded: the list shows its error view.
    async function runWorkflow(link, id) {
      if (link.ShowModal === 1 && !(await confirmWorkflow(link.Confirmation))) return;
      let response;
      try {
        response = await post(
          'execute-workflow',
          {
            entity: { Id: id, LogicalName: configuration().EntityName ?? layout.EntityName },
            workflow: { Id: link.Workflow.Id, LogicalName: link.Workflow.LogicalName },
          },
          { accept: 'application/json, text/plain, */*', 'content-type': 'application/json' },
        );
      } catch (error) {
        console.error(error);
      }
      if (response?.status !== 204) {
        removeMessageBar();
        show('.view-error');
        return;
      }
      messageBar('ms-MessageBar--success', 'Workflow Initiated Successfully');
      void restart();
    }
    async function runAction(link, id) {
      if (link.Type === 4) await deleteRow(id);
      else if (link.Type === 7) await runWorkflow(link, id);
      else if (link.Type === 8) {
        const response = await post('download-as-csv', {
          base64SecureConfiguration: layout.Base64SecureConfiguration,
          columns: layout.Columns,
          viewName: layout.ViewName,
          sortExpression,
          search: search || null,
          filter: null,
          metaFilter: metaFilter || null,
        });
        const data = response.ok ? await response.json() : null;
        if (!data?.sessionKey) {
          show('.view-error');
          return;
        }
        location.assign(`/_services/download-as-csv/${website}?key=${encodeURIComponent(data.sessionKey)}`);
      } else openForm(link, id);
    }
    const actionControl = (link, id) => {
      const control = document.createElement('button');
      control.type = 'button';
      control.className = 'btn btn-default btn-sm';
      control.textContent = text(link.Label) || text(link.Tooltip);
      control.dataset.actionType = String(link.Type);
      control.addEventListener('click', (event) => {
        event.stopPropagation();
        void runAction(link, id);
      });
      return control;
    };
    function renderToolbar() {
      const host = element.querySelector('[data-pp-modern-list-actions]');
      if (!host) return;
      const links = [
        ...(configuration().ViewActionLinks ?? []),
        ...(configuration().InsertActionLink?.Enabled ? [configuration().InsertActionLink] : []),
      ];
      host.replaceChildren(
        ...links
          .filter((link) => [3, 8].includes(link.Type))
          .map((link) => {
            const control = actionControl(link, null);
            control.disabled = link.Enabled === false;
            return control;
          }),
      );
    }
    function renderHead() {
      definitions = (layout.Columns ?? []).filter((column) => column.Type === 0);
      head.replaceChildren(
        ...definitions.map((definition) => {
          const th = document.createElement('th');
          th.scope = 'col';
          th.dataset.logicalName = String(definition.LogicalName);
          if (definition.SortDisabled) {
            th.textContent = text(definition.Name) || definition.LogicalName;
            return th;
          }
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'btn btn-link';
          button.textContent = text(definition.Name) || definition.LogicalName;
          const [attribute, direction] = sortExpression.split(',')[0].trim().split(/\s+/);
          if (attribute === definition.LogicalName)
            th.setAttribute('aria-sort', /desc/i.test(direction ?? '') ? 'descending' : 'ascending');
          button.addEventListener('click', () => {
            const descending = th.getAttribute('aria-sort') === 'ascending';
            sortExpression = leadingSort(sortExpression, definition.LogicalName, descending);
            renderHead();
            void restart();
          });
          th.append(button);
          return th;
        }),
      );
      if (itemActions().length) {
        const th = document.createElement('th');
        th.scope = 'col';
        th.innerHTML = '<span class="sr-only visually-hidden">Actions</span>';
        head.append(th);
      }
    }
    const columnOf = (definition) => ({
      getLogicalName: () => definition.LogicalName,
      getDisplayName: () => definition.Name,
      setHeader: (text) => {
        const cell = headerCell(definition.LogicalName);
        const target = cell?.querySelector('button') ?? cell;
        if (target) target.textContent = String(text);
      },
      setVisible: (visible) => {
        for (const cell of element.querySelectorAll(`[data-logical-name="${CSS.escape(definition.LogicalName)}"]`))
          cell.style.display = visible ? '' : 'none';
      },
      setTooltip: (tooltip) => {
        const cell = headerCell(definition.LogicalName);
        if (cell) {
          cell.title = String(tooltip);
          cell.setAttribute('aria-label', String(tooltip));
        }
      },
    });
    let columns = [];
    const show = (selector) => {
      for (const message of element.querySelectorAll('.message')) message.hidden = !message.matches(selector);
    };
    function rowOf(record) {
      const tr = document.createElement('tr');
      tr.dataset.id = String(record.Id);
      const attribute = (name) => (record.Attributes ?? []).find((item) => item.Name === name);
      for (const definition of definitions) {
        const td = document.createElement('td');
        td.dataset.logicalName = String(definition.LogicalName);
        td.dataset.th = String(definition.Name);
        td.textContent = attribute(definition.LogicalName)?.DisplayValue ?? '';
        if (headerCell(definition.LogicalName)?.style.display === 'none') td.style.display = 'none';
        tr.append(td);
      }
      const links = itemActions();
      if (links.length) {
        const td = document.createElement('td');
        td.className = 'pp-modern-list-row-actions';
        // The grid service names the actions whose filter criteria exclude this row (DisabledItemActionLinks).
        for (const link of links) {
          const control = actionControl(link, record.Id);
          control.disabled = disabled.some(
            (item) => item.EntityId === record.Id && item.LinkUniqueId === link.FilterCriteriaId,
          );
          td.append(control);
        }
        tr.append(td);
      }
      const privileges =
        'CanRead' in record
          ? {
              canRead: record.CanRead,
              canWrite: record.CanWrite,
              canDelete: record.CanDelete,
              canAppend: record.CanAppend,
              canAppendTo: record.CanAppendTo,
            }
          : undefined;
      const row = {
        getId: () => record.Id,
        getValue: (name) => rawValue(attribute(name)),
        getDisplayValue: (name) => attribute(name)?.DisplayValue ?? '',
        getPrivileges: () => privileges && { ...privileges },
        getState: () =>
          'StateCode' in record ? { stateCode: record.StateCode, statusCode: record.StatusCode } : undefined,
        setStyle: (style) => styleOnto(tr, style),
        setClassName: (value) => {
          tr.className = classes(value).join(' ');
        },
        addClassName: (value) => tr.classList.add(...classes(value)),
        removeClassName: (value) => tr.classList.remove(...classes(value)),
        setVisible: (visible) => {
          tr.hidden = !visible;
        },
        getCell: (name) => {
          const td = tr.querySelector(`td[data-logical-name="${CSS.escape(name)}"]`);
          return {
            setDisplayText: (text) => {
              if (td) td.textContent = String(text);
            },
            setStyle: (style) => {
              if (td) styleOnto(td, style);
            },
          };
        },
      };
      byElement.set(tr, row);
      return { tr, row };
    }
    // A handler error belongs to the page: it is reported as uncaught and does not stop the list or the other handlers.
    const emit = (event, payload) => {
      // The list is copied first: a handler may add or remove handlers while the event is emitted.
      const current = [...handlers[event]];
      for (const handler of current) {
        try {
          handler(payload);
        } catch (error) {
          queueMicrotask(() => {
            throw error;
          });
        }
      }
    };
    async function load() {
      if (loading || !more) return loading;
      element.setAttribute('aria-busy', 'true');
      const current = generation;
      loading = (async () => {
        // The first page waits for the list's configuration.
        // A failed configuration is not kept: the next restart (search, view, sort) asks again.
        configured ??= configure().then(
          (ok) => {
            if (!ok) configured = null;
            return ok;
          },
          (error) => {
            configured = null;
            throw error;
          },
        );
        if (!(await configured) || current !== generation) return;
        const response = await fetch(dataUrl, {
          method: 'POST',
          credentials: 'same-origin',
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'x-requested-with': 'XMLHttpRequest',
            __RequestVerificationToken: await token(),
          },
          // The hosted modern list's request body: one secured query, continued page by page (captured,
          // paqvilo-developer hosted-f2 summary-F2 LIST-01d).
          body: JSON.stringify({
            base64SecureConfiguration: layout.Base64SecureConfiguration,
            sortExpression,
            search,
            page: page + 1,
            pageSize,
            filter: null,
            metaFilter,
            timezoneOffset: new Date().getTimezoneOffset(),
            customParameters: [],
            odataFilterQuery: '',
            nlSearchFilter: '',
          }),
        });
        // A view, search, filter or sort change restarted the list while this page was in flight: drop it.
        if (current !== generation) return;
        if (response.status === 403) {
          more = false;
          show('.view-access-denied');
          return;
        }
        if (!response.ok) {
          more = false;
          show('.view-error');
          return;
        }
        const data = await response.json();
        if (current !== generation) return;
        // The grid service answers a denied read as 200 { AccessDenied: true } (native-services.mjs sendAccessDenied).
        if (data.AccessDenied) {
          more = false;
          show('.view-access-denied');
          return;
        }
        page += 1;
        more = Boolean(data.MoreRecords);
        disabled = [...disabled, ...(data.DisabledItemActionLinks ?? [])];
        for (const record of data.Records ?? []) {
          const { tr, row } = rowOf(record);
          body.append(tr);
          rows.push(row);
        }
        show(rows.length ? '.none' : '.view-empty');
        if (sentinel) sentinel.hidden = !more;
        emit('loaded', { rows: [...rows] });
      })()
        .catch((error) => {
          console.error(error);
          if (current === generation) {
            more = false;
            show('.view-error');
          }
        })
        .finally(() => {
          if (current !== generation) return;
          loading = null;
          element.removeAttribute('aria-busy');
          // Re-observing reports the sentinel again, so a page that still shows it continues.
          if (more && observer && sentinel) {
            observer.unobserve(sentinel);
            observer.observe(sentinel);
          }
        });
      return loading;
    }
    // A view, search, filter or sort change starts the secured query again from its first page.
    function restart() {
      generation += 1;
      page = 0;
      more = true;
      loading = null;
      disabled = [];
      rows.length = 0;
      body.replaceChildren();
      element.removeAttribute('aria-busy');
      return load();
    }
    // The configuration names the views, the default one, the data URL and the modal form route.
    async function configure() {
      const list = encodeURIComponent(element.getAttribute('data-list-id') ?? ''); // NOSONAR: actual attributes exclude inherited dataset values
      const response = await fetch(`/_services/portal/GetListViewConfiguration/${list}`, {
        credentials: 'same-origin',
        headers: { 'x-requested-with': 'XMLHttpRequest' },
      });
      const answer = response.json();
      const data = await (response.ok ? answer : answer.catch(() => null));
      // A visitor who may not read the table gets 500 with this text (recorded 2026-12-24, two runs).
      if (response.status === 500 && data?.message === "You don't have the appropriate permissions.") {
        more = false;
        show('.view-access-denied');
        return false;
      }
      // The data URL receives the anti-forgery token: only a grid service of this portal is used.
      const service = portalRoute(data?.getDataUrl, '/_services/');
      if (!response.ok || !Array.isArray(data?.layouts) || !data.layouts.length || !service) {
        more = false;
        show('.view-error');
        return false;
      }
      layouts = data.layouts;
      layout = layouts.find((item) => item.Id === data.defaultViewId) ?? layouts[0];
      pageSize = Number(layout.Configuration?.PageSize) || 10;
      dataUrl = service;
      // A form action opens only the portal's modal form route; another URL opens nothing.
      formTemplateUrl = portalRoute(data.modalFormTemplateUrl, '/_portal/modal-form-template-path/') ?? '';
      website = encodeURIComponent(dataUrl.split('/').pop() ?? '');
      sortExpression = layout.SortExpression ?? '';
      const picker = element.querySelector('[data-pp-modern-list-view]');
      if (picker && layouts.length > 1) {
        picker.replaceChildren(
          ...layouts.map((item) => {
            const option = document.createElement('option');
            option.value = String(item.Id);
            option.textContent = String(item.Configuration?.ViewDisplayName || item.ViewName || item.Id);
            option.selected = item === layout;
            return option;
          }),
        );
        picker.hidden = false;
      }
      renderHead();
      renderToolbar();
      columns = definitions.map(columnOf);
      return true;
    }
    element.querySelector('[data-pp-modern-list-view]')?.addEventListener('change', (event) => {
      layout = layouts.find((item) => item.Id === event.target.value) ?? layout;
      sortExpression = layout.SortExpression ?? '';
      renderHead();
      renderToolbar();
      columns = definitions.map(columnOf);
      void restart();
    });
    const searchBox = element.querySelector('[data-pp-modern-list-search]');
    searchBox?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        search = searchBox.value.trim();
        void restart();
      }
    });
    searchBox?.addEventListener('search', () => {
      search = searchBox.value.trim();
      void restart();
    });
    // The metadata filter panel is the classic one (renderListFilter); its inputs serialize as the grid's metaFilter query.
    filterPanel?.querySelector('.btn-entitylist-filter-submit')?.addEventListener('click', (event) => {
      event.preventDefault();
      const query = new URLSearchParams();
      for (const input of filterPanel.querySelectorAll('input[name], select[name]')) {
        if (input.type === 'checkbox' || input.type === 'radio') {
          if (input.checked) query.append(input.name, input.value);
        } else {
          // A date range shares one name. Keep the empty lower bound so the upper date stays second.
          const value = input.value.trim();
          if (value || input.hasAttribute('dp-id')) query.append(input.name, value);
        }
      }
      metaFilter = query.toString();
      void restart();
    });
    body.addEventListener('click', (event) => {
      const tr = event.target.closest('tr');
      const row = tr && byElement.get(tr);
      if (!row) return;
      const td = event.target.closest('td');
      if (handlers.cellclick.size && td)
        emit('cellclick', { row, columnName: td.getAttribute('data-logical-name') ?? null, event }); // NOSONAR: actual attributes exclude inherited dataset values
      else emit('rowclick', { row, event });
    });
    const list = {
      id: element.id,
      isModern: true,
      get rows() {
        return [...rows];
      },
      get columns() {
        return [...columns];
      },
      getVisible: () => !element.hidden && element.style.display !== 'none',
      setVisible: (visible) => {
        element.style.display = visible ? '' : 'none';
      },
      getHtmlElement: () => element,
      getColumn: (name) => columns.find((column) => column.getLogicalName() === name),
      on: (event, handler) => {
        if (handlers[event] && typeof handler === 'function') handlers[event].add(handler);
      },
      off: (event, handler) => {
        handlers[event]?.delete(handler);
      },
    };
    renderHead();
    renderToolbar();
    columns = definitions.map(columnOf);
    Object.defineProperty(list, '__start', {
      value() {
        if (sentinel && typeof IntersectionObserver === 'function') {
          observer = new IntersectionObserver((entries) => {
            if (entries.some((entry) => entry.isIntersecting)) void load();
          });
          observer.observe(sentinel);
        }
        return load();
      },
    });
    Object.defineProperty(list, '__loadMore', { value: load });
    return list;
  }
  const listFor = (element) => {
    if (!lists.has(element))
      lists.set(element, element.hasAttribute('data-pp-modern-list') ? modernList(element) : traditionalList(element)); // NOSONAR: actual attributes exclude inherited dataset values
    return lists.get(element);
  };
  const LIST_SELECTOR = '[data-pp-modern-list], .entity-grid.entitylist';
  const pageLists = () => [...document.querySelectorAll(LIST_SELECTOR)].map(listFor);

  // ---- Forms, tabs, sections and controls over the rendered basic and multistep forms (Learn, client-api/forms-tabs-sections,
  // control-methods, controls): the panels .crmEntityFormView[data-form-name] (platform.mjs), their wrapper
  // (EntityFormControl_*/WebFormControl_*, the form id), tabs div.tab, sections table.section and the cells
  // .control[data-logical-name]. Required state and validators are ASP.NET validators in Page_Validators, so they run on
  // submit and report in the form's validation summary (webforms-compat.js). Learn documents no form events.
  // Guessed native behaviour: the getType names other than MultiSelectPicklist; Boolean values are the option labels.
  const escapeHtml = (value) =>
    String(value ?? '').replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
    );
  const shown = (element) => Boolean(element) && element.style.display !== 'none' && !element.hidden;
  const show = (element, visible) => {
    if (element) element.style.display = visible ? '' : 'none';
  };
  const fire = (element) => element.dispatchEvent(new Event('change', { bubbles: true }));
  const byId = (root, id) => root.querySelector(`[id="${CSS.escape(id)}"]`);
  const requiredBy = new WeakMap();
  function pageValidator(form, holder, controlId, message, valid) {
    const span = document.createElement('span');
    span.style.display = 'none';
    Object.assign(span, {
      controltovalidate: controlId,
      errormessage: escapeHtml(message),
      display: 'None',
      isvalid: true,
      evaluationfunction: () => {
        try {
          return valid() === true;
        } catch (error) {
          console.error(error);
          return false;
        }
      },
    });
    const group = form.querySelector('[id^="ValidationSummary"]')?.validationGroup;
    if (typeof group === 'string') span.validationGroup = group;
    (holder.querySelector('.validators') ?? holder).append(span);
    globalThis.Page_Validators = [...(globalThis.Page_Validators ?? []), span];
    return span;
  }
  const dropValidator = (span) => {
    span?.remove();
    globalThis.Page_Validators = (globalThis.Page_Validators ?? []).filter((item) => item !== span);
  };
  const empty = (value) => value == null || value === '' || (Array.isArray(value) && !value.length);
  const isLookupElement = (cell, id, element, has) =>
    byId(cell, `${id}_name`)?.classList.contains('lookup') || (element.tagName === 'SELECT' && has('lookup'));
  const isBooleanElement = (element, has) =>
    has('boolean-radio') || (element.tagName === 'SELECT' && /boolean/.test(element.className));
  const isIntegerSelect = (element, has) => element.tagName === 'SELECT' && has('integer');
  function typeOf(cell, element, id) {
    // The rich text editor's stored HTML (platform.mjs richTextInput: a hidden JSON-encoded value beside the editor).
    if (cell.querySelector('input[data-sim-richtext-value]')) return 'RichText';
    const pcf = cell.querySelector('[pcf-controlcontext]');
    if (pcf)
      return /MultiSelectPicklist/.test(pcf.getAttribute('pcf-controlcontext')) ? 'MultiSelectPicklist' : undefined;
    if (cell.querySelector('.file-control-container')) return 'File';
    if (cell.querySelector('input[type="file"][accept^="image"]')) return 'Image';
    if (!element) return undefined;
    const has = (name) => element.classList.contains(name);
    switch (true) {
      case isLookupElement(cell, id, element, has):
        return 'Lookup';
      case isBooleanElement(element, has):
        return 'Boolean';
      case element.type === 'checkbox':
        return 'MultipleChoice';
      case has('picklist'):
        return 'Picklist';
      case has('state'):
        return 'Status';
      case has('status'):
        return 'StatusReason';
      case isIntegerSelect(element, has):
        return 'FormattedInteger';
      case has('addressCompositeControl'):
        return 'AddressComposite';
      case has('fullNameCompositeControl'):
        return 'FullName';
      case element.tagName === 'TEXTAREA':
        return 'Memo';
      case has('datetime'):
        return 'DateTime';
      case element.type === 'email':
        return 'EmailString';
      case has('tickersymbol'):
        return 'TickerSymbolString';
      case element.type === 'url':
        return 'UrlString';
    }
    for (const [name, type] of [
      ['integer', 'Integer'],
      ['decimal', 'Decimal'],
      ['double', 'Double'],
      ['money', 'Money'],
    ])
      if (has(name)) return type;
    return element.tagName === 'INPUT' && element.type === 'text' ? 'String' : undefined;
  }
  // A form field whose column a code component hosts (the field host markup, lib/pcf-field-host.mjs): not the
  // platform's own PCF controls (MscrmControls.*).
  const isFieldComponentCell = (cell) => {
    const config = cell.querySelector('[id^="PcfControl_"] [pcf-controlcontext]');
    if (!config) return false;
    try {
      const context = JSON.parse(config.getAttribute('pcf-controlcontext'));
      return (
        Boolean(context.PcfControlHiddenValueId) && !String(context.ControlName ?? '').startsWith('MscrmControls.')
      );
    } catch {
      return false;
    }
  };
  const ADDRESS = {
    line1: 'line1',
    line2: 'line2',
    line3: 'line3',
    city: 'city',
    state: 'stateorprovince',
    postalCode: 'postalcode',
    country: 'country',
  };
  const radioLabel = (radio) => {
    const label = radio.parentElement.querySelector(`label[for="${CSS.escape(radio.id)}"]`);
    const copy = label?.cloneNode(true);
    copy?.querySelector('.sr-only, .visually-hidden')?.remove();
    return copy?.textContent.trim() ?? radio.value;
  };
  // One control object per rendered cell, so validators added through one lookup are removed or replaced through a
  // fresh lookup (Learn control-methods: addValidator/removeValidator/clearValidators act on "this control instance").
  const controlsByCell = new WeakMap();
  function controlOf(cell, form) {
    if (!controlsByCell.has(cell)) controlsByCell.set(cell, createControl(cell, form));
    return controlsByCell.get(cell);
  }
  // Learn controls "Full name": getValue/setValue use { firstName, middleName, lastName }. The parts are the composite's
  // own part boxes when the form renders them (<id><part> or <id>_<part>), else the form's firstname/middlename/lastname
  // cells, which carry the parts on submit. The native composite part box ids are not known.
  const NAME_PARTS = { firstName: 'firstname', middleName: 'middlename', lastName: 'lastname' };
  const ownDatasetValue = (element, name) => (Object.hasOwn(element.dataset, name) ? element.dataset[name] : undefined);
  function configureReadOnlyProperties({ control, type, element, readOnly }) {
    if (!['Money', 'Picklist', 'Lookup'].includes(type))
      Object.defineProperty(control, 'isReadOnly', {
        get: type === 'AddressComposite' ? () => ownDatasetValue(element, 'editable') === 'False' : readOnly,
        enumerable: true,
      });
    if (type === 'Money') Object.defineProperty(control, 'readOnly', { get: readOnly, enumerable: true });
    if (type === 'Lookup') Object.defineProperty(control, 'isReadonly', { get: readOnly, enumerable: true });
    if (type === 'DateTime')
      Object.defineProperties(control, {
        isDisabled: { get: () => Boolean(element.disabled || element.readOnly), enumerable: true },
        dataType: { value: element.getAttribute('data-type') ?? null, enumerable: true }, // NOSONAR: actual attributes exclude inherited dataset values
      });
  }
  function configureControlProperties({ control, type, element, readOnly, modal, setValue, maxFileSize, setFile }) {
    configureReadOnlyProperties({ control, type, element, readOnly });
    if (type === 'Lookup')
      Object.assign(
        control,
        modal
          ? {
              isModal: true,
              clearValue: () => {
                setValue({ id: '', name: '', entityType: '' });
              },
            }
          : { isDropdown: true },
      );
    if (type === 'Picklist') {
      if (element.tagName === 'SELECT') control.subType = 'Dropdown';
      else if (element.classList.contains('vertical')) control.subType = 'VerticalRadioButton';
      else control.subType = 'HorizontalRadioButton';
    }
    if (type === 'File' || type === 'Image')
      Object.assign(control, { maxFileSizeInByte: maxFileSize(), removeFile: () => setFile(new DataTransfer().files) });
    return control;
  }
  function createControl(cell, form) {
    const name = cell.getAttribute('data-logical-name') ?? null; // NOSONAR: actual attributes exclude inherited dataset values
    const holder = cell.closest('td.cell, .form-group') ?? cell;
    const info = holder.querySelector('.info');
    const id = info?.querySelector('label[id$="_label"]')?.id.replace(/_label$/, '') || name;
    const inputScope = cell.querySelector('[data-pcf-native-input]') ?? cell;
    const element = byId(inputScope, id) ?? inputScope.querySelector('input:not([type="hidden"]), select, textarea');
    const type = typeOf(inputScope, element, id);
    const member = (method) => `Control.${method}`;
    const fileInput = cell.querySelector('input[type="file"]');
    const modal = type === 'Lookup' && element?.tagName !== 'SELECT';
    const isReadOnly = (box) =>
      Boolean(box && (box.disabled || box.readOnly || box.classList.contains('readonly') || box.closest('[readonly]')));
    const readOnly = () =>
      type === 'AddressComposite' && ownDatasetValue(element, 'editable') !== undefined
        ? ownDatasetValue(element, 'editable') === 'False'
        : isReadOnly(element);
    const maxFileSize = () =>
      Number(
        /(?:fileLoad\(this, '[^']*'|imageLoad\(this, '[^']*'), '(\d+)'/.exec(
          fileInput?.getAttribute('onchange') ?? '',
        )?.[1] ?? 0,
      );
    const setFile = (files) => {
      fileInput.files = files;
      fire(fileInput);
    };
    const namePart = (part) =>
      byId(cell, `${id}${part}`) ??
      byId(cell, `${id}_${part}`) ??
      form.querySelector(`.control[data-logical-name="${part}"] input:not([type="hidden"])`);
    const nameParts = () => {
      const boxes = Object.fromEntries(Object.entries(NAME_PARTS).map(([key, part]) => [key, namePart(part)]));
      if (!Object.values(boxes).some(Boolean))
        throw new Error(`The ${name} control has no first, middle or last name boxes on this form.`);
      return boxes;
    };
    // The rich text editor instance (platform.mjs: CKEditor or the local compatibility editor, both named <id>_editor).
    const richEditor = () => globalThis.CKEDITOR?.instances?.[`${id}_editor`];
    const getLookup = () => {
      if (!modal)
        return element.value ? { id: element.value, name: element.selectedOptions[0]?.textContent ?? '' } : undefined;
      return element.value
        ? {
            id: element.value,
            name: byId(cell, `${id}_name`)?.value ?? '',
            entityType: byId(cell, `${id}_entityname`)?.value ?? '',
          }
        : undefined;
    };
    const getBoolean = () => {
      if (element.tagName === 'SELECT') return element.selectedOptions[0]?.textContent ?? '';
      const checked = element.querySelector('input:checked');
      return checked ? radioLabel(checked) : '';
    };
    const getMultiSelect = () => {
      const hidden = byId(cell, id);
      try {
        return hidden?.value ? JSON.parse(hidden.value).map((item) => Number(item?.Value ?? item)) : [];
      } catch {
        return [];
      }
    };
    const getRichText = () => {
      // The editor's current HTML, else the stored value (JSON-encoded HTML in the hidden input).
      const editor = richEditor();
      if (typeof editor?.getData === 'function') return editor.getData();
      try {
        return element.value ? String(JSON.parse(element.value) ?? '') : '';
      } catch {
        return element.value;
      }
    };
    // A code component field is a generic control on the live host: getValue and setValue throw "Method not
    // implemented.", it is visible and not disabled, and setDisabled changes nothing the component sees (captured).
    const pcfField = isFieldComponentCell(cell);
    const notImplemented = () => {
      throw new Error('Method not implemented.');
    };
    const getValue = () => {
      if (pcfField) return notImplemented();
      switch (type) {
        case 'Lookup':
          return getLookup();
        case 'Boolean':
          return getBoolean();
        case 'MultipleChoice':
          return element.checked;
        case 'Picklist':
          return element.tagName === 'SELECT' ? element.value : (element.querySelector('input:checked')?.value ?? '');
        case 'MultiSelectPicklist':
          return getMultiSelect();
        case 'Status':
        case 'StatusReason':
          return element.textContent.trim();
        case 'File':
        case 'Image':
          return fileInput?.files?.[0] ?? null;
        case 'AddressComposite':
          return Object.fromEntries(
            Object.entries(ADDRESS).map(([key, part]) => [key, byId(cell, `${id}_${part}`)?.value ?? '']),
          );
        case 'FullName':
          return Object.fromEntries(Object.entries(nameParts()).map(([key, box]) => [key, box?.value ?? '']));
        case 'RichText':
          return getRichText();
        case undefined:
          return unsupported(member('getValue'))();
        default:
          return element.value;
      }
    };
    const setFullName = (value) => {
      if (!value || typeof value !== 'object')
        throw new Error(`${name} needs an object with firstName, middleName and lastName.`);
      const boxes = nameParts(),
        given = Object.keys(NAME_PARTS).filter((key) => key in value);
      const missing = given.find((key) => !boxes[key] && value[key] != null && value[key] !== '');
      if (missing) throw new Error(`The ${name} control has no ${NAME_PARTS[missing]} box on this form.`);
      for (const key of given)
        if (boxes[key]) {
          boxes[key].value = String(value[key] ?? '');
          fire(boxes[key]);
        }
      const template = element.getAttribute('data-content-template') ?? '{firstname} {lastname}'; // NOSONAR: actual attributes exclude inherited dataset values
      element.value = replaceNamePlaceholders(
        template,
        (key) =>
          namePart(Object.values(NAME_PARTS).find((part) => key.toLowerCase().endsWith(part)) ?? '')?.value ?? '',
      )
        .replace(/\s+/g, ' ')
        .trim();
      fire(element);
    };
    const setRichText = (value) => {
      const html = String(value ?? '');
      const editor = richEditor();
      if (typeof editor?.setData === 'function') {
        // The editor keeps the stored value for its own text (richtext-client.mjs setData).
        const same = editor.getData?.() === html;
        editor.setData(html);
        if (same) return fire(element);
      } else {
        const area = byId(cell, `${id}_editor`);
        if (area) area.value = html;
      }
      // Assumed: a captured managed rich text control (data-sim-managed-control) reads the hidden value on save; its
      // own view is Microsoft's PCF proxy and is not refreshed here.
      const encoded = JSON.stringify(html);
      element.value = encoded;
      element.setAttribute('value', encoded);
      fire(element);
    };
    const setLookup = (value) => {
      if (!modal) {
        element.value = String(value ?? '');
        if (element.value !== String(value ?? '')) throw new Error(`${value} is not an option of ${name}.`);
        fire(element);
        return;
      }
      element.value = value?.id ?? '';
      for (const [suffix, part] of [
        ['_name', value?.name],
        ['_entityname', value?.entityType],
      ]) {
        const box = byId(cell, id + suffix);
        if (box) box.value = part ?? '';
      }
      fire(element);
    };
    const setBoolean = (value) => {
      if (element.tagName === 'SELECT') {
        const option = [...element.options].find(
          (item) => item.value === String(value) || item.textContent.trim() === String(value),
        );
        if (!option) throw new Error(`${value} is not an option of ${name}.`);
        element.value = option.value;
        fire(element);
        return;
      }
      const radio = [...element.querySelectorAll('input[type="radio"]')].find(
        (item) => item.value === String(value) || radioLabel(item) === String(value),
      );
      if (!radio) throw new Error(`${value} is not an option of ${name}.`);
      radio.checked = true;
      fire(radio);
    };
    const setPicklist = (value) => {
      if (element.tagName === 'SELECT') {
        element.value = String(value);
        if (element.value !== String(value)) throw new Error(`${value} is not an option of ${name}.`);
        fire(element);
        return;
      }
      const radio = element.querySelector(`input[value="${CSS.escape(String(value))}"]`);
      if (!radio) throw new Error(`${value} is not an option of ${name}.`);
      radio.checked = true;
      fire(radio);
    };
    const setMultiSelect = (value) => {
      const context = JSON.parse(cell.querySelector('[pcf-controlcontext]').getAttribute('pcf-controlcontext'));
      const options = context.ControlProperties?.value_Options ?? [];
      const values = Array.isArray(value) ? value.map(Number) : [];
      const missing = values.find((item) => !options.some((option) => Number(option.Value) === item));
      if (!Array.isArray(value) || missing !== undefined)
        throw new Error(`${missing ?? value} is not an option of ${name}.`);
      const hidden = byId(cell, id);
      hidden.value = values.length
        ? JSON.stringify(options.filter((option) => values.includes(Number(option.Value))))
        : '';
      // The local multiselect host (multiselect-compat.js) renders an empty view from the hidden value.
      byId(cell, context.UniqueId)?.replaceChildren();
      globalThis.__ppMultiSelectHost?.mount?.();
      fire(hidden);
    };
    const setFileValue = (value) => {
      if (!(value instanceof File) || !value.size) throw new Error(`${name} needs a file that is not empty.`);
      if (maxFileSize() && value.size > maxFileSize()) throw new Error(`The file exceeds ${maxFileSize()} bytes.`);
      if (type === 'Image' && !value.type.startsWith('image/')) throw new Error(`${name} needs an image file.`);
      const transfer = new DataTransfer();
      transfer.items.add(value);
      setFile(transfer.files);
    };
    const setAddress = (value) => {
      for (const [key, part] of Object.entries(ADDRESS)) {
        const box = byId(cell, `${id}_${part}`);
        if (box && value && key in value) {
          box.value = String(value[key] ?? '');
          fire(box);
        }
      }
    };
    const setOtherValue = (value) => {
      const text = String(value ?? '');
      if ((type === 'String' || type === 'Memo') && element.maxLength > 0 && text.length > element.maxLength)
        throw new Error(`The value exceeds the maximum length ${element.maxLength} of ${name}.`);
      // Assumed: a date picker built over the bound box (date-controls.mjs) shows the new value after its change event.
      element.value = text;
      fire(element);
    };
    const setValue = (value) => {
      if (pcfField) return notImplemented();
      if (type === 'Status' || type === 'StatusReason') throw new Error(`The ${name} control is read-only.`);
      if (type === undefined) return unsupported(member('setValue'))();
      // Guess: a read-only control refuses setValue (Learn documents isReadOnly, not the setValue outcome).
      // The full name composite box shows the computed fullname column (platform.mjs renders it read-only); the control
      // writes its parts, so it is read-only only when every part box is.
      if (type === 'FullName' ? Object.values(nameParts()).filter(Boolean).every(isReadOnly) : readOnly())
        throw new Error(`The ${name} control is read-only.`);
      switch (type) {
        case 'FullName':
          return setFullName(value);
        case 'RichText':
          return setRichText(value);
        case 'Lookup':
          return setLookup(value);
        case 'Boolean':
          return setBoolean(value);
        case 'MultipleChoice':
          element.checked = Boolean(value);
          fire(element);
          return;
        case 'Picklist':
          return setPicklist(value);
        case 'MultiSelectPicklist':
          return setMultiSelect(value);
        case 'File':
        case 'Image':
          return setFileValue(value);
        case 'AddressComposite':
          return setAddress(value);
        default: {
          return setOtherValue(value);
        }
      }
    };
    const custom = new Map();
    const label = () => info?.querySelector('label')?.textContent.trim() || name;
    const control = {
      getDisabled: () => (pcfField ? false : Boolean(element?.disabled)),
      getRequired: () => Boolean(info?.classList.contains('required') || requiredBy.has(cell)),
      getVisible: () => shown(holder),
      getName: () =>
        type === 'Memo'
          ? (element.getAttribute('aria-label') ?? '')
          : [...holder.querySelectorAll('.field-label')].map((node) => node.textContent).join(''),
      // Learn's control type list has no rich text type, so the rich text control answers undefined (a guess).
      getType: () => (type === 'RichText' ? undefined : type),
      getLogicalName: () => name,
      getValue,
      setValue,
      setDisabled: (disabled) => {
        if (pcfField) return;
        for (const item of cell.querySelectorAll('input, select, textarea, button')) {
          item.disabled = Boolean(disabled);
          item.toggleAttribute('aria-disabled', Boolean(disabled));
        }
      },
      setVisible: (visible) => show(holder, visible),
      // A column required on the server stays required (Learn); otherwise a required validator runs on submit.
      setRequired: (isRequired, errorMessage) => {
        dropValidator(requiredBy.get(cell));
        requiredBy.delete(cell);
        const server = Boolean(document.getElementById(`RequiredFieldValidator${id}`));
        if (isRequired && !server)
          requiredBy.set(
            cell,
            pageValidator(
              form,
              holder,
              id,
              errorMessage || `${label()} is a required field.`,
              () => !empty(getValue()),
            ),
          );
        info?.classList.toggle('required', Boolean(isRequired) || server);
      },
      addValidator: (validatorId, evaluationFn, errorMessage) => {
        dropValidator(custom.get(validatorId));
        custom.set(
          validatorId,
          pageValidator(form, holder, id, errorMessage, () => evaluationFn(getValue())),
        );
      },
      removeValidator: (validatorId) => {
        dropValidator(custom.get(validatorId));
        custom.delete(validatorId);
      },
      clearValidators: () => {
        for (const span of custom.values()) dropValidator(span);
        custom.clear();
      },
    };
    return configureControlProperties({ control, type, element, readOnly, modal, setValue, maxFileSize, setFile });
  }
  const visibleArea = (element, title) => ({
    getVisible: () => shown(element),
    setVisible: (visible) => {
      show(element, visible);
      show(title, visible);
    },
  });
  function formOf(wrapper) {
    // A wrapper without a form panel (a record-not-found or success message) is still a form, with no controls.
    const panel = wrapper.querySelector('.crmEntityFormView') ?? wrapper;
    let config;
    try {
      config = JSON.parse(wrapper.querySelector('script[data-paqvilo-mirage-form-config]')?.textContent || '{}');
    } catch {
      config = {};
    }
    const controlsIn = (root) =>
      [...root.querySelectorAll('.control[data-logical-name]')].map((cell) => controlOf(cell, panel));
    const sectionOf = (table) => ({
      get controls() {
        return controlsIn(table);
      },
      getName: () =>
        table.getAttribute('data-name') ?? table.closest('fieldset')?.querySelector('legend')?.textContent.trim() ?? '', // NOSONAR: actual attributes exclude inherited dataset values
      ...visibleArea(table.closest('fieldset') ?? table),
    });
    const tabOf = (tab) => {
      const title = tab.previousElementSibling?.classList.contains('tab-title') ? tab.previousElementSibling : null;
      return {
        get sections() {
          return [...tab.querySelectorAll('table.section')].map(sectionOf);
        },
        getName: () => tab.getAttribute('data-name') ?? title?.textContent.trim() ?? '', // NOSONAR: actual attributes exclude inherited dataset values
        ...visibleArea(tab, title),
      };
    };
    const multiStep = config.kind === 'webform' || wrapper.id.startsWith('WebFormControl');
    const button = (buttonId) => wrapper.querySelector(`#${buttonId}`);
    const jq = (element) =>
      typeof globalThis.jQuery === 'function' ? globalThis.jQuery(element ?? []) : (element ?? {});
    const form = {
      id: wrapper.id.replace(/^(?:EntityFormControl|WebFormControl)_/, ''),
      name: panel.getAttribute('data-form-name') || undefined, // NOSONAR: actual attributes exclude inherited dataset values
      get controls() {
        return controlsIn(panel);
      },
      get tabs() {
        return [...panel.querySelectorAll('div.tab')].map(tabOf);
      },
      isMultiStep: multiStep,
      getVisible: () => shown(wrapper),
      setVisible: (visible) => show(wrapper, visible),
      getHtmlElement: () => wrapper,
      getControlByLogicalName: (logicalName) => {
        const cell = panel.querySelector(`.control[data-logical-name="${CSS.escape(String(logicalName))}"]`);
        return cell ? controlOf(cell, panel) : undefined;
      },
    };
    if (!multiStep) return form;
    // As the platform client API (host chunk 296, class of multistep forms): a step exists while its Next (or the last
    // step's Submit, also #NextButton) or Previous button is present and visible as jQuery's :visible decides; going
    // to a missing step throws.
    const visibleButton = (buttonId) => {
      const element = button(buttonId);
      return element && (element.offsetWidth || element.offsetHeight || element.getClientRects().length)
        ? element
        : null;
    };
    const go = (buttonId, which) => {
      const element = visibleButton(buttonId);
      if (!element) throw new Error(`No ${which} step available in the multi-step form.`);
      element.click();
    };
    return Object.assign(form, {
      get nextButton() {
        return jq(button('NextButton'));
      },
      get previousButton() {
        return jq(button('PreviousButton'));
      },
      hasNextStep: () => Boolean(visibleButton('NextButton')),
      hasPreviousStep: () => Boolean(visibleButton('PreviousButton')),
      goToNextStep: () => go('NextButton', 'next'),
      goToPreviousStep: () => go('PreviousButton', 'previous'),
    });
  }
  // As the platform client API (host chunk forms.getAll): basic forms are the EntityFormControl_<32 hex> wrappers, then
  // multistep forms are the WebFormControl_<32 hex> wrappers holding exactly one form view; a form's id is the part
  // after the prefix (observed on a live portal 2026-11-18). Modal, quick view and page control wrappers have no such
  // ID and are not forms of the page. Any suffix is accepted, as a source form ID that is not a GUID still names its
  // wrapper; the form view inside a wrapper (<wrapper>_EntityFormView) is excluded.
  const wrappers = (prefix) =>
    [...document.querySelectorAll(`div[id^="${prefix}"]`)].filter((wrapper) => !wrapper.id.endsWith('_EntityFormView'));
  const pageForms = () =>
    [
      ...wrappers('EntityFormControl_'),
      ...wrappers('WebFormControl_').filter(
        (wrapper) => wrapper.querySelectorAll('div.crmEntityFormView').length === 1,
      ),
    ].map(formOf);

  const portal = () => globalThis.Microsoft?.Dynamic365?.Portal ?? {};
  // The language picker's links: /<code> before the path without the active language's segment (liquid.mjs languageDrop).
  function setActive(language) {
    const CODE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
    const code = String(language ?? '').trim();
    if (!CODE.test(code)) throw new TypeError('$pages.languages.setActive needs a language code such as fr-FR.');
    // The picker offers only the site's languages (getAll); any other code is refused without navigating.
    if (!$pages.languages.getAll().some((item) => String(item).toLowerCase() === code.toLowerCase()))
      throw new TypeError(`${code} is not a language of this site.`);
    const active = $pages.languages.getActive();
    const [, first = '', rest = ''] = /^\/([^/]*)(\/.*)?$/.exec(location.pathname) ?? [];
    const path = CODE.test(active) && first.toLowerCase() === active.toLowerCase() ? rest : location.pathname;
    location.assign(`/${code}${path || '/'}${location.search}`);
  }
  // Hosted session F3 (summary-F3.md API-05b): SendActivity reads /_services/agent/BotConfiguration, which lists only the
  // agents whose Bot Consumer grants one of the visitor's web roles; without one it fails with invalidAgent. With one it
  // posts /_services/auth/portalusertoken and requests a Direct Line token at
  // https://<environment>.environment.api.powerplatform.com/powervirtualagents/botsbyschema/<schema>/directline/token;
  // a failed Direct Line connection fails with directLineFailed. Locally the token request and the activity go to the
  // page's own origin, where a simulator endpoint mock or a trusted pack endpoint stands in for Copilot Studio: the token
  // route answers { token, conversationId } and POST /v3/directline/conversations/<conversationId>/activities answers
  // the reply activity or activities.
  const invalidAgent = 'Invalid bot schema name or access denied. Please check the bot schema name and try again';
  const directLineFailed = 'Something went wrong while creating direct line connection: Please try again';
  const CONVERSATION_ID = /^[A-Za-z0-9_-][\w.-]{0,255}$/;
  async function agentConversation(schema) {
    const configuration = await request({ url: '/_services/agent/BotConfiguration', method: 'GET' }, true).then(
      ({ data }) => data,
      () => null,
    );
    const agent = Array.isArray(configuration)
      ? configuration.find((item) => item?.botSchemaName === schema)
      : undefined;
    if (!agent) throw new Error(invalidAgent);
    try {
      await request({ url: '/_services/auth/portalusertoken', method: 'POST' }, true);
      const path = portalRoute(
        `/powervirtualagents/botsbyschema/${encodeURIComponent(schema)}/directline/token`,
        '/powervirtualagents/botsbyschema/',
      );
      if (!path) throw new Error(directLineFailed);
      const { data } = await request({ url: path, method: 'GET' }, true);
      // The conversation id names a same-origin route segment: a token answer cannot point the activity elsewhere.
      if (
        typeof data?.token !== 'string' ||
        typeof data?.conversationId !== 'string' ||
        !CONVERSATION_ID.test(data.conversationId)
      )
        throw new Error(directLineFailed);
      const conversation = portalRoute(
        `/v3/directline/conversations/${encodeURIComponent(data.conversationId)}/activities`,
        '/v3/directline/conversations/',
      );
      if (!conversation) throw new Error(directLineFailed);
      return conversation;
    } catch {
      throw new Error(directLineFailed);
    }
  }
  function sendActivity(schema, activity, onResponse, onError) {
    const report = (error) => {
      if (typeof onError === 'function') onError(error);
      else console.error(error.message);
    };
    if (typeof schema !== 'string' || !/^[A-Za-z_][\w-]{0,127}$/.test(schema)) {
      queueMicrotask(() => report(new TypeError(invalidAgent)));
      return;
    }
    if (activity === null || typeof activity !== 'object' || Array.isArray(activity)) {
      queueMicrotask(() => report(new TypeError('$pages.agent.SendActivity needs an activity object.')));
      return;
    }
    agentConversation(schema)
      .then((conversation) => request({ url: conversation, method: 'POST', body: activity }, true))
      .then(
        ({ data }) => {
          if (typeof onResponse !== 'function' || data == null) return;
          for (const item of Array.isArray(data) ? data : [data]) onResponse(item);
        },
        (error) => report(error),
      );
  }
  const $pages = {
    currentPage: {
      forms: {
        getAll: pageForms,
        getFormById: (id) => pageForms().find((form) => form.id === id),
        getFormByName: (name) => pageForms().find((form) => form.name === name),
      },
      lists: { getAll: pageLists, getListById: (id) => pageLists().find((list) => list.id === id) },
    },
    user: {
      signIn() {
        location.assign('/SignIn?returnUrl=' + encodeURIComponent(location.pathname + location.search));
      },
      signOut() {
        location.assign('/Account/Login/LogOff?returnUrl=' + encodeURIComponent('/'));
      },
    },
    webAPI,
    languages: {
      getAll: () => [...(portal().activeLanguages ?? [])],
      getActive: () => document.documentElement.lang || portal().activeLanguages?.[0] || '',
      setActive,
    },
    ajax: { request },
    agent: { SendActivity: sendActivity },
    // Preserve the older local diagnostic for the undocumented plural name.
    agents: unsupportedAny('agents'),
  };
  // A local, non-native marker: the contract version of this object.
  Object.defineProperty($pages, '__paqvilo', { value: Object.freeze({ version: 1, PagesClientApiUnsupported }) });

  const whenParsed = (callback) =>
    document.readyState === 'loading'
      ? document.addEventListener('DOMContentLoaded', callback, { once: true })
      : setTimeout(callback, 0);
  const onPagesClientApiReady = function (callback) {
    return new Promise((resolve) =>
      whenParsed(() => {
        resolve($pages);
        if (typeof callback === 'function') callback($pages);
      }),
    );
  };
  let aliasWarned = false;
  const deprecatedAlias = function (callback) {
    if (!aliasWarned) {
      aliasWarned = true;
      console.warn(
        'Microsoft.Dynamic365.Portal.onPagesClientApiReady is deprecated. Use Microsoft.PowerPages.onPagesClientApiReady instead.',
      );
    }
    return onPagesClientApiReady(callback);
  };
  globalThis.Microsoft ||= {};
  Microsoft.Dynamic365 ||= {};
  const legacy = (Microsoft.Dynamic365.Portal ||= {});
  Microsoft.PowerPages ||= {};
  // An authored or captured definition of the readiness functions is kept; the local fallback is replaced.
  const local = (fn) => typeof fn !== 'function' || fn.__paqviloLocal === true;
  if (local(Microsoft.PowerPages.onPagesClientApiReady))
    Microsoft.PowerPages.onPagesClientApiReady = onPagesClientApiReady;
  if (local(legacy.onPagesClientApiReady)) legacy.onPagesClientApiReady = deprecatedAlias;
  if (legacy.isClientApiEnabled === undefined || legacy.isClientApiEnabled === 'False')
    legacy.isClientApiEnabled = 'True';
  globalThis.__paqviloPages = $pages;

  whenParsed(() => {
    for (const element of document.querySelectorAll('[data-pp-modern-list]')) listFor(element).__start();
  });
})();
