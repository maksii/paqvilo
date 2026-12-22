// Generic local administration shared by portal and solution-only hosts.
import fs from 'node:fs/promises';
import { linkedRecord, recordBaseline } from '../admin/record-edit.mjs';
import { isElastic } from './dataverse-elastic.mjs';
import { platformSettingEntries, validatePlatformOverrides } from './platform-settings.mjs';
import { sameToken } from './admin-origin.mjs';
import { createRecordChecks, queryInteger } from './admin-record-checks.mjs';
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
/**
 * The file URL of the /_sim/<name> asset, or null (answer 404): a shared lib module, else `<name>.mjs|css` matching
 * ^[a-z0-9-]+$ that exists in mirage/admin/. `name` is the raw path segment after /_sim/, so an encoded separator never matches.
 */
export async function adminAssetFile(name) {
  if (SHARED_ADMIN_MODULES.has(name)) return new URL(`./${name}`, import.meta.url);
  if (!/^[a-z0-9-]+\.(?:mjs|css|js)$/.test(name)) return null;
  const file = new URL(`../admin/${name}`, import.meta.url);
  return fs.access(file).then(
    () => file,
    () => null,
  );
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
/**
 * A boolean query parameter of an administration route: absent is false; true/1 and false/0 are read; any other value
 * is refused (400 InvalidQueryParameter naming the parameter) rather than read as false.
 */
export function queryFlag(params, name) {
  const value = params.get(name);
  if (value === null || value === '') return false;
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  throw Object.assign(new Error(`${name} must be true or false (got ${JSON.stringify(value)}).`), {
    status: 400,
    code: 'InvalidQueryParameter',
    parameter: name,
  });
}
// What a client needs to control the runtime: the token, which sources it runs and whether it is local (?summary=1).
const controlStatus = ({ csrf, runtime, sourceDir, mode, pageMode }) => ({ csrf, runtime, sourceDir, mode, pageMode });
/** Content type of an admin asset; modules are text/javascript. */
export const adminAssetType = (name) => {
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
  if (baseline === undefined) return store.update(entity, id, patch, identity, options);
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
      return store.updateRecordAsync(entity, id, patch, identity, options);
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
  const pagedRecords = (res, url, entity) => {
    const identity = { admin: true };
    const pageSize = queryInteger(url.searchParams, 'pageSize', { max: 100, fallback: 25 });
    const wantedPage = queryInteger(url.searchParams, 'page', { fallback: 1 });
    checks.sort(entity, url.searchParams.get('sort'), url.searchParams.get('order'));
    const search = (url.searchParams.get('search') ?? '').trim().toLowerCase();
    // References to a linked ID can fill earlier pages. Locate the exact row during the normal
    // filtered read and return only its page, without reading the other pages into the browser.
    const target =
      search && url.searchParams.get('focus') === 'id'
        ? linkedRecord(store.resolveMapping(entity), search, url.searchParams.get('partitionid'))
        : null;
    const rows = [];
    let index = -1;
    for (const row of store.rows(entity, identity)) {
      if (index < 0 && target?.(row)) index = rows.length;
      else if (search && !JSON.stringify(row).toLowerCase().includes(search)) continue;
      rows.push(row);
    }
    // sort=<column>&order=asc|desc: the admin's sortable record table sorts the whole table before paging.
    const sortKey = url.searchParams.get('sort');
    if (sortKey) {
      const selected = rows[index];
      const direction = url.searchParams.get('order') === 'desc' ? -1 : 1;
      const empty = (value) => value === null || value === undefined || value === '';
      rows.sort((a, b) => {
        const x = a[sortKey],
          y = b[sortKey];
        if (empty(x) || empty(y)) {
          if (empty(x) === empty(y)) return 0;
          return empty(x) ? 1 : -1;
        }
        return (
          (typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y))) * direction
        );
      });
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
      if (
        method === 'GET' &&
        !id &&
        (url.searchParams.has('page') || url.searchParams.has('pageSize') || url.searchParams.has('search'))
      ) {
        return pagedRecords(res, url, entity);
      }
      if (method === 'GET' && id) {
        const row = await store.get(entity, id, identity, options);
        if (!row) throw error('Record not found.', 404, 'NotFound');
        return json(res, 200, row);
      }
      if (method === 'GET') {
        checks.query(entity, url.searchParams);
        return json(res, 200, await store.query(entity, url.searchParams, identity));
      }
      return change(async () => {
        if (method === 'POST' && !id) {
          const row = await jsonObjectBody(req);
          checks.body(entity, row);
          return json(res, 201, await store.create(entity, row, identity));
        }
        if (method === 'PATCH' && id) {
          const patch = await jsonObjectBody(req);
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
            return c.answer(change(async () => configure(await jsonObjectBody(c.req), c.url.searchParams)));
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
            change(async () => {
              const patch = validatePlatformOverrides(await jsonObjectBody(c.req));
              await store.transact(() => {
                store.state.simulator.platformOverrides = { ...store.state.simulator.platformOverrides, ...patch };
                delete store.state.simulator.activeExperiment;
              });
              return platformSettingEntries(store.state);
            }),
          );
        if (c.relative.startsWith('/platform-settings/') && c.method === 'DELETE')
          return c.answer(
            change(async () => {
              const key = decodeAdminIdentifier(c.relative.slice('/platform-settings/'.length));
              if (!platformSettingEntries(store.state).some((item) => item.key === key))
                throw error('Unknown platform setting.', 404);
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
