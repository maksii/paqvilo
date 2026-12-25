// The component rows of an exported Solution that a request added to it (joinSolution): web resources, forms, views, processes,
// apps, site maps, plug-in assemblies and steps, connection references, environment variables and custom APIs. A component that
// the archive or the source has keeps its text except for what the row says otherwise; any other is written new. Where each
// one stands is recorded (2026-12-24, two runs; forms, flows, plug-in assemblies and steps from exports). What stands inside
// is recorded for those from exports and documented for a custom API (Learn "Create a custom API with solution files"); for
// the others it is what Mirage reads (solution-inventory.mjs, solution-schema.mjs, dataverse-solution-components.mjs).
import { isDeepStrictEqual } from 'node:util';
import { child, parseSolutionXml, serializeXml } from './solution-xml.mjs';
import { RECORD_COMPONENT_TYPE } from './solution-component-types.mjs';
import { isChangedSinceSource } from './kept-source-columns.mjs';
import { reflectAppMembers, siteMapElement } from './dataverse-solution-components.mjs';
import {
  childNamed,
  element,
  folder,
  guid,
  listOf,
  lower,
  read,
  refId,
  writeLabel,
  writeLocalized,
  writeValues,
} from './solution-security-export.mjs';

const LANGUAGE = '1033';
const SECURITY = new Set(['role', 'fieldsecurityprofile', 'maskingrule', 'attributemaskingrule']);
const TABLES = Object.keys(RECORD_COMPONENT_TYPE).filter((table) => !SECURITY.has(table));
const FLOW_CATEGORIES = new Set([5, 6]);
const STAMPS = /^(?:__sim|versionnumber$|(?:created|modified)(?:on|by|onbehalfby)$)/;
const idColumnOf = (table) => (table === 'systemform' ? 'formid' : `${table}id`);

const braced = (id) => `{${guid(id)}}`;
// A number, a flag and a lookup are no text: without one the row says nothing, as undefined does (writeValues).
const number = (value) => (value == null ? undefined : Number(value));
const managedValue = (value) => value?.Value ?? value;
const customizable = (row) => (managedValue(row.iscustomizable) === false ? 0 : 1);
// The files of a component are named after its letters and digits and its id in capitals.
const fileStem = (name, id) => `${String(name ?? '').replace(/[^\p{L}\p{N}_]/gu, '')}-${guid(id).toUpperCase()}`;
const parsed = (text) => {
  try {
    return parseSolutionXml(String(text));
  } catch {
    return null; // a definition that is no XML is stored as it was written, and has no place in the document
  }
};
const replaceChild = (node, name, replacement) => {
  if (!replacement) return;
  const at = node.children.findIndex((item) => lower(item.name) === lower(name));
  if (at < 0) node.children.push(replacement);
  else node.children[at] = replacement;
};
function writeName(node, name) {
  if (name == null) return;
  const list = listOf(node, 'LocalizedNames');
  if (!list.children.length)
    list.children.push(element('LocalizedName', { description: name, languagecode: LANGUAGE }));
  for (const label of list.children)
    if (String(label.attrs.languagecode) === LANGUAGE) label.attrs.description = String(name);
}
function writeNameAndDescription(node, row) {
  writeName(node, row.name);
  writeLocalized(node, 'Descriptions', 'Description', row.description);
}

// ---- The components of customizations.xml: where the element belongs, and what the row says of it

/** The element of a table; a form or view of a table outside the Solution gets one with its name only. */
function entityOf(root, logical, mappings) {
  const list = listOf(root, 'Entities');
  const nameOf = (node) =>
    child(child(node, 'EntityInfo'), 'entity')?.attrs.Name ??
    (childNamed(node, 'Name')?.attrs.OriginalName || childNamed(node, 'Name')?.text.trim());
  const known = list.children.find((node) => lower(nameOf(node)) === lower(logical));
  if (known) return known;
  const label = mappings?.[logical]?.dataverseMetadata?.labels?.DisplayName?.[LANGUAGE] ?? logical;
  const node = element('Entity', {}, '', [element('Name', { LocalizedName: label, OriginalName: logical }, logical)]);
  list.children.push(node);
  return node;
}

