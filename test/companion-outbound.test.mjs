// @test-kind security: a companion service with outbound: loopback-only cannot call another host by its standard clients.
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
import { outboundGuard } from '../mirage/lib/outbound-guard.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { workspace } from './mirage-stop-workspace.mjs';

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
    ];
    const env = guard.environment(own, ['dotnet']);
    for (const prefix of [[], [program, 'start', toolchain.dotnet]]) {
      const { stdout, stderr } = await output(toolchain.dotnet, [...prefix, program, ...calls], { env });
      assert.deepEqual(stdout.trim().split(/\r?\n/), expected, stderr);
    }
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
const resolved = [];
const lookup = dns.lookup;
dns.lookup = (name, options, done) => {
  if (!name.endsWith('.invalid') && !name.endsWith('microsoftonline.com')) return lookup(name, options, done);
  resolved.push(name);
  (done ?? options)(Object.assign(new Error('recorded'), { code: 'ENOTFOUND' }));
};
const call = (url) => fetch(url).then((response) => response.text(), (error) => error.cause.code);
const report = {
  external: await call('https://example.invalid/'),
  configured: await call('https://relay.contoso.invalid/a'),
  own: await call('https://worker.contoso.invalid/b'),
  entra: (await call('https://login.microsoftonline.com/common/discovery/v2.0/keys')).slice(0, 8),
  resolved,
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
    entraAuthority: 'local',
    pluginOutbound: { rewrites: [{ from: 'https://worker.contoso.invalid/', to: local + 'worker/' }] },
  };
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
  const report = async (profile) => {
    await start([...site, '--profile', profile]);
    assert.equal((await run(['mirage', 'stop', ...site])).status, 0);
    return JSON.parse(await fs.promises.readFile(path.join(directory, 'report.json'), 'utf8'));
  };
  assert.deepEqual(await report('open'), {
    external: 'ENOTFOUND',
    configured: 'ENOTFOUND',
    own: 'ENOTFOUND',
    entra: 'ENOTFOUN',
    resolved: ['example.invalid', 'relay.contoso.invalid', 'worker.contoso.invalid', 'login.microsoftonline.com'],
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
    switches: ['NODE_OPTIONS', 'DOTNET_STARTUP_HOOKS', 'PAQVILO_OUTBOUND_REWRITES'],
  });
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
