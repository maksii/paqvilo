// @test-kind contract: the standalone launcher checks the Function installation and reports the relevant installer.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { makeTemporaryDirectory, removeFixtureDirectory } from '../../mirage/testing/owned-fixture.mjs';

const launcher = fileURLToPath(new URL('./run-local.mjs', import.meta.url));
const exec = promisify(execFile);

async function expectPreflightError(entry, expected) {
  await assert.rejects(
    exec(process.execPath, [entry, '--check'], {
      env: {
        ...process.env,
        IMPLICIT_GRANT_FUNC: path.join(path.dirname(entry), 'no-such-core-tools-executable'),
      },
      timeout: 30_000,
      windowsHide: true,
    }),
    (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, expected);
      assert.doesNotMatch(error.stdout, /Ready:/);
      return true;
    },
  );
}

const installTools = /Install Azure Functions Core Tools v4 or set IMPLICIT_GRANT_FUNC/;
const installFunction = /npm --prefix examples\/implicit-grant\/functions ci/;

test('local preflight reports a missing Core Tools executable', async () => {
  await expectPreflightError(launcher, installTools);
});

test('a packaged toolkit requires the Function dependencies locally at their locked versions', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'function-preflight-'));
  t.after(() => removeFixtureDirectory(root));
  const sample = path.join(root, 'examples/implicit-grant');
  const functions = path.join(sample, 'functions');
  const entry = path.join(sample, 'run-local.mjs');
  const modules = [
    'scripts/ensure-dependencies.mjs',
    'lense/child-output.cjs',
    'lense/child-output.mjs',
    'lense/entry-point.mjs',
    'lense/process-identity.mjs',
  ];
  for (const file of modules) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await copyFile(new URL('../../' + file, import.meta.url), path.join(root, file));
  }
  await mkdir(functions, { recursive: true });
  await copyFile(launcher, entry);
  const json = (dir, name, value) => writeFile(path.join(dir, name), JSON.stringify(value));
  await json(root, 'package.json', {});
  await json(root, 'paqvilo-lock.json', { packages: { '': {} } });
  await copyFile(
    new URL('./functions/local.settings.example.json', import.meta.url),
    path.join(functions, 'local.settings.example.json'),
  );
  const manifest = { dependencies: { 'fixture-client': '1.0.0' } };
  const dependency = 'node_modules/fixture-client';
  await json(functions, 'package.json', manifest);
  await json(functions, 'package-lock.json', { packages: { '': manifest, [dependency]: { version: '1.0.0' } } });
  const install = async (dir, version) => {
    const moduleDir = path.join(dir, dependency);
    await mkdir(moduleDir, { recursive: true });
    await json(moduleDir, 'package.json', { version });
    await writeFile(path.join(moduleDir, 'index.js'), '');
  };
  await t.test('a hoisted client alone does not satisfy the Function lock', async () => {
    await install(root, '1.0.0');
    await expectPreflightError(entry, installFunction);
  });
  await t.test('a stale but resolvable local client needs installation', async () => {
    await install(functions, '0.9.0');
    await expectPreflightError(entry, installFunction);
  });
  await t.test('an exact local installation reaches the Core Tools check', async () => {
    await install(functions, '1.0.0');
    await expectPreflightError(entry, installTools);
  });
});