const FORM_TYPES = { 2: 'main', 5: 'mobile', 6: 'quick', 7: 'quickCreate', 11: 'card', 12: 'mainInteractive' };
const isDashboard = (row) => Number(row.type ?? 2) === 0 || !row.objecttypecode || row.objecttypecode === 'none';
function formList({ root, mappings }, row) {
  if (isDashboard(row)) return listOf(root, 'Dashboards');
  const list = listOf(entityOf(root, row.objecttypecode, mappings), 'FormXml');
  const type = FORM_TYPES[row.type ?? 2] ?? String(row.type);
  let forms = list.children.find((node) => node.name === 'forms' && lower(node.attrs.type) === lower(type));
  if (!forms) {
    forms = element('forms', { type });
    list.children.push(forms);
  }
  return forms;
}
const viewList = ({ root, mappings }, row) =>
  listOf(listOf(entityOf(root, row.returnedtypecode, mappings), 'SavedQueries'), 'savedqueries');

const flag = (value) => (value == null ? undefined : Number(value === true || value === 1 || value === '1'));
const WORKFLOW_FIELDS = [
  ['Type', 'type', number],
  ['Subprocess', 'subprocess', flag],
  ['Category', 'category', number],
  ['Mode', 'mode', number],
  ['Scope', 'scope', number],
  ['OnDemand', 'ondemand', flag],
  ['TriggerOnCreate', 'triggeroncreate', flag],
  ['TriggerOnDelete', 'triggerondelete', flag],
  ['TriggerOnUpdateAttributeList', 'triggeronupdateattributelist', (value) => value],
  ['AsyncAutodelete', 'asyncautodelete', flag],
  ['SyncWorkflowLogOnFailure', 'syncworkflowlogonfailure', flag],
  ['StateCode', 'statecode', number],
  ['StatusCode', 'statuscode', number],
  ['RunAs', 'runas', number],
  ['IsTransacted', 'istransacted', flag],
  ['UniqueName', 'uniquename', (value) => value],
  ['ModernFlowType', 'modernflowtype', number],
  ['PrimaryEntity', 'primaryentity', (value) => value],
];
function writeWorkflow({ put }, node, row) {
  writeValues(node, [['Name', row.name], ...WORKFLOW_FIELDS.map(([name, column, of]) => [name, of(row[column])])]);
  writeNameAndDescription(node, row);
  const isFlow = FLOW_CATEGORIES.has(Number(row.category));
  const [content, member, extension] = isFlow
    ? [row.clientdata, 'JsonFileName', 'json']
    : [row.xaml, 'XamlFileName', 'xaml'];
  if (content == null || content === '') return;
  if (!read(node, member))
    writeValues(node, [[member, `/Workflows/${fileStem(row.name, row.workflowid)}.${extension}`]]);
  put(read(node, member), Buffer.from(String(content)));
}

function writeWebResource({ put, contentOf }, node, row) {
  writeValues(node, [
    ['Name', row.name],
    ['DisplayName', row.displayname],
    ['Description', row.description],
    ['LanguageCode', number(row.languagecode)],
    ['WebResourceType', number(row.webresourcetype)],
  ]);
  if (!read(node, 'FileName'))
    writeValues(node, [['FileName', `/WebResources/${fileStem(row.name, row.webresourceid).replace(/-/, '')}`]]);
  const content = row.content ?? contentOf(row);
  if (content != null) put(read(node, 'FileName'), Buffer.from(content, 'base64'));
}

function writeForm(_context, node, row) {
  writeValues(node, [
    ['FormPresentation', number(row.formpresentation)],
    ['FormActivationState', row.formactivationstate ?? 1],
  ]);
  if (row.formxml) replaceChild(node, 'form', parsed(row.formxml));
  writeNameAndDescription(node, row);
}

function writeView(_context, node, row) {
  writeValues(node, [
    ['isquickfindquery', flag(row.isquickfindquery ?? false)],
    ['isdefault', flag(row.isdefault ?? false)],
    ['querytype', row.querytype ?? 0],
  ]);
  for (const name of ['layoutxml', 'fetchxml']) {
    const content = row[name] && parsed(row[name]);
    if (content) replaceChild(node, name, element(name, {}, '', [content]));
  }
  writeNameAndDescription(node, row);
}

