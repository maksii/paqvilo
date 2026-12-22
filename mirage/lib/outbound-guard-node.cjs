// Preloaded into a Node process (NODE_OPTIONS --require, which its children and workers inherit): connections may only
// reach loopback, and fetch, http and https follow the rewrites of PAQVILO_OUTBOUND_REWRITES first. It uses only what
// every supported Node version of a companion service has.
'use strict';
// A proxy on loopback would forward a request to any host. Node and most client libraries read these variables when they
// are first used, so they go before anything else is loaded. outbound-guard.mjs already reports the ones of the service.
const PROXY = /^(?:(?:https?|all)_proxy|node_use_env_proxy)$/i;
const proxies = Object.keys(process.env).filter((name) => PROXY.test(name) && process.env[name]);
proxies.sort((a, b) => (a < b ? -1 : 1));
for (const name of proxies) delete process.env[name];
if (proxies.length)
  process.emitWarning(`outbound: loopback-only allows no proxy. Ignored ${proxies.join(', ')}.`, {
    code: 'PAQVILO_OUTBOUND_PROXY',
  });

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const threads = require('node:worker_threads');
const { syncBuiltinESMExports } = require('node:module');
const { urlToHttpOptions } = require('node:url');

// URL prefixes hold no spaces: "from to from to".
const parts = (process.env.PAQVILO_OUTBOUND_REWRITES || '').split(' ').filter(Boolean);
const rewrites = [];
for (let index = 0; index + 1 < parts.length; index += 2) rewrites.push([parts[index], parts[index + 1]]);

/** The rewritten address, or null when no prefix matches. */
function rewritten(href) {
  const rule = rewrites.find(([from]) => href.startsWith(from));
  return rule ? rule[1] + href.slice(rule[0].length) : null;
}

const isLoopback = (host) => {
  const name = String(host).toLowerCase();
  return name === 'localhost' || name === '::1' || name === '[::1]' || (net.isIPv4(name) && name.startsWith('127.'));
};

const refusal = (host, port) =>
  Object.assign(
    new Error(`Companion service connections permit loopback only (outbound: loopback-only). Refused ${host}:${port}`),
    { code: 'PAQVILO_OUTBOUND_REFUSED' },
  );

// Every TCP and TLS client of Node, fetch included, connects here before it resolves a name.
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(...args) {
  // Node's own callers pass the normalized argument list as one array.
  const [options] = Array.isArray(args[0]) ? args[0] : net._normalizeArgs(args);
  const host = options.host || 'localhost';
  if (options.path || isLoopback(host)) return connect.apply(this, args);
  this.connecting = true;
  process.nextTick(() => this.destroy(refusal(host, options.port)));
  return this;
};

/** The address a request to an HTTP proxy asks it for: CONNECT host:port, or a whole URL as the path. */
function proxiedAddress({ method, path }) {
  const target = String(path ?? '');
  const address = /^connect$/i.test(method) ? `http://${target}` : target;
  return /^https?:\/\//i.test(address) && URL.canParse(address) ? new URL(address) : null;
}

/** The address http.request(...args) names, with its merged options and callback. */
function requestOf(args, defaultProtocol) {
  const rest = [...args];
  const address = typeof rest[0] === 'string' || rest[0] instanceof URL ? new URL(rest.shift()) : null;
  const given = rest[0] && typeof rest[0] === 'object' ? rest.shift() : {};
  const options = { ...(address && urlToHttpOptions(address)), ...given };
  const protocol = options.protocol || defaultProtocol;
  const name = String(options.hostname || options.host || 'localhost');
  const host = net.isIPv6(name) ? `[${name}]` : name;
  const port = options.port ? `:${options.port}` : '';
  const proxied = proxiedAddress(options);
  const url = new URL(`${protocol}//${host}${port}${proxied ? '/' : options.path || '/'}`);
  // Options that are undefined or null still have their place before the callback.
  return { url, proxied, options, callback: rest.find((item) => typeof item === 'function') };
}

const requests = { 'http:': http.request, 'https:': https.request };
/** The same request to another server. An agent or a connection factory belongs to the server it was made for. */
function redirected({ options, callback }, url, agent) {
  const target = urlToHttpOptions(url);
  const next = { ...options, ...target, agent };
  for (const name of ['host', 'defaultPort', 'servername', 'createConnection', '_defaultAgent']) delete next[name];
  next.port = target.port || undefined;
  if (options.auth) next.auth = options.auth;
  return requests[target.protocol](next, callback);
}
function guardRequests(module, defaultProtocol) {
  const original = requests[defaultProtocol];
  const request = (...args) => {
    let found;
    try {
      found = requestOf(args, defaultProtocol);
    } catch {
      return original(...args); // Node reports the invalid argument.
    }
    if (found.options.socketPath) return original(...args);
    const href = found.proxied ? null : rewritten(found.url.href);
    if (href) return redirected(found, new URL(href), found.options.agent === false ? false : undefined);
    // The agent of a client library may connect to a proxy. Without it the connection is refused by the name of the host.
    const refused = [found.url, found.proxied].find((url) => url && !isLoopback(url.hostname));
    return refused ? redirected(found, refused, false) : original(...args);
  };
  module.request = request;
  module.get = (...args) => {
    const sent = request(...args);
    sent.end();
    return sent;
  };
}
guardRequests(http, 'http:');
guardRequests(https, 'https:');

const originalFetch = globalThis.fetch;
if (originalFetch)
  globalThis.fetch = async function fetch(input, init) {
    const isRequest = input instanceof Request;
    const address = isRequest ? input.url : input;
    if (!URL.canParse(address)) return originalFetch(input, init);
    const { href } = new URL(address);
    const moved = rewritten(href);
    const { protocol, hostname, port } = new URL(moved ?? href);
    // A dispatcher of the caller may connect to a proxy, so the host is checked here too.
    if (/^https?:$/.test(protocol) && !isLoopback(hostname)) {
      const cause = refusal(hostname, port || (protocol === 'https:' ? 443 : 80));
      throw new TypeError('fetch failed', { cause });
    }
    if (!moved) return originalFetch(input, init);
    return originalFetch(isRequest ? new Request(moved, input) : moved, init);
  };

// A worker thread with an environment of its own would start without this file.
const PRELOAD = '--require ' + JSON.stringify(__filename);
const REWRITES = process.env.PAQVILO_OUTBOUND_REWRITES;
function guardedEnvironment(env) {
  const given = String(env.NODE_OPTIONS ?? '');
  const NODE_OPTIONS = given.includes(PRELOAD) ? given : [PRELOAD, given].filter(Boolean).join(' ');
  return { ...env, NODE_OPTIONS, PAQVILO_OUTBOUND_REWRITES: REWRITES };
}
threads.Worker = class Worker extends threads.Worker {
  constructor(file, options) {
    const own = options?.env && typeof options.env === 'object'; // else a copy of this environment, or SHARE_ENV
    super(file, own ? { ...options, env: guardedEnvironment(options.env) } : options);
  }
};
syncBuiltinESMExports();
