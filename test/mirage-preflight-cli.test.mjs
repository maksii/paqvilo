// @test-kind contract: mirage preflight reports placeholder flows, blocks only under strict or scenario use, and exits 2 on invocation errors.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { boundedCommand, COMMAND_HANG_GUARD_MS } from './helpers/bounded-command.mjs';
import { operationBudget } from './helpers/operation-budget.mjs';
import { tempDir } from './fixture.mjs';

const cli = fileURLToPath(new URL('../mirage/cli.mjs', import.meta.url));
const FLOW = '77777777-7777-4777-8777-777777777777';

async function write(root, files) {
  for (const [relative, content] of Object.entries(files)) {
    const file = path.join(root, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
  }
}

async function fixture(t) {
  const root = await tempDir('mirage-preflight-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const portal = path.join(root, 'portal'),
    solution = path.join(root, 'solution');
  await write(portal, {
    'website.yml':
      'adx_name: Invented Site\nadx_websiteid: site\nadx_defaultlanguage: lang-en\nadx_website_language: 1033',
    'websitelanguage.yml': '- adx_websitelanguageid: lang-en\n  adx_name: English',
    'web-pages/home/Home.webpage.yml':
      'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_pagetemplateid: main',
    'page-templates/Main.pagetemplate.yml': 'adx_pagetemplateid: main\nadx_webtemplateid: main',
    'web-templates/Main.webtemplate.yml': 'adx_webtemplateid: main\nadx_name: Main',
    'web-templates/Main.webtemplate.source.html': '<p>home</p>',
  });
  await write(solution, {
    'Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>InventedPreflight</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
    // A cloud flow without a portal trigger or Dataverse trigger: the operation catalogue answers it with a placeholder.
    'Workflows/invented.json': JSON.stringify({
      properties: { definition: { actions: { connector: { type: 'OpenApiConnection' } } } },
    }),
    'Workflows/invented.json.data.xml': `<Workflow WorkflowId="{${FLOW}}" Name="Invented flow"/>`,
  });
  const stateDir = path.join(root, 'state');
  await fs.mkdir(stateDir);
  return { root, portal, solution, stateDir, run: (...args) => runIn(t, { root, stateDir }, 'preflight', ...args) };
}

const env = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('PAQVILO_') && !key.startsWith('GIT_')),
  );
// Every run uses an empty state directory and the fixture root as cwd, so a write outside it cannot reach the checkout.
// Runs are independent and start concurrently; each resolves with its exit status and output.
// Every run has its own hang guard, counted from the moment it holds a process slot. Each test declares the finite
// budget of its runs: on a small loaded host they run one at a time, each slow but none hung, and the lane's 180 s
// hang guard would otherwise cut the queue.
const runIn = async (t, { root, stateDir }, command, ...args) => {
  const { status, error, stdout, stderr } = await boundedCommand(
    t,
    process.execPath,
    [cli, command, ...args, ...(command === 'preflight' ? [] : ['--state-dir', stateDir])],
    { cwd: root, env: env() },
  );
  return { status, signal: error?.signal ?? null, killed: error?.killed ?? false, stdout, stderr };
};
const commandBatch = (commands) => ({ timeout: operationBudget(commands, COMMAND_HANG_GUARD_MS) });

test(
  'mirage preflight reports a placeholder flow and blocks on it only with --strict or a scenario',
  commandBatch(5),
  placeholderFlow,
);
async function placeholderFlow(t) {
  const { root, portal, solution, stateDir, run } = await fixture(t);
  const flowScenario = path.join(root, 'flow-scenario.json'),
    pageScenario = path.join(root, 'page-scenario.json');
  await fs.writeFile(flowScenario, JSON.stringify({ id: 'invented-flow', requires: ['cloud-flow:*'] }));
  await fs.writeFile(pageScenario, JSON.stringify({ id: 'invented-page', requires: ['webpage:home'] }));
  const [plain, strict, scoped, page, human] = await Promise.all([
    run('--source', portal, '--solution-root', solution, '--json'),
    run('--source', portal, '--solution-root', solution, '--strict', '--json'),
    run('--source', portal, '--solution-root', solution, '--scenario', flowScenario, '--json'),
    run('--source', portal, '--solution-root', solution, '--scenario', pageScenario, '--json'),
    run('--source', portal, '--solution-root', solution, '--strict'),
  ]);
  assert.equal(plain.status, 0, plain.stdout + plain.stderr);
  const report = JSON.parse(plain.stdout);
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.kind, 'paqvilo.mirage.preflight');
  assert.equal(report.runtime.kind, 'power-pages');
  assert.equal(report.runtime.capabilities.powerPages, true);
  assert.ok(report.modules.some((module) => module.name === 'dataverse-standard'));
  assert.equal(report.sources.layers[0].solution, 'InventedPreflight');
  const flow = report.requirements.find((row) => row.id === `cloud-flow:${FLOW}`);
  assert.equal(flow.status, 'placeholder');
  assert.equal(flow.blocking, false);
  assert.equal(report.summary.blocking, 0);

  assert.equal(strict.status, 1, strict.stderr);
  assert.equal(JSON.parse(strict.stdout).requirements.find((row) => row.id === `cloud-flow:${FLOW}`).blocking, true);

  assert.equal(scoped.status, 1, scoped.stderr);
  assert.equal(JSON.parse(scoped.stdout).scope.scenario.id, 'invented-flow');
  // A scenario that needs only the home page does not block on the unused placeholder flow.
  assert.equal(page.status, 0, page.stderr);
  const rows = JSON.parse(page.stdout).requirements;
  assert.equal(rows.find((row) => row.id === 'webpage:home').status, 'satisfied');
  assert.equal(rows.find((row) => row.id === `cloud-flow:${FLOW}`).inScope, false);

  assert.equal(human.status, 1);
  assert.match(human.stdout, /BLOCKING placeholder cloud-flow:/);
  // Preflight opens no listener (every run above exited on its own) and writes no state or cache file.
  assert.ok(
    ![plain, strict, scoped, page, human].some((result) => result.signal || result.killed),
    'each run exited by itself',
  );
  assert.doesNotMatch(plain.stdout, /"(url|port|origin)":\s*"?http/);
  assert.deepEqual(await fs.readdir(stateDir), []);
}

