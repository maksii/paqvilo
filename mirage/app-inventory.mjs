#!/usr/bin/env node
// paqvilo mirage app-inventory: the model-driven apps of the configured Solutions, and what the local runtime does not
// support of them. Reads local files only and changes nothing.
import { reportResult, unknownNameError } from '../lense/cli-contract.mjs';
import { plural } from '../lense/findings.mjs';
import { printable } from '../lense/printable.mjs';
import { startedAsProgram } from './cli-output.mjs';
import { runtimeCommand } from './runtime-command.mjs';
import { assertToolPaths } from './tool-options.mjs';

/** Rows as aligned columns, indented by two spaces. */
function columns(rows) {
  const widths = rows.reduce((widest, cells) => cells.map((cell, i) => Math.max(cell.length, widest[i] ?? 0)), []);
  return rows.map(
    (cells) =>
      '  ' +
      cells
        .map((cell, i) => cell.padEnd(widths[i]))
        .join('  ')
        .trimEnd(),
  );
}

const siteMapRows = (siteMap) =>
  siteMap.flatMap((area) =>
    area.groups.flatMap((group) =>
      group.items.map((item) => [
        [area.title, group.title, item.title ?? item.id].filter(Boolean).join(' / '),
        item.table ?? item.kind,
        item.supported ? '' : 'not supported',
      ]),
    ),
  );

const tableNote = ({ imported, standard }) => {
  if (imported) return '';
  return standard ? 'standard table, not in the sources' : 'not imported';
};

const tableRows = (tables) =>
  tables.map((table) => [
    table.name,
    plural(table.forms.length, 'form'),
    plural(table.views.length, 'view'),
    plural(table.commands.length, 'command'),
    tableNote(table),
  ]);

function section(title, rows) {
  return rows.length ? [title, ...columns(rows)] : [];
}

function appText({ name, uniqueName, siteMap, dashboards, tables, unsupported }) {
  return [
    uniqueName && uniqueName !== name ? `${name} (${uniqueName})` : name,
    ...section('Site map', siteMapRows(siteMap)),
    ...section(
      'Dashboards',
      dashboards.map(({ name: dashboard, components }) => [dashboard, plural(components.length, 'component')]),
    ),
    ...section('Tables', tableRows(tables)),
    ...section(
      `Not supported locally (${unsupported.length})`,
      unsupported.map(({ kind, table, where, name: part, reason }) => [
        kind,
        [table, where, part].filter(Boolean).join(' / '),
        reason ?? '',
      ]),
    ),
    '',
  ];
}

function selectedApps(apps, wanted) {
  if (wanted === undefined) return apps;
  const key = wanted.toLowerCase();
  const found = apps.filter(({ id, uniqueName, name }) =>
    [id, uniqueName, name].some((value) => value?.toLowerCase() === key),
  );
  if (found.length) return found;
  throw unknownNameError(`Unknown model-driven app ${JSON.stringify(wanted)}.`, {
    kind: 'app',
    name: wanted,
    names: apps.map(({ uniqueName, id }) => uniqueName ?? id),
  });
}

async function run({ values }, print) {
  const { assertToolSelection, selectionLabel, selectionOptions, toolSelection } =
    await import('./lib/tool-selection.mjs');
  assertToolSelection(values);
  assertToolPaths('app-inventory', values);
  const selection = await toolSelection(values);
  const { solutionRoots, solutionOrder, analysisLimits, modelDriven, canvas, projectRoot, project } =
    selectionOptions(selection);
  const { modelDrivenInventory } = await import('./lib/model-driven/inventory.mjs');
  const inventory = await modelDrivenInventory({
    solutionRoots,
    solutionOrder,
    analysisLimits,
    lcid: project?.lcid ?? selection.cfg?.mirageConfig.dataverse?.localeId,
    modelDriven,
    canvas,
    projectRoot,
  });
  const apps = selectedApps(inventory.apps, values.app);
  const unsupported = apps.reduce((total, { counts }) => total + counts.unsupported, 0);
  const unread = inventory.diagnostics.filter(({ severity }) => severity === 'error');
  // A selected root that holds no Solution is a warning, as it is at a start.
  const empty = inventory.diagnostics.filter(({ severity, root }) => root && severity !== 'error');
  const ok = !unread.length && !(values.strict && (unsupported || empty.length));
  const label = selectionLabel(selection);
  if (values.json) {
    print(JSON.stringify(reportResult({ command: 'app-inventory', label, ...inventory, apps }, ok), null, 2));
    return ok ? 0 : 1;
  }
  const lines = [
    `Model-driven apps of ${label}: ${apps.length}`,
    '',
    ...apps.flatMap(appText),
    ...unread.map(({ code, message }) => `ERROR [${code}] ${message}`),
    ...empty.map(({ code, message }) => `WARNING [${code}] ${message}`),
    `${plural(unsupported, 'part')} not supported locally. No app has: ${inventory.unsupportedFeatures.join(', ')}.`,
  ];
  for (const line of lines) print(printable(line));
  return ok ? 0 : 1;
}

/** Runs `paqvilo mirage app-inventory` with these arguments and resolves to its exit code. */
const runAppInventoryCommand = (args, streams) =>
  runtimeCommand('app-inventory', run, args, { ...streams, allowPositionals: false, ownCode: true });

if (startedAsProgram(import.meta.url)) process.exitCode = await runAppInventoryCommand(process.argv.slice(2));
