// @test-kind compatibility: unmodified Azure.Storage.Blobs, Azure.Data.Tables and Azure.Messaging.ServiceBus .NET clients against the loopback Azure endpoints of a standalone runtime; expected refusals follow results recorded from Azure on 2026-12-22.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startAzureRuntime } from '../../test/support/azure-runtime.mjs';

const project = path.join(path.dirname(fileURLToPath(import.meta.url)), 'Gate');
const exe = path.join(project, 'bin', 'Release', 'net11.0', process.platform === 'win32' ? 'Gate.exe' : 'Gate');
const REQUIRED = {
  full: [
    ...['container', 'taggedUpload', 'tags', 'blocks', 'conditions', 'tagConditions', 'list', 'sas'].map(
      (n) => `blob.${n}`,
    ),
    ...['lifecycle', 'query', 'refusals'].map((n) => `table.${n}`),
    ...['queue', 'batch', 'topicTo', 'deadLetter', 'scheduled', 'defer', 'settlement', 'activation', 'expiry'].map(
      (n) => `bus.${n}`,
    ),
    ...['unmatched', 'processor', 'refusals', 'leave'].map((n) => `bus.${n}`),
  ],
  restart: ['restart.blob', 'restart.table', 'restart.message'],
};
const messaging = {
  local: {
    kind: 'local-queue',
    queues: {
      orders: { maxDeliveryCount: 3 },
      kept: {},
      short: { lockDurationMs: 1000 },
      expiring: { deadLetterOnExpiration: true },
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
    },
  },
};

const dotnet = spawnSync('dotnet', ['--version'], { encoding: 'utf8' });
const skip =
  dotnet.status === 0 || process.env.PAQ_TEST_REQUIRE_SDK_GATES === '1'
    ? false
    : 'dotnet is not installed: Azure client gate skipped';

/** Runs the client process. Async: spawnSync would block this event loop and starve the in-process endpoints. */
function runClients({ storage, serviceBus }, phase, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, [], {
      env: { ...process.env, GATE_PHASE: phase, GATE_ONLY: '', GATE_STORAGE: storage, GATE_SERVICEBUS: serviceBus },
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

test('Azure SDK clients use the local Blob, Table and Service Bus endpoints', { timeout: 600_000, skip }, async (t) => {
  const build = spawnSync('dotnet', ['build', project, '-c', 'Release', '-nologo'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(build.status, 0, `dotnet build failed:\n${`${build.stdout}${build.stderr}`.slice(-4000)}`);
  const start = await startAzureRuntime(t, { providers: { azureEndpoints: true, messaging } });
  // The second phase reads, after a restart, what the first one left behind.
  for (const phase of ['full', 'restart']) {
    const sim = await start();
    const run = await runClients(sim.azureEndpoints.connectionStrings(), phase, t.signal);
    await sim.close();
    t.diagnostic(run.steps.map((step) => `${step.step}: ${step.ok ? 'ok' : 'FAIL'} ${step.detail}`).join('\n'));
    assert.deepEqual(
      run.steps.filter(({ ok }) => !ok),
      [],
    );
    assert.deepEqual(run.steps.map(({ step }) => step).sort(), [...REQUIRED[phase]].sort(), run.stderr);
    assert.equal(run.status, 0, run.stderr);
  }
});
