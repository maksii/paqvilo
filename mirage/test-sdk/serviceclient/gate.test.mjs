// @test-kind compatibility: Microsoft Dataverse SDK wire contracts (https://learn.microsoft.com/power-apps/developer/data-platform/webapi/overview) and OAuth client assertions (RFC 7523).
// SDK verification gate: Microsoft.PowerPlatform.Dataverse.Client 1.2.27 (ServiceClient) against the simulated
// Dataverse API. ServiceClient drops the port from the URL, so the simulator listens on a per-run loopback address at :80,
// or on any port that the client reaches through http_proxy (the only route on macOS, which has 127.0.0.1 alone and
// reserves its port 80 for administrators).
// Two passes over one simulator: "soap" (UseWebApi=false, CRUD and messages on /XRMServices/2011/Organization.svc/web)
// and "webapi" (UseWebApi=true, CRUD on the Web API, RetrieveEntityRequest still on SOAP).
// The last tests run the client with a connection string, as a companion service with `serviceClient: true`.
// Runs in the full verification gate (`node scripts/ci.mjs sdk`), or alone with
// `node --test --test-timeout=600000 mirage/test-sdk/serviceclient/gate.test.mjs`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { buildDotnetProject, dotnetGateFiles, dotnetGateSkip, jsonLines, runSdkChild } from '../dotnet-gate.mjs';
import { startGate, clientCredentialsToken } from '../harness.mjs';
import { createSimulator } from '../../api.mjs';
import { makeTemporaryDirectory } from '../../testing/owned-fixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const { project, exe } = dotnetGateFiles(here);
const ORG_CURRENT = [
  "/api/data/v9.0/RetrieveCurrentOrganization(AccessType='Default')",
  '/api/data/v9.0/RetrieveCurrentOrganization(AccessType=%27Default%27)',
];
const SOAP_PATH = '/XRMServices/2011/Organization.svc/web';
const WIDGET_WEB_API = /^(POST|PATCH|DELETE|GET) \/api\/data\/v9\.\d+\/widgets/;

// Steps that must report ok in each pass. The raw Web API probes run only in the soap pass.
const SOAP_STEPS = [
  'construct',
  'org',
  'create',
  'retrieve',
  'update',
  'query',
  'delete',
  'whoami_webapi',
  'soap_crud',
  'soap_query_paging',
  'soap_fetch',
  'soap_associate',
  'soap_execute_multiple',
  'soap_execute_transaction',
  'soap_whoami',
  'soap_callerid',
  'soap_fault_missing',
];
const WEBAPI_STEPS = ['construct', 'org', 'webapi_crud', 'soap_retrieve_entity', 'soap_retrieve_entity_attributes'];

const PASSES = [
  { name: 'soap', useWebApi: 'false', steps: SOAP_STEPS },
  { name: 'webapi', useWebApi: 'true', steps: WEBAPI_STEPS },
];

const ONE_LOOPBACK = process.platform === 'darwin' && 'macOS has no loopback address besides 127.0.0.1';

const dotnetSkip = dotnetGateSkip('ServiceClient gate');

// The SDK drops ports but retains the host; bind the actual gate before building.
const gateHost = () => `127.${randomInt(16, 240)}.${randomInt(1, 255)}.${randomInt(1, 255)}`;

/** Who listens on TCP port 80, for a failure that must name what blocks the gate (Windows only; empty elsewhere). */
function port80Owners() {
  if (process.platform !== 'win32') return '';
  const listening = spawnSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8', windowsHide: true });
  const pids = new Set(
    (listening.stdout ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim().split(/\s+/))
      .filter((cols) => cols[3] === 'LISTENING' && /:80$/.test(cols[1]))
      .map((cols) => cols[4]),
  );
  const owners = [...pids].map((pid) => {
    const task = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    const name = /^"([^"]+)"/.exec(task.stdout?.trim() ?? '')?.[1] ?? 'unknown';
    // PID 4 is the kernel HTTP service (http.sys), shared by IIS, WinRM and other URL reservations.
    return pid === '4' ? 'PID 4 (http.sys)' : `PID ${pid} (${name})`;
  });
  return owners.length ? `; listening on port 80: ${owners.join(', ')}` : '; nothing listens on port 80';
}

test(
  'SDK gate binds an alternate loopback address while the default address is occupied',
  { skip: ONE_LOOPBACK },
  async (t) => {
    const listener = net.createServer((socket) => socket.end('default-listener'));
    await new Promise((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(0, '127.0.0.1', resolve);
    });
    t.after(() => new Promise((resolve) => listener.close(resolve)));
    const host = '127.0.0.2';
    const gate = await startGate({ host, port: listener.address().port });
    t.after(() => gate.close());
    assert.equal(new URL(gate.origin).hostname, host);
    assert.equal(new URL(gate.origin).port, String(listener.address().port));
    const response = await fetch(`${gate.origin}/${gate.tenantId}/.well-known/openid-configuration`);
    assert.equal(response.status, 200);
    assert.equal(typeof (await clientCredentialsToken(gate)), 'string');
    const received = await new Promise((resolve, reject) => {
      const socket = net.connect(listener.address().port, '127.0.0.1');
      socket.once('data', (chunk) => resolve(chunk.toString()));
      socket.once('error', reject);
    });
    assert.equal(received, 'default-listener');
  },
);

