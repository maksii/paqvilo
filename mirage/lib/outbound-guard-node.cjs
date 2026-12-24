// Preloaded into a Node process (NODE_OPTIONS --require, which its children and workers get too): connections, datagrams
// and name lookups may only reach loopback, and fetch, http and https follow the rewrites of PAQVILO_OUTBOUND_REWRITES
// first. Programs and native code that it cannot check are reported. It uses only what every supported Node version of a
// companion service has.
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

const childProcess = require('node:child_process');
const dgram = require('node:dgram');
const dns = require('node:dns');
const { appendFileSync } = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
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

const refused = (target) =>
  Object.assign(
    new Error(`Companion service connections permit loopback only (outbound: loopback-only). Refused ${target}`),
    { code: 'PAQVILO_OUTBOUND_REFUSED' },
  );
const refusal = (host, port) => refused(`${host}:${port}`);

const REPORT = process.env.PAQVILO_OUTBOUND_REPORT;
const reported = new Set();
/**
 * Names what this process cannot refuse: on standard error, and in a file for the diagnostics of Mirage, because a parent
 * process may keep the standard error of this one to itself. At once, because the process may end with the call.
 */
function report(text) {
  if (reported.has(text)) return;
  reported.add(text);
  for (const [target, line] of [
    [2, `Not blocked by outbound: loopback-only: ${text}\n`],
    [REPORT, text + '\n'],
  ])
    try {
      if (target) appendFileSync(target, line);
    } catch {
      // A closed standard error, or the runtime that reads the file has ended.
    }
}

/** A lookup of the caller: another address for a name that passed as loopback is refused. */
function checkedLookup(lookup) {
  return function (host, options, done) {
    if (!isLoopback(host)) return lookup.call(this, host, options, done); // the address that a datagram socket binds to
    return lookup.call(this, host, options, (error, found, ...rest) => {
      const addresses = Array.isArray(found) ? found.map((item) => item?.address) : [found];
      const foreign = error ? undefined : addresses.find((address) => net.isIP(address) && !isLoopback(address));
      if (foreign) done(refused(`${host} at ${foreign}`));
      else done(error, found, ...rest);
    });
  };
}
/** The arguments of a connection with its own lookup checked. Without one Node asks the system, where localhost is this machine. */
function withCheckedLookup(args, options) {
  if (typeof options.lookup !== 'function') return args;
  const checked = { ...options, lookup: checkedLookup(options.lookup) };
  if (!Array.isArray(args[0])) return [checked, ...args.slice(1)];
  args[0][0] = checked; // the array carries a mark of Node
  return args;
}

// Every TCP and TLS client of Node, fetch included, connects here before it resolves a name.
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(...args) {
  // Node's own callers pass the normalized argument list as one array.
  const [options] = Array.isArray(args[0]) ? args[0] : net._normalizeArgs(args);
  const host = options.host || 'localhost';
  if (options.path || isLoopback(host)) return connect.apply(this, withCheckedLookup(args, options));
  this.connecting = true;
  process.nextTick(() => this.destroy(refusal(host, options.port)));
  return this;
};

/** The same function with other behaviour. It keeps the marks that util.promisify reads. */
function replaceFunction(owner, name, make) {
  const original = owner[name];
  owner[name] = Object.defineProperties(make(original), Object.getOwnPropertyDescriptors(original));
}

// A lookup of an address needs no name server, and a server listens on the name of its own machine.
const isLocalName = (name) =>
  isLoopback(name) || net.isIP(name) !== 0 || name.toLowerCase() === os.hostname().toLowerCase();
function guardLookups(owner, answersPromise) {
  const names = Object.getOwnPropertyNames(owner).filter((name) => /^(?:lookup|resolve|reverse)/.test(name));
  for (const name of names)
    replaceFunction(owner, name, (original) => {
      const isAllowed = name === 'lookup' ? isLocalName : isLoopback;
      return function (...args) {
        const [host] = args;
        const done = args.at(-1);
        if (typeof host !== 'string' || !host || isAllowed(host)) return original.apply(this, args);
        if (answersPromise) return Promise.reject(refused(host));
        if (typeof done !== 'function') return original.apply(this, args); // Node reports the invalid argument.
        process.nextTick(done, refused(host));
        return undefined;
      };
    });
}
guardLookups(dns, false);
guardLookups(dns.Resolver.prototype, false);
guardLookups(dns.promises, true);
guardLookups(dns.promises.Resolver.prototype, true);

