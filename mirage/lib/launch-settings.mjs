// Settings of the command that starts a runtime: how long start-up may be silent, the commands to run first and the
// heap of the runtime's process. The runtime itself does not read them.
import path from 'node:path';
import { validateCommand } from './code-app-settings.mjs';

const integerSetting = (min, max, unit) => (value, label) => {
  if (value != null && (!Number.isInteger(value) || value < min || value > max))
    throw new Error(`${label} must be an integer from ${min} to ${max} ${unit}`);
  return value;
};
const HEAP_MIN_MB = 256;
const HEAP_MAX_MB = 1_048_576;

/** startupTimeout when nothing states it: the longest start-up silence allowed, in milliseconds. */
export const STARTUP_TIMEOUT_DEFAULT = 120_000;
export const startupTimeoutSetting = integerSetting(1000, 600_000, 'milliseconds');
export const nodeHeapSetting = integerSetting(HEAP_MIN_MB, HEAP_MAX_MB, 'MB');

/** The value of --node-heap in MB; undefined when the option was not given. */
export function nodeHeapOption(value) {
  if (value === undefined) return undefined;
  return nodeHeapSetting(/^\d+$/.test(value) ? Number(value) : Number.NaN, '--node-heap');
}

/** A serve receives only startup profiles. A browser-facing dev may also have a browser profile. */
export function setupLaunchFlags(args, devTarget) {
  const startup = !devTarget || Object.hasOwn(devTarget.mirageConfig?.profiles ?? {}, args.profile);
  return {
    startupProfileName: startup ? args.profile : undefined,
    launchPortals: args.portals,
    dataverseEnabled: args['dataverse-enabled'],
    dataversePort: args['dataverse-port'],
  };
}

/** Trusted commands as argument lists. They run without a shell, in the folder of the file that declares them. */
export function preStartSetting(value, label, base = '.') {
  if (value == null) return null;
  if (!Array.isArray(value)) throw new Error(`${label} must be a list of commands`);
  return value.map((command, index) => {
    validateCommand(command, `${label}[${index}]`);
    return { command: [...command], cwd: path.resolve(base) };
  });
}

const largest = (choices, key) => {
  const values = choices.map((choice) => choice[key]).filter((value) => value !== null);
  return values.length ? Math.max(...values) : null;
};

/** One process serves every site of a shared organization, so the sites' settings are combined. */
export function combinedLaunchSettings(choices) {
  const commands = new Map(
    choices.flatMap((choice) => choice.preStart).map((command) => [JSON.stringify(command), command]),
  );
  return {
    startupTimeout: largest(choices, 'startupTimeout'),
    nodeHeapMb: largest(choices, 'nodeHeapMb'),
    preStart: [...commands.values()],
  };
}
