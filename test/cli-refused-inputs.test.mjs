// @test-kind contract: a value a command cannot use is refused, and an explicit path is used as given
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import {
  DATAVERSE_OPTIONS,
  LENSE_OPTIONS,
  parseInitOptions,
  parseOptions,
  parseSetupOptions,
} from '../lense/cli-options.mjs';
import { parseDemoOptions } from '../lense/commands/demo.mjs';
import { parseMirageOptions } from '../mirage/cli-options.mjs';
import { TOOL_OPTIONS, parseToolArgs } from '../mirage/tool-options.mjs';
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { cli, runMirage, runtimeHost } from './helpers/mirage-in-process.mjs';
import { contosoCatalogue, smallPortal } from './helpers/small-portal.mjs';
import { writeGeneratedSolution } from '../mirage/test/support/generated-solution.mjs';

test('inspect refuses an unknown startup preset and lists the available ones', async (t) => {
  const { run, write } = smallPortal(t);
  write('project.yml', { version: 2, portals: [{ id: 'main', path: './portal' }] });
  write('profile.yml', contosoCatalogue({ preset: 'empty-locl' }));
  const [site, project, configured, valid] = await Promise.all([
    run('mirage', 'inspect', '--site', 'contoso', '--preset', 'nonexistent'),
    run('mirage', 'inspect', '--project', 'project.yml', '--preset', 'nonexistent', '--json'),
    run('mirage', 'inspect', '--config', 'profile.yml', '--site', 'contoso'),
    run('mirage', 'inspect', '--site', 'contoso', '--preset', 'empty-local'),
  ]);
  assert.equal(site.status, 1);
  assert.equal(site.stdout, '');
  assert.match(site.stderr, /Unknown preset 'nonexistent'\. .*Available presets: empty-local, /);
  assert.equal(project.status, 1);
  assert.match(JSON.parse(project.stdout).error.message, /Unknown preset 'nonexistent'/);
  assert.equal(configured.status, 1);
  assert.match(configured.stderr, /Unknown preset 'empty-locl'\. Close matches: empty-local\./);
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(JSON.parse(valid.stdout).startupPreset.name, 'empty-local');
});

test('inspect refuses observed settings that preflight refuses, with the same message', async (t) => {
  const { run, write } = smallPortal(t);
  const observed = { loginPath: '/SignIn', webApiInnerError: 'all-errors', evidence: { webApiInnerError: 'seen' } };
  write('observed.yml', contosoCatalogue({ observed }));
  const target = ['--config', 'observed.yml', '--site', 'contoso'];
  const [inspect, preflight] = await Promise.all([
    run('mirage', 'inspect', ...target),
    run('mirage', 'preflight', ...target),
  ]);
  assert.equal(inspect.status, 1);
  assert.match(inspect.stderr, /observed\.evidence must name the observation behind loginPath/);
  assert.equal(inspect.stderr, preflight.stderr);
});

test('an empty bootstrap-report source and an empty or repeated demo folder are refused', async (t) => {
  const { run, file } = smallPortal(t);
  const [report, empty, repeated] = await Promise.all([
    run('mirage', 'bootstrap-report', '--source', ''),
    run('mirage', 'demo', '--scaffold', '--dir', '', '--dir', './dup'),
    run('mirage', 'demo', '--scaffold', '--dir', './one', '--dir', './dup'),
  ]);
  assert.notEqual(report.status, 0);
  assert.match(report.stderr, /--source must not be empty or whitespace/);
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /--dir must not be empty or whitespace/);
  assert.equal(repeated.status, 1);
  assert.match(repeated.stderr, /--dir may be given only once/);
  assert.equal(fs.existsSync(file('dup')), false);
});

