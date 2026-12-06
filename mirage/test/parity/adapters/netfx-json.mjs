// Adapter for the netfx-json surface: one recorded JavaScriptSerializer call -> the same case driver
// (../netfx-json-driver.cs) compiled with the .NET SDK against Paqvilo's System.Web.Extensions
// (mirage/lib/clr-compat-system-web-extensions.cs), the assembly the plug-in host places beside a .NET Framework plug-in
// on modern .NET -> the driver's output, in the shape the .NET Framework run recorded. The driver formats every value
// itself, so the output is the serializer's result, not a projection of it. One driver process serves a case file, with
// the time zone pinned to UTC as in the Dataverse sandbox. `timeZone` is the zone the driver process starts in (TZ, read
// by .NET on macOS and Linux; Windows uses the system zone): the driver pins UTC from any of them.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dotnetToolchain } from '../../../lib/clr-toolchain.mjs';
import { dotnetBuildInputs, dotnetCompile, writeDotnetRuntimeConfig } from '../../../lib/clr-dotnet.mjs';
import { compileCached, compileCacheKey, fileDigest } from '../../../lib/compile-cache.mjs';
import { buildClrCompatAssemblies } from '../../../lib/clr-compat.mjs';

const driverSource = fileURLToPath(new URL('../netfx-json-driver.cs', import.meta.url));
// hang guard only: the first build restores the .NET reference pack
const COMPILE_GUARD_MS = 600_000;

// The driver's assembly name (PaqviloJsonDriver) is part of the recorded __type values.
function buildDriver(folder, toolchain, inputs, library) {
  const run = dotnetCompile(toolchain, inputs, {
    out: path.join(folder, 'PaqviloJsonDriver.exe'),
    target: 'exe',
    sources: [driverSource],
    references: [library],
    run: spawnSync,
    timeout: COMPILE_GUARD_MS,
  });
  if (run.error || run.status !== 0)
    throw new Error(`netfx-json driver build failed: ${run.error?.message ?? run.stdout + run.stderr}`);
  writeDotnetRuntimeConfig(path.join(folder, 'PaqviloJsonDriver.exe'));
  return null;
}

export async function open(context, { timeZone = 'UTC' } = {}) {
  const toolchain = dotnetToolchain();
  if (!toolchain) throw new Error('The netfx-json replay needs the .NET SDK 10 or later (https://dot.net).');
  const inputs = dotnetBuildInputs(toolchain);
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'paqvilo-netfx-json-'));
  // The same System.Web.Extensions the plug-in host places beside a plug-in.
  const [library] = buildClrCompatAssemblies(toolchain, inputs, { into: folder });
  compileCached({
    key: compileCacheKey([
      'netfx-json-driver/2',
      toolchain.sdkVersion,
      ...inputs.compile,
      fileDigest(library.path),
      fileDigest(driverSource),
    ]),
    files: ['PaqviloJsonDriver.exe', 'PaqviloJsonDriver.runtimeconfig.json'],
    into: folder,
    build: (into) => buildDriver(into, toolchain, inputs, library.path),
  });
  const child = spawn(toolchain.dotnet, [path.join(folder, 'PaqviloJsonDriver.exe')], {
    cwd: folder,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, TZ: timeZone, DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_NOLOGO: '1' },
    windowsHide: true,
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const lines = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  // An idle driver must not hold the event loop: node:test runs the after hook that closes it only once the loop is
  // otherwise empty. Its output is held while a case waits for its answer.
  const hold = (held) => {
    for (const handle of [child, child.stdin, child.stdout, child.stderr]) held ? handle.ref?.() : handle.unref?.();
  };
  hold(false);
  const exited = new Promise((resolve) => child.once('exit', resolve));
  return {
    async run(input) {
      hold(true);
      try {
        child.stdin.write(JSON.stringify(input) + '\n');
        const next = await lines.next();
        if (next.done) throw new Error(`netfx-json driver ended: ${stderr}`);
        const output = JSON.parse(next.value);
        if (output.driverError) throw new Error(`netfx-json driver: ${output.driverError}`);
        return output;
      } finally {
        hold(false);
      }
    },
    async close() {
      hold(true);
      child.stdin.end();
      if (child.exitCode === null && child.signalCode === null) await exited;
      fs.rmSync(folder, { recursive: true, force: true });
    },
  };
}
