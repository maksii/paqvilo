// Message sessions and subscription rules on the wire: the attach of a session receiver and its management requests.
// https://learn.microsoft.com/azure/service-bus-messaging/message-sessions
// https://learn.microsoft.com/azure/service-bus-messaging/service-bus-amqp-request-response#session-operations
import { array, CODE, Described, described, encode, encoded, int, rawItems, sym } from './amqp-client.mjs';
import { ServiceBusError } from './service-bus-errors.mjs';
import { ruleName, ruleOf, ruleValue, withoutRule, withRule } from './service-bus-rules.mjs';

const SESSION_FILTER = 'com.microsoft:session-filter';
const DEFAULT_WAIT_MS = 60_000;
const MAX_WAIT_MS = 2 ** 31 - 1;
const TICKS_AT_EPOCH = 621355968000000000n; // .NET ticks (100 ns since year 1) at 1970-01-01
const TICKS_PER_MS = 10_000n;
const NEVER = Date.UTC(9999, 11, 31, 23, 59, 59); // a client asks with the last date for the sessions with messages

const plainText = (value) => {
  const inner = value instanceof Described ? value.value : value;
  return inner == null ? null : String(inner);
};
/** What a receiver asks for: null without a session filter, else { sessionId (null: the next one), waitMs }. */
export function sessionRequest({ filters, properties }) {
  if (!Object.hasOwn(filters, SESSION_FILTER)) return null;
  const waitMs = Number(properties['com.microsoft:timeout'] ?? DEFAULT_WAIT_MS);
  return { sessionId: plainText(filters[SESSION_FILTER]), waitMs: Math.min(Math.max(waitMs, 0), MAX_WAIT_MS) };
}
/** The attach reply for a locked session: the peer's source with the id of the session, and the end of its lock (ms). */
export function sessionReply({ rawSource, sessionId, lockedUntil }) {
  const items = rawItems(rawSource).map((item) => encoded(item));
  while (items.length < 8) items.push(null);
  items[7] = new Map([[sym(SESSION_FILTER), sessionId]]);
  const ticks = TICKS_AT_EPOCH + BigInt(lockedUntil) * TICKS_PER_MS;
  return {
    source: encoded(encode(described(CODE.source, items))),
    properties: new Map([[sym('com.microsoft:locked-until-utc'), ticks]]),
  };
}

export const sessionLost = () =>
  new ServiceBusError(
    'SessionLockLost',
    'The session lock has expired or was released on this connection. Accept the session again.',
  );

const DEFAULT_TOP = 100;
/** The page [skip, skip + top) of a list that a request asks for. */
function pageOf(items, { skip, top }) {
  const start = Math.max(0, Number(skip ?? 0));
  return items.slice(start, start + Math.max(0, Number(top ?? DEFAULT_TOP)));
}

/**
 * The session and rule operations of <entity>/$management, each (entity, body, request). lockOf(identity, entity, sessionId)
 * returns the lock token of a session that the connection holds, or throws; wireTime and busTime convert between clocks.
 */
export function sessionOperations({ bus, clock, lockOf, wireTime, busTime }) {
  const held = (entity, body, { identity }) => lockOf(identity, entity, body['session-id']);
  return {
    'com.microsoft:renew-session-lock': async (entity, body, request) => ({
      expiration: new Date(wireTime(Date.parse(await bus.renewSession(held(entity, body, request))))),
    }),
    'com.microsoft:get-session-state': async (entity, body, request) => {
      const state = bus.sessionState(held(entity, body, request));
      return { 'session-state': state === null ? null : Buffer.from(state, 'base64') };
    },
    'com.microsoft:set-session-state': async (entity, body, request) => {
      const state = body['session-state'] ?? null;
      if (state !== null && !Buffer.isBuffer(state))
        throw new ServiceBusError('InvalidRequest', 'session-state must be binary or null.');
      await bus.setSessionState(held(entity, body, request), state?.toString('base64') ?? null);
      return {};
    },
    'com.microsoft:get-message-sessions': async (entity, body) => {
      const after = body['last-updated-time'];
      const all = !(after instanceof Date) || after.getTime() >= NEVER;
      const ids = pageOf(bus.sessionIds(entity.entity, { updatedAfter: all ? null : busTime(after) }), body);
      if (!ids.length) throw new ServiceBusError('NoSessions', 'There are no more sessions.');
      return { skip: int(Number(body.skip ?? 0) + ids.length), 'sessions-ids': array(ids) };
    },
    'com.microsoft:add-rule': async (entity, body, { rawBody }) => {
      const rule = ruleOf(body, rawBody, clock.now());
      await bus.changeRules(entity.entity, (rules) => withRule(rules, rule));
      return {};
    },
    'com.microsoft:remove-rule': async (entity, body) => {
      const name = ruleName(body);
      await bus.changeRules(entity.entity, (rules) => withoutRule(rules, name));
      return {};
    },
    // No body stands for the page past the last rule.
    'com.microsoft:enumerate-rules': async (entity, body) => {
      const rules = pageOf(bus.rules(entity.entity), body);
      return rules.length
        ? { rules: rules.map((rule) => ruleValue({ ...rule, createdOn: rule.createdOn && wireTime(rule.createdOn) })) }
        : null;
    },
  };
}
