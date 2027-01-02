// Compiles a startup hook (DOTNET_STARTUP_HOOKS) that loads in every .NET program, whatever version it targets.
import fs from 'node:fs';
import path from 'node:path';
import { compileCached, compileCacheKey, compilerIdentity } from './compile-cache.mjs';
import { dotnetCompile } from './clr-dotnet.mjs';

// hang guard only: the compiler needs a second
const COMPILE_GUARD_MS = 120_000;

/**
 * Compiles `source` to `file` in the folder `into`, or takes it from the compile cache, and returns its path. `label` names
 * the hook in an error. The SDK's own netstandard reference needs no package download.
 */
export function buildDotnetHook({ source, file, label }, { toolchain, into, run }) {
  const compile = [path.join(toolchain.sdkDirectory, 'ref', 'netstandard.dll')];
  const inputs = { csc: path.join(toolchain.sdkDirectory, 'Roslyn', 'bincore', 'csc.dll'), compile };
  compileCached({
    key: compileCacheKey(['dotnet-hook/1', file, compilerIdentity(inputs.csc), fs.readFileSync(source)]),
    files: [file],
    into,
    build(folder) {
      const build = dotnetCompile(toolchain, inputs, {
        out: path.join(folder, file),
        target: 'library',
        sources: [source],
        run,
        timeout: COMPILE_GUARD_MS,
      });
      if (build.error || build.status !== 0)
        throw new Error(
          `${label} did not compile: ` + String(build.error?.message ?? build.stdout + build.stderr).trim(),
        );
    },
  });
  return path.join(into, file);
}
