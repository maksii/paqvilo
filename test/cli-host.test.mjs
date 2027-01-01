// @test-kind tooling: the CLI host of the tests (helpers/cli-host.mjs) answers as a process of its own does, for one command line of every family the launcher routes, and keeps nothing of one command for the next
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { hostedCli } from './helpers/cli-host.mjs';
import { boundedCommand, COMMAND_HANG_GUARD_MS } from './helpers/bounded-command.mjs';
import { operationBudget } from './helpers/operation-budget.mjs';
import { contosoCatalogue, smallPortal } from './helpers/small-portal.mjs';
import { MIRAGE_TOOLS } from '../mirage/tool-registry.mjs';

const script = (name) => fileURLToPath(new URL(`../${name}`, import.meta.url));

// One command line per route of the launcher (bin/paqvilo.mjs) and per way a command ends: help it prints itself, a
// refusal, a report, a command line that runs in the launcher's process, one the launcher starts as a program of its
// own, and one that calls process.exit. Each prints the same on every run.
const FAMILIES = [
  [],
  ['--help'],
  ['--help', '--json'],
  ['--version'],
  ['invented-bogus'],
  ['invented-bogus', '--json'],
  ['lense', '--help'],
  ['lense', 'invented-bogus'],
  ['lense', 'list', '--json'],
  ['lense', 'list', '--typo'],
  ['lense', 'agent', 'invented-bogus'],
  ['lense', 'resources', '--site', 'contoso', '--page', '/', '--json'],
  ['analyze', '--help'],
  ['analyze', '--source', 'portal', '--json'],
  ['analyze', '--invented-bogus'],
  ['doctor', '--help'],
  ['doctor'],
  ['init', '--help'],
  ['init', '--invented-bogus', '--json'],
  ['setup', '--help'],
  ['lense', 'setup', '--invented-bogus'],
  ['mirage'],
  ['mirage', '--help'],
  ['mirage', 'invented-bogus'],
  ['mirage', 'status', '--json'],
  ['mirage', 'start', '--invented-bogus'],
  ['mirage', 'inspect', '--site', 'contoso', '--json'],
  ['lense', 'mirage', 'inspect', '--site', 'contoso'],
  ['mirage', 'inspect', '--invented-bogus'],
  ['mirage', 'preflight', '--site', 'contoso', '--summary', '--json'],
  ['mirage', 'preflight', '--invented-bogus', '--json'],
  ['mirage', 'render', '--rows', '1', '--help'],
  ['mirage', 'data', 'invented-bogus', '--help'],
  ['mirage', 'liquid-inventory', '--portal', 'portal'],
  ['mirage', 'liquid-inventory', '--portal', 'portal', '--summary', '--json'],
  ['mirage', 'liquid-inventory', '--help'],
  ['mirage', 'liquid-inventory', '--help', '--json'],
  ['mirage', 'liquid-inventory', '--invented-bogus', '--json'],
  ['mirage', 'render-sweep', '--limit', 'nope'],
  ['mirage', 'demo', '--help'],
  ['mirage', 'demo', '--scaffold', '--dir', '', '--dir', './dup'],
  ['dataverse', '--help'],
  ['dataverse', 'plan', '--invented-bogus', '--json'],
  ['dataverse', 'plan', '--json'],
];

test(
  'a command line run in the CLI host prints and ends as a process of its own does',
  { timeout: operationBudget(FAMILIES.length * 2, COMMAND_HANG_GUARD_MS) },
  async (t) => {
    const portal = smallPortal(t, { catalogue: contosoCatalogue({ port: 0 }) });
    // None of them writes what another reads: the processes run beside each other, the host one command at a time.
    const own = await Promise.all(FAMILIES.map((argv) => portal.run(...argv)));
    for (const [index, argv] of FAMILIES.entries()) {
      const label = `paqvilo ${argv.join(' ')}`;
      assert.equal(typeof own[index].status, 'number', label);
      assert.deepEqual(await portal.hosted(...argv), own[index], label);
    }
  },
);

test('a program of the toolkit named as the entry runs as node runs it', async (t) => {
  const portal = smallPortal(t);
  const programs = [
    ['mirage/liquid-inventory.mjs', '--portal', 'portal', '--summary'],
    ['mirage/render-sweep.mjs', '--limit', '0'],
    ['lense/cli.mjs', 'list', '--json'],
    ['scripts/config-schemas.mjs', '--help'],
    ['scripts/config-schemas.mjs', '--no-such-option'],
    // Every tool of Mirage, started as its own program, at the option it does not know.
    ...Object.keys(MIRAGE_TOOLS).map((name) => [`mirage/${name}.mjs`, '--bogus']),
  ];
  const own = await Promise.all(
    programs.map(([entry, ...argv]) =>
      boundedCommand(t, process.execPath, [script(entry), ...argv], { cwd: portal.directory, env: portal.env }),
    ),
  );
  for (const [index, [entry, ...argv]] of programs.entries()) {
    const { status, stdout, stderr } = own[index];
    assert.deepEqual(
      await hostedCli(argv, { entry: script(entry), cwd: portal.directory, env: portal.env, signal: t.signal }),
      { status, stdout, stderr },
      `${entry} ${argv.join(' ')}`,
    );
  }
});

