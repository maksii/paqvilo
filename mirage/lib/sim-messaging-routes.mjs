// /_sim/api/messages and /_sim/api/outbox: read-only inspection of the message bus (message-bus.mjs) and the outbox
// (outbox.mjs), plus a CSRF-guarded purge of one bus entity. Credentials never leave: authvalue, connection strings, keys,
// passwords and secrets are redacted wherever they appear (message bodies carry RemoteExecutionContext entities, which may
// be a serviceendpoint row).
import { DEAD_LETTER_SUFFIX, QUEUE_MESSAGE_TABLE, localMessageBusDescriptor } from './message-bus.mjs';
import { messagingOf } from './dataverse-webhooks.mjs';
import { auditText } from './audit-log.mjs';
import { answerCode } from './admin-api.mjs';
import { sameToken } from './admin-origin.mjs';
import { queryFlag, queryInteger } from './admin-record-checks.mjs';

const PREFIX = /^\/(?:_sim|__sim)\/api\/(messages|outbox)(?:\/(.*))?$/;
/** The /_sim/api prefixes this router answers (status `routes`). */
export const routes = Object.freeze(['/messages', '/outbox']);
// Credential names match by suffix after lower-casing and dropping separators, so client-secret and x-functions-key match
// too. The bare pair field `key` and `sharedaccesskeyname` never match.
const SECRET_NAME =
  /(?:authvalue|connectionstring|password|secret|client(?:secret|password)|(?:sas|sharedaccess|account|primary|secondary|function|subscription)key|(?:access|sas)?token|sharedaccesssignature|apikey|authorization|signature|cookie|popreceipt|pwd)$|functionskey/; // NOSONAR: regex kept: a rewrite would change matches or captures
const isSecretName = (name) =>
  SECRET_NAME.test(
    String(name)
      .toLowerCase()
      .replace(/[^a-z0-9]/g, ''),
  );
const REDACTED = '[redacted]';
// Free-text fields (message bodies, outbox bodies and subjects, error messages, wait comments and run reasons) may embed a
// connection string or a credential header, so their strings also pass through auditText. Names match in any letter case.
// Other strings are returned as they are: a URL or token the API hands to its caller (a callback URL's sig, for example)
// is not free text.
const FREE_TEXT_NAMES = new Set([
  'body',
  'label',
  'correlationid',
  'contenttype',
  'to',
  'replyto',
  'subject',
  'message',
  'text',
  'payload',
  'description',
  'detail',
  'details',
  'errormessage',
  'comments',
  'reason',
]);

/**
 * A deep copy with every credential-named value replaced, including DataContract `{ key, value }` pairs. Free-text
 * fields are also masked by auditText. No text is cut, because a redacted text can be longer than the original.
 */
export function redactSecrets(value) {
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (value === null || typeof value !== 'object') return value;
  const pair = typeof value.key === 'string' && 'value' in value && isSecretName(value.key);
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      let redacted;
      if ((pair && key === 'value') || isSecretName(key)) {
        if (item == null) redacted = item;
        else redacted = REDACTED;
      } else if (typeof item === 'string' && FREE_TEXT_NAMES.has(key.toLowerCase()))
        redacted = auditText(item, Number.POSITIVE_INFINITY);
      else redacted = redactSecrets(item);
      return [key, redacted];
    }),
  );
}

const send = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(status === 204 ? undefined : JSON.stringify(redactSecrets(body)));
  return true;
};
const fail = (res, status, code, message, parameter) =>
  send(res, status, { error: { code, message, ...(parameter ? { parameter } : {}) } });
const decode = (text) => {
  try {
    return decodeURIComponent(text);
  } catch {
    return null;
  }
};

/**
 * Route handler the host mounts before its generic /_sim/api router: resolves true when it answered. `api.providers.messaging`
 * (see dataverse-webhooks.mjs messagingOf) and `api.providers.outbox` may be null; the GETs then answer `configured: false`.
 * `csrf()` returns the simulator token every mutation must echo in `x-sim-csrf`.
 */
export function createMessagingRoutes({ api, csrf }) {
  return async (req, res, url) => {
    const match = PREFIX.exec(url.pathname);
    if (!match) return false;
    const [, area, rest = ''] = match,
      method = req.method;
    try {
      if (area === 'outbox') return handleOutboxRequest(api, res, url, rest, method);
      const messaging = messagingOf(api.providers?.messaging ?? null);
      if (method === 'GET' && !rest) return await handleMessagesGet(api, res, url, messaging);
      if (method === 'DELETE' && rest) {
        const deletion = prepareMessageDeletion(req, res, rest, messaging, csrf);
        if (deletion.response) return deletion.response;
        let purged = 0;
        // ponytail: purge edits the local bus table directly; a pack bus without rows in this store needs its own purge operation.
        await api.store.transact(
          () => {
            purged = removeMessageRows(api, deletion.entity, messaging.bus.nameOf);
          },
          { incremental: true },
        );
        return send(res, 200, { entity: deletion.entity, purged });
      }
      return fail(
        res,
        405,
        'MethodNotAllowed',
        'Use GET /_sim/api/messages[?entity=] or DELETE /_sim/api/messages/<entity>.',
      );
    } catch (error) {
      const status = Number(error.status) >= 400 && Number(error.status) < 600 ? Number(error.status) : 500;
      return fail(res, status, answerCode(req, error.code ?? 'Error', status), error.message, error.parameter);
    }
  };
}

