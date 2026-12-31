// Solution component inventory: Solution components that Paqvilo reads, lists and dates, but does not host or execute.
// Data only: every function here is pure and its results are JSON-serialisable (they are cached per source file).
//
// Component type codes follow the solutioncomponent ComponentType choices:
// https://learn.microsoft.com/power-apps/developer/data-platform/reference/entities/solutioncomponent#componenttype-choicesoptions
// (Role 20, Workflow 29, Report 31, Email Template 36, Saved Query Visualization 59, System Form 60, Web Resource 61,
// Custom Control 66, Field Security Profile 70, Canvas App 300, Connector 371, Environment Variable Definition 380).
// Components that are rows of solution-aware tables without a fixed code in that list (connection references, app
// actions, cloud flows' YAML folder, bots, bot components, plug-in packages) carry componentType null.
// Folder layouts: classic SolutionPackager (https://learn.microsoft.com/power-platform/alm/solution-packager-tool) and the
// YAML source-control format (https://learn.microsoft.com/power-platform/alm/solution-source-control-yaml-format).
// The canvas app `document` column is limited to 32768 KB
// (https://learn.microsoft.com/power-apps/developer/data-platform/reference/entities/canvasapp), so a larger .msapp is
// listed by name and size only unless a local analysis budget opts into larger archives.
import YAML from '../../lense/yaml-lazy.mjs';
import { CANVAS_ASSETS } from './canvas-assets.mjs';
import { describedIn, parseSolutionXml, serializeXml } from './solution-xml.mjs';
import { yamlNode } from './solution-yaml.mjs';
import { readCanvasSource, canvasInventoryRecord } from './canvas-source.mjs';
import { compileOpenApi, compileConnector } from './custom-connector.mjs';
import { dotnetSdk, SDK_MISSING } from './custom-connector-script.mjs';
import { modernFlowFacts } from './flow-yaml.mjs';
import { savedText } from '../../lense/local-file.mjs';

export const CANVAS_MSAPP_LIMIT = 32 * 1024 * 1024;
export const TEXT_LIMIT = 16 * 1024 * 1024;

const ANY = /./;
const DATA = /\.(?:xml|json|ya?ml)$/i;
// The components whose JSON or YAML is read for their record. A modern flow says itself that a file does not parse; any
// other file, such as one kept with a bot, only lists its component.
const READ_COMPONENTS = new Set(['connector', 'connectionreference']);
/**
 * One row per component kind. `folders`: Solution folder names (classic and YAML, matched case-insensitively);
 * `files`: which files of such a folder describe the component; `name`: 'folder' names a nested file after its first
 * sub-folder, 'file' after the file. `level`: 'inventory' (listed, not hosted) or 'behaviour' (executed elsewhere; the
 * row is only listed). `code`: the once-per-layer diagnostic for inventory-level rows.
 */
export const INVENTORY_FOLDERS = Object.freeze(
  [
    {
      component: 'canvasapp',
      componentType: 300,
      folders: ['canvasapps'],
      files: /\.msapp$|\.meta\.xml$/i,
      name: 'folder',
      level: 'inventory',
      code: 'SOLUTION_CANVAS_INVENTORY',
      reason: 'CANVAS_HOST_NOT_IMPLEMENTED',
    },
    {
      component: 'connector',
      componentType: 371,
      folders: ['connectors'],
      files: /\.(?:xml|json|ya?ml|csx)$/i,
      name: 'folder',
      level: 'inventory',
      code: 'SOLUTION_CONNECTOR_INVENTORY',
      reason: 'CONNECTOR_DEFINITION_INVENTORY_ONLY',
    },
    {
      component: 'connectionreference',
      componentType: null,
      folders: ['connectionreferences'],
      files: DATA,
      name: 'folder',
      level: 'behaviour',
      code: null,
      reason: null,
    },
    {
      component: 'environmentvariable',
      componentType: 380,
      folders: [],
      files: null,
      name: 'folder',
      level: 'behaviour',
      code: null,
      reason: null,
    },
    {
      component: 'businessprocessflow',
      componentType: 29,
      folders: [],
      files: null,
      name: 'file',
      level: 'inventory',
      code: 'SOLUTION_BPF_INVENTORY',
      reason: 'BPF_NOT_EXECUTED',
    },
    {
      component: 'dashboard',
      componentType: 60,
      folders: ['dashboards'],
      files: DATA,
      name: 'file',
      level: 'inventory',
      code: 'SOLUTION_DASHBOARD_INVENTORY',
      reason: 'DASHBOARD_NOT_RENDERED',
    },
    {
      component: 'chart',
      componentType: 59,
      folders: ['visualizations'],
      files: DATA,
      name: 'file',
      level: 'inventory',
      code: 'SOLUTION_CHART_INVENTORY',
      reason: 'CHART_NOT_RENDERED',
    },
    {
      component: 'customcontrol',
      componentType: 66,
      folders: ['controls'],
      files: /^controlmanifest\.xml(?:\.data\.xml)?$/i,
      name: 'folder',
      level: 'behaviour',
      code: null,
      reason: null,
    },
    {
      component: 'webresource',
      componentType: 61,
      folders: [],
      files: null,
      name: 'file',
      level: 'inventory',
      code: 'SOLUTION_WEBRESOURCE_INVENTORY',
      reason: 'MODEL_WEBRESOURCE_INVENTORY_ONLY',
    },
    {
      component: 'appaction',
      componentType: null,
      folders: ['appactions'],
      files: /^appaction\.(?:xml|ya?ml)$/i,
      name: 'folder',
      level: 'behaviour',
      code: 'SOLUTION_APPACTION_INVENTORY',
      reason: 'MD_COMMAND_POWERFX',
    },
    {
      component: 'modernflow',
      componentType: 29,
      folders: ['modernflows'],
      files: ANY,
      name: 'folder',
      level: 'inventory',
      code: 'SOLUTION_MODERNFLOW_INVENTORY',
      reason: 'MODERNFLOW_YAML_NOT_IMPORTED',
    },
    // Roles and field security profiles are imported into the security tables (dataverse-security.mjs importSolutionSecurity).
    {
      component: 'role',
      componentType: 20,
      folders: ['roles'],
      files: DATA,
      name: 'file',
      level: 'behaviour',
      code: null,
      reason: null,
    },
    {
      component: 'fieldsecurityprofile',
      componentType: 70,
      folders: ['fieldsecurityprofiles'],
      files: DATA,
      name: 'file',
      level: 'behaviour',
      code: null,
      reason: null,
    },
    {
      component: 'report',
      componentType: 31,
      folders: ['reports'],
      files: /\.xml$/i,
      name: 'file',
      level: 'inventory',
      code: 'SOLUTION_COMPONENT_INVENTORY',
      reason: 'REPORT_NOT_RENDERED',
    },
    {
      component: 'template',
      componentType: 36,
      folders: ['templates'],
      files: DATA,
      name: 'file',
      level: 'inventory',
      code: 'SOLUTION_COMPONENT_INVENTORY',
      reason: 'TEMPLATE_NOT_RENDERED',
    },
    {
      component: 'bot',
      componentType: null,
      folders: ['bots'],
      files: ANY,
      name: 'folder',
      level: 'inventory',
      code: 'SOLUTION_COMPONENT_INVENTORY',
      reason: 'BOT_NOT_HOSTED',
    },
    {
      component: 'botcomponent',
      componentType: null,
      folders: ['botcomponents'],
      files: ANY,
      name: 'folder',
      level: 'inventory',
      code: 'SOLUTION_COMPONENT_INVENTORY',
      reason: 'BOT_NOT_HOSTED',
    },
    {
      component: 'pluginpackage',
      componentType: null,
      folders: ['pluginpackages'],
      files: ANY,
      name: 'folder',
      level: 'inventory',
      code: 'SOLUTION_COMPONENT_INVENTORY',
      reason: 'PLUGIN_PACKAGE_NOT_LOADED',
    },
    // Masking rules and their links to columns, imported into the security tables (dataverse-security.mjs
    // importSolutionSecurity). A link lies in the folder of its rule, the only place that names the rule (maskingRuleOf).
    // A top-level attributemaskingrules folder, which no export has, is read too: its links have no rule.
    ...['maskingrule', 'attributemaskingrule'].map((component) => ({
      component,
      componentType: null,
      folders: [`${component}s`],
      files: DATA,
      name: 'folder',
      level: 'behaviour',
      code: 'SOLUTION_MASKING_RULE_INVENTORY',
      reason: null,
      note: 'A column linked to such a masking rule reads null here',
    })),
    // The SolutionPackager folder name of mobile offline profiles (component type 161) is a guess.
    // Mobile offline profiles drive the model-driven host's offline sessions (model-driven/offline.mjs).
    {
      component: 'mobileofflineprofile',
      componentType: 161,
      folders: ['mobileofflineprofiles'],
      files: DATA,
      name: 'file',
      level: 'behaviour',
      code: null,
      reason: null,
    },
  ].map(Object.freeze),
);

