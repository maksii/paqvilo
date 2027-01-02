// The model-driven apps of Solution sources as a report: what the shell of a runtime shows of them, and what it cannot.
// Nothing is judged here: every verdict and reason is the catalogue's (catalogue.mjs), which the runtime serves.
import { seed as seedStandardTables } from '../dataverse-standard.mjs';
import { assertKnownOptions } from '../known-options.mjs';
import { clientExtensionCatalogue } from '../model-driven-resources.mjs';
import { modelDrivenSettings } from '../model-driven-settings.mjs';
import { applySolutionData } from '../solution-data.mjs';
import { requiredArgument } from '../required-argument.mjs';
import { loadOrganizationSources } from '../solution-runtime-source.mjs';
import { emptyState } from '../state-import.mjs';
import { appCatalogue } from './catalogue.mjs';
import { subgridRefusal, viewRefusal } from './solution.mjs';
import { viewColumnPrerequisites } from './view-prerequisites.mjs';

const FORM = 60;
const VIEW = 26;
const TABLE = 1;
const bareId = (value) =>
  String(value ?? '')
    .replaceAll(/[{}]/g, '')
    .toLowerCase();

/** The forms or views an app shows of a table: those it names, or all of them when it names none of the table (app.mjs). */
function shownBy(app, type, items) {
  const named = new Set((app.components ?? []).filter((item) => item.type === type).map(({ id }) => bareId(id)));
  const matching = items.filter(({ id }) => named.has(bareId(id)));
  return matching.length ? matching : items;
}

const verdict = ({ supported, reason }) => ({ supported: supported !== false, ...(reason ? { reason } : {}) });

const refused = (reason) => (reason ? { supported: false, reason } : {});

const navigationItem = (item) => ({
  id: item.id,
  title: item.title,
  kind: item.kind ?? (item.entity ? 'table' : 'other'),
  ...(item.entity ? { table: item.entity } : {}),
  ...verdict(item),
});

const siteMap = (app) =>
  (app.navigation ?? []).map(({ id, title, groups }) => ({
    id,
    title,
    groups: groups.map((group) => ({ id: group.id, title: group.title, items: group.items.map(navigationItem) })),
  }));

const dashboardOf = ({ id, name, components }) => ({
  id,
  name,
  components: components.map((component) => ({
    name: component.name,
    kind: component.kind,
    ...(component.entity ? { table: component.entity } : {}),
    ...verdict(component),
  })),
});

const controlsOf = (form) =>
  (form.tabs ?? []).flatMap((tab) =>
    (tab.sections ?? []).flatMap((section) =>
      (section.fields ?? []).filter((field) => !field.spacer).map((field) => ({ tab, section, field })),
    ),
  );

function formOf(form, tables) {
  const controls = controlsOf(form);
  const unsupported = [];
  for (const { tab, section, field } of controls) {
    const reason = field.subgrid ? subgridRefusal(field.subgrid, tables) : field.reason;
    if (field.supported === false || reason)
      unsupported.push({
        control: field.name ?? field.sourceControl?.id ?? null,
        label: field.label ?? null,
        tab: tab.label ?? tab.id ?? null,
        section: section.label ?? section.name ?? null,
        reason,
      });
  }
  return {
    id: form.id,
    name: form.name,
    ...(form.source === 'generated' ? { generated: true } : {}),
    tabs: form.tabs?.length ?? 0,
    controls: controls.length,
    scripts: form.hasScripts === true,
    unsupported,
  };
}

const viewOf = (view, entity) => ({
  id: view.id,
  name: view.name,
  default: view.isDefault === true,
  ...(view.source === 'generated' ? { generated: true } : {}),
  columns: (view.fields ?? []).map((field) => field.name ?? field),
  ...refused(viewRefusal(view, entity)),
});

// A table of the platform that no source describes: the local organization serves it with its standard columns.
const isStandard = (name, { metadata, mappings }) =>
  !Object.hasOwn(metadata.entities ?? {}, name) && mappings[name]?.standardTable === true;

function tableOf(app, name, tables, sources) {
  const table = Object.hasOwn(tables, name) ? tables[name] : null;
  if (!table) return { name, imported: false, forms: [], views: [], commands: [] };
  return {
    name,
    label: table.label ?? name,
    imported: !isStandard(name, sources),
    ...(isStandard(name, sources) ? { standard: true } : {}),
    columns: Object.keys(table.fields).length,
    forms: shownBy(app, FORM, table.forms).map((form) => formOf(form, tables)),
    views: shownBy(app, VIEW, table.views).map((view) => viewOf(view, name)),
    commands: table.commands.map((command) => ({ id: command.id, label: command.label ?? null, ...verdict(command) })),
  };
}

/** The tables an app names as components or opens from its site map, in that order. */
function tableNames(app) {
  const components = (app.components ?? []).filter(({ type }) => type === TABLE).map(({ entity }) => entity);
  const opened = (app.navigation ?? []).flatMap(({ groups }) =>
    groups.flatMap(({ items }) => items.map(({ entity }) => entity)),
  );
  return [...new Set([...components, ...opened].filter(Boolean))];
}

const isUnsupported = ({ supported }) => !supported;

