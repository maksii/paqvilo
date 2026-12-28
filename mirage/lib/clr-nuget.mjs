// Fixed platform dependencies only. PackageDownload fetches the exact assembly package without importing its
// build targets, resolving additional dependencies or compiling any project from the user's working directory.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildEnvironment } from './clr-dotnet.mjs';
import { dotnetToolchain } from './clr-toolchain.mjs';

export function nugetPackageFiles(name, version, files, { env = process.env } = {}) {
  if (!/^[a-z0-9.]+$/i.test(name) || !/^\d+(?:\.\d+){2,3}$/.test(version))
    throw new Error('Expected a pinned platform package.');
  const packages = path.resolve(env.NUGET_PACKAGES || path.join(os.homedir(), '.nuget', 'packages'));
  const root = path.join(packages, name.toLowerCase(), version);
  const paths = files.map((file) => path.join(root, file));
  if (paths.every((file) => fs.existsSync(file))) return paths;
  const unavailable = () =>
    new Error(
      `The CLR host needs ${name} ${version}. Restore this NuGet package manually or install a .NET 10+ SDK for automatic restore.`,
    );
  const toolchain = dotnetToolchain({ env });
  if (!toolchain) throw unavailable();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'paqvilo-platform-'));
  try {
    const project = path.join(cwd, 'platform.csproj');
    fs.writeFileSync(
      project,
      `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup><TargetFramework>netstandard2.1</TargetFramework></PropertyGroup>
  <ItemGroup><PackageDownload Include="${name}" Version="[${version}]" /></ItemGroup>
</Project>`,
    );
    const restore = spawnSync(
      toolchain.dotnet,
      ['msbuild', project, '-t:Restore', '-nologo', '-v:q', '-nodeReuse:false'],
      {
        env: { ...buildEnvironment(env), NUGET_PACKAGES: packages },
        cwd,
        // Its output is not used, and a pipe could be held by another process (child-output.mjs).
        stdio: 'ignore',
        windowsHide: true,
        timeout: 600_000,
      },
    );
    if (restore.status !== 0 || !paths.every((file) => fs.existsSync(file))) throw unavailable();
    return paths;
  } finally {
    fs.rmSync(cwd, { force: true, recursive: true });
  }
}
