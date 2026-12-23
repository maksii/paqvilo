// The rules of a topic subscription: which messages it takes, and what an action changes on its copy. Declared filters are
// rules too; an AMQP client adds, lists and removes rules through the subscription's management requests.
// https://learn.microsoft.com/azure/service-bus-messaging/topic-filters
// https://learn.microsoft.com/azure/service-bus-messaging/service-bus-amqp-request-response#rule-operations
import { decode, described, encode, encoded, int } from './amqp-client.mjs';
import { ServiceBusError } from './service-bus-errors.mjs';
import { changedMessage, rawEntries, scalar, systemProperties, typedProperties } from './service-bus-message.mjs';
import { RuleEvaluationError, sqlAction, sqlFilter } from './service-bus-sql.mjs';

const DEFAULT_RULE = '$Default';
const MAX_RULES = 2000; // of one topic in the service; here of one subscription
const invalid = (message) => new ServiceBusError('InvalidRequest', message);

// Fields of a correlation filter in the order of its described list, by their name in an add request.
const CORRELATION = Object.freeze([
  ['correlation-id', 'correlationId'],
  ['message-id', 'messageId'],
  ['to', 'to'],
  ['reply-to', 'replyTo'],
  ['label', 'label'],
  ['session-id', 'sessionId'],
  ['reply-to-session-id', 'replyToSessionId'],
  ['content-type', 'contentType'],
]);
// Descriptor codes as the service documents them: those of the filters have one zero less, and its clients expect that.
const LIST = Object.freeze({
  rule: 0x0000013700000004,
  noAction: 0x0000013700000005,
  action: 0x0000013700000006,
  sql: 0x000001370000006,
  true: 0x000001370000007,
  false: 0x000001370000008,
  correlation: 0x000001370000009,
});
const COMPATIBILITY_LEVEL = 20;

/**
 * The rules that a subscription's declaration gives it: one per filter, or `$Default`, which takes every message. A rule is
 * { name, filter, action, createdOn }; filter is { type: 'true' | 'false' }, { type: 'sql', expression } or
 * { type: 'correlation', fields, properties }, whose properties are encoded AMQP values in base64.
 */
export function declaredRules(filters) {
  const rule = (name, filter) => ({ name, filter, action: null, createdOn: null });
  if (!filters) return [rule(DEFAULT_RULE, { type: 'true' })];
  return filters.map(({ properties = {}, ...fields }, index) =>
    rule(`filter-${index + 1}`, {
      type: 'correlation',
      fields,
      properties: Object.fromEntries(
        Object.entries(properties).map(([name, value]) => [name, encode(value).toString('base64')]),
      ),
    }),
  );
}

// --- Matching
const valueOf = (base64) => scalar(decode(Buffer.from(base64, 'base64'))[0]);
const correlates = ({ fields, properties }, { broker, messageId, properties: own }) =>
  Object.entries(fields).every(([name, value]) => (name === 'messageId' ? messageId : broker[name]) === value) &&
  Object.entries(properties).every(([name, value]) => Object.hasOwn(own, name) && own[name] === valueOf(value));

/** What an SQL expression reads of a message. Names compare without case. */
function viewOf(message) {
  const properties = typedProperties(message),
    system = systemProperties(message);
  return {
    has: (name) => properties.has(name.toLowerCase()),
    user: (name) => properties.get(name.toLowerCase()),
    system(name) {
      if (!system.has(name.toLowerCase())) throw new RuleEvaluationError(`there is no property 'sys.${name}'.`);
      return system.get(name.toLowerCase());
    },
  };
}
const matches = ({ type, expression, ...filter }, message, view) => {
  if (type === 'sql') return sqlFilter(expression)(view());
  return type === 'correlation' ? correlates(filter, message) : type === 'true';
};

/**
 * The copies of a message (the input of the bus's enqueue) that a subscription with these rules gets: at most one for all
 * rules without an action, and one for each matching rule with an action. Each is { message } or, for a rule that cannot be
 * evaluated, { message, error }: the subscription dead-letters that one.
 */
