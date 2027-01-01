// @test-kind contract: an error names the option, file or name it is about, the valid choices and what to do next
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { askWindowsRefusal } from '../mirage/lib/loopback-port.mjs';
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { unknownNameError } from '../lense/cli-contract.mjs';
import { workspace } from './helpers/mirage-in-process.mjs';
import { contosoCatalogue, smallPortal } from './helpers/small-portal.mjs';

// These commands are refused, and the tests read the refusal: they run in the CLI host of this file (`hosted`,
// helpers/cli-host.mjs). test/cli-host.test.mjs holds the host to a process of its own for every family of commands.
const twoProfiles = contosoCatalogue({
  profiles: { 'team-a': { preset: 'empty-local' }, 'team-b': { preset: 'open-sandbox' } },
});
const refused = (result, message) => {
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, message);
};

test('an unknown startup profile lists the profiles of the site', async (t) => {
  const { hosted: run } = smallPortal(t, { catalogue: twoProfiles });
  const target = ['--site', 'contoso', '--port', '0', '--profile'];
  const [serve, start] = await Promise.all([
    run('mirage', 'serve', ...target, 'team'),
    run('mirage', 'start', ...target, 'typo'),
  ]);
  assert.equal(serve.stdout, '');
  refused(
    serve,
    /Unknown Mirage startup profile "team"\. Close matches: team-a, team-b\. Available startup profiles: /,
  );
  refused(start, /Unknown Mirage startup profile "typo"\. Available startup profiles: team-a, team-b\./);
});

test('an unknown portal lists the portals of the project in every command that selects one', async (t) => {
  const { hosted: run, write, file } = smallPortal(t);
  write('project.yml', {
    version: 2,
    defaultPortal: 'main',
    portals: [
      { id: 'main', path: './portal' },
      { id: 'other', path: './portal' },
    ],
  });
  const target = ['--project', 'project.yml', '--portal', 'typo'];
  const results = await Promise.all([
    run('mirage', 'inspect', ...target),
    run('mirage', 'serve', ...target, '--port', '0'),
    run('mirage', 'start', ...target, '--port', '0'),
    run('mirage', 'bootstrap-report', ...target),
    run('mirage', 'data', 'scaffold', ...target, '--state', 'state.json'),
    run('mirage', 'render-sweep', ...target, '--out', 'sweep'),
  ]);
  for (const result of results) {
    assert.notEqual(result.status, 0);
    assert.ok(
      result.stderr.includes(
        `Portal 'typo' is not configured in ${file('project.yml')}. Available portals: main, other.`,
      ),
      result.stderr,
    );
  }
});

test('a mistyped command, action or option of every command family names the closest one', async (t) => {
  const { hosted: run } = smallPortal(t);
  const cases = [
    [['lnse', 'list'], 'Closest command: lense.', 'lense'],
    [['lense', 'lst'], 'Closest command: list.', 'list'],
    [['mirage', 'inspct'], 'Closest command: inspect.', 'inspect'],
    [['dataverse', 'pln'], 'Closest command: plan.', 'plan'],
    [['mirage', 'trace', 'lst'], 'Closest action: list.', 'list'],
    [['mirage', 'trace', 'lst', '--help'], 'Closest action: list.', 'list'],
    [['mirage', 'data', 'scafold'], 'Closest action: scaffold.', 'scaffold'],
    [['mirage', 'baseline-suite', 'captre'], 'Closest action: capture.'],
    [['lense', 'agent', 'stp'], 'Closest action: stop.', 'stop'],
    [['lense', 'mirage', 'strt'], 'Closest action: start.', 'start'],
    [['lense', 'model-driven', 'inspct'], 'Closest action: inspect.', 'inspect'],
    [['lense', 'list', '--confg', 'x'], 'Closest option: --config.', '--config'],
    [['mirage', 'inspect', '--confg', 'x'], 'Closest option: --config.', '--config'],
    [['mirage', 'status', '--confg', 'x'], 'Closest option: --config.', '--config'],
    [['mirage', 'bootstrap-report', '--confg', 'x'], 'Closest option: --config.', '--config'],
    [['dataverse', 'plan', '--manfest', 'x'], 'Closest option: --manifest.', '--manifest'],
    [['init', '--nme', 'x'], 'Closest option: --name.', '--name'],
    [['setup', '--confg', 'x'], 'Closest option: --config.'],
    [['doctor', '--setup', '--confg', 'x'], 'Closest option: --config.', '--config'],
    [['analyze', '--confg', 'x'], 'Closest option: --config.', '--config'],
    [['mirage', 'demo', '--headles'], 'Closest option: --headless.'],
  ];
  await Promise.all(
    cases.map(async ([args, hint, suggestion]) => {
      const text = await run(...args);
      assert.equal(text.status, 1, args.join(' '));
      // agent prints JSON always.
      assert.ok((text.stderr + text.stdout).includes(hint), `${args.join(' ')}: ${text.stderr}${text.stdout}`);
      if (!suggestion) return;
      const { error } = JSON.parse((await run(...args, '--json')).stdout);
      assert.equal(error.suggestion, suggestion, args.join(' '));
      assert.ok(error.message.includes(hint), args.join(' '));
    }),
  );
});