function writeApp({ state }, node, row) {
  writeValues(node, [
    ['UniqueName', row.uniquename],
    ['WebResourceId', row.webresourceid == null ? undefined : guid(refId(row.webresourceid))],
    ['statecode', row.statecode ?? 0],
    ['statuscode', row.statuscode ?? 1],
    ['FormFactor', number(row.formfactor)],
    ['ClientType', number(row.clienttype)],
    ['NavigationType', number(row.navigationtype)],
  ]);
  writeNameAndDescription(node, row);
  reflectAppMembers(node, row, state);
}

function writeSiteMap(_context, node, row) {
  writeValues(node, [['SiteMapUniqueName', row.sitemapnameunique ?? row.appmoduleuniquename]]);
  // The row of an imported site map holds its whole element.
  if (row.sitemapxml && parsed(row.sitemapxml)) node.children = siteMapElement(node, row.sitemapxml).children;
  writeName(node, row.sitemapname ?? row.name);
}

function writeAssembly({ put, rowsOf }, node, row) {
  writeValues(node, [
    ['Description', row.description],
    ['IsolationMode', row.isolationmode ?? 2],
    ['SourceType', row.sourcetype ?? 0],
  ]);
  if (row.content) {
    const name = String(row.name).replace(/[^\p{L}\p{N}_]/gu, '');
    if (!read(node, 'FileName'))
      writeValues(node, [['FileName', `/PluginAssemblies/${fileStem(row.name, row.pluginassemblyid)}/${name}.dll`]]);
    put(read(node, 'FileName'), Buffer.from(row.content, 'base64'));
  }
  const list = listOf(node, 'PluginTypes');
  for (const type of rowsOf('plugintype')) {
    if (guid(refId(type.pluginassemblyid)) !== guid(row.pluginassemblyid)) continue;
    const name = type.typename ?? type.name;
    let item = list.children.find((entry) => guid(read(entry, 'PluginTypeId')) === guid(type.plugintypeid));
    if (!item) {
      const AssemblyQualifiedName = `${name}, ${assemblyFullName(row)}`;
      item = element('PluginType', { AssemblyQualifiedName, PluginTypeId: guid(type.plugintypeid), Name: name });
      list.children.push(item);
    }
    writeValues(item, [
      ['FriendlyName', type.friendlyname ?? name],
      ['WorkflowActivityGroupName', type.workflowactivitygroupname],
    ]);
  }
}
/** The full name of a plug-in assembly row. */
export const assemblyFullName = (row) =>
  `${row.name}, Version=${row.version}, Culture=${row.culture ?? 'neutral'}, PublicKeyToken=${row.publickeytoken ?? 'null'}`;

// The secure configuration of a step is no part of an export (recorded: an imported step has none).
function writeStep({ rowById }, node, row) {
  const type = rowById('plugintype', row.plugintypeid ?? row.eventhandler);
  const assembly = type && rowById('pluginassembly', type.pluginassemblyid);
  const handler = guid(refId(row.eventhandler) ?? refId(row.plugintypeid));
  const filter = rowById('sdkmessagefilter', row.sdkmessagefilterid);
  writeValues(node, [
    ['Name', row.name],
    ['SdkMessageId', guid(refId(row.sdkmessageid))],
    ['PluginTypeName', assembly ? `${type.typename ?? type.name}, ${assemblyFullName(assembly)}` : undefined],
    [type ? 'PluginTypeId' : 'EventHandler', handler],
    ['PrimaryEntity', filter?.primaryobjecttypecode ?? 'none'],
    ['AsyncAutoDelete', flag(row.asyncautodelete ?? false)],
    ['Description', row.description],
    ['Configuration', row.configuration],
    ['FilteringAttributes', row.filteringattributes ?? ''],
    ['Mode', row.mode ?? 0],
    ['Rank', row.rank ?? 1],
    ['EventHandlerTypeCode', type ? 4602 : 4618],
    ['Stage', number(row.stage)],
    ['StateCode', number(row.statecode) || (read(node, 'StateCode') === undefined ? undefined : 0)],
    ['ImpersonatingUserId', refId(row.impersonatinguserid) ? guid(refId(row.impersonatinguserid)) : undefined],
    ['IsCustomizable', customizable(row)],
    ['SupportedDeployment', row.supporteddeployment ?? 0],
  ]);
  writeImages(rowById.rowsOf('sdkmessageprocessingstepimage'), node, row);
}
function writeImages(images, node, step) {
  const list = listOf(node, 'SdkMessageProcessingStepImages');
  for (const image of images) {
    if (guid(refId(image.sdkmessageprocessingstepid)) !== guid(step.sdkmessageprocessingstepid)) continue;
    // An image from a source has no id there: its alias and type name it.
    let item = list.children.find(
      (entry) =>
        (read(entry, 'EntityAlias') ?? read(entry, 'Name')) === image.entityalias &&
        Number(read(entry, 'ImageType')) === Number(image.imagetype),
    );
    if (!item) {
      item = element('SdkMessageProcessingStepImage', { Name: image.name ?? image.entityalias });
      list.children.push(item);
    }
    writeValues(item, [
      ['EntityAlias', image.entityalias],
      ['ImageType', number(image.imagetype)],
      ['MessagePropertyName', image.messagepropertyname],
      ['Attributes', image.attributes],
    ]);
  }
}

