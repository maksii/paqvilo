// @test-kind contract: one verdict per registered plug-in step, taken from the resolved operation catalogue, in every report and runtime surface.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createSimulator } from '../api.mjs';
import { bootstrapReport, formatReport, resolveReportInputs } from '../bootstrap-report.mjs';
import { runMirageCommand } from '../cli-command.mjs';
import { preflight } from '../lib/capability-report.mjs';
import { importSolutionMetadata } from '../lib/solution-metadata.mjs';
import { summarizedReport } from '../lib/source-report.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { buildAssembly } from './clr-assembly-fixture.mjs';
import { disableSteps, pluginFixture, pluginId, registerAssemblyFile } from './plugin-fixture.mjs';

const NAME = 'Invented.WidgetRules';
const IMAGE_STEP = pluginId(3);
const UNKNOWN_STAGE_STEP = pluginId(5);
const UNSUPPORTED = 'PLUGIN_STEP_UNSUPPORTED';
const IMAGES =
  '<SdkMessageProcessingStepImages><SdkMessageProcessingStepImage><Name>Before</Name><EntityAlias>Before</EntityAlias><ImageType>0</ImageType></SdkMessageProcessingStepImage></SdkMessageProcessingStepImages></SdkMessageProcessingStep>';

/** Step 3 registers a pre-image, step 5 a stage no host runs; the other steps are disabled. */
async function fixture(t, { assembly = true, dataPacks = [], uploadedAssemblies } = {}) {
  const { dir, portal, solution } = await pluginFixture(t, { simulator: false });
  await disableSteps(solution, 4, 4);
  await disableSteps(solution, 6, 11);
  const step = (id) => path.join(solution, 'SdkMessageProcessingSteps', `${id}.xml`);
  const rewrite = async (id, from, to) =>
    fs.writeFile(step(id), (await fs.readFile(step(id), 'utf8')).replace(from, to));
  await rewrite(IMAGE_STEP, '</SdkMessageProcessingStep>', IMAGES);
  await rewrite(UNKNOWN_STAGE_STEP, '<Stage>20</Stage>', '<Stage>25</Stage>');
  if (assembly) {
    const types = [`${NAME}.Validate`];
    await registerAssemblyFile(
      solution,
      buildAssembly({
        name: NAME,
        typeRefs: ['System.Object', 'Microsoft.Xrm.Sdk.IPlugin'],
        typeDefs: types.map((full) => ({ full, base: 'System.Object', interfaces: ['Microsoft.Xrm.Sdk.IPlugin'] })),
      }),
    );
  }
  const settings = { dataPacks, ...(uploadedAssemblies ? { uploadedAssemblies } : {}) };
  const project = path.join(dir, 'portal.project.json');
  const standalone = path.join(dir, 'api.project.json');
  const solutions = [{ id: 'core', path: './solution' }];
  await fs.writeFile(
    project,
    JSON.stringify({ version: 2, portals: [{ id: 'main', path: './portal' }], solutions, ...settings }),
  );
  await fs.writeFile(
    standalone,
    JSON.stringify({ version: 2, runtime: { kind: 'dataverse-api' }, solutions, ...settings }),
  );
  return { dir, portal, solution, project, standalone };
}
const unsupportedSteps = (diagnostics) =>
  diagnostics.filter((item) => item.code === UNSUPPORTED).map((item) => item.stepId);
/** What a portal report or inspect says about steps that do not run: one finding a step. */
const notRun = (diagnostics) =>
  diagnostics
    .filter((item) => /^PLUGIN_(?:STEP|TYPE)_/.test(item.code) && item.stepId)
    .map((item) => [item.stepId, item.code, item.mode])
    .sort(([a], [b]) => a.localeCompare(b));
const report = async (project) => bootstrapReport(await resolveReportInputs({ project }), { noCache: true });
/** The verdict preflight gives one step: the only plug-in statement about a portal, whose report has no plug-in sections. */
async function stepRequirement(options, id) {
  const { requirements } = await preflight(options);
  return requirements.find((row) => row.id === `plugin-step:${id}`);
}
async function inspect(cwd, ...selection) {
  let stdout = '';
  const status = await runMirageCommand(['inspect', ...selection], {
    stdout: { write: (text) => (stdout += text) },
    stderr: { write: () => {} },
    cwd,
  });
  assert.equal(status, 0);
  return JSON.parse(stdout);
}