const BY_COMPONENT = new Map(INVENTORY_FOLDERS.map((row) => [row.component, row]));
const BY_FOLDER = new Map(INVENTORY_FOLDERS.flatMap((row) => row.folders.map((folder) => [folder, row])));
/** Top-level inventory folder names, for the Solution tree walker. */
export const INVENTORY_TREE_DIRS = Object.freeze([...BY_FOLDER.keys()].filter((folder) => folder !== 'visualizations'));
/** Component names by solutioncomponent type code (codes shared by several kinds are omitted). */
export const COMPONENT_BY_TYPE = Object.freeze({
  1: 'table',
  20: 'role',
  31: 'report',
  36: 'template',
  59: 'chart',
  60: 'dashboard',
  61: 'webresource',
  66: 'customcontrol',
  70: 'fieldsecurityprofile',
  161: 'mobileofflineprofile',
  300: 'canvasapp',
  371: 'connector',
  380: 'environmentvariable',
});
// XML, XSL, ICO, RESX: the model-driven host serves none of them. HTML (1), like script, style and image web resources,
// is a client resource the host imports and serves (model-driven-resources.mjs), so it is not inventory.
const WEBRESOURCE_INVENTORY_TYPES = new Set([4, 9, 10, 12]);

const guid = (value) => (value == null || value === '' ? null : String(value).replace(/[{}]/g, '').toLowerCase());
const stem = (file) =>
  file
    .replace(/(?:\.rdl)?(?:\.data)?\.(?:meta\.xml|xml|json|ya?ml|msapp|rdl)$/i, '')
    .replace(
      /_(?:documenturi|backgroundimageuri|openapidefinition|connectionparameters|policytemplateinstances|iconblob|additionaluris\d*(?:_identity)?)$/i,
      '',
    );

/**
 * The rule whose folder holds the file of a masking rule link, or null for any other file. Recorded in two exports, one
 * unmanaged and one managed (2026-12-23): `maskingrules/<rule>/attributemaskingrules/<link>/attributemaskingrule.xml`,
 * and the file does not name the rule.
 */
export const maskingRuleOf = (file) =>
  /(?:^|\/)maskingrules\/([^/]+)\/attributemaskingrules\/[^/]+\/[^/]+$/i.exec(file)?.[1] ?? null;

/**
 * `{ kind: 'inventory', component, componentName }` for a file inside an inventory folder, else null. `parts` are the
 * path segments; `lower` the same segments in lower case. Charts sit below `Entities/<table>/Visualizations/`.
 */
export function classifyInventoryPath(parts, lower) {
  if (maskingRuleOf(parts.join('/')) !== null)
    return BY_COMPONENT.get('attributemaskingrule').files.test(parts.at(-1))
      ? { kind: 'inventory', component: 'attributemaskingrule', componentName: parts.at(-2) }
      : null;
  for (let index = 0; index < lower.length - 1; index++) {
    const row = BY_FOLDER.get(lower[index]);
    if (!row || (row.component === 'chart' && lower[index - 2] !== 'entities')) continue;
    const file = parts.at(-1);
    if (!row.files.test(file)) return null;
    const nested = index + 2 < parts.length;
    const componentName = nested && row.name === 'folder' ? parts[index + 1] : stem(file);
    return componentName ? { kind: 'inventory', component: row.component, componentName } : null;
  }
  return null;
}

// Learn solution-source-control-yaml-format: security roles and field security profiles are stored as XML internally and
// converted to YAML, so a YAML role or profile file is read through yamlNode into the same element the XML parser reads.
// No YAML repository with a masking rule was recorded; its file is read by the same rule.
export const SECURITY_YAML_ROOTS = {
  role: 'Role',
  fieldsecurityprofile: 'FieldSecurityProfile',
  maskingrule: 'maskingrule',
  attributemaskingrule: 'attributemaskingrule',
};
const UNREAD_SECURITY = {
  role: { field: 'privileges', reason: 'ROLE_NOT_IMPORTED' },
  fieldsecurityprofile: { field: 'permissions', reason: 'FIELD_SECURITY_NOT_IMPORTED' },
};
/** An inventory record. `level`/`reason` default to the component's table row. */
export function inventoryRecord({
  component,
  id = null,
  name,
  version = null,
  solution = null,
  layer = null,
  source = null,
  format = null,
  dependencies = [],
  level,
  reason,
  ...extra
}) {
  const row = BY_COMPONENT.get(component);
  if (!row) throw new TypeError(`Unknown inventory component ${component}.`);
  // A role or profile whose definition could not be read (an unreadable file) stays inventory: nothing is seeded.
  const unread = UNREAD_SECURITY[component];
  if (unread && !Array.isArray(extra[unread.field]) && level === undefined)
    ({ level, reason } = { level: 'inventory', reason: reason === undefined ? unread.reason : reason });
  return {
    component,
    componentType: row.componentType,
    id: guid(id),
    name: String(name ?? ''),
    version: version ?? null,
    solution,
    layer,
    source,
    format,
    dependencies,
    level: level ?? row.level,
    reason: reason === undefined ? row.reason : reason,
    ...extra,
  };
}

