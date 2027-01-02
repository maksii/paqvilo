// The command behind mirage/operations.mjs: finds the running runtime, lists its operations and changes their modes.
import { reportResult, unknownNameError } from '../lense/cli-contract.mjs';
import { printable } from '../lense/printable.mjs';
import { connect, runtimeCommand } from './runtime-command.mjs';
import { operationKey } from './lib/operation-keys.mjs';
import { checkOperationsSyntax } from './operations-options.mjs';
import { assertToolPaths } from './tool-options.mjs';

/** What chose a mode: the text of each `modeSource` a list and a receipt name. */
const SOURCE_TEXT = {
  state: 'runtime state',
  profile: 'startup profile',
  site: 'operations setting',
  pack: 'data pack',
  uploadedAssemblies: 'uploadedAssemblies setting',
  default: 'built-in default',
};

const modeSource = (item) =>
  item.configuration ? (item.configurationSource ?? 'state') : (item.defaultModeSource ?? 'default');

/** One operation as the command reports it. */
const operationEntry = (item) => ({
  key: item.key,
  kind: item.kind,
  name: item.name ?? null,
  mode: item.mode,
  modeSource: modeSource(item),
  ...(item.cases ? { cases: item.cases } : {}),
  configurable: item.configurable === true,
  unsupported: item.unsupported ? String(item.unsupported) : null,
  ...(item.kind === 'plugin-step' ? { uploadedAssembly: Boolean(item.uploadedAssemblyId) } : {}),
});

/**
 * The override that gives `item` this mode and keeps its mock answer, action choices and activation; null resets it. The
 * cases of a step go: the mode is for every record.
 */
function overrideOf(item, mode) {
  if (mode === 'default') return null;
  const { cases, ...kept } = item.configuration ?? {};
  return { ...kept, mode };
}

function namedOperation(items, key) {
  const wanted = operationKey(key);
  const item = items.find((entry) => entry.key === wanted);
  if (item) return item;
  throw unknownNameError(`Unknown operation ${JSON.stringify(key)}: this runtime has no operation with that key.`, {
    kind: 'operation',
    name: wanted,
    names: items.map((entry) => entry.key),
    next: ' Run paqvilo mirage operations list for the keys.',
  });
}

async function changeModes(client, key, { mode, 'uploaded-assemblies': uploadedAssemblies }) {
  let changes = null;
  if (key !== undefined) {
    const item = namedOperation(await client.operations(), key);
    changes = { [item.key]: overrideOf(item, mode) };
  }
  const { applied, skipped } = await client.setOperations(changes, { uploadedAssemblies });
  const now = new Map((await client.operations()).map((item) => [item.key, item]));
  return { applied: applied.map((change) => ({ ...change, modeSource: modeSource(now.get(change.key)) })), skipped };
}

function listLines({ operations }) {
  if (!operations.length) return ['No operations.'];
  const rows = operations.map((item) => [
    item.kind,
    item.mode,
    SOURCE_TEXT[item.modeSource],
    item.key,
    item.name ?? '',
  ]);
  const table = [['KIND', 'MODE', 'CHOSEN BY', 'KEY', 'NAME'], ...rows];
  // A step with cases: each case and its mode follow the table.
  const byRecord = operations
    .filter((item) => item.cases)
    .map((item) => {
      const cases = item.cases.map((entry) => `case ${entry.case} (${entry.condition}): ${entry.mode}`);
      cases.push(`otherwise: ${item.mode}`);
      return `${item.key} by record: ${cases.join('; ')}`;
    });
  const widths = table[0].map((_, column) => Math.max(...table.map((row) => row[column].length)));
  const lines = table.map((row) =>
    row
      .map((cell, column) => cell.padEnd(widths[column]))
      .join('  ')
      .trimEnd(),
  );
  return byRecord.length ? [...lines, '', ...byRecord] : lines;
}

function changeLines({ applied, skipped }) {
  if (!applied.length && !skipped.length) return ['No plug-in step runs an uploaded assembly; nothing changed.'];
  return [
    ...applied.map((item) => `${item.key}: ${item.mode} (${SOURCE_TEXT[item.modeSource]})`),
    ...skipped.map((item) => `${item.key}: not changed. ${item.reason}`),
  ];
}

async function run({ values, positionals }, print) {
  checkOperationsSyntax(positionals, values);
  assertToolPaths('operations', values);
  const [action, key] = positionals;
  const client = await connect(values);
  const listed = async () => {
    const items = (await client.operations()).filter((item) => !values.kind || item.kind === values.kind);
    return { operations: items.map(operationEntry) };
  };
  const result = action === 'list' ? await listed() : await changeModes(client, key, values);
  if (values.json) return print(JSON.stringify(reportResult({ command: action, origin: client.origin, ...result })));
  for (const line of action === 'list' ? listLines(result) : changeLines(result)) print(printable(line));
}

/** Runs `paqvilo mirage operations` with these arguments and resolves to its exit code: 0, or 1 for a failure. */
export const runOperationsCommand = (args, streams) => runtimeCommand('operations', run, args, streams);
