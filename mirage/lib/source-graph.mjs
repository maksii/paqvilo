import { assertKnownOptions } from './known-options.mjs';
import { canvasRenderingGaps } from './canvas-rendering.mjs';
// Read-only index over the sources the existing loaders already produced (Solution scan, schema, metadata, workflows,
// optional portal). Nothing is re-read or rewritten; consumers ask the graph which source of a component is in effect
// and what a run still requires.
import { createHash } from 'node:crypto';
import { COMPONENT_BY_TYPE, currentInventory, inventoryVariants } from './solution-inventory.mjs';
import { loadOrganizationSources } from './solution-runtime-source.mjs';
import { loaderFindings } from './solution-schema.mjs';
import { pcfAdmission } from './model-driven/pcf-runtime.mjs';
import { portalPcfRefusals } from './code-components.mjs';
import { customPageResolution, dashboardPage } from './model-driven/solution.mjs';
import { hierarchicalIn, offlineProfileGaps } from './model-driven/offline.mjs';
import { viewColumnPrerequisites } from './model-driven/view-prerequisites.mjs';

const SURFACES = { portal: 'portalRendering', 'model-driven': 'staff', canvas: 'canvas' }; // host surface of each hostSurfaceNodes kind
const SECRET_TYPE = 100000005; // environmentvariabledefinition type Secret (secret-resolver.mjs SECRET_TYPE)
const chooseLazily = (condition, yes, no) => {
  if (condition()) return yes();
  return no();
};
const norm = (value) =>
  String(value ?? '')
    .trim()
    .toLowerCase();
const canonical = (value) => norm(value).replace(/[{}]/g, '');

function addLayerNodes(add, layers) {
  for (const layer of layers)
    add({
      kind: 'layer',
      key: layer.name,
      version: layer.solution?.version ?? null,
      layer: layer.index,
      solution: layer.name,
      source: layer.dir,
      format: layer.format ?? 'xml',
    });
}

function addTableNodes(add, schema) {
  for (const table of Object.values(schema.tables ?? {})) {
    const last = table.layers?.at(-1);
    add({
      kind: 'table',
      key: table.logicalName,
      layer: last?.layer ?? null,
      solution: last?.solution ?? null,
      source: last?.file ?? table.sources?.[0] ?? null,
      level: table.origin === 'solution' ? 'behaviour' : 'contract',
    });
  }
}

function addEnvironmentVariableNodes(add, schema, solutionData, bindings) {
  const localValues = new Map(
    Object.entries(bindings.environmentVariables ?? {}).map(([name, value]) => [norm(name), value]),
  );
  for (const variable of schema.environmentVariables ?? solutionData.environmentVariables ?? [])
    add({
      kind: 'environmentvariable',
      key: variable.schemaName,
      source: variable.source ?? null,
      type: variable.type ?? null,
      required: variable.isRequired !== false,
      hasValue: localValues.has(norm(variable.schemaName)) || variable.value != null || variable.defaultValue != null,
    });
}

function addConnectionReferenceNodes(add, schema, solutionData, bindings, layerOf) {
  const bound = new Map(
    (bindings.connectionReferences ?? []).map((reference) => [norm(reference.logicalName), reference]),
  );
  for (const reference of solutionData.connectionReferences ?? schema.connectionReferences ?? []) {
    const layer = layerOf(reference.layer);
    add({
      kind: 'connectionreference',
      key: reference.logicalName,
      layer: reference.layer ?? null,
      solution: layer?.name ?? null,
      source: reference.source ?? null,
      dependencies: reference.connectorId
        ? [{ component: 'connector', name: String(reference.connectorId).split('/').at(-1) }]
        : [],
      bound: Boolean(bound.get(norm(reference.logicalName))?.connectionId),
    });
  }
}

function addMetadataNodes(add, metadata) {
  for (const [kind, rows] of [
    ['form', metadata.forms],
    ['view', metadata.views],
  ])
    for (const row of rows ?? [])
      add({
        kind,
        key: row.id,
        name: row.name ?? row.id,
        source: row.file ?? null,
        dependencies: row.entity ? [{ component: 'table', name: row.entity }] : [],
      });
}