const childNamed = (node, key) => node.children?.find((item) => item.name.toLowerCase() === key);
// Attribute or child-element text, matched case-insensitively. An element's text is read by `of`, without its outer spaces unless
// the caller says otherwise.
function valueBy(of, node, names) {
  for (const name of names) {
    const key = name.toLowerCase();
    for (const [attribute, text] of Object.entries(node.attrs ?? {}))
      if (attribute.toLowerCase() === key && text !== '') return text;
    const found = childNamed(node, key);
    if (found && of(found) !== '') return of(found);
  }
  return undefined;
}
const value = (node, ...names) => valueBy((item) => item.text.trim(), node, names);
// A text whose spaces count: Dataverse keeps the ones around the description of a role in the export and the import (recorded
// 2026-12-24, two runs), and a masking rule may mask with a space or look for one.
const wholeText = (node, name) => valueBy((item) => item.text, node, [name]);
// A chart's table, description and data and presentation XML (the chart data service, portal-chart-builder.mjs). The
// XML is an element child in an unpacked Solution and escaped text elsewhere.
function chartXml(node, name) {
  const element = node.children?.find((item) => item.name.toLowerCase() === name);
  if (!element) return null;
  const nested = element.children?.[0];
  return nested ? serializeXml(nested) : element.text.trim() || null;
}
function chartDefinition(node) {
  const entity = value(node, 'primaryentitytypecode')?.toLowerCase();
  const dataDescription = chartXml(node, 'datadescription');
  if (!entity || !dataDescription) return {};
  return {
    chart: {
      entity,
      description:
        value(node, 'description') ??
        node.children
          ?.find((item) => item.name.toLowerCase() === 'descriptions')
          ?.children?.find((item) => item.attrs?.description)?.attrs.description ??
        null,
      dataDescription,
      presentationDescription: chartXml(node, 'presentationdescription'),
    },
  };
}
// The text of <displayname default="..."> and its like: null for an empty one, undefined where the element is absent.
function defaultText(node, name) {
  const found = childNamed(node, name);
  return found && (found.attrs.default || null);
}
const labelOf = (node) => {
  const stack = [...(node.children ?? [])];
  while (stack.length) {
    const item = stack.shift();
    if (/^(?:localizedname|label|displayname)$/i.test(item.name) && item.attrs.description)
      return item.attrs.description;
    stack.push(...(item.children ?? []));
  }
  return undefined;
};
const json = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};
const connectorName = (id) => (id ? String(id).split('/').findLast(Boolean) : null);

// Canvas app ConnectionReferences / DatabaseReferences JSON columns → dependencies.
function canvasDependencies(node) {
  const dependencies = [];
  for (const reference of Object.values(json(value(node, 'ConnectionReferences')) ?? {})) {
    if (reference?.connectionReferenceLogicalName)
      dependencies.push({ component: 'connectionreference', name: reference.connectionReferenceLogicalName });
    else if (reference?.id) dependencies.push({ component: 'connector', name: connectorName(reference.id) });
  }
  for (const database of Object.values(json(value(node, 'DatabaseReferences')) ?? {}))
    for (const source of Object.values(database?.dataSources ?? {}))
      if (source?.logicalName)
        dependencies.push({ component: 'table', name: String(source.logicalName).toLowerCase() });
  return dependencies;
}

function appActionFormulas(node) {
  return ['onclickeventformula', 'visibilityformula'].flatMap((property) => {
    const text = value(node, property);
    return text ? [{ property, text }] : [];
  });
}

