// A loaded Solution source (unpacked folder, YAML repository or exported zip) as the parts of a Solution file: its
// customizations.xml node and its content files. An unpacked folder keeps the components of customizations.xml in files of
// their own (SolutionPackager); each root element names the container it returns to.
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseSolutionXml, child, childText, serializeXml } from './solution-xml.mjs';
import { yamlMembership } from './solution-schema.mjs';
import {
  classifyYamlPath,
  readYaml,
  yamlComponentFile,
  yamlComponentNode,
  yamlEntityNode,
  yamlNode,
  YAML_ROOTS,
} from './solution-yaml.mjs';
import { securityDocument } from './solution-security-export.mjs';
import { readSolutionAssetEntries } from './dataverse-solution-assets.mjs';
import { zipOf } from './zip-writer.mjs';

const lower = (value) => String(value ?? '').toLowerCase();
const element = (name, children = [], attrs = {}) => ({ name, attrs, children, text: '' });
const ensure = (parent, name) => child(parent, name) ?? (parent.children.push(element(name)), parent.children.at(-1));

const CONTAINERS = {
  Role: 'Roles',
  Workflow: 'Workflows',
  FieldSecurityProfile: 'FieldSecurityProfiles',
  EntityRelationship: 'EntityRelationships',
  optionset: 'optionsets',
  WebResource: 'WebResources',
  CustomControl: 'CustomControls',
  PluginAssembly: 'SolutionPluginAssemblies',
  SdkMessageProcessingStep: 'SdkMessageProcessingSteps',
  ServiceEndpoint: 'ServiceEndpoints',
  AppModule: 'AppModules',
  AppModuleSiteMap: 'AppModuleSiteMaps',
  connectionreference: 'connectionreferences',
  CanvasApp: 'CanvasApps',
  Connector: 'Connectors',
  Dashboard: 'Dashboards',
};
// The collection elements an unpacked folder may keep in one file (Other/FieldSecurityProfiles.xml).
const COLLECTIONS = new Set([...Object.values(CONTAINERS), 'EntityMaps', 'Templates', 'EntityDataProviders']);
const NOT_PACKED = /(?:^|\/)(?:\.[^/]*|[^/]*_managed\.xml)$/i;

async function filesBelow(dir, relative = '') {
  const out = [];
  for (const entry of await fs.readdir(path.join(dir, relative), { withFileTypes: true })) {
    const name = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (!/^(?:\.|node_modules$)/.test(entry.name)) out.push(...(await filesBelow(dir, name)));
    } else if (entry.isFile() && !NOT_PACKED.test(name)) out.push(name);
  }
  return out.sort((a, b) => (a < b ? -1 : Number(a > b)));
}

// Entities/<table>/**: the table itself, then its forms, views and ribbon.
function addTablePart(tables, name, node) {
  const [, folder, part, formType] = name.split('/');
  const key = lower(folder);
  if (!tables.has(key)) tables.set(key, { entity: null, parts: [] });
  const table = tables.get(key);
  if (node.name === 'Entity') table.entity = node;
  else if (node.name === 'forms' && part === 'FormXml')
    table.parts.push({ path: ['FormXml'], node: { ...node, attrs: { ...node.attrs, type: formType } } });
  else if (node.name === 'savedqueries') table.parts.push({ path: ['SavedQueries'], node });
  else table.parts.push({ path: node.name === 'visualization' ? ['Visualizations'] : [], node });
}

function tableNode({ entity, parts }) {
  for (const { path: at, node } of parts) {
    const parent = at.reduce(ensure, entity);
    const existing = parent.children.find((item) => item.name === node.name && item.attrs.type === node.attrs.type);
    if (existing) existing.children.push(...node.children);
    else parent.children.push(node);
  }
  return entity;
}

// Puts a component's element where customizations.xml has it; false for a component that keeps a file of its own.
function place(root, node) {
  const container = CONTAINERS[node.name];
  // A profile may be in Other/FieldSecurityProfiles.xml and in a file of its own.
  const profileId = (item) => lower(item.attrs.fieldsecurityprofileid).replace(/[{}]/g, '');
  const isNew = (item) =>
    !profileId(item) ||
    !child(root, 'FieldSecurityProfiles')?.children.some((one) => profileId(one) === profileId(item));
  if (container) ensure(root, container).children.push(...[node].filter(isNew));
  else if (COLLECTIONS.has(node.name)) {
    // Other/Relationships.xml lists each relationship by name; Other/Relationships/<table>.xml holds the definitions.
    const items = node.children.filter(
      (item) => (item.name !== 'EntityRelationship' || item.children.length) && isNew(item),
    );
    ensure(root, node.name).children.push(...items);
  } else return false;
  return true;
}

// A content file is exported under the name its definition (<file>.data.xml) states.
const contentNames = (documents) =>
  new Map(
    documents
      .filter(({ name, node }) => /\.data\.xml$/i.test(name) && childText(node, 'FileName'))
      .map(({ name, node }) => [
        lower(name.replace(/\.data\.xml$/i, '')),
        childText(node, 'FileName').replace(/^\/+/, ''),
      ]),
  );

