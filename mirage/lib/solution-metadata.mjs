import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  solutionContentFingerprint,
  solutionLayerFiles,
  solutionSideFileHashes,
} from './solution-content-fingerprint.mjs';
import { InvalidAssembly, inspectAssembly } from './clr-assembly-reader.mjs';
import { parseSetting } from './config-keys.mjs';
import { readLocalFileSync, realLocalPath } from '../../lense/local-file.mjs';
import { portalField as field } from './importer.mjs';
import { formMetadataApplies } from './portal-field.mjs';
import {
  parseSolutionXml,
  descendants,
  child,
  childText as text,
  label,
  pickLabel,
  serializeXml as serialize,
} from './solution-xml.mjs';
import { scanSolutionSources, buildSolutionSchema, tableFields } from './solution-schema.mjs';
import { mapLimit } from './solution-cache.mjs';
import { importSolutionPlugins, pluginUnsupported, resolvePluginSourceFiles } from './exported-plugins.mjs';
import { requiredArgument } from './required-argument.mjs';
import { matchingSystemForms, portalFormEligible } from './system-form-selection.mjs';
import { advancedFormGraph } from './advanced-form-graph.mjs';
import { standardFields } from './dataverse-standard.mjs';

export { parseSolutionXml };

const chooseLazily = (condition, yes, no) => {
  if (condition()) return yes();
  return no();
};
const norm = (value) =>
  String(value ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();
const FORM_PARSER_ID = 'metadata-form@7';
// Systemform control classes: web resource and subgrid (sub-grid) controls.
const WEB_RESOURCE_CLASS = '9fdf5f91-88b1-47f4-ad53-c11efc01a01d';
const SUBGRID_CLASS = 'e7a81278-8635-4d9e-8d4d-59480b391c5b';
const VIEW_PARSER_ID = 'metadata-view@2';
const IO_CONCURRENCY = 24;

/** Systemform documents plus the tables/views they depend on (quick views, subgrids, lookups). */
function parseFormDocument(xml, entity, file, lcid) {
  const document = parseSolutionXml(xml);
  const forms = [];
  const sourceTypes = new Map();
  const visit = (node, enclosingType) => {
    const type = node.name === 'forms' ? node.attrs.type : enclosingType;
    if (node.name === 'systemform' && type !== undefined) sourceTypes.set(node, type);
    for (const nested of node.children ?? []) visit(nested, type);
  };
  visit(document, undefined);
  // A solution export groups systemforms by type under FormXml/<group>/ (main, card, quick,
  // quickcreate ...); a document without a declared type takes its group as the form type.
  const groupType = /(?:^|[\\/])FormXml[\\/]([^\\/]+)[\\/][^\\/]+\.xml$/i.exec(String(file ?? ''))?.[1];
  for (const systemform of document.name === 'systemform' ? [document] : descendants(document, 'systemform')) {
    const form = child(systemform, 'form');
    if (!form) continue;
    const declaredType = text(systemform, 'type');
    const systemFormType = /^\d+$/.test(declaredType ?? '') ? Number(declaredType) : undefined;
    forms.push({
      id: norm(text(systemform, 'formid') ?? path.basename(file, '.xml')),
      entity,
      ...chooseLazily(
        () => sourceTypes.has(systemform),
        () => ({ formType: sourceTypes.get(systemform) }),
        () => (groupType ? { formType: groupType } : {}),
      ),
      ...(systemFormType !== undefined ? { systemFormType } : {}),
      name: label(child(systemform, 'LocalizedNames'), lcid) ?? '',
      xml: serialize(form),
      file,
      active: text(systemform, 'FormActivationState') !== '0',
    });
  }
  return {
    forms,
    viewRefs: [...xml.matchAll(/<DefaultViewId>\s*([^\s<][^<]*|\s)<\/DefaultViewId>/gi)].map((m) => norm(m[1])),
    entityRefs: [
      ...xml.matchAll(/QuickFormId\s+entityname=(?:"|&quot;)([^"&]+)|<TargetEntityType>([^<]+)<\/TargetEntityType>/gi),
    ].map((m) => norm(m[1] ?? m[2])),
  };
}

function parseViewDocument(xml, entity, file, lcid) {
  const document = parseSolutionXml(xml);
  const views = [];
  for (const view of document.name === 'savedquery' ? [document] : descendants(document, 'savedquery')) {
    const fetch = descendants(child(view, 'fetchxml'), 'fetch')[0];
    const layout = child(view, 'layoutxml');
    const grid = descendants(layout, 'grid')[0];
    views.push({
      id: norm(text(view, 'savedqueryid') ?? path.basename(file, '.xml')),
      entity,
      name: label(child(view, 'LocalizedNames'), lcid) ?? '',
      queryType: Number(text(view, 'querytype')) || 0,
      isDefault: text(view, 'isdefault') === '1',
      // The reader already returned this text literal (CDATA kept, character data decoded once).
      fetchXml: fetch ? serialize(fetch) : (child(view, 'fetchxml')?.text.trim() ?? ''),
      // Layout cells marked ishidden="1" are not grid columns (e.g. the Contacts Lookup View hides fax, address1_name, address1_fax).
      fields: descendants(layout, 'cell')
        .filter((c) => c.attrs.ishidden !== '1')
        .map((c) => ({
          name: c.attrs.name,
          width: Number(c.attrs.width) || undefined,
          ...(c.attrs.name?.includes('.') && c.attrs.label ? { label: c.attrs.label } : {}),
          // A cell without a width is a zero-width column; disableSorting="1" disables its sort
          // (e.g. the Contact form ActionCards grid).
          ...(c.attrs.width == null ? { widthless: true } : {}),
          ...(c.attrs.disableSorting === '1' ? { sortDisabled: true } : {}),
        })),
      // The exported layout as XML, for services that return the view definition (portal-chart-builder.mjs).
      ...(grid ? { layoutXml: serialize(grid) } : {}),
      file,
    });
  }
  return { views };
}

/** Portal tables whose solution metadata the runtime needs (forms, lists, steps, Web API, grants). */
export function portalMetadataEntities(portal) {
  return [
    ...new Set(
      [...(portal.forms ?? []), ...(portal.lists ?? [])]
        .map((f) => f.entityName)
        .concat(
          (portal.records ?? [])
            .filter((r) => r.kind === 'advancedformstep')
            .map((r) => field(r, 'targetentitylogicalname', field(r, 'entityname'))),
        )
        .concat(
          (portal.records ?? [])
            .filter((r) => r.kind === 'tablepermission' && Number(field(r, 'statecode', 0)) !== 1)
            .map((r) => field(r, 'entitylogicalname')),
        )
        .concat(
          Object.entries(portal.settings ?? {})
            .filter(
              ([name, value]) =>
                /^Webapi\/[a-z][a-z0-9_]*\/(?:enabled|UseFieldsFromView)$/i.test(name) &&
                String(value).toLowerCase() === 'true',
            )
            .map(([name]) => name.split('/')[1]),
        )
        .filter(Boolean)
        .map((name) => String(name).toLowerCase()),
    ),
  ];
}

function notesCell(cell, control, parameters, lcid) {
  // A notescontrol whose default tab is ActivitiesTab is the activity timeline (FormXmlCellMetadata in the
  // open-sourced portal code; Learn: view-all-activities-in-portal-timeline, "Default tab").
  const defaultTab = text(parameters, 'DefaultTabId');
  return {
    type: 'notes',
    id: control.attrs.id,
    ...(defaultTab ? { defaultTab } : {}),
    label: label(child(cell, 'labels'), lcid) || 'Notes',
    showLabel: cell.attrs.showlabel !== 'false',
    hidden: cell.attrs.visible === 'false',
    colspan: Number(cell.attrs.colspan) || 1,
    rowspan: Number(cell.attrs.rowspan) || 1,
  };
}

