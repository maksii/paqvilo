// @test-kind contract: an offline report reads plug-in step verdicts without generating the data of a preset or dataset, and its timings account for the whole run.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { bootstrapReport, formatReport, resolveReportInputs } from '../bootstrap-report.mjs';
import { runMirageCommand } from '../cli-command.mjs';
import { createPackRegistries, expressionOperator, runWithPackRegistries } from '../lib/extensions.mjs';
import { preflight } from '../lib/preflight.mjs';
import { boundedCommand } from '../../test/helpers/bounded-command.mjs';
import { pluginFixture, pluginId } from './plugin-fixture.mjs';

const TOOL = path.join(import.meta.dirname, '../../bin/paqvilo.mjs');
const ENDPOINT = '77777777-7777-4777-8777-0000000000e1';
const GENERATED = 'PRESET_REGISTRATIONS_NOT_READ';

/** Every factory of this pack writes its name to a file and keeps the processor busy, as one that builds many rows does. */
const pack = (log) => `import { appendFileSync } from 'node:fs';
const factory = (name) => {
  appendFileSync(${JSON.stringify(log)}, name + '\\n');
  const { user, system } = process.cpuUsage();
  for (let spent = 0; spent < 200_000; ) {
    const now = process.cpuUsage();
    spent = now.user - user + now.system - system;
  }
  return { tables: { serviceendpoint: [{ serviceendpointid: '${ENDPOINT}', name: 'x-hook', contract: 8, url: 'http://127.0.0.1:9/x' }] } };
};
export default {
  id: 'pack', name: 'Invented', description: 'Invented', matches: () => true,
  presets: () => {
    appendFileSync(${JSON.stringify(log)}, 'presets\\n');
    return {
      loaded: { name: 'Loaded', load: () => factory('load') },
      owned: { name: 'Owned', createOwned: () => factory('createOwned') },
      held: { name: 'Held', tables: { serviceendpoint: [] } },
    };
  },
  datasets: { rows: () => factory('dataset') },
};`;

async function fixture(t) {
  const { dir, portal, solution } = await pluginFixture(t, { simulator: false });
  // A catalogue source needs the folder of a portal extract.
  await fs.mkdir(path.join(portal, 'web-pages'));
  const log = path.join(dir, 'factories.txt');
  const module = path.join(dir, 'pack.mjs');
  await fs.writeFile(module, pack(log));
  const site = (preset, extra) => ({
    environments: { dev: 'https://contoso.example.invalid' },
    mirage: {
      solutionRoots: ['./solution'],
      dataPacks: ['./pack.mjs'],
      profiles: { start: { preset, datasets: ['rows'] } },
      ...extra,
    },
  });
  const config = path.join(dir, 'paqvilo.config.json');
  const project = async (name, content) => {
    await fs.writeFile(
      path.join(dir, name),
      JSON.stringify({
        version: 2,
        solutions: [{ id: 'core', path: './solution' }],
        dataPacks: ['./pack.mjs'],
        ...content,
      }),
    );
    return path.join(dir, name);
  };
  await fs.writeFile(
    config,
    JSON.stringify({
      sites: { contoso: { source: 'portal', ...site('loaded') }, fabrikam: { source: 'portal', ...site('owned') } },
    }),
  );
  return {
    dir,
    portal,
    solution,
    module,
    config,
    api: await project('api.json', { runtime: { kind: 'dataverse-api' }, preset: 'loaded' }),
    main: await project('main.json', { portals: [{ id: 'main', path: './portal' }], preset: 'owned' }),
    async ran() {
      const names = (await fs.readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean);
      await fs.rm(log, { force: true });
      return names;
    },
  };
}

async function run(cwd, args) {
  let stdout = '';
  let stderr = '';
  const status = await runMirageCommand(args, {
    stdout: { write: (text) => (stdout += text) },
    stderr: { write: (text) => (stderr += text) },
    cwd,
  });
  return { status, stdout, stderr };
}

test('a bootstrap report runs no factory of a pack, and preflight and inspect only list the presets', async (t) => {
  const { dir, portal, solution, module, config, api, main, ran } = await fixture(t);
  for (const selection of [
    { config, site: 'contoso', profile: 'start' },
    { config, site: 'fabrikam', profile: 'start' },
    { project: api },
    { project: main },
  ]) {
    const inputs = await resolveReportInputs(selection);
    assert.ok(inputs.host.preset, 'the report knows the startup preset');
    const report = await bootstrapReport(inputs, { noCache: true });
    assert.deepEqual(
      report.diagnostics.filter((item) => item.code === 'PLUGIN_STEP_HANDLERS_UNRESOLVED'),
      [],
    );
    assert.deepEqual(await ran(), [], JSON.stringify(selection));
  }
  for (const host of [{ sourceDir: portal }, { runtime: { kind: 'dataverse-api' } }]) {
    for (const preset of ['loaded', 'owned', 'held']) {
      const report = await preflight({ ...host, solutionRoots: [solution], packs: [module], preset });
      assert.ok(report.requirements.some((row) => row.id === `plugin-step:${pluginId(3)}`));
      assert.deepEqual(await ran(), ['presets'], 'the presets are listed once, to know the name');
      // Rows that only a start generates are named as not read; a complete preset has none.
      const found = report.diagnostics.filter((item) => item.code === GENERATED);
      assert.deepEqual(
        found.map((item) => [item.preset, item.severity]),
        preset === 'held' ? [] : [[preset, 'info']],
      );
    }
    await assert.rejects(
      preflight({ ...host, solutionRoots: [solution], packs: [module], preset: 'lodaed' }),
      /Unknown preset 'lodaed'/,
    );
    await ran();
  }
  for (const project of [api, main]) {
    assert.equal((await run(dir, ['inspect', '--project', project])).status, 0);
    assert.deepEqual(await ran(), ['presets']);
  }
});