function addWorkflowNodes(add, workflows) {
  for (const [id, workflow] of workflows ?? [])
    add({
      kind: 'workflow',
      key: id,
      name: workflow.name ?? id,
      source: workflow.file ?? null,
      active: workflow.active !== false,
    });
}

function addInventoryNodes(add, inventory) {
  for (const { record, variants } of inventoryVariants(
    inventory.filter((item) => item.component !== 'connectionreference'),
  ))
    add({
      kind: record.component,
      key: record.name,
      alias: record.id,
      name: record.name,
      version: record.version,
      layer: record.layer,
      solution: record.solution,
      source: record.source,
      level: record.level,
      dependencies: record.dependencies,
      reason: record.reason,
      componentType: record.componentType,
      inventory: true,
      variants,
      ...(record.sources ? { sources: record.sources } : {}),
      ...(record.contributions ? { contributions: record.contributions } : {}),
      sourceMissing: record.sourceMissing === true,
      diagnostics: [...(record.diagnostics ?? []), ...(record.canvas?.diagnostics ?? [])],
    });
}

function addPortalPageNodes(add, portal) {
  for (const page of portal?.pages ?? [])
    add({ kind: 'webpage', key: page.id, name: page.name ?? page.id, source: page.metadata?._file ?? null });
}

function connectionRequirementRow(node) {
  return {
    id: node.id,
    kind: node.kind,
    source: node.source,
    status: node.bound ? 'satisfied' : 'missing',
    reason: node.bound ? null : 'SOLUTION_CONNREF_UNBOUND',
  };
}

function environmentRequirementRow(node) {
  if (Number(node.type) === SECRET_TYPE)
    return {
      id: node.id,
      kind: node.kind,
      source: node.source,
      status: 'secret',
      reason: 'ENVIRONMENT_VARIABLE_SECRET',
      provider: 'secret-resolver',
    };
  const missing = !node.hasValue && node.required;
  return {
    id: node.id,
    kind: node.kind,
    source: node.source,
    status: missing ? 'missing' : 'satisfied',
    reason: missing ? 'ENVIRONMENT_VARIABLE_NO_VALUE' : null,
  };
}

function inventoryRequirementRow(node) {
  return {
    id: node.id,
    kind: node.kind,
    source: node.source,
    status: node.kind === 'canvasapp' ? 'placeholder' : 'unsupported',
    reason: node.reason ?? null,
  };
}

function requirementRow(node) {
  if (node.kind === 'connectionreference') return connectionRequirementRow(node);
  if (node.kind === 'environmentvariable') return environmentRequirementRow(node);
  if (node.kind === 'workflow' && !node.active)
    return { id: node.id, kind: node.kind, source: node.source, status: 'disabled', reason: 'WORKFLOW_INACTIVE' };
  if (node.sourceMissing)
    return {
      id: node.id,
      kind: node.kind,
      source: node.source,
      status: 'missing',
      reason: 'SOLUTION_COMPONENT_SOURCE_MISSING',
    };
  const error = node.diagnostics?.find((item) => item.severity === 'error');
  if (error)
    return {
      id: node.id,
      kind: node.kind,
      source: node.source,
      status: 'unsupported',
      reason: error.code,
      message: error.message ?? null,
    };
  if (node.level === 'inventory' && node.kind !== 'mobileofflineprofile') return inventoryRequirementRow(node);
  return null;
}

function appendInventoryRequirements(node, rows, resolve) {
  if (!node.inventory) return;
  for (const dependency of node.dependencies ?? []) {
    if (dependency.missing) continue;
    const target = resolve(dependency.component, dependency.name);
    if (target && (target.kind !== 'connectionreference' || target.bound)) continue;
    rows.push({
      id: `${dependency.component}:${canonical(dependency.name)}`,
      kind: dependency.component,
      source: node.source,
      status: 'missing',
      reason: 'INVENTORY_DEPENDENCY_UNRESOLVED',
      dependent: node.id,
    });
  }
}