function webResourceCell(cell, control, parameters, lcid) {
  return {
    type: 'webresource',
    id: control.attrs.id,
    url: text(parameters, 'Url'),
    scrolling: text(parameters, 'Scrolling') || 'auto',
    border: text(parameters, 'Border') === 'true',
    label: label(child(cell, 'labels'), lcid),
    showLabel: cell.attrs.showlabel !== 'false',
    colspan: Number(cell.attrs.colspan) || 1,
    rowspan: Number(cell.attrs.rowspan) || 1,
  };
}

function subgridCell(cell, control, parameters, context) {
  const { metadata, lcid, componentBindings } = context;
  const entity = norm(text(parameters, 'TargetEntityType'));
  const viewId = norm(text(parameters, 'ViewId'));
  const view = metadata.views.find((candidate) => candidate.entity === entity && candidate.id === viewId);
  const viewFields = (entry) =>
    (entry?.fields ?? []).map((field) => ({ ...metadata.entities[entity]?.fields[field.name], ...field }));
  // With the view picker on, the subgrid also offers its ViewIds (the default view first): its toolbar draws the view
  // dropdown (captured on a code component subgrid, paqvilo-developer pcf-parity summary-F section 4).
  const pickerViews =
    text(parameters, 'EnableViewPicker') === 'true'
      ? [
          ...new Set(
            String(text(parameters, 'ViewIds') ?? '')
              .split(',')
              .map(norm)
              .map((id) => id.trim()),
          ),
        ]
          .filter((id) => id && id !== viewId)
          .map((id) => metadata.views.find((candidate) => candidate.entity === entity && candidate.id === id))
          .filter((entry) => entry?.fetchXml)
          .map((entry) => ({ id: entry.id, name: entry.name, fetchXml: entry.fetchXml, fields: viewFields(entry) }))
      : [];
  return {
    type: 'subgrid',
    id: control.attrs.id,
    entity,
    viewId,
    ...(pickerViews.length ? { pickerViews } : {}),
    relationship: text(parameters, 'RelationshipName'),
    searchEnabled: text(parameters, 'EnableQuickFind') === 'true',
    recordsPerPage: Number(text(parameters, 'RecordsPerPage')) || undefined,
    ...componentBindings(control),
    fields: viewFields(view),
    fetchXml: view?.fetchXml,
    label: label(child(cell, 'labels'), lcid),
    // A hidden label leaves the subgrid heading empty.
    ...(cell.attrs.showlabel === 'false' ? { showLabel: false } : {}),
    colspan: Number(cell.attrs.colspan) || 1,
    rowspan: Number(cell.attrs.rowspan) || 1,
  };
}

function quickFormCell(cell, control, quickForms, context) {
  const { metadata, lcid, dependencyDepth } = context;
  const reference = descendants(parseSolutionXml(quickForms), 'QuickFormId')[0];
  const quickForm = metadata.forms.find(
    (candidate) => candidate.id === norm(reference?.text) && candidate.entity === norm(reference?.attrs.entityname),
  );
  return {
    type: 'quickform',
    id: control.attrs.id,
    lookup: norm(control.attrs.datafieldname),
    entity: norm(reference?.attrs.entityname),
    schema: quickForm
      ? formSchema(
          quickForm,
          {
            name: label(child(cell, 'labels'), lcid) ?? quickForm.name,
            mode: 100000002,
            metadata: {},
          },
          metadata,
          dependencyDepth + 1,
        )
      : null,
    label: label(child(cell, 'labels'), lcid),
    colspan: Number(cell.attrs.colspan) || 1,
  };
}

/** Identifies a bound column the portal can render as a standard textarea. */
export function isNativeTextarea(field, type = String(field.dataverseType ?? '').toLowerCase()) {
  return (
    /^(memo|ntext)$/.test(type) || field.type === 'textarea' || String(field.format ?? '').toLowerCase() === 'textarea'
  );
}

/**
 * A lookup control's "related records filtering" (form XML FilterRelationshipName, DependentAttributeName
 * `<table>.<column>`, DependentAttributeType): the lookup lists only rows related through the relationship to the
 * record the dependent column holds. Power Pages renders it on the lookup grid (data-filter-*).
 */
function lookupRelatedRecordFilter(parameters) {
  const relationship = String(text(parameters, 'FilterRelationshipName') ?? '').trim();
  const dependent = String(text(parameters, 'DependentAttributeName') ?? '').trim();
  if (!relationship || !dependent) return {};
  return {
    lookupRelatedFilter: {
      relationship,
      entity: String(text(parameters, 'DependentAttributeType') ?? '').trim(),
      attribute: dependent.includes('.') ? dependent.slice(dependent.lastIndexOf('.') + 1) : dependent,
      allowFilterOff: norm(text(parameters, 'AllowFilterOff')) === 'true',
    },
  };
}

function fieldCell(cell, control, parameters, context, fields) {
  const { metadata, lcid, componentBindings, richTextControls, known, referenceFields } = context;
  const name = norm(control.attrs.datafieldname);
  const rowspan = Number(cell.attrs.rowspan);
  const lookupViewId = norm(text(parameters, 'DefaultViewId'));
  const lookupView = metadata.views.find((view) => view.id === lookupViewId);
  // With the view picker enabled, the control's other AvailableViewIds of the same table are offered beside the default view.
  const otherViews =
    lookupView && norm(text(parameters, 'DisableViewPicker')) !== 'true'
      ? String(text(parameters, 'AvailableViewIds') ?? '')
          .split(',')
          .map(norm)
          .filter((id, index, ids) => id && id !== lookupViewId && ids.indexOf(id) === index)
          .map((id) => metadata.views.find((view) => view.id === id && view.entity === lookupView.entity))
          .filter(Boolean)
      : [];
  const controlDefinition = {
    ...referenceFields[name],
    ...known[name],
    name,
    id: control.attrs.id ?? name,
    label: label(child(cell, 'labels'), lcid) ?? known[name]?.label ?? referenceFields[name]?.label ?? name,
    // Form XML read-only; column create/update validity (validForCreate/validForUpdate)
    // applies to the mode the form renders in (an inactive record renders read-only).
    readOnly: control.attrs.disabled === 'true',
    hidden: cell.attrs.visible === 'false',
    showLabel: cell.attrs.showlabel !== 'false',
    controlClassId: norm(control.attrs.classid),
    ...componentBindings(control),
    ...(richTextControls.has(norm(control.attrs.uniqueid))
      ? {
          richText: richTextControls.get(norm(control.attrs.uniqueid)),
        }
      : {}),
    lookupViewId,
    ...lookupRelatedRecordFilter(parameters),
    ...(lookupView
      ? {
          lookupView: {
            id: lookupView.id,
            entity: lookupView.entity,
            fetchXml: lookupView.fetchXml,
            fields: lookupView.fields,
            sourceFile: lookupView.file,
          },
        }
      : {}),
    ...(otherViews.length
      ? {
          lookupOtherViews: otherViews.map((view) => ({
            id: view.id,
            entity: view.entity,
            fetchXml: view.fetchXml,
            fields: view.fields,
            sourceFile: view.file,
          })),
        }
      : {}),
    colspan: Number(cell.attrs.colspan) || 1,
    rowspan: rowspan || 1,
  };
  // A default one-row table cell can still have a default-height textarea.
  if (!rowspan && isNativeTextarea(controlDefinition)) controlDefinition.rowspanDefaulted = true;
  fields.push(controlDefinition);
  return controlDefinition;
}