test(
  'a Solution root that fails to load prints its loader message on the blocking solution-source row',
  commandBatch(4),
  unloadableSolutionRoot,
);
async function unloadableSolutionRoot(t) {
  const { root, portal, run } = await fixture(t);
  const unreadable = path.join(root, 'unreadable'),
    empty = path.join(root, 'empty');
  await write(unreadable, { 'Other/Solution.xml': 'not xml <<<' });
  await fs.mkdir(empty);
  for (const [dir, reason, message] of [
    [unreadable, 'SOLUTION_XML_INVALID', /./],
    [empty, 'SOLUTION_ROOT_EMPTY', /^The directory holds no Solution/],
  ]) {
    const [text, json] = await Promise.all([
      run('--source', portal, '--solution-root', dir, '--strict'),
      run('--source', portal, '--solution-root', dir, '--strict', '--json'),
    ]);
    const row = JSON.parse(json.stdout).requirements.find((item) => item.kind === 'solution-source');
    assert.equal(row.reason, reason, dir);
    assert.match(row.message ?? '', message, dir);
    assert.equal(text.status, 1, text.stderr);
    assert.ok(
      text.stdout.includes(`BLOCKING missing ${row.id} - ${row.message}`),
      `${reason}: the text line carries the loader message\n${text.stdout}`,
    );
  }
}

// @test-kind contract: a configured Solution folder that does not exist blocks the plain command, with the path in its output.
test(
  'mirage preflight exits 1 without --strict when a catalogue or project Solution folder does not exist',
  commandBatch(3),
  missingSolutionFolder,
);
async function missingSolutionFolder(t) {
  const { root, run } = await fixture(t);
  await write(root, {
    'paqvilo.config.yml': [
      'sites:',
      '  portal:',
      '    source: ./portal',
      '    environments: { local: "http://127.0.0.1:8787" }',
      '    mirage: { solutionRoots: [./contoso-gone] }',
      '  api:',
      '    mirage: { runtime: { kind: dataverse-api }, solutionRoots: [./contoso-gone] }',
    ].join('\n'),
    'api.project.json': JSON.stringify({
      version: 2,
      runtime: { kind: 'dataverse-api' },
      solutions: [{ id: 'gone', path: './contoso-gone' }],
    }),
  });
  const catalogue = path.join(root, 'paqvilo.config.yml');
  for (const result of await Promise.all([
    run('--config', catalogue, '--site', 'portal'),
    run('--config', catalogue, '--site', 'api'),
    run('--project', path.join(root, 'api.project.json')),
  ])) {
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /1 blocking\.\n {2}BLOCKING missing solution-source:.*contoso-gone/);
  }
}

test('mirage preflight exits 2 on an invocation error', commandBatch(3), async (t) => {
  const { root, solution, stateDir, run } = await fixture(t);
  const scenario = path.join(root, 'broken.json');
  await fs.writeFile(scenario, JSON.stringify({ requires: 'cloud-flow:*' }));
  const [result, sourceForApi, serve] = await Promise.all([
    run('--runtime', 'dataverse-api', '--solution-root', solution, '--scenario', scenario, '--json'),
    run('--runtime', 'dataverse-api', '--source', solution),
    runIn(t, { root, stateDir }, 'serve', '--source', 'preflight', '--invented-flag'),
  ]);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(JSON.parse(result.stdout).error.message, /scenario\.id/);
  assert.equal(result.stderr, '');
  assert.equal(sourceForApi.status, 2, sourceForApi.stdout + sourceForApi.stderr);
  // Only the preflight command answers 2; the word as another command's option value does not.
  assert.equal(serve.status, 1, serve.stdout + serve.stderr);
  assert.deepEqual(await fs.readdir(stateDir), []);
});

// serve runs every portal of a project and gives each its own folder below that of --state (docs/cli.md).
test('preflight reads the state file that serve uses for --state', commandBatch(3), async (t) => {
  const { root, portal, run } = await fixture(t);
  const project = path.join(root, 'project.json');
  const portals = ['side', 'main'].map((id) => ({ id, path: portal }));
  await write(root, {
    'project.json': JSON.stringify({ version: 2, defaultPortal: 'main', portals }),
    'given/main/state.json': '{broken',
  });
  const state = path.join(root, 'given', 'state.json');
  const [every, side, main] = await Promise.all([
    run('--project', project, '--state', state),
    run('--project', project, '--state', state, '--portal', 'side'),
    run('--project', project, '--state', state, '--portal', 'main'),
  ]);
  assert.equal(every.status, 2, every.stdout + every.stderr);
  assert.ok(every.stderr.includes(path.join('given', 'main', 'state.json')), every.stderr);
  assert.deepEqual([side.status, main.status], [0, 0], 'a selected portal uses the file as given');
});