export function copiesFor(rules, message) {
  let view = null,
    plain = false,
    error = null;
  const shared = () => (view ??= viewOf(message));
  const changed = [];
  for (const { name, filter, action } of rules) {
    try {
      if ((action === null && plain) || !matches(filter, message, shared)) continue;
      if (action === null) plain = true;
      else changed.push({ message: acted(message, name, action) });
    } catch (error_) {
      if (!(error_ instanceof RuleEvaluationError)) throw error_;
      error ??= `Rule '${name}': ${error_.message}`;
    }
  }
  return [...(plain ? [{ message }] : []), ...changed, ...(error ? [{ message, error }] : [])];
}
// The steps run in order, each over the properties as the earlier ones left them.
function acted(message, rule, action) {
  let current = message;
  for (const step of sqlAction(action)) current = changedMessage(current, step(viewOf(current)));
  return changedMessage(current, { name: 'RuleName', value: rule });
}

// --- Management requests
const text = (value, label) => {
  if (typeof value !== 'string' || !value) throw invalid(`${label} must be text.`);
  return value;
};
/** The name in a rule request's body. */
export function ruleName(body) {
  const name = text(body['rule-name'], 'rule-name');
  if (name.length > 50) throw invalid('A rule name has at most 50 characters.');
  return name;
}
function correlationFilter(value, raw) {
  const fields = {};
  for (const [wire, name] of CORRELATION) if (value[wire] != null) fields[name] = String(value[wire]);
  const map = rawEntries(raw).find(([name]) => name === 'properties')?.[2];
  const entries = map && decode(map)[0] ? rawEntries(map) : [];
  const properties = Object.fromEntries(entries.map(([name, , item]) => [name, item.toString('base64')]));
  if (!Object.keys({ ...fields, ...properties }).length)
    throw invalid('A correlation filter names at least one property.');
  return { type: 'correlation', fields, properties };
}
function filterOf(description, raw) {
  const sql = description['sql-filter'],
    correlation = description['correlation-filter'];
  if (correlation && !sql)
    return correlationFilter(correlation, rawEntries(raw).find(([name]) => name === 'correlation-filter')[2]);
  if (!sql || correlation) throw invalid('A rule has either an SQL filter or a correlation filter.');
  const expression = text(sql.expression, 'The SQL filter');
  sqlFilter(expression); // refuses wrong syntax now, not at the first message
  return { type: 'sql', expression };
}
/** An add request's body, decoded and as bytes → a rule. */
export function ruleOf(body, rawBody, createdOn) {
  const description = body['rule-description'];
  if (!description || typeof description !== 'object') throw invalid('rule-description is missing.');
  const raw = rawEntries(rawBody).find(([name]) => name === 'rule-description')[2];
  const action = description['sql-rule-action']?.expression || null;
  if (action !== null) sqlAction(text(action, 'The SQL action'));
  return { name: ruleName(body), filter: filterOf(description, raw), action, createdOn };
}
/** The rules after one is added; a name is taken once. */
export function withRule(rules, rule) {
  if (rules.some(({ name }) => name.toLowerCase() === rule.name.toLowerCase()))
    throw new ServiceBusError('EntityExists', `The rule '${rule.name}' already exists.`);
  if (rules.length >= MAX_RULES) throw invalid(`A subscription has at most ${MAX_RULES} rules.`);
  return [...rules, rule];
}
export function withoutRule(rules, name) {
  const left = rules.filter((rule) => rule.name.toLowerCase() !== name.toLowerCase());
  if (left.length === rules.length)
    throw new ServiceBusError('EntityNotFound', `The messaging entity '${name}' could not be found.`);
  return left;
}

function filterValue({ type, expression, fields, properties }) {
  if (type === 'sql') return described(LIST.sql, [expression, int(COMPATIBILITY_LEVEL)]);
  if (type !== 'correlation') return described(LIST[type], []);
  return described(LIST.correlation, [
    ...CORRELATION.map(([, name]) => fields[name] ?? null),
    // The official clients read the properties as a map and fail on null, so a filter without any has an empty one.
    new Map(Object.entries(properties).map(([name, value]) => [name, encoded(Buffer.from(value, 'base64'))])),
  ]);
}
/** A rule as the described list that a list request answers. */
export const ruleValue = ({ name, filter, action, createdOn }) => ({
  'rule-description': described(LIST.rule, [
    filterValue(filter),
    action === null ? described(LIST.noAction, []) : described(LIST.action, [action, int(COMPATIBILITY_LEVEL)]),
    name,
    new Date(createdOn ?? 0),
  ]),
});
