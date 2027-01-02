// A local Azure Functions host for built .NET isolated-worker projects. The project's own program runs unchanged: this
// process speaks the Functions host's side of the worker protocol, listens for HTTP triggers, runs timers on request or at
// an interval, and dispatches Service Bus triggers and outputs.
import fs from 'node:fs';
import http from './node-builtins.mjs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { buildStartupHook, functionsApp, outputMask } from './functions-app.mjs';
import {
  amqp,
  dataBody,
  decodeAmqpMap,
  decodeAmqpMessage,
  encodeAmqpMessage,
  jsonValue,
  messageBody,
} from './functions-amqp.mjs';
import { createLocalDispatcher, entityPath } from './functions-dispatcher.mjs';
import { challenge, createTokenCheck, identityHeaders, withoutIdentity } from './functions-auth.mjs';
import { applyCors, httpRoute, refusedCaller, runHttpFunction, traceContext } from './functions-http.mjs';
import { findRoute } from './functions-routes.mjs';
import { decodeMessage, encodeMessage, typedData } from './functions-protobuf.mjs';
import { GRPC, grpcError } from './functions-rpc.mjs';
import { startFunctionsWorker } from './functions-worker.mjs';
import { serviceClientEnvironment } from './service-client.mjs';
import { loopbackName } from './loopback-url.mjs';
import { keepIdleConnections } from './idle-connections.mjs';
import { isAlive } from '../../lense/process-identity.mjs';

// Named by this host for its worker, or belonging to this process only.
const HOST_OWNED = new Set(['PORT', 'MIRAGE_CSRF', 'FUNCTIONS_WORKER_RUNTIME', 'FUNCTIONS_APPLICATION_DIRECTORY']);
const TRIGGERS = new Set(['httptrigger', 'timertrigger', 'servicebustrigger']);
const OUTPUTS = new Set(['http', 'servicebus']);
const LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'critical'];
const SETTLEMENT = '/Settlement/';
const DEFAULT_CONCURRENCY = 16;
const DEFAULT_BATCH = 1000;
const DEFAULT_RENEW_MS = 300_000;
const DEFAULT_BODY_LIMIT = 104_857_600; // FUNCTIONS_REQUEST_BODY_SIZE_LIMIT in Azure
const POLL_MS = 25;
const MAX_ADMIN_BODY = 1024 * 1024;

const kind = (binding) => binding.type.toLowerCase();
const isInput = (binding) => (binding.direction ?? 'in').toLowerCase() === 'in';

/** Reads a worker's function list: its trigger, its outputs and why it cannot run here, if it cannot. */
function describeFunction({ id, name, bindings, error }, setting) {
  const resolve = (value) =>
    typeof value === 'string'
      ? value.replaceAll(/%([^%]+)%/g, (_, key) => {
          const found = setting(key);
          if (!found) throw new Error(`the setting ${key} is not defined`);
          return found;
        })
      : value;
  const trigger = bindings.find((binding) => kind(binding).endsWith('trigger'));
  // A disabled function has no route and no trigger, but runs through /admin/functions/<name>.
  const disabled = /^(?:true|1)$/i.test(setting(`AzureWebJobs.${name}.Disabled`) ?? '');
  const fn = { id, name, bindings, trigger, disabled, error };
  if (error) return fn;
  try {
    const supported = (binding) =>
      binding === trigger ? TRIGGERS.has(kind(binding)) : !isInput(binding) && OUTPUTS.has(kind(binding));
    const unsupported = bindings.find((binding) => !supported(binding));
    if (!trigger) throw new Error('it has no trigger');
    if (unsupported) throw new Error(`the local host does not run ${unsupported.type} bindings`);
    if (trigger.isSessionsEnabled) throw new Error('the local host does not run Service Bus sessions');
    fn.bindings = bindings.map((binding) =>
      Object.fromEntries(Object.entries(binding).map(([key, value]) => [key, resolve(value)])),
    );
    fn.trigger = fn.bindings[bindings.indexOf(trigger)];
  } catch (error_) {
    fn.error = error_.message;
  }
  return fn;
}

// A .NET Guid's bytes: the first three groups are little-endian.
function guidBytes(guid) {
  const bytes = Buffer.from(guid.replaceAll('-', ''), 'hex');
  return Buffer.concat([
    bytes.subarray(0, 4).reverse(),
    bytes.subarray(4, 6).reverse(),
    bytes.subarray(6, 8).reverse(),
    bytes.subarray(8),
  ]);
}
const NEVER = 253402300799999; // DateTimeOffset.MaxValue, which a message without a time to live reports.