replaceFunction(
  dgram,
  'createSocket',
  (original) =>
    function (type, listener) {
      const isChecked = typeof type?.lookup === 'function';
      return original.call(this, isChecked ? { ...type, lookup: checkedLookup(type.lookup) } : type, listener);
    },
);

/** Fails a datagram call as Node does: through its callback, or else as an error of the socket. */
function guardDatagrams(name, destinationOf) {
  replaceFunction(
    dgram.Socket.prototype,
    name,
    (original) =>
      function (...args) {
        const [port, address] = destinationOf(this, args);
        if (!address || typeof address !== 'string' || isLoopback(address)) return original.apply(this, args);
        const error = refusal(address, port);
        const done = args.findLast((value) => typeof value === 'function');
        process.nextTick(() => (done ? done(error) : this.emit('error', error)));
        return undefined;
      },
  );
}
const isConnected = (socket) => {
  try {
    return Boolean(socket.remoteAddress());
  } catch {
    return false;
  }
};
guardDatagrams('connect', (_socket, args) => args);
// send(message, offset, length, port, address) or send(message, port, address); a connected socket names no address.
guardDatagrams('send', (socket, args) => {
  if (isConnected(socket)) return [];
  const hasRange = args[4] || (args[3] && typeof args[3] !== 'function');
  return hasRange ? args.slice(3) : args.slice(1);
});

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
    const external = [found.url, found.proxied].find((url) => url && !isLoopback(url.hostname));
    return external ? redirected(found, external, false) : original(...args);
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

// A worker thread or a child process with an environment of its own would start without the guard.
const PRELOAD = '--require ' + JSON.stringify(__filename);
const REWRITES = process.env.PAQVILO_OUTBOUND_REWRITES;
const [DOTNET_HOOK] = (process.env.DOTNET_STARTUP_HOOKS || '').split(path.delimiter);
const withFirst = (first, given, separator) =>
  given.includes(first) ? given : [first, given].filter(Boolean).join(separator);
function guardedEnvironment(env) {
  return {
    ...env,
    NODE_OPTIONS: withFirst(PRELOAD, String(env.NODE_OPTIONS ?? ''), ' '),
    DOTNET_STARTUP_HOOKS: withFirst(DOTNET_HOOK, String(env.DOTNET_STARTUP_HOOKS ?? ''), path.delimiter),
    PAQVILO_OUTBOUND_REWRITES: REWRITES,
    ...(REPORT && { PAQVILO_OUTBOUND_REPORT: REPORT }),
  };
}
threads.Worker = class Worker extends threads.Worker {
  constructor(file, options) {
    const own = options?.env && typeof options.env === 'object'; // else a copy of this environment, or SHARE_ENV
    super(file, own ? { ...options, env: guardedEnvironment(options.env) } : options);
  }
};

const GUARDED = /^(?:node|nodejs|npm|npx|pnpm|yarn|dotnet)(?:\.(?:exe|cmd))?$/i;
const programName = (file) => String(file).split(/[\\/]/).at(-1);
/**
 * The program a shell command starts first, and the rest of the command: one word, or a quoted path from a root, whose
 * folders can have spaces. Null for any other text, which can hold a secret.
 */