const ELEMENTS = {
  canvasapp: {
    containers: ['canvasapps'],
    record: (node) =>
      inventoryRecord({
        component: 'canvasapp',
        id: value(node, 'CanvasAppId', 'id'),
        name: value(node, 'Name'),
        version: value(node, 'AppVersion'),
        displayName: value(node, 'DisplayName'),
        dependencies: canvasDependencies(node),
      }),
  },
  connector: {
    containers: ['connectors'],
    record: (node) =>
      inventoryRecord({
        component: 'connector',
        id: value(node, 'connectorid'),
        name: value(node, 'name', 'connectorinternalid', 'displayname'),
        displayName: value(node, 'displayname'),
      }),
  },
  connectionreference: {
    containers: ['connectionreferences'],
    record: (node) => {
      const connectorId = value(node, 'connectorid');
      return inventoryRecord({
        component: 'connectionreference',
        id: value(node, 'connectionreferenceid'),
        name: value(node, 'connectionreferencelogicalname'),
        displayName: value(node, 'connectionreferencedisplayname'),
        ...describedIn(node),
        connectorId: connectorId ?? null,
        dependencies: connectorId ? [{ component: 'connector', name: connectorName(connectorId) }] : [],
      });
    },
  },
  workflow: {
    containers: ['workflows'],
    record: (node) =>
      value(node, 'Category') === '4'
        ? inventoryRecord({
            component: 'businessprocessflow',
            id: value(node, 'WorkflowId'),
            name: value(node, 'Name', 'UniqueName'),
            dependencies: value(node, 'PrimaryEntity')
              ? [{ component: 'table', name: value(node, 'PrimaryEntity').toLowerCase() }]
              : [],
          })
        : null,
  },
  dashboard: {
    containers: ['dashboards'],
    record: (node) =>
      inventoryRecord({
        component: 'dashboard',
        id: value(node, 'FormId', 'formid'),
        name: labelOf(node) ?? value(node, 'FormId', 'formid'),
        dependencies: collect(node),
      }),
  },
  visualization: {
    containers: ['visualizations', 'savedqueryvisualizations'],
    record: (node) =>
      inventoryRecord({
        component: 'chart',
        id: value(node, 'savedqueryvisualizationid'),
        name: labelOf(node) ?? value(node, 'name', 'savedqueryvisualizationid'),
        dependencies: value(node, 'primaryentitytypecode')
          ? [{ component: 'table', name: value(node, 'primaryentitytypecode').toLowerCase() }]
          : [],
        ...chartDefinition(node),
      }),
  },
  webresource: {
    containers: ['webresources'],
    record: (node) =>
      WEBRESOURCE_INVENTORY_TYPES.has(Number(value(node, 'WebResourceType')))
        ? inventoryRecord({
            component: 'webresource',
            id: value(node, 'WebResourceId'),
            name: value(node, 'Name'),
            webResourceType: Number(value(node, 'WebResourceType')),
          })
        : null,
  },
  appaction: {
    containers: ['appactions'],
    record: (node) => {
      const formulas = appActionFormulas(node);
      return inventoryRecord({
        component: 'appaction',
        id: value(node, 'appactionid'),
        name: value(node, 'uniquename', 'name'),
        formulas,
        ...(formulas.length ? { level: 'inventory' } : { reason: null }),
      });
    },
  },
  fieldsecurityprofile: {
    containers: ['fieldsecurityprofiles'],
    record: (node) =>
      inventoryRecord({
        component: 'fieldsecurityprofile',
        id: value(node, 'fieldsecurityprofileid'),
        name: value(node, 'name'),
        permissions: fieldPermissionsOf(node),
        ...securityPropertiesOf(node),
      }),
  },
  role: {
    containers: ['roles'],
    record: (node) =>
      inventoryRecord({
        component: 'role',
        id: value(node, 'id', 'roleid'),
        name: value(node, 'name'),
        privileges: rolePrivilegesOf(node),
        ...securityPropertiesOf(node),
      }),
  },
  maskingrule: {
    containers: ['maskingrules'],
    record: (node) =>
      inventoryRecord({
        component: 'maskingrule',
        name: value(node, 'name'),
        displayName: defaultText(node, 'displayname'),
        description: defaultText(node, 'description'),
        regularExpression: wholeText(node, 'regularexpression') ?? null,
        maskedCharacter: wholeText(node, 'maskedcharacter') ?? null,
      }),
  },
  attributemaskingrule: {
    containers: ['attributemaskingrules'],
    record: (node) =>
      inventoryRecord({
        component: 'attributemaskingrule',
        name: value(node, 'uniquename'),
        entity: value(node, 'entityname')?.toLowerCase() ?? null,
        attribute: value(node, 'attributelogicalname')?.toLowerCase() ?? null,
      }),
  },
  report: {
    containers: ['reports'],
    record: (node) =>
      inventoryRecord({ component: 'report', id: value(node, 'ReportId'), name: value(node, 'Name', 'FileName') }),
  },
  template: {
    containers: ['templates', 'emailtemplates'],
    record: (node) =>
      inventoryRecord({ component: 'template', id: value(node, 'templateid'), name: value(node, 'title', 'name') }),
  },
  mobileofflineprofile: {
    containers: ['mobileofflineprofiles'],
    record: (node) =>
      inventoryRecord({
        component: 'mobileofflineprofile',
        id: value(node, 'MobileOfflineProfileId'),
        name: value(node, 'Name'),
        items: offlineProfileItems(node),
      }),
  },
};

// Descendant elements named `name` (case-insensitive), depth first.
function descendantsNamed(node, name) {
  const found = [];
  const visit = (item) => {
    for (const next of item.children ?? []) {
      if (next.name.toLowerCase() === name) found.push(next);
      visit(next);
    }
  };
  visit(node);
  return found;
}
// The description of a role or profile and the isinherited of a role (0: team privileges only), where the file states them.
function securityPropertiesOf(node) {
  const isInherited = value(node, 'isinherited');
  return statedProperties({
    description: wholeText(node, 'description'),
    isInherited: ['0', '1'].includes(isInherited) ? Number(isInherited) : null,
  });
}
const statedProperties = ({ description, isInherited }) => ({
  ...(description == null ? {} : { description }),
  ...(isInherited == null ? {} : { isInherited }),
});
// <RolePrivileges><RolePrivilege name="prvReadx_item" level="Global" /> -> [{ name, depth }] (depth Basic, Local, Deep or Global).
function rolePrivilegesOf(node) {
  return descendantsNamed(node, 'roleprivilege')
    .map((item) => ({ name: value(item, 'name') ?? '', depth: value(item, 'level', 'depth') ?? '' }))
    .filter((item) => item.name);
}
// <MobileOfflineProfileItem> columns (Learn entities/mobileofflineprofileitem and mobileofflineprofileitemassociation):
// -> [{ entity, distribution, filter, ownedByMe, ownedByMyTeam, ownedByMyBusinessUnit, syncIntervalMinutes, relationships }].
// The exported element layout (column-named child elements, associations nested in the item) is a guess.
function offlineProfileItems(node) {
  const flag = (text) => /^(?:1|true)$/i.test(String(text ?? ''));
  return descendantsNamed(node, 'mobileofflineprofileitem')
    .map((item) => {
      const filterNode = item.children.find((entry) => entry.name.toLowerCase() === 'profileitementityfilter');
      const nested = filterNode?.children.find((entry) => ['fetch', 'filter'].includes(entry.name));
      const interval = Number(value(item, 'SyncIntervalInMinutes'));
      return {
        entity: String(value(item, 'SelectedEntityTypeCode') ?? '').toLowerCase(),
        distribution: Number(value(item, 'RecordDistributionCriteria') ?? 0),
        filter: nested ? serializeXml(nested) : (value(item, 'ProfileItemEntityFilter') ?? null),
        ownedByMe: flag(value(item, 'RecordsOwnedByMe')),
        ownedByMyTeam: flag(value(item, 'RecordsOwnedByMyTeam')),
        ownedByMyBusinessUnit: flag(value(item, 'RecordsOwnedByMyBusinessUnit')),
        syncIntervalMinutes: Number.isInteger(interval) && interval >= 5 && interval <= 1440 ? interval : null,
        relationships: descendantsNamed(item, 'mobileofflineprofileitemassociation')
          .map((entry) => value(entry, 'SelectedRelationShipsSchema', 'RelationshipName'))
          .filter(Boolean),
      };
    })
    .filter((item) => item.entity);
}
// <FieldPermissions><FieldPermission entityname attributelogicalname (an export writes AttributeName) canread cancreate canupdate canreadunmasked /> (4 Allowed, 0 Not Allowed).
function fieldPermissionsOf(node) {
  const number = (text) => (text === undefined ? 0 : Number(text) || 0);
  return descendantsNamed(node, 'fieldpermission')
    .map((item) => ({
      id: guid(value(item, 'fieldpermissionid')),
      entity: String(value(item, 'entityname') ?? '').toLowerCase(),
      attribute: String(value(item, 'attributelogicalname', 'AttributeName') ?? '').toLowerCase(),
      canread: number(value(item, 'canread')),
      cancreate: number(value(item, 'cancreate')),
      canupdate: number(value(item, 'canupdate')),
      canreadunmasked: number(value(item, 'canreadunmasked')),
    }))
    .filter((item) => item.entity && item.attribute);
}