/** The message as its receiver sees it, encoded for a ServiceBusReceivedMessage parameter. */
function receivedMessage(message) {
  const annotations = {
    ...message.annotations,
    'x-opt-sequence-number': amqp('long', message.sequenceNumber),
    'x-opt-enqueued-time': amqp('timestamp', message.enqueuedTime),
    'x-opt-locked-until': amqp('timestamp', message.lockedUntil ?? NEVER),
  };
  return Buffer.concat([guidBytes(message.lockToken), encodeAmqpMessage({ ...message, annotations })]);
}
const bindingData = (message) => ({
  version: '1.0',
  source: 'AzureServiceBusReceivedMessage',
  contentType: 'application/octet-stream',
  content: receivedMessage(message),
});

/** The binding data of a message that FunctionContext.BindingContext.BindingData shows. */
function triggerValues(message) {
  const text = (name) => message.properties[name]?.value;
  const expires = message.ttl === undefined ? NEVER : message.enqueuedTime + message.ttl;
  const enqueued = new Date(message.enqueuedTime).toISOString();
  const properties = Object.fromEntries(
    Object.entries(message.applicationProperties).map(([key, value]) => [key, jsonValue(value)]),
  );
  return {
    DeliveryCount: message.deliveryCount,
    LockToken: message.lockToken,
    ExpiresAtUtc: new Date(expires).toISOString(),
    ExpiresAt: new Date(expires).toISOString(),
    EnqueuedTimeUtc: enqueued,
    EnqueuedTime: enqueued,
    MessageId: text('messageId'),
    ContentType: text('contentType'),
    ReplyTo: text('replyTo'),
    SequenceNumber: message.sequenceNumber,
    To: text('to'),
    Subject: text('subject'),
    Label: text('subject'),
    CorrelationId: text('correlationId'),
    ApplicationProperties: properties,
    UserProperties: properties,
    SessionId: text('sessionId'),
    ReplyToSessionId: text('replyToSessionId'),
    PartitionKey: message.annotations?.['x-opt-partition-key']?.value,
  };
}
function triggerMetadata(messages, many) {
  const rows = messages.map(triggerValues);
  const entries = Object.keys(rows[0]).map((name) =>
    many ? [name + 'Array', rows.map((row) => row[name] ?? null)] : [name, rows[0][name]],
  );
  return Object.fromEntries(
    entries.filter(([, value]) => value !== undefined).map(([name, value]) => [name, typedData(value)]),
  );
}

/** The trigger parameter's value: SDK messages, bytes or text, one or many. */
function triggerInput(binding, messages) {
  const many = (binding.cardinality ?? 'One').toLowerCase() === 'many';
  if (/^true$/i.test(binding.properties?.supportsDeferredBinding ?? '')) {
    const data = messages.map(bindingData);
    return many ? { collectionModelBindingData: { modelBindingData: data } } : { modelBindingData: data[0] };
  }
  const bodies = messages.map(messageBody);
  if ((binding.dataType ?? '').toLowerCase() === 'binary')
    return many ? { collectionBytes: { bytes: bodies } } : { bytes: bodies[0] };
  const texts = bodies.map((body) => body.toString('utf8'));
  return many ? { collectionString: { string: texts } } : { string: texts[0] };
}

/** The messages a Service Bus output binding sends: one per value, one per element of an array. */
export function outputMessages(data) {
  if (!data) return [];
  const message = (body, contentType) => ({
    properties: {
      messageId: amqp('string', randomUUID().replaceAll('-', '')),
      contentType: amqp('symbol', contentType),
    },
    applicationProperties: {},
    annotations: {},
    body: dataBody(body),
  });
  const text = (value) => message(Buffer.from(value, 'utf8'), 'text/plain');
  const bytes = data.bytes ?? data.stream;
  if (bytes) return [message(bytes, 'application/octet-stream')];
  if (data.string !== undefined) return data.string === '' ? [] : [text(data.string)];
  if (data.collectionString) return data.collectionString.string.map(text);
  if (data.collectionBytes) return data.collectionBytes.bytes.map((item) => message(item, 'application/octet-stream'));
  const numbers =
    data.collectionSint64?.sint64 ??
    data.collectionDouble?.double ??
    [data.int ?? data.double].filter((n) => n != null);
  if (numbers.length) return numbers.map((n) => message(Buffer.from(String(n)), 'application/json'));
  if (data.json === undefined) return [];
  // Numbers keep the text the function wrote, also beyond JavaScript's range.
  const value = JSON.parse(data.json, (_key, item, { source }) =>
    typeof item === 'number' ? JSON.rawJSON(source) : item,
  );
  const json = (item) =>
    typeof item === 'string' ? text(item) : message(Buffer.from(JSON.stringify(item), 'utf8'), 'application/json');
  return (Array.isArray(value) ? value : [value]).filter((item) => item !== null).map(json);
}