test('an image step an uploaded assembly runs has no finding; an unknown stage is one finding on every surface', async (t) => {
  const { dir, portal, solution, project, standalone } = await fixture(t);
  for (const file of [project, standalone]) {
    const result = await report(file);
    assert.deepEqual(unsupportedSteps(result.diagnostics), [UNKNOWN_STAGE_STEP], file);
    if (file === project) {
      assert.equal(result.pluginSteps, undefined, 'a portal report has no plug-in sections');
      const row = await stepRequirement({ sourceDir: portal, solutionRoots: [solution] }, IMAGE_STEP);
      assert.deepEqual([row.status, row.resolution.mode, row.message], ['satisfied', 'clr', null]);
    } else {
      const step = result.pluginSteps.find((item) => item.id === IMAGE_STEP);
      assert.deepEqual([step.status, step.mode, step.message], ['satisfied', 'clr', null]);
    }
    const inspected = await inspect(dir, '--project', file);
    const findings = [...inspected.diagnostics, ...inspected.portals.flatMap((item) => item.diagnostics)];
    assert.deepEqual(unsupportedSteps(findings), [UNKNOWN_STAGE_STEP], `inspect ${file}`);
  }
  const exported = await inspect(dir, '--source', portal, '--solution-root', solution);
  assert.deepEqual(unsupportedSteps(exported.diagnostics), [UNKNOWN_STAGE_STEP], 'inspect --source');
  for (const host of [{ sourceDir: portal }, { runtime: { kind: 'dataverse-api' } }]) {
    const options = { ...host, solutionRoots: [solution] };
    const offline = await preflight(options);
    const sim = await createSimulator({
      ...options,
      watch: false,
      port: 0,
      dataverse: { enabled: true, port: 0, tls: false, tds: { enabled: false } },
    });
    ownedFixture(t).add(() => sim.close());
    const read = async (route) => (await fetch(`${sim.url}/_sim/api/${route}`)).json();
    for (const { requirements } of [offline, await read('preflight')]) {
      const status = (id) => requirements.find((row) => row.id === `plugin-step:${id}`).status;
      assert.deepEqual([status(IMAGE_STEP), status(UNKNOWN_STAGE_STEP)], ['satisfied', 'unsupported']);
    }
    const { items } = await read('operations');
    assert.deepEqual(
      items.filter((item) => item.kind === 'plugin-step' && item.unsupported).map((item) => item.id),
      [UNKNOWN_STAGE_STEP],
    );
    for (const route of ['diagnostics', 'state'])
      assert.deepEqual(unsupportedSteps((await read(route)).diagnostics), [UNKNOWN_STAGE_STEP], route);
  }
});

test('with uploadedAssemblies: placeholder the report and preflight both name the image step that does not run', async (t) => {
  const { dir, project, standalone, solution, portal } = await fixture(t, { uploadedAssemblies: 'placeholder' });
  const portalReport = await report(project);
  const named = notRun(portalReport.diagnostics);
  assert.deepEqual(unsupportedSteps(portalReport.diagnostics), [UNKNOWN_STAGE_STEP]);
  assert.deepEqual(
    named.filter(([id]) => [IMAGE_STEP, UNKNOWN_STAGE_STEP].includes(id)),
    [
      [IMAGE_STEP, 'PLUGIN_STEP_PLACEHOLDER', 'placeholder'],
      [UNKNOWN_STAGE_STEP, UNSUPPORTED, 'placeholder'],
    ],
  );
  assert.equal(new Set(named.map(([id]) => id)).size, named.length, 'one finding a step');
  const text = formatReport(portalReport).split('\n');
  for (const [id, code, mode] of named)
    assert.equal(text.filter((line) => line.includes(code) && line.includes(`(${id}, ${mode})`)).length, 1, id);
  const inspected = await inspect(dir, '--project', project);
  assert.deepEqual(notRun(inspected.portals[0].diagnostics), named, 'inspect names the same steps');
  assert.deepEqual(notRun((await inspect(dir, '--project', standalone)).diagnostics), named);
  assert.equal(
    summarizedReport(portalReport).findingSummary.codes.PLUGIN_STEP_PLACEHOLDER,
    named.filter(([, code]) => code === 'PLUGIN_STEP_PLACEHOLDER').length,
  );
  const result = await report(standalone);
  assert.deepEqual(unsupportedSteps(result.diagnostics), [UNKNOWN_STAGE_STEP]);
  for (const id of [IMAGE_STEP, UNKNOWN_STAGE_STEP]) {
    const step = result.pluginSteps.find((item) => item.id === id);
    for (const host of [{ sourceDir: portal }, { runtime: { kind: 'dataverse-api' } }]) {
      const row = await stepRequirement({ ...host, solutionRoots: [solution], uploadedAssemblies: 'placeholder' }, id);
      assert.deepEqual([step.status, step.message], [row.status, row.message]);
      assert.notEqual(row.status, 'satisfied');
    }
    assert.ok(formatReport(result).includes(`  ${step.status} ${step.name} - ${step.message}`));
  }
});

