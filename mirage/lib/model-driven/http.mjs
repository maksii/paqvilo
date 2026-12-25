import fs from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import { createOfflineSessions } from './offline.mjs';
import { encodeModelDrivenProvenance } from './provenance-transport.mjs';
import { withFileSourceMap, identityMapUrl, hasSourceMap, fileSourceMapEstimate } from '../../../lense/source-map.mjs';
import { metadataResponseChunks } from './metadata-response.mjs';
import { metadataWorkerResponseChunks, createMetadataWorkers, indexFields } from './metadata-worker-response.mjs';
import { acceptsGzip } from '../http-content-encoding.mjs';
import { currentRequest, runWithRequest } from '../request-context.mjs';
import { recordHttpError, statusFromHttp } from '../trace-store.mjs';
import { sameToken } from '../admin-origin.mjs';

const assets = {
  'app.mjs': 'text/javascript; charset=utf-8',
  'provenance-registry.mjs': 'text/javascript; charset=utf-8',
  'provenance-transport.mjs': 'text/javascript; charset=utf-8',
  'client-runtime.mjs': 'text/javascript; charset=utf-8',
  'pcf-runtime.mjs': 'text/javascript; charset=utf-8',
  'controls.mjs': 'text/javascript; charset=utf-8',
  'date-control.mjs': 'text/javascript; charset=utf-8',
  'date-control.css': 'text/css; charset=utf-8',
  'duration-control.mjs': 'text/javascript; charset=utf-8',
  'duration-control.css': 'text/css; charset=utf-8',
  'choice-control.mjs': 'text/javascript; charset=utf-8',
  'lookup-dialog.mjs': 'text/javascript; charset=utf-8',
  'lookup-control.mjs': 'text/javascript; charset=utf-8',
  'control-descriptors.mjs': 'text/javascript; charset=utf-8',
  'icons.mjs': 'text/javascript; charset=utf-8',
  'style.css': 'text/css; charset=utf-8',
  'controls.css': 'text/css; charset=utf-8',
};
export const modelDrivenAssetNames = Object.keys(assets);
// Shared lib modules that the browser modules import relatively: from /_apps/assets/ the path `../x.mjs` names these.
const sharedModules = new Map([
  ['/_apps/date-only-format.mjs', new URL('../date-only-format.mjs', import.meta.url)],
  ['/_apps/trace-gesture.js', new URL('../trace-gesture.js', import.meta.url)],
]);
const fail = (message, status) => Object.assign(new Error(message), { status, code: 'ModelDrivenRequestInvalid' });
const decodeRecordId = (encodedId) => {
  try {
    return decodeURIComponent(encodedId);
  } catch {
    throw fail('Invalid record ID.', 400);
  }
};
const cancelled = () => fail('Catalogue request was cancelled.', 499);
// One trace header of the root (the host set it on the response before routing), as page text; empty without one.
const traceHeader = (res, name) => {
  const value = res.getHeader?.(name);
  return typeof value === 'string' && /^[0-9a-f-]{36}$/i.test(value) ? value : '';
};
const escapeHtml = (value) =>
  String(value).replaceAll(
    /[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char],
  );
