// @test-kind contract: every JSON result, failure and help screen of the command line has the same envelope (docs/cli.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { helpText, inspectionErrors, reportResult } from '../lense/cli-contract.mjs';
import { MIRAGE_ACTION_OPTIONS } from '../lense/cli-options.mjs';
import { MIRAGE_COMMAND_OPTIONS } from '../mirage/cli-options.mjs';
import { contosoCatalogue, smallPortal } from './helpers/small-portal.mjs';

/** The JSON document of a finished command, whose `ok` must say what its exit status says. */
function documentOf(result, label, status = 0) {
  assert.equal(result.status, status, `${label}: ${result.stdout}${result.stderr}`);
  const document = JSON.parse(result.stdout);
  assert.equal(document.schemaVersion, 1, label);
  assert.equal(document.ok, status === 0, label);
  return document;
}

// Where a test reads what a command prints, the command runs in the CLI host of this file (`hosted`,
// helpers/cli-host.mjs). The version, the readiness check and the two runs that must print the same report are
// processes of their own, and test/cli-host.test.mjs holds the host to a process for every family of commands.
const TARGET = ['--config', 'paqvilo.config.yml', '--site', 'contoso'];
const BROKEN_SETTING = 'portal/broken.sitesetting.yml';

test('the envelope comes first and leaves the fields of the command where they are', () => {
  assert.deepEqual(Object.entries(reportResult({ pages: 2, errors: [] })), [
    ['schemaVersion', 1],
    ['ok', true],
    ['pages', 2],
    ['errors', []],
  ]);
  assert.equal(reportResult({ passed: false }, false).ok, false);
  assert.equal(helpText('Usage: x', undefined), 'Usage: x');
  assert.deepEqual(JSON.parse(helpText('Usage: x', true)), {
    schemaVersion: 1,
    command: 'help',
    ok: true,
    usage: 'Usage: x',
  });
  assert.deepEqual(
    inspectionErrors([{ code: 'invalid-yaml', reason: 'Broken' }, { code: 'other' }, { code: 'invalid-xml' }, null]),
    [
      { code: 'invalid-yaml', reason: 'Broken', message: 'Broken' },
      { code: 'invalid-xml', message: 'Source inspection reported invalid-xml' },
    ],
  );
});

test('every report command prints schemaVersion and ok with --json', async (t) => {
  const { hosted: run, write, file } = smallPortal(t);
  write('catalogue.json', {
    schemaVersion: 1,
    datasetId: 'contoso',
    version: 'v1',
    clock: '2026-01-01T00:00:00Z',
    tables: [],
    records: [],
    associations: [],
    queries: [],
  });
  const commands = [
    ['mirage', 'inspect', ...TARGET, '--json'],
    ['mirage', 'bootstrap-report', ...TARGET, '--json', '--output', 'bootstrap.json'],
    ['mirage', 'liquid-inventory', ...TARGET, '--json', '--out', 'liquid.json'],
    ['mirage', 'webapi-inventory', ...TARGET, '--json'],
    ['mirage', 'query-inventory', '--portal', 'portal', '--json'],
    ['mirage', 'data', 'scaffold', ...TARGET, '--state', 'state.json', '--json'],
    ['mirage', 'portal-matrix', '--config', 'paqvilo.config.yml', '--only', 'import', '--out', 'matrix', '--json'],
    ['mirage', 'render', ...TARGET, '--path', '/', '--output', 'page.html'],
    ['mirage', 'status', ...TARGET, '--json'],
    ['lense', 'list', '--config', 'paqvilo.config.yml', '--json'],
    ['analyze', '--source', 'portal', '--json'],
    ['dataverse', 'data-plan', '--catalogue', 'catalogue.json', '--json'],
  ];
  const results = await Promise.all(commands.map((args) => run(...args)));
  const documents = results.map((result, index) => documentOf(result, commands[index].join(' '), result.status));
  for (const [index, document] of documents.entries())
    assert.equal(document.error, undefined, `${commands[index].join(' ')} reported`);
  assert.deepEqual(JSON.parse(fs.readFileSync(file('bootstrap.json'), 'utf8')), documents[1]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file('liquid.json'), 'utf8')), documents[2]);
});