/** The parts of an unpacked Solution folder's files ([{ name, data }], names relative to the folder). */
function packSolutionEntries(entries) {
  const root = element('ImportExportXml');
  const tables = new Map(),
    files = [];
  // A content file has its definition beside it; an XML one (a web resource) is content too.
  const names = new Set(entries.map(({ name }) => lower(name)));
  const isDefinition = (name) => /\.xml$/i.test(name) && !names.has(`${lower(name)}.data.xml`);
  const documents = entries
    .filter(({ name }) => isDefinition(name))
    .map((entry) => ({ ...entry, node: parseSolutionXml(entry.data.toString('utf8')) }));
  const skeleton = documents.find(({ name }) => /^(?:Other\/)?customizations\.xml$/i.test(name));
  if (skeleton) Object.assign(root, skeleton.node);
  for (const { name, data, node } of documents) {
    if (node === skeleton?.node) continue;
    if (/^(?:Other\/)?Solution\.xml$|^\[Content_Types\]\.xml$/i.test(name)) continue;
    if (/^Entities\//i.test(name)) addTablePart(tables, name, node);
    else if (!place(root, node)) files.push({ name, data });
  }
  for (const table of tables.values()) if (table.entity) ensure(root, 'Entities').children.push(tableNode(table));
  const renamed = contentNames(documents);
  for (const { name, data } of entries)
    if (!isDefinition(name))
      files.push({
        name: renamed.get(lower(name)) ?? name.replace(/^Entities\/[^/]+\/Formulas\//i, 'Formulas/'),
        data,
      });
  return { customizations: root, files };
}

// A YAML file of a part the schema reads: a table's part, a global choice or relationships.
function placeYamlPart({ root, tableOf }, part, node) {
  if (part.entityDir) {
    tableOf(part.entityDir).parts.push({ ...part, node });
    return;
  }
  const component = yamlComponentNode(part.part, node);
  const container = part.part === 'optionset' ? child(component, 'optionsets') : component;
  if (container) ensure(root, container.name).children.push(...container.children);
}

// Any other file: a component or content.
function placeYamlFile({ root, tableOf, files }, name, data) {
  const component = yamlComponentFile(name, data.toString('utf8'));
  const [, table] = /^entities\/([^/]+)\//i.exec(name) ?? [];
  if (component && table) tableOf(table).more.push(component);
  else if (!component) files.push({ name: name.replace(/^entities\/[^/]+\/Formulas\//i, 'Formulas/'), data });
  else if (!place(root, component))
    files.push({ name: name.replace(/\.ya?ml$/i, '.xml'), data: Buffer.from(serializeXml(component)) });
}

// The components of one solution in a YAML repository, as SolutionPackager packs them: an element that customizations.xml
// holds goes there, any other component file is written as XML and a content file as it is. The unpacked document of a canvas app
// (<name>_DocumentUri/) is an .msapp file.
async function packYamlRepository(layer) {
  const root = element('ImportExportXml');
  const member = await yamlMembership({ file: layer.manifestFile });
  const tables = new Map(),
    canvasDocuments = new Map(),
    files = [];
  const tableOf = (dir) => {
    if (!tables.has(lower(dir))) tables.set(lower(dir), { dir, parts: [], more: [] });
    return tables.get(lower(dir));
  };
  for (const name of await filesBelow(layer.dir)) {
    if (/^(?:[^/]*|(?:solutions|publishers)\/.*)$/i.test(name) || !member(lower(name))) continue;
    const data = await fs.readFile(path.join(layer.dir, name));
    const [, document, inside] = /^(canvasapps\/.*_DocumentUri)\/(.*)$/i.exec(name) ?? [];
    if (document) {
      canvasDocuments.set(document, [...(canvasDocuments.get(document) ?? []), { name: inside, data }]);
      continue;
    }
    const part = classifyYamlPath(name);
    // A component file that cannot be read was reported when the source was loaded; it is exported as it is.
    const node = part && !part.envDir && readYaml(() => yamlNode(data.toString('utf8'), YAML_ROOTS[part.part]));
    if (node) placeYamlPart({ root, tableOf }, part, node);
    else placeYamlFile({ root, tableOf, files }, name, data);
  }
  for (const { dir, parts, more } of tables.values()) {
    const { node } = yamlEntityNode(dir, parts);
    node.children.push(...more);
    ensure(root, 'Entities').children.push(node);
  }
  for (const [name, entries] of canvasDocuments) files.push({ name: `${name}.msapp`, data: zipOf(entries) });
  return { customizations: root, files };
}

// A role or profile in a YAML file is named after itself, not after its element, in a YAML repository and in any other folder.
function placeSecurityFiles({ customizations, files }) {
  const others = files.filter((file) => {
    const [list] = securityDocument(file)?.children ?? [];
    if (list) ensure(customizations, list.name).children.push(...list.children);
    return !list;
  });
  return { customizations, files: others };
}

/** The parts of the Solution source a schema layer ({ dir, type }) was read from. */
export const readSolutionSource = async (layer) => placeSecurityFiles(await packSource(layer));

async function packSource(layer) {
  if (layer.format === 'yaml') return packYamlRepository(layer);
  if (layer.type === 'zip') return packSolutionEntries(readSolutionAssetEntries(await fs.readFile(layer.dir)));
  // A folder or file without a manifest is no Solution of its own: only its table definitions are read.
  if (layer.type === 'xml')
    return packSolutionEntries([{ name: 'customizations.xml', data: await fs.readFile(layer.input) }]);
  const names = (await filesBelow(layer.dir)).filter(
    (name) => layer.manifest || /^(?:Entities|OptionSets|Other)\//i.test(name),
  );
  return packSolutionEntries(
    await Promise.all(names.map(async (name) => ({ name, data: await fs.readFile(path.join(layer.dir, name)) }))),
  );
}
