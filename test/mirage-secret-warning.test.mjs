// @test-kind contract: start, status and preflight name the environment variable that a Dataverse application's secret needs (mirage/docs/dataverse-api.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { smallPortal } from './helpers/small-portal.mjs';
import { ownStartedRuntimes } from './helpers/mirage-runtimes.mjs';
import { SCENARIO_HANG_GUARD_MS } from './helpers/bounded-command.mjs';

const appId = '22222222-2222-4222-8222-222222222222';
const variable = 'MIRAGE_TEST_UNSET_SECRET';

test('a start warns about an unset application secret', { timeout: SCENARIO_HANG_GUARD_MS }, async (t) => {
  const { directory, write, run } = smallPortal(t);
  ownStartedRuntimes(t, [], { ownershipFile: path.join(directory, '.paqvilo/mirage/sessions.json') });
  write('mirage.project.yml', {
    version: 2,
    runtime: { kind: 'dataverse-api' },
    dataverse: {
      enabled: true,
      port: 0,
      applications: [{ appId, displayName: 'Contoso client', secretEnvironmentVariable: variable }],
    },
  });
  const project = ['--project', 'mirage.project.yml'];
  const warning = new RegExp(`'Contoso client' \\(${appId}\\) .*environment variable ${variable} is not set`);
  const outputs = [];
  for (const command of ['preflight', 'start', 'status', 'stop']) {
    const { status, stdout, stderr } = await run('mirage', command, ...project);
    assert.equal(status, 0, `${command}: ${stdout}${stderr}`);
    outputs.push(stdout + stderr);
  }
  for (const output of outputs.slice(0, 3)) {
    assert.match(output, warning);
    assert.equal(output.split(`${variable} is not set`).length, 2, 'the warning is printed once');
  }
});
