import { failedResult, jsonRequested } from '../lense/cli-contract.mjs';
import { fileFailureMessage } from '../lense/file-failure.mjs';
import { isEntryPoint } from '../lense/entry-point.mjs';
import { printableText } from '../lense/printable.mjs';
import { endOnLostReader } from '../lense/signal-forwarding.mjs';
import { windowsRefusal } from './lib/loopback-port.mjs';

/** Whether the tool at `moduleUrl` runs as its own program. One that does ends quietly when its output has no reader. */
export function startedAsProgram(moduleUrl) {
  const started = isEntryPoint(moduleUrl);
  if (started) endOnLostReader();
  return started;
}

/** The toolkit's CLI codes, kept as every paqvilo command reports them (docs/cli.md). */
const TOOLKIT_CLI_CODES = new Set(['unsupported_option', 'invalid_argument', 'unknown_command', 'CONFIG_NOT_FOUND']);

/**
 * The JSON error code of a failed Mirage command: an unsupported option, a repeated single-value option, an unknown
 * command and a missing catalogue keep the toolkit's codes; any other failure is MIRAGE_FAILED.
 */
const mirageFailureCode = (error) => (TOOLKIT_CLI_CODES.has(error?.code) ? error.code : 'MIRAGE_FAILED');

/**
 * The line a failed Mirage command prints. Node's text about a file or a port names neither the option nor a next step,
 * so those are worded here; every other error explains itself.
 */
function mirageFailureMessage(error, args) {
  if (error?.syscall === 'listen' && error.port) {
    const next = 'Pass --port 0 (any free port) or another --port.';
    if (error.code !== 'EADDRINUSE') {
      const reason = windowsRefusal(error.port, error.code) || `Port ${error.port} is not available (${error.code}).`;
      return `${reason} ${next}`;
    }
    return `Port ${error.port} is already in use. ${next} paqvilo mirage whoami --url http://127.0.0.1:${error.port} shows whether a Mirage uses it.`;
  }
  return (error?.syscall && fileFailureMessage(error, args)) || (error.message ?? String(error));
}

/** The JSON document of a failed Mirage command; its `error.message` is the line printed without --json. */
export const failedMirageCommand = (error, args, code = mirageFailureCode(error)) =>
  failedResult(error, code, mirageFailureMessage(error, args));

/**
 * Report invocation failures as a single JSON value when requested. `args` are the invocation's arguments (its
 * `--json` flag counts before any `--` terminator); the streams default to the process's. `ownCode` is for a command
 * that reports the code of the error itself, and MIRAGE_FAILED only for an error without one (docs/cli.md).
 */
export function reportCliError(
  error,
  { args = process.argv.slice(2), stdout = process.stdout, stderr = process.stderr, ownCode = false } = {},
) {
  const code = ownCode && typeof error?.code === 'string' ? error.code : undefined;
  const failure = failedMirageCommand(error, args, code);
  if (jsonRequested(args)) stdout.write(`${JSON.stringify(failure)}\n`);
  else stderr.write(`${printableText(failure.error.message)}\n`);
}