test(
  'an exclusive Windows wildcard listener blocks SDK loopback until its owner releases it',
  { skip: process.platform !== 'win32' },
  async (t) => {
    // Node's Windows sockets use SO_REUSEADDR; use an owned .NET exclusive socket
    // to reproduce HTTP.sys-style ownership without changing services or occupying :80.
    const blocker = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '$listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Any, 0); $listener.ExclusiveAddressUse = $true; $listener.Start(); try { [Console]::WriteLine($listener.LocalEndpoint.Port); [Console]::ReadLine() | Out-Null } finally { $listener.Stop() }',
      ],
      { windowsHide: true },
    );
    let launchError;
    blocker.once('error', (error) => {
      launchError = error;
    });
    const closed = new Promise((resolve) => blocker.once('close', resolve));
    t.after(() => {
      blocker.kill();
      return closed;
    });
    const lines = createInterface({ input: blocker.stdout });
    t.after(() => lines.close());
    const { value } = await lines[Symbol.asyncIterator]().next();
    assert.ifError(launchError);
    const port = Number(value);
    assert.ok(Number.isInteger(port) && port > 0, 'exclusive listener must report its bound port');
    const host = '127.0.0.2';
    // Register unexpected success for cleanup before asserting, so a regression cannot leak a server.
    await assert.rejects(
      async () => {
        const unexpected = await startGate({ host, port });
        t.after(() => unexpected.close());
      },
      { code: 'EACCES' },
    );
    blocker.stdin.end('\n');
    assert.equal(await closed, 0);
    const gate = await startGate({ host, port });
    t.after(() => gate.close());
    const response = await fetch(`${gate.origin}/${gate.tenantId}/.well-known/openid-configuration`);
    assert.equal(response.status, 200);
  },
);

// All tests run the same client. Build only after a gate binds, whichever test runs first.
let built = false;

function buildGate(t) {
  if (built && fs.existsSync(exe)) return;
  const buildStarted = Date.now();
  buildDotnetProject(project);
  const buildMs = Date.now() - buildStarted;
  assert.ok(fs.existsSync(exe), `built executable not found: ${exe}`);
  t.diagnostic(`dotnet build: ${buildMs} ms`);
  built = true;
}

/** Runs both passes of the built client, with `clientEnvironment` deciding how it reaches the simulator. */
async function runPasses(t, gate, clientEnvironment) {
  buildGate(t);

  const token = await clientCredentialsToken(gate);

  // CallerId target: an extra systemuser beside the application user the simulator already holds, so impersonation resolves a real principal.
  const impersonatedId = randomUUID();
  await gate.store.transact(() => {
    (gate.store.state.tables.systemuser ??= []).push({
      systemuserid: impersonatedId,
      fullname: 'Gate Impersonated User',
      domainname: 'impersonated@sdkgate.test',
      isdisabled: false,
    });
  });

  const failures = [];
  for (const pass of PASSES) {
    const before = gate.requests().length;
    const runStarted = Date.now();
    const run = await runSdkChild(exe, [], {
      ...clientEnvironment,
      SIM_ORG: gate.origin,
      SIM_ORG_ID: gate.organizationId,
      SIM_TOKEN: token,
      SIM_IMPERSONATE_ID: impersonatedId,
      SIM_USE_WEBAPI: pass.useWebApi,
    });
    t.diagnostic(`${pass.name} pass: ${Date.now() - runStarted} ms, exit ${run.status}`);

    const steps = jsonLines(run.stdout);
    t.diagnostic(
      `${pass.name} pass steps:\n${steps.map((s) => `${s.step}: ${s.ok ? 'ok' : 'FAIL'} ${s.detail}`).join('\n')}`,
    );

    const passRequests = gate
      .requests()
      .slice(before)
      .map((entry) => `${entry.method} ${entry.path} ${entry.status}`);
    t.diagnostic(`${pass.name} pass simulator requests (${passRequests.length}):\n${passRequests.join('\n')}`);

    for (const name of pass.steps)
      assert.ok(
        steps.some((s) => s.step === name && s.pass === pass.name),
        `${pass.name}: step "${name}" missing; exit ${run.status}\n${run.stderr.slice(-2000)}`,
      );

    for (const step of steps.filter((s) => !s.ok)) failures.push({ pass: pass.name, ...step });

    const paths = passRequests.map((line) => line.split(' ')[1]);
    assert.ok(
      paths.includes(SOAP_PATH),
      `${pass.name}: simulator should record the SOAP request ${SOAP_PATH}; saw ${JSON.stringify(paths)}`,
    );
    if (pass.useWebApi === 'true') {
      assert.ok(
        passRequests.some((line) => WIDGET_WEB_API.test(line)),
        `webapi pass: CRUD should reach the Web API for widgets; saw ${JSON.stringify(passRequests)}`,
      );
    }
    // The executable exits 1 when any step reports a failure.
    assert.equal(
      run.status,
      steps.some((s) => !s.ok) ? 1 : 0,
      `${pass.name}: Gate exit code ${run.status}\n${run.stderr.slice(-2000)}`,
    );
  }

  assert.deepEqual(failures, [], 'every ServiceClient step must succeed');
  const paths = gate.requests().map((entry) => entry.path);
  assert.ok(
    paths.some((p) => ORG_CURRENT.includes(p)),
    `simulator should record RetrieveCurrentOrganization; saw ${JSON.stringify(paths)}`,
  );
}

