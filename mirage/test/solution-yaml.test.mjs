// @test-kind contract: how Mirage reads a YAML source-control repository and reports what it cannot read is its own designed behaviour, checked against local fixtures
// Canonical Dataverse Git YAML through the one YAML adapter (solution-yaml.mjs) into the schema, metadata and source graph.
// Fixture: mirage/test/fixtures/yaml-solution.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadOrganizationSources } from '../lib/solution-runtime-source.mjs';
import { buildSourceGraph } from '../lib/source-graph.mjs';
import { preflightExitCode } from '../lib/capability-report.mjs';
import { preflight } from '../lib/preflight.mjs';
import { yamlNode, classifyYamlPath } from '../lib/solution-yaml.mjs';
import {
  assertReloadableScan,
  buildSolutionSchema,
  scanSolutionSources,
  yamlMembership,
} from '../lib/solution-schema.mjs';
import { solutionContentFingerprint } from '../lib/solution-content-fingerprint.mjs';
import { readSolutionSource } from '../lib/solution-source-archive.mjs';
import { makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { settleFileTimes } from './support/file-times.mjs';

const FIXTURE = fileURLToPath(new URL('./fixtures/yaml-solution/', import.meta.url));

async function copy(t, extra = {}) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'solution-yaml-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.cp(FIXTURE, root, { recursive: true });
  for (const [relative, text] of Object.entries(extra)) {
    await fs.mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await fs.writeFile(path.join(root, relative), text);
  }
  return root;
}

test('the XML↔YAML element rule: @ keys are attributes, lists repeat elements, null is an empty element', () => {
  const node = yamlNode(
    "Publisher:\n  UniqueName: fx\n  LocalizedNames:\n    LocalizedName:\n      '@description': Fx\n      '@languagecode': '1033'\n  Descriptions:\n",
    'Publisher',
  );
  assert.equal(node.name, 'Publisher');
  assert.equal(node.children.find((item) => item.name === 'UniqueName').text, 'fx');
  assert.deepEqual(node.children.find((item) => item.name === 'LocalizedNames').children[0].attrs, {
    description: 'Fx',
    languagecode: '1033',
  });
  assert.equal(node.children.find((item) => item.name === 'Descriptions').children.length, 0);
  assert.deepEqual(classifyYamlPath('entities/x_item/formxml/main/f.yml'), {
    kind: 'yaml',
    part: 'form',
    entityDir: 'x_item',
    formType: 'main',
  });
  assert.equal(classifyYamlPath('entities/x_item/entity.xml'), null);
});

test('a YAML repository imports tables, attributes, forms, views, option sets and relationships with one layer per solution', async () => {
  const sources = await loadOrganizationSources({ solutionRoots: [FIXTURE] });
  assert.deepEqual(
    sources.scan.layers.map((layer) => [layer.name, layer.format]),
    [
      ['FxCore', 'yaml'],
      ['FxExtension', 'yaml'],
    ],
  );
  assert.ok(
    !sources.scan.diagnostics.some((item) => item.severity === 'error'),
    JSON.stringify(sources.scan.diagnostics),
  );
  const { tables, relationships, optionSets } = sources.schema;
  assert.deepEqual(Object.keys(tables.x_item.attributes).sort(), ['x_itemid', 'x_name', 'x_status']);
  assert.equal(tables.x_item.entitySet, 'x_items');
  assert.equal(tables.x_item.primaryNameAttribute, 'x_name');
  assert.equal(tables.x_item.attributes.x_name.maxLength, 100);
  // Membership: x_item belongs to FxCore, x_part to FxExtension (solutioncomponents.yml).
  assert.deepEqual(
    tables.x_item.layers.map((layer) => layer.solution),
    ['FxCore'],
  );
  assert.deepEqual(
    tables.x_part.layers.map((layer) => layer.solution),
    ['FxExtension'],
  );
  assert.deepEqual(
    optionSets.x_status.options.map((option) => option.value),
    [100000000, 100000001],
  );
  assert.equal(relationships.x_part_item.referencedEntity, 'x_item');
  assert.equal(relationships.x_part_item.referencingEntity, 'x_part');
  assert.deepEqual(
    sources.metadata.forms.map((form) => [form.id, form.entity, form.name]),
    [['77777777-7777-4777-8777-777777777782', 'x_item', 'Item main']],
  );
  assert.deepEqual(
    sources.metadata.views.map((view) => [view.id, view.name, view.isDefault]),
    [['77777777-7777-4777-8777-777777777783', 'Active Items', true]],
  );
});

test('rootcomponents.yml and missingdependencies.yml feed the same graph rows as Solution.xml', async () => {
  const sources = await loadOrganizationSources({ solutionRoots: [FIXTURE] });
  const rows = buildSourceGraph(sources).requirements();
  assert.deepEqual(
    rows.map((row) => [row.id, row.status, row.reason]),
    [
      ['dashboard:77777777-7777-4777-8777-777777777784', 'missing', 'SOLUTION_COMPONENT_SOURCE_MISSING'],
      ['role:77777777-7777-4777-8777-777777777781', 'missing', 'SOLUTION_MISSING_DEPENDENCY'],
    ],
  );
});