test('an image step without an assembly or handler stays unsupported; a data-pack handler resolves it', async (t) => {
  const { dir, standalone } = await fixture(t, {
    assembly: false,
    dataPacks: [{ id: 'invented-rules', module: './pack.mjs' }],
  });
  const pack = (exports) =>
    `export default { id: 'invented-rules', name: 'Invented rules', description: 'Invented', matches: () => true, presets: () => ({})${exports} };`;
  await fs.writeFile(path.join(dir, 'pack.mjs'), pack(`, pluginSteps: { '${IMAGE_STEP}': () => {} }`));
  const handled = await report(standalone);
  assert.deepEqual(unsupportedSteps(handled.diagnostics), [UNKNOWN_STAGE_STEP]);
  assert.equal(handled.pluginSteps.find((item) => item.id === IMAGE_STEP).mode, 'handler');

  const bare = path.join(dir, 'bare.project.json');
  await fs.writeFile(bare, JSON.stringify({ ...JSON.parse(await fs.readFile(standalone, 'utf8')), dataPacks: [] }));
  assert.deepEqual(unsupportedSteps((await report(bare)).diagnostics).sort(), [IMAGE_STEP, UNKNOWN_STAGE_STEP]);

  // A pack that fails to load leaves a usable report that says what it could not take into account.
  const broken = path.join(dir, 'broken.project.json');
  await fs.writeFile(path.join(dir, 'broken.mjs'), "throw new Error('Invented pack failure');");
  await fs.writeFile(
    broken,
    JSON.stringify({ ...JSON.parse(await fs.readFile(standalone, 'utf8')), dataPacks: [{ module: './broken.mjs' }] }),
  );
  const partial = await report(broken);
  const note = partial.diagnostics.find((item) => item.code === 'PLUGIN_STEP_HANDLERS_UNRESOLVED');
  assert.match(note.message, /Invented pack failure/);
  assert.ok(unsupportedSteps(partial.diagnostics).includes(UNKNOWN_STAGE_STEP));
});

test('a portal report prints no step line when every registered step runs, and names a disabled one as information', async (t) => {
  const { solution, project } = await fixture(t);
  await disableSteps(solution, 5, 5);
  const only = (steps) => steps.filter(([id]) => id !== IMAGE_STEP);
  const disabled = await report(project);
  assert.ok(only(notRun(disabled.diagnostics)).length);
  assert.ok(
    disabled.diagnostics
      .filter((item) => item.code === 'PLUGIN_STEP_DISABLED')
      .every((item) => item.severity === 'info'),
  );
  const folder = path.join(solution, 'SdkMessageProcessingSteps');
  for (const name of await fs.readdir(folder)) if (!name.includes(IMAGE_STEP)) await fs.rm(path.join(folder, name));
  const clean = await report(project);
  assert.deepEqual(notRun(clean.diagnostics), []);
  assert.doesNotMatch(formatReport(clean), /plug-in|PLUGIN_/i);
});

