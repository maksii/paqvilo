import { parseSolutionXml, descendants } from '../solution-xml.mjs';
import { standardFields } from '../dataverse-standard.mjs';
import { formSubgrids, isMainForm } from './solution.mjs';

const norm = (value) =>
  String(value ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();

function registerViewAliases(node, aliases) {
  if (node.name === 'entity' || node.name === 'link-entity') {
    const entity = norm(node.attrs.name);
    aliases.set(norm(node.attrs.alias || entity), entity);
  }
  for (const child of node.children ?? []) registerViewAliases(child, aliases);
}

/* NOSONAR */ function visitViewNode(node, parentEntity, aliases, missing, output, fields) {
  const check = (entity, column) => {
    entity = norm(entity);
    column = norm(column);
    if (!entity || !column || fieldsHave(fields, entity, column)) return;
    missing.set(`${entity}/${column}`, { entity, column });
  };
  const own = node.name === 'entity' || node.name === 'link-entity';
  const entity = own ? norm(node.attrs.name) : parentEntity;
  if (node.name === 'link-entity') {
    check(entity, node.attrs.from);
    check(parentEntity, node.attrs.to);
  }
  if (['attribute', 'condition', 'order'].includes(node.name)) {
    const target = node.attrs.entityname
      ? (aliases.get(norm(node.attrs.entityname)) ?? norm(node.attrs.entityname))
      : entity;
    const column = node.attrs.name ?? node.attrs.attribute;
    // An order may name a projected aggregate alias rather than a physical column.
    if (!(node.name === 'order' && node.attrs.alias)) check(target, column);
    if (node.name === 'attribute' && node.attrs.alias) output.set(norm(node.attrs.alias), { entity: target, column });
    if (node.attrs.valueof) {
      const parts = norm(node.attrs.valueof).split('.');
      check(parts.length > 1 ? (aliases.get(parts[0]) ?? parts[0]) : entity, parts.at(-1));
    }
  }
  for (const child of node.children ?? []) visitViewNode(child, entity, aliases, missing, output, fields);
}

function fieldsHave(fields, entity, column) {
  return fields.get(entity)?.has(column);
}

function collectViewMissing(view, fields) {
  const missing = new Map(),
    aliases = new Map(),
    output = new Map();
  if (view.fetchXml) {
    let root;
    try {
      root = parseSolutionXml(view.fetchXml);
    } catch {
      return null;
    }
    const entities = descendants(root, 'entity');
    registerViewAliases(root, aliases);
    for (const entity of entities) visitViewNode(entity, norm(view.entity), aliases, missing, output, fields);
  }
  for (const field of view.fields ?? []) {
    const name = norm(typeof field === 'string' ? field : field.name);
    if (output.has(name)) continue;
    const split = name.indexOf('.');
    if (split > 0 && aliases.has(name.slice(0, split)))
      missingColumn(fields, aliases.get(name.slice(0, split)), name.slice(split + 1), missing);
    else missingColumn(fields, view.entity, name, missing);
  }
  return missing;
}

function missingColumn(fields, entityName, columnName, missing) {
  const entity = norm(entityName),
    column = norm(columnName);
  if (!entity || !column || fieldsHave(fields, entity, column)) return;
  missing.set(`${entity}/${column}`, { entity, column });
}

function appTables(app) {
  return new Set(
    [
      ...(app.entities ?? []),
      ...(app.components ?? []).filter((component) => component.type === 1).map((component) => component.entity),
      ...(app.navigation ?? []).flatMap((area) =>
        area.groups.flatMap((group) => group.items.map((item) => item.entity)),
      ),
    ]
      .filter(Boolean)
      .map(norm),
  );
}

const componentIds = (app, type) =>
  new Set((app.components ?? []).filter((component) => component.type === type).map(({ id }) => norm(id)));
const isGridView = (view) => !view.queryType;

// The subgrids of the forms that an app shows: of each of its tables the main forms it declares, or all of them.
function appSubgrids(app, tables, forms) {
  const declaredIds = componentIds(app, 60);
  const ofTables = forms.filter((form) => tables.has(norm(form.entity)) && isMainForm(form));
  const declared = ofTables.filter((form) => declaredIds.has(norm(form.id)));
  const limited = new Set(declared.map((form) => form.entity));
  return [...declared, ...ofTables.filter((form) => !limited.has(form.entity))].flatMap((form) => formSubgrids(form));
}

/** What an app shows: its tables, the views it declares, the tables it declares a view of, and the subgrids of its forms. */
function appSurface(app, views, forms) {
  const declaredIds = componentIds(app, 26);
  const declared = new Set(views.filter((view) => declaredIds.has(norm(view.id))));
  const tables = appTables(app);
  let subgrids;
  return {
    app,
    tables,
    declared,
    limited: new Set([...declared].map((view) => view.entity)),
    limitedGrids: new Set([...declared].filter(isGridView).map((view) => view.entity)),
    // Read only for a view with a gap: it parses the forms.
    subgrids: () => (subgrids ??= appSubgrids(app, tables, forms)),
  };
}

// A subgrid shows its own view, and the others that its view picker offers, of any table and whatever views the app declares.
const isInSubgrid = (view, subgrids) =>
  isGridView(view) &&
  subgrids.some(
    (subgrid) =>
      subgrid.entity === norm(view.entity) &&
      (subgrid.view === norm(view.id) ||
        (subgrid.viewPickerEnabled && (!subgrid.views?.length || subgrid.views.includes(norm(view.id))))),
  );

// An app that declares views of a table shows only those; without one it shows every view of the table. A declared view of
// another kind, such as a lookup view, leaves the grid its views.
function isShown(view, { tables, declared, limited, limitedGrids }) {
  const limits = isGridView(view) ? limitedGrids : limited;
  return tables.has(norm(view.entity)) && (declared.has(view) || !limits.has(view.entity));
}

function appendViewGaps(results, view, missing, surfaces) {
  if (!missing.size) return;
  for (const surface of surfaces) {
    if (!isShown(view, surface) && !isInSubgrid(view, surface.subgrids())) continue;
    const { app } = surface;
    for (const gap of missing.values())
      results.push({
        app: app.uniqueName ?? app.id,
        table: view.entity,
        view: view.id,
        viewName: view.name,
        source: view.file ?? view.sourceFile ?? app.sourceFile ?? null,
        ...gap,
      });
  }
}

/** Static source prerequisites only; execution still validates and authorizes its query. */
export function viewColumnPrerequisites({ metadata = {}, mappings = {} } = {}) {
  const fields = new Map();
  for (const entity of new Set([...Object.keys(mappings ?? {}), ...Object.keys(metadata.entities ?? {})])) {
    const mapping = mappings?.[entity] ?? {},
      exported = metadata.entities?.[entity] ?? {};
    fields.set(
      norm(entity),
      new Set(
        [
          ...Object.keys(mapping.fields ?? {}),
          ...Object.keys(mapping.fieldMetadata ?? {}),
          ...Object.keys(exported.fields ?? {}),
          ...Object.keys(standardFields(entity)),
          ...[mapping.idColumn, exported.primaryIdAttribute].filter(Boolean),
        ].map(norm),
      ),
    );
  }
  const results = [];
  const views = metadata.views ?? [];
  const surfaces = (metadata.modelDrivenApps ?? []).map((app) => appSurface(app, views, metadata.forms ?? []));
  for (const view of views) {
    const missing = collectViewMissing(view, fields);
    if (!missing) continue;
    appendViewGaps(results, view, missing, surfaces);
  }
  return results;
}
