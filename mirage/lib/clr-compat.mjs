// .NET Framework assemblies that modern .NET does not ship, or ships only as stubs, built from Paqvilo's own source and
// placed beside the modern .NET plug-in host, so an original .NET Framework plug-in that uses them runs as it does in
// the Dataverse sandbox. The runtime binds a plug-in's reference by assembly name and version, not by signature; the host's
// dependency manifest (clr-dotnet.mjs) lists each compatible assembly with its version, so one above the shared framework's
// facade (System.Web) is chosen over it, and one named like a package assembly (ProtectedData) replaces the package's copy.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSync } from '../../lense/child-output.mjs';
import { dotnetCompile } from './clr-dotnet.mjs';
import { buildFailure } from './clr-toolchain.mjs';
import { compileCached, compileCacheKey, fileDigest } from './compile-cache.mjs';

// hang guard only: the compiler runs synchronously
const COMPILE_GUARD_MS = 600_000;

/**
 * The compatible assemblies, by assembly name: JavaScriptSerializer (System.Web.Extensions), HttpRuntime.Cache and
 * HttpContext (System.Web, with the .NET Framework's HttpUtility), ProtectedData (in place of the package's stub) and
 * ProtectedMemory (System.Security).
 */
export const CLR_COMPAT_ASSEMBLIES = Object.freeze([
  'System.Web.Extensions',
  'System.Web',
  // Windows uses the Microsoft package and the operating system's DPAPI.
  ...(process.platform === 'win32' ? [] : ['System.Security.Cryptography.ProtectedData']),
  'System.Security',
]);

// System.Web defines an HttpUtility of its own and calls this assembly's by the alias Modern.
const REPLACED_HTTP_UTILITY = 'System.Web.HttpUtility.dll';

/** The C# source of a compatible assembly. */
const compatSource = (name) =>
  fileURLToPath(new URL(`./clr-compat-${name.toLowerCase().replaceAll('.', '-')}.cs`, import.meta.url));

/**
 * Compiles (or takes from the compile cache) every compatible assembly into `into` with the .NET SDK `toolchain` and its
 * build `inputs` (`run` starts the compiler, `timeout` bounds a hung one), returning `[{ name, path, sourcePath }]`, one
 * per assembly. A compatible assembly is compiled without the package reference of its own name. A failed build throws
 * with the compiler's output.
 */
export function buildClrCompatAssemblies(
  toolchain,
  inputs,
  { into, run = runSync, timeout = COMPILE_GUARD_MS, cacheRoot } = {},
) {
  return CLR_COMPAT_ASSEMBLIES.map((name) => {
    const source = compatSource(name),
      file = name + '.dll',
      references = {
        ...inputs,
        compile: inputs.compile
          .filter((reference) => path.basename(reference) !== file)
          .map((reference) =>
            path.basename(reference) === REPLACED_HTTP_UTILITY ? { alias: 'Modern', path: reference } : reference,
          ),
      };
    compileCached({
      ...(cacheRoot === undefined ? {} : { root: cacheRoot }),
      key: compileCacheKey(['clr-compat/2', name, toolchain.sdkVersion, ...inputs.compile, fileDigest(source)]),
      files: [file],
      into,
      build: (folder) => {
        const build = dotnetCompile(toolchain, references, {
          out: path.join(folder, file),
          target: 'library',
          sources: [source],
          run,
          timeout,
        });
        if (build.error || build.status !== 0) {
          const { text, cause } = buildFailure(build, toolchain.dotnet);
          throw new Error(`The ${name} compatibility assembly failed to compile: ${text.slice(0, 4000)}`, { cause });
        }
        return null;
      },
    });
    return { name, path: path.join(into, file), sourcePath: source };
  });
}
