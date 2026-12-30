import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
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

export function buildDotnetProject(project, label) {
  const build = spawnSync('dotnet', ['build', project, '-c', 'Release', '-nologo', '--disable-build-servers'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(
    build.status,
    0,
    `dotnet build${label ? ' ' + label : ''} failed:\n${`${build.stdout}${build.stderr}`.slice(-4000)}`,
  );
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
