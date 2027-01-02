// Generic local administration shared by portal and solution-only hosts.
import fs from 'node:fs/promises';
import { linkedRecord, recordBaseline } from '../admin/record-edit.mjs';
import { sortRows, valueContains } from '../admin/record-list.mjs';
import { isElastic } from './dataverse-elastic.mjs';
import { dropUnpublished } from './dataverse-unpublished.mjs';
import { platformSettingEntries, validatePlatformOverrides } from './platform-settings.mjs';
import { sameToken } from './admin-origin.mjs';
import { changeWithBody } from './http-body.mjs';
import { asksForPage, createRecordChecks, queryFlag, queryInteger } from './admin-record-checks.mjs';
import { unknownPlatformSetting } from './platform-setting-definitions.mjs';
/** The Content-Security-Policy of the /_sim/ administration page on both hosts: same-origin only, no inline script or style. */
export const ADMIN_CSP =
  "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
// DOM-free mirage/lib modules the admin page imports; every other asset is a flat file of mirage/admin/.
const SHARED_ADMIN_MODULES = new Set(['persona-search.mjs', 'persona-picker-view.mjs']);
/** Diagnostic count per code (`OBSERVATION` when a diagnostic has none), for status, diagnostics and the dashboard on both hosts. */
export const diagnosticsByCode = (entries) => {
  const counts = {};
  for (const item of entries) counts[item.code ?? 'OBSERVATION'] = (counts[item.code ?? 'OBSERVATION'] ?? 0) + 1;
  return counts;
};
/**
 * The diagnostics answer narrowed to one trace (`GET /diagnostics?traceId=`): its findings, their counts per code and, when
 * the answer lists them, its requests. Without a trace id the answer is returned unchanged.
 */
export const diagnosticsOfTrace = (answer, traceId) => {
  if (!traceId) return answer;
  const diagnostics = answer.diagnostics.filter((item) => item.traceId === traceId);
  return {
    ...answer,
    diagnostics,
    byCode: diagnosticsByCode(diagnostics),
    ...(Array.isArray(answer.requests) ? { requests: answer.requests.filter((item) => item.traceId === traceId) } : {}),
  };
};
// Only the empty segment serves the page. Encoded separators and Windows device names never reach the file system.
function adminAssetFile(name) {
  if (name === '') return new URL('../admin/index.html', import.meta.url);
  if (SHARED_ADMIN_MODULES.has(name)) return new URL(`./${name}`, import.meta.url);
  if (!/^[a-z0-9-]+\.(?:mjs|css|js)$/.test(name)) return null;
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\./.test(name)) return null;
  return new URL(`../admin/${name}`, import.meta.url);
}