test('the suggested option is one the command accepts', async (t) => {
  const { hosted: run } = smallPortal(t);
  const [use, doctor] = await Promise.all([run('lense', 'use', '--al'), run('lense', 'doctor', '--al')]);
  assert.doesNotMatch(use.stderr, /Closest option/);
  assert.match(doctor.stderr, /Unknown option '--al'\. Closest option: --all\. Run with --help/);
});

test('a name is suggested only when it is at most two edits and half of the word away', () => {
  const closestName = (name, names) => unknownNameError('Unknown.', { kind: 'command', name, names }).suggestion;
  assert.equal(closestName('strat', ['stop', 'start']), 'start');
  assert.equal(closestName('foo', ['dir', 'env']), undefined);
  assert.equal(closestName('nothing-like-it', ['list']), undefined);
  assert.equal(closestName('x'.repeat(5000), ['list']), undefined);
});

test('a refused catalogue or project setting and broken YAML name the file', async (t) => {
  const { hosted: run, write, file } = smallPortal(t);
  const site = (mirage) => ({ sites: { contoso: { ...contosoCatalogue().sites.contoso, mirage } } });
  write('type.yml', site({ port: 'abc' }));
  write('nested/broken.yml', 'sites:\n  contoso: [\n');
  write('version.yml', { version: 3, portals: [] });
  const [mirage, lense, broken, version] = await Promise.all([
    run('mirage', 'inspect', '--config', 'type.yml'),
    run('lense', 'list', '--config', 'type.yml'),
    run('lense', 'list', '--config', 'nested/broken.yml'),
    run('mirage', 'inspect', '--project', 'version.yml'),
  ]);
  refused(mirage, /^type\.yml: sites\.contoso\.mirage\.port must be an integer/);
  refused(lense, /^paqvilo: type\.yml: sites\.contoso\.mirage\.port must be an integer/);
  refused(broken, /nested[\\/]broken\.yml is not valid YAML \(\w+ at line 3, column 1\)\. Fix the file\./);
  assert.ok(
    version.stderr.startsWith(`Project file ${file('version.yml')}: Project configuration version must be 1 or 2`),
  );

  // The personal file is named when it holds the refused value, not the valid catalogue it is merged with.
  write('paqvilo.config.local.yml', site({ port: 'abc' }));
  refused(
    await run('mirage', 'inspect', '--site', 'contoso'),
    /^paqvilo\.config\.local\.yml: sites\.contoso\.mirage\.port must be an integer/,
  );
});

test('a data command names the state file it cannot read, never quoting it', async (t) => {
  const { hosted: run, write, file } = smallPortal(t);
  write('bad.json', '{"tables": {invented-secret');
  const result = await run('mirage', 'data', 'scaffold', '--site', 'contoso', '--state', 'bad.json');
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes(`The local state file ${file('bad.json')} cannot be read: `), result.stderr);
  assert.match(result.stderr, /line 1 column \d+\).*pass --state <other file>/);
  assert.doesNotMatch(result.stderr, /invented-secret/);
  assert.equal(fs.readFileSync(file('bad.json'), 'utf8'), '{"tables": {invented-secret');
});

test('a port in use names the port, --port 0 and whoami', async (t) => {
  const { hosted: run } = smallPortal(t);
  const holder = net.createServer().listen(0, '127.0.0.1');
  ownedFixture(t).add(() => new Promise((resolve) => holder.close(resolve)));
  await once(holder, 'listening');
  const { port } = holder.address();
  const target = ['--site', 'contoso', '--port', String(port)];
  const [serve, start] = await Promise.all([run('mirage', 'serve', ...target), run('mirage', 'start', ...target)]);
  for (const { status, stderr } of [serve, start]) {
    assert.equal(status, 1);
    assert.match(stderr, new RegExp(String.raw`Port ${port} is already in use.* Pass --port 0 \(any free port\)`));
    assert.ok(stderr.includes(`paqvilo mirage whoami --url http://127.0.0.1:${port} `), stderr);
    assert.doesNotMatch(stderr, /EADDRINUSE/);
  }
});

