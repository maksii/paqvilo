// What `paqvilo mirage operations` accepts: its actions, choices and the options that belong together.
import { unknownNameError } from '../lense/cli-contract.mjs';
import { operationKey } from './lib/startup-profiles.mjs';
import { TOOL_ACTIONS } from './tool-options.mjs';
import { mirageToolUsage } from './tool-registry.mjs';

const KINDS = ['cloud-flow', 'plugin-step', 'server-logic'];
const MODES = ['placeholder', 'mock', 'exported', 'handler', 'disabled', 'clr', 'default'];
const UPLOADED_MODES = ['clr', 'placeholder', 'default'];
const SELECTORS = ['config', 'site', 'env', 'repo', 'source-profile'];

function checkChoice(option, value, names, kind) {
  if (value === undefined || names.includes(value)) return;
  throw unknownNameError(`${option} must be one of ${names.join(', ')}; got ${JSON.stringify(value)}.`, {
    kind,
    name: value,
    names,
  });
}

function checkList(rest, values) {
  if (rest.length) throw new Error(`Unexpected argument "${rest[0]}"; operations list takes options only.`);
  for (const name of ['mode', 'uploaded-assemblies'])
    if (values[name] !== undefined) throw new Error(`--${name} is supported only by operations set.`);
}

function checkSet([key, ...extra], values) {
  const { mode, kind, 'uploaded-assemblies': uploaded } = values;
  if (extra.length) throw new Error(`Unexpected argument "${extra[0]}"; operations set takes one operation key.`);
  if (key === undefined && mode === undefined && uploaded === undefined)
    throw new Error('operations set needs KEY --mode MODE, --uploaded-assemblies MODE or both.');
  if ((key === undefined) !== (mode === undefined))
    throw new Error('operations set changes one operation with KEY and --mode MODE together.');
  if (kind && key !== undefined && !operationKey(key).startsWith(`${kind}:`))
    throw new Error(`The operation ${JSON.stringify(key)} is not of the kind ${kind}.`);
  if (kind && uploaded !== undefined && kind !== 'plugin-step')
    throw new Error('--uploaded-assemblies changes plugin steps only; leave out --kind or pass --kind plugin-step.');
}

/** Refuses an invocation that no runtime could answer, before one is looked for. */
export function checkOperationsSyntax([action, ...rest], values) {
  if (action === undefined) throw new Error(mirageToolUsage('operations'));
  if (!TOOL_ACTIONS.operations.includes(action))
    throw unknownNameError(`Unknown operations action "${action}"; use list or set.`, {
      kind: 'action',
      name: action,
      names: TOOL_ACTIONS.operations,
    });
  checkChoice('--kind', values.kind, KINDS, 'kind');
  checkChoice('--mode', values.mode, MODES, 'mode');
  checkChoice('--uploaded-assemblies', values['uploaded-assemblies'], UPLOADED_MODES, 'mode');
  if (action === 'list') checkList(rest, values);
  else checkSet(rest, values);
  const selector = SELECTORS.find((name) => values[name] !== undefined);
  if (selector && (values.origin || values.project))
    throw new Error(`Use --origin, --project or the catalogue site; --${selector} selects a catalogue site.`);
  if (values.origin && values.project) throw new Error('Use either --origin or --project.');
}
