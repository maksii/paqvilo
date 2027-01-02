import { Readable } from 'node:stream';
import { DataError } from './data-error.mjs';
import { createDataverseHandler } from './dataverse-api.mjs';
import { STAFF_UNAVAILABLE_MESSAGE } from './dataverse-principal-context.mjs';
import { decodeContent } from './http-content-encoding.mjs';

/** The in-process Web API behind Xrm.WebApi.execute/executeMultiple in the model-driven host: the organization's own
 * router (custom APIs, actions, functions, CRUD, $batch change sets) answers as the selected staff principal. The
 * principal comes from the signed staff session, never from a bearer token, so this works with HTTP Dataverse disabled.
 * organization: the runtime or a getter. answers(): the observed settings and captured documents that the host also gives its
 * Dataverse API (organization-host.mjs startApi), so an app and an HTTP client get one answer. Returns async ({ method, path, headers, body, principal, host }) → { status, headers, body }. */
export function createModelDrivenWebApi({ organization, answers = () => ({}) }) {
  const current = () => (typeof organization === 'function' ? organization() : organization);
  const handlers = new WeakMap();
  const handlerFor = (runtime, hostname) => {
    let byHost = handlers.get(runtime);
    if (!byHost) {
      byHost = new Map();
      handlers.set(runtime, byHost);
    }
    if (!byHost.has(hostname)) {
      // The staff session already authenticated the caller: the bearer check accepts only this request's marker.
      const authority = {
        verifyBearer: (header) =>
          header?.startsWith('Mirage-Staff ')
            ? { ok: true, claims: { staff: header.slice(13) } }
            : { ok: false, reason: 'missing' },
      };
      const principals = {
        ...runtime.principals,
        resolve: (claims) => {
          const user = runtime.principals.byId(claims.staff);
          return user
            ? { user, reason: user.isdisabled === true ? 'disabled' : null }
            : { user: null, reason: 'unknown' };
        },
      };
      byHost.set(
        hostname,
        createDataverseHandler({
          ...answers(),
          store: runtime.store,
          change: runtime.change,
          settings: runtime.settings,
          operations: runtime.registry,
          routes: runtime.routes,
          api: runtime.api,
          authority,
          principals,
          metadata: runtime.metadata,
          recordHandlers: runtime.records,
          changes: runtime.changes,
          tenantId: runtime.tenantId,
          organizationId: runtime.organizationId,
          environmentId: runtime.environmentId,
          host: hostname,
          clock: runtime.clock,
          tokenClock: runtime.tokenClock,
          elapsedClock: runtime.elapsedClock,
          limits: runtime.limits,
        }),
      );
    }
    return byHost.get(hostname);
  };
  // privilegeError({ principal, entity, operation }): the error the organization's privilege check (principals.authorize, no
  // row) answers for the staff user, or null when the user holds the privilege. Mobile offline snapshots it per table.
  const privilegeError = ({ principal, entity, operation }) => {
    const runtime = current(),
      user = runtime?.principals.byId(principal?.principalId);
    if (!user) return null;
    try {
      runtime.principals.authorize({
        user,
        entity,
        operation,
        mapping: runtime.store.resolveMapping(entity),
        privilegeOnly: true,
      });
      return null;
    } catch (error) {
      if ([401, 403].includes(error.status)) return error;
      throw error;
    }
  };
  return Object.assign(
    async ({ method, path, headers = {}, body, principal, host }) => {
      const runtime = current();
      if (!runtime) throw new DataError('The organization runtime is unavailable.', 503, 'OrganizationUnavailable');
      // Never bare SYSTEM: only a resolved staff session or the explicit local administrator (staff-session.mjs resolve) acts.
      if (!['staff', 'local-admin'].includes(principal?.kind))
        throw new DataError(
          'The Web API bridge needs a staff session or the local administrator.',
          401,
          'StaffPrincipalUnavailable',
        );
      const user = runtime.principals.byId(principal?.principalId);
      if (!user || user.applicationid || (user.accessmode === 4 && principal.kind !== 'local-admin'))
        throw new DataError(STAFF_UNAVAILABLE_MESSAGE, 401, 'StaffPrincipalUnavailable');
      const hostname = /^[a-z0-9.-]+$|^\[[0-9a-f:]+\]$/i.test(new URL(`http://${host ?? 'localhost'}`).hostname)
        ? new URL(`http://${host ?? 'localhost'}`).hostname
        : 'localhost';
      const req = Readable.from(body ? [Buffer.from(body)] : []);
      Object.assign(req, {
        method,
        url: path,
        socket: {},
        headers: { ...headers, host: host ?? 'localhost', authorization: `Mirage-Staff ${user.systemuserid}` },
      });
      const out = { status: 200, headers: {}, chunks: [] };
      await new Promise((resolve, reject) => {
        // finish and close listeners, as a Node response emits them: end fires finish then close; destroy fires close
        // alone, so the handler's http span ends (499) on that path too.
        const listeners = { finish: [], close: [] };
        const emit = (event) => {
          for (const listener of listeners[event].splice(0)) listener();
        };
        const res = {
          headersSent: false,
          writableFinished: false,
          destroyed: false,
          setHeader: (name, value) => {
            out.headers[name.toLowerCase()] = value;
          },
          set statusCode(value) {
            out.status = value;
          },
          get statusCode() {
            return out.status;
          },
          on: (event, listener) => {
            listeners[event]?.push(listener);
            return res;
          },
          end: (payload) => {
            if (payload !== undefined) out.chunks.push(Buffer.from(payload));
            res.headersSent = res.writableFinished = true;
            emit('finish');
            emit('close');
            resolve();
          },
          destroy: () => {
            res.destroyed = true;
            emit('close');
            reject(new DataError('The Web API request failed.', 500, 'WebApiExecuteFailed'));
          },
        };
        handlerFor(runtime, hostname)(req, res).catch(reject);
      });
      let payload = Buffer.concat(out.chunks);
      if (out.headers['content-encoding']) {
        payload = decodeContent(payload, out.headers['content-encoding']);
        delete out.headers['content-encoding'];
      }
      return { status: out.status, headers: out.headers, body: payload.toString('utf8') };
    },
    { privilegeError },
  );
}