function buildFormCell(cell, context, fields) {
  const { lcid } = context;
  const control = child(cell, 'control');
  const parameters = child(control, 'parameters');
  if (
    norm(control?.attrs.classid) === '06375649-c143-495e-a496-c962e5b4488e' ||
    control?.attrs.indicationOfNotes === 'true'
  )
    return notesCell(cell, control, parameters, lcid);
  if (norm(control?.attrs.classid) === WEB_RESOURCE_CLASS) return webResourceCell(cell, control, parameters, lcid);
  const datasetControl = Boolean(text(parameters, 'TargetEntityType') && text(parameters, 'ViewId'));
  if (control?.attrs.indicationOfSubgrid === 'true' || norm(control?.attrs.classid) === SUBGRID_CLASS || datasetControl)
    return subgridCell(cell, control, parameters, context);
  const quickForms = text(parameters, 'QuickForms');
  if (quickForms) return quickFormCell(cell, control, quickForms, context);
  if (!control?.attrs.datafieldname)
    return {
      spacer: true,
      colspan: Number(cell.attrs.colspan) || 1,
      rowspan: Number(cell.attrs.rowspan) || 1,
    };
  return fieldCell(cell, control, parameters, context, fields);
}

function buildFormSection(section, context, fields) {
  if (section.attrs.visible === 'false') return { name: section.attrs.name, hidden: true, rows: [] };
  const rows = [];
  for (const row of child(section, 'rows')?.children ?? []) {
    const cells = [];
    for (const cell of row.children) cells.push(buildFormCell(cell, context, fields));
    rows.push(cells);
  }
  return {
    name: section.attrs.name,
    label: label(child(section, 'labels'), context.lcid),
    showLabel: section.attrs.showlabel === 'true',
    columnWidths: /^1{1,4}$/.test(section.attrs.columns ?? '')
      ? [...section.attrs.columns].map(() => 100 / section.attrs.columns.length)
      : undefined,
    rows,
  };
}

function buildFormTab(tab, context, fields) {
  const columns = [];
  for (const column of child(tab, 'columns')?.children ?? []) {
    const sections = [];
    for (const section of child(column, 'sections')?.children ?? [])
      sections.push(buildFormSection(section, context, fields));
    columns.push({ width: column.attrs.width, sections });
  }
  return {
    name: tab.attrs.name,
    label: label(child(tab, 'labels'), context.lcid),
    showLabel: tab.attrs.showlabel === 'true',
    columns,
  };
}

function customControlBinding(parameter, value, type) {
  if (parameter.name === 'data-set')
    return {
      kind: 'dataset',
      viewId: norm(text(parameter, 'ViewId')) || null,
      entity: norm(text(parameter, 'TargetEntityType')) || null,
      xml: serialize(parameter),
    };
  if (parameter.attrs.static === 'true') return { kind: 'static', value, type };
  if (!parameter.children.length && /^[a-z_][a-z\d_]*$/i.test(value))
    return { kind: 'binding', column: norm(value), type };
  return { kind: 'unresolved', value, type, xml: serialize(parameter) };
}

function customControlVariants(description, form) {
  const variants = [];
  for (const control of descendants(description, 'customControl')) {
    if (!control.attrs.name) continue;
    const parameters = Object.create(null);
    for (const parameter of child(control, 'parameters')?.children ?? []) {
      const key = parameter.name === 'data-set' ? parameter.attrs.name : parameter.name;
      if (!key) continue;
      const value = parameter.text.trim();
      const type = parameter.attrs.type;
      const binding = customControlBinding(parameter, value, type);
      parameters[key] = Object.hasOwn(parameters, key)
        ? { kind: 'unresolved', reason: 'Duplicate exported property binding' }
        : binding;
    }
    variants.push({
      name: control.attrs.name,
      id: norm(control.attrs.id) || null,
      formFactor: control.attrs.formFactor ?? null,
      parameters,
      boundAttributes: [
        ...new Set(
          Object.values(parameters)
            .filter((value) => value.kind === 'binding')
            .map((value) => value.column),
        ),
      ],
      sourceFile: form.file,
      controlId: norm(description.attrs.forControl),
    });
  }
  return [norm(description.attrs.forControl), variants];
}

function componentBindingsFor(customControls, control) {
  const variants = customControls.get(norm(control?.attrs.uniqueid)) ?? customControls.get(norm(control?.attrs.id));
  if (!variants?.length) return {};
  const codeComponent = variants.find(
    (component) =>
      component.formFactor === '0' && component.name !== 'MscrmControls.RichTextEditor.RichTextEditorControl',
  );
  return { codeComponents: variants, ...(codeComponent ? { codeComponent } : {}) };
}

function richTextControlsOf(tree) {
  return new Map(
    descendants(tree, 'controlDescription').flatMap((description) => {
      const custom = descendants(description, 'customControl').find(
        (control) => control.attrs.name === 'MscrmControls.RichTextEditor.RichTextEditorControl',
      );
      return custom
        ? [
            [
              norm(description.attrs.forControl),
              {
                name: custom.attrs.name,
                configUrl: text(child(custom, 'parameters'), 'configUrl') ?? null,
                // The FormXml control uniqueid names the hosted editor element (PcfControl_<hex>).
                controlId: norm(description.attrs.forControl),
              },
            ],
          ]
        : [];
    }),
  );
}

function selectFormTabs(tree, definition, lcid) {
  const selectedTab = norm(field(definition.metadata, 'tabname'));
  const tabs = descendants(tree, 'tab');
  // Legacy tab selection: no tab name renders
  // every visible tab; otherwise the first tab whose name matches, else the first whose
  // label matches, else the first visible tab.
  const visibleTab = tabs.find((tab) => tab.attrs.visible === undefined || tab.attrs.visible === 'true');
  let tabSelection = null;
  let chosen = tabs;
  if (selectedTab) {
    const byName = tabs.find((tab) => norm(tab.attrs.name) === selectedTab || norm(tab.attrs.id) === selectedTab);
    const byLabel = byName ? null : tabs.find((tab) => norm(label(child(tab, 'labels'), lcid)) === selectedTab);
    const tab = byName ?? byLabel ?? visibleTab ?? null;
    tabSelection = {
      requested: field(definition.metadata, 'tabname'),
      matched: chooseLazily(
        () => byName,
        () => 'name',
        () =>
          chooseLazily(
            () => byLabel,
            () => 'label',
            () => (tab ? 'first-visible' : 'none'),
          ),
      ),
      tab: tab?.attrs.name ?? null,
    };
    chosen = tab ? [tab] : [];
  }
  return { chosen, tabSelection };
}

/**
 * Discover unpacked solution forms/views and table columns for portal tables.
 * Roots may be repositories, solution trees or a common parent; the shared scan
 * orders layers and caches parsed files (see solution-schema.mjs).
 */
