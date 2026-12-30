// @test-kind tooling: loading Lense helpers does not initialize the renderer, Dataverse HTTP client or Mirage CLI.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { trackModules } from '../mirage/test/module-loading.mjs';
import test from 'node:test';
import { makeTemporaryDirectory, removeFixtureDirectory } from '../mirage/testing/owned-fixture.mjs';

test('Lense imports load only the services needed by each entry point', async (t) => {
  const loaded = trackModules(t, '..');
  const unloaded = (file) => assert.equal(loaded(file), false, file);

  const directory = await makeTemporaryDirectory(path.join(tmpdir(), 'paqvilo-imports-'));
  t.after(() => removeFixtureDirectory(directory));
  const { auditCodeComponents } = await import('../lense/pcf-audit.mjs');
  assert.equal((await auditCodeComponents({ sourceDir: directory })).references, 0);
  unloaded('lense/source-inspection');
  unloaded('mirage/lib/solution-schema');
  unloaded('mirage/lib/code-components');

  await import('../lense/dataverse/connection.mjs');
  unloaded('lense/dataverse/client');
  await import('../lense/commands/resources.mjs');
  await import('../lense/browser.mjs');
  unloaded('lense/html-rewriter');
  unloaded('mirage/lib/page-resources');
  await import('../lense/commands/dev.mjs');
  unloaded('lense/dev-sessions');
  unloaded('lense/panel');
  await import('../lense/source-inspection.mjs');
  assert.ok(loaded('lense/source-inspection'));
  unloaded('mirage/lib/liquid');
  await import('../lense/panel.mjs');
  unloaded('lense/commands/mirage');
  const config = path.join(directory, 'paqvilo.config.yml');
  const project = path.join(directory, 'project.yml');
  const { previewSessions } = await import('../lense/setup/preview.mjs');
  await previewSessions({ kind: 'project', file: project });
  unloaded('lense/commands/mirage');
  const { stopSelectedPreview } = await import('../lense/setup/preview-command.mjs');
  await stopSelectedPreview({ since: new Date().toISOString() }, { file: config, site: 'sample' });
  unloaded('lense/commands/mirage');
  await import('../lense/commands/list.mjs');
  unloaded('lense/model-driven');
  unloaded('lense/commands/mirage');
  const { collectDoctor } = await import('../lense/commands/doctor.mjs');
  const runtime = { kind: 'dataverse-api' };
  await fs.writeFile(config, JSON.stringify({ sites: { api: { mirage: { runtime, project: 'project.yml' } } } }));
  await fs.writeFile(
    project,
    JSON.stringify({ version: 2, runtime, solutions: [], port: 0, dataPacks: ['./pack.mjs'] }),
  );
  await fs.writeFile(path.join(directory, 'pack.mjs'), "throw new Error('Doctor must not execute data packs');");
  const { report } = await collectDoctor({ config, site: 'api', mirage: true }, { processEnv: {} });
  assert.equal(report.reports[0].mirage.project.ready, true);
  unloaded('mirage/lib/provider-modules');
  unloaded('lense/commands/mirage');
});
