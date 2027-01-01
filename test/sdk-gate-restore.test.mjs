// @test-kind tooling: the SDK gate build helper restores nothing in a required run, where the locked restore came first, and fails clearly without that restore
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { buildDotnetProject } from '../mirage/test-sdk/dotnet-gate.mjs';

// A project folder as a locked restore leaves it: the lock file and the assets file with the packages it restored.
function project(t, { locked, restored }) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'paq-gate-restore-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const entry = (resolved) => ({ type: 'Direct', requested: `[${resolved}, )`, resolved, contentHash: 'invented' });
  fs.writeFileSync(
    path.join(directory, 'packages.lock.json'),
    JSON.stringify({
      version: 1,
      dependencies: { 'net11.0': { 'Invented.Client': entry(locked), sibling: { type: 'Project' } } },
    }),
  );
  if (restored) {
    fs.mkdirSync(path.join(directory, 'obj'));
    fs.writeFileSync(
      path.join(directory, 'obj', 'project.assets.json'),
      JSON.stringify({ libraries: { [`invented.client/${restored}`]: { type: 'package' } } }),
    );
  }
  return path.join(directory, 'Gate.csproj');
}

// Replaces the start of dotnet by `answer` and returns the argument lists it was given.
function dotnet(t, required, answer = { status: 0, stdout: '', stderr: '' }) {
  t.mock.property(process, 'env', { ...process.env, PAQ_TEST_REQUIRE_SDK_GATES: required ? '1' : '0' });
  const run = t.mock.method(childProcess, 'spawnSync', () => answer);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return () => run.mock.calls.map(({ arguments: [command, args] }) => [command, ...args]);
}

test('a required gate builds without a second restore; a direct run restores as part of its build', (t) => {
  const file = project(t, { locked: '1.2.0', restored: '1.2.0' });
  const calls = dotnet(t, true);
  buildDotnetProject(file);
  // The folder of a project is named too (the Functions worker gate).
  buildDotnetProject(path.dirname(file), 'App');
  assert.deepEqual(calls(), [
    ['dotnet', 'build', file, '-c', 'Release', '-nologo', '--disable-build-servers', '--no-restore'],
    ['dotnet', 'build', path.dirname(file), '-c', 'Release', '-nologo', '--disable-build-servers', '--no-restore'],
  ]);
  process.env.PAQ_TEST_REQUIRE_SDK_GATES = '0';
  buildDotnetProject(file);
  assert.deepEqual(calls()[2], ['dotnet', 'build', file, '-c', 'Release', '-nologo', '--disable-build-servers']);
});

test('a required gate whose project was never restored fails with the restore to run', (t) => {
  const file = project(t, { locked: '1.2.0', restored: null });
  const calls = dotnet(t, true, {
    status: 1,
    stdout: `error NETSDK1004: Assets file '${path.join(path.dirname(file), 'obj', 'project.assets.json')}' not found.`,
    stderr: '',
  });
  assert.throws(
    () => buildDotnetProject(file, 'Gate'),
    (error) => {
      assert.match(error.message, /^dotnet build Gate failed: the project is not restored/);
      assert.ok(error.message.includes(`dotnet restore ${file} --locked-mode`));
      assert.match(error.message, /NETSDK1004/);
      return true;
    },
  );
  assert.equal(calls().length, 1, 'the build is started once and nothing is restored in its place');
  assert.equal(calls()[0].at(-1), '--no-restore');
});

test('a required gate whose restore is older than its lock file fails before any build', (t) => {
  const file = project(t, { locked: '1.3.0', restored: '1.2.0' });
  const calls = dotnet(t, true);
  assert.throws(
    () => buildDotnetProject(file),
    (error) => {
      assert.match(error.message, /^dotnet build failed: the restore of .* is older than its packages\.lock\.json/);
      assert.ok(error.message.includes(`dotnet restore ${file} --locked-mode`));
      return true;
    },
  );
  assert.deepEqual(calls(), [], 'no build runs against packages the lock file no longer names');
});
