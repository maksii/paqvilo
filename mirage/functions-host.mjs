#!/usr/bin/env node
// Runs a built .NET isolated-worker Azure Functions project locally, usually as a Mirage companion service.
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { isEntryPoint } from '../lense/entry-point.mjs';
import { reportCliError } from './cli-output.mjs';
import { startFunctionsHost } from './lib/functions-host.mjs';
import { parseToolArgs } from './tool-options.mjs';
import { assertToolOptions, toolArguments } from './tool-registry.mjs';

const TOOL = 'functions-host';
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
    services: values.services && path.resolve(values.services),
    broker: values.broker && path.resolve(values.broker),
  };
}

async function main() {
  const { broker, ...options } = functionsHostOptions(toolArguments(TOOL));
  let createDispatcher;
  if (broker) {
    ({ createDispatcher } = await import(pathToFileURL(broker).href));
    if (typeof createDispatcher !== 'function') throw new Error(`${broker} must export a createDispatcher function.`);
  }
  // Errors go to standard error, where a companion service's captureStderr finds them.
  const log = (level, text) =>
    (level === 'error' || level === 'warn' || level === 'critical' ? process.stderr : process.stdout).write(
      (level === 'output' ? '' : `[${level}] `) + text + '\n',
    );
  const starting = startFunctionsHost({
    ...options,
    createDispatcher,
    log,
    onExit(error) {
      process.stderr.write(error.message + '\n');
      process.exit(1);
    },
  });
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
    process.once(signal, () => {
      starting
        .then((host) => host.close())
        .catch(() => {})
        .finally(() => process.exit(0));
    });
  const host = await starting;
  process.stdout.write(`Functions host ready at ${host.origin}\n`);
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
