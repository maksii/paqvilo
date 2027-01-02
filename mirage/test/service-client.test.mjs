// @test-kind contract: serviceClient of a companion service and --service-client of the Functions host lead ServiceClient connection strings to the local Dataverse API.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { functionsHostOptions } from '../functions-host.mjs';
import { dotnetCompile } from '../lib/clr-dotnet.mjs';
import { dotnetToolchain } from '../lib/clr-toolchain.mjs';
import { parseSetting } from '../lib/config-keys.mjs';
import { outboundGuard } from '../lib/outbound-guard.mjs';
import { companionServiceClients, serviceClientEnvironment } from '../lib/service-client.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

const toolchain = dotnetToolchain();
const skip = !toolchain && 'needs a .NET SDK 10 or later';

const CALLS = `
using System;
using System.Collections.Generic;
using System.Net.Http;
class Calls {
 static void Main(string[] urls) {
  foreach(var url in urls)using(var client=new HttpClient())try {
   var answer=client.GetAsync(url).GetAwaiter().GetResult();
   IEnumerable<string> challenge;
   answer.Headers.TryGetValues("WWW-Authenticate",out challenge);
   Console.WriteLine(answer.Content.ReadAsStringAsync().GetAwaiter().GetResult()+(challenge==null?"":" | "+string.Join(" + ",challenge)));
  } catch(Exception error) { Console.WriteLine("refused "+(error.GetBaseException().Message.Contains("loopback only")?"by the guard":error.ToString())); }
 }
}`;