function appendMissingDependencyRows(rows, missing, resolve) {
  for (const { layer, required, dependent } of missing) {
    const kind = COMPONENT_BY_TYPE[required.type] ?? `type:${required.type}`;
    const key = required.schemaName ?? required.id ?? '';
    const provided =
      (required.schemaName && resolve(kind, required.schemaName)) ||
      (required.id && resolve(kind, required.id)) ||
      null;
    rows.push({
      id: `${kind}:${canonical(key)}`,
      kind,
      source: layer.manifestFile ?? layer.dir,
      status: provided ? 'satisfied' : 'missing',
      reason: provided ? null : 'SOLUTION_MISSING_DEPENDENCY',
      layer: layer.name,
      ...(dependent ? { dependent: dependent.schemaName ?? dependent.id ?? null } : {}),
    });
  }
}

/**
 * Build the graph. Node: `{ kind, id: '<kind>:<key>', name, version, layer, solution, source, level, dependencies }`.
 * One precedence rule, applied when nodes are added: the node from the later selected layer wins (equal layers: the
 * later contribution); `variants` counts the contributions. `bindings` are deployment-profile values
 * (`{ connectionReferences: [{ logicalName, connectionId }], environmentVariables: { name: value } }`).
 * A contribution with a canonical `alias` (a component GUID) is also found by `resolve(kind, guid)`; aliases are not part
 * of the node ids or the fingerprint. `clientResources` (model-driven-resources.mjs) adds the PCF controls a host must admit.
 * `mappings`: the effective table mappings (`{ [logical]: mapping }`, the store's on a running host, the boot mappings
 * offline); the model-driven catalogue sees the same tables, so dashboard rows judge lists as its page does. Without
 * them the Solution tables stand in.
 */