test('the check of the rule switches of a startup profile runs no factory of its preset', async (t) => {
  const { dir, config, ran } = await fixture(t);
  const catalogue = JSON.parse(await fs.readFile(config, 'utf8'));
  for (const { mirage } of Object.values(catalogue.sites)) mirage.profiles.start.pluginRules = { stamp: false };
  await fs.writeFile(config, JSON.stringify(catalogue));
  for (const site of ['contoso', 'fabrikam']) {
    const { status, stdout, stderr } = await run(dir, ['inspect', '--config', config, '--site', site, '--json']);
    assert.equal(status, 0, stdout + stderr);
    const names = new Set(await ran());
    assert.deepEqual([...names], ['presets'], site);
    // The rules of the preset are not known without its factory, so nothing is said about the switch.
    assert.doesNotMatch(stdout, /SETTING_WITHOUT_EFFECT/);
  }
});

async function pendingEndpoint(solution) {
  const id = pluginId(3);
  const file = path.join(solution, 'SdkMessageProcessingSteps', `${id}.xml`);
  await fs.writeFile(
    file,
    `<SdkMessageProcessingStep Name="fx_widget Create" SdkMessageProcessingStepId="{${id}}"><SdkMessageId>9ebdbb1b-ea3e-db11-86a7-000a3a5473e8</SdkMessageId>` +
      `<EventHandler>${ENDPOINT}</EventHandler><PrimaryEntity>fx_widget</PrimaryEntity><Mode>1</Mode><Rank>1</Rank><Stage>40</Stage><SupportedDeployment>0</SupportedDeployment><StateCode>0</StateCode></SdkMessageProcessingStep>`,
  );
  return id;
}

test('concurrent inspections resolve pending handlers with their own pack operators', async (t) => {
  const extensions = new URL('../lib/extensions.mjs', import.meta.url).href;
  const inspect = async (name) => {
    const { solution, dir, api, module } = await fixture(t);
    const id = await pendingEndpoint(solution);
    await fs.writeFile(
      module,
      `import { expressionOperator } from ${JSON.stringify(extensions)};
export default {
  id: 'pack', name: '${name}', description: 'Invented', matches: () => true,
  expressionOperators: { endpointOwner: () => '${name}' },
  presets: () => ({ loaded: { name: 'Loaded', load() {
    if (expressionOperator('endpointOwner')?.() !== '${name}') throw new Error('Wrong endpoint owner');
    return { tables: { serviceendpoint: [{ serviceendpointid: '${ENDPOINT}', name: 'x-hook', contract: 8, url: 'http://127.0.0.1:9/x' }] } };
  } } }),
};`,
    );
    const { status, stdout } = await run(dir, ['inspect', '--project', api, '--json']);
    assert.equal(status, 0, stdout);
    const { diagnostics } = JSON.parse(stdout);
    return diagnostics.filter((item) => item.stepId === id || item.code === 'PLUGIN_STEP_HANDLERS_UNRESOLVED');
  };
  const caller = createPackRegistries([{ id: 'caller', expressionOperators: { endpointOwner: () => 'caller' } }]);
  await runWithPackRegistries(caller, async () => {
    assert.deepEqual(await Promise.all([inspect('first'), inspect('second')]), [[], []]);
    assert.equal(expressionOperator('endpointOwner')(), 'caller');
  });
});

test('a factory runs for a step whose handler nothing else names, and its rows decide the verdict', async (t) => {
  const { solution, api, ran } = await fixture(t);
  const id = await pendingEndpoint(solution);
  const verdict = async (project) => {
    const { pluginSteps } = await bootstrapReport(await resolveReportInputs({ project }), { noCache: true });
    return pluginSteps.find((step) => step.id === id).status;
  };
  assert.equal(await verdict(api), 'satisfied');
  assert.deepEqual(await ran(), ['presets', 'load']);
  const content = JSON.parse(await fs.readFile(api, 'utf8'));
  await fs.writeFile(api, JSON.stringify({ ...content, preset: 'held' }));
  assert.equal(await verdict(api), 'unsupported');
  assert.deepEqual(await ran(), ['presets']);
});

test('--timings names every phase, and the phases add up to the time of the command', async (t) => {
  const { dir, api, main } = await fixture(t);
  for (const [project, kind] of [
    [main, ['portalMs']],
    [api, []],
  ]) {
    const { status, stdout, stderr } = await boundedCommand(
      t,
      process.execPath,
      [TOOL, 'mirage', 'bootstrap-report', '--project', project, '--timings', '--json'],
      { cwd: dir },
    );
    assert.equal(status, 0, stderr);
    const { cache, totalMs, ...phases } = JSON.parse(stdout).summary.timings;
    assert.equal(Boolean(cache), project === main);
    assert.deepEqual(
      Object.keys(phases).sort(),
      ['configurationMs', 'modelMs', 'pluginsMs', 'reportMs', 'solutionsMs', 'tableSizesMs', ...kind].sort(),
    );
    const sum = Object.values(phases).reduce((total, phase) => total + phase, 0);
    // Each phase is rounded on its own.
    assert.ok(Math.abs(sum - totalMs) <= Object.keys(phases).length, `${sum} ms of ${totalMs} ms`);
    assert.ok(phases.configurationMs > 0, 'the start of the command counts');
  }
  const text = formatReport(await bootstrapReport(await resolveReportInputs({ project: main }), { noCache: true }));
  assert.match(
    text,
    /^Timings: configuration \d+ ms, portal \d+ ms, solutions \d+ ms \(cache hits 0, misses \d+\), model \d+ ms, steps \d+ ms, table sizes \d+ ms, report \d+ ms, total \d+ ms$/m,
  );
});
