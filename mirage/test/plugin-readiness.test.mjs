// @test-kind contract: preflight names what the registered plug-ins need from this machine: the CLR toolchain and usable, current local builds.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createSimulator } from '../api.mjs';
import { bootstrapReport, resolveReportInputs } from '../bootstrap-report.mjs';
import { runMirageCommand } from '../cli-command.mjs';
import { buildPreflightReport, preflightExitCode } from '../lib/capability-report.mjs';
import { preflight } from '../lib/preflight.mjs';
import { pluginReadinessRequirements } from '../lib/plugin-readiness.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { boundedCommand } from '../../test/helpers/bounded-command.mjs';
import { buildAssembly } from './clr-assembly-fixture.mjs';
import { disableSteps, pluginFixture, pluginId, registerAssemblyFile } from './plugin-fixture.mjs';

const NAME = 'Invented.WidgetRules';
const STEP = `plugin-step:${pluginId(3)}`;
const TOOLCHAIN = 'toolchain:dotnet-sdk';
const image = () =>
  buildAssembly({
    name: NAME,
    typeRefs: ['System.Object', 'Microsoft.Xrm.Sdk.IPlugin'],
    typeDefs: [{ full: `${NAME}.Validate`, base: 'System.Object', interfaces: ['Microsoft.Xrm.Sdk.IPlugin'] }],
  });
// Select the SDK host even on Windows and hide every dotnet executable, like a machine without a .NET SDK.
const NO_DOTNET = `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
process.env.PAQVILO_CLR_RUNTIME = 'dotnet';
const stat = fs.statSync;
fs.statSync = (file, ...rest) => {
  if (/[\\\\/]dotnet(\\.exe)?$/.test(String(file))) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  return stat(file, ...rest);
};
syncBuiltinESMExports();
`;

/** One enabled step whose exported assembly runs in the CLR host. */
async function fixture(t) {
  const { dir, solution } = await pluginFixture(t, { simulator: false });
  await disableSteps(solution, 4, 11);
  await registerAssemblyFile(solution, image());
  const project = async (name, settings = {}) => {
    const file = path.join(dir, name);
    await fs.writeFile(
      file,
      JSON.stringify({
        version: 2,
        runtime: { kind: 'dataverse-api' },
        solutions: [{ id: 'core', path: './solution' }],
        ...settings,
      }),
    );
    return file;
  };
  return { dir, solution, project };
}
async function command(...args) {
  let stdout = '';
  const status = await runMirageCommand(args, {
    stdout: { write: (text) => (stdout += text) },
    stderr: { write: (text) => (stdout += text) },
  });
  return { status, stdout };
}

test('the public command reports a missing .NET SDK for clr steps and not for placeholders', async (t) => {
  const { dir, project } = await fixture(t);
  const preload = path.join(dir, 'no-dotnet.mjs');
  await fs.writeFile(preload, NO_DOTNET);
  const run = (file, ...args) =>
    boundedCommand(t, process.execPath, [
      '--import',
      pathToFileURL(preload).href,
      path.join(import.meta.dirname, '../../bin/paqvilo.mjs'),
      'mirage',
      'preflight',
      '--project',
      file,
      ...args,
    ]);
  const clr = await project('clr.project.json');
  const plain = await run(clr);
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, / {2}missing toolchain:dotnet-sdk - 1 plug-in operation runs .*\.NET 10 SDK/);
  assert.match(plain.stdout, /DOTNET_ROOT/);
  assert.doesNotMatch(plain.stdout, /\.NET Framework/);
  assert.match(plain.stdout, /uploadedAssemblies: placeholder/);
  const strict = await run(clr, '--strict', '--json');
  assert.equal(strict.status, 1, strict.stderr);
  assert.equal(JSON.parse(strict.stdout).requirements.find((row) => row.id === TOOLCHAIN).blocking, true);
  // The setting for all uploaded assemblies, and the default mode of this one step.
  for (const [name, settings] of Object.entries({
    placeholder: { uploadedAssemblies: 'placeholder' },
    operations: { operations: { [STEP]: { mode: 'placeholder' } } },
  })) {
    const idle = await run(await project(`${name}.project.json`, settings));
    assert.equal(idle.status, 0, idle.stderr);
    assert.doesNotMatch(idle.stdout, /toolchain/, name);
  }
});