test('a port that Windows refuses names its causes, not a Mirage session to stop', async (t) => {
  const work = await workspace(t);
  work.host.portAvailable = async () => false;
  work.host.portRefusal = (port) => askWindowsRefusal(port, { platform: 'win32', codeOf: async () => 'EACCES' });
  const config = path.join(work.directory, 'paqvilo.config.yml');
  await work.writeCatalogue(config);
  const { status, stderr } = await work.run(['mirage', 'start', '--config', config, '--port', '50450']);
  assert.equal(status, 1);
  assert.match(
    stderr,
    /^paqvilo: Windows refuses port 50450 .*another program holds it exclusively.* Pass --port 0 \(any free port\) or another --port\.$/m,
  );
  assert.doesNotMatch(stderr, /another process|stop that session/);
  assert.deepEqual(work.host.launches, []);
});

test(
  'a source folder without read permission names --source',
  {
    skip:
      process.platform === 'win32' || process.getuid?.() === 0 ? 'needs POSIX permissions and a normal user' : false,
  },
  async (t) => {
    const { run, write, file } = smallPortal(t);
    write('locked/website.yml', 'adx_name: Contoso\n');
    fs.mkdirSync(file('locked/web-pages'));
    fs.chmodSync(file('locked'), 0o000);
    ownedFixture(t).add(() => fs.chmodSync(file('locked'), 0o755));
    for (const command of ['serve', 'inspect']) {
      const result = await run(
        'mirage',
        command,
        '--source',
        'locked',
        ...(command === 'serve' ? ['--port', '0'] : []),
      );
      refused(result, /--source locked cannot be accessed \(permission denied\); check its permissions\./);
      assert.doesNotMatch(result.stderr, /scandir/);
    }
  },
);

test('invalid JSON given to dataverse names the option, file and position, never the content', async (t) => {
  const { hosted: run, write, file } = smallPortal(t);
  write('manifest.json', '{\n  "invented-private": x\n}');
  write('cut.json', '{\n"a":');
  const [text, json] = await Promise.all([
    run('dataverse', 'plan', '--manifest', 'manifest.json'),
    run('dataverse', 'plan', '--manifest', 'cut.json', '--json'),
  ]);
  refused(text, /^paqvilo dataverse: --manifest /);
  assert.ok(
    text.stderr.includes(`${file('manifest.json')} is not valid JSON (line 2, column 23). Fix the file.`),
    text.stderr,
  );
  assert.doesNotMatch(text.stderr, /invented-private/);
  assert.ok(
    JSON.parse(json.stdout).error.message.includes(
      `${file('cut.json')} is not valid JSON (unexpected end of input at line 2, column 5)`,
    ),
    json.stdout,
  );
});

test('a plain value of a Secret environment variable is refused with the file or layer that holds it', async (t) => {
  const { hosted: run, write, file } = smallPortal(t);
  const definition = 'environmentvariabledefinitions/x_secret/environmentvariabledefinition.xml';
  for (const [solution, value] of [
    ['literal', '<defaultvalue>invented-plain-value</defaultvalue>'],
    ['empty', ''],
  ]) {
    write(
      `${solution}/Other/Solution.xml`,
      '<ImportExportXml><SolutionManifest><UniqueName>Contoso</UniqueName><Version>1.0.0.0</Version><Managed>0</Managed><Publisher><UniqueName>Contoso</UniqueName><CustomizationPrefix>x</CustomizationPrefix></Publisher></SolutionManifest></ImportExportXml>',
    );
    write(
      `${solution}/${definition}`,
      `<environmentvariabledefinition schemaname="x_secret"><displayname default="Secret"/><type>100000005</type>${value}</environmentvariabledefinition>`,
    );
  }
  const environmentVariables = { X_Secret: 'invented-plain-value' };
  write('profile.yml', contosoCatalogue({ profiles: { 'team-a': { environmentVariables } } }));
  write('project.yml', {
    version: 2,
    runtime: { kind: 'dataverse-api' },
    solutions: [{ id: 'contoso', path: './empty' }],
    environmentVariables,
  });
  let states = 0;
  const serve = (...args) => run('mirage', 'serve', ...args, '--port', '0', '--state', `state-${++states}.json`);
  const results = await Promise.all([
    serve('--site', 'contoso', '--solution-root', 'literal'),
    serve('--config', 'profile.yml', '--site', 'contoso', '--solution-root', 'empty', '--profile', 'team-a'),
    serve('--project', 'project.yml'),
  ]);
  const holders = [
    `the Solution file ${file(`literal/${definition}`)} (default value)`,
    "startup profile 'team-a'",
    'environmentVariables of the project file',
  ];
  results.forEach((result, index) => {
    assert.equal(result.status, 1);
    assert.ok(
      result.stderr.includes(
        `Secret environment variable x_secret requires a Key Vault secret reference; ${holders[index]} holds a plain value. Replace it`,
      ),
      result.stderr,
    );
    assert.doesNotMatch(result.stderr, /invented-plain-value/);
  });
});

