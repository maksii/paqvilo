import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** The globally installed npm that the `npm` command beside `directory`'s node.exe runs, or null without one. */
function globalNpm(directory, env) {
  const prefixScript = path.join(directory, 'node_modules/npm/bin/npm-prefix.js');
  if (!fs.existsSync(prefixScript)) return null;
  try {
    const prefix = execFileSync(process.execPath, [prefixScript], { encoding: 'utf8', env, windowsHide: true }).trim();
    const cli = path.join(prefix, 'node_modules/npm/bin/npm-cli.js');
    return prefix && fs.existsSync(cli) ? cli : null;
  } catch {
    return null;
  }
}

/**
 * The npm that the `npm` command runs. Windows installs npm beside node.exe, and that command prefers a newer global
 * install over it (npm.cmd asks npm-prefix.js for the folder); POSIX installs keep it under the prefix's lib directory.
 */
export function npmCliPath(execPath = process.execPath, env = process.env) {
  if (env.npm_execpath) return env.npm_execpath;
  const directory = path.dirname(execPath);
  const candidates = [
    path.join(directory, 'node_modules/npm/bin/npm-cli.js'),
    path.join(directory, '../lib/node_modules/npm/bin/npm-cli.js'),
  ];
  const bundled = candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[0];
  return (bundled === candidates[0] && globalNpm(directory, env)) || bundled;
}