const IN_DOCUMENT = {
  webresource: { list: 'WebResources', node: 'WebResource', id: 'WebResourceId', write: writeWebResource },
  workflow: {
    list: 'Workflows',
    node: 'Workflow',
    id: 'WorkflowId',
    attributes: (row) => ({ Name: row.name }),
    write: writeWorkflow,
  },
  systemform: {
    list: formList,
    node: (row) => (isDashboard(row) ? 'Dashboard' : 'systemform'),
    id: 'formid',
    write: writeForm,
  },
  savedquery: { list: viewList, node: 'savedquery', id: 'savedqueryid', write: writeView },
  appmodule: { list: 'AppModules', node: 'AppModule', id: 'AppModuleId', write: writeApp },
  sitemap: { list: 'AppModuleSiteMaps', node: 'AppModuleSiteMap', id: 'SiteMapId', write: writeSiteMap },
  pluginassembly: {
    list: 'SolutionPluginAssemblies',
    node: 'PluginAssembly',
    id: 'PluginAssemblyId',
    attributes: (row) => ({ FullName: assemblyFullName(row), CustomizationLevel: '1' }),
    write: writeAssembly,
  },
  sdkmessageprocessingstep: {
    list: 'SdkMessageProcessingSteps',
    node: 'SdkMessageProcessingStep',
    id: 'SdkMessageProcessingStepId',
    attributes: (row) => ({ Name: row.name }),
    write: writeStep,
  },
  connectionreference: {
    list: 'connectionreferences',
    node: 'connectionreference',
    id: 'connectionreferencelogicalname',
    key: (row) => row.connectionreferencelogicalname,
    attributes: () => ({}),
    // The connection itself belongs to its environment and is no part of an export.
    write: (_context, node, row) =>
      writeValues(node, [
        ['connectionreferencedisplayname', row.connectionreferencedisplayname],
        ['connectorid', row.connectorid],
        ['description', row.description],
        ['iscustomizable', customizable(row)],
        ['statecode', row.statecode ?? 0],
        ['statuscode', row.statuscode ?? 1],
      ]),
  },
};

function findNode(node, matches) {
  if (matches(node)) return node;
  for (const item of node.children) {
    const found = findNode(item, matches);
    if (found) return found;
  }
  return null;
}

/** The element name, the key and the present element of a row in the document `root`, which a source or an import may have. */
function placeInDocument(root, table, row) {
  const kind = IN_DOCUMENT[table];
  const name = typeof kind.node === 'function' ? kind.node(row) : kind.node;
  const key = kind.key?.(row) ?? braced(row[idColumnOf(table)]);
  const node = findNode(root, (item) => lower(item.name) === lower(name) && guid(read(item, kind.id)) === guid(key));
  return { name, key, node };
}

