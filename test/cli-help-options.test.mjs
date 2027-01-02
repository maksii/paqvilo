// @test-kind contract: every command's help lists exactly the options its own parser accepts, one per line (docs/cli.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseInvocation, routes } from './helpers/cli-inventory.mjs';
import { boundedCommand } from './helpers/bounded-command.mjs';
import { hostedCli } from './helpers/cli-host.mjs';
import { MIRAGE_COMMAND_OPTIONS } from '../mirage/cli-options.mjs';
import { ANALYZE_OPTIONS, DATAVERSE_OPTIONS, LENSE_OPTIONS } from '../lense/cli-options.mjs';
import { mirageToolHelp, MIRAGE_TOOLS } from '../mirage/tool-registry.mjs';
import { browserSettings, loadConfig } from '../lense/config.mjs';
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { contosoCatalogue, smallPortal } from './helpers/small-portal.mjs';
import { tempDirSync } from './fixture.mjs';

const bin = fileURLToPath(new URL('../bin/paqvilo.mjs', import.meta.url));
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PAQVILO_')));

/** [name, takes a value] of each option line; an option described twice is listed twice. */
const listedOptions = (help) =>
  [...help.matchAll(/^ {2,}--([a-z][a-z-]*)( <?[^\s-]\S*(?= |$))?/gm)].map(([, name, value]) => [name, Boolean(value)]);

