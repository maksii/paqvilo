// @test-kind contract: a selected Solution root that supplies nothing refuses the start and the data import and blocks preflight; reports list it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator, importSolutionData } from '../api.mjs';
import { bootstrapReport } from '../bootstrap-report.mjs';
import { preflight, preflightExitCode } from '../lib/capability-report.mjs';
import { loadProjectConfig, bootstrapProject } from '../lib/project-config.mjs';
import { assertReadableRoots, assertReloadableScan, scanSolutionSources } from '../lib/solution-schema.mjs';
import { zipOf } from '../lib/dataverse-solutions.mjs';
import { inventoryWebApi } from '../webapi-inventory.mjs';
import { makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const CODE = 'SOLUTION_ROOT_READ_FAILED';

async function fixture(t) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'unreadable-root-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const solution = path.join(root, 'solution');
  const portal = path.join(root, 'portal');
  for (const [name, body] of Object.entries({
    'solution/Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>InventedRoot</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
    'portal/website.yml': 'adx_websiteid: fixture\nadx_name: Invented site',
    'portal/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
  })) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), body);
  }
  return { root, solution, portal, missing: path.join(root, 'contoso-does-not-exist') };
}

const refusal = (missing) => (error) => {
  assert.equal(error.code, CODE);
  assert.ok(error.message.includes(missing), error.message);
  return true;
};

test('createSimulator() refuses a missing Solution root on both hosts, names the path and writes no state', async (t) => {
  const { root, solution, portal, missing } = await fixture(t);
  for (const host of [{ runtime: { kind: 'dataverse-api' } }, { sourceDir: portal }]) {
    const stateFile = path.join(root, 'state.json');
    const start = async () => {
      const sim = await createSimulator({
        ...host,
        solutionRoots: [solution, missing],
        stateFile,
        port: 0,
        watch: false,
        dataverse: { enabled: true, port: 0, tls: false, tds: { enabled: false } },
      });
      await sim.close();
    };
    await assert.rejects(start(), refusal(missing));
    await assert.rejects(fs.access(stateFile), { code: 'ENOENT' });
  }
});

test('importSolutionData() rejects a missing root; allowUnreadableRoots reports it and keeps the other roots', async (t) => {
  const { solution, missing } = await fixture(t);
  await assert.rejects(importSolutionData([solution, missing]), refusal(missing));
  const data = await importSolutionData([solution, missing], { allowUnreadableRoots: true });
  assert.deepEqual(
    data.diagnostics.filter((item) => item.code === CODE).map((item) => item.source),
    [missing],
  );
  assert.equal(data.layers.length, 1, 'the readable root is imported');
});

test('preflight blocks on a missing root and on a file that is no Solution without strict', async (t) => {
  const { root, portal, missing } = await fixture(t);
  const text = path.join(root, 'notes.txt');
  await fs.writeFile(text, 'invented');
  for (const [input, code] of [
    [missing, CODE],
    [text, 'SOLUTION_ROOT_UNSUPPORTED'],
  ])
    for (const host of [{ runtime: { kind: 'dataverse-api' } }, { sourceDir: portal }]) {
      const report = await preflight({ ...host, solutionRoots: [input], packs: [], env: {} });
      const row = report.requirements.find((item) => item.kind === 'solution-source');
      assert.deepEqual([row.reason, row.blocking], [code, true]);
      assert.ok(row.message.includes(input) || report.diagnostics.some((item) => item.source === input));
      assert.ok(report.summary.blocking >= 1);
      assert.equal(preflightExitCode(report), 1);
    }
});

// Every way a selected root can supply nothing, with the finding that explains it.
async function uselessRoots(t, root) {
  const at = (name) => path.join(root, name);
  await fs.mkdir(at('empty'));
  await fs.mkdir(path.join(at('bad-manifest'), 'Other'), { recursive: true });
  await fs.writeFile(path.join(at('bad-manifest'), 'Other', 'Solution.xml'), 'not xml <<<');
  await fs.mkdir(path.join(at('bad-yaml'), 'solutions', 'invented'), { recursive: true });
  await fs.writeFile(path.join(at('bad-yaml'), 'solutions', 'invented', 'solution.yml'), 'a: [1');
  await fs.writeFile(at('broken.zip'), 'PK invented');
  await fs.writeFile(at('notes.zip'), zipOf([{ name: 'readme.txt', data: Buffer.from('invented') }]));
  const roots = [
    [at('empty'), 'SOLUTION_ROOT_EMPTY'],
    [at('bad-manifest'), 'SOLUTION_XML_INVALID'],
    [at('bad-yaml'), 'SOLUTION_YAML_INVALID'],
    [at('broken.zip'), 'SOLUTION_XML_INVALID'],
    [at('notes.zip'), 'SOLUTION_ROOT_EMPTY'],
  ];
  // Windows and the superuser read a folder whatever its mode says.
  if (process.platform !== 'win32' && process.getuid() !== 0) {
    await fs.mkdir(at('locked'));
    await fs.chmod(at('locked'), 0);
    t.after(() => fs.chmod(at('locked'), 0o700).catch(() => {}));
    roots.push([at('locked'), 'SOLUTION_FOLDER_READ_FAILED']);
  }
  return roots;
}