test('the toolchain row needs an operation that runs in the CLR and a compiler that exists', async (t) => {
  const { dir } = await fixture(t);
  const step = { key: STEP, kind: 'plugin-step', mode: 'clr', enabled: true };
  const rows = (operations, toolchain) =>
    pluginReadinessRequirements(operations, [], { toolchain }).map((row) => row.id);
  const missingCompiler = () => ({ kind: 'netfx', compiler: path.join(dir, 'csc.exe'), launcher: null });
  assert.deepEqual(
    rows([step], () => null),
    [TOOLCHAIN],
  );
  assert.deepEqual(rows([step], missingCompiler), [TOOLCHAIN]);
  const [framework] = pluginReadinessRequirements([step], [], { toolchain: missingCompiler });
  assert.match(framework.message, /\.NET Framework/);
  assert.doesNotMatch(framework.message, /\.NET 10 SDK/);
  assert.deepEqual(
    rows([step], () => ({ kind: 'dotnet', launcher: 'dotnet', compiler: 'dotnet' })),
    [],
  );
  for (const idle of [{ mode: 'placeholder' }, { enabled: false }, { unsupported: 'Unknown stage.' }])
    assert.deepEqual(
      rows([{ ...step, ...idle }], () => null),
      [],
    );
});

test('preflight reports a stale build with its files until the rebuild; only strict or its scenario blocks', async (t) => {
  const { dir, project } = await fixture(t);
  const build = path.join(dir, 'builds', `${NAME}.dll`);
  const source = path.join(dir, 'src', 'Rules.cs');
  for (const file of [build, source]) await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(build, image());
  await fs.writeFile(source, '// Invented rule');
  const day = (number) => new Date(2020, 0, number);
  await fs.utimes(build, day(1), day(1));
  await fs.utimes(source, day(2), day(2));
  const file = await project('stale.project.json', {
    pluginAssemblyBuilds: './builds',
    pluginAssemblySources: './src',
  });
  const run = (...args) => command('preflight', '--project', file, ...args);
  const plain = await run('--json');
  assert.equal(plain.status, 0, plain.stdout);
  const report = JSON.parse(plain.stdout);
  const finding = report.diagnostics.find((item) => item.code === 'PLUGIN_ASSEMBLY_BUILD_STALE');
  assert.deepEqual([finding.file, finding.sourceFile, finding.severity], [build, source, 'warning']);
  assert.equal(finding.reason, 'newer');
  assert.equal(report.diagnostics.filter((item) => item.code === finding.code).length, 1);
  const text = await run();
  assert.equal(text.status, 0);
  assert.ok(text.stdout.includes(`missing plugin-build:${NAME}.dll - ${finding.message}`), text.stdout);
  assert.equal(text.stdout.split(finding.message).length, 2, 'the text shows the finding once');
  assert.equal((await run('--strict')).status, 1);

  const scoped = async (name, requires) => {
    const scenario = path.join(dir, `${name}.json`);
    await fs.writeFile(scenario, JSON.stringify({ id: name, requires }));
    const result = await run('--scenario', scenario, '--json');
    return JSON.parse(result.stdout).requirements.find((row) => row.kind === 'plugin-build').blocking;
  };
  assert.equal(await scoped('step', [STEP]), true, 'the build shares the scope of its steps');
  assert.equal(await scoped('other', ['cloud-flow:*']), false);

  await fs.utimes(build, day(3), day(3));
  const rebuilt = JSON.parse((await run('--json')).stdout);
  assert.ok(!rebuilt.diagnostics.some((item) => item.code === 'PLUGIN_ASSEMBLY_BUILD_STALE'));
  assert.ok(!rebuilt.requirements.some((row) => row.kind === 'plugin-build'));
});

