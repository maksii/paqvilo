// The command behind mirage/operations.mjs: finds the running runtime, lists its operations and changes their modes.
import { helpText, reportResult, unknownNameError } from '../lense/cli-contract.mjs';
import { printable } from '../lense/printable.mjs';
import { reportCliError } from './cli-output.mjs';
import { operationKey } from './lib/operation-keys.mjs';
import { checkOperationsSyntax } from './operations-options.mjs';
import { assertToolPaths, parseToolCommand } from './tool-options.mjs';
import { mirageToolHelp } from './tool-registry.mjs';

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
  configurable: item.configurable === true,
  unsupported: item.unsupported ? String(item.unsupported) : null,
  ...(item.kind === 'plugin-step' ? { uploadedAssembly: Boolean(item.uploadedAssemblyId) } : {}),
});

/** The running runtime that --origin, --project or the options of a catalogue site select. */
export async function connect({ origin, project, ...selection }) {
  const { connectRuntime } = await import('./testing/runtime.mjs');
  if (origin || project) return connectRuntime({ origin, project });
  const { standaloneSiteOrigin } = await import('./lib/site-runtime.mjs');
  const { config, site, env, repo, 'source-profile': sourceProfile } = selection;
  return connectRuntime({ origin: await standaloneSiteOrigin(selection), config, site, env, repo, sourceProfile });
}

/** The override that gives `item` this mode and keeps its mock answer, action choices and activation; null resets it. */
const overrideOf = (item, mode) => (mode === 'default' ? null : { ...item.configuration, mode });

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
  const widths = table[0].map((_, column) => Math.max(...table.map((row) => row[column].length)));
  return table.map((row) =>
    row
      .map((cell, column) => cell.padEnd(widths[column]))
      .join('  ')
      .trimEnd(),
  );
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

/** The exit code of a command that asks a running runtime: 0, or 1 for a failure, which is reported. */
export async function runtimeCommand(name, run, args, { stdout = process.stdout, stderr = process.stderr } = {}) {
  try {
    const parsed = parseToolCommand(name, args, { allowPositionals: true });
    const print = (line) => stdout.write(`${line}\n`);
    if (parsed.values.help) print(helpText(mirageToolHelp(name), parsed.values.json).trimEnd());
    else await run(parsed, print);
    return 0;
  } catch (error) {
    // The runtime words its own refusals; the client's text only adds the HTTP status to them.
    const refusal = error.response?.error?.message;
    reportCliError(refusal ? Object.assign(new Error(refusal), { code: error.code }) : error, { args, stdout, stderr });
    return 1;
  }
}

/** Runs `paqvilo mirage operations` with these arguments and resolves to its exit code: 0, or 1 for a failure. */
export const runOperationsCommand = (args, streams) => runtimeCommand('operations', run, args, streams);
