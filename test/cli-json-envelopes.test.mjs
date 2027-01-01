// @test-kind contract: offline CLI JSON envelopes disclose their writes, support no-write runs and diagnose lost settings in doctor.
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import YAML from 'yaml';
import { createFixture, loopbackServer, tempDirSync } from './fixture.mjs';
import { AGENT_ACTIONS } from '../lense/commands/agent.mjs';
import { COMMAND_HANG_GUARD_MS } from './helpers/bounded-command.mjs';
import { hostedCli } from './helpers/cli-host.mjs';
import { operationBudget, countOperations } from './helpers/operation-budget.mjs';

const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PAQVILO_')));
// Commands run from an empty folder: the toolkit checkout's own paqvilo.config.yml and .paqvilo must not take part.
const cwd = tempDirSync('paqvilo-envelopes-cwd-');
after(() => fs.rmSync(cwd, { recursive: true, force: true }));
// Each command is read by the document it prints: it runs in the CLI host of this file (helpers/cli-host.mjs), which
// test/cli-host.test.mjs holds to a process of its own for every family of commands.
const run = (t, ...args) => hostedCli(args, { cwd, env, signal: t.signal });
// Each executing command has its own hang guard. A finite batch may wait for
// process slots longer than a single command without losing any cases.
const COMMAND_COUNTS = { offline: 14, codes: 7, selectors: 12, failures: 11 };
const commandBatch = (commands) => ({ timeout: operationBudget(commands, COMMAND_HANG_GUARD_MS) });

test('every bounded agent action has a documented reference section', () => {
  const documentation = fs.readFileSync(new URL('../docs/lense.md', import.meta.url), 'utf8');
  for (const action of AGENT_ACTIONS) assert.ok(documentation.includes('### agent ' + action), action);
});

test(
  'CLI reports map writes, lost settings and successful loopback status in the expected streams',
  commandBatch(COMMAND_COUNTS.offline),
  async (t) => {
    const invoke = countOperations(t, COMMAND_COUNTS.offline, (...args) => run(t, ...args));
    const fx = createFixture();
    ownedFixture(t).remove(fx.cleanup);
    const work = tempDirSync('paqvilo-offline-envelopes-');
    ownedFixture(t).remove(() => fs.rmSync(work, { recursive: true, force: true }));
    const config = path.join(work, 'catalogue.yml');
    const origin = await loopbackServer(t, async (req, res) => {
      if (req.url === '/scripts/app.js') res.end(await fs.promises.readFile(fx.file('web-files/app.js')));
      else res.writeHead(404).end();
    });
    fs.writeFileSync(
      config,
      YAML.stringify({
        sourceRoot: fx.dir,
        // Port 0: doctor then takes no port of this machine to see whether the default one is free.
        sites: { sample: { source: '.', environments: { local: origin }, mirage: { port: 0 } } },
      }),
    );
    fx.write(
      'sitesetting.yml',
      '- adx_name: Webapi/a/fields\n  adx_value: a\n  adx_name: Webapi/b/fields\n  adx_value: b\n  adx_name: Webapi/c/fields\n  adx_value: c\n',
    );
    const commands = [
        ['map', ['--no-write']],
        ['doctor', []],
        ['resources', []],
        ['audit', []],
        ['list', []],
        ['status', []],
      ],
      limits = ['0', '501', 'x'];
    const results = await Promise.all([
      ...commands.map(([command, options]) => invoke('lense', command, '--config', config, '--json', ...options)),
      invoke('lense', 'doctor', '--config', config, '--mirage', '--json'),
      ...limits.map((value) => invoke('lense', 'resources', '--config', config, '--json', '--limit', value)),
    ]);
    for (const [index, [command]] of commands.entries()) {
      assert.equal(results[index].status, 0, command + ' ' + results[index].stderr);
      assert.equal(results[index].stderr, '', command);
      const report = JSON.parse(results[index].stdout);
      assert.equal(report.schemaVersion, 1, command);
      assert.equal(report.command, command);
      assert.equal(report.ok, true, command);
      assert.equal(report.offline, command !== 'status', command);
      for (const key of ['schemaVersion', 'command', 'ok', 'offline', 'writesFiles', 'errors'])
        assert.ok(Object.hasOwn(report, key), command + ' ' + key);
      assert.ok(
        report.errors.every((error) => typeof error?.code === 'string' && typeof error.message === 'string'),
        command,
      );
      if (command === 'map') {
        assert.ok(report.webFiles.some((file) => file.url === '/scripts/app.js' && file.overridden));
        assert.deepEqual(report.writesFiles, []);
        assert.ok(!fs.existsSync(path.join(work, '.paqvilo', 'mapping-sample-local.json')));
      }
      if (command === 'status') {
        assert.deepEqual(report.errors, []);
        assert.deepEqual(Object.fromEntries(report.results.map((row) => [row.url, row.state])), {
          '/scripts/app.js': 'same',
          '/Logo.svg': 'not online (local only)',
        });
      }
      if (command === 'doctor') {
        assert.equal(report.reports[0].sourceDiagnostics.length, 2);
        assert.ok(report.reports[0].warnings.some((message) => message.includes('Webapi/a/fields')));
      }
    }
    const gated = JSON.parse(results[commands.length].stdout);
    assert.equal(gated.ok, false);
    assert.ok(gated.reports[0].errors.some((error) => error.message.includes('Webapi/a/fields')));
    const messages = results.slice(commands.length + 1).map((result) => JSON.parse(result.stdout).error.message);
    assert.equal(new Set(messages).size, 1);
    assert.match(messages[0], /integer from 1 to 500/);
    const [mapped, compared, resources] = await Promise.all([
      invoke('lense', 'map', '--config', config, '--no-write'),
      invoke('lense', 'status', '--config', config),
      invoke('lense', 'resources', '--config', config, '--kind', 'page-js'),
    ]);
    for (const result of [mapped, compared, resources]) {
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, '');
    }
    assert.match(mapped.stdout, /\/scripts\/app\.js\s+web-files\/app\.js/);
    assert.match(compared.stdout, /NOT ONLINE \(LOCAL ONLY\) \(1\)\s+\/Logo\.svg/);
    assert.match(resources.stdout, /^sample @ local: 2 matching resources \(offline\)$/m);
    assert.ok(!fs.existsSync(path.join(work, '.paqvilo', 'mapping-sample-local.json')));
    const saved = await invoke('lense', 'map', '--config', config, '--json');
    assert.equal(saved.status, 0, saved.stderr);
    assert.equal(saved.stderr, '');
    const written = JSON.parse(saved.stdout);
    assert.equal(written.ok, true);
    assert.equal(written.writesFiles.length, 2);
    assert.ok(written.writesFiles.every((file) => fs.existsSync(file)));
  },
);