test('a report that fails its command says ok false and keeps its fields', async (t) => {
  const { hosted, run, write } = smallPortal(t);
  write('scenario.json', { id: 'contoso', requires: ['x-unknown-capability'] });
  const [missing, preflight, setup] = await Promise.all([
    hosted('mirage', 'render', ...TARGET, '--path', '/x-missing', '--output', 'missing.html'),
    hosted('mirage', 'preflight', ...TARGET, '--scenario', 'scenario.json', '--json'),
    // The readiness check is a process the command starts: it runs as on a user's terminal.
    run('doctor', '--setup', '--json'),
  ]);
  assert.equal(documentOf(missing, 'render of a missing page', 1).status, 404);
  assert.ok(documentOf(preflight, 'preflight', 1).summary.blocking > 0);
  // Whether this machine is ready does not matter here: `ok`, `ready` and the exit status agree.
  const ready = documentOf(setup, 'doctor --setup', setup.status);
  assert.equal(ready.ready, ready.ok);
});

test('failures of every family have schemaVersion, ok false and an error code', async (t) => {
  const { hosted: run } = smallPortal(t);
  const commands = [
    ['mirage', 'inspect', '--config', 'absent.yml', '--json'],
    ['mirage', 'webapi-inventory', '--portal', 'absent', '--json'],
    ['lense', 'list', '--config', 'absent.yml', '--json'],
    ['dataverse', 'data-query', '--json'],
    ['init', '--bogus', '--json'],
    ['setup', '--port', 'x', '--json'],
    ['doctor', '--json'],
    ['analyze', '--bogus', '--json'],
    ['bogus', '--json'],
  ];
  const results = await Promise.all(commands.map((args) => run(...args)));
  for (const [index, result] of results.entries()) {
    const { error } = documentOf(result, commands[index].join(' '), 1);
    assert.equal(typeof error.code, 'string', commands[index].join(' '));
    assert.equal(typeof error.message, 'string', commands[index].join(' '));
  }
});

test('help beside --json is the same text in one JSON document, also for the root and the group overviews', async (t) => {
  const { hosted: run } = smallPortal(t);
  const commands = [[], ['lense'], ['mirage'], ['dataverse'], ['analyze'], ['init'], ['setup'], ['doctor']];
  const results = await Promise.all(
    commands.flatMap((words) => [run(...words, '--help'), run(...words, '--help', '--json')]),
  );
  for (const [index, words] of commands.entries()) {
    const label = `paqvilo ${words.join(' ')} --help`;
    const [text, json] = results.slice(index * 2, index * 2 + 2);
    const document = documentOf(json, label);
    assert.equal(document.command, 'help', label);
    assert.equal(document.usage.trim(), text.stdout.trim(), label);
    assert.equal(json.stderr, '', label);
  }
});

test('lense, mirage and dataverse print the toolkit version', async (t) => {
  const { run } = smallPortal(t);
  const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const commands = [[], ['lense'], ['mirage'], ['dataverse']].flatMap((words) => [
    [...words, '--version'],
    [...words, '-v'],
  ]);
  for (const result of await Promise.all(commands.map((args) => run(...args))))
    assert.deepEqual(result, { status: 0, stdout: `${version}\n`, stderr: '' });
});

test('two runs over the same sources print the same report; --timings adds when it ran and how long it took', async (t) => {
  // Port 0 is always available: doctor then reports no probe of the default port, which another program of this
  // machine (or the probe of a doctor run beside this one) may hold during one of the two runs.
  const { run } = smallPortal(t, { catalogue: contosoCatalogue({ port: 0 }) });
  const report = ['mirage', 'bootstrap-report', ...TARGET];
  const doctor = ['lense', 'doctor', ...TARGET];
  for (const command of [report, doctor]) {
    const [first, second] = [await run(...command, '--json'), await run(...command, '--json')];
    assert.notEqual(first.stdout, '', first.stderr);
    assert.equal(second.stdout, first.stdout, command.join(' '));
    assert.doesNotMatch(first.stdout, /"(?:generatedAt|timings|elapsedMs)"/);
  }
  const [timed, text, timedText, timedDoctor, doctorText] = await Promise.all([
    run(...report, '--timings', '--json'),
    run(...report),
    run(...report, '--timings'),
    run(...doctor, '--timings', '--json'),
    run(...doctor),
  ]);
  const { generatedAt, summary } = documentOf(timed, 'bootstrap-report --timings');
  assert.ok(Number.isFinite(Date.parse(generatedAt)));
  assert.equal(typeof summary.timings.modelMs, 'number');
  assert.doesNotMatch(text.stdout, /^Timings:/m);
  assert.match(timedText.stdout, /^Timings: .*\bportal \d+ ms/m);
  assert.equal(typeof JSON.parse(timedDoctor.stdout).reports[0].elapsedMs, 'number');
  assert.doesNotMatch(doctorText.stdout, /\d ms\)/);
});