/* NOSONAR: preserve asynchronous lifecycle and concurrent operation ordering */ export async function importSolutionMetadata(
  roots,
  {
    entities,
    portal,
    lcid = 1033,
    scan,
    schema,
    sideHashes,
    cache,
    cacheFile,
    order = 'explicit',
    observed,
    pluginAssemblyBuilds = null,
    pluginAssemblySources = null,
    selectedPluginRoot = null,
  } = {},
) {
  if (portal && !entities) entities = portalMetadataEntities(portal);
  roots = Array.isArray(roots) ? roots : [roots];
  scan ??= await scanSolutionSources(roots, { cache, cacheFile, order });
  sideHashes ??= solutionSideFileHashes(scan.layers, scan.cache);
  schema ??= buildSolutionSchema(scan, { lcid, sideHashes });
  const names = entities?.length ? new Set(entities.map(norm)) : null;
  const diagnostics = [];
  const fingerprint = createHash('sha256');
  const files = scan.layers.flatMap((layer, layerIndex) =>
    layer.files
      .filter((file) => ['entity', 'form', 'view'].includes(file.kind))
      .map((file) => ({ ...file, entity: norm(file.entityDir), layerIndex })),
  );
  const parse = async (file) => {
    if (file.parsed) return file.parsed;
    try {
      const parser = file.kind === 'form' ? parseFormDocument : parseViewDocument;
      const { value, hash } = await scan.cache.parse(
        file.path,
        (file.kind === 'form' ? FORM_PARSER_ID : VIEW_PARSER_ID) + ':' + lcid,
        (xml) => parser(xml, file.entity, file.path, lcid),
        { stamp: file.stamp },
      );
      file.hash = hash;
      file.parsed = value;
    } catch (error) {
      file.parsed = { forms: [], views: [], viewRefs: [], entityRefs: [] };
      diagnostics.push({ code: 'SOLUTION_METADATA_PARSE_ERROR', file: file.path, message: error.message });
    }
    return file.parsed;
  };
  // Follow form dependencies into other tables (quick views and subgrids).
  // A portal's basic forms alone do not describe its complete solution inputs.
  if (names) {
    const viewEntities = new Map(
      files.filter((f) => f.kind === 'view').map((f) => [norm(path.basename(f.path, '.xml')), f.entity]),
    );
    const inspected = new Set();
    let expanded;
    do {
      expanded = false;
      const pending = files.filter((f) => f.kind === 'form' && names.has(f.entity) && !inspected.has(f));
      await mapLimit(pending, IO_CONCURRENCY, parse);
      for (const file of pending) {
        inspected.add(file);
        for (const viewId of file.parsed.viewRefs ?? []) {
          const entity = viewEntities.get(viewId);
          if (entity && !names.has(entity)) {
            names.add(entity);
            expanded = true;
          }
        }
        for (const entity of file.parsed.entityRefs ?? [])
          if (!names.has(entity)) {
            names.add(entity);
            expanded = true;
          }
      }
    } while (expanded);
  }
  const candidates = files.filter((file) => !names || names.has(file.entity));
  await mapLimit(
    candidates.filter((f) => f.kind !== 'entity'),
    IO_CONCURRENCY,
    parse,
  );
  const forms = [],
    views = [];
  // Rows are collected layer by layer: embedded components, then that layer's parsed FormXml/SavedQueries files.
  // The dedupe below keeps the last row, so the later selected layer wins whichever way it carries the component.
  for (const [layerIndex, layer] of scan.layers.entries()) {
    for (const document of layer.documents) {
      const components = document.facts.appComponents;
      for (const form of components?.forms ?? [])
        if (!names || names.has(form.entity))
          forms.push({ ...form, name: pickLabel(form.nameLabels, lcid) ?? form.name, file: document.file });
      for (const view of components?.views ?? [])
        if (!names || names.has(view.entity))
          views.push({ ...view, name: pickLabel(view.nameLabels, lcid) ?? view.name, file: document.file });
      if (
        components?.forms?.length ||
        components?.views?.length ||
        document.facts.apps?.length ||
        document.facts.appMaps?.length
      )
        fingerprint.update(document.hash ?? '');
    }
    for (const file of candidates) {
      if (file.layerIndex !== layerIndex) continue;
      if (file.kind === 'form') forms.push(...file.parsed.forms);
      else if (file.kind === 'view') views.push(...file.parsed.views);
    }
  }
  const entityDocs = new Map(scan.layers.flatMap((layer) => layer.documents.map((doc) => [doc.file, doc.hash])));
  for (const file of candidates) {
    fingerprint
      .update(file.path)
      .update('\0')
      .update(file.hash ?? entityDocs.get(file.path) ?? '')
      .update('\0');
  }
  // Table columns come from the merged schema; only tables with exported definitions are listed.
  // tableCatalog names every table the selected sources define, loaded or not, with its entity set, so a caller can
  // tell a table these sources lack from one this import did not request (and request it on demand).
  const tables = {},
    tableCatalog = {};
  for (const [name, table] of Object.entries(schema.tables)) {
    if (!table.layers?.length && table.origin !== 'dataverse-reference') continue;
    tableCatalog[name] = { entitySet: table.entitySet ?? null, entitySetSource: table.entitySetSource ?? null };
    if (names && !names.has(name)) continue;
    tables[name] = {
      entity: name,
      label: table.labels?.[String(lcid)] ?? Object.values(table.labels ?? {})[0],
      collectionLabel: table.collectionLabels?.[String(lcid)] ?? Object.values(table.collectionLabels ?? {})[0],
      fields: tableFields(schema, name, { lcid, diagnostics }),
      sources: [...table.sources],
      entitySet: table.entitySet,
      entitySetSource: table.entitySetSource,
      ownership: table.ownership,
      tableType: table.tableType,
      grid: table.grid,
      dataSourceId: table.dataSourceId,
      dataProviderId: table.dataProviderId,
      changeTrackingEnabled: table.changeTrackingEnabled,
      isOptimisticConcurrencyEnabled: table.isOptimisticConcurrencyEnabled,
      primaryIdAttribute: table.primaryIdAttribute,
      primaryNameAttribute: table.primaryNameAttribute,
      ...(table.isActivity === undefined ? {} : { isActivity: table.isActivity }),
      schemaComplete: table.schemaComplete,
      completeness: table.completeness,
    };
  }
  const dedupe = (rows, kind) => {
    const map = new Map();
    for (const row of rows) {
      const key = `${row.entity}/${row.id}`;
      const before = map.get(key);
      // One source file read both as an embedded component and as a parsed file is not a layer variant.
      if (
        before &&
        before.file !== row.file &&
        (kind === 'form' ? before.xml !== row.xml : before.fetchXml !== row.fetchXml)
      )
        diagnostics.push({
          code: 'SOLUTION_LAYER_VARIANTS',
          kind,
          id: row.id,
          entity: row.entity,
          selected: row.file,
          previous: before.file,
          message:
            'Multiple source layers provide this component; the last selected root and source file wins. This does not identify the deployed layer.',
        });
      map.set(key, row);
    }
    return [...map.values()];
  };
  const plugins = await resolvePluginSourceFiles(
    attachSolutionAssemblyContent(
      importSolutionPlugins(scan.layers, {
        sdkMessages: observed?.sdkMessages,
        businessLogicOwnership: observed?.businessLogicOwnership,
      }),
      scan.layers,
      pluginAssemblyBuilds,
      selectedPluginRoot,
      pluginAssemblySources,
    ),
    observed?.pluginSources,
    portal?.sourceDir,
  );
  fingerprint.update(plugins.fingerprint);
  diagnostics.push(...plugins.diagnostics);
  const metadata = {
    lcid,
    // Hashes belong to the bytes actually parsed, not a later filesystem read.
    // Inspection/render provenance can detect edits between import and use.
    sourceRevisions: Object.fromEntries(
      [
        ...scan.layers.flatMap((layer) => layer.documents.map((document) => [document.file, document.hash])),
        ...candidates.map((file) => [file.path, file.hash ?? entityDocs.get(file.path)]),
      ].filter(([, revision]) => typeof revision === 'string'),
    ),
    roots: scan.inputs.filter((input) => !['missing', 'unsupported'].includes(input.type)).map((input) => input.input),
    layers: schema.layers,
    entities: tables,
    tableCatalog,
    // The table names this import was limited to (null: every table).
    requestedTables: names ? [...names] : null,
    forms: dedupe(forms, 'form'),
    views: dedupe(views, 'view'),
    sourceComponents: [
      ...new Map(
        scan.layers
          .flatMap((layer) => layer.documents.flatMap((document) => document.facts.recordComponents ?? []))
          .map((component) => [
            `${component.kind}/${component.id}`,
            { ...component, row: { ...component.row, name: pickLabel(component.labels, lcid) ?? component.row.name } },
          ]),
      ).values(),
    ],
    plugins,
    diagnostics,
    filesRead: candidates.length,
    fingerprint: fingerprint.digest('hex'),
    contentFingerprint: solutionContentFingerprint(scan.layers, { lcid, files: candidates, sideHashes }),
  };
  if (portal) {
    const applied = applySolutionMetadata(portal, metadata);
    return {
      ...metadata,
      ...applied,
      summary: {
        sources: metadata.roots,
        layers: schema.layers.length,
        filesRead: metadata.filesRead,
        forms: metadata.forms.length,
        views: metadata.views.length,
        resolved: applied.counts,
        unresolved: applied.diagnostics.filter((d) =>
          /UNRESOLVED|MAPPING_ERROR|SYSTEMFORM_INELIGIBLE_TYPE/.test(d.code),
        ).length,
      },
    };
  }
  return metadata;
}