// The request root's error for a thrown error answered with status: a plug-in fault keeps the identity its spans carry
// (the non-enumerable traceError, D-R3-19: type, code, pluginType, step, stage, depth); any other error the answer's code.
const recordRootError = (span, status, error, answer) => {
  if (!error?.traceError) return recordHttpError(span, status, answer);
  if (span?.enabled && status >= 400) span.setStatus(statusFromHttp(status)).setError(error);
  return span;
};
const RIGHTS = ['read', 'create', 'update', 'delete'];
// Under the host's read: the principal's rights for every requested table. Rights
// are small; table bodies are compiled and encoded after the read is released.
// Tracing (D-R3-11): the evaluation is one aggregated `permission` event on the current span (result 'evaluated', tables,
// allowed and denied decisions), not four per table: each table's checks run where the store finds no current span
// (detached, under a copy of the request context that names none), so the security model records nothing for them.
function untracedRunner(traces, span, request) {
  if (!span) return (fn) => fn();
  if (request) return (fn) => runWithRequest({ ...request, traceId: null, spanId: null }, () => traces.detached(fn));
  return (fn) => traces.detached(fn);
}
const fieldsForTable = (catalogue, name, index, entity) => {
  if (index) return {};
  if (!entity && catalogue.tableIndex) return indexFields(catalogue, name);
  return catalogue.tables[name].fields;
};
/* NOSONAR */ const tableRights = async (catalogue, data, actor, res, { index, entity, compact }, traces) => {
  const rights = new Map();
  if (!data.capabilities) return rights;
  const span = traces?.enabled ? traces.current() : null;
  const request = span ? currentRequest() : null;
  const untraced = untracedRunner(traces, span, request);
  let allowed = 0,
    denied = 0;
  let yieldedAt = performance.now();
  for (const name of entity ? [entity] : Object.keys(catalogue.tables)) {
    if (res.destroyed) throw cancelled();
    const fields = fieldsForTable(catalogue, name, index, entity);
    const value = untraced(() => data.capabilities(name, actor, undefined, fields, compact ? { compact } : undefined));
    rights.set(name, value);
    if (span && value) for (const right of RIGHTS) value[right] ? allowed++ : denied++;
    if (performance.now() - yieldedAt >= 8) {
      await setImmediate();
      yieldedAt = performance.now();
    }
  }
  span?.event('permission', {
    attributes: { result: 'evaluated', operation: 'rights', model: 'dataverse', tables: rights.size, allowed, denied },
  });
  return rights;
};
// The 0.9.8 root: every catalogue key in its own order, `tables` in place.
const rootOf = (catalogue, tables, wire) => {
  const root = { ...catalogue, tables: undefined };
  const value = wire ? encodeModelDrivenProvenance(root) : root;
  value.tables = tables;
  return value;
};
const metadataOnly = (catalogue, rights, res, { index = false, entity, wire = false, lazy = false }) => {
  const tables = {};
  const project = (name) => {
    if (res.destroyed) throw cancelled();
    const { rows: _rows, ...table } = (index ? catalogue.tableIndex?.[name] : undefined) ?? catalogue.tables[name]; // NOSONAR: binding is excluded from the rest object or is a placeholder
    const { entity: logical, label, singular, idColumn, nameColumn, entitySet, kind, source, projected } = table;
    const result = {
      ...(index
        ? {
            entity: logical,
            label,
            singular,
            idColumn,
            nameColumn,
            entitySet,
            kind,
            source,
            projected,
            metadata: 'lazy',
          }
        : table),
      capabilities: rights.get(name),
    };
    return wire ? encodeModelDrivenProvenance(result) : result;
  };
  for (const name of entity ? [entity] : Object.keys(catalogue.tables)) {
    if (!index && !entity && lazy) Object.defineProperty(tables, name, { enumerable: true, get: () => project(name) });
    else tables[name] = project(name);
  }
  return rootOf(catalogue, tables, false);
};

// Admin-adjacent route, listed in status `adminAdjacentRoutes` on both hosts (status `routes` holds /_sim/api prefixes only): any Web API request as the selected staff user, or as the
// explicit local administrator when no staff cookie is set (staff-session.mjs); CSRF-checked, POST only.
// /_apps/api/offline: the staff session's mobile offline state for one app (offline.mjs): GET ?app= status; POST
// { app, action: 'mode', mode } | { app, action: 'sync' } | { app, action: retrieve|retrieveMultiple|create|update|delete, entity, id, options, data }.
export const routes = Object.freeze(['/_apps/api/webapi', '/_apps/api/offline']);