const isLinkOfColumn = (record) => Boolean(record.entity && record.attribute);
// What a masking rule or a link defines, and whether it is complete; null for any other record.
function maskingDefinition(record) {
  if (record.component === 'maskingrule') {
    const { displayName, description, regularExpression, maskedCharacter } = record;
    return {
      columns: { displayName, description, regularExpression, maskedCharacter },
      complete: Boolean(regularExpression),
    };
  }
  if (record.component !== 'attributemaskingrule' || !isLinkOfColumn(record)) return null;
  const { entity, attribute, rule } = record;
  return { columns: { entity, attribute, rule }, complete: Boolean(rule) };
}

/**
 * The security definitions of a Solution source: `{ securityRoles: [{ id, name, solution, managed, privileges }],
 * fieldSecurityProfiles: [{ id, name, solution, managed, permissions }], maskingRules, maskingRuleLinks }` (a role also has the
 * `isInherited` and both the `description` that the file states) from inventory
 * records (role, fieldsecurityprofile, maskingrule and attributemaskingrule). A later layer replaces a role's privilege set
 * and a profile's permissions (Learn how-managed-solutions-merged, "Replace behavior for custom security roles"), also under
 * another name of the same id. Two of one name with ids that differ are two components.
 * A rule without its expression and a link without its rule replace no complete one of an earlier layer.
 * `managed` names the managed layers (a Set of solution unique names, lower case) when the caller knows them.
 */
export function securityDefinitions(records = [], { managed = new Set() } = {}) {
  const roles = new Map(),
    profiles = new Map(),
    maskingRules = new Map(),
    maskingRuleLinks = new Map();
  const ordered = [...records].sort((a, b) => (a.layer ?? 0) - (b.layer ?? 0));
  const define = (definitions, definition) => {
    const solutions = new Set();
    const name = definition.name.toLowerCase();
    const isSame = ([, earlier]) =>
      definition.id && earlier.id ? earlier.id === definition.id : earlier.name.toLowerCase() === name;
    const earlierOnes = [...definitions].filter(isSame);
    // Without an id it can be only one of those that share its name.
    for (const [earlierKey, earlier] of definition.id ? earlierOnes : earlierOnes.slice(0, 1)) {
      for (const solution of earlier.solutions ?? [earlier.solution]) solutions.add(solution);
      definition.id ??= earlier.id;
      definitions.delete(earlierKey);
    }
    solutions.add(definition.solution);
    // Each Solution that defines the component has it as a member.
    if (solutions.size > 1) definition.solutions = [...solutions];
    definitions.set(definitions.has(name) ? `${name}|${definition.id}` : name, definition);
  };
  for (const record of ordered) {
    const base = {
      id: record.id ?? null,
      name: record.name,
      solution: record.solution ?? null,
      managed: managed.has(String(record.solution ?? '').toLowerCase()),
    };
    if (record.component === 'role' && Array.isArray(record.privileges))
      define(roles, { ...base, ...statedProperties(record), privileges: record.privileges });
    if (record.component === 'fieldsecurityprofile' && Array.isArray(record.permissions))
      define(profiles, { ...base, ...statedProperties(record), permissions: record.permissions });
    const masking = maskingDefinition(record);
    const known = record.component === 'maskingrule' ? maskingRules : maskingRuleLinks;
    if (masking && (masking.complete || !known.has(record.name.toLowerCase())))
      define(known, { ...base, ...masking.columns });
  }
  return {
    securityRoles: [...roles.values()],
    fieldSecurityProfiles: [...profiles.values()],
    maskingRules: [...maskingRules.values()],
    maskingRuleLinks: [...maskingRuleLinks.values()],
  };
}

// View and chart ids a dashboard's FormXml references, once each.
function collect(node) {
  const found = new Map();
  const visit = (item) => {
    if (/^(?:viewid|visualizationid)$/i.test(item.name) && item.text.trim()) {
      const id = guid(item.text.trim());
      found.set(id, { component: /visualization/i.test(item.name) ? 'chart' : 'view', name: id });
    }
    for (const next of item.children ?? []) visit(next);
  };
  visit(node);
  return [...found.values()];
}

/**
 * Inventory records for the Customizations.xml / Solution.xml / component-file elements below `root` (a parsed
 * solution-xml node). An element counts inside its plural container (`<CanvasApps><CanvasApp>`), or as the document
 * root of a component file. `info.component`/`info.componentName` name the record of a component file without a name.
 */
export function inventoryFacts(root, info = {}) {
  const records = [];
  const visit = (node, parent) => {
    const element = ELEMENTS[node.name.toLowerCase()];
    if (element && (parent === null || element.containers.includes(parent))) {
      const record = element.record(node);
      if (record) {
        if (!record.name && info.componentName) record.name = info.componentName;
        if (record.name) records.push(record);
      }
      return;
    }
    for (const item of node.children ?? []) visit(item, node.name.toLowerCase());
  };
  visit(root, null);
  return records;
}

/** `[{ required, dependent }]` from Solution.xml `<MissingDependencies>` (type/schemaName/id/displayName attributes). */
export function missingDependencies(manifest) {
  const rows = [];
  const visit = (node) => {
    if (node.name === 'MissingDependency') {
      const side = (name) => {
        const item = node.children.find((entry) => entry.name === name);
        return item
          ? Object.fromEntries(
              Object.entries({
                type: Number(item.attrs.type),
                schemaName: item.attrs.schemaName,
                id: guid(item.attrs.id),
                displayName: item.attrs.displayName,
                solution: item.attrs.solution,
              }).filter(([, entry]) => entry !== undefined && entry !== null && !Number.isNaN(entry)),
            )
          : null;
      };
      const required = side('Required');
      if (required) rows.push({ required, dependent: side('Dependent') });
      return;
    }
    for (const item of node.children ?? []) visit(item);
  };
  visit(manifest);
  return rows;
}

// Connector definition files: OpenAPI (swagger 2.0 / openapi 3) operations, connection parameters and policies. The
// compiled parts (custom-connector.mjs: `compiled`, `policyInstances`, `connectionParameters`, `scriptOperations`, `script`)
// let the connector runtime serve the connector at contract level (customConnectorsOf).
function collectConnectorExtensions(object, extensions) {
  for (const key of Object.keys(object ?? {})) if (key.startsWith('x-ms-')) extensions.add(key);
}

