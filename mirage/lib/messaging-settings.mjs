// The `providers.messaging` settings contract: validation only, no bus. message-bus.mjs re-exports messagingSettings;
// settings-contracts.mjs registers it on the config-load path.
import { expectedKeys } from './close-matches.mjs';

/** A queue, topic or subscription path a bus accepts. */
export const MESSAGING_ENTITY = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,259}(?:\/[A-Za-z0-9._~-]{1,260}){0,2}$/;
/** The retry policy of a provider that declares none. */
export const DEFAULT_RETRY = Object.freeze({ maxAttempts: 1, backoffMs: Object.freeze([]), deadLetter: true });

const ENTITY_NAME = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,259}$/;
const DEFAULT_MAX_DELIVERY_COUNT = 10; // Service Bus default MaxDeliveryCount
const FILTER_FIELDS = [
  'to',
  'label',
  'correlationId',
  'messageId',
  'replyTo',
  'contentType',
  'sessionId',
  'replyToSessionId',
];
const PROVIDER_ID = /^[a-z][a-z0-9-]{0,63}$/;
const KINDS = new Set(['local-queue', 'servicebus-emulator']);
const PACK_KIND = /^pack:[A-Za-z0-9@._-]+\/[A-Za-z0-9._-]+$/;
const ENV_REFERENCE = /^env:[A-Za-z_]\w{0,127}$/;
const plainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const RETRY_KEYS = ['maxAttempts', 'backoffMs', 'deadLetter'];

function retrySettings(value, label) {
  if (value === undefined) return { ...DEFAULT_RETRY, backoffMs: [] };
  if (!plainObject(value)) throw new Error(`${label} must be an object`);
  for (const key of Object.keys(value))
    if (!RETRY_KEYS.includes(key)) throw new Error(`Unknown ${label} key '${key}'${expectedKeys(RETRY_KEYS)}`);
  const maxAttempts = value.maxAttempts ?? 1,
    backoffMs = value.backoffMs ?? [],
    deadLetter = value.deadLetter ?? true;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 100)
    throw new Error(`${label}.maxAttempts must be an integer from 1 through 100`);
  if (
    !Array.isArray(backoffMs) ||
    backoffMs.length > 32 ||
    backoffMs.some((ms) => !Number.isInteger(ms) || ms < 0 || ms > 86_400_000)
  )
    throw new Error(`${label}.backoffMs must be at most 32 integer delays from 0 through 86400000`);
  if (typeof deadLetter !== 'boolean') throw new Error(`${label}.deadLetter must be a boolean`);
  return { maxAttempts, backoffMs: [...backoffMs], deadLetter };
}

/** Validate and normalise `providers.messaging`. Throws Error naming the label; never echoes a credential value. */
export function messagingSettings(value, label = 'providers.messaging') {
  if (value === undefined) value = {};
  if (!plainObject(value)) throw new Error(`${label} must be an object`);
  const result = {};
  for (const [providerId, provider] of Object.entries(value)) {
    if (providerId === 'endpoints') continue;
    result[providerId] = normalizeMessagingProvider(providerId, provider, label);
  }
  result.local ??= { kind: 'local-queue', retry: retrySettings(undefined) };
  refuseRepeatedEntities(result, label);
  const endpoints = value.endpoints ?? {};
  if (!plainObject(endpoints))
    throw new Error(`${label}.endpoints must map service endpoint ids or names to <provider>/<entity>`);
  result.endpoints = {};
  for (const [key, target] of Object.entries(endpoints)) validateMessagingEndpoint(result, key, target, label);
  return result;
}

function normalizeMessagingProvider(providerId, provider, label) {
  const at = `${label}.${providerId}`;
  if (!PROVIDER_ID.test(providerId))
    throw new Error(`${label} provider ids must be lower-case names (got '${providerId.slice(0, 64)}')`);
  if (!plainObject(provider)) throw new Error(`${at} must be an object`);
  const { kind } = provider;
  if (typeof kind !== 'string' || !(KINDS.has(kind) || PACK_KIND.test(kind)))
    throw new Error(`${at}.kind must be local-queue, servicebus-emulator or pack:<packId>/<name>`);
  const allowed = allowedMessagingKeys(kind);
  for (const key of Object.keys(provider))
    if (!allowed.includes(key)) throw new Error(`Unknown ${at} key '${key}' for kind ${kind}${expectedKeys(allowed)}`);
  const normalized = {
    kind,
    ...(allowed.includes('retry') ? { retry: retrySettings(provider.retry, `${at}.retry`) } : {}),
  };
  applyMessagingProviderOptions(provider, normalized, at, kind);
  return normalized;
}

function allowedMessagingKeys(kind) {
  if (kind === 'local-queue') return ['kind', 'retry', 'lockDurationMs', 'queues', 'topics'];
  if (kind === 'servicebus-emulator') return ['kind', 'connectionString', 'amqpPort'];
  return ['kind', 'retry', 'connectionString'];
}

function applyMessagingProviderOptions(provider, normalized, at, kind) {
  if (provider.amqpPort !== undefined) {
    if (!Number.isInteger(provider.amqpPort) || provider.amqpPort < 1 || provider.amqpPort > 65535)
      throw new Error(`${at}.amqpPort must be an integer from 1 through 65535`);
    normalized.amqpPort = provider.amqpPort;
  }
  if (provider.lockDurationMs !== undefined) normalized.lockDurationMs = lockDuration(provider.lockDurationMs, at);
  if (provider.queues !== undefined)
    normalized.queues = declarations(provider.queues, `${at}.queues`, (queue, name) =>
      receivePolicy(queue, name, ['duplicateDetection']),
    );
  if (provider.topics !== undefined) normalized.topics = declarations(provider.topics, `${at}.topics`, topicSettings);
  if (provider.connectionString !== undefined) {
    if (typeof provider.connectionString !== 'string' || !ENV_REFERENCE.test(provider.connectionString))
      throw new Error(
        `${at}.connectionString must be an env:NAME reference; literal connection strings are not accepted in config`,
      );
    normalized.connectionString = provider.connectionString;
  } else if (kind === 'servicebus-emulator') throw new Error(`${at}.connectionString is required (env:NAME)`);
}