test('a missing build folder is one finding of the offline and the running preflight', async (t) => {
  const { dir, solution } = await fixture(t);
  const pluginAssemblyBuilds = path.join(dir, 'missing-builds');
  const options = { runtime: { kind: 'dataverse-api' }, solutionRoots: [solution], pluginAssemblyBuilds };
  const sim = await createSimulator({ ...options, watch: false, port: 0 });
  ownedFixture(t).add(() => sim.close());
  for (const report of [await preflight(options), await sim.preflight()]) {
    const findings = report.diagnostics.filter((item) => item.code.startsWith('PLUGIN_ASSEMBLY_BUILD'));
    assert.deepEqual(
      findings.map((item) => [item.code, item.severity, item.file]),
      [['PLUGIN_ASSEMBLY_BUILDS_UNAVAILABLE', 'warning', pluginAssemblyBuilds]],
    );
    assert.equal(report.requirements.find((row) => row.kind === 'plugin-build').status, 'missing');
    assert.equal(preflightExitCode(report), 0);
  }
  assert.equal((await preflight({ ...options, strict: true })).summary.blocking > 0, true);
});

test('per-file findings of a missing folder are folded into the folder finding', () => {
  const plugins = {
    assemblies: [{ id: pluginId(1), name: NAME }],
    diagnostics: [
      { code: 'PLUGIN_ASSEMBLY_BUILD_MISSING', severity: 'warning', assemblyId: pluginId(1), file: '/invented/x.dll' },
    ],
  };
  const codes = (folder) =>
    buildPreflightReport({ plugins, pluginAssemblyBuilds: folder }).diagnostics.map((item) => item.code);
  assert.deepEqual(codes(path.join(import.meta.dirname, 'no-such-folder')), ['PLUGIN_ASSEMBLY_BUILDS_UNAVAILABLE']);
  const present = buildPreflightReport({ plugins, pluginAssemblyBuilds: import.meta.dirname, strict: true });
  assert.deepEqual(
    [present.diagnostics.map((item) => item.code), present.summary.blocking],
    [['PLUGIN_ASSEMBLY_BUILD_MISSING'], 0],
    'the exported file still runs, so a missing build only warns',
  );
});

test('two findings about one file or folder keep their own rows', () => {
  const finding = (message) => ({ code: 'PLUGIN_ASSEMBLY_SOURCES_UNAVAILABLE', sourceRoot: '/invented/src', message });
  assert.deepEqual(
    pluginReadinessRequirements([], [finding('first'), finding('second')]).map((row) => [row.id, row.message]),
    [
      ['plugin-build:/invented/src', 'first'],
      ['plugin-build:/invented/src#2', 'second'],
    ],
  );
});

test('the bootstrap report lists a missing builds folder or a missing build once', async (t) => {
  const { dir, project } = await fixture(t);
  const findings = async (name, folder) => {
    const file = await project(name, { pluginAssemblyBuilds: folder });
    const { diagnostics } = await bootstrapReport(await resolveReportInputs({ project: file }), { noCache: true });
    const preflighted = JSON.parse((await command('preflight', '--project', file, '--json')).stdout).diagnostics;
    const builds = (items) => items.filter((item) => item.code.startsWith('PLUGIN_ASSEMBLY_BUILD')).map((i) => i.code);
    assert.deepEqual(builds(preflighted), builds(diagnostics));
    return builds(diagnostics);
  };
  assert.deepEqual(await findings('absent.json', './absent'), ['PLUGIN_ASSEMBLY_BUILDS_UNAVAILABLE']);
  await fs.mkdir(path.join(dir, 'empty'));
  assert.deepEqual(await findings('empty.json', './empty'), ['PLUGIN_ASSEMBLY_BUILD_MISSING']);
});

test('a standalone project without Solutions passes preflight with a message that names the settings', async (t) => {
  const { project } = await fixture(t);
  const { status, stdout } = await command('preflight', '--project', await project('bare.json', { solutions: [] }));
  assert.equal(status, 0, stdout);
  assert.match(stdout, /warning SOLUTION_SOURCES_NOT_CONFIGURED - .*solutions: .*--solution-root DIR/);
  assert.doesNotMatch(stdout, /preflight\(options\)|sourceDir/);
});