async function folder(t) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-service-client-test-'));
  ownedFixture(t).remove(() => fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

/** Answers with its name, the Host header and the path; `challenge()` makes it a 401. */
async function listener(t, name, challenge) {
  const server = http.createServer((request, response) => {
    if (challenge) response.writeHead(401, { 'WWW-Authenticate': challenge() });
    response.end(`${name} ${request.headers.host} ${request.url}`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  ownedFixture(t).add(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

function compile(directory) {
  const source = path.join(directory, 'Calls.cs');
  const out = path.join(directory, 'Calls.dll');
  fs.writeFileSync(source, CALLS);
  const inputs = {
    csc: path.join(toolchain.sdkDirectory, 'Roslyn', 'bincore', 'csc.dll'),
    compile: [path.join(toolchain.sdkDirectory, 'ref', 'netstandard.dll')],
  };
  // hang guard only
  const build = dotnetCompile(toolchain, inputs, {
    out,
    target: 'exe',
    sources: [source],
    run: spawnSync,
    timeout: 170_000,
  });
  assert.equal(build.status, 0, String(build.stdout) + build.stderr);
  const framework = { name: 'Microsoft.NETCore.App', version: '10.0.0' };
  fs.writeFileSync(
    path.join(directory, 'Calls.runtimeconfig.json'),
    JSON.stringify({ runtimeOptions: { tfm: 'net10.0', rollForward: 'Major', framework } }),
  );
  return out;
}

async function lines(program, urls, env) {
  const child = spawn(toolchain.dotnet, [program, ...urls], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  let text = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => (text += chunk));
  await once(child, 'close');
  return text.trim().split(/\r?\n/);
}

test(
  'the hook leads the calls of ServiceClient to the local API and its authority, and no other call',
  { skip },
  async (t) => {
    const authority = await listener(t, 'authority');
    const challenge = () => `Bearer authorization_uri=${authority}/tenant/oauth2/authorize, resource_id=invented`;
    const api = await listener(t, 'api', challenge);
    const other = await listener(t, 'other', challenge);
    const program = compile(await folder(t));
    const https = authority.replace('http:', 'https:');
    const { port } = new URL(authority);
    const question = (about) =>
      '/common/discovery/instance?api-version=1.1&authorization_endpoint=' + encodeURIComponent(about);
    const encrypted = challenge().replace('http:', 'https:');
    const calls = [
      [other + '/XRMServices/x', `other ${new URL(other).host} /XRMServices/x | ${challenge()}`],
      [api + '/XRMServices/x', `api ${new URL(api).host} /XRMServices/x | ${encrypted}`],
      [https + '/tenant/token', `authority ${new URL(authority).host} /tenant/token`],
      [
        `https://login.microsoftonline.com:${port}${question(https + '/tenant/')}`,
        `authority ${new URL(authority).host} ${question(https + '/tenant/')}`,
      ],
      [
        'http://127.0.0.1/api/data/v9.0/accounts?$top=1',
        `api ${new URL(api).host} /api/data/v9.0/accounts?$top=1 | ${encrypted}`,
      ],
    ];
    const app = { name: 'orders', serviceClient: true, devServer: { env: { ...process.env } } };
    const clients = companionServiceClients([app], { origin: api, authorityOrigin: authority });
    const guard = outboundGuard(clients.rewrites);
    ownedFixture(t).add(clients.close);
    ownedFixture(t).add(guard.close);
    const run = (list, env) =>
      lines(
        program,
        list.map(([url]) => url),
        env,
      );
    const expected = (list) => list.map(([, line]) => line);

    assert.deepEqual(await run(calls, app.devServer.env), expected(calls));
    // Another tenant's question keeps its address, so the guard refuses it.
    const guarded = [
      ...calls,
      ['https://login.microsoftonline.com' + question('https://login.contoso.invalid/tenant/'), 'refused by the guard'],
      ['https://login.microsoftonline.com/tenant/oauth2/v2.0/token', 'refused by the guard'],
    ];
    assert.deepEqual(await run(guarded, guard.environment(app.devServer.env)), expected(guarded));
  },
);

test('a service that asks for it gets the hook before its own hooks, and the folder goes away', { skip }, () => {
  const apps = [
    { name: 'plain', devServer: { env: {} } },
    { name: 'orders', serviceClient: true, devServer: { env: { DOTNET_STARTUP_HOOKS: 'ContosoHook.dll' } } },
  ];
  const { rewrites, close } = companionServiceClients(apps, { origin: 'http://127.0.0.1:9001' });
  assert.deepEqual(apps[0].devServer.env, {});
  const { env } = apps[1].devServer;
  const [hook, own] = env.DOTNET_STARTUP_HOOKS.split(path.delimiter);
  assert.deepEqual([own, env.PAQVILO_SERVICE_CLIENT_ORIGIN], ['ContosoHook.dll', 'http://127.0.0.1:9001']);
  assert.ok(fs.existsSync(hook));
  assert.deepEqual(rewrites, [
    {
      from: 'https://login.microsoftonline.com:9001/common/discovery/instance',
      to: 'http://127.0.0.1:9001/common/discovery/instance',
    },
  ]);
  close();
  assert.ok(!fs.existsSync(path.dirname(hook)));
});

test('serviceClient names what it lacks: the Dataverse API or a .NET SDK', () => {
  const app = { name: 'orders', serviceClient: true, devServer: { env: {} } };
  assert.throws(
    () => companionServiceClients([app], undefined),
    /service orders: serviceClient requires the local Dataverse API/,
  );
  assert.throws(
    () => serviceClientEnvironment({}, { origin: 'http://127.0.0.1:9001', into: '.', toolchain: null }),
    /serviceClient needs a \.NET SDK 10 or later/,
  );
});

test('the settings accept only true, false and a loopback origin', () => {
  const [service] = parseSetting('companionServices', [{ name: 'orders', command: ['orders'], serviceClient: true }]);
  assert.equal(service.serviceClient, true);
  assert.throws(
    () => parseSetting('companionServices', [{ name: 'orders', command: ['orders'], serviceClient: 'yes' }]),
    /serviceClient must be boolean/,
  );
  const parse = (value) => functionsHostOptions(['--app', '.', '--service-client', value], {}).serviceClient;
  assert.equal(parse('http://127.0.0.1:9001/'), 'http://127.0.0.1:9001');
  for (const refused of [
    'https://contoso.crm4.dynamics.com',
    'https://127.0.0.1:9001',
    'http://127.0.0.1:9001/api',
    'x',
  ])
    assert.throws(() => parse(refused), /--service-client must be the http loopback origin/);
});
