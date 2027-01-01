// Validate Mirage command arguments before loading a catalogue or starting any lifecycle work.
import { assertInputPaths, assertSourceSelection, assertValueChoices } from '../mirage/cli-options.mjs';
import { nodeHeapOption } from '../mirage/lib/launch-settings.mjs';
import { runtimePort } from '../mirage/lib/runtime-port.mjs';
import { unknownNameError } from './cli-contract.mjs';
import { LENSE_OPTIONS, MIRAGE_ACTION_OPTIONS } from './cli-options.mjs';
import { paqviloCommand } from './command-hint.mjs';

const ACTIONS = Object.keys(MIRAGE_ACTION_OPTIONS);
export function validateMirageAction(action) {
  if (!ACTIONS.includes(action))
    throw unknownNameError(
      `Unknown mirage action "${action}"; use ${ACTIONS.slice(0, -1).join(', ')} or ${ACTIONS.at(-1)}.`,
      {
        kind: 'action',
        name: action,
        names: ACTIONS,
        next: ` Run ${paqviloCommand(['mirage', '--help'])} for options.`,
      },
    );
}

export function validateMirageArguments(args, action = 'status') {
  validateMirageAction(action);
  // These options keep their own explanation (an invalid_argument); any other option outside the action's table is
  // refused below as unsupported_option.
  if (action === 'dev' && args.json)
    throw new Error(
      'mirage dev is interactive; use mirage start --json and agent commands for structured session access',
    );
  if (action !== 'init' && (args.out !== undefined || args.force))
    throw new Error('--out and --force apply only to mirage init');
  if (args['allow-live-writes'] && !['start', 'dev'].includes(action))
    throw new Error('--allow-live-writes applies only to mirage dev and start');
  validateAllowedOptions(args, action, MIRAGE_ACTION_OPTIONS[action]);
  validateOptionValues(args);
  if (action !== 'inspect') return;
  // The checks of the direct form, in the same words: `paqvilo mirage inspect` runs them before it reads anything.
  assertSourceSelection(args);
  assertInputPaths(args);
}

const MAX_STOP_TIMEOUT_SECONDS = 3600;

/** The values of every action's options, checked before an action reads or writes anything. */
function validateOptionValues(args) {
  nodeHeapOption(args['node-heap']);
  const limit = args.timeout;
  if (limit !== undefined && (!/^\d+$/.test(limit) || Number(limit) < 1 || Number(limit) > MAX_STOP_TIMEOUT_SECONDS))
    throw new Error(`--timeout must be an integer from 1 to ${MAX_STOP_TIMEOUT_SECONDS} seconds.`);
  if (args.port !== undefined) runtimePort(args.port);
  if (
    args['dataverse-port'] !== undefined &&
    (!/^\d+$/.test(args['dataverse-port']) || Number(args['dataverse-port']) > 65535)
  )
    throw new Error('--dataverse-port must be an integer from 0 to 65535.');
  assertValueChoices(args);
  if (args['startup-timeout'] === undefined) return;
  const timeout = Number(args['startup-timeout']);
  if (!/^\d+$/.test(args['startup-timeout']) || !Number.isSafeInteger(timeout) || timeout < 1000 || timeout > 600000)
    throw new Error(
      '--startup-timeout must be an integer from 1000 to 600000 milliseconds: the longest start-up silence allowed',
    );
}

function validateAllowedOptions(args, action, allowedOptions) {
  const allowed = new Set(allowedOptions);
  // Only command-line options are checked; a caller's own values (such as the startup progress) are not options.
  for (const option of Object.keys(args))
    if (Object.hasOwn(LENSE_OPTIONS, option) && !allowed.has(option))
      throw Object.assign(new Error(`--${option} is not supported by mirage ${action}`), {
        code: 'unsupported_option',
      });
}