const output = (result) => result.stderr + result.stdout;
/** The command fails and its message, as printed or in its JSON error, holds every part. */
const names = (result, ...parts) => {
  assert.notEqual(result.status, 0, output(result));
  const text = result.stdout.startsWith('{') ? JSON.parse(result.stdout).error.message : output(result);
  for (const part of parts) assert.ok(text.includes(part), `${part}: ${text}`);
  return text;
};

test('an unknown site lists the sites in static analysis, shell capture and project catalogues', async (t) => {
  const { hosted: run, write, file } = smallPortal(t);
  write('inherit.yml', {
    version: 2,
    catalogue: './paqvilo.config.yml',
    site: 'nope',
    runtime: { kind: 'dataverse-api' },
    solutions: [],
  });
  write('organization.yml', {
    ...contosoCatalogue(),
    organizations: { local: { portals: ['nope'] } },
  });
  const catalogue = ['--config', 'paqvilo.config.yml', '--site', 'nope'];
  const [analyze, lense, shell, analyzed, inspected, organization] = await Promise.all([
    run('analyze', ...catalogue),
    run('lense', 'analyze', ...catalogue, '--json'),
    run('mirage', 'capture-shell', ...catalogue),
    run('analyze', '--project', 'inherit.yml'),
    run('mirage', 'inspect', '--project', 'inherit.yml'),
    run('lense', 'list', '--config', 'organization.yml'),
  ]);
  for (const result of [analyze, lense, shell]) names(result, 'Unknown site "nope". Known sites: contoso. Run "');
  assert.equal(JSON.parse(lense.stdout).error.code, 'invalid_argument');
  for (const result of [analyzed, inspected])
    names(result, 'nope', `in project catalogue ${file('paqvilo.config.yml')}. Available sites: contoso.`);
  names(organization, 'names unknown site nope. Available sites: contoso.');
});

test('a broken personal project file is named once', async (t) => {
  const { hosted: run, write, file } = smallPortal(t);
  write('api.yml', { version: 2, runtime: { kind: 'dataverse-api' }, solutions: [] });
  write('api.local.json', 'port: 8799\n');
  const result = await run('mirage', 'inspect', '--project', 'api.yml');
  const text = names(result, `Project file ${file('api.local.json')} is not valid JSON (line 1, column 1).`);
  assert.equal(text.split('Project file').length, 2, text);
});

test('a session discovery file that cannot be used names --session, the file and how to list sessions', async (t) => {
  const { hosted: run, write, file } = smallPortal(t);
  write('broken.json', '{"token": invented-secret');
  write('other.json', { schemaVersion: 1 });
  const status = (session) => run('lense', 'agent', 'status', '--session', session, '--json');
  const [missing, broken, other] = await Promise.all(['missing.json', 'broken.json', 'other.json'].map(status));
  names(missing, `--session file not found: ${file('missing.json')}`, 'lense agent sessions');
  assert.equal(JSON.parse(missing.stdout).error.code, 'session_not_found');
  const text = names(broken, `--session ${file('broken.json')}`, 'lense agent sessions');
  assert.doesNotMatch(text, /invented-secret/);
  names(other, `--session ${file('other.json')}`);
});

test('a missing input file names its option and path in analyze, model-driven and data commands', async (t) => {
  const { hosted: run, write, file } = smallPortal(t);
  write('project.yml', { version: 2, portals: [{ id: 'main', path: './portal' }], solutions: [] });
  write('unreadable.yml', 'version: [');
  const target = ['lense', 'model-driven', 'inspect', '--url', 'https://contoso.example.test'];
  const cases = [
    [['lense', 'model-driven', 'inspect', '--project', 'no.yml', '--json'], '--project', 'no.yml'],
    [['lense', 'model-driven', 'dev', '--project', 'no.yml'], '--project', 'no.yml'],
    [['analyze', '--project', 'no.yml', '--json'], '--project', 'no.yml'],
    [[...target, '--project', 'project.yml', '--resource-map', 'no.json', '--json'], '--resource-map', 'no.json'],
    [
      ['mirage', 'data', 'generate', '--pack', 'x', '--state', 's.json', '--pack-module', 'no.mjs'],
      '--pack-module',
      'no.mjs',
    ],
  ];
  await Promise.all(
    cases.map(async ([args, option, name]) => {
      const result = await run(...args);
      const text = names(result, `${option} `, `not found: ${file(name)}. Pass an existing `);
      assert.doesNotMatch(text, /ENOENT/);
    }),
  );
  const [folder, unreadable] = await Promise.all([
    run('lense', 'model-driven', 'inspect', '--project', 'portal'),
    run('analyze', '--project', 'unreadable.yml'),
  ]);
  names(folder, `--project must name a file, but ${file('portal')} is a directory.`);
  names(unreadable, 'Project metadata could not be read', file('unreadable.yml'));
});