test(
  'Microsoft.PowerPlatform.Dataverse.Client (ServiceClient) gate against the simulator',
  { timeout: 600_000, skip: ONE_LOOPBACK || dotnetSkip },
  async (t) => {
    const host = gateHost();
    let gate;
    try {
      gate = await startGate({ host, port: 80 });
    } catch (error) {
      if (!['EADDRINUSE', 'EACCES', 'EADDRNOTAVAIL'].includes(error.code)) throw error;
      if (process.env.PAQ_TEST_REQUIRE_SDK_GATES === '1')
        throw new Error(
          `port 80 on ${host} is unavailable (${error.code})${port80Owners()}; the required ServiceClient gate cannot run`,
          {
            cause: error,
          },
        );
      t.skip(`port 80 on ${host} is unavailable (${error.code}): ServiceClient drops the port`);
      return;
    }
    t.after(() => gate.close());
    assert.equal(gate.origin, `http://${host}`, `simulator origin must carry no port, got ${gate.origin}`);

    const noProxy = [process.env.no_proxy ?? process.env.NO_PROXY, host].filter(Boolean).join(',');
    await runPasses(t, gate, { no_proxy: noProxy, NO_PROXY: noProxy });
  },
);

test(
  'ServiceClient reaches a simulator on any port through http_proxy',
  { timeout: 600_000, skip: dotnetSkip },
  async (t) => {
    const gate = await startGate();
    t.after(() => gate.close());
    assert.notEqual(new URL(gate.origin).port, '', 'the simulator must listen on a port ServiceClient drops');
    // Both names: Windows keeps one of them.
    await runPasses(t, gate, {
      http_proxy: gate.origin,
      HTTP_PROXY: gate.origin,
      no_proxy: '',
      NO_PROXY: '',
      SIM_TOKEN_ENDPOINT: `${gate.origin}/${gate.tenantId}/oauth2/v2.0/token`,
      SIM_CLIENT_ID: gate.clientId,
      SIM_CLIENT_SECRET: gate.clientSecret,
    });
  },
);

for (const outbound of ['loopback-only', undefined])
  test(
    `ServiceClient(connectionString) connects from a companion service ${outbound ? 'behind' : 'without'} the outbound guard`,
    { timeout: 600_000, skip: dotnetSkip },
    async (t) => {
      buildGate(t);
      const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-serviceclient-'));
      t.after(() => fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
      const report = path.join(directory, 'report.json');
      const appId = '44444444-4444-4444-8444-444444444444';
      const runtime = await createSimulator({
        projectRoot: directory,
        stateDir: directory,
        runtime: { kind: 'dataverse-api' },
        dataverse: {
          enabled: true,
          port: 0,
          tds: { enabled: false },
          applications: [{ appId, displayName: 'Orders', roles: ['System Administrator'] }],
        },
        companionServices: [
          {
            name: 'orders',
            command: [exe],
            admin: false,
            captureStderr: true,
            entraAuthority: 'local',
            clientId: appId,
            serviceClient: true,
            ...(outbound && { outbound }),
            env: {
              SIM_CONNECTION:
                'AuthType=ClientSecret;Url=${dataverseOrigin};ClientId=${clientId};ClientSecret=${clientSecret}',
              SIM_REPORT: report,
            },
          },
        ],
      });
      t.after(() => runtime.close());

      const { passes, network } = JSON.parse(await fs.promises.readFile(report, 'utf8'));
      for (const pass of passes) {
        assert.equal(pass.error, undefined);
        assert.deepEqual([pass.name, pass.left], ['Contoso', 0]);
        assert.match(pass.user, /^(?!0{8}-)[\da-f-]{36}$/);
      }
      // MSAL asks login.microsoftonline.com about an unknown authority: that question too stays on this computer.
      assert.deepEqual(network, [new URL(runtime.dataverse.origin).host]);
      const question = runtime.dataverse.requests().find((entry) => entry.path === '/common/discovery/instance');
      assert.equal(question?.status, 200);
    },
  );