export function buildSourceGraph({
  scan,
  metadata = {},
  solutionData = {},
  workflows,
  portal,
  bindings = {},
  clientResources = null,
  mappings = null,
  // The Power Pages host's pcf.platformLibraries (lib/pcf-sources.mjs), which admit React and virtual controls there.
  portalPlatformLibraries = [],
} = {}) {
  const nodes = new Map(),
    aliases = new Map();
  const add = ({
    kind,
    key,
    name = key,
    version = null,
    layer = null,
    solution = null,
    source = null,
    level = 'behaviour',
    dependencies = [],
    alias = null,
    variants = 1,
    ...extra
  }) => {
    const id = `${kind}:${canonical(key)}`;
    if (alias && canonical(alias) !== canonical(key)) aliases.set(`${kind}:${canonical(alias)}`, id);
    const node = {
      kind,
      id,
      name: String(name ?? key),
      version,
      layer,
      solution,
      source,
      level,
      dependencies,
      ...extra,
    };
    const current = nodes.get(id);
    if (current && (current.layer ?? -1) > (layer ?? -1)) {
      current.variants += variants;
      return current;
    }
    node.variants = (current?.variants ?? 0) + variants;
    nodes.set(id, node);
    return node;
  };
  const layers = scan?.layers ?? [];
  const layerOf = (index) => layers.find((layer) => layer.index === index);
  const schema = solutionData.schema ?? {};
  addLayerNodes(add, layers);
  addTableNodes(add, schema);
  addEnvironmentVariableNodes(add, schema, solutionData, bindings);
  addConnectionReferenceNodes(add, schema, solutionData, bindings, layerOf);
  addMetadataNodes(add, metadata);
  addWorkflowNodes(add, workflows);
  // Connection references come from the merged schema above (with their binding); other inventory records are added as listed.
  addInventoryNodes(add, scan?.inventory ?? []);
  addPortalPageNodes(add, portal);
  hostSurfaceNodes(add, {
    portal,
    metadata,
    clientResources,
    portalPlatformLibraries,
    inventory: currentInventory(scan?.inventory ?? []),
    nodes,
    relationships: Object.values(schema.relationships ?? {}),
    tableNames: mappings
      ? Object.keys(mappings)
      : [...Object.keys(schema.tables ?? {}), ...Object.keys(metadata.entities ?? {})],
  });
  for (const gap of viewColumnPrerequisites({ metadata, mappings }))
    add({
      kind: 'model-driven',
      key: `view-column/${gap.app}/${gap.view}/${gap.entity}/${gap.column}`,
      name: `${gap.app}: ${gap.viewName ?? gap.view} requires ${gap.entity}.${gap.column}`,
      source: gap.source,
      level: 'behaviour',
      requirement: {
        status: 'missing',
        reason: 'MD_VIEW_COLUMN_MISSING',
        level: 'behaviour',
        ...gap,
        details: gap,
        message: `App ${gap.app}, table ${gap.table}, view ${gap.viewName ?? gap.view} requires missing column ${gap.entity}.${gap.column}.`,
      },
    });

  const missing = layers.flatMap((layer) =>
    (layer.solution?.missingDependencies ?? []).map((dependency) => ({ layer, ...dependency })),
  );

  const resolve = (kind, key) => {
    const id = `${kind}:${canonical(key)}`;
    return nodes.get(id) ?? nodes.get(aliases.get(id)) ?? null;
  };
  // Loader failures (unreadable root or folder, unsupported input, corrupt archive or XML, YAML not imported or empty): one
  // row each, so strict preflight never passes an empty or partial inventory. Inventory notes are not failures.
  const failures = loaderFindings(scan);
  const graph = {
    nodes,
    resolve,
    /**
     * What a run of these sources requires, one row per item: `satisfied`, `missing` (unbound connection reference,
     * required environment variable without a value, Solution missing dependency no selected layer provides, inventory
     * dependency that resolves to no node or to an unbound connection reference, root component whose source file is
     * absent), `secret` (a Secret environment variable: `provider: 'secret-resolver'` must resolve it), `placeholder`
     * (a component a placeholder host answers: canvas apps), `unsupported` (other inventory-level components, or an
     * inventory record with an `error` diagnostic, whose code is the reason) or `disabled` (inactive workflows). Loader
     * failures are `solution-source:<hash>` rows (`missing`, or `unsupported` for a YAML file the adapter cannot read) with the
     * diagnostic code as reason; host-surface nodes (hostSurfaceNodes) carry their own status, reason and `level`.
     * A missing dependency resolves by schema name, then by component id (GUID aliases).
     * capability-report.mjs turns these rows into preflight requirements.
     */
    requirements() {
      const rows = failures.map((item) => ({
        id: `solution-source:${createHash('sha256')
          .update(String(item.source ?? item.layer ?? ''))
          .update('\0')
          .update(item.code)
          .digest('hex')
          .slice(0, 12)}`,
        kind: 'solution-source',
        source: item.source ?? null,
        status: item.status ?? 'missing',
        reason: item.code,
        // The loader's own text (the same diagnostic the report lists), so a printed row says what failed.
        message: item.message ?? null,
        // The selected root this failure leaves without content: no runtime starts with it. An empty one starts.
        ...(item.root && item.severity === 'error' ? { root: item.root } : {}),
      }));
      for (const node of nodes.values()) {
        // A host-surface gap row names its surface (capability-report.mjs scopes it with a scenario naming the surface).
        const requirement = node.requirement;
        if (requirement) {
          rows.push({
            id: node.id,
            kind: node.kind,
            source: node.source,
            ...requirement,
            surface: SURFACES[node.kind] ?? null,
          });
          continue;
        }
        const row = requirementRow(node);
        if (row) rows.push(row);
        // Inventory dependencies; `missing: true` ones come from the Solution manifest and are reported below.
        appendInventoryRequirements(node, rows, resolve);
      }
      appendMissingDependencyRows(rows, missing, resolve);
      return rows.sort((a, b) => Number(a.id > b.id) - Number(a.id < b.id));
    },
    /** The diagnostics that explain requirement rows: loader failures and portal findings that carry a requirement. */
    diagnostics() {
      return [...failures, ...(portal?.diagnostics ?? []).filter((item) => item.requirement)].map((item) =>
        structuredClone(item),
      );
    },
    /** Counts per kind and level: `{ nodes, levels: { level: n }, kinds: { kind: { level: n } } }`. */
    summary() {
      const levels = {},
        kinds = {};
      for (const node of nodes.values()) {
        levels[node.level] = (levels[node.level] ?? 0) + 1;
        const counts = (kinds[node.kind] ??= {});
        counts[node.level] = (counts[node.level] ?? 0) + 1;
      }
      return { nodes: nodes.size, levels, kinds };
    },
    toJSON() {
      return { fingerprint: graph.fingerprint, summary: graph.summary(), nodes: [...nodes.values()] };
    },
  };
  // Identity of what is in effect: ids, layers, versions and levels (never source paths or values).
  const digest = createHash('sha256');
  for (const id of [...nodes.keys()].sort(/* NOSONAR: preserve default string coercion */)) {
    const node = nodes.get(id);
    digest.update(JSON.stringify([id, node.layer, node.version, node.level])).update('\n');
  }
  graph.fingerprint = digest.digest('hex');
  return graph;
}