function handleOutboxRequest(api, res, url, rest, method) {
  if (method !== 'GET') return fail(res, 405, 'MethodNotAllowed', 'The outbox is read-only.');
  const outbox = api.providers?.outbox ?? null;
  if (rest) {
    const id = decode(rest);
    const entry = id && !rest.includes('/') ? outbox?.get?.(id) : null;
    return entry
      ? send(res, 200, entry)
      : fail(res, 404, 'OutboxEntryNotFound', 'This outbox message is no longer retained.');
  }
  const summary = queryFlag(url.searchParams, 'summary');
  if (!outbox) return send(res, 200, { configured: false, entries: [] });
  const query = (name) => url.searchParams.get(name) ?? undefined;
  return send(res, 200, {
    configured: true,
    entries: outbox.list({
      correlationId: query('correlationId'),
      channel: query('channel'),
      since: query('since'),
      summary,
    }),
  });
}

async function handleMessagesGet(api, res, url, messaging) {
  const max = Math.min(queryInteger(url.searchParams, 'max', { fallback: 100 }), 1000);
  if (!messaging) return send(res, 200, { configured: false, entities: [], endpoints: {} });
  const entity = url.searchParams.get('entity');
  const { bus } = messaging; // ponytail: inspects the default bus only; list per provider when buses holds more than one.
  if (entity) {
    if (typeof bus.peek !== 'function')
      return fail(res, 501, 'MessagePeekUnavailable', 'The configured message bus does not provide a peek operation.');
    return send(res, 200, { entity, messages: await bus.peek(entity, { max }) });
  }
  const names = new Set();
  const external = new Map();
  const defaultId = bus.id ?? 'local';
  for (const target of Object.values(messaging.endpoints ?? {})) {
    const path = String(target),
      slash = path.indexOf('/'),
      provider = slash < 0 ? defaultId : path.slice(0, slash),
      queue = path.slice(slash + 1);
    const targetBus = Object.hasOwn(messaging.buses, provider) ? messaging.buses[provider] : null;
    if (provider === defaultId || targetBus?.descriptor === localMessageBusDescriptor)
      names.add(bus.nameOf?.(queue) ?? queue);
    else external.set(path, { entity: queue, provider, management: 'external', stats: null });
  }
  const snapshot = bus.statsByEntity?.(names);
  for (const queue of snapshot?.keys() ?? localQueueNames(api)) names.add(queue);
  const entities = [...names].sort(/* NOSONAR: preserve default string coercion */).map((name) => ({
    entity: name,
    stats: snapshot?.get(name) ?? (typeof bus.stats === 'function' ? bus.stats(name) : null),
  }));
  return send(res, 200, {
    configured: true,
    entities: entities.concat([...external.values()]),
    endpoints: messaging.endpoints ?? {},
  });
}

function localQueueNames(api) {
  return (api.store?.state?.tables?.[QUEUE_MESSAGE_TABLE] ?? []).map((row) =>
    row.entity.endsWith(DEAD_LETTER_SUFFIX) ? row.entity.slice(0, -DEAD_LETTER_SUFFIX.length) : row.entity,
  );
}

function prepareMessageDeletion(req, res, rest, messaging, csrf) {
  if (!sameToken(req.headers['x-sim-csrf'], csrf()))
    return { response: fail(res, 403, 'Forbidden', 'Missing simulator CSRF token.') };
  if (!messaging) return { response: fail(res, 404, 'NotFound', 'No messaging provider is configured.') };
  const segments = rest.split('/').map(decode);
  if (segments.some((segment) => segment == null || !segment))
    return { response: fail(res, 400, 'InvalidEntity', 'The entity path is not valid.') };
  return { entity: segments.join('/') };
}

// nameOf: the bus's spelling of an entity name, which it compares without case where the entity is declared.
function removeMessageRows(api, entity, nameOf = String) {
  let purged = 0;
  const rows = api.store.state.tables?.[QUEUE_MESSAGE_TABLE] ?? [];
  for (let index = rows.length - 1; index >= 0; index -= 1)
    if (nameOf(rows[index].entity) === nameOf(entity)) {
      api.store.removeRow(QUEUE_MESSAGE_TABLE, rows, index);
      purged += 1;
    }
  return purged;
}