function writeInDocument(context, table, row, whole) {
  const kind = IN_DOCUMENT[table];
  const { name, key, node: present } = placeInDocument(context.root, table, row);
  let node = present;
  // A view that comes with its table keeps the text of the archive, unless a request wrote it.
  if (node && whole) return;
  if (!node) {
    node = kind.attributes
      ? element(name, { ...kind.attributes(row), [kind.id]: key })
      : element(name, {}, '', [element(kind.id, {}, key)]);
    if (table !== 'connectionreference')
      node.children.push(element('IntroducedVersion', {}, context.solution.version ?? '1.0.0.0')); // NOSONAR: version string or loopback address, not a network target
    const list = typeof kind.list === 'function' ? kind.list(context, row) : listOf(context.root, kind.list);
    list.children.push(node);
  }
  kind.write(context, node, row);
}

// ---- The components with files of their own

function writeDefinition(node, row) {
  writeValues(node, [
    ['defaultvalue', row.defaultvalue],
    ['iscustomizable', customizable(row)],
    ['isrequired', flag(row.isrequired ?? false)],
    ['secretstore', row.secretstore ?? 0],
    ['type', number(row.type)],
    ['valueschema', row.valueschema],
  ]);
  writeLabel(node, 'displayname', row.displayname);
  writeLabel(node, 'description', row.description);
}

function writeApiPart(node, row, values) {
  writeValues(node, [['name', row.name], ['iscustomizable', customizable(row)], ...values]);
  writeLabel(node, 'displayname', row.displayname);
  writeLabel(node, 'description', row.description);
}
// A lookup is an element of its own name below the column's name.
function writeLookup(node, column, member, value) {
  if (!value) return;
  replaceChild(node, column, element(column, {}, '', [element(member, {}, value)]));
}
function writeCustomApi({ rowById }, node, row) {
  writeApiPart(node, row, [
    ['allowedcustomprocessingsteptype', row.allowedcustomprocessingsteptype ?? 0],
    ['bindingtype', row.bindingtype ?? 0],
    ['boundentitylogicalname', row.boundentitylogicalname],
    ['executeprivilegename', row.executeprivilegename],
    ['isfunction', flag(row.isfunction ?? false)],
    ['isprivate', flag(row.isprivate ?? false)],
    ['workflowsdkstepenabled', flag(row.workflowsdkstepenabled ?? false)],
  ]);
  const type = refId(row.plugintypeid);
  writeLookup(
    node,
    'plugintypeid',
    'plugintypeexportkey',
    type && (rowById('plugintype', type)?.plugintypeexportkey ?? guid(type)),
  );
  writeLookup(node, 'fxexpressionid', 'fxexpressionid', refId(row.fxexpressionid) && guid(refId(row.fxexpressionid)));
}
const writeApiMember = (_context, node, row) =>
  writeApiPart(node, row, [
    ['logicalentityname', row.logicalentityname],
    ['type', number(row.type)],
    ...(row.customapirequestparameterid ? [['isoptional', flag(row.isoptional ?? false)]] : []),
  ]);
const apiFolder = (api) => (api ? `customapis/${folder(api.uniquename)}` : null);
const memberPath =
  (list, file) =>
  ({ rowById }, row) => {
    const parent = apiFolder(rowById('customapi', row.customapiid));
    return parent && `${parent}/${list}/${folder(row.uniquename)}/${file}.xml`;
  };

const IN_FILE = {
  environmentvariabledefinition: {
    path: (_context, row) =>
      `environmentvariabledefinitions/${folder(row.schemaname)}/environmentvariabledefinition.xml`,
    name: 'schemaname',
    write: (_context, node, row) => writeDefinition(node, row),
  },
  customapi: { path: (_context, row) => `${apiFolder(row)}/customapi.xml`, name: 'uniquename', write: writeCustomApi },
  customapirequestparameter: {
    path: memberPath('customapirequestparameters', 'customapirequestparameter'),
    name: 'uniquename',
    write: writeApiMember,
  },
  customapiresponseproperty: {
    path: memberPath('customapiresponseproperties', 'customapiresponseproperty'),
    name: 'uniquename',
    write: writeApiMember,
  },
};