test('a reused YAML scan tracks the manifest and its optional files even when the component files are unchanged', async (t) => {
  const root = await copy(t);
  settleFileTimes(t);
  const folder = path.join(root, 'solutions', 'FxCore');
  const manifest = path.join(folder, 'solution.yml');
  const publisher = path.join(root, 'publishers', 'fxpublisher', 'publisher.yml');
  const first = await scanSolutionSources(root);
  const load = (previous) => scanSolutionSources(root, { previous, cache: first.cache });
  const fingerprint = (scan) => solutionContentFingerprint(scan.layers);
  const facts = (scan) => scan.layers.find((layer) => layer.name === 'FxCore').solution;
  const changed = async (before) => {
    const next = await load(before);
    assert.notEqual(fingerprint(next), fingerprint(before));
    assert.notEqual(buildSolutionSchema(next).fingerprint, buildSolutionSchema(before).fingerprint);
    assertReloadableScan(before, next);
    return next;
  };
  const initialMisses = first.cache.stats.misses;
  assert.equal(await load(first), first);
  assert.equal(first.cache.stats.misses, initialMisses);
  assert.equal(fingerprint(first), fingerprint(await scanSolutionSources(FIXTURE)));

  // The extra newline also changes the size on a filesystem where the writes may share a timestamp.
  await fs.writeFile(manifest, (await fs.readFile(manifest, 'utf8')).replace("Managed: '0'", "Managed: '1'") + '\n');
  const managed = await changed(first);
  assert.equal(first.cache.stats.misses, initialMisses + 1);
  assert.equal(facts(first).managed, '0');
  assert.equal(facts(managed).managed, '1');

  const original = await fs.readFile(publisher);
  await fs.rm(publisher);
  const removed = await changed(managed);
  assert.equal(facts(removed).publisherNames, undefined);
  assert.equal(facts(removed).publisherUniqueName, 'fxpublisher');
  await fs.writeFile(publisher, original);
  const restored = await changed(removed);
  assert.equal(facts(restored).publisherNames[1033], 'Fx Publisher');
  assert.equal(fingerprint(restored), fingerprint(managed));

  await fs.rm(path.join(folder, 'rootcomponents.yml'));
  const noRoots = await changed(restored);
  assert.deepEqual(facts(noRoots).rootComponents, []);
  await fs.rm(path.join(folder, 'missingdependencies.yml'));
  const noDependencies = await changed(noRoots);
  assert.deepEqual(facts(noDependencies).missingDependencies, []);
  assert.equal(await load(noDependencies), noDependencies);
});

test('a previously readable YAML manifest cannot hide a later parse error', async (t) => {
  const root = await copy(t);
  settleFileTimes(t);
  const previous = await scanSolutionSources(root);
  const file = path.join(root, 'solutions', 'FxCore', 'solution.yml');
  await fs.writeFile(file, 'SolutionManifest: [unclosed\n');
  const next = await scanSolutionSources(root, { previous });
  const failure = next.diagnostics.find((item) => item.code === 'SOLUTION_YAML_INVALID');
  assert.equal(failure?.source, file);
  assert.doesNotMatch(failure.message, /unclosed/);
  assert.throws(() => assertReloadableScan(previous, next), { code: 'SOURCE_RELOAD_REJECTED' });
});

test('a YAML component file the adapter cannot read is an unsupported row and strict preflight exits 1', async (t) => {
  const root = await copy(t, {
    'entities/x_item/attributes/x_unnamed.yml': 'attribute:\n  Type: nvarchar\n',
    'entities/x_item/attributes/x_bad.yml': 'attribute: [unclosed\n',
  });
  const report = await preflight({ solutionRoots: [root], strict: true, packs: [], env: {} });
  const rows = report.requirements.filter((row) => row.kind === 'solution-source');
  assert.deepEqual(rows.map((row) => [row.status, row.reason]).sort(), [
    ['missing', 'SOLUTION_YAML_INVALID'],
    ['unsupported', 'SOLUTION_YAML_COMPONENT_NOT_IMPORTED'],
  ]);
  assert.ok(rows.every((row) => row.blocking));
  assert.equal(preflightExitCode(report), 1);
  assert.ok(!JSON.stringify(report).includes('[unclosed'), 'the parser excerpt of the file stays out of the report');
});

