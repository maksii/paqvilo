// The Web API record handlers of a store, called as its administrator without a listener.
import { ensureSecurityModel, createPrincipals } from '../../lib/dataverse-security.mjs';
import { createRecordHandlers } from '../../lib/dataverse-records.mjs';
import { createChangeLog } from '../../lib/dataverse-changes.mjs';
import { parseDataverseRoute, parsePrefer } from '../../lib/dataverse-odata.mjs';

/**
 * Gives `store` the security model of the organization `settings` and resolves to `send(method, path, body)`: the
 * request handled by the record handlers as the user with the object id `adminObjectId`, under `origin` and the Web API
 * `version`. A refusal rejects with the handlers' error.
 */
export async function adminRecordSender(store, settings, adminObjectId, { origin, version }) {
  await ensureSecurityModel(store, settings);
  const principals = createPrincipals(store, settings);
  const handlers = createRecordHandlers({
    store,
    change: (fn) => fn(),
    principals,
    metadataFields: () => undefined,
    changes: createChangeLog(store),
  });
  const admin = principals.byObjectId(adminObjectId);
  return async (method, path, body) => {
    const url = new URL(path, origin);
    return handlers.handle({
      method,
      route: parseDataverseRoute(url.pathname),
      url,
      origin,
      version,
      prefer: parsePrefer(undefined),
      headers: {},
      body,
      user: admin,
      caller: admin,
      identity: { admin: true, id: admin.systemuserid, systemUserId: admin.systemuserid },
      requestId: 'test',
    });
  };
}