function lengthPrefixed(bytes) {
  const items = [];
  for (let at = 0; at < bytes.length;) {
    const end = at + 4 + bytes.readUInt32BE(at);
    if (end > bytes.length) throw new Error('A message of the batch is truncated.');
    items.push(bytes.subarray(at + 4, end));
    at = end;
  }
  return items;
}

/** Waits for the worker's own web server, which starts beside its connection to this host. */
async function listening(uri, stopped) {
  const { hostname, port } = new URL(uri);
  for (;;) {
    const answered = await new Promise((resolve) => {
      const socket = net.connect(Number(port), hostname);
      socket.once('connect', () => resolve(true)).once('error', () => resolve(false));
      socket.once('connect', () => socket.destroy());
    });
    if (answered) return;
    if (stopped()) throw new Error('The worker ended before its web server answered.');
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

const REFUSED = {
  host: 'The local Functions host answers only under localhost, 127.0.0.1 or [::1].',
  page: 'The local Functions host does not answer web pages of other sites. --cors, or Host.CORS in local.settings.json, names exceptions.',
};
/** Administration paths answer local tools only: not a page of another origin, nor a name that resolves to loopback. */
function administrator({ headers }) {
  if (!loopbackName(headers.host)) return false;
  if (headers.origin && headers.origin !== `http://${headers.host}`) return false;
  return !['cross-site', 'same-site'].includes(headers['sec-fetch-site']);
}
const sendJson = (response, status, value) =>
  response
    .writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    .end(JSON.stringify(value));

function refuse(response, error) {
  if (response.headersSent) return response.destroy();
  const status = error.status ?? (error instanceof URIError ? 400 : 500);
  return sendJson(response, status, { error: status === 500 ? 'The local Functions host failed.' : error.message });
}

async function adminInput(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_ADMIN_BODY) throw Object.assign(new Error('The request body is too large.'), { status: 413 });
    chunks.push(chunk);
  }
  if (!size) return '';
  try {
    const { input = '' } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return typeof input === 'string' ? input : JSON.stringify(input);
  } catch {
    throw Object.assign(new Error('The request body must be JSON such as {"input":"text"}.'), { status: 400 });
  }
}

const WORK_PREFIX = 'paqvilo-functions-';
/** A private folder for the startup hook. Its name holds the PID, by which a later start removes what a killed host left. */
function workFolder(parent = os.tmpdir()) {
  for (const name of fs.readdirSync(parent)) {
    const pid = Number(/^paqvilo-functions-(\d+)-/.exec(name)?.[1] ?? 0);
    if (!pid || isAlive(pid)) continue;
    try {
      fs.rmSync(path.join(parent, name), { recursive: true, force: true });
    } catch {
      // Another user's folder, or one whose worker is still ending.
    }
  }
  return fs.mkdtempSync(path.join(parent, `${WORK_PREFIX}${process.pid}-`));
}

