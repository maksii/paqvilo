/**
 * Records the netfx-json corpus on the .NET Framework's own System.Web.Extensions (Windows only): compiles
 * netfx-json-driver.cs with the .NET Framework compiler against the installed System.Web.Extensions, runs every case of
 * netfx-json-corpus.mjs in a driver process of its own and writes the raw input of scripts/parity-cases.mjs build.
 * Usage: node mirage/test/parity/capture-netfx-json.mjs <capture id> <out.json>
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isEntryPoint } from '../../../lense/entry-point.mjs';
import { netfxJsonCases } from './netfx-json-corpus.mjs';

const driverSource = fileURLToPath(new URL('./netfx-json-driver.cs', import.meta.url));

/** Compiles the driver for the .NET Framework into `folder`; returns the executable. */
function compileFrameworkDriver(folder) {
  const framework = path.join(process.env.WINDIR ?? 'C:/Windows', 'Microsoft.NET/Framework64/v4.0.30319');
  const executable = path.join(folder, 'PaqviloJsonDriver.exe');
  const build = spawnSync(
    path.join(framework, 'csc.exe'),
    [
      '/nologo',
      '/target:exe',
      '/define:PAQVILO_NETFX',
      '/out:' + executable,
      '/reference:System.Web.Extensions.dll',
      '/reference:System.Core.dll',
      '/reference:System.Numerics.dll',
      driverSource,
    ],
    { encoding: 'utf8', windowsHide: true },
  );
  if (build.status !== 0) throw new Error('driver compilation failed:\n' + build.stdout + build.stderr);
  return executable;
}

/**
 * Runs one case through the driver `command` in a process of its own, returning its parsed output. A fresh process per
 * case: the .NET Framework orders reflected members by a per-process cache that earlier cases would have filled.
 */
export function runDriverCase(command, args, entry, options = {}) {
  const run = spawnSync(command, args, {
    input: JSON.stringify(entry.input) + '\n',
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
    ...options,
  });
  if (run.status !== 0) throw new Error(`case ${entry.id}: driver exited ${run.status}: ${run.stderr}`);
  const lines = run.stdout.split(/\r?\n/).filter(Boolean);
  if (lines.length !== 1) throw new Error(`case ${entry.id}: driver answered ${lines.length} lines`);
  const output = JSON.parse(lines[0]);
  if (output.driverError) throw new Error(`case ${entry.id}: ${output.driverError}`);
  return output;
}

/** The .NET Framework release the driver ran on (the registry's Release value names the 4.x version). */
function frameworkRelease() {
  const query = spawnSync(
    'reg',
    ['query', 'HKLM\\SOFTWARE\\Microsoft\\NET Framework Setup\\NDP\\v4\\Full', '/v', 'Release'],
    { encoding: 'utf8', windowsHide: true },
  );
  const release = /Release\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(query.stdout ?? '');
  return release ? Number.parseInt(release[1], 16) : null;
}

if (isEntryPoint(import.meta.url)) {
  const [id, out] = process.argv.slice(2);
  if (!id || !out || process.platform !== 'win32') {
    console.error('usage (Windows): node mirage/test/parity/capture-netfx-json.mjs <capture id> <out.json>');
    process.exit(2);
  }
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'paqvilo-netfx-json-'));
  try {
    const executable = compileFrameworkDriver(folder);
    const cases = netfxJsonCases();
    const results = cases.map((entry) => ({
      id: entry.id,
      input: entry.input,
      output: runDriverCase(executable, [], entry),
    }));
    const capture = {
      capture: { id, capturedAt: new Date().toISOString().slice(0, 10), frameworkRelease: frameworkRelease() },
      results,
    };
    fs.writeFileSync(out, JSON.stringify(capture, null, 2) + '\n', { flag: 'wx' });
    console.log(
      `${results.length} cases recorded to ${out} (.NET Framework release ${capture.capture.frameworkRelease})`,
    );
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
}
