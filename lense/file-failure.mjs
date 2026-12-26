// A file-system failure as every command reports it: the option whose path failed, the problem and what to do.
import path from 'node:path';
import { optionArguments } from './cli-contract.mjs';

const FILE_PROBLEMS = {
  ENOENT: ['does not exist', 'check the path'],
  EACCES: ['cannot be accessed (permission denied)', 'check its permissions'],
  EPERM: ['cannot be accessed (operation not permitted)', 'check its permissions and that no program holds it open'],
  EISDIR: ['is a directory', 'give a file path'],
  ENOTDIR: ['has a parent that is not a directory', 'check the path'],
  EEXIST: ['already exists', 'choose another path or remove it'],
};

/** What is wrong with a path and what to do, as one text; a code without a text of its own is named. */
export function fileProblem(code) {
  const [problem, remedy] = FILE_PROBLEMS[code] ?? [`cannot be read (${code})`, 'check the file'];
  return `${problem}; ${remedy}`;
}

/** The `[option, value]` pairs of command-line arguments, as they were typed. */
function givenOptions(args) {
  const items = optionArguments(args);
  return items.flatMap((item, index) => {
    if (!item.startsWith('--')) return [];
    const equals = item.indexOf('=');
    if (equals > 0) return [[item.slice(2, equals), item.slice(equals + 1)]];
    const next = items[index + 1];
    return next && !next.startsWith('--') ? [[item.slice(2), next]] : [];
  });
}

/** The option whose path is, contains or lies below the failed one. */
const failedOption = (failed, args) =>
  givenOptions(args).find(([, value]) => {
    const selected = path.resolve(value);
    return (
      failed === selected ||
      failed.startsWith(selected + '.') || // its temporary sibling
      failed.startsWith(selected + path.sep) || // inside a selected folder
      selected.startsWith(failed + path.sep) // a parent folder
    );
  });

/**
 * The line for a failure Node reported about a path, or null for any other error. `error.inputOption` names the option
 * (null: none) when the reader knows it; otherwise it is found in the command's arguments.
 */
export function fileFailureMessage(error, args) {
  const problem = typeof error?.path === 'string' && FILE_PROBLEMS[error.code];
  if (!problem) return null;
  const failed = path.resolve(error.path);
  const known = Object.hasOwn(error, 'inputOption');
  const option = known ? givenOptions(args).find(([name]) => name === error.inputOption) : failedOption(failed, args);
  if (!option) return `${failed} ${problem[0]}; ${problem[1]}.`;
  const [name, value] = option;
  const inside = failed.startsWith(path.resolve(value) + path.sep) ? `: ${failed}` : '';
  return `--${name} ${value}${inside} ${problem[0]}; ${problem[1]}.`;
}
