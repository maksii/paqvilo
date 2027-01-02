// @test-kind security: a companion service with outbound: loopback-only cannot call another host unnoticed.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { dotnetCompile } from '../mirage/lib/clr-dotnet.mjs';
import { dotnetToolchain } from '../mirage/lib/clr-toolchain.mjs';
import { companionPolicy } from '../mirage/lib/companion-overrides.mjs';
import { effectiveRewrites, parseSetting } from '../mirage/lib/config-keys.mjs';
import { outboundGuard, proxyVariables } from '../mirage/lib/outbound-guard.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { fixtureStatusURL, workspace } from './mirage-stop-workspace.mjs';

const toolchain = dotnetToolchain();
const DOTNET_SKIP = !toolchain && 'needs a .NET SDK 10 or later';
const EXTERNAL = 'https://example.invalid/private?token=invented';
const RELAY = 'https://relay.contoso.invalid/';

async function folder(t) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-outbound-'));
  ownedFixture(t).remove(() => fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}
/** Answers with the method, path and body it received; /away redirects to another host. */
async function target(t) {
  const server = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    response.setHeader('content-type', 'text/plain');
    if (request.url === '/away') response.writeHead(302, { location: 'https://example.invalid/redirected' });
    response.end(`${request.method} ${request.url} ${body}`.trim());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  ownedFixture(t).add(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}/`;
}
function guardFor(t, rewrites, options) {
  const guard = outboundGuard(rewrites, options);
  ownedFixture(t).add(guard.close);
  return guard;
}
async function output(command, args, options) {
  const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '',
    stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
  const [status] = await once(child, 'close');
  return { status, stdout, stderr };
}

test(
  'the Node options and startup hooks of a service keep running in any spelling on Windows (win32 only)',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const directory = await folder(t);
    const preload = path.join(directory, 'own.cjs');
    fs.writeFileSync(preload, 'globalThis.contosoPreload = "kept";');
    const guard = guardFor(t, [], { toolchain: null });
    const own = { Node_Options: '--require ' + JSON.stringify(preload), DotNet_Startup_Hooks: 'ContosoHook.dll' };
    const env = guard.environment({ PATH: process.env.PATH, ...own }, [process.execPath]);
    const call = `fetch(${JSON.stringify(EXTERNAL)}).catch((error) => console.log(JSON.stringify({
      code: error.cause.code, preload: globalThis.contosoPreload, hooks: process.env.DOTNET_STARTUP_HOOKS })))`;
    const { stdout, stderr } = await output(process.execPath, ['-e', call], { env });
    const { hooks, ...result } = JSON.parse(stdout || stderr);
    assert.deepEqual(result, { code: 'PAQVILO_OUTBOUND_REFUSED', preload: 'kept' });
    assert.equal(hooks.split(path.delimiter).at(-1), 'ContosoHook.dll');
  },
);

// The resolver is replaced, so that an unguarded call is recorded instead of leaving the machine.
const nodeCalls = `
import dns from 'node:dns';
import http, { get } from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { spawnSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';
const resolved = [];
const lookup = dns.lookup;
dns.lookup = (name, options, done) => {
  if (net.isIP(name) || name === 'localhost') return lookup(name, options, done);
  resolved.push(name);
  (done ?? options)(Object.assign(new Error('recorded'), { code: 'ENOTFOUND' }));
};
const [external, relay, local] = process.argv.slice(2);
const failure = (error) => (error.cause ?? error).code + ' ' + (error.cause ?? error).message;
const viaFetch = (...args) => fetch(...args).then((response) => response.text(), failure);
const viaRequest = (send, ...args) => new Promise((resolve) => {
  const request = send(...args, async (response) => {
    let text = '';
    for await (const chunk of response) text += chunk;
    resolve(text);
  });
  request.on('error', (error) => resolve(failure(error)));
  request.end();
});
const viaSocket = (socket) => new Promise((resolve) => {
  socket.on('error', (error) => resolve(failure(error))).on('connect', () => { socket.destroy(); resolve('connected'); });
});
const result = {
  external: {
    fetch: await viaFetch(external),
    https: await viaRequest(https.get, external),
    http: await viaRequest(get, { host: 'example.invalid', path: '/' }),
    socket: await viaSocket(net.connect(443, 'example.invalid')),
    tls: await viaSocket(tls.connect({ host: 'example.invalid', port: 443 })),
    address: await viaSocket(net.connect({ host: '192.0.2.1', port: 80 })),
    redirect: await viaFetch(local + 'away'),
  },
  rewritten: {
    fetch: await viaFetch(relay + 'a?b=1'),
    body: await viaFetch(new Request(relay + 'body', { method: 'POST', body: 'posted' })),
    https: await viaRequest(https.request, relay + 'c', { method: 'PUT', agent: new https.Agent({ keepAlive: true }) }),
    options: await viaRequest(https.get, { hostname: 'relay.contoso.invalid', port: 443, path: '/d' }),
  },
  local: await viaFetch(local + 'direct'),
  resolved,
  marker: globalThis.contosoPreload ?? null,
};
if (!process.env.NESTED) {
  const env = { ...process.env, NESTED: '1' };
  result.child = JSON.parse(spawnSync(process.execPath, process.argv.slice(1), { env, encoding: 'utf8' }).stdout);
  const code = \`fetch(\${JSON.stringify(external)}).catch((error) => require('node:worker_threads').parentPort.postMessage(error.cause.code))\`;
  result.worker = await new Promise((resolve) => new Worker(code, { eval: true }).on('message', resolve));
}
console.log(JSON.stringify(result));
`;

test('Node services and their children reach loopback and rewritten addresses only', async (t) => {
  const directory = await folder(t);
  const local = await target(t);
  const script = path.join(directory, 'calls.mjs');
  const preload = path.join(directory, 'own preload.cjs');
  fs.writeFileSync(script, nodeCalls);
  fs.writeFileSync(preload, 'globalThis.contosoPreload = "kept";');
  const guard = guardFor(t, [{ from: RELAY, to: local + 'target/' }], { toolchain: null });
  const own = { PATH: process.env.PATH, NODE_OPTIONS: '--require ' + JSON.stringify(preload) };
  const { stdout, stderr } = await output(process.execPath, [script, EXTERNAL, RELAY, local], {
    env: guard.environment(own, [process.execPath]),
  });
  assert.ok(stdout, stderr);
  const { child, worker, ...result } = JSON.parse(stdout);
  const refused = (address) =>
    'PAQVILO_OUTBOUND_REFUSED Companion service connections permit loopback only (outbound: loopback-only). Refused ' +
    address;
  assert.deepEqual(result, {
    external: {
      fetch: refused('example.invalid:443'),
      https: refused('example.invalid:443'),
      http: refused('example.invalid:80'),
      socket: refused('example.invalid:443'),
      tls: refused('example.invalid:443'),
      address: refused('192.0.2.1:80'),
      redirect: refused('example.invalid:443'),
    },
    rewritten: {
      fetch: 'GET /target/a?b=1',
      body: 'POST /target/body posted',
      https: 'PUT /target/c',
      options: 'GET /target/d',
    },
    local: 'GET /direct',
    resolved: [],
    marker: 'kept',
  });
  assert.deepEqual(child, result);
  assert.equal(worker, 'PAQVILO_OUTBOUND_REFUSED');
});

const optionalOptions = `
import http from 'node:http';
import https from 'node:https';
const [relay, local] = process.argv.slice(2);
const answers = [];
for (const [client, protocol] of [[http, 'http:'], [https, 'https:']])
  for (const send of [client.get, client.request])
    for (const address of [relay.replace('https:', protocol) + 'a', new URL(relay.replace('https:', protocol) + 'b')])
      for (const options of [[], [undefined], [null], [{}]])
        answers.push(await new Promise((resolve) => {
          const request = send(address, ...options, (response) => response.on('end', () => resolve('called')).resume());
          request.on('error', (error) => resolve(error.message)).on('close', () => resolve('no callback')).end();
        }));
const direct = await new Promise((resolve) => http.get(local, undefined, (response) => resolve(response.statusCode)));
console.log(JSON.stringify({ calls: answers.length, answers: [...new Set(answers)], direct }));
// The answer to the last request is not read, and its connection would keep this process until the server ends it.
process.exit();
`;

test('a rewritten request calls back when its options are left out, undefined or null', async (t) => {
  const directory = await folder(t);
  const local = await target(t);
  const script = path.join(directory, 'optional.mjs');
  fs.writeFileSync(script, optionalOptions);
  const rewrites = [
    { from: RELAY, to: local },
    { from: RELAY.replace('https:', 'http:'), to: local },
  ];
  const guard = guardFor(t, rewrites, { toolchain: null });
  const { stdout, stderr } = await output(process.execPath, [script, RELAY, local], {
    env: guard.environment({ PATH: process.env.PATH }, [process.execPath]),
  });
  assert.ok(stdout, stderr);
  assert.deepEqual(JSON.parse(stdout), { calls: 32, answers: ['called'], direct: 200 });
});

const otherCalls = `
import child from 'node:child_process';
import dgram from 'node:dgram';
import dns from 'node:dns';
import fs from 'node:fs';
import http2 from 'node:http2';
import os from 'node:os';
import { promisify } from 'node:util';
const [name, local, bashFolder] = process.argv.slice(2);
const failure = (error) => (error.cause ?? error).code + ' ' + (error.cause ?? error).message.split('Refused ')[1];
const viaCallback = (send) => new Promise((resolve) => send((error, value) => resolve(error ? failure(error) : value)));
const viaEvent = (target) => new Promise((resolve) => target.on('error', (error) => resolve(failure(error))));
const viaPromise = (call) => call.then((value) => value, failure);
const socket = () => { const made = dgram.createSocket('udp4'); made.unref(); return made; };
const event = socket(), connecting = socket(), connected = socket();
const eventError = viaEvent(event), connectError = viaEvent(connecting);
event.send('x', 53, name);
connecting.connect(53, name);
const receiver = socket();
await new Promise((resolve) => receiver.bind(0, '127.0.0.1', resolve));
const { port } = receiver.address();
await new Promise((resolve) => connected.connect(port, '127.0.0.1', resolve));
const websocket = globalThis.WebSocket ? new Promise((resolve) => {
  new WebSocket('wss://' + name).addEventListener('error', () => resolve('error'));
}) : 'error';
const tool = (...args) => { try { child.execFileSync(...args); } catch {} };
const report = {
  refused: {
    lookup: await viaCallback((done) => dns.lookup(name, done)),
    lookupPromise: await viaPromise(dns.promises.lookup(name)),
    promisified: await viaPromise(promisify(dns.lookup)(name)),
    resolve: await viaCallback((done) => dns.resolve4(name, done)),
    resolver: await viaCallback((done) => new dns.Resolver().resolve(name, 'TXT', done)),
    resolverPromise: await viaPromise(new dns.promises.Resolver().resolveMx(name)),
    reverse: await viaCallback((done) => dns.reverse('192.0.2.1', done)),
    service: await viaCallback((done) => dns.lookupService('192.0.2.1', 80, done)),
    datagram: await viaCallback((done) => socket().send('x', 53, name, done)),
    range: await viaCallback((done) => socket().send(Buffer.from('xy'), 0, 1, 53, '192.0.2.1', done)),
    event: await eventError,
    connect: await connectError,
    http2: await viaEvent(http2.connect('https://' + name)),
  },
  websocket: await websocket,
  allowed: {
    own: typeof (await promisify(dns.lookup)(os.hostname())).address,
    address: (await dns.promises.lookup('192.0.2.1')).address,
    datagram: await viaCallback((done) => socket().send('xy', port, '127.0.0.1', done)),
    unnamed: await viaCallback((done) => socket().send('xy', port, done)),
    connected: await viaCallback((done) => connected.send('xyz', done)),
    range: await viaCallback((done) => connected.send(Buffer.from('xyz'), 0, 2, done)),
  },
};
if (local) {
  // Children without the environment of this process are guarded all the same.
  const code = "fetch('https://" + name + "').catch((error) => console.log(error.cause.code + ' ' + (process.env.OWN ?? '')))";
  fs.writeFileSync(local + 'child.cjs', code);
  const args = ['-e', code], bare = { env: { OWN: 'kept' }, encoding: 'utf8' };
  report.children = [
    child.spawnSync(process.execPath, args, bare).stdout,
    child.execFileSync(process.execPath, args, bare),
    child.execSync([process.execPath, local + 'child.cjs'].map((part) => JSON.stringify(part)).join(' '), bare),
    await new Promise((resolve) => child.execFile(process.execPath, args, bare, (error, stdout) => resolve(stdout))),
  ].map((text) => text.trim());
  tool('contoso-tool', ['--key', 'invented-secret']);
  await viaEvent(child.spawn('contoso-other', { env: {} }));
  await promisify(child.exec)('contoso-shell --key invented-secret', { env: {} }).catch(() => {});
  const quoted = (file) => '"' + file + '" --key invented-secret';
  try { child.execSync(quoted('/contoso folder/contoso-quoted'), { stdio: 'ignore' }); } catch {}
  const inShell = (command, options) => {
    const running = promisify(child.exec)(command, { env: {}, ...options });
    running.child.stdin.end();
    return running.catch(() => {});
  };
  // Node itself is guarded, whatever its folder and however it is quoted.
  for (const command of [process.execPath, process.execPath + '" "--version', '/contoso (old)/node'])
    await inShell('"' + command + '"');
  await inShell('node');
  await inShell(quoted('/contoso folder/contoso-async'));
  // No other text of a command is a name.
  for (const text of ['contoso-tool --key invented-secret', '--key invented-secret', 'invented-secret phrase'])
    await inShell('"' + text + '"');
  await inShell('"invented-secret" | contoso-tool', { shell: 'powershell.exe' });
  await inShell('node --version & contoso-tool');
  tool('cmd', ['/c', 'node', '--version', '&', 'contoso-tool']);
  // The start of bash is what is reported, whichever bash the PATH of that one child has, and without one too.
  const others = Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PATH');
  const bashEnv = bashFolder ? { env: { ...Object.fromEntries(others), PATH: bashFolder } } : {};
  tool('bash', ['contoso.sh', '-c', 'node'], bashEnv);
  try { process.dlopen({ exports: {} }, local + 'contoso.node'); } catch {}
  process.binding('tcp_wrap');
}
console.log(JSON.stringify(report));
process.exit();
`;

/**
 * The folder that is the PATH of the one child that starts `bash`: empty where the PATH of the service finds it, which
 * is everywhere but on Windows. There the first bash of the PATH can be the launcher of the Windows Subsystem for
 * Linux (in the system folder and in WindowsApps). It starts a virtual machine to run a script that does not exist,
 * which takes seconds and on a busy machine many more. Git for Windows has a bash that starts at once, on the PATH or
 * beside its git.exe. Without one the folder is `none`, which has no bash: the guard reports a start when it is asked
 * for, whether or not the program exists (as for contoso-tool).
 */
function bashFolderFor(none) {
  if (process.platform !== 'win32') return '';
  const folders = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const ofGit = folders
    .filter((folder) => fs.existsSync(path.join(folder, 'git.exe')))
    .flatMap((folder) => [path.join(folder, '..', 'usr', 'bin'), path.join(folder, '..', 'bin')]);
  const system = path.resolve(process.env.SystemRoot ?? 'C:\\Windows').toLowerCase() + path.sep;
  const launches = (folder) => {
    const resolved = path.resolve(folder).toLowerCase() + path.sep;
    return resolved.startsWith(system) || resolved.endsWith(path.join('microsoft', 'windowsapps') + path.sep);
  };
  return (
    [...folders, ...ofGit].find((folder) => !launches(folder) && fs.existsSync(path.join(folder, 'bash.exe'))) ?? none
  );
}

test('lookups, datagrams and children of Node services are guarded, and what cannot be is reported', async (t) => {
  const directory = await folder(t);
  const script = path.join(directory, 'others.mjs');
  fs.writeFileSync(script, otherCalls);
  const guard = guardFor(t, [], { toolchain: null });
  const reports = [];
  const env = guard.environment({ PATH: process.env.PATH }, [process.execPath], (text) => reports.push(text));
  const args = [script, 'example.invalid', directory + path.sep, bashFolderFor(directory)];
  const { stdout, stderr } = await output(process.execPath, args, { env });
  assert.ok(stdout, stderr);
  const refused = (target) => 'PAQVILO_OUTBOUND_REFUSED ' + target;
  const names = ['lookup', 'lookupPromise', 'promisified', 'resolve', 'resolver', 'resolverPromise'];
  assert.deepEqual(JSON.parse(stdout), {
    refused: {
      ...Object.fromEntries(names.map((name) => [name, refused('example.invalid')])),
      reverse: refused('192.0.2.1'),
      service: refused('192.0.2.1'),
      datagram: refused('example.invalid:53'),
      range: refused('192.0.2.1:53'),
      event: refused('example.invalid:53'),
      connect: refused('example.invalid:53'),
      http2: refused('example.invalid:443'),
    },
    websocket: 'error',
    allowed: { own: 'string', address: '192.0.2.1', datagram: 2, unnamed: 2, connected: 3, range: 2 },
    children: Array(4).fill('PAQVILO_OUTBOUND_REFUSED kept'),
  });
  guard.close();
  const started = (program) => `it started ${program}. Only Node.js and .NET programs are guarded`;
  assert.deepEqual(reports, [
    started('contoso-tool'),
    started('contoso-other'),
    started('contoso-shell'),
    started('contoso-quoted'),
    started('contoso-async'),
    started('a shell command'),
    started('bash'),
    'it loaded the native code contoso.node, whose connections are not checked',
    'it uses the internal binding tcp_wrap of Node.js, which is not checked',
  ]);
  for (const text of reports) assert.ok(stderr.includes(text), stderr);
  assert.doesNotMatch(stderr, /invented-secret/);
});

// Lookups of the code that send the allowed name elsewhere. 192.0.2.1 is reserved for documentation.
const lookupCalls = `
import dgram from 'node:dgram';
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
const port = Number(process.argv[2]);
const failure = (error) => error.code + ' ' + error.message.split('Refused ')[1];
const answering = (address, family) => (host, options, done) => {
  if (net.isIP(host)) return done(null, host, 4); // what a datagram socket binds to
  if (!options.all) return done(null, address, family);
  const local = { address: '127.0.0.1', family: 4 };
  return done(null, address === local.address ? [local] : [local, { address, family }]);
};
const viaSocket = (socket) => new Promise((resolve) => {
  socket.on('error', (error) => resolve(failure(error))).on('connect', () => { socket.destroy(); resolve('connected'); });
});
const viaRequest = (options) => new Promise((resolve) => {
  http.get(options, (response) => { response.resume(); resolve(response.statusCode); }).on('error', (error) => resolve(failure(error)));
});
const viaDatagram = (lookup) => new Promise((resolve) => {
  const socket = dgram.createSocket({ type: 'udp4', lookup });
  socket.on('error', (error) => { socket.close(); resolve(failure(error)); });
  socket.send('x', port, 'localhost', (error) => {
    socket.close();
    resolve(error ? failure(error) : 'sent');
  });
});
const calls = async (address, family = 4) => {
  const options = { host: 'localhost', port, lookup: answering(address, family) };
  return {
    all: await viaSocket(net.connect(options)),
    one: await viaSocket(net.connect({ ...options, autoSelectFamily: false })),
    socket: await viaSocket(new net.Socket().connect(options)),
    http: await viaRequest(options),
    ...(address === '127.0.0.1' ? {} : { tls: await viaSocket(tls.connect(options)) }),
    ...(family === 4 ? { datagram: await viaDatagram(options.lookup) } : {}),
  };
};
const failing = (_host, _options, done) => done(Object.assign(new Error('Refused by the lookup'), { code: 'ENOTFOUND' }));
console.log(JSON.stringify({
  other: await calls('192.0.2.1'),
  other6: await calls('2001:db8::1', 6),
  local: await calls('127.0.0.1'),
  failed: await viaSocket(net.connect({ host: 'localhost', port, lookup: failing })),
}));
`;

test('a lookup of the code cannot send the name localhost to another address', async (t) => {
  const directory = await folder(t);
  const script = path.join(directory, 'lookups.mjs');
  fs.writeFileSync(script, lookupCalls);
  const env = guardFor(t, [], { toolchain: null }).environment({ PATH: process.env.PATH }, [process.execPath]);
  const { port } = new URL(await target(t));
  const { stdout, stderr } = await output(process.execPath, [script, port], { env });
  assert.ok(stdout, stderr);
  const refused = (names, address) =>
    Object.fromEntries(names.map((name) => [name, `PAQVILO_OUTBOUND_REFUSED localhost at ${address}`]));
  const streams = ['all', 'one', 'socket', 'http', 'tls'];
  assert.deepEqual(JSON.parse(stdout), {
    other: refused([...streams, 'datagram'], '192.0.2.1'),
    other6: refused(streams, '2001:db8::1'),
    local: { all: 'connected', one: 'connected', socket: 'connected', http: 200, datagram: 'sent' },
    failed: 'ENOTFOUND by the lookup',
  });
});

// A client library with its own agent, a proxy named by the code, and Node's own proxy support.
const proxyCalls = `
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';
const [external, proxy, local] = process.argv.slice(2);
const { hostname, port } = new URL(proxy);
const failure = (error) => (error.cause ?? error).code;
const viaFetch = (url) => fetch(url).then((response) => response.text(), failure);
const viaRequest = (send, ...args) => new Promise((resolve) => {
  const request = send(...args, async (response) => {
    let text = '';
    for await (const chunk of response) text += chunk;
    resolve(text);
  });
  request.on('connect', () => resolve('tunnel')).on('error', (error) => resolve(failure(error)));
  request.end();
});
const toProxy = new https.Agent();
toProxy.createConnection = () => net.connect(port, hostname);
const worker = (env) => new Promise((resolve) => {
  const code = \`fetch(\${JSON.stringify(external)}).then(() => 'answered', (error) => error.cause.code)
    .then((text) => require('node:worker_threads').parentPort.postMessage([text, process.env.OWN ?? null]))\`;
  new Worker(code, { eval: true, env }).on('message', resolve).on('error', (error) => resolve(String(error)));
});
const proxied = { NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: proxy, https_proxy: proxy };
const result = {
  fetch: await viaFetch(external),
  https: await viaRequest(https.get, external),
  agent: await viaRequest(https.get, external, { agent: toProxy }),
  tunnel: await viaRequest(http.request, { hostname, port, method: 'CONNECT', path: 'example.invalid:443' }),
  absolute: await viaRequest(http.request, { hostname, port, path: 'http://example.invalid/x' }),
  local: await viaFetch(local + 'direct'),
  absoluteLocal: await viaRequest(http.request, { hostname, port, path: local + 'direct' }),
  variables: Object.keys(process.env).filter((name) => /proxy/i.test(name)),
  worker: await worker({ OWN: 'kept' }),
  workerProxy: await worker({ OWN: 'kept', ...proxied }),
};
if (!process.env.NESTED) {
  const env = { ...process.env, ...proxied, NESTED: '1' };
  const child = spawnSync(process.execPath, process.argv.slice(1), { env, encoding: 'utf8' });
  result.child = JSON.parse(child.stdout);
  result.warned = child.stderr.includes('[PAQVILO_OUTBOUND_PROXY]');
}
console.log(JSON.stringify(result));
`;

test('a proxy on loopback and a worker with its own environment are no way out for Node services', async (t) => {
  const directory = await folder(t);
  const local = await target(t);
  const asked = [];
  const proxy = http.createServer((request, response) => {
    asked.push(request.url);
    response.end('proxied');
  });
  proxy.on('connect', (request, socket) => {
    asked.push(request.url);
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  ownedFixture(t).add(() => {
    proxy.closeAllConnections();
    proxy.close();
  });
  const address = `http://127.0.0.1:${proxy.address().port}`;
  const script = path.join(directory, 'proxies.mjs');
  fs.writeFileSync(script, proxyCalls);
  const guard = guardFor(t, [], { toolchain: null });
  const own = {
    PATH: process.env.PATH,
    NODE_USE_ENV_PROXY: '1',
    HTTPS_PROXY: address,
    all_proxy: address,
    NO_PROXY: 'x',
  };
  assert.deepEqual(proxyVariables(own), ['HTTPS_PROXY', 'NODE_USE_ENV_PROXY', 'all_proxy']);
  const { stdout, stderr } = await output(process.execPath, [script, EXTERNAL, address, local], {
    env: guard.environment(own, [process.execPath]),
  });
  assert.ok(stdout, stderr);
  const { child, warned, ...result } = JSON.parse(stdout);
  const refused = 'PAQVILO_OUTBOUND_REFUSED';
  assert.deepEqual(result, {
    fetch: refused,
    https: refused,
    agent: refused,
    tunnel: refused,
    absolute: refused,
    local: 'GET /direct',
    absoluteLocal: 'proxied',
    variables: ['NO_PROXY'],
    worker: [refused, 'kept'],
    workerProxy: [refused, 'kept'],
  });
  assert.deepEqual(child, result);
  assert.equal(warned, true);
  // Only what the code itself sent to a local address through the proxy.
  assert.deepEqual(asked, [local + 'direct', local + 'direct']);
});

function compile(source, out, target = 'exe') {
  const inputs = {
    csc: path.join(toolchain.sdkDirectory, 'Roslyn', 'bincore', 'csc.dll'),
    compile: [path.join(toolchain.sdkDirectory, 'ref', 'netstandard.dll')],
  };
  // hang guard only
  const build = dotnetCompile(toolchain, inputs, { out, target, sources: [source], run: spawnSync, timeout: 170_000 });
  assert.equal(build.status, 0, String(build.stdout) + build.stderr);
  const framework = { name: 'Microsoft.NETCore.App', version: '10.0.0' };
  const config = { runtimeOptions: { tfm: 'net10.0', rollForward: 'Major', framework } };
  if (target === 'exe') fs.writeFileSync(out.replace(/\.dll$/, '.runtimeconfig.json'), JSON.stringify(config));
  return out;
}
const callsSource = fileURLToPath(new URL('./fixtures/OutboundCalls.cs', import.meta.url));
const dotnetRefusal = (kind, address) =>
  `${kind} silent InvalidOperationException: Companion service HTTP permits loopback only (outbound: loopback-only). ` +
  `Refused ${address}`;

const connectionRefusal = (kind, target) =>
  `${kind} silent InvalidOperationException: Companion service connections permit loopback only (outbound: loopback-only). ` +
  `Refused ${target}`;

test(
  '.NET services and their children reach loopback and rewritten addresses only',
  { skip: DOTNET_SKIP },
  async (t) => {
    const directory = await folder(t);
    const local = await target(t);
    const program = compile(callsSource, path.join(directory, 'Calls.dll'));
    const hookSource = path.join(directory, 'Hook.cs');
    fs.writeFileSync(
      hookSource,
      'internal class StartupHook { public static void Initialize() { System.AppDomain.CurrentDomain.SetData("Contoso.Hook","kept"); } }',
    );
    const guard = guardFor(t, [{ from: RELAY, to: local + 'target/' }]);
    const own = {
      ...process.env,
      DOTNET_STARTUP_HOOKS: compile(hookSource, path.join(directory, 'ContosoHook.dll'), 'library'),
      // Both would take the guard's request event or its proxy away if they were followed.
      DOTNET_SYSTEM_NET_HTTP_ENABLEACTIVITYPROPAGATION: 'false',
      HTTPS_PROXY: local,
    };
    const calls = [
      ...['client', 'noproxy', 'webrequest'].flatMap((kind) => [kind, EXTERNAL]),
      ...['websocket', 'wss://example.invalid/socket', 'client', local + 'away', 'client', RELAY + 'a?b=1'],
      ...['post', RELAY + 'body', 'webrequest', RELAY + 'c', 'client', local + 'direct'],
      ...['nopropagator', EXTERNAL, 'nopropagator', local + 'direct'],
    ];
    const expected = [
      'hook kept',
      ...['client', 'noproxy', 'webrequest'].map((kind) => dotnetRefusal(kind, 'https://example.invalid/private')),
      dotnetRefusal('websocket', 'wss://example.invalid/socket'),
      dotnetRefusal('client', 'https://example.invalid/redirected').replace(' silent ', ' network '),
      'client network GET /target/a?b=1',
      'post network POST /target/body posted',
      'webrequest network GET /target/c',
      'client network GET /direct',
      // This handler sends no request event: the lookup of the name is refused.
      connectionRefusal('nopropagator', 'example.invalid'),
      'nopropagator network GET /direct',
    ];
    const env = guard.environment(own, ['dotnet']);
    for (const prefix of [[], [program, 'start', toolchain.dotnet]]) {
      const { stdout, stderr } = await output(toolchain.dotnet, [...prefix, program, ...calls], { env });
      const lines = stdout.trim().split(/\r?\n/);
      assert.equal(lines.length, expected.length, stdout + stderr);
      expected.forEach((line, index) =>
        line instanceof RegExp ? assert.match(lines[index], line) : assert.equal(lines[index], line, stderr),
      );
      assert.match(stderr, /Refused example\.invalid\r?\n/);
      assert.doesNotMatch(stderr, /token/);
    }
  },
);

test('.NET sockets are refused by name and other ways out are reported', { skip: DOTNET_SKIP }, async (t) => {
  const directory = await folder(t);
  const local = await target(t);
  const { port } = new URL(local);
  const program = compile(callsSource, path.join(directory, 'Calls.dll'));
  const guard = guardFor(t, [{ from: RELAY, to: local + 'target/' }]);
  const run = async (calls, configuration) => {
    if (configuration) {
      const file = program.replace(/\.dll$/, '.runtimeconfig.json');
      const config = JSON.parse(fs.readFileSync(file, 'utf8'));
      config.runtimeOptions.configProperties = configuration;
      fs.writeFileSync(file, JSON.stringify(config));
    }
    const reports = [];
    const env = guard.environment({ ...process.env, OWN_PROXY: local, PROGRAM: process.execPath }, ['dotnet'], (text) =>
      reports.push(text),
    );
    const { stdout, stderr } = await output(toolchain.dotnet, [program, ...calls.flat()], { env });
    // The reports are read when a file changes; the file itself is complete once the process has ended.
    assert.doesNotMatch(stderr, /Not blocked/, 'a report is no error output, which a build would count as its error');
    return { lines: stdout.trim().split(/\r?\n/).slice(1), stderr, reports, file: env.PAQVILO_OUTBOUND_REPORT };
  };
  const native = 'Calls can call native code (contoso_native), whose connections are not checked';
  const datagrams = 'sends datagrams. Their address is checked only when it is a name or when the socket is connected';
  const named = await run([
    ['nochecks', EXTERNAL],
    ['nochecks', local + 'away'],
    ['nochecks', RELAY + 'a'],
    ['ownproxy', EXTERNAL],
    ['ownproxy', 'http://example.invalid/plain'],
    ['ownproxy', RELAY + 'a'],
    ['lookup', EXTERNAL],
    ['lookupasync', EXTERNAL],
    ['tcp', EXTERNAL],
    ['tcpasync', EXTERNAL],
    ['address', 'http://192.0.2.1:81'],
    ['udpname', EXTERNAL],
    ['udpconnect', 'http://192.0.2.1:53'],
    ['nochecks', local + 'direct'],
    ['tcp', `http://localhost:${port}`],
    ['udpconnect', 'http://127.0.0.1:9'],
    ['lookup', 'http://' + os.hostname()],
  ]);
  const network = (line) => line.replace(' silent ', ' network '); // The connection to loopback before the refused step.
  const allowed = named.lines.splice(-4);
  assert.deepEqual(
    named.lines,
    [
      connectionRefusal('nochecks', 'example.invalid'),
      network(connectionRefusal('nochecks', 'example.invalid')),
      connectionRefusal('nochecks', 'relay.contoso.invalid'),
      network(dotnetRefusal('ownproxy', 'https://example.invalid/private')),
      network(dotnetRefusal('ownproxy', 'http://example.invalid/plain')),
      network(dotnetRefusal('ownproxy', 'https://relay.contoso.invalid/a')),
      ...['lookup', 'lookupasync', 'tcp', 'tcpasync'].map((kind) => connectionRefusal(kind, 'example.invalid')),
      connectionRefusal('address', '192.0.2.1:81'),
      connectionRefusal('udpname', 'example.invalid'),
      connectionRefusal('udpconnect', '192.0.2.1:53'),
    ],
    named.stderr,
  );
  // The lookup of a name on this machine is no way out.
  assert.deepEqual(
    allowed.map((line) => line.replace(/ (?:network|resolved) /, ' ')),
    ['nochecks GET /direct', 'tcp done', 'udpconnect done', 'lookup done'],
  );
  assert.deepEqual(fs.readFileSync(named.file, 'utf8').trim().split('\n'), [native]);

  // What the process cannot refuse. Every address is on loopback.
  const reported = await run([
    ['datagram', 'http://127.0.0.1:9'],
    ['program', local],
  ]);
  assert.deepEqual(reported.lines, ['datagram silent done', 'program silent done']);
  assert.deepEqual(fs.readFileSync(reported.file, 'utf8').trim().split('\n'), [
    native,
    'Calls ' + datagrams,
    'Calls starts other programs. Only Node.js and .NET programs that get the environment of this process are guarded',
  ]);
  const counted = await run([
    ['gather', local],
    ['datagram', 'http://127.0.0.1:9'],
    ['wait', 'http://datagrams'],
  ]);
  // On Unix the gathered write has already used the function that sends datagrams, so only the counter shows them. Windows
  // has a function of its own for datagrams, whose first call names the program.
  const sender = process.platform === 'win32' ? 'Calls ' : 'a library ';
  assert.deepEqual(fs.readFileSync(counted.file, 'utf8').trim().split('\n'), [native, sender + datagrams]);

  const silent = await run([['client', EXTERNAL]], { 'System.Diagnostics.Tracing.EventSource.IsSupported': false });
  assert.deepEqual(silent.lines, [dotnetRefusal('client', 'https://example.invalid/private')]);
  assert.match(
    fs.readFileSync(silent.file, 'utf8'),
    /^this process switches off EventSource, so only its HTTP clients/,
  );
  guard.close();
  assert.ok(named.reports.includes(native) && reported.reports.length === 3, 'the reports reach the runtime');
});

test(
  'a C# project builds under the guard, and its program is refused another host',
  { skip: DOTNET_SKIP },
  async (t) => {
    const directory = await folder(t);
    const files = {
      'Contoso.csproj': `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType>
      <TargetFramework>net${toolchain.sdkVersion.split('.')[0]}.0</TargetFramework><UseAppHost>false</UseAppHost>
      </PropertyGroup></Project>`,
      'nuget.config': '<configuration><packageSources><clear /></packageSources></configuration>',
      'Program.cs': `try { new System.Net.Http.HttpClient().GetStringAsync("${EXTERNAL}").Wait(); }
      catch (System.Exception error) { System.Console.WriteLine(error.InnerException.Message); }`,
    };
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(directory, name), text);
    const guard = guardFor(t, []);
    // As a companion service gets them: no build server outlives the test.
    const own = { MSBUILDDISABLENODEREUSE: '1', DOTNET_CLI_USE_MSBUILD_SERVER: '0', UseSharedCompilation: 'false' };
    const env = guard.environment({ ...process.env, ...own }, ['dotnet']);
    const { status, stdout, stderr } = await output(toolchain.dotnet, ['run'], { cwd: directory, env });
    assert.equal(status, 0, stdout + stderr);
    assert.match(stdout, /Companion service HTTP permits loopback only .* Refused https:\/\/example\.invalid\/private/);
    const reports = fs.readFileSync(env.PAQVILO_OUTBOUND_REPORT, 'utf8').split('\n');
    assert.ok(
      reports.some((line) => line.startsWith('Microsoft.CodeAnalysis can call native code')),
      'the guard ran in the compiler, and its report is kept',
    );
  },
);

test('without a .NET SDK a .NET service is refused and no .NET child starts unguarded', async (t) => {
  const guard = guardFor(t, [], { toolchain: null });
  for (const command of ['dotnet', '/opt/dotnet/dotnet', String.raw`C:\dotnet\dotnet.exe`])
    assert.throws(() => guard.environment({}, [command, 'app.dll']), /loopback-only needs a \.NET SDK 10 or later/);
  const env = guard.environment({ ...process.env }, ['node']);
  assert.equal(fs.existsSync(env.DOTNET_STARTUP_HOOKS), false);
  if (!toolchain) return;
  const program = compile(callsSource, path.join(await folder(t), 'Calls.dll'));
  const { status, stdout, stderr } = await output(toolchain.dotnet, [program, 'client', EXTERNAL], { env });
  assert.notEqual(status, 0);
  assert.equal(stdout, '');
  assert.match(stderr, /outbound-loopback-only-needs-a-dotnet-sdk-10-or-later/);
});

test('a guard that cannot compile its hook names the compiler error and leaves no folder', async (t) => {
  const directory = await folder(t);
  const bincore = path.join(directory, 'sdk', 'Roslyn', 'bincore');
  const temporary = path.join(directory, 'temporary');
  fs.mkdirSync(bincore, { recursive: true });
  fs.mkdirSync(temporary);
  fs.writeFileSync(path.join(bincore, 'csc.dll'), 'an invented compiler');
  const run = () => ({ status: 1, stdout: 'invented compiler error', stderr: '' });
  const broken = { dotnet: 'dotnet', sdkVersion: '10.0.100', sdkDirectory: path.join(directory, 'sdk') };
  const names = ['TMPDIR', 'TEMP', 'TMP'];
  const previous = names.map((name) => process.env[name]);
  for (const name of names) process.env[name] = temporary;
  try {
    assert.throws(() => outboundGuard([], { toolchain: broken, run }), /did not compile: invented compiler error/);
  } finally {
    names.forEach((name, index) => {
      if (previous[index] === undefined) delete process.env[name];
      else process.env[name] = previous[index];
    });
  }
  assert.deepEqual(fs.readdirSync(temporary), []);
});

const service = `
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
const resolved = [];
const lookup = dns.lookup;
dns.lookup = (name, options, done) => {
  if (!name.endsWith('.invalid') && !name.endsWith('microsoftonline.com')) return lookup(name, options, done);
  resolved.push(name);
  (done ?? options)(Object.assign(new Error('recorded'), { code: 'ENOTFOUND' }));
};
// Its standard error stays with this process, so only the report of the guard can tell.
spawnSync('contoso-tool', { stdio: 'pipe' });
const call = (url) => fetch(url).then((response) => response.text(), (error) => error.cause.code);
const report = {
  external: await call('https://example.invalid/'),
  configured: await call('https://relay.contoso.invalid/a'),
  own: await call('https://worker.contoso.invalid/b'),
  entra: (await call('https://login.microsoftonline.com/common/discovery/v2.0/keys')).slice(0, 8),
  resolved,
  proxy: process.env.HTTPS_PROXY ?? null,
  switches: ['NODE_OPTIONS', 'DOTNET_STARTUP_HOOKS', 'PAQVILO_OUTBOUND_REWRITES'].filter((name) => name in process.env),
};
fs.writeFileSync('report.json', JSON.stringify(report));
http.createServer((request, response) => response.end('ok')).listen(Number(process.env.PORT), '127.0.0.1');
`;

test('the option guards a started service with the configured rewrites, and without it nothing changes', async (t) => {
  const { directory, defaults, start, run } = await workspace(t);
  const local = await target(t);
  await fs.promises.writeFile(path.join(directory, 'service.mjs'), service);
  const config = path.join(directory, 'catalogue.json');
  const worker = {
    name: 'worker',
    command: [process.execPath, 'service.mjs'],
    port: 0,
    env: { HTTPS_PROXY: 'http://user:invented@127.0.0.1:9' },
    entraAuthority: 'local',
    pluginOutbound: { rewrites: [{ from: 'https://worker.contoso.invalid/', to: local + 'worker/' }] },
  };
  // A machine behind a proxy: neither profile may show its value.
  const machineProxy = process.env.HTTPS_PROXY;
  t.after(() => {
    if (machineProxy === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = machineProxy;
  });
  process.env.HTTPS_PROXY = 'http://127.0.0.1:9/machine';
  const profiles = {
    open: { companionServices: [worker] },
    guarded: { companionServices: [{ ...worker, outbound: 'loopback-only' }] },
  };
  if (toolchain) {
    compile(callsSource, path.join(directory, 'Calls.dll'));
    const command = [toolchain.dotnet, 'Calls.dll', 'serve', 'dotnet.txt', 'client', EXTERNAL, 'client', RELAY + 'net'];
    profiles.guarded.companionServices.push({ name: 'reports', command, port: 0, outbound: 'loopback-only' });
  }
  const mirage = {
    port: 0,
    dataverse: { enabled: true, port: 0 },
    pluginOutbound: { rewrites: [{ from: RELAY, to: local + 'relay/' }] },
    profiles,
  };
  const environments = { dev: 'https://test.invalid' };
  await fs.promises.writeFile(
    config,
    JSON.stringify({ sourceRoot: defaults, sites: { portal: { source: 'portal', environments, mirage } } }),
  );
  const site = ['--config', config, '--site', 'portal'];
  const ignored = {},
    unblocked = {};
  const report = async (profile) => {
    const session = await start([...site, '--profile', profile]);
    const read = async () =>
      (await (await fetch(new URL('/_sim/api/diagnostics', fixtureStatusURL(session)))).json()).diagnostics;
    const messages = (list) =>
      list.filter(({ code }) => code === 'COMPANION_OUTBOUND_NOT_BLOCKED').map(({ message }) => message);
    let diagnostics = await read();
    while (profile === 'guarded' && !messages(diagnostics).some((text) => text.includes('worker'))) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      diagnostics = await read();
    }
    unblocked[profile] = messages(diagnostics).filter((text) => text.includes('worker'));
    ignored[profile] = diagnostics
      .filter(({ code }) => code === 'COMPANION_PROXY_IGNORED')
      .map(({ message }) => message);
    assert.equal((await run(['mirage', 'stop', ...site])).status, 0);
    return JSON.parse(await fs.promises.readFile(path.join(directory, 'report.json'), 'utf8'));
  };
  assert.deepEqual(await report('open'), {
    external: 'ENOTFOUND',
    configured: 'ENOTFOUND',
    own: 'ENOTFOUND',
    entra: 'ENOTFOUN',
    resolved: ['example.invalid', 'relay.contoso.invalid', 'worker.contoso.invalid', 'login.microsoftonline.com'],
    proxy: worker.env.HTTPS_PROXY,
    switches: [],
  });
  const guarded = await report('guarded');
  assert.match(guarded.entra, /^\{/);
  assert.deepEqual(guarded, {
    external: 'PAQVILO_OUTBOUND_REFUSED',
    configured: 'GET /relay/a',
    own: 'GET /worker/b',
    entra: guarded.entra,
    resolved: [],
    proxy: null, // neither the service's own nor the machine's
    switches: ['NODE_OPTIONS', 'DOTNET_STARTUP_HOOKS', 'PAQVILO_OUTBOUND_REWRITES'],
  });
  assert.deepEqual(unblocked, {
    open: [],
    guarded: [
      'Companion service worker: outbound: loopback-only cannot block a part of it: it started contoso-tool. ' +
        'Only Node.js and .NET programs are guarded.',
    ],
  });
  assert.deepEqual(ignored.open, []);
  assert.match(ignored.guarded.find((message) => message.includes('service worker ')) ?? '', /\bHTTPS_PROXY\b/);
  if (toolchain)
    assert.deepEqual((await fs.promises.readFile(path.join(directory, 'dotnet.txt'), 'utf8')).trim().split(/\r?\n/), [
      'hook none',
      dotnetRefusal('client', 'https://example.invalid/private'),
      'client network GET /relay/net',
    ]);
});

// @test-kind contract: the only value is loopback-only, and a service's rewrites come before the configured ones.
test('the setting accepts loopback-only alone, and the guard gets the rewrites in the order of the plug-in policy', () => {
  const services = (outbound) => [{ name: 'worker', command: ['node', 'x.mjs'], port: 0, outbound }];
  const parsed = (outbound) => parseSetting('companionServices', services(outbound))[0].outbound;
  assert.equal(parsed('loopback-only'), 'loopback-only');
  assert.equal(parsed(undefined), undefined);
  for (const value of ['loopback', 'none', true, ''])
    assert.throws(() => parsed(value), /outbound must be loopback-only/);
  const rule = (from, port) => ({ from, to: `http://127.0.0.1:${port}/` });
  const previous = { allow: 'loopback', rewrites: [rule(RELAY, 1), rule('https://b.invalid/', 2)] };
  const policy = companionPolicy(previous, { rewrites: [rule(RELAY, 3)], local: true });
  const ordered = [rule(RELAY, 3), rule('https://b.invalid/', 2)];
  assert.deepEqual(effectiveRewrites(policy, null), ordered);
  assert.deepEqual(effectiveRewrites(policy, 'http://127.0.0.1:4'), [
    ...ordered,
    rule('https://login.microsoftonline.com/', 4),
  ]);
  assert.deepEqual(effectiveRewrites(previous, 'http://127.0.0.1:4'), previous.rewrites);
});
