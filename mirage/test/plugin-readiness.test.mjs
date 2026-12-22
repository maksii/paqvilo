// @test-kind contract: preflight names what the registered plug-ins need from this machine: the CLR toolchain and usable, current local builds.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createSimulator } from '../api.mjs';
import { runMirageCommand } from '../cli-command.mjs';
import { buildPreflightReport, preflight, preflightExitCode } from '../lib/capability-report.mjs';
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
// Hides every dotnet executable from the process, like a machine without a .NET SDK.
const NO_DOTNET = `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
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

test(
  'the public command reports a missing .NET SDK for clr steps and not for placeholders',
  { skip: process.platform === 'win32' && 'Windows runs the .NET Framework host' },
  async (t) => {
    const { dir, project } = await fixture(t);
    const preload = path.join(dir, 'no-dotnet.mjs');
    await fs.writeFile(preload, NO_DOTNET);
    const run = (file, ...args) =>
      boundedCommand(t, process.execPath, [
        '--import',
        preload,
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
    assert.match(plain.stdout, /uploadedAssemblies: placeholder/);
    const strict = await run(clr, '--strict', '--json');
    assert.equal(strict.status, 1, strict.stderr);
    assert.equal(JSON.parse(strict.stdout).requirements.find((row) => row.id === TOOLCHAIN).blocking, true);
    const placeholder = await run(await project('placeholder.project.json', { uploadedAssemblies: 'placeholder' }));
    assert.equal(placeholder.status, 0, placeholder.stderr);
    assert.doesNotMatch(placeholder.stdout, /toolchain/);
  },
);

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

test('a standalone project without Solutions passes preflight with a message that names the settings', async (t) => {
  const { project } = await fixture(t);
  const { status, stdout } = await command('preflight', '--project', await project('bare.json', { solutions: [] }));
  assert.equal(status, 0, stdout);
  assert.match(stdout, /warning SOLUTION_SOURCES_NOT_CONFIGURED - .*solutions: .*--solution-root DIR/);
  assert.doesNotMatch(stdout, /preflight\(options\)|sourceDir/);
});
