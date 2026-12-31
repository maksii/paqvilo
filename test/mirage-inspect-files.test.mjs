// @test-kind contract: mirage inspect of every project kind names the files it read, the personal one included (docs/configuration.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { smallPortal } from './helpers/small-portal.mjs';
import { SCENARIO_HANG_GUARD_MS } from './helpers/bounded-command.mjs';

test('inspect names the project file and its personal file', { timeout: SCENARIO_HANG_GUARD_MS }, async (t) => {
  const { file, write, hosted: run } = smallPortal(t);
  const inspected = async (content) => {
    const configFile = write('mirage.project.yml', content);
    const { status, stdout, stderr } = await run('mirage', 'inspect', '--project', 'mirage.project.yml', '--json');
    assert.equal(status, 0, stdout + stderr);
    const report = JSON.parse(stdout);
    assert.equal(report.configFile, configFile);
    return report;
  };
  const projects = [
    { version: 2, runtime: { kind: 'dataverse-api' } },
    { version: 2, runtime: { kind: 'model-driven' } },
    { version: 2, portals: [{ id: 'main', path: './portal' }] },
  ];
  for (const project of projects) assert.equal('localFile' in (await inspected(project)), false);
  const localFile = write('mirage.project.local.yml', { lcid: 1036 });
  for (const project of projects) assert.equal((await inspected(project)).localFile, localFile);
  // A version 1 file reads no personal file, and says so.
  const first = await inspected({ version: 1, portals: [{ id: 'main', path: './portal' }] });
  assert.equal(first.localFile, undefined);
  assert.ok(
    first.diagnostics?.some(({ code }) => code === 'PROJECT_LOCAL_FILE_IGNORED'),
    JSON.stringify(first).slice(0, 400),
  );
  assert.ok(fs.existsSync(file('mirage.project.local.yml')));
});