function formSchema(form, definition, metadata, dependencyDepth = 0) {
  if (dependencyDepth > 8) throw new Error('Quick form dependency nesting exceeds eight levels');
  const tree = parseSolutionXml(form.xml),
    lcid = metadata.lcid ?? 1033;
  const customControls = new Map(
    descendants(tree, 'controlDescription').map((description) => customControlVariants(description, form)),
  );
  const componentBindings = (control) => componentBindingsFor(customControls, control);
  const richTextControls = richTextControlsOf(tree);
  const { chosen, tabSelection } = selectFormTabs(tree, definition, lcid);
  const fields = [];
  const layout = [];
  const known = metadata.entities[form.entity]?.fields ?? {};
  const context = {
    metadata,
    lcid,
    componentBindings,
    richTextControls,
    dependencyDepth,
    known,
    referenceFields: standardFields(form.entity),
  };
  for (const tab of chosen) {
    // Native portal controls omit systemform tabs explicitly marked invisible.
    // Their repeated bindings must not become extra required browser controls.
    if (tab.attrs.visible === 'false') continue;
    layout.push(buildFormTab(tab, context, fields));
  }
  return {
    entity: form.entity,
    title: definition.name,
    formId: form.id,
    formName: form.name,
    fields,
    layout,
    source: 'unpacked-systemform',
    sourceFile: form.file,
    mode: definition.mode,
    ...(tabSelection ? { tabSelection } : {}),
  };
}

/**
 * The schema of the systemform a form definition selects (entity and form name, or form id), by
 * the same selection resolve() applies: matching systemforms of an eligible type (Main), the
 * first one. Null when none matches. Used for definitions that are not exported basic forms, such
 * as a multistep step's reference read-only form.
 */
export function systemFormSchemaFor(definition, metadata) {
  if (!definition || !Array.isArray(metadata?.forms)) return null;
  const choices = matchingSystemForms(definition, metadata.forms).filter(portalFormEligible);
  return choices.length ? formSchema(choices[0], definition, metadata) : null;
}

function withSaveFields(schema, definition, portal, metadata) {
  const onSaveFields = (portal.records ?? [])
    .filter(
      (row) =>
        ['basicformmetadata', 'advancedformmetadata'].includes(row.kind) &&
        formMetadataApplies(row) &&
        field(row, 'setvalueonsave', false) === true &&
        (norm(field(row, 'entityform')) === norm(definition.id) ||
          norm(field(row, 'webformstep')) === norm(definition.id)),
    )
    .map((row) => {
      const name = norm(field(row, 'attributelogicalname')),
        attribute = metadata.entities[schema.entity]?.fields[name];
      if (!attribute) throw new Error(`On-save attribute '${name}' is absent in the imported table metadata`);
      return { ...attribute, name };
    });
  const associationName = norm(
    field(
      definition.metadata,
      'targetentityportaluserlookupattribute',
      field(definition.metadata, 'portaluserlookupattribute'),
    ),
  );
  let currentUserAssociationField;
  if (field(definition.metadata, 'associatecurrentportaluser', false) === true && associationName) {
    const attribute = metadata.entities[schema.entity]?.fields[associationName];
    if (!attribute)
      throw new Error(
        `Current-user association attribute '${associationName}' is absent in the imported table metadata`,
      );
    currentUserAssociationField = { ...attribute, name: associationName };
  }
  return {
    ...schema,
    onSaveFields,
    ...(currentUserAssociationField ? { currentUserAssociationField } : {}),
  };
}

function resolveSystemForm(definition, portal, metadata, diagnostics) {
  const matches = matchingSystemForms(definition, metadata.forms);
  const choices = matches.filter(portalFormEligible);
  if (matches.length && !choices.length)
    diagnostics.push({
      code: 'SYSTEMFORM_INELIGIBLE_TYPE',
      id: definition.id,
      entity: definition.entityName,
      candidates: matches.map(({ id, formType, systemFormType, file }) => ({
        formId: id,
        formType,
        systemFormType,
        sourceFile: file,
      })),
      message: 'Matching exported forms have a declared non-Main type; no portal form layout is selected.',
    });
  if (!choices.length) return null;
  // Legacy form selection: the first systemform
  // with the name. Dataverse retrieval order is not observable locally; layer and file
  // order stand in for it and the other candidates are reported.
  if (choices.length > 1)
    diagnostics.push({
      code: 'SYSTEMFORM_NAME_AMBIGUOUS',
      id: definition.id,
      entity: definition.entityName,
      name: definition.formName,
      formId: choices[0].id,
      sourceFile: choices[0].file,
      candidates: choices.map((choice) => ({ formId: choice.id, sourceFile: choice.file })),
      message: `${choices.length} active systemforms are named ${definition.formName}; the first (${choices[0].id}) is used. Set the form ID on the basic form to choose another.`,
    });
  const schema = formSchema(choices[0], definition, metadata);
  if (schema.tabSelection && !['name', 'label'].includes(schema.tabSelection.matched))
    diagnostics.push({
      code: 'SYSTEMFORM_TAB_FALLBACK',
      id: definition.id,
      formId: schema.formId,
      requested: schema.tabSelection.requested,
      tab: schema.tabSelection.tab,
      message: schema.tabSelection.tab
        ? `No tab of ${schema.formName} is named or labelled '${schema.tabSelection.requested}'; the first visible tab '${schema.tabSelection.tab}' is rendered.`
        : `No tab of ${schema.formName} is named or labelled '${schema.tabSelection.requested}' and the form has no visible tab.`,
    });
  return withSaveFields(schema, definition, portal, metadata);
}

function mapPortalForms(portal, componentSchemas, diagnostics, resolve) {
  for (const definition of portal.forms) {
    try {
      const diagnosticStart = diagnostics.length;
      const schema = resolve(definition);
      // Keyed by record ID only: a name is not unique across basic forms and lists, so a name key let a form
      // without its own FormXml pick up a same-named list's view (or another form's layout).
      if (schema) componentSchemas[definition.id] = schema;
      else if (!diagnostics.slice(diagnosticStart).some((item) => item.code === 'SYSTEMFORM_INELIGIBLE_TYPE'))
        diagnostics.push({
          code: 'SYSTEMFORM_UNRESOLVED',
          id: definition.id,
          entity: definition.entityName,
          name: definition.formName,
          message: 'No matching systemform exists in the selected solution sources',
        });
    } catch (error) {
      diagnostics.push({ code: 'SYSTEMFORM_MAPPING_ERROR', id: definition.id, message: error.message });
    }
  }
}

