// @test-kind compatibility: unmodified Azure.Storage.Blobs, Azure.Storage.Queues, Azure.Data.Tables and Azure.Messaging.ServiceBus .NET clients against the loopback Azure endpoints of a standalone runtime; expected refusals follow results recorded from Azure on 2026-12-22.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectionSettings } from '../../lib/connection-settings.mjs';
import { outboundGuard } from '../../lib/outbound-guard.mjs';
import { startAzureRuntime } from '../../test/support/azure-runtime.mjs';

const project = path.join(path.dirname(fileURLToPath(import.meta.url)), 'Gate');
const exe = path.join(project, 'bin', 'Release', 'net11.0', process.platform === 'win32' ? 'Gate.exe' : 'Gate');
const REQUIRED = {
  full: [
    ...['container', 'taggedUpload', 'tags', 'blocks', 'conditions', 'tagConditions', 'list', 'sas'].map(
      (n) => `blob.${n}`,
    ),
    ...['lifecycle', 'messages', 'time', 'flow'].map((n) => `queue.${n}`),
    ...['lifecycle', 'query', 'refusals'].map((n) => `table.${n}`),
    ...['queue', 'batch', 'topicTo', 'deadLetter', 'scheduled', 'defer', 'settlement', 'activation', 'expiry'].map(
      (n) => `bus.${n}`,
    ),
    ...['unmatched', 'processor', 'sessions', 'rules', 'refusals', 'leave'].map((n) => `bus.${n}`),
  ],
  restart: ['restart.blob', 'restart.queue', 'restart.table', 'restart.message'],
};
const messaging = {
  local: {
    kind: 'local-queue',
    queues: {
      orders: { maxDeliveryCount: 3 },
      kept: {},
      short: { lockDurationMs: 1000 },
      expiring: { deadLetterOnExpiration: true },
      steps: { requiresSession: true },
    },
    topics: {
      events: {
        subscriptions: {
          billing: { filters: [{ to: 'billing' }] },
          shipping: { filters: [{ to: 'shipping' }] },
          audit: {},
        },
      },
      quiet: {},
      news: { subscriptions: { all: {} } },
    },
  },
};

const dotnet = spawnSync('dotnet', ['--version'], { encoding: 'utf8' });
const skip =
  dotnet.status === 0 || process.env.PAQ_TEST_REQUIRE_SDK_GATES === '1'
    ? false
    : 'dotnet is not installed: Azure client gate skipped';

/** Runs the client process. Async: spawnSync would block this event loop and starve the in-process endpoints. */
function runClients({ storage, serviceBus }, { phase, signal, guard }) {
  const env = { ...process.env, GATE_PHASE: phase, GATE_ONLY: '', GATE_STORAGE: storage, GATE_SERVICEBUS: serviceBus };
  return new Promise((resolve, reject) => {
    const child = spawn(exe, [], {
      env: guard ? guard.environment(env) : env,
      windowsHide: true,
      signal,
    });
    let stdout = '',
      stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', reject);
    child.on('close', (status) => {
      const lines = stdout.split(/\r?\n/).filter((line) => line.startsWith('{'));
      resolve({ status, stderr: stderr.slice(-2000), steps: lines.map((line) => JSON.parse(line)) });
    });
  });
}

const FLOW = { account: 'contosofiles', queue: 'flow-orders' };
const connectorId = 'shared_azurequeues';
const connections = connectionSettings({
  [connectorId]: { provider: 'azure-queues', connector: connectorId, settings: { parameters: FLOW } },
});
/** An action of the flow Queues connector on the queue that the clients use too. */
async function flowAction(sim, operationId, fields = {}) {
  const { connectors } = sim.organization.api.providers;
  const { body } = await connectors.invoke({
    connectorId,
    operationId,
    connection: connectors.resolve({ connectorId, connectionId: connectorId }),
    parameters: { storageAccountName: FLOW.account, queueName: FLOW.queue, ...fields },
  });
  return body;
}

test(
  'Azure SDK clients use the local Blob, Queue, Table and Service Bus endpoints',
  { timeout: 600_000, skip },
  async (t) => {
    const build = spawnSync('dotnet', ['build', project, '-c', 'Release', '-nologo', '--disable-build-servers'], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    assert.equal(build.status, 0, `dotnet build failed:\n${`${build.stdout}${build.stderr}`.slice(-4000)}`);
    const start = await startAzureRuntime(t, { connections, providers: { azureEndpoints: true, messaging } });
    const guard = outboundGuard([]);
    t.after(guard.close);
    // The second phase reads, after a restart, what the first one left behind. It runs under the outbound guard of companion
    // services, which must let the clients reach the endpoints.
    for (const phase of ['full', 'restart']) {
      const sim = await start();
      if (phase === 'full') {
        await flowAction(sim, 'PutQueue_V2');
        await flowAction(sim, 'PutMessage_V2', { message: 'from a flow' });
      }
      const run = await runClients(sim.azureEndpoints.connectionStrings(), {
        phase,
        signal: t.signal,
        guard: phase === 'restart' && guard,
      });
      const left = phase === 'full' ? await flowAction(sim, 'GetMessages_V2', { numofmessages: 5 }) : null;
      await sim.close();
      t.diagnostic(run.steps.map((step) => `${step.step}: ${step.ok ? 'ok' : 'FAIL'} ${step.detail}`).join('\n'));
      assert.deepEqual(
        run.steps.filter(({ ok }) => !ok),
        [],
      );
      assert.deepEqual(run.steps.map(({ step }) => step).sort(), [...REQUIRED[phase]].sort(), run.stderr);
      assert.equal(run.status, 0, run.stderr);
      if (left)
        assert.deepEqual(
          left.QueueMessagesList.QueueMessage.map(({ MessageText }) => MessageText),
          ['from a client'],
        );
    }
  },
);