test('every command family refuses an empty or blank value of an option that takes one', () => {
  const tables = { lense: LENSE_OPTIONS, dataverse: DATAVERSE_OPTIONS, ...TOOL_OPTIONS };
  const cases = Object.entries(tables).flatMap(([family, options]) =>
    Object.keys(options)
      .filter((name) => options[name].type === 'string' && !options[name].allowEmpty)
      .map((name) => [family, name, (args) => parseOptions({ args, options })]),
  );
  for (const [family, parse, names] of [
    ['init', parseInitOptions, ['name', 'site', 'pack', 'config']],
    ['setup', parseSetupOptions, ['config', 'project', 'port']],
    ['demo', parseDemoOptions, ['dir', 'browser', 'debug-port']],
    ['mirage', parseMirageOptions, ['source', 'site', 'preset', 'state', 'solution-root']],
    ['parity-suite', (args) => parseToolArgs('parity-suite', args), ['label', 'local', 'pack']],
    ['capture-shell', (args) => parseToolArgs('capture-shell', args), ['config', 'site', 'path']],
  ])
    cases.push(...names.map((name) => [family, name, parse]));
  for (const [family, name, parse] of cases)
    for (const value of ['', '  '])
      assert.throws(
        () => parse([`--${name}`, value]),
        { message: new RegExp(`^--${name} must not be empty or whitespace: it requires a nonempty value`) },
        `${family} --${name}`,
      );
  // An empty search is documented as no filter; the port check of the command refuses an empty port.
  assert.deepEqual(
    Object.keys(LENSE_OPTIONS).filter((name) => LENSE_OPTIONS[name].allowEmpty),
    ['search', 'port'],
  );
  assert.equal(parseOptions({ args: ['--search='], options: LENSE_OPTIONS }).values.search, '');
});

test('a one-portal project keeps --state as given for serve and start; several portals each get a folder', async (t) => {
  const { file, write, directory } = smallPortal(t);
  const portals = ['main', 'second'].map((id) => ({ id, path: './portal' }));
  write('one.yml', { version: 2, portals: portals.slice(0, 1) });
  write('two.yml', { version: 2, defaultPortal: 'main', portals });
  const serve = async (project, state, files) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PAQVILO_')));
    const args = [cli, 'mirage', 'serve', '--project', project, '--state', state, '--port', '0', '--json'];
    const child = spawn(process.execPath, args, { cwd: directory, env, stdio: ['ignore', 'pipe', 'ignore'] });
    const closed = once(child, 'close');
    ownedFixture(t).add(async () => {
      child.kill('SIGTERM');
      await closed;
    });
    let stdout = '';
    for await (const text of child.stdout.setEncoding('utf8')) {
      stdout += text;
      if (stdout.endsWith('}\n')) break;
    }
    assert.deepEqual(
      JSON.parse(stdout).portals.map(({ stateFile }) => stateFile),
      files.map(file),
    );
  };
  await serve('one.yml', './serve/s.json', ['serve/s.json']);
  await serve('two.yml', './both/s.json', ['both/main/s.json', 'both/second/s.json']);
  const host = runtimeHost(t);
  const started = await runMirage(
    ['mirage', 'start', '--project', 'one.yml', '--state', './start/s.json', '--port', '0', '--json'],
    { cwd: directory, host },
  );
  assert.equal(started.status, 0, started.stdout);
  assert.equal(path.resolve(host.launches[0].values.state), file('start/s.json'));
});

test('inspect of a portal site reads the Solutions of --solution-root', async (t) => {
  const { run, file } = smallPortal(t);
  await writeGeneratedSolution(file('solution'), { tables: 2, forms: 1, views: 1, workflows: 0 });
  fs.writeFileSync(file('solution/Entities/x_item1/Entity.xml'), '<Entity><Name>x_item1');
  const [selected, none] = await Promise.all([
    run('mirage', 'inspect', '--site', 'contoso', '--solution-root', './solution'),
    run('mirage', 'inspect', '--site', 'contoso'),
  ]);
  const report = JSON.parse(selected.stdout);
  assert.deepEqual(report.solutionLayers, ['ContosoGenerated']);
  assert.equal(report.solutionData.layers, 1);
  assert.ok(
    report.diagnostics.some((item) => item.code === 'SOLUTION_XML_RECOVERED' && /x_item1/.test(item.source)),
    JSON.stringify(report.diagnostics),
  );
  assert.deepEqual(JSON.parse(none.stdout).solutionLayers, []);
  assert.deepEqual(JSON.parse(none.stdout).diagnostics, []);
});
