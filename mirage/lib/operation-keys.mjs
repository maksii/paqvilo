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

/** The messages whose steps can choose their mode per record (`cases`): each one writes or deletes the record it names. */
export const CASE_MESSAGES = new Set(['create', 'update', 'delete', 'createmultiple', 'updatemultiple']);

/** The cases of a step's entry, in the order they are tried. */
export const casesOf = (entry) => entry?.cases ?? [];

/** Every mode the catalogue item can run in: its own, which applies when no case matches, and those of its cases. */
export const possibleModes = (item) => [
  ...new Set([item.mode, ...casesOf(item.configuration).map((entry) => entry.mode)]),
];

/** What a case asks, as findings, traces and lists show it. It holds the configured text and never a value of a record. */
export const conditionText = ({ when, targetHas, targetLacks, message, stage }) =>
  [
    when && `when ${when}`,
    targetHas && `the Target has ${targetHas.join(', ')}`,
    targetLacks && `the Target lacks ${targetLacks.join(', ')}`,
    message && `message ${message}`,
    stage && `stage ${stage}`,
  ]
    .filter(Boolean)
    .join(' and ');

/** The cases of a step and its mode without one, in one line; empty for a step without cases. */
export const casesText = (item) => {
  const cases = casesOf(item.configuration);
  if (!cases.length) return '';
  return [
    ...cases.map((entry, index) => `case ${index + 1} (${conditionText(entry)}): ${entry.mode}`),
    `otherwise: ${item.mode}`,
  ].join('; ');
};