function mapPortalLists(portal, metadata, componentSchemas, diagnostics) {
  for (const list of portal.lists) {
    const viewId = norm(field(list.metadata, 'view'));
    const view = metadata.views.find(
      (candidate) => candidate.entity === norm(list.entityName) && candidate.id === viewId,
    );
    if (view) {
      const schema = {
        entity: view.entity,
        title: list.name,
        viewId: view.id,
        fetchXml: view.fetchXml,
        fields: view.fields.map((item) => ({
          ...metadata.entities[view.entity]?.fields[item.name],
          ...item,
        })),
        source: 'unpacked-savedquery',
        sourceFile: view.file,
      };
      componentSchemas[list.id] = schema;
    } else
      diagnostics.push({
        code: 'SYSTEMVIEW_UNRESOLVED',
        id: list.id,
        viewId,
        entity: list.entityName,
        message: 'No matching savedquery exists in the selected solution sources',
      });
  }
}

function conditionStep(step) {
  return {
    stepId: step.id,
    type: 'condition',
    condition: field(step, 'condition'),
    nextStepId: norm(field(step, 'nextstep')),
    conditionDefaultNextStepId: norm(field(step, 'conditiondefaultnextstep')),
    js: step.customJavascript,
    metadata: step,
  };
}

function redirectStep(step, portal) {
  const target = portal.pages.find((page) => page.id === norm(field(step, 'redirectwebpage')));
  const redirectUrl = target?.url ?? field(step, 'redirecturl');
  if (!redirectUrl) throw new Error('Redirect step has no resolvable exported target page or URL');
  return {
    stepId: step.id,
    type: 'redirect',
    redirectUrl,
    appendRecordId: field(step, 'redirecturlappendentityidquerystring', false),
    recordQueryName: field(step, 'redirecturlquerystringname'),
    js: step.customJavascript,
    metadata: step,
  };
}

function loadFormStep(step, form, metadata, diagnostics, resolve) {
  const definition = {
    id: step.id,
    name: step.name,
    entityName: field(step, 'targetentitylogicalname', field(step, 'entityname')),
    formName: field(step, 'formname'),
    // PAC omits default-valued columns; the platform default is Insert.
    mode: field(step, 'mode', 100000000),
    metadata: step,
  };
  const diagnosticStart = diagnostics.length;
  const schema = resolve(definition);
  if (schema) {
    schema.stepId = step.id;
    schema.nextStepId = norm(field(step, 'nextstep'));
    schema.js = step.customJavascript;
    schema.metadata = step;
    return schema;
  }
  if (!diagnostics.slice(diagnosticStart).some((item) => item.code === 'SYSTEMFORM_INELIGIBLE_TYPE'))
    diagnostics.push({
      code: 'ADVANCEDFORM_STEP_UNRESOLVED',
      id: step.id,
      form: form.id,
      entity: definition.entityName,
      formName: definition.formName,
      message: 'The exported load step has no matching eligible Dataverse systemform layout.',
    });
  return null;
}

function mapAdvancedStep(step, form, portal, metadata, diagnostics, { componentSchemas, resolve, schemas }) {
  try {
    const type = Number(field(step, 'type', 100000001));
    if (type === 100000000) {
      const schema = conditionStep(step);
      schemas.push(schema);
      componentSchemas[step.id] = schema;
      return;
    }
    if (type === 100000003) {
      schemas.push(redirectStep(step, portal));
      componentSchemas[step.id] = schemas.at(-1);
      return;
    }
    if (![100000001, 100000002].includes(type))
      throw new Error(`Exported multistep type '${type}' is unsupported; it is not a Load Form or Load Tab.`);
    const schema = loadFormStep(step, form, metadata, diagnostics, resolve);
    if (!schema) return;
    schemas.push(schema);
    componentSchemas[step.id] = schema;
  } catch (error) {
    diagnostics.push({ code: 'ADVANCEDFORM_STEP_MAPPING_ERROR', id: step.id, message: error.message });
  }
}

function mapAdvancedForms(portal, metadata, componentSchemas, diagnostics, resolve) {
  for (const form of portal.advancedForms ?? []) {
    const graph = advancedFormGraph(form, portal.records);
    diagnostics.push(...graph.diagnostics);
    const schemas = [];
    for (const step of graph.steps)
      mapAdvancedStep(step, form, portal, metadata, diagnostics, { componentSchemas, resolve, schemas });
    const start = graph.initialStepId;
    const schema = schemas.find((item) => norm(item.stepId) === start);
    if (schema)
      componentSchemas[form.id] = {
        ...schema,
        steps: schemas,
        initialStepId: start,
      };
    else
      diagnostics.push({
        code: 'ADVANCEDFORM_UNRESOLVED',
        id: form.id,
        initialStepId: start || null,
        mappedStepIds: schemas.map((step) => step.stepId),
        message:
          'The declared initial step has no mapped layout in the selected solution sources; another step is not selected instead',
      });
  }
}

export function applySolutionMetadata(portal, metadata) {
  const componentSchemas = {};
  const diagnostics = [...metadata.diagnostics];
  const resolve = (definition) => resolveSystemForm(definition, portal, metadata, diagnostics);
  mapPortalForms(portal, componentSchemas, diagnostics, resolve);
  mapPortalLists(portal, metadata, componentSchemas, diagnostics);
  mapAdvancedForms(portal, metadata, componentSchemas, diagnostics, resolve);
  return {
    componentSchemas,
    diagnostics,
    counts: {
      forms: portal.forms.filter((f) => componentSchemas[f.id]).length,
      formsTotal: portal.forms.length,
      lists: portal.lists.filter((f) => componentSchemas[f.id]).length,
      listsTotal: portal.lists.length,
      advancedForms: (portal.advancedForms ?? []).filter((f) => componentSchemas[f.id]).length,
      solutionForms: metadata.forms.length,
      solutionViews: metadata.views.length,
      entities: Object.keys(metadata.entities).length,
    },
  };
}

// An exported plug-in assembly's bytes: the Solution's PluginAssemblies/<name>-<id>/<name>.dll (its FileName), read from the
// layer that exports the registration (directory or ZIP), its identity checked against the exported name and version. The
// bytes become the assembly row's content, so its steps run them like uploaded content (native n3-solution: an imported
// Solution's steps run). An export without the file (a Power Pages export carries no .dll) or with other bytes is a
// diagnostic and its steps stay placeholders. The side-file hashes of solutionContentFingerprint already cover the files.
// pluginAssemblyBuilds (a trusted folder of locally built assemblies, <registered name>.dll) replaces those bytes when its
// file has the registered identity (name, version, public key token); its bytes join the fingerprint here.
const ASSEMBLY_LIMIT = 16 * 1024 * 1024;
const registeredToken = (assembly) =>
  /(?:^|,)\s*PublicKeyToken\s*=\s*([^,\s]+)/i.exec(assembly.fullName ?? '')?.[1]?.toLowerCase();

/**
 * The plug-in assemblies the Solutions register, by name: `{ id, name, version, publicKeyToken, sourceFile, binaryPath }`.
 * `publicKeyToken` is null for an unsigned assembly and for a registration without its full name.
 */