test(
  'CLI envelopes expose stable argument/session/strict codes and consistent nested write arrays',
  commandBatch(COMMAND_COUNTS.codes),
  async (t) => {
    const invoke = countOperations(t, COMMAND_COUNTS.codes, (...args) => run(t, ...args));
    const fx = createFixture();
    ownedFixture(t).remove(fx.cleanup);
    fx.write('unmapped.js', 'window.unmapped=true;');
    const config = fx.file('envelope-codes.json');
    fs.writeFileSync(
      config,
      JSON.stringify({
        sourceRoot: fx.dir,
        sites: { sample: { source: '.', environments: { local: 'http://127.0.0.1:8787' } } },
      }),
    );
    const cases = [
      [['resources', '--limit', '0'], 'invalid_argument'],
      [['resources', '--kind', 'unknown'], 'invalid_argument'],
      [['resources', '--width', '800'], 'unsupported_option'],
      [['resources', '--not-a-real-option'], 'unsupported_option'],
      [['doctor', 'unexpected'], 'invalid_argument'],
      [['agent', 'status', '--session', fx.file('missing-session.json')], 'session_not_found'],
    ];
    const [strictRun, ...results] = await Promise.all([
      invoke('lense', 'audit', '--strict', '--config', config, '--json'),
      ...cases.map(([args]) => invoke('lense', ...args, '--config', config, '--json')),
    ]);
    for (const [index, [args, expected]] of cases.entries()) {
      const result = results[index],
        report = JSON.parse(result.stdout);
      assert.equal(result.status, 1);
      assert.equal(report.error.code, expected, JSON.stringify(report));
      assert.equal(report.errors[0].code, expected);
      if (args[0] === 'agent') assert.equal(report.action, 'status');
    }
    const strict = JSON.parse(strictRun.stdout);
    assert.equal(strict.ok, false);
    assert.ok(strict.errors.some((error) => error.code === 'strict_failed' && error.gaps > 0));
    assert.ok(strict.reports.length > 0);
    assert.ok(strict.reports.every((report) => Array.isArray(report.writesFiles)));
  },
);

