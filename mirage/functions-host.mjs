#!/usr/bin/env node
// Runs a built .NET isolated-worker Azure Functions project locally, usually as a Mirage companion service.
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { isEntryPoint } from '../lense/entry-point.mjs';
import { reportCliError } from './cli-output.mjs';
import { isLoopbackOrigin } from './lib/dataverse-settings.mjs';
import { isLoopbackUrl } from './lib/loopback-url.mjs';
import { startFunctionsHost } from './lib/functions-host.mjs';
import { connectRuntimeServiceBus } from './lib/functions-service-bus.mjs';
import { stopOnSignals } from './lib/functions-shutdown.mjs';
import { parseToolArgs } from './tool-options.mjs';
import { assertToolOptions, toolArguments } from './tool-registry.mjs';

const TOOL = 'functions-host';
const RUNTIME_BUS = 'MIRAGE_SERVICEBUS_CONNECTION_STRING'; // set for companion services when the endpoints are on
const DEFAULT_PORT = 7071; // Azure Functions Core Tools' port.
const UNITS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };
const MIN_INTERVAL_MS = 100;
const MAX_INTERVAL_MS = 24 * UNITS.h;

const integer = (option, text, min, max) => {
  const value = Number(text);
  if (!/^\d+$/.test(text) || value < min || value > max)
    throw new Error(`--${option} must be an integer from ${min} to ${max}.`);
  return value;
};
function pairs(option, items = [], read) {
  const result = {};
  for (const item of items) {
    const at = item.indexOf('=');
    const name = item.slice(0, at);
    if (at < 1 || at === item.length - 1) throw new Error(`--${option} needs NAME=VALUE, not "${item}".`);
    if (Object.hasOwn(result, name)) throw new Error(`--${option} names ${name} more than once.`);
    result[name] = read(item.slice(at + 1), name);
  }
  return result;
}
function interval(text, name) {
  const [, count, unit] = /^(\d+)(ms|s|m|h)$/.exec(text) ?? [];
  const value = Number(count) * UNITS[unit];
  if (!(value >= MIN_INTERVAL_MS && value <= MAX_INTERVAL_MS))
    throw new Error(`--timer ${name} needs an interval from 100ms to 24h, such as 30s.`);
  return value;
}
function filter(value, name) {
  if (!/^[^/]+\/[^/]+$/.test(name)) throw new Error(`--to names a subscription as TOPIC/SUBSCRIPTION, not "${name}".`);
  return value;
}
const listed = (text) =>
  text
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
/** The CORS options as startFunctionsHost takes them; one that is not given keeps the setting of the project. */
function corsOptions(values) {
  const cors = {};
  if (values.cors !== undefined) {
    const origins = listed(values.cors);
    // A browser compares the text of its Origin header, so a path or a final slash would never match.
    const wrong = origins.find((origin) => origin !== '*' && URL.parse(origin)?.origin !== origin);
    if (wrong !== undefined || !origins.length)
      throw new Error(`--cors needs origins such as http://127.0.0.1:4300, not "${wrong ?? values.cors}".`);
    cors.origins = origins.join(',');
  }
  if (values['cors-credentials']) cors.credentials = true;
  // App Service refuses credentials beside the wildcard origin: every page could then call with the visitor's cookies.
  if (cors.credentials && cors.origins?.split(',').includes('*'))
    throw new Error('--cors-credentials needs the origins by name: --cors must not hold *.');
  if (values['cors-expose-headers'] !== undefined) {
    cors.exposed = listed(values['cors-expose-headers']);
    const wrong = cors.exposed.find((name) => !/^[\w!#$%&'*+.^`|~-]+$/.test(name));
    if (wrong !== undefined || !cors.exposed.length)
      throw new Error(`--cors-expose-headers needs header names, not "${wrong ?? values['cors-expose-headers']}".`);
  }
  return cors;
}

const AUTH_DETAILS = ['auth-audience', 'auth-authority', 'auth-issuer'];
/** What the authentication gate accepts, or undefined without --auth. */
function authOptions(values, env) {
  if (values.auth === undefined) {
    const unused = AUTH_DETAILS.find((name) => values[name] !== undefined);
    if (unused) throw new Error(`--${unused} needs --auth require.`);
    return undefined;
  }
  if (values.auth !== 'require') throw new Error(`--auth must be require, not "${values.auth}".`);
  const authority = values['auth-authority'] ?? env.MIRAGE_AUTHORITY_URL;
  if (!authority)
    throw new Error(
      '--auth require needs the local authority. Turn on the Dataverse API of the runtime that starts this service, or name it with --auth-authority.',
    );
  const url = URL.parse(authority);
  // The keys are read there, so another machine or a redirect must not be able to supply them.
  if (
    !isLoopbackUrl(authority) ||
    url.protocol !== 'http:' ||
    url.username ||
    !/^\/[\w.-]+\/?$/.test(url.pathname) ||
    url.search
  )
    throw new Error(
      `The authority must be a loopback address with its tenant, such as http://127.0.0.1:9001/TENANT_ID, not "${authority}".`,
    );
  const issuers = listed(values['auth-issuer'] ?? '');
  const wrong = issuers.find((origin) => URL.parse(origin)?.origin !== origin);
  if (wrong !== undefined || (values['auth-issuer'] !== undefined && !issuers.length))
    throw new Error(
      `--auth-issuer needs origins such as https://127.0.0.1:9443, not "${wrong ?? values['auth-issuer']}".`,
    );
  const audiences = listed(values['auth-audience'] ?? '');
  // An empty list would accept every audience, which is not what somebody who gives the option wants.
  if (values['auth-audience'] !== undefined && !audiences.length)
    throw new Error(`--auth-audience needs audiences such as api://orders, not "${values['auth-audience']}".`);
  return { authority, issuers, audiences };
}

function dataverseOrigin(value) {
  const url = URL.parse(value);
  if (url?.protocol !== 'http:' || !isLoopbackOrigin(url.origin) || url.href !== url.origin + '/')
    throw new Error(
      '--service-client must be the http loopback origin of the Dataverse API, such as http://127.0.0.1:9001.',
    );
  return url.origin;
}

/**
 * The connection string of the runtime's Service Bus, or null for the in-process one. A companion service uses the runtime's
 * when it has one, so that plug-ins, flows and functions share their queues.
 */
function runtimeBus(values, env) {
  const choice = values['service-bus'] ?? (env[RUNTIME_BUS] && !values.broker ? 'runtime' : 'in-process');
  if (!['runtime', 'in-process'].includes(choice)) throw new Error('--service-bus must be runtime or in-process.');
  if (values.broker && values['service-bus']) throw new Error('Use either --broker or --service-bus.');
  if (choice === 'in-process') return null;
  if (!env[RUNTIME_BUS])
    throw new Error(
      `--service-bus runtime needs ${RUNTIME_BUS}. Turn on providers.azureEndpoints and start this host as a companion service.`,
    );
  const unused = ['to', 'max-delivery-count'].find((name) => values[name] !== undefined);
  if (unused)
    throw new Error(
      `--${unused} applies to the in-process Service Bus. Set it in providers.messaging, or add --service-bus in-process.`,
    );
  return env[RUNTIME_BUS];
}

/** The host options of a command line and environment. */
export function functionsHostOptions(args, env = process.env) {
  const values = parseToolArgs(TOOL, args);
  assertToolOptions(TOOL, values);
  return {
    app: values.app,
    port: integer('port', values.port ?? env.PORT ?? String(DEFAULT_PORT), 0, 65535),
    timers: pairs('timer', values.timer, interval),
    filters: pairs('to', values.to, filter),
    maxDeliveryCount: integer('max-delivery-count', values['max-delivery-count'] ?? '10', 1, 2000),
    cors: corsOptions(values),
    auth: authOptions(values, env),
    services: values.services && path.resolve(values.services),
    serviceClient: values['service-client'] && dataverseOrigin(values['service-client']),
    broker: values.broker && path.resolve(values.broker),
    runtimeBus: runtimeBus(values, env),
  };
}

// A companion service with `stdin: pipe` reads end of file when its runtime is gone, however that ended.
function whenRuntimeEnds(stop) {
  if (!process.env.MIRAGE_COMPANION_ORIGIN) return;
  const input = fs.fstatSync(0);
  if (!input.isFIFO() && !input.isSocket()) return;
  process.stdin.once('end', stop).once('error', stop).resume();
  process.stdin.unref?.();
}

async function main() {
  const { broker, runtimeBus: connectionString, ...options } = functionsHostOptions(toolArguments(TOOL));
  let createDispatcher;
  if (connectionString)
    createDispatcher = ({ failed, signal }) => connectRuntimeServiceBus({ connectionString, failed, signal });
  if (broker) {
    ({ createDispatcher } = await import(pathToFileURL(broker).href));
    if (typeof createDispatcher !== 'function') throw new Error(`${broker} must export a createDispatcher function.`);
  }
  // Errors go to standard error, where a companion service's captureStderr finds them.
  const log = (level, text) =>
    (level === 'error' || level === 'warn' || level === 'critical' ? process.stderr : process.stdout).write(
      (level === 'output' ? '' : `[${level}] `) + text + '\n',
    );
  const stopping = new AbortController();
  const starting = startFunctionsHost({
    ...options,
    createDispatcher,
    log,
    signal: stopping.signal,
    onExit(error) {
      // A signal to the process group reaches the worker as well, whose end is then no failure.
      if (stopping.signal.aborted) return;
      process.stderr.write(error.message + '\n');
      process.exit(1);
    },
  });
  whenRuntimeEnds(stopOnSignals({ starting, stopping }));
  const host = await starting.catch((error) => {
    if (!stopping.signal.aborted) throw error;
  });
  if (!host) return; // stop() ends the process
  process.stdout.write(`Functions host ready at ${host.origin}\n`);
  if (options.auth)
    process.stdout.write(
      `  Authentication: tokens of ${options.auth.authority} for ${options.auth.audiences.join(', ') || 'any audience'}\n`,
    );
  if (connectionString) process.stdout.write("  Service Bus: the runtime's queues and topics\n");
  for (const fn of host.functions) process.stdout.write(`  ${fn.name}: ${describe(fn, host.origin)}\n`);
}
function describe(fn, origin) {
  if (fn.error) return `not started, ${fn.error}`;
  if (fn.disabled) return `${fn.trigger}, disabled`;
  if (fn.route) return `[${fn.methods.join(', ') || 'any method'}] ${origin}${fn.route}`;
  return fn.trigger + (fn.intervalMs ? ` every ${fn.intervalMs} ms` : '');
}

if (isEntryPoint(import.meta.url)) {
  /* NOSONAR: module-level promise chain must not block evaluation */ main().catch((error) => {
    reportCliError(error);
    process.exitCode = 1;
  });
}