function openApiFacts(document) {
  const operations = [],
    extensions = new Set();
  collectConnectorExtensions(document, extensions);
  collectConnectorExtensions(document.info, extensions);
  for (const methods of Object.values(document.paths ?? {}))
    for (const operation of Object.values(methods ?? {})) {
      if (!operation || typeof operation !== 'object') continue;
      collectConnectorExtensions(operation, extensions);
      if (operation.operationId) operations.push(String(operation.operationId));
    }
  return {
    openapi: {
      version: String(document.swagger ?? document.openapi ?? ''),
      title: document.info?.title ?? null,
      operations: operations.sort(/* NOSONAR: preserve in-place default string sorting */),
      extensions: [...extensions].sort((a, b) => Number(a > b) - Number(a < b)),
    },
    compiled: compileOpenApi(document),
  };
}

function connectorPolicyInstances(policy) {
  return {
    policies: policy
      .map((item) => item?.templateId)
      .filter(Boolean)
      .sort(),
    policyInstances: policy
      .filter((item) => item && typeof item === 'object')
      .map((item) => ({ templateId: item.templateId ?? null, parameters: item.parameters ?? {} })),
  };
}

function connectorParameterTypes(value) {
  return Object.fromEntries(
    Object.entries(value ?? {})
      .filter(([, entry]) => entry && typeof entry === 'object')
      .map(([name, entry]) => [name, String(entry.type ?? '')]),
  );
}

function apiPropertiesFacts(properties) {
  return {
    ...(Array.isArray(properties.policyTemplateInstances)
      ? connectorPolicyInstances(properties.policyTemplateInstances)
      : {}),
    ...(properties.connectionParameters
      ? { connectionParameters: connectorParameterTypes(properties.connectionParameters) }
      : {}),
    ...(Array.isArray(properties.scriptOperations)
      ? { scriptOperations: properties.scriptOperations.map(String) }
      : {}),
  };
}

function connectorFacts(text, file) {
  if (/\.csx$/i.test(file)) return { script: true };
  const document = json(text);
  if (!document || typeof document !== 'object') return {};
  if (/openapidefinition\.json$|swagger\.json$|openapi\.json$/i.test(file) || document.swagger || document.openapi) {
    return openApiFacts(document);
  }
  if (/policytemplateinstances\.json$/i.test(file) && Array.isArray(document))
    return connectorPolicyInstances(document);
  if (/connectionparameters\.json$/i.test(file)) return { connectionParameters: connectorParameterTypes(document) };
  if (/apiproperties\.json$/i.test(file) && document.properties && typeof document.properties === 'object')
    return apiPropertiesFacts(document.properties);
  return {};
}

// A YAML/JSON component file: connection-reference fields wherever they sit, flow connection references.
function dataFacts(text, file) {
  const document = /\.json$/i.test(file)
    ? json(text)
    : (() => {
        try {
          return YAML.parse(text, { maxAliasCount: 100 });
        } catch {
          return null;
        }
      })();
  const fields = {};
  const visit = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 6) return;
    for (const [key, entry] of Object.entries(node)) {
      const lower = key.toLowerCase();
      if (
        typeof entry === 'string' &&
        [
          'connectionreferencelogicalname',
          'connectorid',
          'connectionreferencedisplayname',
          'connectionreferenceid',
          'description',
        ].includes(lower)
      )
        fields[lower] ??= entry;
      else visit(entry, depth + 1);
    }
  };
  visit(document, 0);
  const references = document?.properties?.connectionReferences;
  const dependencies =
    references && typeof references === 'object'
      ? Object.values(references)
          .map((item) => item?.connection?.connectionReferenceLogicalName)
          .filter(Boolean)
          .map((name) => ({ component: 'connectionreference', name }))
      : [];
  return { fields, dependencies };
}

/**
 * Inventory records of one component file (`info` from classifyInventoryPath). `text` is its UTF-8 content when the
 * file is small enough to read; binary payloads (`.msapp`) are listed by name and size only and never inflated here.
 */
// A control is named as the runtime catalogue names it (code-components.mjs): the exported customcontrol Name of its
// ControlManifest.xml.data.xml, which is also its folder name. The manifest adds namespace.constructor as `controlConstructor`.
function customControlInventoryRecord(root, component, name) {
  const control = root.name === 'manifest' ? root.children.find((item) => item.name === 'control') : null;
  const attribute = (key) => (control && Object.hasOwn(control.attrs, key) ? control.attrs[key] : null);
  const exported =
    root.name === 'CustomControl' ? root.children.find((item) => item.name === 'Name')?.text?.trim() : null;
  return inventoryRecord({
    component,
    name: exported && /^[\w.]+$/.test(exported) ? exported : name,
    version: attribute('version'),
    controlType: attribute('control-type'),
    ...(attribute('namespace') && attribute('constructor')
      ? { controlConstructor: `${attribute('namespace')}.${attribute('constructor')}` }
      : {}),
  });
}

function parsedInventoryEntry(file, text, component, name, size) {
  const yamlRoot = SECURITY_YAML_ROOTS[component];
  const xml = /\.xml$/i.test(file);
  if (text == null || !(xml || (yamlRoot && /\.ya?ml$/i.test(file)))) return null;
  let root;
  try {
    root = xml ? parseSolutionXml(text, { recover: true }) : yamlNode(text, yamlRoot);
  } catch {
    return [inventoryRecord({ component, name, size })];
  }
  const records = inventoryFacts(root, { component, componentName: name }).filter(
    (record) => record.component === component,
  );
  for (const record of records) {
    record.name ||= name;
    if (component === 'attributemaskingrule') record.rule = maskingRuleOf(file);
  }
  if (component === 'customcontrol') return [customControlInventoryRecord(root, component, name)];
  return records.length ? records : [inventoryRecord({ component, name })];
}

function connectionReferenceFields(fields) {
  const connectorId = fields.connectorid ?? null;
  return {
    id: fields.connectionreferenceid,
    displayName: fields.connectionreferencedisplayname,
    ...(fields.description === undefined ? {} : { description: fields.description || null }),
    connectorId,
    dependencies: connectorId ? [{ component: 'connector', name: connectorName(connectorId) }] : [],
  };
}