/** Resolve the raw segment after /_sim/ and read it once. Browser coverage uses the same URL and bytes as both hosts. */
export async function readAdminAsset(name, head = false) {
  const file = adminAssetFile(name);
  if (!file) return null;
  try {
    if (head) await fs.access(file);
    return { file, bytes: head ? undefined : await fs.readFile(file) };
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

/** Both hosts keep their own routing and missing-resource responses. */
export async function answerAdminAsset(req, res, name) {
  const asset = await readAdminAsset(name, req.method === 'HEAD' || req.headMirror);
  if (!asset) return false;
  res.writeHead(200, {
    'content-type': adminAssetType(name),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...(name === '' ? { 'content-security-policy': ADMIN_CSP } : {}),
  });
  res.end(asset.bytes);
  return true;
}
/**
 * HEAD mirrors every GET administration route on both hosts: the response was created for a HEAD request, so the HTTP
 * server sends no body. req.headMirror keeps the original method, so a GET route never reveals or spends a one-time
 * value (dataverse-admin.mjs: the App Service identity header) for a HEAD.
 */
export function mirrorHead(req) {
  if (req.method !== 'HEAD') return;
  req.method = 'GET';
  req.headMirror = true;
}
export { queryFlag };
// What a client needs to control the runtime: the token, which sources it runs and whether it is local (?summary=1).
const controlStatus = ({ csrf, runtime, sourceDir, mode, pageMode }) => ({ csrf, runtime, sourceDir, mode, pageMode });
/** Content type of an admin asset; modules are text/javascript. */
const adminAssetType = (name) => {
  if (name.endsWith('.css')) return 'text/css; charset=utf-8';
  if (name.endsWith('.mjs') || name.endsWith('.js')) return 'text/javascript; charset=utf-8';
  return 'text/html; charset=utf-8';
};
const error = (message, status = 400, code = 'INVALID_REQUEST') => Object.assign(new Error(message), { status, code });
/** The refusal of an administration write without the simulator CSRF token; the router and the staff-session route both throw it. */
export const missingCsrfToken = () => error('Missing simulator CSRF token.', 403);
/** The 404 of a path under /_sim/api that no route of the host answers; both hosts throw it. */
export const adminEndpointNotFound = () => error('Admin endpoint not found.', 404);
const decodeAdminIdentifier = (value) => {
  try {
    return decodeURIComponent(value);
  } catch {
    throw error('Administration identifier has invalid URL encoding.');
  }
};
// Compare against the persisted row in the same transaction that runs the normal update pipeline.
// The HTTP mutation queue alone would not serialize this with writes from other store clients.
async function patchRecord(store, entity, id, patch, identity, baseline, options) {
  // The editor changes the published row, so it replaces what waits to be published for these columns.
  const update = async () => {
    const row = await store.updateRecordAsync(entity, id, patch, identity, options);
    const { logicalName, idColumn } = store.resolveMapping(entity);
    dropUnpublished(store.state, logicalName, row[idColumn], patch);
    return row;
  };
  if (baseline === undefined) return store.transact(update, { incremental: true });
  if (!/^[a-f0-9]{64}$/.test(baseline)) throw error('Invalid record baseline.');
  return store.transact(
    async () => {
      const mapping = store.resolveMapping(entity);
      if (isElastic(mapping) && Object.hasOwn(patch, 'partitionid'))
        throw error('Keep partitionid unchanged. Select the partition on the record URL.');
      const rows = store.tableRows(mapping.logicalName);
      const row = rows[store.rowIndex(mapping, rows, id, options)];
      if (!row)
        throw error('This record no longer exists. Copy your draft before closing the editor.', 404, 'NotFound');
      if ((await recordBaseline(mapping, row, patch)) !== baseline)
        throw error('The saved record changed. Review the latest values before saving.', 409, 'RecordConflict');
      return update();
    },
    { incremental: true },
  );
}

export function createRuntimeAdminRouter({
  store,
  json,
  jsonObjectBody,
  change,
  csrf,
  status,
  statusChunks,
  state,
  configuration,
  configure,
  simulation,
  diagnostics,
  activityExport,
  shutdown,
  dataverseAdmin,
  staffSession,
}) {
  const checks = createRecordChecks(store);
  /** The rows of a table: one page of the paged list, or the complete list, in the order that `sort` and `order` name. */
  async function recordList(res, url, entity) {
    const params = url.searchParams;
    checks.list(entity, params);
    if (asksForPage(params)) return pagedRecords(res, url, entity);
    checks.query(entity, params);
    const answer = await store.query(entity, params, { admin: true });
    const sort = params.get('sort');
    return json(res, 200, sort ? { ...answer, value: sortRows(answer.value, sort, params.get('order')) } : answer);
  }
  const pagedRecords = (res, url, entity) => {
    const pageSize = queryInteger(url.searchParams, 'pageSize', { max: 100, fallback: 25 });
    const wantedPage = queryInteger(url.searchParams, 'page', { fallback: 1 });
    const search = (url.searchParams.get('search') ?? '').trim().toLowerCase();
    // References to a linked ID can fill earlier pages. Locate the exact row during the normal
    // filtered read and return only its page, without reading the other pages into the browser.
    const target =
      search && url.searchParams.get('focus') === 'id'
        ? linkedRecord(store.resolveMapping(entity), search, url.searchParams.get('partitionid'))
        : null;
    let rows = store.rows(entity, { admin: true }, undefined, undefined, { borrow: true });
    let index = -1;
    if (search) {
      const matches = [];
      for (const row of rows) {
        if (index < 0 && target?.(row)) index = matches.length;
        else if (!valueContains(row, search)) continue;
        matches.push(row);
      }
      rows = matches;
    } else if (!Array.isArray(rows)) rows = Array.from(rows);
    // sort=<column>&order=asc|desc: the admin's sortable record table sorts the whole table before paging.
    const sortKey = url.searchParams.get('sort');
    if (sortKey) {
      const selected = rows[index];
      rows = sortRows(rows, sortKey, url.searchParams.get('order'));
      if (index >= 0) index = rows.indexOf(selected);
    }
    const requested = index >= 0 ? Math.floor(index / pageSize) + 1 : wantedPage;
    const total = rows.length,
      pageSizeCount = Math.max(1, Math.ceil(total / pageSize)),
      page = Math.min(pageSizeCount, requested);
    return json(res, 200, {
      items: rows.slice((page - 1) * pageSize, page * pageSize),
      total,
      page,
      pageSize,
      pageCount: pageSizeCount,
    });
  };
  const records = async (req, res, url, relative) => {
    const method = req.method;
    const record = /^\/records\/([^/]+)(?:\/([^/]+))?$/.exec(relative);
    if (record) {
      const [, entity, id] = record.map((x) => x && decodeAdminIdentifier(x));
      const identity = { admin: true };
      const options = url.searchParams.has('partitionid') ? { partitionId: url.searchParams.get('partitionid') } : {};
      if (method === 'GET' && id) {
        const row = await store.get(entity, id, identity, options);
        if (!row) throw error('Record not found.', 404, 'NotFound');
        return json(res, 200, row);
      }
      if (method === 'GET') {
        return recordList(res, url, entity);
      }
      const read = async () => (method === 'DELETE' ? null : jsonObjectBody(req));
      return changeWithBody(change, read, async (readBody) => {
        if (method === 'POST' && !id) {
          const row = readBody();
          checks.body(entity, row);
          // A blank ID cannot be put in an address: it counts as absent, and the store generates one.
          const { idColumn } = store.resolveMapping(entity);
          if (typeof row[idColumn] === 'string' && !row[idColumn].trim()) delete row[idColumn];
          return json(res, 201, await store.create(entity, row, identity));
        }
        if (method === 'PATCH' && id) {
          const patch = readBody();
          checks.body(entity, patch);
          const updated = await patchRecord(
            store,
            entity,
            id,
            patch,
            identity,
            req.headers?.['x-sim-record-base'],
            options,
          );
          return json(res, 200, updated);
        }
        if (method === 'DELETE' && id) {
          await store.remove(entity, id, identity, options);
          return json(res, 204, null);
        }
        throw error('Unsupported record operation.', 405);
      });
    }
  };
  // One table of [prefix, handler]: the dispatcher iterates it and router.routes is read from it, so status `routes` lists
  // exactly the prefixes this router answers. A handler answers true when it served the request.
  const table = [
    [
      '/status',
      status &&
        (async (c) => {
          if (c.method !== 'GET' || c.relative !== '/status') return false;
          const summary = queryFlag(c.url.searchParams, 'summary');
          // An asynchronous status provider resolves before its chunks are encoded.
          const value = await status({ summary });
          if (summary) return c.answer(controlStatus(value));
          return c.answer(value, statusChunks ? { chunks: statusChunks(value) } : undefined);
        }),
    ],
    [
      '/state',
      state &&
        ((c) => {
          if (c.method !== 'GET' || c.relative !== '/state') return false;
          return c.answer(state({ summary: queryFlag(c.url.searchParams, 'summary') }));
        }),
    ],
    [
      '/config',
      (configuration || configure) &&
        (async (c) => {
          if (c.relative !== '/config') return false;
          if (c.method === 'GET' && configuration) return c.answer(configuration());
          if (c.method === 'PATCH' && configure)
            return c.answer(
              changeWithBody(
                change,
                () => jsonObjectBody(c.req),
                async (readBody) => configure(readBody(), c.url.searchParams),
              ),
            );
          return false;
        }),
    ],
    [
      '/simulation',
      simulation && ((c) => c.method === 'GET' && c.relative === '/simulation' && c.answer(simulation())),
    ],
    [
      '/diagnostics',
      diagnostics &&
        ((c) =>
          c.method === 'GET' &&
          c.relative === '/diagnostics' &&
          c.answer(diagnosticsOfTrace(diagnostics(), c.url.searchParams.get('traceId')?.trim()))),
    ],
    [
      '/activity',
      activityExport &&
        (async (c) => {
          if (c.method !== 'GET' || c.relative !== '/activity/export') return false;
          await activityExport(c.url.searchParams, c.res);
          return true;
        }),
    ],
    [
      '/platform-settings',
      async (c) => {
        if (c.relative === '/platform-settings' && c.method === 'GET')
          return c.answer(platformSettingEntries(store.state));
        if (c.relative === '/platform-settings' && c.method === 'PATCH')
          return c.answer(
            changeWithBody(
              change,
              () => jsonObjectBody(c.req),
              async (readBody) => {
                const patch = validatePlatformOverrides(readBody());
                await store.transact(() => {
                  store.state.simulator.platformOverrides = { ...store.state.simulator.platformOverrides, ...patch };
                  delete store.state.simulator.activeExperiment;
                });
                return platformSettingEntries(store.state);
              },
            ),
          );
        if (c.relative.startsWith('/platform-settings/') && c.method === 'DELETE')
          return c.answer(
            change(async () => {
              const key = decodeAdminIdentifier(c.relative.slice('/platform-settings/'.length));
              if (!platformSettingEntries(store.state).some((item) => item.key === key))
                throw error(unknownPlatformSetting(key), 404);
              await store.transact(() => {
                delete store.state.simulator.platformOverrides?.[key];
                delete store.state.simulator.activeExperiment;
              });
              return { reset: key };
            }),
          );
        return false;
      },
    ],
    [
      '/dataverse',
      dataverseAdmin &&
        (async (c) => {
          await dataverseAdmin(c.req, c.res, c.relative, {
            summary: c.relative === '/dataverse' && queryFlag(c.url.searchParams, 'summary'),
            params: c.url.searchParams,
          });
          return true;
        }),
    ],
    [
      '/records',
      async (c) => {
        if (!/^\/records\/[^/]+(?:\/[^/]+)?$/.test(c.relative)) return false;
        await records(c.req, c.res, c.url, c.relative);
        return true;
      },
    ],
    [
      '/shutdown',
      shutdown &&
        ((c) => {
          if (c.method !== 'POST' || c.relative !== '/shutdown') return false;
          c.res.once('finish', () => {
            Promise.resolve()
              .then(shutdown)
              .catch(() => {});
          });
          json(c.res, 202, { accepted: true, message: 'Mirage shutdown accepted.' });
          return true;
        }),
    ],
  ].filter(([, handle]) => handle);
  const router = async (req, res, url) => {
    const prefix = /^\/(?:_sim|__sim)\/api(?=\/|$)/.exec(url.pathname);
    if (!prefix) return false;
    const relative = url.pathname.slice(prefix[0].length),
      method = req.method;
    if (staffSession && (await staffSession(req, res, url))) return true;
    const token = csrf();
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && (!token || !sameToken(req.headers['x-sim-csrf'], token)))
      throw missingCsrfToken();
    const context = {
      req,
      res,
      url,
      relative,
      method,
      answer: async (value, options) => {
        await json(res, 200, await value, {}, options);
        return true;
      },
    };
    for (const [route, handle] of table)
      if (relative === route || relative.startsWith(route + '/')) {
        if (await handle(context)) return true;
      }
    return false;
  };
  router.routes = Object.freeze(table.map(([prefix]) => prefix));
  return router;
}
