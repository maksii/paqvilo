// @test-kind compatibility: Microsoft Dataverse SDK wire contracts (https://learn.microsoft.com/power-apps/developer/data-platform/webapi/overview) and OAuth client assertions (RFC 7523).
// SDK verification gate: Microsoft's PowerApps-Samples WebAPIService library (pinned in PINNED_COMMIT.txt,
// cloned outside the repo under .paqvilo/sdk-gates/) replaying its request shapes against the simulated Dataverse API.
// Full verification requires this prepared client; direct optional runs report unavailable tooling explicitly.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDotnetProject, dotnetGateFiles, dotnetGateSkip, jsonLines, runSdkChild } from '../dotnet-gate.mjs';
import { startGate, clientCredentialsToken } from '../harness.mjs';
import { requireSdkSample } from '../../../scripts/sdk-preparation.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const { project, exe } = dotnetGateFiles(here);
const REQUIRED = ['construct', 'whoami', 'create', 'retrieve', 'update', 'retrieveMultiple', 'delete', 'batch'];

const skip = dotnetGateSkip('WebAPIService gate');

test('PowerApps-Samples WebAPIService replays against the simulator', { timeout: 600_000, skip }, async (t) => {
  assert.doesNotThrow(() => requireSdkSample(path.resolve(here, '../../..')));
  buildDotnetProject(project);
  assert.ok(fs.existsSync(exe), `built executable not found: ${exe}`);

  const gate = await startGate();
  t.after(() => gate.close());
  const token = await clientCredentialsToken(gate);

  const run = await runSdkChild(exe, [], { SIM_ORG: gate.origin, SIM_TOKEN: token });
  const steps = jsonLines(run.stdout);
  t.diagnostic(steps.map((s) => `${s.step}: ${s.ok ? 'ok' : 'FAIL'} ${s.detail}`).join('\n'));

  for (const name of REQUIRED)
    assert.ok(
      steps.some((s) => s.step === name),
      `step "${name}" missing; exit ${run.status}\n${run.stderr.slice(-2000)}`,
    );
  const failed = steps.filter((s) => !s.ok);
  assert.deepEqual(failed, [], 'every WebAPIService step must succeed, including the $batch change set');
  assert.equal(run.status, 0, `Gate exit code ${run.status}\n${run.stderr.slice(-2000)}`);
  assert.ok(
    JSON.stringify(gate.requests()).includes('/api/data/v9.2/WhoAmI'),
    'simulator should record the WhoAmI request',
  );
});