function unsupportedOfTable({ name: table, imported, standard, forms, views, commands }, add) {
  if (!imported && !standard) add('table', [], table, { table, reason: 'This table has no imported metadata.' });
  for (const form of forms)
    for (const { control, label, tab, section, reason } of form.unsupported)
      add('form-control', [form.name, tab, section], label ?? control, { table, reason });
  for (const { id, name, reason } of views.filter(({ supported }) => supported === false))
    add('view', [], name || id, { table, reason });
  for (const { id, label, reason } of commands.filter(isUnsupported))
    add('command', [], label ?? id, { table, reason });
}

/** Every part of an app that the local shell does not support, each with where it is and why. */
function unsupportedParts({ siteMap: areas, dashboards, tables }, viewGaps) {
  const parts = [];
  const add = (kind, where, name, { reason, ...rest }) =>
    parts.push({ kind, where: where.filter(Boolean).join(' / '), name, reason, ...rest });
  for (const area of areas)
    for (const group of area.groups)
      for (const item of group.items.filter(isUnsupported))
        add('site-map', [area.title, group.title], item.title ?? item.id, { reason: item.reason });
  for (const dashboard of dashboards)
    for (const { name, reason } of dashboard.components.filter(isUnsupported))
      add('dashboard', [dashboard.name], name, { reason });
  for (const table of tables) unsupportedOfTable(table, add);
  for (const gap of viewGaps)
    add('view-column', [gap.viewName ?? gap.view], `${gap.entity}.${gap.column}`, {
      table: gap.table,
      reason: 'The view names a column that the sources do not describe.',
    });
  return parts;
}

function appOf(app, tables, gaps, sources) {
  const report = {
    id: app.id,
    uniqueName: app.uniqueName ?? null,
    name: app.name ?? app.uniqueName ?? app.id,
    siteMap: siteMap(app),
    dashboards: app.dashboards.map(dashboardOf),
    tables: tableNames(app).map((name) => tableOf(app, name, tables, sources)),
  };
  const unsupported = unsupportedParts(
    report,
    gaps.filter((gap) => gap.app === (app.uniqueName ?? app.id)),
  );
  const sum = (count) => report.tables.reduce((total, table) => total + count(table), 0);
  const items = report.siteMap.flatMap(({ groups }) => groups.flatMap((group) => group.items));
  return {
    ...report,
    unsupported,
    counts: {
      areas: report.siteMap.length,
      pages: items.length,
      dashboards: report.dashboards.length,
      tables: report.tables.length,
      forms: sum(({ forms }) => forms.length),
      views: sum(({ views }) => views.length),
      commands: sum(({ commands }) => commands.length),
      unsupported: unsupported.length,
    },
  };
}

/** The canvas apps that custom pages can open, or null when the canvas host is switched off. */
async function canvasNames(canvas, inventory, projectRoot, diagnostics) {
  if (canvas?.enabled === false) return null;
  const packed = inventory.filter(({ component, name }) => component === 'canvasapp' && name);
  if (!canvas?.sources?.length) return packed.map(({ name }) => name);
  const { readCanvasSources } = await import('../canvas-source.mjs');
  const own = await readCanvasSources(canvas.sources, { projectRoot });
  diagnostics.push(...own.diagnostics);
  return [...packed, ...own.records].map(({ name }) => name);
}

/**
 * The model-driven apps of these Solution sources: for each its site map, dashboards, tables with forms, views and
 * commands, and the parts that a local runtime does not support, with the reason. It reads local files only and starts
 * nothing. The verdicts are those of the shell that a runtime with the same settings serves.
 */
export async function modelDrivenInventory(
  {
    solutionRoots,
    solutionOrder = 'derived',
    analysisLimits,
    lcid = 1033,
    modelDriven,
    canvas = null,
    projectRoot = process.cwd(),
    ...unknown
  } = requiredArgument('modelDrivenInventory({ solutionRoots })', 'the Solution folders'),
) {
  assertKnownOptions('modelDrivenInventory(options)', unknown, [
    'solutionRoots',
    'solutionOrder',
    'analysisLimits',
    'lcid',
    'modelDriven',
    'canvas',
    'projectRoot',
  ]);
  const settings = modelDrivenSettings(modelDriven, 'modelDriven', projectRoot);
  const diagnostics = [];
  const { scan, metadata, solutionData, clientResources, inventory } = await loadOrganizationSources({
    solutionRoots,
    solutionOrder,
    analysisLimits,
    lcid,
    modelDriven: settings,
    projectRoot,
    diagnostic: (entry) => diagnostics.push(entry),
  });
  // A root that cannot be read has no apps to show, so its finding is the only sign of them.
  diagnostics.unshift(...scan.diagnostics);
  const state = applySolutionData(emptyState(), solutionData, { webApiTables: Object.keys(solutionData.mappings) });
  // As the organization of a runtime does at its start: an app can show tables that no Solution exports.
  const { mappings } = seedStandardTables({ state });
  const catalogue = appCatalogue({
    metadata,
    mappings,
    clientExtensions: clientExtensionCatalogue(clientResources, settings),
    canvasApps: await canvasNames(canvas, inventory, projectRoot, diagnostics),
  });
  const gaps = viewColumnPrerequisites({ metadata, mappings });
  return {
    apps: catalogue.apps.map((app) => appOf(app, catalogue.tables, gaps, { metadata, mappings })),
    // What no app has in the local shell, whatever its sources say.
    unsupportedFeatures: Object.keys(catalogue.capabilities).filter((name) => catalogue.capabilities[name] === false),
    diagnostics,
  };
}
