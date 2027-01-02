#!/usr/bin/env node
// paqvilo mirage reset: clears the local data of one site and keeps what was captured for it. Through the runtime when one
// runs, else in the state files. It never touches the sources.
import path from 'node:path';
import { reportResult } from '../lense/cli-contract.mjs';
import { plural } from '../lense/findings.mjs';
import { printable } from '../lense/printable.mjs';
import { startedAsProgram } from './cli-output.mjs';
import { runtimeCommand } from './runtime-command.mjs';
import { assertToolPaths } from './tool-options.mjs';

const POWER_PAGES = 'power-pages';

function heldError(stateFile, { pid, url, unknown }, why) {
  const who = [pid && `pid ${pid}`, url].filter(Boolean).join(', ');
  const uses = unknown ? 'may be in use by a Mirage that gave no answer or runs on another host' : 'is in use';
  const holder = who && ` (${who})`;
  return Object.assign(new Error(`The state ${stateFile} ${uses}${holder} and was not reset. ${why}`), {
    code: 'StateFileInUse',
  });
}

/** Resets through the running runtime, which rebuilds its state in place and keeps serving. */
async function resetRunning(stateFile, holder, kind, dryRun) {
  if (holder.unknown || !holder.url) throw heldError(stateFile, holder, 'Stop it, or wait until it has started.');
  if (kind !== POWER_PAGES)
    throw heldError(stateFile, holder, `A running ${kind} runtime cannot be reset. Stop it, then reset.`);
  if (!dryRun) {
    const { connectRuntime } = await import('./testing/runtime.mjs');
    await (await connectRuntime({ origin: holder.url })).reset({ keepCaptures: true });
  }
  return {
    stateFile,
    dryRun,
    via: 'runtime',
    runtime: holder.url,
    cleared: [{ file: stateFile, holds: 'records, local settings and file contents' }],
    kept: [],
    rows: {},
  };
}

const SELECTORS = ['project', 'site', 'config', 'env', 'repo', 'source-profile'];

/** What the options select, or null for a state file alone in a folder without a catalogue: its start had none either. */
async function selectionOf(values, toolSelection) {
  try {
    return await toolSelection(values);
  } catch (error) {
    if (error.code === 'CONFIG_NOT_FOUND' && values.state && !SELECTORS.some((name) => values[name])) return null;
    throw error;
  }
}

async function selected(values) {
  const { assertToolSelection, selectionLabel, selectionOptions, selectionStateFile, toolSelection } =
    await import('./lib/tool-selection.mjs');
  const { localStorageRoots } = await import('./lib/storage-settings.mjs');
  assertToolSelection(values);
  assertToolPaths('reset', values);
  const selection = await selectionOf(values, toolSelection);
  if (!selection) {
    const stateFile = path.resolve(values.state);
    return { label: path.basename(stateFile), kind: POWER_PAGES, stateFile, inMemory: false, storageRoots: [] };
  }
  const { runtime, providers, simulation } = selectionOptions(selection);
  const kind = runtime?.kind ?? POWER_PAGES;
  const stateFile = path.resolve(values.state ?? selectionStateFile(selection, kind));
  const { cfg, project } = selection;
  const { assertOwnState } = await import('./lib/site-input-files.mjs');
  await assertOwnState(
    stateFile,
    { configFile: cfg?.configFile },
    cfg?.mirageConfig,
    project,
    ...(project?.portals ?? []),
  );
  return {
    label: selectionLabel(selection),
    kind,
    stateFile,
    inMemory: simulation?.level === 'dry-run',
    storageRoots: localStorageRoots(providers, path.dirname(stateFile)),
  };
}

function text({ label, stateFile, dryRun, via, runtime, cleared, kept, rows, earlierState }) {
  if (!cleared.length) return [`${label}: nothing to reset. There is no local state at ${stateFile}.`];
  const counts = Object.values(rows);
  const total = counts.reduce((sum, count) => sum + count, 0);
  return [
    `${label}: ${dryRun ? 'a reset would clear' : 'cleared'}`,
    ...cleared.map(({ file, holds }) => `  ${file}  ${holds}`),
    ...(total ? [`Records: ${total} in ${plural(counts.length, 'table')} (--json lists them).`] : []),
    ...(earlierState
      ? [
          'An earlier Paqvilo wrote this state, and this release cannot read it: its saved scenarios, Dataverse registrations, users and captured page shell go too. Capture the shell again with paqvilo mirage capture-shell.',
          'Kept: captured stylesheets and web files, evidence, caches and keys.',
        ]
      : [
          'Kept: captured page shell, stylesheets and web files, evidence, caches, keys, saved scenarios, Dataverse registrations and users.',
        ]),
    ...kept.map(({ file, reason }) => `  ${file}  ${reason}`),
    ...(dryRun
      ? [`Nothing was changed (--dry-run): ${plural(cleared.length, 'path')} listed.`]
      : [
          via === 'runtime'
            ? `The runtime at ${runtime} keeps serving, with its startup preset applied again.`
            : 'The next start applies the startup preset again.',
        ]),
  ];
}

async function run({ values }, print) {
  const { label, kind, stateFile, storageRoots, inMemory } = await selected(values);
  const dryRun = values['dry-run'] === true;
  const { stateFileHolder } = await import('./lib/state-file-claim.mjs');
  const holder = await stateFileHolder(stateFile);
  let report;
  if (holder) report = await resetRunning(stateFile, holder, kind, dryRun);
  else {
    const { resetState } = await import('./lib/state-reset.mjs');
    report = { via: 'files', ...(await resetState({ stateFile, storageRoots, dryRun })) };
  }
  if (values.json) return print(JSON.stringify(reportResult({ command: 'reset', label, ...report }), null, 2));
  for (const line of text({ label, ...report })) print(printable(line));
  if (inMemory) print('This site runs with simulation level dry-run, which keeps its state in memory only.');
}

/** Runs `paqvilo mirage reset` with these arguments and resolves to its exit code. */
const runResetCommand = (args, streams) =>
  runtimeCommand('reset', run, args, { ...streams, allowPositionals: false, ownCode: true });

if (startedAsProgram(import.meta.url)) process.exitCode = await runResetCommand(process.argv.slice(2));
