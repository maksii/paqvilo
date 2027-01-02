// `buildPlugins` of `paqvilo/mirage`: `paqvilo mirage plugins build` and `check` for a project's own script.
import { fileURLToPath } from 'node:url';
import { assertKnownOptions } from './known-options.mjs';

const CALL = 'buildPlugins(options)';
/** The option names of the command, with `projectFile` for --project as createSimulator names it. */
const TEXT_OPTIONS = ['config', 'site', 'env', 'repo', 'sourceProfile', 'projectFile', 'configuration'];
const OPTIONS = [...TEXT_OPTIONS, 'assembly', 'force', 'check', 'onProgress'];

const text = (value) => typeof value === 'string' && value.trim() !== '';
const names = (value) => Array.isArray(value) && value.length > 0 && value.every(text);

/**
 * The checked values of a `call` that builds: `texts` are its text options, `list` the one that takes a name or a list.
 * It returns a single name as a list and a file URL as a path.
 */
export function checkedBuildOptions(call, options, { texts, list }) {
  const given = { ...options };
  if (given.projectFile instanceof URL) given.projectFile = fileURLToPath(given.projectFile);
  if (given[list] !== undefined) given[list] = [given[list]].flat();
  const assertEach = (keys, valid, what) => {
    const wrong = keys.find((key) => given[key] !== undefined && !valid(given[key]));
    if (wrong) throw new TypeError(`${call}: ${wrong} must be ${what}.`);
  };
  assertEach(texts, text, 'a non-empty string');
  assertEach(['force', 'check'], (value) => typeof value === 'boolean', 'true or false');
  assertEach(['onProgress'], (value) => typeof value === 'function', 'a function');
  assertEach([list], names, 'a name or a list of names');
  if (given.check && given.force) throw new TypeError(`${call}: force applies to a build, not to a check.`);
  return given;
}

/**
 * Builds the registered plug-in assemblies, or with `check` says which are out of date, and resolves with the JSON report
 * of the command. A failed or out-of-date assembly is `ok: false`, not a rejection. Relative paths start at the working
 * directory, as on the command line.
 */
export async function buildPlugins(options = {}) {
  assertKnownOptions(CALL, options, OPTIONS);
  const {
    sourceProfile,
    projectFile,
    check,
    onProgress = () => {},
    ...values
  } = checkedBuildOptions(CALL, options, { texts: TEXT_OPTIONS, list: 'assembly' });
  const { pluginReport } = await import('../plugins-command.mjs');
  return pluginReport(
    {
      ...values,
      ...(sourceProfile && { 'source-profile': sourceProfile }),
      ...(projectFile && { project: projectFile }),
    },
    check ? 'check' : 'build',
    onProgress,
  );
}