function populateDataEntryFacts(extra, text, file, component, name, size, textLimit) {
  if (text == null || !(size <= textLimit)) return null; // NOSONAR: the negated comparison preserves NaN behavior
  // UTF-16 parses to nothing: a file that is read is refused by name, not listed without its content.
  if (READ_COMPONENTS.has(component) && DATA.test(file)) text = savedText(text, file);
  if (component === 'connector') {
    Object.assign(extra, connectorFacts(text, file));
    return null;
  }
  if (!DATA.test(file)) return null;
  const { fields, dependencies } = dataFacts(text, file);
  if (dependencies.length) extra.dependencies = dependencies;
  // A modern flow file with its workflow id and/or client data definition (flow-yaml.mjs): together they make it runnable.
  // A file that does not parse carries MODERNFLOW_YAML_INVALID (file and parser line) as an error: never a silent skip.
  if (component === 'modernflow') {
    const facts = modernFlowFacts(text, file);
    if (facts.workflowId) extra.flowWorkflowId = true;
    if (facts.definition) extra.flowDefinition = true;
    if (facts.invalid) extra.diagnostics = [facts.invalid];
  }
  if (component !== 'connectionreference') return null;
  Object.assign(extra, connectionReferenceFields(fields));
  return [inventoryRecord({ component, name: fields.connectionreferencelogicalname ?? name, ...extra })];
}

export function inventoryEntry(
  file,
  { size = null, text = null, component, componentName, textLimit = TEXT_LIMIT } = {},
) {
  const name = componentName ?? stem(String(file).split('/').at(-1));
  if (component === 'canvasapp' && /\.msapp$/i.test(file))
    return [inventoryRecord({ component, name, msapp: { size } })];
  const parsed = parsedInventoryEntry(file, text, component, name, size);
  if (parsed) return parsed;
  // The C# script text is kept (Learn: at most 1 MB): the connector runtime runs it through the local .NET SDK.
  if (component === 'connector' && /\.csx$/i.test(file))
    return [inventoryRecord({ component, name, script: true, ...(text != null ? { scriptText: text } : {}) })];
  const extra = {};
  const dataEntry = populateDataEntryFacts(extra, text, file, component, name, size, textLimit);
  if (dataEntry) return dataEntry;
  return [inventoryRecord({ component, name, ...extra })];
}

/** Connection reference facts (`{ logicalName, displayName, connectorId }`) among inventory records. */
export const connectionReferenceFacts = (records) =>
  records
    .filter((record) => record.component === 'connectionreference' && record.name)
    .map((record) => ({
      ...Object.fromEntries(
        Object.entries({
          logicalName: record.name,
          displayName: record.displayName,
          connectorId: record.connectorId,
          id: record.id,
        }).filter(([, entry]) => entry != null),
      ),
      ...(record.description === undefined ? {} : { description: record.description }),
    }));

/**
 * One record per component and name in a layer: later facts fill fields earlier ones left empty, dependencies are
 * united (a classic canvas app is described by Customizations.xml, its .meta.xml and its .msapp).
 */
function mergeCanvasInventory(current, record) {
  if (record.component !== 'canvasapp' || !(record.msapp || record.canvas || record.tree || current.tree)) return false;
  // A metadata declaration completes identity, never downgrades parsed logic.
  // A subsequent payload remains authoritative, including a failed parse.
  if (record.msapp || record.canvas) {
    current.level = record.level;
    current.reason = record.reason;
    current.tree = record.tree;
    current.unsupported = record.unsupported;
    current.sourceDiagnostics = record.sourceDiagnostics;
    current[CANVAS_ASSETS] = record[CANVAS_ASSETS];
    current.canvas = record.canvas;
    current.msapp = record.msapp;
    current.diagnostics = record.diagnostics;
    current.source = record.source ?? current.source;
    current.sourceMissing = record.sourceMissing === true;
  } else if (current.tree) {
    current.level = 'behaviour';
    current.reason = null;
  }
  return true;
}

function mergeInventoryFields(current, record) {
  for (const [field, entry] of Object.entries(record))
    if (field !== 'dependencies' && (current[field] == null || current[field] === '')) current[field] = entry;
  // A role file's privileges and a profile's permissions complete an empty declaration of the same component.
  for (const field of ['privileges', 'permissions'])
    if (Array.isArray(record[field]) && record[field].length && !current[field]?.length) current[field] = record[field];
}

function mergeInventoryDependencies(current, dependencies) {
  for (const dependency of dependencies)
    if (!current.dependencies.some((item) => item.component === dependency.component && item.name === dependency.name))
      current.dependencies.push(dependency);
}

function mergeInventoryRecord(current, record) {
  mergeInventoryFields(current, record);
  const canvasHandled = mergeCanvasInventory(current, record);
  if (!canvasHandled && record.level === 'inventory') current.level = 'inventory';
  mergeInventoryDependencies(current, record.dependencies);
  if (record.canvas) current.canvas = record.canvas;
}

function upgradeModernFlowRecords(merged) {
  // A modern flow whose files carry its workflow id and definition is imported into the flow interpreter (flow-yaml.mjs).
  for (const record of merged.values())
    if (record.component === 'modernflow' && record.flowWorkflowId && record.flowDefinition)
      Object.assign(record, { level: 'behaviour', reason: 'MODERNFLOW_YAML_IMPORTED' });
}

function upgradeConnectorRecord(record) {
  if (record.component !== 'connector' || !record.compiled) return;
  const { blocked, diagnostics, script } = compileConnector(record);
  const sdk =
    script && !dotnetSdk()
      ? {
          code: SDK_MISSING,
          message:
            'The connector runs C# custom code (script.csx); install the .NET SDK (dotnet on PATH) to run it locally.',
        }
      : null;
  // A warning (an OAuth flow that needs a static token) does not keep a compiled connector at inventory level.
  const warnings = diagnostics.filter((entry) => entry.severity === 'warning');
  if (warnings.length === diagnostics.length && !sdk) {
    Object.assign(record, { level: 'contract', reason: 'CONNECTOR_COMPILED_CONTRACT' });
    if (warnings.length) record.diagnostics = [...(record.diagnostics ?? []), ...warnings];
  } else if (blocked ?? sdk)
    record.diagnostics = [...(record.diagnostics ?? []), { ...(blocked ?? sdk), severity: 'error' }];
}

function upgradeConnectorRecords(merged) {
  // A connector with an OpenAPI definition is compiled (custom-connector.mjs): without diagnostics it runs at contract; a
  // blocking diagnostic (unsupported policy, auth, script) is attached as an error, so its preflight row names it. A C# script
  // without the .NET SDK on PATH is that gap (CONNECTOR_SCRIPT_SDK_MISSING): its operations refuse until the SDK is installed.
  for (const record of merged.values()) upgradeConnectorRecord(record);
}