const field = (record, name) => record?.[`adx_${name}`] ?? record?.[`mspp_${name}`] ?? record?.[name] ?? null;
// A Document Locations subgrid on a Solution form (Learn, power-pages/configure/manage-sharepoint-documents).
const DOCUMENT_GRID = /<TargetEntityType>\s*sharepointdocumentlocation\s*<\/TargetEntityType>/i;

function addHostedDashboardNodes(inventory, nodes, hosted, unrendered) {
  for (const record of inventory.filter((record) => record.component === 'dashboard' && hosted.has(record.id))) {
    const node = nodes?.get(`dashboard:${canonical(record.name)}`);
    if (!node) continue;
    if (unrendered(hosted.get(record.id)).length) node.reason = 'MD_DASHBOARD_COMPONENT_UNSUPPORTED';
    else Object.assign(node, { level: 'behaviour', reason: null });
  }
}

function dashboardNavigationNode(add, app, item, dashboard, gaps) {
  add({
    kind: 'model-driven',
    key: `dashboard/${app.uniqueName ?? app.id}/${item.id ?? item.dashboard}`,
    name: dashboard?.name ?? item.dashboard ?? item.id,
    level: dashboard && !gaps.length ? 'behaviour' : 'inventory',
    source: dashboard?.sourceFile ?? app.sourceFile ?? null,
    requirement: chooseLazily(
      () => !dashboard,
      () => ({
        status: 'unsupported',
        reason: 'MD_NAV_DASHBOARD',
        level: 'inventory',
        message: 'The dashboard definition is not in the sources.',
      }),
      () =>
        chooseLazily(
          () => gaps.length,
          () => ({
            status: 'unsupported',
            reason: 'MD_DASHBOARD_COMPONENT_UNSUPPORTED',
            level: 'inventory',
            components: gaps,
            message: `Not rendered locally: ${gaps.join('; ')}.`,
          }),
          () => ({ status: 'satisfied', reason: null, level: 'behaviour' }),
        ),
    ),
  });
}

function* navigationItems(app) {
  for (const area of app.navigation ?? [])
    for (const group of area.groups ?? []) for (const item of group.items ?? []) yield item;
}

function addDashboardNavigationNodes(add, apps, unrendered) {
  for (const app of apps)
    for (const item of navigationItems(app)) {
      if (item.code !== 'MD_NAV_DASHBOARD') continue;
      const dashboard = item.dashboard
        ? (app.dashboards ?? []).find((candidate) => candidate.id === item.dashboard)
        : app.dashboards?.[0];
      dashboardNavigationNode(add, app, item, dashboard, dashboard ? unrendered(dashboard) : []);
    }
}

function addPortalFindingNodes(add, portal) {
  for (const finding of portal?.diagnostics ?? []) {
    const requirement = finding.requirement;
    if (requirement)
      add({
        kind: 'portal',
        key: requirement.id.replace(/^portal:/, ''),
        level: requirement.level,
        requirement: {
          status: requirement.status,
          reason: finding.code,
          level: requirement.level,
          ...(finding.message ? { message: finding.message } : {}),
        },
      });
  }
}

function addSharepointDocumentNode(add, portal, metadata) {
  if (!portal) return;
  const owners = [
    ...(portal.forms ?? []).map((form) => form.metadata),
    ...(portal.records ?? []).filter((record) => record.kind === 'advancedformstep'),
  ]
    .filter(Boolean)
    .map((record) => ({
      entity: String(field(record, 'entityname') ?? '').toLowerCase(),
      form: field(record, 'formname'),
    }))
    .filter((owner) => owner.entity && owner.form);
  const forms = (metadata?.forms ?? []).filter(
    (form) =>
      DOCUMENT_GRID.test(form.xml ?? '') &&
      owners.some((owner) => owner.entity === form.entity && [form.name, form.id].includes(owner.form)),
  );
  if (forms.length)
    add({
      kind: 'portal',
      key: 'sharepoint-documents',
      level: 'contract',
      source: forms[0].file ?? null,
      forms: forms.map((form) => form.id),
      requirement: { status: 'unsupported', reason: 'PORTAL_SHAREPOINT_DOCUMENTS_LOCAL', level: 'contract' },
    });
}