function lockDuration(value, at) {
  if (!Number.isInteger(value) || value < 1000 || value > 300_000)
    throw new Error(`${at}.lockDurationMs must be an integer from 1000 through 300000`);
  return value;
}

function knownKeys(value, allowed, at) {
  for (const key of Object.keys(value))
    if (!allowed.includes(key)) throw new Error(`Unknown ${at} key '${key}'${expectedKeys(allowed)}`);
}

function flag(value, name, at) {
  if (value[name] !== undefined && typeof value[name] !== 'boolean') throw new Error(`${at}.${name} must be a boolean`);
  return value[name] === true ? { [name]: true } : {};
}

// A map of entity names to settings; null or {} takes every default. Service Bus compares entity names without case.
function declarations(value, at, parse) {
  if (!plainObject(value)) throw new Error(`${at} must map names to settings`);
  const seen = new Set();
  const entries = Object.entries(value).map(([name, item]) => {
    if (!ENTITY_NAME.test(name)) throw new Error(`${at} names must be 1-260 letters, digits, '.', '_', '~' or '-'`);
    if (seen.has(name.toLowerCase())) throw new Error(`${at}.${name} is declared twice`);
    seen.add(name.toLowerCase());
    if (item !== null && !plainObject(item)) throw new Error(`${at}.${name} must be an object`);
    return [name, parse(item ?? {}, `${at}.${name}`)];
  });
  return Object.fromEntries(entries);
}

function receivePolicy(value, at, extra) {
  knownKeys(value, ['maxDeliveryCount', 'lockDurationMs', 'deadLetterOnExpiration', 'requiresSession', ...extra], at);
  const maxDeliveryCount = value.maxDeliveryCount ?? DEFAULT_MAX_DELIVERY_COUNT;
  if (!Number.isInteger(maxDeliveryCount) || maxDeliveryCount < 1 || maxDeliveryCount > 2000)
    throw new Error(`${at}.maxDeliveryCount must be an integer from 1 through 2000`);
  return {
    maxDeliveryCount,
    ...(value.lockDurationMs === undefined ? {} : { lockDurationMs: lockDuration(value.lockDurationMs, at) }),
    ...flag(value, 'deadLetterOnExpiration', at),
    ...flag(value, 'requiresSession', at),
    ...flag(value, 'duplicateDetection', at),
  };
}

function topicSettings(value, at) {
  knownKeys(value, ['duplicateDetection', 'subscriptions'], at);
  return {
    ...flag(value, 'duplicateDetection', at),
    subscriptions: declarations(value.subscriptions ?? {}, `${at}.subscriptions`, (subscription, name) => ({
      ...receivePolicy(subscription, name, ['filters']),
      ...(subscription.filters === undefined ? {} : { filters: filterList(subscription.filters, `${name}.filters`) }),
    })),
  };
}

function filterList(value, at) {
  if (!Array.isArray(value) || !value.length || value.length > 100 || !value.every(plainObject))
    throw new Error(`${at} must be a list of 1-100 correlation filters`);
  return value.map((filter, index) => {
    const { properties = {}, ...fields } = filter;
    knownKeys(fields, FILTER_FIELDS, `${at}[${index}]`);
    if (!plainObject(properties) || !Object.keys({ ...fields, ...properties }).length)
      throw new Error(`${at}[${index}] must name at least one field or property`);
    if (Object.values(fields).some((item) => typeof item !== 'string'))
      throw new Error(`${at}[${index}] fields must be strings`);
    if (Object.values(properties).some((item) => !['string', 'number', 'boolean'].includes(typeof item)))
      throw new Error(`${at}[${index}].properties must be strings, numbers or booleans`);
    return { ...fields, ...(Object.keys(properties).length ? { properties: { ...properties } } : {}) };
  });
}

// Every local-queue provider reads one message table, so an entity has one declaration.
function refuseRepeatedEntities(result, label) {
  const owners = new Map();
  for (const [providerId, { queues = {}, topics = {} }] of Object.entries(result))
    for (const name of [...Object.keys(queues), ...Object.keys(topics)]) {
      const key = name.toLowerCase();
      if (owners.has(key))
        throw new Error(
          `${label}.${providerId} declares '${name}', which ${label}.${owners.get(key)} already declares`,
        );
      owners.set(key, providerId);
    }
}

function validateMessagingEndpoint(result, key, target, label) {
  if (!key.trim() || key.length > 200)
    throw new Error(`${label}.endpoints keys must be service endpoint ids or names of at most 200 characters`);
  const slash = typeof target === 'string' ? target.indexOf('/') : -1;
  const providerId = slash > 0 ? target.slice(0, slash) : '',
    entity = slash > 0 ? target.slice(slash + 1) : '';
  if (!Object.hasOwn(result, providerId) || providerId === 'endpoints' || !MESSAGING_ENTITY.test(entity))
    throw new Error(
      `${label}.endpoints.${key.slice(0, 64)} must be <provider>/<entity> naming a declared messaging provider`,
    );
  result.endpoints[key] = target;
}
