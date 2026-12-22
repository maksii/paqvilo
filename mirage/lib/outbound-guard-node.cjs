// Preloaded into a Node process (NODE_OPTIONS --require, which its children and workers inherit): connections may only
// reach loopback, and fetch, http and https follow the rewrites of PAQVILO_OUTBOUND_REWRITES first. It uses only what
// every supported Node version of a companion service has.
'use strict';
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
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

// Every TCP and TLS client of Node, fetch included, connects here before it resolves a name.
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(...args) {
  // Node's own callers pass the normalized argument list as one array.
  const [options] = Array.isArray(args[0]) ? args[0] : net._normalizeArgs(args);
  const host = options.host || 'localhost';
  if (options.path || isLoopback(host)) return connect.apply(this, args);
  const error = new Error(
    `Companion service connections permit loopback only (outbound: loopback-only). Refused ${host}:${options.port}`,
  );
  this.connecting = true;
  process.nextTick(() => this.destroy(Object.assign(error, { code: 'PAQVILO_OUTBOUND_REFUSED' })));
  return this;
};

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
  return { url: new URL(`${protocol}//${host}${port}${options.path || '/'}`), options, callback: rest[0] };
}

const requests = { 'http:': http.request, 'https:': https.request };
function guardRequests(module, defaultProtocol) {
  const original = requests[defaultProtocol];
  const request = (...args) => {
    let found;
    try {
      found = requestOf(args, defaultProtocol);
    } catch {
      return original(...args); // Node reports the invalid argument.
    }
    const href = found.options.socketPath ? null : rewritten(found.url.href);
    if (!href) return original(...args);
    const { options, callback } = found;
    const target = urlToHttpOptions(new URL(href));
    // An agent or a connection factory belongs to the protocol and server it was made for.
    const agent = options.agent === false ? false : undefined;
    const next = { ...options, ...target, agent };
    for (const name of ['host', 'defaultPort', 'servername', 'createConnection', '_defaultAgent']) delete next[name];
    next.port = target.port || undefined;
    if (options.auth) next.auth = options.auth;
    return requests[target.protocol](next, callback);
  };
  module.request = request;
  module.get = (...args) => {
    const sent = request(...args);
    sent.end();
    return sent;
  };
}
if (rewrites.length) {
  guardRequests(http, 'http:');
  guardRequests(https, 'https:');
}

const originalFetch = globalThis.fetch;
if (originalFetch && rewrites.length)
  globalThis.fetch = function fetch(input, init) {
    const isRequest = input instanceof Request;
    const address = isRequest ? input.url : input;
    const href = URL.canParse(address) ? rewritten(new URL(address).href) : null;
    if (!href) return originalFetch(input, init);
    return originalFetch(isRequest ? new Request(href, input) : href, init);
  };
syncBuiltinESMExports();
