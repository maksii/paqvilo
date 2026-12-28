// How a command is printed for copying. This file alone decides the form, so every shell gets the same words from it.
import { deflateRawSync } from 'node:zlib';
import { MAX_COMMAND_PAYLOAD_BYTES } from './command-payload.mjs';

// A copied command stays one line, whatever a terminal takes for the end of a line.
// eslint-disable-next-line no-control-regex -- Control characters are what this expression looks for.
const CONTROL = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;
// Inside double quotes `$` and a backtick expand in PowerShell and Git Bash, `%` in Command Prompt and `!` in an
// interactive Git Bash. PowerShell also reads the typographic quotes U+2018 to U+201F as quotes.
const WINDOWS_EXPANDED = /["$`%!\u2018-\u201f]/;

/**
 * `value` as every shell of `platform` passes it on unchanged, or null when no quoting fits them all: Command Prompt,
 * Windows PowerShell 5.1, PowerShell 7 and Git Bash on Windows, a POSIX shell elsewhere.
 */
export function shellWord(value, platform = process.platform) {
  value = String(value);
  // Git Bash drops a backslash outside quotes and reads two of them inside quotes as one: a path is quoted, and one
  // that starts with two or ends with one is written with slashes, which every shell passes on.
  if (platform === 'win32' && /^\\\\|\\$/.test(value)) value = value.replaceAll('\\', '/');
  if (/^[\w./:-]+$/.test(value)) return value;
  if (CONTROL.test(value)) return null;
  if (platform !== 'win32') return `'${value.replaceAll("'", "'\"'\"'")}'`;
  return !value || WINDOWS_EXPANDED.test(value) ? null : `"${value}"`;
}

/**
 * Node code that starts each argv of the array `commands`, as text for `node -e "..."`. With `rest`, the words that
 * follow the code are arguments too. Like all code given to nodeCommand, it holds no character a shell expands.
 */
export function startCommands(cwd, { rest = false } = {}) {
  const options =
    cwd === undefined
      ? "{stdio:'inherit'}"
      : `{stdio:'inherit',cwd:Buffer.from('${Buffer.from(cwd).toString('base64')}','base64').toString('utf8')}`;
  const words = rest ? '[...args,...process.argv.slice(1)]' : 'args';
  return `let failed=false;for(const args of commands)try{require('node:child_process').execFileSync(process.execPath,${words},${options})}catch{failed=true}if(failed)process.exitCode=1`;
}
export const nodeCommand = (code) => `node -e "${code}"`;

/**
 * The commands (each the argv of one Node process) without any shell quoting: fixed ASCII code and base64 survive every
 * supported shell, including CMD delayed expansion.
 */
export function encodedCommands(commands, { cwd, rest } = {}) {
  const data = Buffer.from(JSON.stringify(commands));
  const compressed = deflateRawSync(data).toString('base64');
  return nodeCommand(
    `const commands=JSON.parse(require('node:zlib').inflateRawSync(Buffer.from('${compressed}','base64'),{maxOutputLength:${MAX_COMMAND_PAYLOAD_BYTES}}).toString('utf8'));${startCommands(cwd, { rest })}`,
  );
}