const INSPECT_FORMS = [
  ['mirage', 'inspect'],
  ['lense', 'mirage', 'inspect'],
];
const listed = (help) => [...help.matchAll(/^ {2}--([a-z-]+)/gm)].map(([, name]) => name).sort();

test('both inspect commands list and accept the same options', async (t) => {
  assert.deepEqual([...MIRAGE_ACTION_OPTIONS.inspect].sort(), [...MIRAGE_COMMAND_OPTIONS.inspect].sort());
  const { hosted: run } = smallPortal(t);
  const [direct, lense] = await Promise.all(INSPECT_FORMS.map((form) => run(...form, '--help')));
  const options = listed(direct.stdout).filter((name) => name !== 'help');
  assert.deepEqual(
    listed(lense.stdout).filter((name) => name !== 'help'),
    options,
  );
  for (const name of [
    'preset',
    'preset-mode',
    'deployment-profile',
    'apply-configuration',
    'solution-order',
    'data-model',
    'authorization-model',
    'bootstrap-version',
  ])
    assert.ok(options.includes(name), name);
});

test('both inspect commands print one report and apply the options of the invocation', async (t) => {
  const { hosted: run, write } = smallPortal(t, { catalogue: contosoCatalogue({ preset: 'open-sandbox' }) });
  const both = (...args) => Promise.all(INSPECT_FORMS.map((form) => run(...form, ...TARGET, ...args, '--json')));
  const named = ['--preset', 'empty-local', '--preset-mode', 'always'];
  const [plain, preset, model] = await Promise.all([both(), both(...named), both('--data-model', 'enhanced')]);
  for (const [direct, lense] of [plain, preset, model]) {
    const expected = documentOf(direct, 'mirage inspect');
    const actual = documentOf(lense, 'lense mirage inspect');
    assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort());
    for (const key of ['command', 'action', 'offline', 'errors', 'writesFiles', 'startupPreset', 'dataModel', 'pages'])
      assert.deepEqual(actual[key], expected[key], key);
    assert.equal(actual.command, 'mirage');
    assert.equal(actual.action, 'inspect');
    assert.deepEqual(actual.errors, []);
  }
  // The preset of the catalogue is still reported as the catalogue's, not as one given on the command line.
  assert.equal(JSON.parse(plain[1].stdout).startupPreset.from, JSON.parse(plain[0].stdout).startupPreset.from);
  assert.notEqual(JSON.parse(plain[1].stdout).startupPreset.from, 'cli');
  assert.deepEqual(JSON.parse(preset[1].stdout).startupPreset, { name: 'empty-local', mode: 'always', from: 'cli' });
  assert.equal(JSON.parse(model[1].stdout).dataModel, 'enhanced');

  write(BROKEN_SETTING, 'adx_name: [unterminated\n');
  write('project.yml', { version: 2, defaultPortal: 'main', portals: [{ id: 'main', path: './portal' }] });
  const broken = await Promise.all([
    both(),
    Promise.all(INSPECT_FORMS.map((form) => run(...form, '--project', 'project.yml', '--json'))),
  ]);
  for (const [direct, lense] of broken) {
    const expected = documentOf(direct, 'mirage inspect of a broken source', 1);
    const actual = documentOf(lense, 'lense mirage inspect of a broken source', 1);
    assert.ok(expected.errors.some((item) => item.code === 'invalid-yaml' && typeof item.message === 'string'));
    assert.deepEqual(actual.errors, expected.errors);
  }
});