// Names any command line of the toolkit knows, so an option missing from a help is found by asking its parser.
const everyName = new Set([
  ...[ANALYZE_OPTIONS, DATAVERSE_OPTIONS, LENSE_OPTIONS].flatMap(Object.keys),
  ...Object.values(MIRAGE_COMMAND_OPTIONS).flat(),
  ...Object.keys(MIRAGE_TOOLS).flatMap((name) => listedOptions(mirageToolHelp(name)).map(([option]) => option)),
  ...['../lense/cli-options.mjs', '../mirage/cli-options.mjs', '../mirage/tool-options.mjs'].flatMap((file) =>
    [
      ...fs
        .readFileSync(new URL(file, import.meta.url), 'utf8')
        .matchAll(/^ {2,4}'?([a-z][a-z-]*)'?: (?:\{ type|string\(|flag\()/gm),
    ].map(([, name]) => name),
  ),
]);

const REFUSED = /Unknown option|is not supported by|supported only by|does not apply presets/;
/** True when the parser of the route knows the option, whatever it then says about its value or the rest. */
function accepts(route, name) {
  const refusal = (option) => {
    try {
      parseInvocation([...route.split(' '), option]);
      return '';
    } catch (error) {
      return error.message;
    }
  };
  const bare = refusal(`--${name}`);
  // An option that needs a value says so before the command looks at its name.
  return !REFUSED.test(/argument missing|requires a value/.test(bare) ? refusal(`--${name}=1`) : bare);
}

// Help and the refusals beside it are read by what they print: `run` asks the CLI host of this file
// (helpers/cli-host.mjs). `ownProcess` starts the command line as a user's terminal does, where the test is about the
// launcher; test/cli-host.test.mjs holds the host to a process for every family of commands.
async function helpFixture(t) {
  const cwd = tempDirSync('paqvilo-help-options-');
  ownedFixture(t).remove(() => fs.rmSync(cwd, { recursive: true, force: true }));
  return {
    cwd,
    run: (args) => hostedCli(args, { cwd, env, signal: t.signal }),
    ownProcess: (args) => boundedCommand(t, process.execPath, [bin, ...args], { cwd, env }),
  };
}

test('every command lists exactly the options its parser accepts and accepts each of them', async (t) => {
  assert.ok(everyName.size > 150, 'the option names are read');
  const { cwd, run } = await helpFixture(t);
  const checked = await Promise.all(
    routes.map(async (route) => {
      const help = await run([...route.split(' '), '--help']);
      // agent help is JSON, as everything the agent prints.
      const text = help.stdout.startsWith('{') ? JSON.parse(help.stdout).usage : help.stdout;
      const listed = listedOptions(text);
      const names = listed.map(([name]) => name).filter((name) => name !== 'help');
      // --json beside --help is accepted everywhere; the help of a command without a JSON result says so.
      const jsonHelpOnly = /^ {2}--json\s+print this help as JSON \(with --help\)$/m.test(text);
      const accepted = [...everyName].filter((name) => name !== 'help' && accepts(route, name));
      const all = listed
        .filter(([name]) => name !== 'help' && name !== 'json')
        .flatMap(([name, value]) => [`--${name}`, ...(value ? ['1'] : [])]);
      const together = await run([...route.split(' '), ...all, '--help']);
      return {
        route,
        status: help.status,
        twice: names.filter((name, index) => names.indexOf(name) !== index),
        unlisted: accepted.filter((name) => !names.includes(name)),
        refused: names.filter((name) => !accepted.includes(name) && !(jsonHelpOnly && name === 'json')),
        togetherError: together.stderr,
      };
    }),
  );
  assert.deepEqual(
    checked,
    routes.map((route) => ({ route, status: 0, twice: [], unlisted: [], refused: [], togetherError: '' })),
  );
  assert.deepEqual(fs.readdirSync(cwd), [], 'help writes nothing');
});

test('Mirage describes --profile for the selected command and data action', async (t) => {
  const { run } = await helpFixture(t);
  for (const [command, description] of [
    ['serve', 'Catalogue startup profile.'],
    ['preflight', 'Catalogue startup profile (mirage.profiles). --deployment-profile selects a deployment profile.'],
    ['data', 'Generation profile (generate defaults to deep, scaffold to smoke).'],
    ['data generate', 'Generation profile (default deep).'],
    ['data scaffold', 'Scaffold profile (smoke or dev, default smoke).'],
  ]) {
    const help = await run(['mirage', ...command.split(' '), '--help']);
    assert.equal(help.status, 0, help.stderr);
    assert.equal(/^ {2}--profile NAME {2}(.*)$/m.exec(help.stdout)?.[1], description, command);
  }
});

test('bare paqvilo mirage prints what paqvilo mirage --help prints, with every lifecycle command', async (t) => {
  const { ownProcess: run } = await helpFixture(t);
  const [bare, flag, word] = await Promise.all([run(['mirage']), run(['mirage', '--help']), run(['mirage', 'help'])]);
  assert.equal(flag.status, 0, flag.stderr);
  assert.deepEqual(bare, flag);
  assert.deepEqual(word, flag);
  assert.match(flag.stdout, /^Mirage lifecycle: init, dev, start, status, whoami, stop /m);
  assert.match(flag.stdout, /^Mirage demo: /m);
  assert.match(flag.stdout, /^Mirage setup: /m);
});

test('every public tool has a purpose, one described option per line and its exit status in its help', () => {
  for (const name of Object.keys(MIRAGE_TOOLS)) {
    const help = mirageToolHelp(name);
    assert.match(help, new RegExp(`^Usage: paqvilo mirage ${name} [^\\n]+\\n\\n\\S[^\\n]+\\.\\n\\nOptions:\\n`), name);
    assert.match(help, /^Exit status: \S/m, name);
    for (const line of help.split('\n').filter((item) => item.startsWith('  --')))
      assert.match(line, /^ {2}--[a-z-]+(?: \S+)? {2}\S.*[.)]$/, `${name}: ${line}`);
  }
  assert.match(mirageToolHelp('capture-shell'), /^Usage: paqvilo mirage capture-shell \[options\]$/m);
  assert.match(mirageToolHelp('capture-shell'), /--config FILE {2}.*default: \.\/paqvilo\.config\.yml/);
});

test('the capture commands refuse --preset beside --help as they do in a run', async (t) => {
  const { run } = await helpFixture(t);
  for (const command of ['capture-stylesheets', 'capture-snippet-composition'])
    for (const extra of [['--help'], ['--cdp', 'http://127.0.0.1:1']]) {
      const refused = await run(['mirage', command, '--preset', 'x', ...extra]);
      assert.equal(refused.status, 1, command);
      assert.match(
        refused.stderr,
        new RegExp(`${command} does not apply presets\\. Apply --preset when starting serve`),
      );
    }
});

test('--browser-profile names the browser profile, also beside a startup profile', async (t) => {
  const settings = (options) => browserSettings({ options, configDir: path.resolve('x') }).profile;
  assert.equal(settings({ 'browser-profile': 'Work' }), 'work');
  assert.equal(settings({ profile: 'Work' }), 'work');
  assert.throws(() => settings({ profile: 'a', 'browser-profile': 'b' }), /pass one of them/);

  const portal = await smallPortal(t, {
    catalogue: contosoCatalogue({ port: 0, profiles: { 'team-a': { startPath: '/team/' } } }),
  });
  const resolve = (options) =>
    loadConfig({ config: portal.file('paqvilo.config.yml'), ...options }, {}, { mirageLaunch: true });
  const both = await resolve({ profile: 'team-a', 'browser-profile': 'work' });
  assert.equal(both.browser.profile, 'work');
  assert.equal(both.site.startPath, '/team/');
  assert.equal((await resolve({ profile: 'team-a' })).browser.profile, null);
  // Beside --browser-profile, --profile is a startup profile only: a wrong name is refused, not used for the browser.
  const wrong = await portal.run('mirage', 'dev', '--profile', 'team-b', '--browser-profile', 'work');
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /team-b.*team-a/);
});