export async function readSolutionPluginAssemblies(
  roots = requiredArgument('readSolutionPluginAssemblies(roots)', 'a Solution folder or ZIP, or a list of them'),
  { order = 'explicit' } = {},
) {
  const scan = await scanSolutionSources([roots].flat(), { order });
  try {
    return importSolutionPlugins(scan.layers)
      .assemblies.map((assembly) => {
        const token = registeredToken(assembly);
        return {
          id: assembly.id,
          name: assembly.name,
          version: assembly.version,
          publicKeyToken: token === 'null' ? null : (token ?? null),
          sourceFile: assembly.sourceFile,
          binaryPath: assembly.binaryPath,
        };
      })
      .sort((left, right) => left.name.localeCompare(right.name, 'en') || left.id.localeCompare(right.id, 'en'));
  } finally {
    scan.cache?.release();
  }
}

// Pin the DLL itself to the selected worktree. A link replacing the entire builds
// directory would pass the usual confinement check against the folder.
function selectedBuildPath(root, file) {
  const real = realLocalPath(file);
  const relative = path.relative(root, real);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
    throw new Error('The DLL is outside the selected plug-in worktree.');
  return real;
}

/** A local build of a registered assembly: null when absent, { file, invalid } when unusable, else { file, bytes, facts }. */
function readAssemblyBuild(folder, assembly, selectedPluginRoot) {
  const simple = String(assembly.name ?? '').trim();
  if (!folder || !simple) return null;
  if (/[\\/:]/.test(simple) || simple === '.' || simple === '..')
    return { file: simple, invalid: 'is not a file name of the builds folder' };
  const file = path.join(folder, `${simple}.dll`);
  let bytes, facts;
  try {
    const expectedRealPath = selectedPluginRoot == null ? undefined : selectedBuildPath(selectedPluginRoot, file);
    bytes = readLocalFileSync(file, { root: folder, maxBytes: ASSEMBLY_LIMIT, expectedRealPath });
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return null;
    return { file, invalid: `cannot be read (${error.message})` };
  }
  try {
    facts = inspectAssembly(bytes);
  } catch (error) {
    return {
      file,
      invalid: error instanceof InvalidAssembly ? 'is not a .NET assembly' : `cannot be inspected (${error.message})`,
    };
  }
  const token = registeredToken(assembly);
  const mismatch = [
    String(facts.name).toLowerCase() !== simple.toLowerCase() && `name ${facts.name}`,
    assembly.version && facts.version !== assembly.version && `version ${facts.version}`,
    token !== undefined &&
      (facts.publicKeyToken ?? 'null') !== token &&
      `public key token ${facts.publicKeyToken ?? 'null'}`,
  ].filter(Boolean);
  if (mismatch.length) {
    const registered = assembly.fullName ?? `${assembly.name} ${assembly.version ?? ''}`.trimEnd();
    return { file, invalid: `has ${mismatch.join(', ')}, not the registered ${registered}` };
  }
  return { file, bytes, facts };
}

// The exported assembly files of each Solution layer, by lower-case name, listed once per layer.
function exportedAssemblyFiles() {
  const filesOf = new Map();
  return (layer) => {
    if (!filesOf.has(layer))
      filesOf.set(
        layer,
        new Map(solutionLayerFiles(layer, /^pluginassemblies$/i).map((entry) => [entry.name.toLowerCase(), entry])),
      );
    return filesOf.get(layer);
  };
}

// The exported file: { bytes, facts } or { problem: [code, message] }.
function readExportedAssembly(layers, layerFiles, assembly, name) {
  const key = name.toLowerCase();
  const owner = layers.find((layer) => layer.documents?.some((document) => document.file === assembly.sourceFile));
  const entry = (owner ? [owner] : [...layers].reverse()).map((layer) => layerFiles(layer).get(key)).find(Boolean);
  if (!entry)
    return {
      problem: [
        'PLUGIN_ASSEMBLY_CONTENT_MISSING',
        `The exported assembly file ${name} is not in the Solution source; its steps need uploaded content or a trusted descriptor to run.`,
      ],
    };
  let bytes, facts;
  try {
    bytes = entry.read(ASSEMBLY_LIMIT);
    facts = inspectAssembly(bytes);
  } catch (error) {
    const reason = error instanceof InvalidAssembly ? 'is not a .NET assembly' : `cannot be read (${error.message})`;
    return { problem: ['PLUGIN_ASSEMBLY_CONTENT_INVALID', `The exported assembly file ${name} ${reason}.`] };
  }
  if (
    String(facts.name).toLowerCase() !== String(assembly.name).toLowerCase() ||
    (assembly.version && facts.version !== assembly.version)
  )
    return {
      problem: [
        'PLUGIN_ASSEMBLY_CONTENT_INVALID',
        `The exported assembly file ${name} is ${facts.name} ${facts.version}, not the registered ${assembly.name} ${assembly.version ?? ''}.`.trimEnd(),
      ],
    };
  return { bytes, facts };
}

const stepTypeName = (step) =>
  String(step.typeName ?? '')
    .split(',')[0]
    .trim();

function reportInvalidAssemblyBuild(plugins, assembly, build, name) {
  const used = name ? `the exported assembly file ${name} is used` : 'it is not used';
  plugins.diagnostics.push({
    code: 'PLUGIN_ASSEMBLY_BUILD_INVALID',
    severity: 'warning',
    assemblyId: assembly.id,
    file: build.file,
    message: `The local plug-in assembly build ${build.file} ${build.invalid}; ${used}.`,
  });
}

// The step then runs the exported file, which may be older than the sources.
function reportMissingAssemblyBuild(plugins, assembly, folder) {
  const file = path.join(folder, `${assembly.name}.dll`);
  plugins.diagnostics.push({
    code: 'PLUGIN_ASSEMBLY_BUILD_MISSING',
    severity: 'warning',
    assemblyId: assembly.id,
    file,
    message: `The registered plug-in assembly ${assembly.name} has no local build ${file}; its exported content is used when the Solution has it. Build it into that folder and reload Mirage.`,
  });
}

function buildProvenance({ assembly, build }) {
  return {
    assemblyId: assembly.id,
    name: build.facts.name,
    version: build.facts.version,
    file: build.file,
    sha256: createHash('sha256').update(build.bytes).digest('hex'),
  };
}

function reportLocalAssemblyBuild(plugins, assembly, { local, exported, name }) {
  // The registered types the build defines and the exported file (when readable) does not.
  const registered = new Set([
    ...(plugins.types ?? []).filter((type) => type.assemblyId === assembly.id).map((type) => type.name),
    ...(plugins.steps ?? []).filter((step) => step.assemblyId === assembly.id).map(stepTypeName),
  ]);
  registered.delete('');
  const inExport = new Set((exported?.facts?.types ?? []).map((type) => type.fullName));
  const inBuild = new Set(local.facts.types.map((type) => type.fullName));
  const typesAdded = [...registered].filter((type) => inBuild.has(type) && !inExport.has(type)).length;
  const replaced = name ? `the exported assembly file ${name}` : 'exported content';
  const provenance = buildProvenance({ assembly, build: local });
  plugins.selectedBuilds?.push(provenance);
  plugins.diagnostics.push({
    code: 'PLUGIN_ASSEMBLY_CONTENT_LOCAL_BUILD',
    severity: 'info',
    assemblyId: assembly.id,
    file: local.file,
    sha256: provenance.sha256,
    exportedFile: name || null,
    exportedProblem: exported?.problem?.[0] ?? null,
    typesAdded,
    message: `The plug-in assembly ${assembly.name} uses the local build ${local.file} instead of ${replaced}; it defines ${typesAdded} registered type(s) the exported file lacks.`,
  });
}