function writeInFile(context, table, row) {
  const kind = IN_FILE[table];
  const path = kind.path(context, row);
  if (!path) return;
  const file = context.files.get(lower(path));
  const node = file ? parseSolutionXml(file.data.toString('utf8')) : element(table, { [kind.name]: row[kind.name] });
  const before = file && serializeXml(node);
  kind.write(context, node, row);
  const text = serializeXml(node);
  if (text !== before) context.put(path, Buffer.from(text));
}

function writeVariableValue({ rowById, put }, row) {
  const definition = rowById('environmentvariabledefinition', row.environmentvariabledefinitionid);
  if (!definition || row.value == null) return;
  const value = {
    '@environmentvariablevalueid': guid(row.environmentvariablevalueid),
    iscustomizable: String(customizable(row)),
    value: String(row.value),
  };
  put(
    `environmentvariabledefinitions/${folder(definition.schemaname)}/environmentvariablevalues.json`,
    Buffer.from(JSON.stringify({ environmentvariablevalues: { environmentvariablevalue: value } }, null, 2)),
  );
}

// An imported variable is written as it is now, like the rows that joined; a deleted one leaves the export with its files.
const VARIABLES = new Set(['environmentvariabledefinition', 'environmentvariablevalue']);
function dropDeletedVariables({ state, solution, files, rowById }) {
  for (const { component, layers } of Object.values(state.dataverse?.solutionPayloads ?? {})) {
    const layer = layers.find((item) => guid(item.solutionId) === guid(solution.solutionid));
    if (!layer || !VARIABLES.has(component.logical) || rowById(component.logical, component.id)) continue;
    const start = lower(`environmentvariabledefinitions/${folder(layer.row.schemaname)}/`);
    const isValue = component.logical === 'environmentvariablevalue';
    for (const name of files.keys())
      if (name.startsWith(start) && (!isValue || name.startsWith(`${start}environmentvariablevalue`)))
        files.delete(name);
  }
}

// The other rows of an import or a source keep the text of their file. Forms, views and apps are written over it as they are
// now (reflectSolutionPayloadRows). These are written here, once a request changed them.
const CHANGED = {
  webresource: 'WebResources',
  workflow: 'Workflows',
  sitemap: 'AppModuleSiteMaps',
  connectionreference: 'connectionreferences',
  pluginassembly: 'SolutionPluginAssemblies',
  sdkmessageprocessingstep: 'SdkMessageProcessingSteps',
};
function isChangedImport(solution, layer, row) {
  if (guid(layer.solutionId) !== guid(solution.solutionid) || row.content != null) return true;
  return Object.keys({ ...layer.row, ...row }).some(
    (name) => !STAMPS.test(name) && !isDeepStrictEqual(row[name] ?? null, layer.row[name] ?? null),
  );
}
function isChangedRow({ state, solution }, table, row) {
  const id = guid(row[idColumnOf(table)]);
  const layer = state.dataverse?.solutionPayloads?.[id]?.layers.at(-1);
  if (layer) return isChangedImport(solution, layer, row);
  const overlay = state.dataverse?.sourceSolutionComponents?.overlays?.[`${table}/${id}`];
  if (overlay) return Object.keys(overlay.values).length + overlay.unset.length > 0;
  return isChangedSinceSource(row);
}
function changedRows(context) {
  return Object.entries(CHANGED).flatMap(([table, list]) => {
    const kind = IN_DOCUMENT[table];
    const present = new Set((childNamed(context.root, list)?.children ?? []).map((node) => guid(read(node, kind.id))));
    if (!present.size) return [];
    const keyOf = (row) => guid(kind.key?.(row) ?? row[idColumnOf(table)]);
    return context
      .rowsOf(table)
      .filter((row) => present.has(keyOf(row)) && isChangedRow(context, table, row))
      .map((row) => ({ table, row }));
  });
}