test('the default modes of a pack, the operations setting and a startup profile reach the report and preflight alike', async (t) => {
  const { dir, portal, solution } = await fixture(t);
  const key = `plugin-step:${IMAGE_STEP}`;
  // A catalogue source needs the folder of a portal extract.
  await fs.mkdir(path.join(portal, 'web-pages'));
  const module = path.join(dir, 'modes.mjs');
  await fs.writeFile(
    module,
    `export default { id: 'invented-modes', name: 'Invented modes', description: 'Invented', matches: () => true, presets: () => ({}), operationDefaults: { '${key}': { mode: 'placeholder' } } };`,
  );
  const config = path.join(dir, 'paqvilo.config.json');
  const api = { kind: 'dataverse-api' };
  const site = (mirage) => ({
    ...(mirage.runtime ? {} : { source: 'portal' }),
    environments: { dev: 'https://contoso.example.invalid' },
    mirage: { solutionRoots: ['./solution'], dataPacks: [{ id: 'invented-modes', module: './modes.mjs' }], ...mirage },
  });
  await fs.writeFile(
    config,
    JSON.stringify({
      sites: {
        pack: site({ profiles: { quiet: { operations: { [key]: { mode: 'disabled' } } } } }),
        setting: site({ operations: { [key]: { mode: 'clr' } } }),
        packApi: site({ runtime: api }),
        settingApi: site({ runtime: api, operations: { [key]: { mode: 'clr' } } }),
      },
    }),
  );
  const packs = [module];
  for (const [selection, options, expected] of [
    [{ site: 'pack' }, { packs }, ['placeholder', 'placeholder']],
    [{ site: 'setting' }, { packs, operations: { [key]: { mode: 'clr' } } }, ['clr', 'satisfied']],
    [
      { site: 'pack', profile: 'quiet' },
      { packs, startupProfile: { operations: { [key]: { mode: 'disabled' } } } },
      ['disabled', 'disabled'],
    ],
  ]) {
    const inputs = await resolveReportInputs({ config, ...selection });
    const portalReport = await bootstrapReport(inputs, { noCache: true });
    assert.equal(portalReport.pluginSteps, undefined, 'a portal report has no plug-in sections');
    const finding = notRun(portalReport.diagnostics).filter(([id]) => id === IMAGE_STEP);
    const code = { placeholder: 'PLUGIN_STEP_PLACEHOLDER', disabled: 'PLUGIN_STEP_DISABLED' }[expected[1]];
    assert.deepEqual(
      finding,
      code ? [[IMAGE_STEP, code, expected[0]]] : [],
      'the portal names a step that does not run',
    );
    // The settings the portal selection resolved to, then the standalone site with the same ones (it takes no profile).
    const reports = [{ ...inputs, runtime: api }];
    if (!selection.profile) reports.push(await resolveReportInputs({ config, site: `${selection.site}Api` }));
    for (const item of reports) {
      const { pluginSteps } = await bootstrapReport(item, { noCache: true });
      const step = pluginSteps.find(({ id }) => id === IMAGE_STEP);
      assert.deepEqual([step.mode, step.status], expected, item.label);
      for (const host of [{ sourceDir: portal }, { runtime: api }]) {
        const row = await stepRequirement({ ...host, solutionRoots: [solution], ...options }, IMAGE_STEP);
        assert.deepEqual([row.resolution.mode, row.status, row.message], [step.mode, step.status, step.message]);
      }
    }
  }
  await assert.rejects(
    resolveReportInputs({ config, site: 'pack', profile: 'absent' }),
    /Unknown Mirage startup profile/,
  );
});

test('the runtime lists a step finding once, with a severity', async (t) => {
  const { portal, solution } = await fixture(t);
  for (const host of [{ sourceDir: portal }, { runtime: { kind: 'dataverse-api' } }]) {
    const sim = await createSimulator({ ...host, solutionRoots: [solution], watch: false, port: 0 });
    ownedFixture(t).add(() => sim.close());
    for (const route of ['diagnostics', 'state']) {
      const { diagnostics } = await (await fetch(`${sim.url}/_sim/api/${route}`)).json();
      const findings = diagnostics.filter((item) => item.code === UNSUPPORTED);
      assert.deepEqual(
        findings.map((item) => [item.stepId, item.severity]),
        [[UNKNOWN_STAGE_STEP, 'warning']],
        route,
      );
    }
  }
});

test('step and build findings are derived at every start and never written to the state file', async (t) => {
  const { dir, portal, solution } = await fixture(t);
  for (const [name, host] of Object.entries({
    portal: { sourceDir: portal },
    standalone: { runtime: { kind: 'dataverse-api' } },
  })) {
    const stateFile = path.join(dir, `${name}.json`);
    const run = async () => {
      const sim = await createSimulator({
        ...host,
        solutionRoots: [solution],
        pluginAssemblyBuilds: path.join(dir, 'absent-builds'),
        stateFile,
        watch: false,
        port: 0,
      });
      ownedFixture(t).add(() => sim.close());
      const { diagnostics } = await (await fetch(`${sim.url}/_sim/api/diagnostics`)).json();
      assert.equal(diagnostics.filter((item) => item.code === UNSUPPORTED).length, 1, name);
      await sim.settle?.();
      await sim.close();
      return fs.readFile(stateFile, 'utf8');
    };
    const first = await run();
    assert.doesNotMatch(first, /PLUGIN_STEP_|PLUGIN_ASSEMBLY_BUILD/, name);
    assert.equal(await run(), first, `${name}: a restart writes nothing`);
  }
});

test('the importer alone reports only what no configuration can run, and no disabled step', async (t) => {
  const { solution } = await fixture(t);
  await disableSteps(solution, 3, 3);
  const { diagnostics } = await importSolutionMetadata([solution]);
  assert.deepEqual(unsupportedSteps(diagnostics), [UNKNOWN_STAGE_STEP]);
  await disableSteps(solution, 5, 5);
  assert.deepEqual(unsupportedSteps((await importSolutionMetadata([solution])).diagnostics), []);
});