// A registration whose type the file does not define (the exported file is older than its step registrations) could only
// fail to load at its first run; it is unsupported from the start, with the reason, so mode selection skips it.
function markStepsMissingFromAssembly(plugins, assembly, { facts, local, name }) {
  const defined = new Set(facts.types.map((type) => type.fullName));
  for (const step of plugins.steps ?? []) {
    const typeName = stepTypeName(step);
    if (step.assemblyId !== assembly.id || !typeName || defined.has(typeName)) continue;
    step.typeMissingFrom = local ? local.file : name;
    if (local) step.typeMissingBuild = true;
    step.unsupported = pluginUnsupported(step);
    plugins.diagnostics.push({
      code: 'PLUGIN_TYPE_NOT_IN_ASSEMBLY',
      stepId: step.id,
      assemblyId: assembly.id,
      sourceFile: step.sourceFile ?? null,
      message: step.unsupported,
    });
  }
}

function attachAssemblyContent(assembly, build, { plugins, layers, layerFiles, digest }) {
  const name = String(assembly.binaryPath ?? '')
    .replaceAll('\\', '/')
    .replace(/^\/+/, '');
  if (!name && !build) return;
  const exported = name ? readExportedAssembly(layers, layerFiles, assembly, name) : null;
  if (build?.invalid) reportInvalidAssemblyBuild(plugins, assembly, build, name);
  const local = build && !build.invalid ? build : null;
  if (!local && (!exported || exported.problem)) {
    if (exported?.problem) {
      const [code, message] = exported.problem;
      plugins.diagnostics.push({ code, assemblyId: assembly.id, sourceFile: assembly.sourceFile ?? null, message });
    }
    return;
  }
  const { bytes, facts } = local ?? exported;
  if (local) reportLocalAssemblyBuild(plugins, assembly, { local, exported, name });
  assembly.content = Buffer.from(bytes).toString('base64');
  digest.update(assembly.id).update(bytes);
  markStepsMissingFromAssembly(plugins, assembly, { facts, local, name });
}

function assertSelectedBuild(plugins, assembly, folder, build) {
  if (!build)
    throw new Error(
      `Selected plug-in build ${path.join(folder, assembly.name + '.dll')} is missing. Supply the registered DLL or switch source profiles.`,
    );
  if (build.invalid) throw new Error(`Selected plug-in build ${build.file} ${build.invalid}.`);
  const types = new Map(build.facts.types.map((type) => [type.fullName, type]));
  for (const registration of plugins.types ?? []) {
    if (registration.assemblyId !== assembly.id || !registration.name) continue;
    const name = registration.name.split(',')[0].trim();
    const type = types.get(name);
    if (!type?.isPlugin && !type?.isWorkflowActivity)
      throw new Error(
        `Selected plug-in build ${build.file} does not define registered plug-in or workflow type ${name}.`,
      );
  }
  for (const step of plugins.steps ?? []) {
    if (step.assemblyId !== assembly.id) continue;
    const name = stepTypeName(step);
    if (name && !types.get(name)?.isPlugin)
      throw new Error(`Selected plug-in build ${build.file} must define step type ${name} implementing IPlugin.`);
  }
}

// Read one DLL at a time. Explicit selection must never turn into normal export fallback.
function* assemblyBuilds(plugins, buildsFolder, selectedPluginRoot) {
  if (buildsFolder != null && (typeof buildsFolder !== 'string' || !buildsFolder.trim()))
    throw new TypeError('pluginAssemblyBuilds must be a folder path');
  if (selectedPluginRoot != null) {
    if (!path.isAbsolute(selectedPluginRoot) || !buildsFolder)
      throw new Error('Select a plug-in worktree and configure its trusted pluginAssemblyBuilds folder.');
    if (!plugins.assemblies?.length)
      throw new Error('The selected Solutions have no registered plug-in assemblies for the selected build.');
  }
  for (const assembly of plugins.assemblies ?? []) {
    const build = readAssemblyBuild(buildsFolder, assembly, selectedPluginRoot);
    if (selectedPluginRoot != null) assertSelectedBuild(plugins, assembly, buildsFolder, build);
    yield { assembly, build };
  }
}

/** Check the selected Solution registrations against built files without running their code. */
export async function validateSelectedPluginBuilds(
  solutionRoots,
  pluginAssemblyBuilds,
  { order = 'explicit', root } = {},
) {
  if (!root) throw new Error('A selected plug-in build needs its worktree root.');
  const scan = await scanSolutionSources(solutionRoots, { order });
  try {
    const plugins = importSolutionPlugins(scan.layers);
    return Array.from(assemblyBuilds(plugins, pluginAssemblyBuilds, root), buildProvenance);
  } finally {
    scan.cache?.release();
  }
}

// Only timestamps are inspected. The configured source folders form one build unit, so a change to shared code
// warns for every older local DLL. Ignore generated output and links even when the checkout is the source folder.
function* pluginSourceFiles(folder) {
  const pending = [folder];
  let count = 0;
  while (pending.length) {
    const current = pending.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (++count > 100_000) throw new Error('source tree exceeds 100000 entries');
      const file = path.join(current, entry.name);
      if (entry.isDirectory() && !/^(?:bin|obj|node_modules|\..*)$/i.test(entry.name)) pending.push(file);
      if (entry.isFile() && /\.cs$/i.test(entry.name)) yield file;
    }
  }
}

function scanPluginSource(folder, diagnostics, newest) {
  try {
    for (const file of pluginSourceFiles(folder)) {
      const { mtimeMs } = fs.lstatSync(file);
      if (!newest || mtimeMs > newest.mtimeMs) newest = { file, mtimeMs, sourceRoot: folder };
    }
  } catch (error) {
    diagnostics.push({
      code: 'PLUGIN_ASSEMBLY_SOURCES_UNAVAILABLE',
      severity: 'warning',
      sourceRoot: folder,
      message: `Cannot check plug-in source timestamps in ${folder}: ${error.message}`,
    });
  }
  return newest;
}

function latestPluginSource(sources, diagnostics) {
  const folders = parseSetting('pluginAssemblySources', sources);
  const roots = new Set(Array.isArray(folders) ? folders : [folders]);
  let newest = null;
  for (const root of roots) newest = scanPluginSource(root, diagnostics, newest);
  return newest;
}

function attachSolutionAssemblyContent(plugins, layers, buildsFolder, selectedPluginRoot, sources) {
  const digest = createHash('sha256').update(plugins.fingerprint ?? '');
  if (selectedPluginRoot != null) plugins.selectedBuilds = [];
  const context = { plugins, layers, layerFiles: exportedAssemblyFiles(), digest };
  const latest = buildsFolder && sources != null && latestPluginSource(sources, plugins.diagnostics);
  for (const { assembly, build } of assemblyBuilds(plugins, buildsFolder, selectedPluginRoot)) {
    if (latest && build?.bytes && latest.mtimeMs > fs.statSync(build.file, { throwIfNoEntry: false })?.mtimeMs)
      plugins.diagnostics.push({
        code: 'PLUGIN_ASSEMBLY_BUILD_STALE',
        severity: 'warning',
        assemblyId: assembly.id,
        sourceRoot: latest.sourceRoot,
        sourceFile: latest.file,
        file: build.file,
        message: `Plug-in source ${latest.file} is newer than ${build.file}. Rebuild the assembly and reload Mirage.`,
      });
    if (buildsFolder && !build && assembly.name) reportMissingAssemblyBuild(plugins, assembly, buildsFolder);
    attachAssemblyContent(assembly, build, context);
  }
  plugins.fingerprint = digest.digest('hex');
  return plugins;
}