// offlineState: where mobile offline sessions persist (offline.mjs offlineSessionState over the host's store); memory without it.
export function createModelDrivenHandler({
  catalogue,
  data,
  csrf,
  json,
  readBody,
  change,
  read = (fn) => fn(),
  principal = () => ({}),
  clientAssets = () => new Map(),
  sourceMaps = true,
  diagnostic = () => {},
  sourceMapLimits = {},
  webApi = null,
  offlineState = null,
  // Hosts whose JSON writer consumes chunks can compile/project one table at a
  // time. Custom complete-value writers retain cooperative eager preparation.
  streamMetadata = false,
  workerMetadata = false,
  // The host trace store: the request root's actor is traceActor(principal) (default: a staff or local administrator principal
  // is the `staff` actor), every error answer is recorded on it (recordHttpError), the shell page names the root so its
  // calls join the page trace, and table rights are one aggregated permission event.
  traces = null,
  traceActor = (principal) =>
    ['staff', 'local-admin'].includes(principal?.kind)
      ? { kind: 'staff', id: principal.principalId, name: null }
      : null,
  // The portal the shell links to ("Open portal"); null means the host has none and the link is hidden.
  portalUrl = () => '/',
  // The origin of the listener that received the request (req → origin or null): a table read names it in its continuation.
  listenerOrigin = () => null,
  // The server's time for the app's page (page-clock.mjs), or null.
  pageClock = null,
}) {
  const mapLimits = { assetBytes: 16 * 1024 * 1024, totalBytes: 64 * 1024 * 1024 };
  for (const [key, value] of Object.entries(sourceMapLimits)) {
    if (!Object.hasOwn(mapLimits, key) || !Number.isSafeInteger(value) || value < 1 || value > mapLimits[key])
      throw new Error(`Invalid model-driven debugger map limit ${key}.`);
    mapLimits[key] = value;
  }
  const workers = workerMetadata ? createMetadataWorkers() : null;
  workers?.events.on('exit', ({ code, reason, error }) => {
    if (error)
      diagnostic({
        code: 'MODEL_METADATA_COMPILER_EXIT',
        reason,
        exitCode: code,
        message: `The metadata compiler thread stopped: ${error.message}`,
      });
  });
  let debugAssets = new WeakMap(),
    debugCatalogue;
  let remainingMapBytes = mapLimits.totalBytes;
  const debugBody = (asset) => {
    if (!sourceMaps || !asset.file || !/(?:java|ecma)script|^text\/css(?:;|$)/i.test(asset.mime)) return asset.data;
    if (debugAssets.has(asset)) return debugAssets.get(asset);
    let body = asset.data;
    const text = body.toString('utf8');
    if (/(?:java|ecma)script|^text\/css(?:;|$)/i.test(asset.mime) && !hasSourceMap(text)) {
      const estimate = fileSourceMapEstimate(text, asset.file);
      if (body.length + estimate > mapLimits.assetBytes || estimate > remainingMapBytes) {
        diagnostic({
          code: 'MODEL_SOURCE_MAP_LIMIT',
          name: asset.name,
          message:
            'Generated local debugger map omitted because it exceeds the asset or runtime map budget. The original resource remains available.',
        });
        debugAssets.set(asset, body);
        return body;
      }
      remainingMapBytes -= estimate;
    }
    if (/(?:java|ecma)script/i.test(asset.mime)) body = withFileSourceMap(body, asset.file);
    else if (/^text\/css(?:;|$)/i.test(asset.mime)) {
      if (!hasSourceMap(text))
        body = Buffer.concat([
          body,
          Buffer.from(`\n/*# sourceMappingURL=${identityMapUrl(asset.file, text.split(/\r\n?|\n/).length, text)} */\n`),
        ]);
    }
    debugAssets.set(asset, body);
    return body;
  };
  const offline = createOfflineSessions({
    webApi,
    catalogue: () => read(async () => catalogue.async?.() ?? catalogue()),
    state: offlineState,
  });
  // handler.offlineSessions(): every staff session's offline summary, for the /_sim/ administration.
  return Object.assign(
    /* NOSONAR: single-pass routine, splitting it would change shared state */ async (req, res, url) => {
      const shell = url.pathname === '/main.aspx' || /^\/_apps\/?$/.test(url.pathname);
      const asset = /^\/_apps\/assets\/([^/]+)$/.exec(url.pathname);
      const api = /^\/_apps\/api(?:\/(.*))?$/.exec(url.pathname);
      // The app's own pages read the Dataverse Web API on their address as the signed-in staff user, as a native app does
      // (reads only). Only requests from those pages (same-origin Referer /main.aspx or /_apps/) are answered: the Power
      // Pages host shares this address with the portal, which never answers /api/data.
      const fromAppPage = (() => {
        try {
          const referer = new URL(req.headers.referer ?? '');
          return (
            referer.host === req.headers.host &&
            (referer.pathname === '/main.aspx' || referer.pathname.startsWith('/_apps/'))
          );
        } catch {
          return false;
        }
      })();
      const dataApi = Boolean(webApi) && fromAppPage && /^\/api\/data\/v9\.\d(?:\/|$)/.test(url.pathname);
      if (!shell && !asset && !api && !dataApi && !url.pathname.startsWith('/_apps/')) return false;
      // The root's actor is the session's principal; an unusable session is answered by the paths that need one.
      if (traces?.enabled)
        try {
          traces.current()?.setActor(traceActor(principal(req)));
        } catch {
          /* no actor */
        }
      res.setHeader('cache-control', 'no-store');
      res.setHeader('x-content-type-options', 'nosniff');
      res.setHeader('x-frame-options', 'SAMEORIGIN');
      try {
        if (url.pathname.startsWith('/_apps/resources/') || url.pathname.startsWith('/_apps/controls/')) {
          if (!['GET', 'HEAD'].includes(req.method)) throw fail('This resource requires GET.', 405);
          const catalogue = clientAssets();
          if (catalogue !== debugCatalogue) {
            debugCatalogue = catalogue;
            debugAssets = new WeakMap();
            remainingMapBytes = mapLimits.totalBytes;
          }
          const resource = catalogue.get(url.pathname);
          // A web resource page may take the native ?data= parameter; every other asset is served without a query.
          if (
            !resource ||
            (url.search && !(/^text\/html/.test(resource.mime) && /^\?data=[^&]*$/.test(url.search))) // NOSONAR: preserve regex coercion
          )
            throw fail('Trusted client asset not found.', 404);
          // A trusted HTML web resource page opens inside the app (navigateTo, side panes, SiteMap) and runs its own scripts.
          res.setHeader(
            'content-security-policy',
            /^text\/html/.test(resource.mime) // NOSONAR: preserve regex coercion
              ? "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'self'"
              : "default-src 'none'; frame-ancestors 'none'",
          );
          res.writeHead(200, { 'content-type': resource.mime });
          res.end(req.method === 'HEAD' ? undefined : debugBody(resource));
          return true;
        }
        const shared = sharedModules.get(url.pathname);
        if (shared) {
          if (!['GET', 'HEAD'].includes(req.method)) throw fail('This resource requires GET.', 405);
          res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
          res.end(req.method === 'HEAD' ? undefined : await fs.readFile(shared));
          return true;
        }
        if (shell || asset) {
          if (!['GET', 'HEAD'].includes(req.method)) throw fail('This resource requires GET.', 405);
          if (asset && !assets[asset[1]]) throw fail('Asset not found.', 404);
          const name = shell ? 'index.html' : asset[1];
          let content = await fs.readFile(new URL(name, import.meta.url), 'utf8');
          // The shell names its root (its response's trace headers) so the app's calls join the page trace.
          if (shell)
            content = content
              // Function replacements: a string replacement would read $&, $' and $` in a value as replacement patterns.
              .replace('__MIRAGE_CSRF__', () => escapeHtml(csrf()))
              .replace('__MIRAGE_TRACE_ID__', () => traceHeader(res, 'x-trace-id'))
              .replace('__MIRAGE_TRACE_PARENT__', () => traceHeader(res, 'x-sim-span-id'))
              .replace('__MIRAGE_PORTAL__', () => escapeHtml(portalUrl() ?? ''));
          const clockScript = shell ? pageClock?.script() : null,
            clockHash = clockScript ? ' ' + pageClock?.hash(clockScript) : '';
          if (clockScript) content = content.replace('<head>', () => `<head><script>${clockScript}</script>`);
          // Only explicitly trusted local Solution scripts are served by the resource allowlist.
          res.setHeader(
            'content-security-policy',
            `default-src 'self'; script-src 'self'${clockHash}; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'self'`,
          );
          res.writeHead(200, { 'content-type': shell ? 'text/html; charset=utf-8' : assets[name] });
          res.end(req.method === 'HEAD' ? undefined : content);
          return true;
        }
        if (dataApi) {
          // Same-origin requests carry the signed-in session. Only GET and HEAD are
          // served here, so a page cannot change data through the session cookie; scripts write through Xrm.WebApi.
          if (!['GET', 'HEAD'].includes(req.method))
            throw Object.assign(
              fail(
                'The Web API on the app address accepts GET and HEAD only; use Xrm.WebApi or the Dataverse Web API listener to change data.',
                405,
              ),
              { code: 'AppAddressReadOnly' },
            );
          const actor = principal(req);
          if (!['staff', 'local-admin'].includes(actor?.kind))
            throw Object.assign(fail('Sign in to the app to read the Web API on its address.', 401), {
              code: 'StaffPrincipalUnavailable',
            });
          const headers = Object.fromEntries(
            Object.entries(req.headers).filter(
              ([name, value]) => /^(?:prefer|accept|if-none-match)$/i.test(name) && typeof value === 'string',
            ),
          );
          const result = await webApi({
            method: 'GET',
            path: url.pathname + url.search,
            headers,
            principal: actor,
            host: req.headers.host,
          });
          res.writeHead(result.status, {
            'content-type': result.headers?.['content-type'] ?? 'application/json; odata.metadata=minimal',
            ...(result.headers?.['odata-version'] ? { 'odata-version': result.headers['odata-version'] } : {}),
          });
          res.end(req.method === 'HEAD' ? undefined : result.body);
          return true;
        }
        if (!api) throw fail('Model-driven resource not found.', 404);
        const method = req.method;
        if (!['GET', 'POST', 'PATCH', 'DELETE'].includes(method)) throw fail('Method not allowed.', 405);
        if (method !== 'GET' && !sameToken(req.headers['x-sim-csrf'], csrf()))
          throw fail('Missing simulator CSRF token.', 403);
        const actor = principal(req);
        if (api[1] === 'offline') {
          if (!['staff', 'local-admin'].includes(actor?.kind))
            throw Object.assign(fail('Mobile offline needs a staff session or the local administrator.', 401), {
              code: 'StaffPrincipalUnavailable',
            });
          let input = null;
          if (method === 'GET') input = { app: url.searchParams.get('app'), action: 'status' };
          else if (method === 'POST') input = await readBody(req);
          if (
            !input ||
            typeof input !== 'object' ||
            typeof input.app !== 'string' ||
            !input.app ||
            input.app.length > 128
          )
            throw fail('Provide the app id and a GET status or POST action.', input ? 400 : 405);
          if (
            (input.entity !== undefined && !/^[a-z_][a-z\d_]*$/.test(input.entity)) ||
            (input.id !== undefined && !/^\{?[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\}?$/i.test(String(input.id))) ||
            (input.options !== undefined && (typeof input.options !== 'string' || input.options.length > 65536))
          )
            throw fail('Provide a table logical name, a GUID record id and text query options.', 400);
          const host = req.headers.host;
          let result;
          if (input.action === 'status') result = await offline.status(actor, input.app, host);
          else if (input.action === 'mode') result = await offline.setMode(actor, input.app, input.mode, host);
          else if (input.action === 'sync') result = await offline.sync(actor, input.app, host);
          else
            result = await offline.execute(
              actor,
              input.app,
              {
                operation: input.action,
                entity: input.entity,
                id: input.id,
                options: input.options ?? '',
                data: input.data,
              },
              host,
            );
          json(res, 200, result);
          return true;
        }
        if (api[1] === 'webapi') {
          // Xrm.WebApi.execute/executeMultiple: one Web API request (operation, CRUD or $batch) as the staff principal.
          if (method !== 'POST') throw fail('The Web API bridge requires POST.', 405);
          const input = await readBody(req);
          if (
            !input ||
            typeof input !== 'object' ||
            !['GET', 'POST', 'PATCH', 'PUT', 'DELETE'].includes(input.method) ||
            typeof input.path !== 'string' ||
            !/^\/api\/data\/v9\.\d(?:\/|$)/.test(input.path) ||
            input.path.length > 32768 ||
            (input.body !== undefined && typeof input.body !== 'string')
          )
            throw fail('Provide a Web API method, /api/data/v9.x path and text body.', 400);
          if (!webApi)
            throw Object.assign(
              fail('This host does not provide the in-process Web API for Xrm.WebApi.execute.', 501),
              { code: 'WebApiExecuteUnavailable' },
            );
          // execute and executeMultiple are online only; nothing reaches the organization while the app's session is offline.
          // The native error code is not known (the offline family's OfflineModeRequired is used).
          if (typeof req.headers['x-mirage-app'] === 'string' && offline.recordsFor(actor, req.headers['x-mirage-app']))
            throw Object.assign(
              fail('Xrm.WebApi.execute and executeMultiple work only while the app is online.', 409),
              { code: 'OfflineModeRequired' },
            );
          const headers = Object.fromEntries(
            Object.entries(input.headers ?? {})
              .filter(
                ([name, value]) =>
                  /^(?:content-type|prefer|if-match|if-none-match|accept)$/i.test(name) && typeof value === 'string',
              )
              .map(([name, value]) => [name.toLowerCase(), value]),
          );
          const result = await webApi({
            method: input.method,
            path: input.path,
            headers,
            body: input.body,
            principal: actor,
            host: req.headers.host,
          });
          json(res, 200, { status: result.status, headers: result.headers ?? {}, body: result.body ?? '' });
          return true;
        }
        const tableMetadata = /^metadata\/([a-z]\w*)$/i.exec(api[1] ?? '');
        if (!api[1] || api[1] === 'index' || tableMetadata) {
          if (method !== 'GET') throw fail('Catalogue requires GET.', 405);
          const entity = tableMetadata?.[1],
            index = api[1] === 'index',
            wire = req.headers['x-mirage-provenance-format'] === '1';
          // The read covers the catalogue snapshot and the principal's rights only.
          // Compilation, encoding and transfer run after it: a slow or stalled reader
          // never holds portal pages, Web API calls, grids or writes behind it. A host
          // catalogue compiles its bodies from inputs it owns (storeCatalogue), so a
          // later write never changes a response already admitted.
          const { source, rights, worker } = await read(async () => {
            const source = await (catalogue.async?.({ cancelled: () => res.destroyed }) ?? catalogue());
            if (entity && !Object.hasOwn(source.tables, entity)) throw fail('Table metadata not found.', 404);
            const worker = Boolean(
              workers && streamMetadata && !api[1] && source.tableInput && Object.keys(source.tables).length >= 128,
            );
            const rights = await tableRights(source, data, actor, res, { index, entity, compact: worker }, traces);
            return { source, rights, worker };
          });
          if (res.destroyed) return true;
          if (worker) {
            const gzip = acceptsGzip(req);
            const root = rootOf(source, source.tables, wire);
            await json(
              res,
              200,
              root,
              { vary: 'Accept-Encoding', ...(gzip ? { 'content-encoding': 'gzip' } : {}) },
              {
                chunks: metadataWorkerResponseChunks(source, root, (name) => rights.get(name), res, {
                  wire,
                  gzip,
                  workers,
                }),
              },
            );
            return true;
          }
          const result = metadataOnly(source, rights, res, { index, entity, wire, lazy: streamMetadata });
          let payload = result;
          if (entity) payload = result.tables[entity];
          else if (wire) payload = rootOf(source, result.tables, true);
          await json(res, 200, payload, {}, { chunks: metadataResponseChunks(payload) });
          return true;
        }
        const route = /^tables\/([a-z]\w*)(?:\/([^/]+))?$/i.exec(api[1]);
        if (!route) throw fail('Model-driven endpoint not found.', 404);
        const [, entity, encodedId] = route,
          id = encodedId ? decodeRecordId(encodedId) : null;
        if (id && !/^[\w{}-]{1,128}$/.test(id)) throw fail('Invalid record ID.', 400);
        // The root names its table and record (a create's once saved) and a grid read's view, page and search.
        const root = traces?.enabled ? traces.current() : null;
        root?.setEntity(entity, id);
        // The shell names its app (x-mirage-app): while that staff session is offline, records come from its offline copy.
        const records =
          typeof req.headers['x-mirage-app'] === 'string'
            ? offline.recordsFor(actor, req.headers['x-mirage-app'])
            : null;
        const reader = records ? { ...actor, recordService: records } : actor;
        if (method === 'GET') {
          let query;
          try {
            query = JSON.parse(url.searchParams.get('query') ?? '{}');
          } catch {
            throw fail('Invalid grid query JSON.', 400);
          }
          if (!query || typeof query !== 'object' || Array.isArray(query))
            throw fail('Provide a grid query object.', 400);
          if (root)
            root.set(
              Object.fromEntries(
                ['view', 'page', 'pageSize', 'search']
                  .filter((key) => ['string', 'number'].includes(typeof query[key]))
                  .map((key) => [key, query[key]]),
              ),
            );
          const readerAt = { ...reader, origin: listenerOrigin(req) };
          if (id) json(res, 200, await data.get(entity, id, readerAt, query));
          else json(res, 200, await data.list(entity, query, readerAt));
        } else {
          if ((method === 'POST' && id) || (method !== 'POST' && !id)) throw fail('Invalid record operation.', 405);
          const values = method === 'DELETE' ? {} : await readBody(req);
          const write = () =>
            data.write(entity, id, values, { remove: method === 'DELETE', etag: req.headers['if-match'], ...reader });
          const result = records ? await write() : await change(write);
          if (method === 'POST' && typeof result?.id === 'string') root?.setEntity(entity, result.id);
          json(res, method === 'POST' ? 201 : 200, result);
        }
      } catch (error) {
        const status = error.status ?? 500,
          code = error.code ?? 'ModelDrivenError';
        if (res.headersSent) res.destroy(error);
        else if (!res.destroyed) json(res, status, { error: { message: error.message, code } });
        // After the answer (whose writer may record its envelope): a plug-in fault keeps its identity on the root.
        recordRootError(traces?.current() ?? null, status, error, { code, message: error.message });
      }
      return true;
    },
    {
      offlineSessions: () => offline.list(),
      // Stops the warm metadata compiler thread, if any.
      close: () => workers?.close(),
    },
  );
}