/** A TimeSpan of host.json, `hh:mm:ss` or `d.hh:mm:ss`, in milliseconds. */
function timeSpan(text, fallback) {
  const parts = /^(?:(\d+)\.)?(\d{1,2}):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(text ?? '');
  if (!parts) return fallback;
  const [days, hours, minutes, seconds] = parts.slice(1).map((part) => Number(part ?? 0));
  return (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000;
}

/** How the worker process starts: the project's settings below the environment, and the startup hook. */
function workerLaunch({ app, env, hook, later, services }) {
  const child = Object.fromEntries(
    Object.entries({ ...app.values, ...env }).filter(([key]) => !HOST_OWNED.has(key.toUpperCase())),
  );
  const program =
    app.executable === 'dotnet' ? { command: hook.dotnet, args: [app.worker] } : { command: app.executable, args: [] };
  return {
    ...program,
    cwd: app.root,
    env: {
      ...child,
      FUNCTIONS_WORKER_RUNTIME: 'dotnet-isolated',
      FUNCTIONS_APPLICATION_DIRECTORY: app.root,
      AZURE_FUNCTIONS_ENVIRONMENT: child.AZURE_FUNCTIONS_ENVIRONMENT ?? 'Development',
      DOTNET_STARTUP_HOOKS: [child.DOTNET_STARTUP_HOOKS, hook.file].filter(Boolean).join(path.delimiter),
      ...(later && { DOTNET_ROLL_FORWARD: 'Major' }),
      ...(services && { PAQVILO_FUNCTIONS_SERVICES: path.resolve(services) }),
    },
  };
}

function requireTimers(functions, names) {
  const isTimer = (fn) => fn.trigger && kind(fn.trigger) === 'timertrigger';
  const timers = new Set(functions.filter(isTimer).map((fn) => fn.name));
  const unknown = names.find((name) => !timers.has(name));
  if (unknown) throw new Error(`The project has no timer function named ${unknown}.`);
}
function requireSubscriptions(functions, names) {
  const triggers = functions.map((fn) => fn.trigger).filter((trigger) => trigger?.subscriptionName);
  const known = new Set(
    triggers.map(({ topicName: topic, subscriptionName }) =>
      entityPath({ topic, subscription: subscriptionName.split('/')[0] }),
    ),
  );
  const unknown = names.find((name) => !known.has(filterPath(name)));
  if (unknown) throw new Error(`The project has no Service Bus trigger on the subscription ${unknown}.`);
}
/** The entity path of a filter's `topic/subscription`. */
function filterPath(name) {
  const [topic, subscription] = name.split('/');
  return entityPath({ topic, subscription });
}

function assertServiceAssembly(file) {
  if (file && !fs.existsSync(file)) throw new Error(`The service override assembly ${file} does not exist.`);
}

function corsSettings(app, given) {
  const cors = { ...app.cors, ...given };
  const origins = String(cors.origins ?? '').split(',');
  // The project's own Host.CORS counts too: with the wildcard every page could call with the visitor's cookies.
  if (cors.credentials && origins.some((origin) => origin.trim() === '*'))
    throw new Error('CORS credentials need the origins by name: the allowed origins must not hold *.');
  return cors;
}

/**
 * Starts the host and resolves once every function is loaded and the port answers.
 *
 * @param {object} options
 * @param {string} options.app build output folder of the isolated-worker project
 * @param {number} [options.port] loopback port of the HTTP triggers (0 chooses one)
 * @param {Record<string, number>} [options.timers] function name to an interval in milliseconds; other timers run on request
 * @param {Record<string, string>} [options.filters] `topic/subscription` to the only `To` value the subscription receives
 * @param {{ origins?: string, credentials?: boolean, exposed?: string[] }} [options.cors] `origins` (comma-separated) and
 *   `credentials` take the place of Host.CORS and Host.CORSCredentials; `exposed` names response headers for pages to read
 * @param {{ authority: string, issuers?: string[], audiences?: string[] }} [options.auth] HTTP functions run only with an access
 *   token of this local authority (createTokenCheck)
 * @param {string} [options.services] assembly with a static ConfigureLocalServices(IServiceCollection) method
 * @param {string} [options.serviceClient] origin of the local Dataverse API that ServiceClient connection strings reach
 * @param {(context: object) => object | Promise<object>} [options.createDispatcher] another broker in place of the in-process one. The
 *   project's own ServiceBusClient registrations are left alone, unless the broker names a `connectionString` for them.
 * @param {Function} [options.prepareHook] test seam: supplies the compiled startup hook
 * @param {Function} [options.startWorker] test seam: starts the worker process
 * @param {(level: string, text: string) => void} [options.log]
 * @param {(error: Error) => void} [options.onExit] the worker ended by itself, or the broker was lost
 * @param {AbortSignal} [options.signal] ends a start that has not finished
 */
export async function startFunctionsHost({
  app: directory,
  port = 0,
  env = process.env,
  timers = {},
  filters = {},
  maxDeliveryCount = 10,
  cors: givenCors = {},
  auth,
  services,
  serviceClient,
  createDispatcher,
  prepareHook = buildStartupHook,
  startWorker = startFunctionsWorker,
  log: write = () => {},
  onExit = () => {},
  signal,
}) {
  signal?.throwIfAborted();
  const app = functionsApp(directory);
  const cors = corsSettings(app, givenCors);
  const settings = { ...app.values, ...env };
  const names = new Map(Object.keys(settings).map((key) => [key.toUpperCase(), key]));
  const setting = (name) => settings[name] ?? settings[names.get(name.toUpperCase())];
  assertServiceAssembly(services);

  // The startup hook's client reaches this process through an address that no other program can guess.
  const access = randomBytes(24).toString('hex');
  const masked = outputMask(settings, { declared: app.values, more: [access] });
  const maskedError = (error) => {
    const message = masked(error.message);
    return message === error.message ? error : new Error(message);
  };
  const log = (level, text) => write(level, masked(text));
  const checkToken = auth && createTokenCheck(auth, { log });
  const bodyLimit = Number(setting('FUNCTIONS_REQUEST_BODY_SIZE_LIMIT')) || DEFAULT_BODY_LIMIT;

  // Ends the host when something it depends on is gone; before it is ready, the start fails with the same error.
  let lost = null,
    ready = false;
  const starting = new AbortController();
  const fail = (error) => {
    lost ??= error;
    // The first loss is what ended the host, also when closing the rest fails.
    if (!ready) {
      starting.abort(lost);
      return;
    }
    const report = () => onExit(maskedError(lost));
    close().then(report, report);
  };
  // Follows `signal` until the host is ready: what is open then ends through close().
  const stopStart = () => starting.abort(signal.reason);
  signal?.addEventListener('abort', stopStart, { once: true });
  const startEnded = new Promise((_resolve, reject) => {
    starting.signal.addEventListener('abort', () => reject(starting.signal.reason), { once: true });
  });
  startEnded.catch(() => {}); // Seen by the step of the start that waits.
  const localDispatcher = () =>
    createLocalDispatcher({
      maxDeliveryCount,
      filters: new Map(Object.entries(filters).map(([name, to]) => [filterPath(name), to])),
    });
  const work = workFolder();
  const intervals = [];
  const running = new Map();
  let invocations = 0;
  let dispatcher = null,
    worker = null,
    server = null,
    functions = [],
    closing;

  const settledByFunction = new Set();
  const settlement = (action) => async (bytes) => {
    const request = decodeMessage('SettleRequest', bytes);
    try {
      await dispatcher.settle(request.lockToken, action, {
        properties: decodeAmqpMap(request.propertiesToModify),
        reason: request.deadLetterReason?.value,
        description: request.deadLetterErrorDescription?.value,
      });
      if (action !== 'renew') settledByFunction.add(request.lockToken);
    } catch (error) {
      throw grpcError(GRPC.FAILED_PRECONDITION, error.message);
    }
    return encodeMessage('Empty', {});
  };
  const calls = {
    [SETTLEMENT + 'Complete']: settlement('complete'),
    [SETTLEMENT + 'Abandon']: settlement('abandon'),
    [SETTLEMENT + 'Deadletter']: settlement('deadLetter'),
    [SETTLEMENT + 'Defer']: settlement('defer'),
    [SETTLEMENT + 'RenewMessageLock']: settlement('renew'),
  };
  // The startup hook's ServiceBusClient.
  const posts = {
    [`/${access}/send`]: async (entity, body) =>
      JSON.stringify(
        await dispatcher.send(
          entity,
          lengthPrefixed(body).map((bytes) => decodeAmqpMessage(bytes)),
        ),
      ),
    [`/${access}/cancel`]: async (entity, body) => {
      await dispatcher.cancel(entity, JSON.parse(body.toString('utf8')));
      return '[]';
    },
  };

  async function invoke(fn, payload) {
    running.set(fn.name, (running.get(fn.name) ?? 0) + 1);
    invocations++;
    log('info', `Executing ${fn.name}`);
    try {
      const result = await worker.invoke(fn.id, payload);
      for (const binding of fn.bindings.filter((item) => kind(item) === 'servicebus')) {
        const data =
          binding.name === '$return'
            ? result.returnValue
            : result.outputData.find((item) => item.name === binding.name)?.data;
        const messages = outputMessages(data);
        if (messages.length)
          await dispatcher.send(binding.queueOrTopicName, messages, { connection: binding.connection });
      }
      log('info', `Executed ${fn.name}`);
      return result;
    } catch (error) {
      log('error', `Failed ${fn.name}: ${error.message}`);
      throw error;
    } finally {
      running.set(fn.name, running.get(fn.name) - 1);
    }
  }

  const lastRuns = new Map();
  function runTimer(fn) {
    const now = new Date();
    const every = timers[fn.name];
    const info = {
      Schedule: { AdjustForDST: true },
      ScheduleStatus: {
        Last: lastRuns.get(fn.name) ?? '0001-01-01T00:00:00',
        Next: every ? new Date(now.getTime() + every).toISOString() : '0001-01-01T00:00:00',
        LastUpdated: lastRuns.get(fn.name) ?? '0001-01-01T00:00:00',
      },
      IsPastDue: false,
    };
    lastRuns.set(fn.name, now.toISOString());
    return invoke(fn, {
      inputData: [{ name: fn.trigger.name, data: { json: JSON.stringify(info) } }],
      traceContext: traceContext(),
    });
  }

  /**
   * Runs a timer at an interval, never twice at once. As in Azure, a run that took longer than the interval is followed by
   * the next one immediately (https://learn.microsoft.com/azure/azure-functions/functions-bindings-timer).
   */
  function repeat(fn, every) {
    let open = false,
      due = false;
    const ended = () => {
      open = false;
      if (due && !closing) tick();
    };
    const tick = () => {
      due = open;
      if (open) return;
      open = true;
      runTimer(fn).then(ended, ended); // Failures are reported by invoke.
    };
    return setInterval(tick, every);
  }

  const messagePayload = (fn, messages) => ({
    inputData: [{ name: fn.trigger.name, data: triggerInput(fn.trigger, messages) }],
    triggerMetadata: triggerMetadata(messages, (fn.trigger.cardinality ?? '').toLowerCase() === 'many'),
    traceContext: traceContext(),
  });
  const hostBus = app.host.extensions?.serviceBus ?? {};
  async function subscribe(fn) {
    const { trigger } = fn;
    const many = (trigger.cardinality ?? '').toLowerCase() === 'many';
    const autoComplete = trigger.autoCompleteMessages ?? hostBus.autoCompleteMessages ?? true;
    const subscription = {
      queue: trigger.queueName,
      topic: trigger.topicName,
      subscription: trigger.subscriptionName,
      connection: trigger.connection,
      maxMessages: many ? (hostBus.maxMessageBatchSize ?? DEFAULT_BATCH) : 1,
      concurrency: many ? 1 : (hostBus.maxConcurrentCalls ?? DEFAULT_CONCURRENCY),
      renewMs: timeSpan(hostBus.maxAutoLockRenewalDuration, DEFAULT_RENEW_MS),
      failed: (error) => log('error', `Service Bus trigger of ${fn.name}: ${error.message}`),
      async handler(messages) {
        const succeeded = await invoke(fn, messagePayload(fn, messages)).then(
          () => true,
          () => false,
        );
        for (const { lockToken } of messages) {
          if (settledByFunction.delete(lockToken)) continue;
          // With manual settlement a message the function left alone stays with the dispatcher, which returns it.
          if (succeeded && !autoComplete) continue;
          try {
            await dispatcher.settle(lockToken, succeeded ? 'complete' : 'abandon');
          } catch (error) {
            if (!closing) log('warn', `A message of ${fn.name} was not settled: ${error.message}`);
          }
        }
      },
    };
    try {
      await dispatcher.subscribe(subscription);
    } catch (error) {
      throw new Error(`Service Bus trigger of ${fn.name}: ${error.message}`, { cause: error });
    }
  }

  const busyFunctions = () => Object.fromEntries([...running].filter(([, count]) => count > 0));
  async function state() {
    // Before the bus as well: a function that sends its last message and ends between the two readings was not idle.
    const before = Object.keys(busyFunctions()).length;
    const bus = await dispatcher.idle();
    const functions = busyFunctions();
    // Two idle readings with the same count mean that nothing ran between them (companion-settle.mjs).
    return { ...bus, idle: bus.idle && !before && !Object.keys(functions).length, functions, invocations };
  }
  /**
   * Waits until nothing runs or waits for a function, or until `signal` aborts; returns the last state it read. A reading of
   * the bus that is still open then is not waited for: without an earlier one the state has no `entities`.
   */
  async function drain(signal) {
    const aborted = new Promise((resolve) => {
      if (signal.aborted) resolve(null);
      else signal.addEventListener('abort', () => resolve(null), { once: true });
    });
    let last = null;
    while (!signal.aborted) {
      const current = await Promise.race([state(), aborted]);
      if (current?.idle) return current;
      last = current ?? last;
      await delay(POLL_MS, undefined, { signal }).catch(() => {}); // It rejects only when the signal aborts.
    }
    return last ?? { idle: false, functions: busyFunctions(), invocations };
  }

  /** Drains for at most `seconds`, or until the caller leaves. No time to wait asks for one reading, as GET does. */
  function drainFor(seconds, response) {
    if (seconds === 0) return state();
    const gone = new AbortController();
    response.once('close', () => gone.abort());
    return drain(AbortSignal.any([gone.signal, AbortSignal.timeout(Math.ceil(seconds * 1000))]));
  }

  /** Runs a timer, or a Service Bus function with `input` as the message body, without waiting for its result. */
  function start(fn, input) {
    if (kind(fn.trigger) === 'timertrigger') return runTimer(fn);
    const message = {
      properties: { messageId: amqp('string', randomUUID().replaceAll('-', '')) },
      applicationProperties: {},
      annotations: {},
      body: dataBody(Buffer.from(input, 'utf8')),
      deliveryCount: 1,
      sequenceNumber: 0,
      enqueuedTime: Date.now(),
      lockToken: randomUUID(),
    };
    return invoke(fn, messagePayload(fn, [message]));
  }
  const listed = (fn) => ({
    name: fn.name,
    trigger: fn.trigger?.type ?? null,
    ...(fn.route && {
      route: '/' + fn.route.template.template,
      methods: fn.route.methods,
      authLevel: fn.trigger.authLevel,
    }),
    ...(fn.disabled && { disabled: true }),
    ...(timers[fn.name] && { intervalMs: timers[fn.name] }),
    ...(fn.error && { error: fn.error }),
  });

  async function administration(request, response, url) {
    if (!administrator(request)) return sendJson(response, 403, { error: 'Administration is limited to local tools.' });
    const at = `${request.method} ${url.pathname}`;
    if (at === 'GET /admin/host/status') return sendJson(response, 200, { state: 'Running', processId: worker.pid });
    if (at === 'GET /admin/functions') return sendJson(response, 200, functions.map(listed));
    if (at === 'GET /admin/drain') return sendJson(response, 200, await state());
    if (at === 'POST /admin/drain') {
      const seconds = Number(url.searchParams.get('timeoutSeconds') ?? 60);
      if (!(seconds >= 0 && seconds <= 3600))
        return sendJson(response, 400, { error: 'timeoutSeconds must be from 0 to 3600.' });
      const result = await drainFor(seconds, response);
      return sendJson(response, result.idle ? 200 : 504, result);
    }
    const name = /^POST \/admin\/functions\/([^/]+)$/.exec(at)?.[1];
    const fn = name && functions.find((item) => item.name.toLowerCase() === decodeURIComponent(name).toLowerCase());
    if (!fn) return sendJson(response, 404, { error: 'Not found.' });
    if (fn.error) return sendJson(response, 409, { error: `${fn.name} cannot run: ${fn.error}` });
    if (kind(fn.trigger) === 'httptrigger')
      return sendJson(response, 400, { error: `Call ${fn.name} through its route.` });
    const input = await adminInput(request);
    start(fn, input).catch(() => {}); // Reported by invoke.
    return response.writeHead(202).end();
  }

  async function answer(request, response) {
    const refused = refusedCaller(cors, request);
    if (refused) return sendJson(response, 403, { error: REFUSED[refused] });
    const url = URL.parse(`http://${request.headers.host ?? '127.0.0.1'}${request.url}`);
    if (!url) return sendJson(response, 400, { error: 'The request address is not valid.' });
    if (applyCors(cors, request, response)) return;
    if (url.pathname === '/admin' || url.pathname.startsWith('/admin/')) return administration(request, response, url);
    const routes = functions.filter((fn) => fn.route).map((fn) => ({ ...fn.route, fn }));
    const found = findRoute(routes, request.method, url.pathname);
    // Mirage and people ask here whether the host runs, so it needs no token.
    if (!found && url.pathname === '/' && ['GET', 'HEAD'].includes(request.method))
      return response.writeHead(200, { 'content-type': 'text/plain' }).end('The local Functions host is running.\n');
    const checked = await checkToken?.(request.headers.authorization);
    // A caller that left while the keys were read is gone for good: nothing later would hear of it.
    if (response.destroyed) return;
    if (checked && !checked.claims) return challenge(response, checked.refused);
    if (found) {
      const { capabilities } = worker;
      const failed = (fn, error) => log('error', `The request to ${fn.name} failed: ${error.message}`);
      return runHttpFunction({
        ...found,
        request,
        // Without the gate they pass: a test may state an identity by hand.
        headers: checked ? withoutIdentity(request.headers) : request.headers,
        identity: checked && identityHeaders(checked.claims),
        response,
        url,
        capabilities,
        invoke,
        failed,
        limit: bodyLimit,
      });
    }
    return response.writeHead(404, { 'content-length': '0' }).end();
  }

  const close = () =>
    (closing ??= (async () => {
      for (const timer of intervals) clearInterval(timer);
      if (server) {
        const stopped = new Promise((resolve) => server.close(resolve));
        server.closeAllConnections();
        await stopped;
      }
      try {
        await dispatcher?.close();
      } finally {
        try {
          await worker?.close();
        } finally {
          fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        }
      }
    })());

  try {
    dispatcher = createDispatcher
      ? await createDispatcher({ app, setting, maxDeliveryCount, filters, log, failed: fail, signal: starting.signal })
      : localDispatcher();
    const hook = prepareHook(app, work);
    const later = !setting('DOTNET_ROLL_FORWARD') && hook.later;
    if (later)
      log(
        'warn',
        `The project targets ${later.name} ${later.version}, which is not installed. It runs on ${later.found}.`,
      );
    const workerEnv = serviceClient
      ? serviceClientEnvironment(settings, { origin: serviceClient, into: work, label: '--service-client' })
      : env;
    worker = await startWorker({
      appRoot: app.root,
      calls,
      posts,
      launch: workerLaunch({ app, env: workerEnv, hook, later, services }),
      signal: starting.signal,
      endpoint(uri) {
        const address = createDispatcher ? dispatcher.connectionString : `${uri}/${access}/`;
        return address ? { PAQVILO_FUNCTIONS_SERVICE_BUS: address } : {};
      },
      onLog({ output, category, level = 0, message, exception }) {
        if (output !== undefined) return log('output', output);
        const text = [[category, message].filter(Boolean).join(': '), exception?.message].filter(Boolean).join('\n');
        if (text) log(LEVELS[level] ?? 'info', text);
      },
      onExit: fail,
    });
    functions = worker.functions.map(({ error, ...item }) =>
      describeFunction({ ...item, error: error && masked(error) }, setting),
    );
    requireTimers(functions, Object.keys(timers));
    const enabled = (type) => functions.filter((fn) => !fn.error && !fn.disabled && kind(fn.trigger) === type);
    for (const fn of functions.filter((item) => item.error)) log('warn', `${fn.name} is not started: ${fn.error}`);
    requireSubscriptions(functions, Object.keys(filters));
    for (const fn of enabled('httptrigger')) fn.route = httpRoute(fn, app.host);
    if (worker.capabilities.HttpUri) await listening(worker.capabilities.HttpUri, () => starting.signal.aborted);
    // Together, so that a message sent while the worker started reaches every subscription of its topic.
    await Promise.race([startEnded, Promise.all(enabled('servicebustrigger').map(subscribe))]);
    server = keepIdleConnections(
      http.createServer((request, response) => {
        answer(request, response).catch((error) => refuse(response, error));
      }),
    );
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
    starting.signal.throwIfAborted();
    await Promise.race([startEnded, dispatcher.start?.()]);
    starting.signal.throwIfAborted();
    ready = true;
    signal?.removeEventListener('abort', stopStart);
    for (const fn of functions) if (timers[fn.name]) intervals.push(repeat(fn, timers[fn.name]));
    return { origin: `http://127.0.0.1:${server.address().port}`, functions: functions.map(listed), drain, close };
  } catch (error) {
    signal?.removeEventListener('abort', stopStart);
    const cause = starting.signal.aborted ? starting.signal.reason : error;
    await close().catch((cleanupError) => {
      try {
        log('warn', `Functions host cleanup failed: ${cleanupError.message}`);
      } catch {
        // A failed diagnostic must not replace the startup error either.
      }
    });
    throw maskedError(cause);
  }
}
