// @test-kind tooling: loading Lense helpers does not initialize the renderer, Dataverse HTTP client or Mirage CLI.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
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

// @test-kind contract: the lazily loaded YAML library (lense/yaml-lazy.mjs) hands out the library's own exports, all of them, and loads the copy that the tests import statically (test/helpers/yaml.mjs).
test('the lazy YAML import hands out the library itself', async (t) => {
  const library = createRequire(new URL('../lense/yaml-lazy.mjs', import.meta.url))('yaml');
  const { default: YAML, ...named } = await import('../lense/yaml-lazy.mjs');
  assert.equal((await import('./helpers/yaml.mjs')).default, library, 'one copy for the static and the lazy import');
  // Every export of the library, each one the library's own value: a class of the facade is the class of a document.
  assert.deepEqual(Object.keys(YAML).sort(), Object.keys(library).sort());
  for (const name of Object.keys(library)) assert.equal(YAML[name], library[name], name);
  assert.ok(Object.isFrozen(YAML));
  // A member is read from the library at each use: one that a test replaces there is the one called here, and a
  // member that is set here is set on the library.
  const replaced = t.mock.method(library, 'parse', () => 'replaced');
  assert.equal(YAML.parse('a: 1'), 'replaced');
  replaced.mock.restore();
  assert.deepEqual(YAML.parse('a: 1'), { a: 1 });
  const { stringify } = library;
  YAML.stringify = () => 'set';
  assert.equal(library.stringify({}), 'set');
  YAML.stringify = stringify;
  assert.equal(library.stringify, stringify);
  const document = YAML.parseDocument('list: [1, 2]\nanchor: &a text\nalias: *a\n', {
    lineCounter: new YAML.LineCounter(),
  });
  assert.ok(document instanceof library.Document && document.contents instanceof library.YAMLMap);
  assert.ok(document.contents.items[0] instanceof YAML.Pair);
  assert.equal(YAML.visit.BREAK, library.visit.BREAK);
  assert.deepEqual(YAML.parse(YAML.stringify({ a: [1, { b: null }] })), { a: [1, { b: null }] });
  // The functions exported by name answer as the library's functions of that name.
  assert.deepEqual(Object.keys(named).sort(), ['isAlias', 'isMap', 'isScalar', 'isSeq', 'parseDocument']);
  const parsed = named.parseDocument('list: [1, 2]\nanchor: &a text\nalias: *a\n', { uniqueKeys: true });
  assert.ok(parsed instanceof library.Document);
  assert.deepEqual(parsed.toJS(), document.toJS());
  const [list, anchor, alias] = parsed.contents.items.map((pair) => pair.value);
  for (const [name, nodes] of [
    ['isMap', [parsed.contents]],
    ['isSeq', [list]],
    ['isScalar', [anchor, list.items[0]]],
    ['isAlias', [alias]],
  ])
    for (const node of [parsed.contents, list, anchor, alias, list.items[0], null, 'text'])
      assert.equal(named[name](node), nodes.includes(node), `${name} ${String(node)}`);
  for (const name of ['isAlias', 'isMap', 'isScalar', 'isSeq'])
    for (const node of [parsed.contents, list, anchor, alias, undefined, {}])
      assert.equal(named[name](node), library[name](node), name);
});