test('a root that exists and supplies no layer stops both hosts and the import, and blocks preflight, with its own message', async (t) => {
  const { root, solution, portal } = await fixture(t);
  for (const [input, code] of await uselessRoots(t, root)) {
    const refused = (error) => {
      assert.equal(error.code, code, input);
      assert.ok(error.message.includes(input), error.message);
      assert.ok(!error.message.includes(solution), 'the readable root is not named');
      return true;
    };
    const solutionRoots = [solution, input];
    await assert.rejects(importSolutionData(solutionRoots), refused);
    const data = await importSolutionData(solutionRoots, { allowUnreadableRoots: true });
    assert.deepEqual(
      data.diagnostics.filter((item) => item.root).map((item) => [item.root, item.code]),
      [[input, code]],
    );
    for (const host of [{ runtime: { kind: 'dataverse-api' } }, { sourceDir: portal }]) {
      const start = async () => {
        const sim = await createSimulator({
          ...host,
          solutionRoots,
          projectRoot: root,
          stateFile: path.join(root, 'state.json'),
          port: 0,
          watch: false,
          dataverse: { enabled: true, port: 0, tls: false, tds: { enabled: false } },
        });
        await sim.close();
      };
      await assert.rejects(start(), refused);
      const report = await preflight({ ...host, solutionRoots, packs: [], env: {} });
      const rows = report.requirements.filter((item) => item.blocking);
      assert.deepEqual(
        rows.map((row) => [row.kind, row.reason, row.root]),
        [['solution-source', code, input]],
      );
      assert.equal(preflightExitCode(report), 1);
    }
  }
  await assert.rejects(fs.access(path.join(root, 'state.json')), { code: 'ENOENT' });
});

test('a root whose only content is read outside the metadata scan is no empty root', async (t) => {
  const { root } = await fixture(t);
  const flows = path.join(root, 'flows');
  await fs.mkdir(path.join(flows, 'Workflows'), { recursive: true });
  await fs.writeFile(path.join(flows, 'Workflows', 'Invented.json'), '{}');
  const data = await importSolutionData([flows]);
  assert.deepEqual(data.diagnostics, []);
});

test('a reload is rejected when a finding known since the start is all that is left of a root', async (t) => {
  const { solution } = await fixture(t);
  const broken = path.join(solution, 'Other', 'Customizations.xml');
  await fs.writeFile(broken, 'not xml <<<');
  const first = await scanSolutionSources([solution]);
  assert.doesNotThrow(() => assertReadableRoots(first));
  assertReloadableScan(first, await scanSolutionSources([solution]));
  await fs.rm(path.join(solution, 'Other', 'Solution.xml'));
  const next = await scanSolutionSources([solution]);
  assert.throws(() => assertReloadableScan(first, next), { code: 'SOURCE_RELOAD_REJECTED' });
});

test('reports list a missing root and read the other sources', async (t) => {
  const { root, solution, portal, missing } = await fixture(t);
  const report = await bootstrapReport(
    { label: 'invented', sourceDir: portal, solutionRoots: [solution, missing], order: 'explicit' },
    { noCache: true },
  );
  assert.ok(report.diagnostics.some((item) => item.code === CODE && item.source === missing));
  const inventory = await inventoryWebApi(portal, { solutionRoots: [solution, missing] });
  assert.ok(inventory.solution);

  const file = path.join(root, 'invented.project.json');
  await fs.writeFile(
    file,
    JSON.stringify({
      version: 2,
      runtime: { kind: 'dataverse-api' },
      solutions: [
        { id: 'core', path: './solution' },
        { id: 'gone', path: './contoso-does-not-exist' },
      ],
    }),
  );
  await assert.rejects(loadProjectConfig(file), /Solution 'gone' source directory does not exist/);
  const project = await loadProjectConfig(file, { allowMissingSolutions: true });
  const loaded = await bootstrapProject(project);
  assert.ok(loaded.solutionData.diagnostics.some((item) => item.code === CODE && item.source === missing));
});