function addCustomPageNode(add, app, item, inventory) {
  // The shell's rule (model-driven/solution.mjs customPageResolution): the app's own type-300 component and a canvas app in the sources.
  const resolved = customPageResolution(
    app,
    item.page,
    inventory.filter((record) => record.component === 'canvasapp' && record.name).map((record) => record.name),
  );
  add({
    kind: 'model-driven',
    key: `custom-page/${app.uniqueName ?? app.id}/${item.id ?? item.page}`,
    name: item.page ?? item.id,
    level: resolved.supported ? 'behaviour' : 'inventory',
    source: app.sourceFile ?? null,
    requirement: !resolved.supported
      ? { status: 'unsupported', reason: 'MD_NAV_CUSTOM_PAGE', level: 'inventory', message: resolved.reason }
      : {
          status: 'placeholder',
          reason: 'CANVAS_NOT_RENDERED',
          level: 'behaviour',
          message: "The custom page's canvas app runs headlessly; the page is not rendered.",
        },
  });
}

function addCustomPageNodes(add, apps, inventory) {
  for (const app of apps)
    for (const item of navigationItems(app))
      if (item.code === 'MD_NAV_CUSTOM_PAGE') addCustomPageNode(add, app, item, inventory);
}

function addPcfNodes(add, portal, clientResources, platformLibraries = []) {
  for (const control of clientResources?.pcf?.controls ?? []) {
    const admission = pcfAdmission(control, { platformLibraries: clientResources.pcf.platformLibraries ?? [] });
    if (admission.code === 'PCF_VIRTUAL_UNSUPPORTED')
      add({
        kind: 'model-driven',
        key: `pcf/${control.name}`,
        name: control.name,
        level: 'contract',
        requirement: { status: 'unsupported', reason: admission.code, level: 'contract' },
      });
    // The Power Pages host renders any Solution code component by name (code-components.mjs): the row names every reason it
    // refuses the control, in render order, and a dependency the local host does not load.
    // ponytail: one row per Solution control a portal could render; per-reference detection in pages and forms is the upgrade.
    if (!portal) continue;
    const reasons = portalPcfRefusals(control, control.name, { platformLibraries }).map((refusal) => refusal.code);
    if (control.dependencies?.length) reasons.push('PCF_DEPENDENCY_NOT_LOADED');
    if (reasons.length)
      add({
        kind: 'portal',
        key: `pcf/${control.name}`,
        name: control.name,
        level: 'contract',
        requirement: { status: 'unsupported', reason: reasons[0], reasons, level: 'contract' },
      });
  }
}

function profileGaps(profile, relationships) {
  return Array.isArray(profile.items)
    ? offlineProfileGaps(profile, { hierarchical: (table) => hierarchicalIn(relationships, table) })
    : [{ entity: null, reason: 'The profile items could not be read from the sources.' }];
}

function addOfflineProfileNodes(add, profiles, relationships) {
  for (const profile of profiles) {
    const gaps = profileGaps(profile, relationships);
    add({
      kind: 'model-driven',
      key: `offline/${profile.name}`,
      name: profile.name,
      level: gaps.length ? 'contract' : 'behaviour',
      source: profile.source ?? null,
      requirement: gaps.length
        ? {
            status: 'unsupported',
            reason: 'MD_OFFLINE_FILTER_UNSUPPORTED',
            level: 'contract',
            items: gaps.map((gap) => gap.entity),
            message: gaps.map((gap) => gap.reason).join(' '),
          }
        : { status: 'satisfied', reason: null, level: 'behaviour' },
    });
  }
}

function missingOfflineProfile(app, profiles) {
  return (app.components ?? []).some(
    (component) =>
      component.type === 161 &&
      !profiles.some(
        (profile) =>
          (profile.id && profile.id === component.id) ||
          (component.entity && component.entity === profile.name.toLowerCase()),
      ),
  );
}