test('a YAML solution that loads nothing is SOLUTION_YAML_EMPTY and blocks strict preflight', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'solution-yaml-empty-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'solutions', 'FxEmpty'), { recursive: true });
  await fs.writeFile(
    path.join(root, 'solutions', 'FxEmpty', 'solution.yml'),
    'SolutionManifest:\n  UniqueName: FxEmpty\n  Version: 1.0.0.0\n',
  );
  const report = await preflight({ solutionRoots: [root], strict: true, packs: [], env: {} });
  assert.ok(
    report.requirements.some((row) => row.reason === 'SOLUTION_YAML_EMPTY' && row.status === 'missing' && row.blocking),
  );
  assert.equal(preflightExitCode(report), 1);
});

test('overlapping YAML layers read shared parts once and assemble independent tables', async (t) => {
  const root = await copy(t, {
    'solutions/FxExtension/solutioncomponents.yml': '- Path: entities/x_item\n- Path: entities/x_part\n',
  });
  const original = fs.readFile;
  const reads = [];
  t.mock.method(fs, 'readFile', (file, ...args) => {
    if (String(file).includes(path.join('entities', 'x_item') + path.sep)) reads.push(file);
    return original(file, ...args);
  });
  const { layers } = await scanSolutionSources(root);
  const [first, second] = layers.map((layer) =>
    layer.documents.flatMap((doc) => doc.facts.entities ?? []).find((entity) => entity.logicalName === 'x_item'),
  );
  assert.deepEqual(first, second);
  assert.notEqual(first.attributes[0], second.attributes[0]);
  assert.ok(reads.length);
  assert.equal(reads.length, new Set(reads).size);
});

test('YAML membership matches complete folders and file stems without matching sibling prefixes', async (t) => {
  const root = await copy(t, {
    'solutions/FxCore/solutioncomponents.yml':
      '- Path: /Entities/X_Item/\n- Path: optionsets/x.status\n- Path: controls/widget.mjs\n',
  });
  const member = await yamlMembership({ file: path.join(root, 'solutions', 'FxCore', 'solution.yml') });
  for (const relative of [
    'entities/x_item',
    'entities/x_item/formxml/main/a.yml',
    'optionsets/x.status.yml',
    'controls/widget.mjs',
  ])
    assert.equal(member(relative), true, relative);
  for (const relative of [
    'entities/x_item2/entity.yml',
    'optionsets/x.status.old.yml',
    'controls/widget.js',
    'other/entities/x_item',
  ])
    assert.equal(member(relative), false, relative);
});

for (const list of [
  '- Path: entities/x_item\n',
  "solutioncomponents:\n  solutioncomponent:\n    - '@path': /entities/x_item\n",
])
  // @test-kind contract: a YAML solution never takes over the components of the repository because its own list is damaged
  test(`a damaged component list gives the solution nothing and refuses a reload (${list.split('\n')[0]})`, async (t) => {
    const file = 'solutions/FxCore/solutioncomponents.yml';
    const root = await copy(t, { [file]: list });
    const cacheFile = path.join(root, '..', `${path.basename(root)}-cache.json`);
    t.after(() => fs.rm(cacheFile, { force: true }));
    const load = () => scanSolutionSources([root], { cacheFile });
    const tables = (scan) =>
      scan.layers.map((layer) => [
        layer.name,
        layer.documents.flatMap((doc) => doc.facts.entities?.map((entity) => entity.logicalName) ?? []),
      ]);
    const readable = [
      ['FxCore', ['x_item']],
      ['FxExtension', ['x_part']],
    ];
    const accepted = await load();
    assert.deepEqual(tables(accepted), readable);
    const layer = accepted.layers.find((item) => item.name === 'FxCore');
    for (const [name, text] of [
      ['conflict markers', `<<<<<<< HEAD\n${list}=======\n${list}>>>>>>> other\n`],
      ['no bytes', ''],
      ['a cut-off file', 'P'],
    ]) {
      await fs.writeFile(path.join(root, file), text);
      const damaged = await load();
      assert.deepEqual(
        tables(damaged),
        [
          ['FxCore', []],
          ['FxExtension', ['x_part']],
        ],
        name,
      );
      const finding = damaged.diagnostics.find((item) => item.code === 'SOLUTION_YAML_INVALID');
      assert.equal(finding.severity, 'error');
      assert.equal(finding.source, path.join(root, file));
      assert.throws(() => assertReloadableScan(accepted, damaged), { code: 'SOURCE_RELOAD_REJECTED' }, name);
      // The export of the Solution would hold the components of the other one.
      await assert.rejects(readSolutionSource(layer), { code: 'SOLUTION_YAML_INVALID' }, name);
    }
    await fs.writeFile(path.join(root, file), list);
    const repaired = await load();
    assert.deepEqual(tables(repaired), readable);
    assertReloadableScan(accepted, repaired);
    // Without the file, and with a readable list that names no path, the solution holds every component folder.
    await fs.writeFile(path.join(root, file), '[]\n');
    assert.deepEqual(tables(await load())[0], ['FxCore', ['x_item', 'x_part']]);
    await fs.rm(path.join(root, file));
    assert.deepEqual(tables(await load())[0], ['FxCore', ['x_item', 'x_part']]);
  });
