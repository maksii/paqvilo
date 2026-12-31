// @test-kind tooling: the npm runners of the smoke scripts, with an invented npm CLI
import { makeTemporaryDirectorySync } from '../mirage/testing/owned-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { runSmokeNpm, runSmokeNpmAsync, offlineSmokeEnv } from '../scripts/smoke-npm.mjs';

test('smoke npm failures retain the operation name and timeout cause', (t) => {
  const directory = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo-smoke-error-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const cli = path.join(directory, 'npm.mjs');
  fs.writeFileSync(cli, "process.stderr.write('invented failure'); process.exitCode = 1;");
  assert.throws(() => runSmokeNpm(cli, ['install', '--offline'], directory), /npm install failed:.*invented failure/s);
  fs.writeFileSync(cli, 'setInterval(() => {}, 1000);');
  assert.throws(
    () => runSmokeNpm(cli, ['pack'], directory, 30),
    (error) => /^npm pack failed:/.test(error.message) && error.cause?.code === 'ETIMEDOUT',
  );
});

test('offline smoke children override inherited npm settings irrespective of casing', (t) => {
  const directory = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo-smoke-npm-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const cli = path.join(directory, 'npm.mjs');
  fs.writeFileSync(
    cli,
    `
    const names = ['offline', 'audit', 'fund', 'update_notifier'];
    process.stdout.write(JSON.stringify({ values: Object.fromEntries(names.map(name => [name, process.env['npm_config_' + name]])), args: process.argv.slice(2) }));
  `,
  );
  const names = ['OFFLINE', 'AUDIT', 'FUND', 'UPDATE_NOTIFIER'];
  const previous = Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      names.some((name) => key.toLowerCase() === 'npm_config_' + name.toLowerCase()),
    ),
  );
  t.after(() => {
    for (const key of Object.keys(process.env))
      if (names.some((name) => key.toLowerCase() === 'npm_config_' + name.toLowerCase())) delete process.env[key];
    Object.assign(process.env, previous);
  });
  for (const key of Object.keys(process.env))
    if (names.some((name) => key.toLowerCase() === 'npm_config_' + name.toLowerCase())) delete process.env[key];
  Object.assign(process.env, {
    NPM_CONFIG_OFFLINE: 'false',
    NPM_CONFIG_AUDIT: 'true',
    NPM_CONFIG_FUND: 'true',
    NPM_CONFIG_UPDATE_NOTIFIER: 'true',
  });
  const args = ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'];
  const expected = { values: { offline: 'true', audit: 'false', fund: 'false', update_notifier: 'false' }, args };
  assert.deepEqual(JSON.parse(runSmokeNpm(cli, args, directory)), expected);
  const child = spawnSync(process.execPath, [cli, ...args], {
    cwd: directory,
    env: offlineSmokeEnv(),
    encoding: 'utf8',
  });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), expected);
});

test('the npm runner for side-by-side checks reports output, failure and timeout as the blocking one does', async (t) => {
  const directory = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo-smoke-async-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const cli = path.join(directory, 'npm.mjs');
  const report = `process.stdout.write(JSON.stringify({ offline: process.env.npm_config_offline ?? null, args: process.argv.slice(2), cwd: process.cwd() }));`;
  fs.writeFileSync(cli, report);
  const cwd = fs.realpathSync(directory);
  const offline = ['install', '--offline', '--ignore-scripts'];
  assert.deepEqual(JSON.parse(await runSmokeNpmAsync(cli, offline, cwd)), { offline: 'true', args: offline, cwd });
  assert.equal(await runSmokeNpmAsync(cli, offline, cwd), runSmokeNpm(cli, offline, cwd));
  const online = JSON.parse(await runSmokeNpmAsync(cli, ['test'], cwd));
  assert.deepEqual(online.args, ['test']);
  assert.equal(online.offline, process.env.npm_config_offline ?? null, 'only an offline command forces the setting');
  fs.writeFileSync(cli, "process.stderr.write('invented failure'); process.exitCode = 1;");
  await assert.rejects(runSmokeNpmAsync(cli, offline, cwd), /npm install failed:.*invented failure/s);
  fs.writeFileSync(cli, 'setInterval(() => {}, 1000);');
  await assert.rejects(
    runSmokeNpmAsync(cli, ['pack'], cwd, 2000),
    (error) => /^npm pack failed:/.test(error.message) && error.cause?.code === 'ETIMEDOUT',
  );
});
