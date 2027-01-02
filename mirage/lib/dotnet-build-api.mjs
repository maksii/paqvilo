// `buildDotnetProjects` of `paqvilo/mirage`: `paqvilo mirage dotnet-builds build` and `check` for a project's own script.
// `findDotnetSdk` says which .NET SDK those builds use.
import { assertKnownOptions } from './known-options.mjs';
import { checkedBuildOptions } from './plugin-build-api.mjs';

const CALL = 'buildDotnetProjects(options)';
const TEXT_OPTIONS = ['config', 'site', 'repo', 'projectFile'];
const OPTIONS = [...TEXT_OPTIONS, 'name', 'force', 'check', 'onProgress'];

/**
 * Builds the declared `dotnetBuilds`, or with `check` says which are missing or out of date, and resolves with the JSON
 * report of the command. A failed or out-of-date build is `ok: false`, not a rejection. Relative paths start at the
 * working directory, as on the command line.
 */
export async function buildDotnetProjects(options = {}) {
  assertKnownOptions(CALL, options, OPTIONS);
  const {
    projectFile,
    check,
    onProgress = () => {},
    ...values
  } = checkedBuildOptions(CALL, options, { texts: TEXT_OPTIONS, list: 'name' });
  const { dotnetBuildReport } = await import('../dotnet-builds-command.mjs');
  return dotnetBuildReport(
    { ...values, ...(projectFile && { project: projectFile }) },
    check ? 'check' : 'build',
    onProgress,
  );
}

const SDK_CALL = 'findDotnetSdk(options)';

/**
 * The .NET SDK that `buildPlugins`, `buildDotnetProjects` and the .NET plug-in host use, looked up as they do: DOTNET_ROOT,
 * PATH, then the standard install folders. Nothing is started. A missing SDK is `ok: false` with a `reason`.
 */
export async function findDotnetSdk(options = {}) {
  assertKnownOptions(SDK_CALL, options, ['env']);
  const { env = process.env } = options;
  if (env === null || typeof env !== 'object') throw new TypeError(`${SDK_CALL}: env must be an object.`);
  const { DOTNET_MIN_MAJOR, NO_DOTNET_SDK, dotnetToolchain } = await import('./clr-toolchain.mjs');
  const found = dotnetToolchain({ env });
  return {
    ok: found !== null,
    minimumMajor: DOTNET_MIN_MAJOR,
    version: found?.sdkVersion ?? null,
    command: found?.dotnet ?? null,
    root: found?.root ?? null,
    ...(!found && { reason: NO_DOTNET_SDK }),
  };
}
