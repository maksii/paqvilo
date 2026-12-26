import { EXTENSIONS } from './dataverse-extensions.mjs';
import {
  install as installCustomApis,
  describeCustomApis,
  parseCustomApiFiles,
  parseFxExpressionFiles,
  prepareCustomApiRuntimes,
} from './dataverse-customapi.mjs';
import { parseDuplicateRuleXml } from './dataverse-duplicates.mjs';
import { solutionLayerFiles } from './solution-content-fingerprint.mjs';
import { isManagedLayer } from './solution-managed-source.mjs';
import { readSolutionWorkflows, workflowExtension } from './dataverse-workflows.mjs';
import { solutionPluginExtension } from './dataverse-plugin-registration.mjs';
import { addonHandlerExtension, withUnchangedMetadata } from './dataverse-addon-common.mjs';
import { isDeepStrictEqual } from 'node:util';
import { parseSolutionXml, descendants, child, childText } from './solution-xml.mjs';
import { uuidV5 } from './dataverse-security.mjs';

// Source-owned row ids per table (state.dataverse.sourceSeeded): what the last seed wrote, so a later seed removes the rows
// whose source definition is gone. It lives in state, so a rolled-back transaction restores it with the rows.
const seededOf = (store) => ((store.state.dataverse ??= {}).sourceSeeded ??= {}); // NOSONAR: preserve proxy access and assignment order
const idKey = (value) =>
  String(value ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();

// One row per id: the later layer's row wins, as for tables. A component that a managed Solution has stays managed.
function layeredRows(list, idColumn) {
  const rows = new Map();
  for (const row of list) {
    const id = idKey(row[idColumn]);
    rows.set(id, rows.get(id)?.ismanaged ? { ...row, ismanaged: true } : row);
  }
  return [...rows.values()];
}
const layered = (rows) =>
  Object.fromEntries(Object.entries(rows).map(([logical, list]) => [logical, layeredRows(list, `${logical}id`)]));
const marked = (rows, managed) => rows.map((row) => ({ ...row, ismanaged: managed }));

function seedLogicalRows(store, seeded, logical, rows) {
  // An explicitly declared normalized schema snapshot owns the entire operation table, including an empty array representing deletion.
  // Source defaults must not resurrect or replace those authored rows.
  if (store.storageAdapter?.schemaRecordsAuthoritative?.(logical)) return null;
  // fxexpression is a standard table: nothing to write or remove while the Solution has none and none was seeded.
  if (!store.state.mappings[logical] && !rows.length && !seeded[logical]?.length) return null;
  store.state.tables[logical] ??= [];
  const idColumn = store.state.mappings[logical]?.idColumn ?? `${logical}id`,
    table = () => store.tableRows(logical);
  const next = new Set(rows.map((row) => idKey(row[idColumn])));
  const counts = { added: 0, changed: 0, removed: 0 };
  for (const id of seeded[logical] ?? []) {
    if (next.has(id)) continue;
    const index = table().findIndex((item) => idKey(item[idColumn]) === id);
    if (index >= 0) {
      store.removeRow(logical, table(), index);
      counts.removed += 1;
    }
  }
  for (const row of rows) {
    const index = table().findIndex((item) => idKey(item[idColumn]) === idKey(row[idColumn]));
    if (index >= 0) {
      if (isDeepStrictEqual(table()[index], row)) continue;
      store.removeRow(logical, table(), index);
      counts.changed += 1;
    } else counts.added += 1;
    store.insertRow(logical, table(), structuredClone(row));
  }
  seeded[logical] = [...next];
  return counts;
}

function parseCatalogSource(file, { text, diagnostic }) {
  try {
    return parseSolutionXml(text(file), { recover: true });
  } catch (error) {
    diagnostic({ code: 'SOLUTION_CATALOG_UNREADABLE', source: file.name, message: error.message });
    return null;
  }
}

function appendCatalogFile(file, context) {
  const root = parseCatalogSource(file, context),
    node = root?.name === 'catalog' ? root : root && descendants(root, 'catalog')[0];
  if (!node?.attrs.uniquename) return;
  const parent = childText(child(node, 'parentcatalogid'), 'uniquename');
  context.rows.catalog.push({
    catalogid: context.idOf(node.attrs.uniquename),
    uniquename: node.attrs.uniquename,
    name: childText(node, 'name') ?? node.attrs.uniquename,
    displayname: child(node, 'displayname')?.attrs.default ?? childText(node, 'displayname') ?? null,
    description: child(node, 'description')?.attrs.default ?? childText(node, 'description') ?? null,
    parentcatalogid: parent ? context.idOf(parent) : null,
  });
}

function catalogApiId(customapis, name) {
  return (
    customapis.find((row) => String(row.uniquename).toLowerCase() === String(name ?? '').toLowerCase())?.customapiid ??
    null
  );
}

function appendCatalogAssignment(node, context) {
  const a = node.attrs,
    type = String(a.objectidtype ?? a.objecttypeid ?? '').toLowerCase(),
    catalog = a['catalogid.uniquename'];
  const objectName = a['object.uniquename'] ?? a['object.logicalname'] ?? a['object.workflowid'] ?? null;
  if (!catalog || !objectName) return;
  let object = null;
  if (type === 'customapi') object = catalogApiId(context.customapis, objectName);
  else if (type === 'workflow') object = String(objectName).replace(/[{}]/g, '').toLowerCase();
  context.rows.catalogassignment.push({
    catalogassignmentid: uuidV5(
      context.NS,
      'catalogassignment:' + catalog.toLowerCase() + ':' + type + ':' + String(objectName).toLowerCase(),
    ),
    catalogid: context.idOf(catalog),
    name: childText(node, 'name') ?? objectName,
    objectidtype: type || null,
    object,
    objectname: objectName,
  });
}

function appendCatalogAssignmentFile(file, context) {
  const root = parseCatalogSource(file, context);
  let nodes = [];
  if (root) {
    if (root.name === 'catalogassignment') nodes = [root];
    else nodes = descendants(root, 'catalogassignment');
  }
  for (const node of nodes) appendCatalogAssignment(node, context);
}

function readSolutionCatalogs(layers, customapis, { folderFiles, text, diagnostic }) {
  const rows = { catalog: [], catalogassignment: [] },
    NS = '6ba7b811-9dad-11d1-80b4-00c04fd430c8',
    idOf = (name) => uuidV5(NS, 'catalog:' + String(name).toLowerCase()),
    context = { rows, NS, idOf, customapis, text, diagnostic };
  for (const { files } of folderFiles(layers, /^catalogs$/i))
    for (const file of files.filter((item) => /^[^/]+\/[^/]+\/catalog\.xml$/i.test(item.name)))
      appendCatalogFile(file, context);
  for (const { files } of folderFiles(layers, /^assets$/i))
    for (const file of files.filter((item) => /^[^/]+\/catalogassignments\.xml$/i.test(item.name)))
      appendCatalogAssignmentFile(file, context);
  return layered(rows);
}

/**
 * Read-only Solution/trusted-pack composition shared by every runtime host. layers and plugins are values or getters over the
 * current sources. The returned extension list carries refresh(): it re-reads the layers and re-registers custom APIs,
 * duplicate rules, classic workflow definitions and activations and plug-in registrations from the current sources in one
 * store transaction (additions, changes and deletions), then reports SOURCE_EXTENSIONS_REFRESHED with the changes.
 */
export async function sourceOrganizationExtensions({
  layers = [],
  plugins,
  customApis = new Map(),
  pluginHandlers = new Map(),
  pluginRuntimes = new Map(),
  pluginRuntimeCache = new Map(),
  prepareRuntime,
  workflowHandlers = new Map(),
  workflowOverrides = () => ({}),
  cloudFlow,
  diagnostic = () => {},
  addonHandlers = new Map(),
  timeoutMs = () => 120000,
  // clr or placeholder: whether a custom API main operation on uploaded assembly bytes runs them (organization-host).
  uploadedAssemblies = 'clr',
  base = EXTENSIONS,
  // The portal's own origin once it listens, or null: the Send Invitation email links to it.
  portalOrigin = () => null,
} = {}) {
  const layersOf = () => (typeof layers === 'function' ? layers() : layers) ?? [];
  const pluginsOf = () => (typeof plugins === 'function' ? plugins() : plugins);
  // Files of one top-level folder of each distinct layer, from a directory or a Solution ZIP (solutionLayerFiles), and
  // whether that is a managed Solution.
  const folderFiles = (layers, folder) =>
    [...new Map(layers.filter((layer) => layer?.dir).map((layer) => [layer.dir, layer])).values()].map((layer) => {
      try {
        return { files: solutionLayerFiles(layer, folder), managed: isManagedLayer(layer) };
      } catch (error) {
        diagnostic({ code: 'SOLUTION_LAYER_COMPONENTS_UNREADABLE', source: layer.dir, message: error.message });
        return { files: [], managed: false };
      }
    });
  const text = (file) => file.read().toString('utf8');
  // Custom APIs of the Solution sources: a customapis folder at each layer's root (parseCustomApiFiles reads its files).
  // A customapi.xml may name an fxexpression of the fxexpressions folder (a Dataverse Function defined in the Solution).
  const relative = (files) =>
    files
      .filter((file) => /\.xml$/i.test(file.name))
      .map((file) => ({ path: file.name.slice(file.name.indexOf('/') + 1), text: text(file) }));
  const readSolutionCustomApis = (layers) => {
    const { fxexpression } = layered({
      fxexpression: folderFiles(layers, /^fxexpressions$/i).flatMap(({ files, managed }) =>
        marked(parseFxExpressionFiles(relative(files)).fxexpression, managed),
      ),
    });
    const rows = { fxexpression, customapi: [], customapirequestparameter: [], customapiresponseproperty: [] };
    for (const { files, managed } of folderFiles(layers, /^customapis$/i)) {
      const parsed = parseCustomApiFiles(relative(files), { fxexpressions: fxexpression });
      for (const logical of Object.keys(parsed)) rows[logical].push(...marked(parsed[logical], managed));
    }
    return layered(rows);
  };
  // Duplicate rules of the Solution sources: duplicaterules/<rule>/duplicaterule.xml at each layer's root. A rule's file holds
  // all its conditions, so the later layer's file replaces the rule with its conditions.
  const readSolutionDuplicateRules = (layers) => {
    const rules = new Map();
    for (const { files, managed } of folderFiles(layers, /^duplicaterules$/i)) {
      for (const file of files.filter((item) => /^[^/]+\/[^/]+\/duplicaterule\.xml$/i.test(item.name))) {
        const parsed = parseDuplicateRuleXml(text(file));
        const id = parsed.duplicaterule.duplicateruleid;
        const ismanaged = managed || rules.get(id)?.duplicaterule.ismanaged === true;
        rules.set(id, {
          duplicaterule: { ...parsed.duplicaterule, ismanaged },
          duplicaterulecondition: marked(parsed.duplicaterulecondition, ismanaged),
        });
      }
    }
    const parsed = [...rules.values()];
    return {
      duplicaterule: parsed.map((rule) => rule.duplicaterule),
      duplicaterulecondition: parsed.flatMap((rule) => rule.duplicaterulecondition),
    };
  };
  // Catalogs and catalog assignments of the Solution sources ("When an action is performed" lists the actions of a Catalog and a
  // Category): catalogs/<uniquename>/catalog.xml and the catalogassignments.xml file of the Assets folder
  // (https://learn.microsoft.com/power-apps/developer/data-platform/catalog-catalogassignment#create-catalog-and-catalog-assignments-by-editing-solution-files).
  // A custom API assignment's object is the customapiid of that unique name among the Solution's custom APIs.
  // Guessed: the exported file layout beyond the Learn examples (the Assets folder name's case, a catalog.xml that is the
  // root element itself or wrapped); row ids are name-derived UUIDs (uuidV5), not the exported ids.
  const read = async () => {
    const current = layersOf(),
      apis = readSolutionCustomApis(current);
    return {
      rows: {
        ...apis,
        ...readSolutionDuplicateRules(current),
        ...readSolutionCatalogs(current, apis.customapi, { folderFiles, text, diagnostic }),
      },
      facts: await readSolutionWorkflows(current, { diagnostic }),
    };
  };
  let sources = await read();

  // Writes the Solution's custom API and duplicate rule rows (insert or replace by id) and removes the rows an earlier seed
  // wrote whose definition is gone. Runs inside the caller's transaction; returns { table: { added, changed, removed } }.
  const seedRows = (api, solutionRows) => {
    const { store } = api,
      seeded = seededOf(store),
      changes = {};
    withUnchangedMetadata(api, () => {
      for (const [logical, rows] of Object.entries(solutionRows)) {
        const counts = seedLogicalRows(store, seeded, logical, rows);
        if (counts !== null) changes[logical] = counts;
      }
    });
    return changes;
  };
  // Seeds the customapi tables (dataverseOnly mappings) and the Solution's custom API and duplicate rule rows. install and reset both run it:
  // reset runs inside the change queue, so the customapi install gets a direct change instead of the queued one.
  let installedApi = null,
    syncCustomApis = () => {};
  const customApiExtension = {
    name: 'customapi',
    describe: (api) => describeCustomApis(api),
    async install(api) {
      installedApi = api;
      const installation = installCustomApis(
        { ...api, change: (fn) => fn() },
        {
          handlers: customApis,
          pluginTypes: pluginHandlers,
          pluginRuntimes,
          runtimes: pluginRuntimeCache,
          prepareRuntime,
          timeoutMs: timeoutMs,
          uploadedAssemblies,
          // The workflow extension, which installs later, runs the designer steps of a custom process action.
          processActionSteps: (request) => api.processActionSteps?.(request),
        },
      );
      syncCustomApis = installation.sync;
      await installation.ready;
      await api.store.transact(() => {
        seedRows(api, sources.rows);
      });
      syncCustomApis();
      await prepareCustomApiRuntimes(api);
    },
    async reset(api) {
      await customApiExtension.install(api);
    },
  };
  const plugin = solutionPluginExtension(pluginsOf);
  const workflow = workflowExtension({
    uploadedAssemblies,
    pluginRuntimeCache,
    facts: () => sources.facts,
    handlers: workflowHandlers,
    overrides: workflowOverrides,
    cloudFlow,
    diagnostic,
    portalOrigin,
  });
  const list = [...base, customApiExtension, plugin, workflow, addonHandlerExtension(addonHandlers, { diagnostic })];
  // Refuses custom API and duplicate rule sources that refresh() could not read; registers nothing.
  Object.defineProperty(list, 'check', {
    enumerable: false,
    value: (candidates = []) => {
      readSolutionCustomApis(candidates);
      readSolutionDuplicateRules(candidates);
    },
  });
  Object.defineProperty(list, 'refresh', {
    enumerable: false,
    /** Re-registers the source modules from the current sources; null before install. A failure leaves the previous registrations. */
    value: async () => {
      if (!installedApi) return null;
      const api = installedApi,
        next = await read();
      const previous = sources;
      const changes = await api.store.transact(() => {
        // A caller's transaction can still fail after this one: what a later reset installs then follows the restored rows.
        api.store.onRollback(() => {
          sources = previous;
          workflow.index(api);
          prepareCustomApiRuntimes(api).catch((error) =>
            diagnostic({ code: 'PLUGIN_CLR_PREPARATION_FAILED', message: error.message }),
          );
        });
        return { ...seedRows(api, next.rows), ...plugin.sync(api), ...workflow.sync(api, next.facts) };
      });
      sources = next;
      syncCustomApis();
      await prepareCustomApiRuntimes(api, { refresh: true });
      const changed = Object.fromEntries(
        Object.entries(changes).filter(([, counts]) => counts.added || counts.changed || counts.removed),
      );
      diagnostic({
        code: 'SOURCE_EXTENSIONS_REFRESHED',
        severity: 'info',
        changes: changed,
        message: Object.keys(changed).length
          ? `Re-registered Solution source modules: ${Object.entries(changed)
              .map(([table, counts]) => `${table} +${counts.added} ~${counts.changed} -${counts.removed}`)
              .join(', ')}.`
          : 'Solution source modules are unchanged.',
      });
      return changed;
    },
  });
  return list;
}
