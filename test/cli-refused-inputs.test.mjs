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
import { npmCliPath } from '../scripts/npm-cli.mjs';
import { writeGeneratedSolution } from '../mirage/test/support/generated-solution.mjs';

test('inspect refuses an unknown startup preset and lists the available ones', async (t) => {
  const { hosted: run, write } = smallPortal(t);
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
  const { hosted: run, write } = smallPortal(t);
  const observed = { loginPath: '/SignIn', webApiInnerError: 'some' };
  write('observed.yml', contosoCatalogue({ observed }));
  const target = ['--config', 'observed.yml', '--site', 'contoso'];
  const [inspect, preflight] = await Promise.all([
    run('mirage', 'inspect', ...target),
    run('mirage', 'preflight', ...target),
  ]);
  assert.equal(inspect.status, 1);
  assert.match(inspect.stderr, /observed\.webApiInnerError must be all-errors or dataverse-errors/);
  assert.equal(inspect.stderr, preflight.stderr);
});

test('an empty bootstrap-report source and an empty or repeated demo folder are refused', async (t) => {
  const { hosted: run, file } = smallPortal(t);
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
  const { hosted: run, file } = smallPortal(t);
  await writeGeneratedSolution(file('solution'), { tables: 2, forms: 1, views: 1, workflows: 0 });
  fs.writeFileSync(file('solution/Entities/x_item1/Entity.xml'), '<Entity><Name>x_item1');
  const [selected, none] = await Promise.all([
    run('mirage', 'inspect', '--site', 'contoso', '--solution-root', './solution'),
    // A declared data model, so that the finding about an undeclared one stays out.
    run('mirage', 'inspect', '--site', 'contoso', '--data-model', 'standard'),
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

// Under an npm script only what the script itself gives once is a default: npm names the script in the environment.
const underScript = (script, args, event = 'start') =>
  parseOptions(
    { args, options: LENSE_OPTIONS, allowPositionals: true },
    { scriptDefaults: () => true, env: { npm_lifecycle_event: event, npm_lifecycle_script: script } },
  ).values;
const ONCE = '--preset may be given only once';
const START = 'paqvilo mirage start --preset base';

test('one value after -- replaces the one the npm script gives', () => {
  const twice = ['--preset', 'base', '--preset', 'alt'];
  assert.equal(underScript(START, twice).preset, 'alt');
  assert.equal(underScript('paqvilo mirage start --preset=base', twice).preset, 'alt');
  assert.equal(underScript(`node build.mjs && ${START}`, twice).preset, 'alt');
  assert.equal(underScript(START, ['--state', 'a.json', ...twice]).state, 'a.json');
});

test('a repeated value that is not the npm script’s default is refused with the command to run', () => {
  const values = (...names) => names.flatMap((name) => ['--preset', name]);
  const correction = `${ONCE}. Run: npm run start -- --preset <value>`;
  for (const [script, args, message, event] of [
    // Twice after `--`, or once in the script that calls this one and once after `--`.
    [START, values('base', 'a', 'b'), correction],
    ['paqvilo mirage start', values('a', 'b'), correction],
    // Twice in the script itself, in another command of it, as part of another name, or outside a script.
    [`${START} --preset other`, values('base', 'other'), ONCE],
    [`${START} && node report.mjs`, values('a', 'b'), ONCE],
    ['paqvilo mirage start --preset-mode always', values('a', 'b'), correction],
    ['node --test', values('a', 'b'), ONCE],
    [undefined, values('a', 'b'), ONCE],
    ['paqvilo mirage start', values('a', 'b'), ONCE, 'my script'],
  ])
    assert.throws(() => underScript(script, args, event), { code: 'invalid_argument', message }, String(script));
});

test('npm run replaces the preset of a script, also through a second script, and names the script for a third value', async (t) => {
  const { directory, write } = smallPortal(t);
  const serve = `node ${JSON.stringify(cli)} mirage serve --site contoso --port 0 --preset base-preset`;
  write('package.json', {
    private: true,
    scripts: { start: serve, 'start:alt': 'npm run start -- --preset alt-preset' },
  });
  // The presets do not exist, so the refusal names the one that was selected and nothing starts.
  const npm = async (...args) => {
    const child = spawn(process.execPath, [npmCliPath(process.execPath, process.env), 'run', ...args], {
      cwd: directory,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
    await once(child, 'close');
    return stderr;
  };
  // One after another: they share the state file of the site.
  assert.match(await npm('start'), /Preset 'base-preset' not found/);
  assert.match(await npm('start', '--', '--preset', 'typed-preset'), /Preset 'typed-preset' not found/);
  assert.match(await npm('start:alt'), /Preset 'alt-preset' not found/);
  assert.match(
    await npm('start:alt', '--', '--preset', 'typed-preset'),
    /--preset may be given only once\. Run: npm run start -- --preset <value>/,
  );
});