function addMissingOfflineProfileNodes(add, apps, profiles) {
  for (const app of apps)
    if (missingOfflineProfile(app, profiles))
      add({
        kind: 'model-driven',
        key: `offline/${app.uniqueName ?? app.id}`,
        name: app.uniqueName ?? app.id,
        level: 'inventory',
        source: app.sourceFile ?? null,
        requirement: {
          status: 'unsupported',
          reason: 'MD_OFFLINE_PROFILE_MISSING',
          level: 'inventory',
          message: 'The app names a mobile offline profile that is not in the sources.',
        },
      });
}

/**
 * Canvas apps: canvas:app/<name> describes hosted logic; canvas:rendering describes the bounded local HTML player
 * at contract fidelity. Unknown controls and unreadable sources remain explicit rendering gaps. One rule for Solution inventory apps
 * (hostSurfaceNodes) and project canvas.sources apps (canvasRequirementRows, merged by organization-host.mjs preflight).
 */
function canvasNodes(records = []) {
  const apps = records.filter((record) => record.component === 'canvasapp'),
    nodes = [];
  for (const record of apps) {
    const gaps = (record.unsupported ?? []).map((item) => `${item.screen}.${item.name} (${item.control})`);
    const sourceGaps = record.sourceDiagnostics ?? [];
    nodes.push({
      kind: 'canvas',
      key: `app/${record.name}`,
      name: record.name,
      level: 'behaviour',
      source: record.source ?? null,
      requirement: chooseLazily(
        () => record.level !== 'behaviour' || sourceGaps.length,
        () => ({
          status: 'unsupported',
          reason: sourceGaps[0]?.code ?? record.reason ?? 'CANVAS_SOURCE_NO_PAYAML',
          level: 'inventory',
          components: sourceGaps.map((item) => item.source ?? item.code),
          message: 'Canvas source is incomplete or unreadable; coverage cannot be established.',
        }),
        () =>
          chooseLazily(
            () => gaps.length,
            () => ({
              status: 'unsupported',
              reason: 'CANVAS_CONTROL_UNSUPPORTED',
              level: 'inventory',
              components: gaps,
              message: `Not hosted by the canvas runtime: ${gaps.join('; ')}.`,
            }),
            () => ({ status: 'satisfied', reason: null, level: 'behaviour' }),
          ),
      ),
    });
  }
  if (apps.length)
    nodes.push({
      kind: 'canvas',
      key: 'rendering',
      name: 'Canvas rendering',
      level: 'contract',
      source: null,
      requirement: {
        status: apps.every(
          (app) => app.level === 'behaviour' && !app.sourceDiagnostics?.length && !canvasRenderingGaps(app).length,
        )
          ? 'satisfied'
          : 'unsupported',
        reason: 'CANVAS_RENDERING_BASELINE',
        level: 'contract',
        message:
          'The local HTML player renders admitted controls at /_apps/canvas/<app>. Rendering approximations, unreadable sources and unsupported contracts remain explicit gaps; this verdict does not establish native Power Apps visual fidelity.',
      },
    });
  return nodes;
}
/** The requirement rows of canvas inventory records outside the Solution scan (project canvas.sources), as graph.requirements() rows. */
export const canvasRequirementRows = (records) =>
  canvasNodes(records).map((node) => ({
    id: `canvas:${canonical(node.key)}`,
    kind: 'canvas',
    source: node.source,
    ...node.requirement,
    surface: SURFACES.canvas,
  }));