test('a command has its own working directory, environment, arguments and exit code', async (t) => {
  const [first, second] = [smallPortal(t), smallPortal(t)];
  second.write('portal/website.yml', 'adx_name: Fabrikam\nadx_websiteid: 22222222-2222-4222-8222-222222222222\n');
  const refused = await first.hosted('lense', 'list', '--typo');
  assert.equal(refused.status, 1);
  // The failure before it, in another folder, is not the status of this command.
  const listed = await second.hosted('lense', 'list', '--json');
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(await second.run('lense', 'list', '--json'), listed);
  const inspect = ['mirage', 'inspect', '--source', 'portal', '--json'];
  const reports = [];
  for (const portal of [first, second, first]) {
    reports.push(await portal.hosted(...inspect));
    assert.deepEqual(reports.at(-1), await portal.run(...inspect));
  }
  assert.notEqual(reports[1].stdout, reports[0].stdout, 'each portal has its own report');

  // A setting of one command is not a setting of the next: each has the environment it was given.
  const selected = { ...first.env, PAQVILO_SITE: 'invented-missing' };
  const own = await boundedCommand(t, process.execPath, [first.cli, 'lense', 'list', '--json'], {
    cwd: first.directory,
    env: selected,
  });
  const hosted = await hostedCli(['lense', 'list', '--json'], {
    cwd: first.directory,
    env: selected,
    signal: t.signal,
  });
  const plain = await first.hosted('lense', 'list', '--json');
  assert.deepEqual(hosted, { status: own.status, stdout: own.stdout, stderr: own.stderr });
  assert.deepEqual(plain, await first.run('lense', 'list', '--json'));
  assert.notEqual(hosted.stdout, plain.stdout, 'the setting changes the report of the command that has it');
});

test('a source changed between two commands is read again, and a console wrapper of one command is gone', async (t) => {
  const portal = smallPortal(t, { catalogue: contosoCatalogue({ port: 0 }) });
  const both = async (...argv) => {
    const hosted = await portal.hosted(...argv);
    assert.deepEqual(hosted, await portal.run(...argv), argv.join(' '));
    return hosted;
  };
  // --json wraps console.log of the command line; the text report after it is printed as it is.
  const json = await both('lense', 'list', '--json');
  const text = await both('lense', 'list');
  assert.doesNotMatch(text.stdout, /schemaVersion/);
  portal.write('paqvilo.config.yml', {
    sites: {
      ...contosoCatalogue({ port: 0 }).sites,
      fabrikam: { source: 'portal', environments: { local: 'http://127.0.0.1:8787' }, mirage: { port: 0 } },
    },
  });
  const changed = await both('lense', 'list', '--json');
  assert.notEqual(changed.stdout, json.stdout);
  assert.match(changed.stdout, /fabrikam/);
  portal.write('portal/web-pages/home/Home.webpage.yml', 'adx_name: [unclosed\n');
  await both('analyze', '--source', 'portal', '--json');
  await both('mirage', 'inspect', '--source', 'portal', '--json');
});

test('a module of the project that changed between two commands is loaded again', async (t) => {
  const portal = smallPortal(t);
  const program = { entry: script('test/helpers/cli-host-programs.mjs'), cwd: portal.directory, env: portal.env };
  const loads = () => hostedCli(['loads', portal.file('pack.mjs')], { ...program, signal: t.signal });
  portal.write('pack.mjs', "export default 'first';\n");
  assert.deepEqual(await loads(), { status: 0, stdout: 'first\n', stderr: '' });
  portal.write('pack.mjs', "export default 'second';\n");
  assert.deepEqual(await loads(), { status: 0, stdout: 'second\n', stderr: '' });
});

test('a command that starts a child on the console is refused, and the next command runs', async (t) => {
  const portal = smallPortal(t);
  const program = { entry: script('test/helpers/cli-host-programs.mjs'), cwd: portal.directory, env: portal.env };
  await assert.rejects(
    hostedCli(['console-child'], { ...program, signal: t.signal }),
    /The child process node\S* would write to the console of the test's CLI host.*Run this command line as a process of its own/,
  );
  assert.deepEqual(await portal.hosted('--version'), await portal.run('--version'));
});

test('a command that outlives its test ends with it, and the next command runs', async (t) => {
  const portal = smallPortal(t);
  const ended = new AbortController();
  const reason = new Error('the test ended');
  const waiting = hostedCli(['waits'], {
    entry: script('test/helpers/cli-host-programs.mjs'),
    cwd: portal.directory,
    env: portal.env,
    signal: ended.signal,
  });
  // Started or not yet: the command ends where its test does.
  await new Promise((resolve) => setImmediate(resolve));
  ended.abort(reason);
  await assert.rejects(waiting, reason);
  assert.deepEqual(await portal.hosted('--version'), await portal.run('--version'));
});
