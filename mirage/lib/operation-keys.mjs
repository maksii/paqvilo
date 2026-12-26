// The keys and modes of operation settings: startup profiles, operation groups, the `operations` setting, companion
// services, pack defaults, runtime options and the administration API all refuse the same ones with the same words.
const OPERATION_KEY = /^(?:server-logic|cloud-flow|plugin-step):\S{1,250}$/;
const MODES = new Set(['placeholder', 'mock', 'exported', 'handler', 'disabled', 'clr']);

/** The spelling the operation catalogue uses: lower case, without braces. */
export const operationKey = (key) => String(key).replace(/[{}]/g, '').toLowerCase();

/** The key as messages name it. */
export const shownOperationKey = (key) => (key.length > 300 ? key.slice(0, 300) + '…' : key);

/** Why `key` cannot name an operation, or null. */
export const operationKeyProblem = (key) =>
  OPERATION_KEY.test(key) ? null : 'must start with cloud-flow:, plugin-step: or server-logic: and name one.';

/** Why an operation of this kind of `key` cannot have `mode`, or null. */
export function operationModeProblem(key, mode) {
  if (!MODES.has(mode)) return 'Operation mode must be placeholder, mock, exported, handler, disabled or clr.';
  const isStep = key.startsWith('plugin-step:');
  if (mode === 'clr' && !isStep) return 'CLR mode applies only to plugin steps.';
  if (mode === 'exported' && isStep)
    return 'Plugin steps do not use exported mode. Select clr for an explicitly trusted original .NET assembly, handler for a trusted project model, mock, or disabled.';
  return null;
}
