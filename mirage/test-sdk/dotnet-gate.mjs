import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// A direct local run can skip unavailable tools. Required SDK verification must attempt the build and fail.
export function dotnetGateSkip(name) {
  if (process.env.PAQ_TEST_REQUIRE_SDK_GATES === '1') return false;
  const dotnet = spawnSync('dotnet', ['--version'], { encoding: 'utf8' });
  return dotnet.status === 0 ? false : `dotnet is not installed: ${name} skipped`;
}

export function dotnetGateFiles(here) {
  const directory = path.join(here, 'Gate');
  return {
    directory,
    project: path.join(directory, 'Gate.csproj'),
    exe: path.join(directory, 'bin', 'Release', 'net11.0', process.platform === 'win32' ? 'Gate.exe' : 'Gate'),
  };
}

/**
 * Whether the restore beside a project (a .csproj or its folder) is the one its lock file names: every package of
 * packages.lock.json is in obj/project.assets.json in its locked version. False for a restore made before the lock
 * changed; null when either file cannot be read, which the build itself reports.
 */
function restoreMatchesLock(project) {
  const directory = /\.csproj$/i.test(project) ? path.dirname(project) : project;
  let lock, assets;
  try {
    lock = JSON.parse(fs.readFileSync(path.join(directory, 'packages.lock.json'), 'utf8'));
    assets = JSON.parse(fs.readFileSync(path.join(directory, 'obj', 'project.assets.json'), 'utf8'));
  } catch {
    return null;
  }
  const restored = new Set(Object.keys(assets.libraries ?? {}).map((name) => name.toLowerCase()));
  return Object.values(lock.dependencies ?? {})
    .flatMap((packages) => Object.entries(packages))
    .every(([name, entry]) => entry.type === 'Project' || restored.has(`${name}/${entry.resolved}`.toLowerCase()));
}

/**
 * Builds a gate project. The required gates (PAQ_TEST_REQUIRE_SDK_GATES=1, set by `npm run ci:sdk`) run after the locked
 * restore of their project (scripts/ci.mjs restores it before each gate, `npm run ci:sdk:prepare` the Web API sample
 * gate), so their build restores nothing again. A project without that restore fails the build with the SDK's own
 * error, and one whose restore is older than its lock file fails before the build: neither is restored unlocked here.
 * A direct run without the variable has no such preparation and restores as part of the build.
 */
export function buildDotnetProject(project, label) {
  const named = `dotnet build${label ? ' ' + label : ''}`;
  const restored = process.env.PAQ_TEST_REQUIRE_SDK_GATES === '1';
  const restoreCommand = `dotnet restore ${project} --locked-mode`;
  if (restored && restoreMatchesLock(project) === false)
    assert.fail(
      `${named} failed: the restore of ${project} is older than its packages.lock.json; run ${restoreCommand}`,
    );
  const withoutRestore = restored ? ['--no-restore'] : [];
  const build = spawnSync(
    'dotnet',
    ['build', project, '-c', 'Release', '-nologo', '--disable-build-servers', ...withoutRestore],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  const output = `${build.stdout}${build.stderr}`;
  // NETSDK1004: the assets file of a restore is missing.
  const unrestored =
    restored && /NETSDK1004/.test(output)
      ? ` the project is not restored and a required gate does not restore; run ${restoreCommand}`
      : '';
  assert.equal(build.status, 0, `${named} failed:${unrestored}\n${output.slice(-4000)}`);
}

// The child calls the in-process simulator, so it must run asynchronously. The timer is a hang guard.
export const runSdkChild = (command, args, env) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { env: { ...process.env, ...env }, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => child.kill(), 300_000);
    child.on('error', reject);
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });

export const jsonLines = (stdout) =>
  stdout
    .split(/\r?\n/)
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line));