/**
 * Requirement nodes for what the Power Pages and model-driven hosts detect in the sources but do not run, each with
 * `requirement: { status, reason, level }`:
 * - portal:enhanced-authorization and portal:modern-list: platform-changes.mjs findings that carry a requirement;
 * - portal:sharepoint-documents: a basic form or advanced form step whose Solution form has a Document Locations subgrid
 *   (the document control renders local markup over the local document service: contract);
 * - model-driven:custom-page/<app>/<subarea>: a SiteMap SubArea that opens a custom page (its canvas app runs in the
 *   headless canvas host: placeholder CANVAS_NOT_RENDERED) when the app has the page as a type-300 component and the
 *   sources hold its canvas app, else unsupported MD_NAV_CUSTOM_PAGE with the reason;
 * - model-driven:pcf/<control>: a virtual (React) code component whose platform libraries the project does not supply;
 *   portal:pcf/<control>: a Solution control the Power Pages host refuses (feature declarations, control type, platform
 *   libraries) or whose dependencies it does not load, with every reason in `requirement.reasons`;
 * - model-driven:offline/<profile>: a mobile offline profile (satisfied when every item's filter is evaluated, else
 *   MD_OFFLINE_FILTER_UNSUPPORTED naming the items), or an app naming a profile the sources do not hold (keyed by the app);
 * - model-driven:dashboard/<app>/<subarea>: a SiteMap SubArea that opens a dashboard: `satisfied` (behaviour) when the shell
 *   hosts every component, else `unsupported` with MD_NAV_DASHBOARD (no definition in the sources) or
 *   MD_DASHBOARD_COMPONENT_UNSUPPORTED naming the components (charts, web resources, IFRAMEs, other controls).
 * Their rows carry `surface` (portalRendering for portal, staff for model-driven). A Solution dashboard an app hosts also
 * raises its inventory node: to behaviour when every component renders, else its row keeps MD_DASHBOARD_COMPONENT_UNSUPPORTED.
 */
function hostSurfaceNodes(
  add,
  {
    portal,
    metadata,
    clientResources,
    portalPlatformLibraries = [],
    inventory = [],
    nodes,
    tableNames = [],
    relationships = [],
  },
) {
  for (const node of canvasNodes(inventory)) add(node);
  // The catalogue's verdict (dashboardPage) over the catalogue's tables (the effective mappings, else the Solution tables) and their public views.
  const tables = Object.fromEntries(
    [...new Set(tableNames)].map((entity) => [
      entity,
      { views: (metadata?.views ?? []).filter((view) => view.entity === entity && view.queryType === 0) },
    ]),
  );
  const unrendered = (dashboard) =>
    dashboardPage(dashboard, tables)
      .components.filter((component) => component.supported === false)
      .map((component) => `${component.kind} ${component.name}`);
  const hosted = new Map(
    (metadata?.modelDrivenApps ?? []).flatMap((app) =>
      (app.dashboards ?? []).map((dashboard) => [dashboard.id, dashboard]),
    ),
  );
  addHostedDashboardNodes(inventory, nodes, hosted, unrendered);
  addDashboardNavigationNodes(add, metadata?.modelDrivenApps ?? [], unrendered);
  addPortalFindingNodes(add, portal);
  addSharepointDocumentNode(add, portal, metadata);
  addCustomPageNodes(add, metadata?.modelDrivenApps ?? [], inventory);
  addPcfNodes(add, portal, clientResources, portalPlatformLibraries);
  // Mobile offline (model-driven/offline.mjs): a profile whose items the simulator evaluates is satisfied; one with a filter it
  // cannot evaluate names the items (MD_OFFLINE_FILTER_UNSUPPORTED); an app naming a profile (component type 161) the
  // sources do not hold is keyed by the app (MD_OFFLINE_PROFILE_MISSING).
  const profiles = inventory.filter((record) => record.component === 'mobileofflineprofile');
  addOfflineProfileNodes(add, profiles, relationships);
  addMissingOfflineProfileNodes(add, metadata?.modelDrivenApps ?? [], profiles);
}

/** Load the Solution (and optional portal) sources once and return their graph. Public: `paqvilo/mirage`. */
export async function loadSourceGraph({
  solutionRoots = [],
  solutionOrder = 'derived',
  sourceDir = null,
  lcid = 1033,
  bindings,
  ...unknown
} = {}) {
  assertKnownOptions('loadSourceGraph(options)', unknown, [
    'solutionRoots',
    'solutionOrder',
    'sourceDir',
    'lcid',
    'bindings',
  ]);
  const sources = await loadOrganizationSources({ solutionRoots, solutionOrder, lcid });
  const portal = sourceDir ? await (await import('./importer.mjs')).importPortal(sourceDir, { lcid }) : null;
  return buildSourceGraph({ ...sources, portal, bindings });
}