// A link without its rule, or a rule without its expression, hides the column. A link that names no column masks nothing.
function reportMaskingRecords(merged) {
  for (const record of merged) {
    if (record.component === 'maskingrule' && !record.regularExpression)
      Object.assign(record, { level: 'inventory', reason: 'MASKING_RULE_NOT_IMPORTED' });
    if (record.component !== 'attributemaskingrule' || (record.rule && isLinkOfColumn(record))) continue;
    Object.assign(record, { level: 'inventory', reason: 'MASKING_RULE_NOT_IMPORTED' });
    record.diagnostics = [
      isLinkOfColumn(record)
        ? {
            code: 'SOLUTION_MASKING_RULE_FOLDER',
            severity: 'warning',
            message: `The masking rule link ${record.name} lies outside the folder of its rule, and its file does not name the rule. Move its folder to maskingrules/<name of the rule>/attributemaskingrules/${record.name}/. Until then ${record.entity}.${record.attribute} reads null.`,
          }
        : {
            code: 'SOLUTION_MASKING_RULE_UNREADABLE',
            severity: 'error',
            message: `The masking rule link ${record.name} names no table and column, so no column is masked by it. Export the Solution again.`,
          },
    ];
  }
}

function upgradeMergedInventory(merged) {
  reportMaskingRecords(merged);
  upgradeModernFlowRecords(merged);
  upgradeConnectorRecords(merged);
}

// Kinds whose record name is the schema name, which is unique in an organization. Solutions of two development environments
// may give one component two ids. The other kinds are named by a title, which several components may share.
const NAMED_UNIQUELY = new Set([
  'canvasapp',
  'connector',
  'connectionreference',
  'environmentvariable',
  'customcontrol',
  'webresource',
]);
// Where each component stands in a list. Two records are one component when their ids are equal, or their names when the name
// is unique or one of them has no id: two charts of one title are two components.
function componentPlaces() {
  const ids = new Map(),
    names = new Map();
  const keyOf = (record, key) => `${record.component}:${key}`;
  const nameOf = (record) => keyOf(record, record.name.toLowerCase());
  return {
    find(record) {
      const place = record.id ? ids.get(keyOf(record, record.id)) : undefined;
      if (place !== undefined) return place;
      const named = names.get(nameOf(record));
      return record.id && named?.id && !NAMED_UNIQUELY.has(record.component) ? undefined : named?.place;
    },
    note(record, place) {
      if (record.id) ids.set(keyOf(record, record.id), place);
      const named = names.get(nameOf(record));
      names.set(nameOf(record), { place, id: record.id ?? (named?.place === place ? named.id : null) });
    },
  };
}

export function mergeInventory(records) {
  const merged = [],
    places = componentPlaces();
  for (const record of records) {
    let place = places.find(record);
    if (place === undefined) place = merged.push({ ...record, dependencies: [...record.dependencies] }) - 1;
    else mergeInventoryRecord(merged[place], record);
    places.note(record, place);
  }
  upgradeMergedInventory(merged);
  return merged;
}

/**
 * The components in effect among the inventory records of ordered layers, each with the number of its contributions: one
 * record per component, of the later layer. A layer that only lists a component, without its source, replaces no source.
 */
export function inventoryVariants(records) {
  const current = [],
    places = componentPlaces();
  for (const record of records) {
    let place = places.find(record);
    if (place === undefined) place = current.push({ record, variants: 0 }) - 1;
    const entry = current[place];
    if (!record.sourceMissing || entry.record.sourceMissing) entry.record = record;
    entry.variants += record.variants ?? 1;
    places.note(record, place);
  }
  return current;
}
/** The records of inventoryVariants alone. */
export const currentInventory = (records) => inventoryVariants(records).map((entry) => entry.record);

/** `{ component: { level: count } }` for Solution inventory records. */
export function inventoryCounts(records = []) {
  const counts = {};
  for (const record of records) {
    const row = (counts[record.component] ??= {});
    row[record.level] = (row[record.level] ?? 0) + 1;
  }
  return counts;
}

/** Canvas payloads and metadata may be supplied by separate selected layers. */
export function mergeCanvasLayers(records) {
  const canvas = new Map(),
    output = [];
  for (const record of records) {
    if (record.component !== 'canvasapp') {
      output.push(record);
      continue;
    }
    const key = record.name.toLowerCase(),
      current = canvas.get(key);
    const identity = Object.fromEntries(
      ['id', 'displayName', 'version', 'componentType']
        .filter((field) => record[field] != null && record[field] !== '')
        .map((field) => [field, record[field]]),
    );
    canvas.set(
      key,
      current
        ? {
            ...mergeInventory([current, record])[0],
            ...identity,
            layer: record.layer,
            solution: record.solution,
            variants: (current.variants ?? 1) + (record.variants ?? 1),
            contributions: [
              ...(current.contributions ?? [
                { layer: current.layer, solution: current.solution, source: current.source },
              ]),
              ...(record.contributions ?? [{ layer: record.layer, solution: record.solution, source: record.source }]),
            ],
            sources: [...new Set([...(current.sources ?? [current.source]), record.source].filter(Boolean))],
          }
        : record,
    );
  }
  return [...output, ...canvas.values()];
}

/** Diagnostic code of an inventory-level component kind (once per kind per layer). */
export const inventoryCode = (component) => BY_COMPONENT.get(component)?.code ?? 'SOLUTION_COMPONENT_INVENTORY';
/** What the missing import of a component kind changes for the reader of its diagnostic, or an empty text. */
export const inventoryNote = (component) => {
  const note = BY_COMPONENT.get(component)?.note;
  return note ? ` ${note}.` : '';
};

/**
 * The canvas record of an `.msapp` payload: canvas-source.mjs parses its Src/*.pa.yaml (screens, components, data
 * sources, formula text; nothing is evaluated). Above the configured limit only the name and size are listed.
 */
export async function canvasMsappRecord(
  bytes,
  { name, size = bytes?.length ?? null, limit = CANVAS_MSAPP_LIMIT } = {},
) {
  if (!bytes || size > limit || bytes.length > limit)
    return inventoryRecord({
      component: 'canvasapp',
      name,
      msapp: { size },
      diagnostics: [
        {
          code: 'SOLUTION_CANVAS_MSAPP_TOO_LARGE',
          message: `The .msapp exceeds ${limit} bytes; it is listed by name and size only.`,
        },
      ],
    });
  const source = await readCanvasSource({ msapp: bytes, name });
  const record = canvasInventoryRecord(source);
  return {
    ...inventoryRecord({ ...record, id: null }),
    msapp: { size },
    canvas: {
      schemaVersion: source.app.schemaVersion,
      screens: source.screens.map((screen) => screen.name),
      components: source.components.map((component) => component.name),
      dataSources: source.dataSources,
      ...(source.enums ? { enums: source.enums } : {}),
      formulas: source.formulas,
      diagnostics: source.diagnostics,
      ...(source.assetDiagnostics?.length ? { assetDiagnostics: source.assetDiagnostics } : {}),
      ...(source.app.display ? { display: source.app.display } : {}),
    },
  };
}