// The rows that joined the solution, by table: each has a solutioncomponent row, and a note that a request added it. A table
// with all its parts brings its views and forms, which are no members: `whole` says that the row is there for its table.
function joinedRows(context) {
  const { root, state, solution, wholeTables, rowsOf, rowById } = context;
  const notes = state.dataverse?.solutionComponents ?? {};
  const noted = new Set(
    Object.values(notes)
      .flat()
      .map((entry) => `${entry.kind}|${guid(entry.name)}`),
  );
  // An app of a source is in its document: it was published where it comes from.
  const isExportedApp = (row) =>
    isPublishedApp(state, row.appmoduleid) || Boolean(placeInDocument(root, 'appmodule', row).node);
  const members = (state.tables.solutioncomponent ?? [])
    .filter((row) => guid(row.solutionid) === guid(solution.solutionid))
    .map((row) => ({
      table: TABLES.find((table) => RECORD_COMPONENT_TYPE[table] === row.componenttype),
      id: row.objectid,
    }))
    .filter(({ table, id }) => table && (VARIABLES.has(table) || noted.has(`${table}|${guid(id)}`)))
    .map(({ table, id }) => ({ table, row: rowById(table, id) }))
    .filter(({ table, row }) => row && (table !== 'appmodule' || isExportedApp(row)));
  const seen = new Set(members.map(({ table, row }) => `${table}|${guid(row[idColumnOf(table)])}`));
  const partsOf = (table, column) =>
    rowsOf(table)
      .filter((row) => wholeTables.has(lower(row[column])) && managedValue(row.ismanaged) !== true)
      .map((row) => ({ table, row, key: `${table}|${guid(row[idColumnOf(table)])}` }))
      .filter(({ key }) => !seen.has(key))
      .map(({ key, ...part }) => ({ ...part, whole: !noted.has(key) }));
  const parts = [...members, ...partsOf('savedquery', 'returnedtypecode'), ...partsOf('systemform', 'objecttypecode')];
  const joined = new Set(parts.map(({ row }) => row));
  return [...parts, ...changedRows(context).filter(({ row }) => !joined.has(row))];
}

/** Whether an app can be in an export: one that a request created is, once it is published (recorded 2026-12-24, two runs). */
export function isPublishedApp(state, id) {
  const row = (state.tables.appmodule ?? []).find((app) => guid(app.appmoduleid) === guid(id));
  return Boolean(row?.publishedon) || Object.hasOwn(state.dataverse?.solutionPayloads ?? {}, guid(id));
}

/**
 * Writes the component rows that joined `solution` into `root` (the customizations) and answers `files` with their files.
 * wholeTables: the tables it holds with all their parts; rowsOf(table): the present rows of a table; contentOf(row): the stored content of a web resource whose row has none.
 */
export function writeJoinedRecords(root, files, { state, solution, wholeTables, rowsOf, contentOf }) {
  const present = new Map(files.map((file) => [lower(file.name), file]));
  const rowById = (table, id) => {
    const wanted = guid(refId(id));
    return wanted ? rowsOf(table).find((row) => guid(row[idColumnOf(table)]) === wanted) : undefined;
  };
  rowById.rowsOf = rowsOf;
  const put = (path, data) => {
    const name = String(path).replace(/^\/+/, '');
    present.set(lower(name), { ...present.get(lower(name)), name: present.get(lower(name))?.name ?? name, data });
  };
  const context = {
    root,
    files: present,
    state,
    solution,
    wholeTables,
    mappings: state.mappings,
    rowsOf,
    rowById,
    put,
    contentOf,
  };
  for (const { table, row, whole } of joinedRows(context)) {
    // An assembly of a plug-in package comes with its package.
    if (table === 'pluginassembly' && refId(row.packageid)) continue;
    if (table === 'environmentvariablevalue') writeVariableValue(context, row);
    else if (IN_FILE[table]) writeInFile(context, table, row);
    else writeInDocument(context, table, row, whole);
  }
  dropDeletedVariables(context);
  return [...present.values()];
}

/** Whether a root component (type, id) is a row that joined a solution, or an imported variable, and was deleted since. */
export function isDeletedRecord({ state, rowsOf }, type, id) {
  const table = TABLES.find((name) => RECORD_COMPONENT_TYPE[name] === Number(type));
  if (!table || !id) return false;
  const joined =
    VARIABLES.has(table) ||
    Object.values(state.dataverse?.solutionComponents ?? {}).some((list) =>
      list.some((entry) => entry.kind === table && guid(entry.name) === guid(id)),
    );
  return joined && !rowsOf(table).some((row) => guid(row[idColumnOf(table)]) === guid(id));
}