test('both inspect commands refuse the same wrong input with the same exit code, error code and message', async (t) => {
  const { hosted: run, write } = smallPortal(t);
  const site = ['--site', 'contoso'];
  const project = ['--project', 'project.yml'];
  write('project.yml', { version: 2, portals: [{ id: 'main', path: './portal' }] });
  write('lost.yml', { version: 2, portals: [{ id: 'main', path: './absent' }] });
  write('broken.yml', 'sites: [\n');
  write('mode.yml', contosoCatalogue({ presetMode: 'sometimes' }));
  write('sourceless.yml', { sites: { contoso: { ...contosoCatalogue().sites.contoso, source: 'absent' } } });
  const table = [
    ['invalid_argument', ...site, '--preset-mode', 'sometimes'],
    ['invalid_argument', ...project, '--preset-mode', 'sometimes'],
    ['invalid_argument', ...site, '--runtime', 'odd'],
    ['invalid_argument', ...site, '--simulation', 'odd'],
    ['invalid_argument', ...site, '--data-model', 'odd'],
    ['invalid_argument', ...site, '--bootstrap-version', '4'],
    ['invalid_argument', ...site, '--solution-order', 'odd'],
    ['invalid_argument', ...site, '--preset', ''],
    ['invalid_argument', ...site, '--preset'],
    ['invalid_argument', ...site, '--site', 'other'],
    ['invalid_argument', ...site, 'extra'],
    ['invalid_argument', '--site', 'other'],
    ['invalid_argument', ...site, '--env', 'other'],
    ['invalid_argument', ...site, '--portal', 'main'],
    ['invalid_argument', ...site, '--source', 'absent'],
    ['invalid_argument', ...site, '--source', 'project.yml'],
    ['invalid_argument', ...site, '--solution-root', 'absent'],
    ['invalid_argument', ...site, '--repo', 'absent'],
    ['invalid_argument', '--project', 'absent.yml'],
    ['invalid_argument', ...project, '--source', 'portal'],
    ['invalid_argument', ...project, '--source-profile', 'other'],
    ['invalid_argument', '--source', 'portal', '--source-profile', 'other'],
    ['unsupported_option', ...site, '--bogus'],
    ['unsupported_option', ...site, '--port', '1'],
    ['CONFIG_NOT_FOUND', ...site, '--config', 'absent.yml'],
    ['configuration_error', ...site, '--config', 'mode.yml'],
    ['configuration_error', ...site, '--config', 'broken.yml'],
    ['configuration_error', ...site, '--source-profile', 'other'],
    ['configuration_error', '--project', 'lost.yml'],
    ['configuration_error', ...project, '--portal', 'other'],
    ['configuration_error', ...project, '--runtime', 'dataverse-api', '--portal', 'other'],
    ['configuration_error', ...project, '--solution-root', 'portal'],
    ['configuration_error', ...project, '--data-model', 'standard'],
    ['configuration_error', ...project, '--authorization-model', 'enhanced'],
    ['source_not_portal_extract', ...site, '--config', 'sourceless.yml'],
    ['command_failed', ...site, '--preset', 'other'],
    ['command_failed', ...project, '--preset', 'other'],
    ['command_failed', ...site, '--deployment-profile', 'other'],
    ['command_failed', '--runtime', 'dataverse-api', '--source', 'portal'],
  ];
  await Promise.all(
    table.map(async ([code, ...args]) => {
      const label = args.join(' ');
      const results = await Promise.all(INSPECT_FORMS.map((form) => run(...form, ...args, '--json')));
      const [direct, lense] = results.map((result) => documentOf(result, label, 1).error);
      assert.deepEqual(lense, direct, label);
      assert.equal(direct.code, code, `${label}: ${direct.message}`);
    }),
  );
});

// @test-kind contract: the Solution folders of a catalogue reach both forms the same way, also one that is missing
test('both inspect commands report a missing Solution folder of the catalogue as a finding', async (t) => {
  const { hosted: run } = smallPortal(t, { catalogue: contosoCatalogue({ solutionRoots: ['absent'] }) });
  // A declared data model, so that the finding about an undeclared one stays out.
  const declared = ['--data-model', 'standard'];
  const results = await Promise.all(INSPECT_FORMS.map((form) => run(...form, ...TARGET, ...declared, '--json')));
  const [direct, lense] = results.map((result) => documentOf(result, 'missing Solution folder').diagnostics);
  assert.deepEqual(
    direct.map((item) => item.code),
    ['SOLUTION_ROOT_READ_FAILED'],
  );
  assert.deepEqual(lense, direct);
});