function shellProgram(command) {
  const [text, quoted, word] = /^\s*(?:"([^"]*)"|([^\s"]\S*))(?=\s|$)/.exec(command) ?? [];
  const file = quoted ?? word ?? '';
  const name = programName(file);
  if (!name || name.includes(' ') || !/^[\p{L}\p{N}\w ./\\:@+()~-]+$/u.test(file)) return null;
  const isRooted = quoted && /^(?:[a-z]:|\.{0,2})[\\/]/i.test(quoted);
  return isRooted || !/[ ()]/.test(file) ? { name, rest: command.slice(text.length) } : null;
}
const isShell = (file) => /^(?:(?:ba|da|z|k)?sh|cmd|powershell|pwsh)(?:\.exe)?$/i.test(programName(file));
const isPowerShell = (file) => /^(?:powershell|pwsh)(?:\.exe)?$/i.test(programName(file));
function reportProgram(file, command, shell = file) {
  let program = programName(file);
  if (command !== undefined) {
    // In PowerShell a quoted first word is a value, not a program.
    const found = isPowerShell(shell) && /^\s*"/.test(command) ? null : shellProgram(command);
    // A shell can start further programs in the same command.
    const alone = found && !/[|&;<>`$()\n]/.test(found.rest);
    program = found?.name;
    if (!found || (GUARDED.test(program) && !alone)) program = 'a shell command';
  }
  if (!GUARDED.test(program)) report(`it started ${program}. Only Node.js and .NET programs are guarded`);
}
/** The command of `sh -c command` or `cmd /d /s /c "command"`; with /s, cmd takes the outer quotes away as a pair. */
function shellCommand(given) {
  const args = (given ?? []).map(String);
  const at = args.findIndex((value) => /^(?:-c|\/c)$/i.test(value));
  if (at < 0) return undefined;
  const before = args.slice(0, at);
  if (args[at].startsWith('/')) {
    const command = args.slice(at + 1).join(' ');
    return before.some((value) => /^\/s$/i.test(value)) ? command.replace(/^"([\s\S]*)"$/, '$1') : command;
  }
  // After the name of a script, -c is an argument of the script.
  return before.every((value) => value.startsWith('-')) ? (args[at + 1] ?? '') : undefined;
}

// spawn, exec, execFile and fork start their process here.
replaceFunction(
  childProcess.ChildProcess.prototype,
  'spawn',
  (original) =>
    function (options) {
      if (!options || typeof options.file !== 'string') return original.call(this, options);
      reportProgram(options.file, isShell(options.file) ? shellCommand(options.args?.slice(1)) : undefined);
      const pairs = options.envPairs?.map((pair) => [
        pair.slice(0, pair.indexOf('=', 1)),
        pair.slice(pair.indexOf('=', 1) + 1),
      ]);
      const env = guardedEnvironment(pairs ? Object.fromEntries(pairs) : process.env);
      const envPairs = Object.entries(env)
        .filter(([, value]) => value !== undefined)
        .map(([name, value]) => `${name}=${value}`);
      return original.call(this, { ...options, envPairs });
    },
);
for (const name of ['spawnSync', 'execFileSync', 'execSync'])
  replaceFunction(
    childProcess,
    name,
    (original) =>
      function (file, ...rest) {
        const given = rest.find((value) => value && typeof value === 'object' && !Array.isArray(value));
        const args = rest.find(Array.isArray);
        const command = isShell(file) ? shellCommand(args) : undefined;
        const hasShell = name === 'execSync' || given?.shell;
        if (typeof file === 'string')
          reportProgram(file, hasShell ? [file, ...(args ?? [])].join(' ') : command, hasShell ? given?.shell : file);
        const options = { ...given, env: guardedEnvironment(given?.env ?? process.env) };
        return name === 'execSync' ? original(file, options) : original(file, args ?? [], options);
      },
  );

// Native code opens its own connections.
replaceFunction(
  process,
  'dlopen',
  (original) =>
    function (module, filename, ...flags) {
      report(`it loaded the native code ${programName(filename)}, whose connections are not checked`);
      return original.call(this, module, filename, ...flags);
    },
);
const SOCKET_BINDING = /^(?:tcp|udp|cares|spawn_sync|process)(?:_wrap)?$/;
replaceFunction(
  process,
  'binding',
  (original) =>
    function (name) {
      if (SOCKET_BINDING.test(name)) report(`it uses the internal binding ${name} of Node.js, which is not checked`);
      return original.call(this, name);
    },
);
for (const name of ['ffi', 'quic'])
  if ([...process.execArgv, process.env.NODE_OPTIONS].join(' ').includes('--experimental-' + name))
    report(`it can use the experimental module node:${name}, whose connections are not checked`);
syncBuiltinESMExports();