test(
  'offline CLI distinguishes explicit unknown selectors from invalid configured defaults',
  commandBatch(COMMAND_COUNTS.selectors),
  async (t) => {
    const invoke = countOperations(t, COMMAND_COUNTS.selectors, (...args) => run(t, ...args));
    const fx = createFixture();
    ownedFixture(t).remove(fx.cleanup);
    const valid = {
      sourceRoot: fx.dir,
      sites: { sample: { source: '.', environments: { local: 'http://127.0.0.1:8787' } } },
    };
    const write = (name, catalogue) => {
      const file = fx.file(name);
      fs.writeFileSync(file, JSON.stringify(catalogue));
      return file;
    };
    const configs = {
      valid: write('selectors-valid.json', valid),
      site: write('selectors-site.json', { ...valid, defaultSite: 'missing' }),
      env: write('selectors-env.json', {
        ...valid,
        sites: { sample: { ...valid.sites.sample, defaultEnv: 'missing' } },
      }),
    };
    const cases = [];
    for (const command of ['list', 'map', 'resources']) {
      cases.push(
        [command, configs.valid, ['--site', 'missing'], 'invalid_argument'],
        [command, configs.valid, ['--site', 'sample', '--env', 'missing'], 'invalid_argument'],
      );
      cases.push([command, configs.site, [], 'configuration_error'], [command, configs.env, [], 'configuration_error']);
    }
    const results = await Promise.all(
      cases.map(([command, config, args]) => invoke('lense', command, '--config', config, ...args, '--json')),
    );
    for (const [index, [command, config, args, expected]] of cases.entries()) {
      const result = results[index],
        report = JSON.parse(result.stdout),
        label = [command, path.basename(config), ...args].join(' ');
      assert.equal(result.status, 1, label);
      assert.equal(report.errors[0].code, expected, label + ' ' + JSON.stringify(report));
      assert.equal(report.ok, false, label);
    }
  },
);

test(
  'every JSON command failure has a truthful envelope and status retains comparison rows',
  commandBatch(COMMAND_COUNTS.failures),
  async (t) => {
    const invoke = countOperations(t, COMMAND_COUNTS.failures, (...args) => run(t, ...args));
    const fx = createFixture();
    ownedFixture(t).remove(fx.cleanup);
    const server = http.createServer((_req, res) => res.writeHead(403).end('denied'));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    ownedFixture(t).add(async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    });
    const config = fx.file('audit-contract.yml');
    fs.writeFileSync(
      config,
      YAML.stringify({
        sourceRoot: fx.dir,
        sites: { sample: { source: '.', environments: { local: `http://127.0.0.1:${server.address().port}` } } },
      }),
    );
    const commands = ['list', 'map', 'status', 'doctor', 'audit', 'resources', 'verify', 'mirage', 'agent'];
    const [invalidRun, ...results] = await Promise.all([
      invoke('lense', 'list', '--config', config, '--site', 'missing', '--json'),
      ...commands.map((command) => invoke('lense', command, '--json', '--not-a-real-option')),
    ]);
    for (const [index, command] of commands.entries()) {
      const result = results[index],
        report = JSON.parse(result.stdout);
      assert.equal(result.status, 1, command);
      assert.equal(report.ok, false, command);
      assert.ok(Array.isArray(report.writesFiles) && report.errors.length > 0, command);
      assert.ok(
        report.errors.every((error) => typeof error.code === 'string' && typeof error.message === 'string'),
        command,
      );
    }
    const { status: code, stdout: output, stderr } = await invoke('lense', 'status', '--config', config, '--json');
    assert.equal(code, 1, output + stderr);
    const report = JSON.parse(output);
    assert.equal(report.ok, false);
    assert.equal(report.offline, false);
    assert.ok(report.results.length > 0);
    assert.ok(report.errors.length > 0);
    assert.ok(!Object.hasOwn(report, '0'));
    const invalid = JSON.parse(invalidRun.stdout);
    assert.equal(invalid.ok, false);
    assert.equal(invalid.errors[0].code, 'invalid_argument');
  },
);
