// The security components of an exported Solution in their present state: the roles and column security profiles of
// customizations.xml, and the files of the masking rules and of their links. A component that the archive or the source has
// keeps its text except for what its rows say otherwise; one without a row was deleted since and is left out; a row that a
// request added to the solution (joinSolution) is written new. The layout of the masking files is recorded from two exports.
import { parseSolutionXml, serializeXml } from './solution-xml.mjs';
import { readYaml, yamlNode } from './solution-yaml.mjs';
import { classifyInventoryPath, maskingRuleOf, SECURITY_YAML_ROOTS } from './solution-inventory.mjs';
import { DEPTH } from './dataverse-security.mjs';
import { archiveFolder, RECORD_COMPONENT_TYPE } from './solution-component-types.mjs';

const LANGUAGE = '1033';
export const lower = (value) => String(value ?? '').toLowerCase();
export const guid = (value) => lower(value).replace(/[{}]/g, '');
export const refId = (value) => (value !== null && typeof value === 'object' ? value.id : value);
export const element = (name, attrs = {}, text = '', children = []) => ({ name, attrs, text: String(text), children });

export const childNamed = (node, name) => node.children.find((item) => lower(item.name) === lower(name));
const attributeNamed = (node, name) => Object.keys(node.attrs).find((item) => lower(item) === lower(name));
// The text of a child or an attribute with its spaces, as the import of these texts reads it (solution-inventory.mjs wholeText).
const wholeText = (node, name) => childNamed(node, name)?.text ?? node.attrs[attributeNamed(node, name)];
export const read = (node, ...names) =>
  names
    .map((name) => childNamed(node, name)?.text.trim() ?? node.attrs[attributeNamed(node, name)])
    .find((text) => text !== undefined);
// Writes a value where the node has it, as a child or an attribute, or else as a new child.
function write(node, names, text) {
  const item = names.map((name) => childNamed(node, name)).find(Boolean);
  const attribute = names.map((name) => attributeNamed(node, name)).find(Boolean);
  if (item) Object.assign(item, { text: String(text), children: [] });
  else if (attribute) node.attrs[attribute] = String(text);
  else node.children.push(element(names[0], {}, text));
}
export const listOf = (node, name) => {
  if (!childNamed(node, name)) node.children.push(element(name));
  return childNamed(node, name);
};

const rows = (state, table) => state.tables?.[table] ?? [];
const rowById = (state, table, id) => rows(state, table).find((row) => guid(row[`${table}id`]) === guid(id));

// ---- Roles and column security profiles

const levelOf = (mask) => Object.keys(DEPTH).find((name) => DEPTH[name] === Number(mask));
const maskOf = (level) => DEPTH[Object.keys(DEPTH).find((name) => lower(name) === lower(level))];

// A grant through a record filter is not written: its form in an export is not recorded, and without the filter it would
// give more.
function grantsOfRole(roleid, privileges) {
  const grants = new Map();
  for (const row of privileges.ofRole.get(guid(roleid)) ?? []) {
    if (refId(row.recordfilterid)) continue;
    const name = privileges.nameOf.get(guid(refId(row.privilegeid)));
    const level = levelOf(row.privilegedepthmask);
    if (name && level) grants.set(lower(name), { name, level });
  }
  return grants;
}

// The properties of a role or profile, where they differ from what the file says or leaves to the default. No recorded export
// has a profile with a description: it is written where the file has it, or else as an attribute, as the name is.
function writeProperties(node, properties) {
  for (const [name, text, absent] of properties) {
    if ((wholeText(node, name) ?? absent) === text) continue;
    if (read(node, name) === undefined) node.attrs[name] = text;
    else write(node, [name], text);
  }
}

// The members of a role in the order of the recorded export (2026-12-24, two runs). It holds no isinherited, neither 0 nor 1,
// and a role without a description has no <Description>.
const ROLE_MEMBERS = new Set(['iscustomizable', 'isautoassigned', 'description', 'isinherited', 'roleprivileges']);
function writeRoleMembers(node, role, list) {
  const member = (name, value) => childNamed(node, name) ?? element(name, {}, value);
  const members = [
    member('IsCustomizable', customizable(role)),
    member('IsAutoAssigned', Number([true, 1].includes(role.isautoassigned))),
    ...(role.description ? [element('Description', {}, role.description)] : []),
    list,
  ];
  for (const name of ['description', 'isinherited']) delete node.attrs[attributeNamed(node, name)];
  node.children = [...members, ...node.children.filter((item) => !ROLE_MEMBERS.has(lower(item.name)))];
}
function reportInheritance(role, diagnostic) {
  if (Number(role.isinherited ?? 1) !== 0) return;
  diagnostic?.({
    code: 'SOLUTION_ROLE_INHERITANCE_NOT_EXPORTED',
    severity: 'warning',
    role: role.name,
    message: `Role ${role.name} gives team privileges only (isinherited 0). An exported Solution does not hold this value: where the role is new, the import gives it isinherited 1, and its members also reach their own rows. Set isinherited to 0 there after the import.`,
  });
}

function writeRole(node, state, role, privileges, diagnostic) {
  writeProperties(node, [['name', role.name]]);
  reportInheritance(role, diagnostic);
  const grants = grantsOfRole(role.roleid, privileges);
  const list = listOf(node, 'RolePrivileges');
  list.children = list.children.filter((item) => {
    const name = lower(read(item, 'name'));
    const level = read(item, 'level', 'depth');
    const grant = grants.get(name);
    // A privilege or a level that this organization does not know was never granted, so its line is no change.
    if (!grant) return !privileges.names.has(name) || maskOf(level) === undefined;
    if (lower(level) !== lower(grant.level)) write(item, ['level', 'depth'], grant.level);
    return grants.delete(name);
  });
  for (const { name, level } of grants.values()) list.children.push(element('RolePrivilege', { name, level }));
  const nameOf = (item) => lower(read(item, 'name'));
  list.children.sort((a, b) => Number(nameOf(a) > nameOf(b)) - Number(nameOf(a) < nameOf(b)));
  writeRoleMembers(node, role, list);
}

const PERMISSIONS = [
  ['CanRead', 'canread'],
  ['CanUpdate', 'canupdate'],
  ['CanCreate', 'cancreate'],
  ['CanReadUnmasked', 'canreadunmasked'],
];
const permissionKey = (entity, attribute) => `${lower(entity)}|${lower(attribute)}`;

function writeProfile(node, state, profile) {
  writeProperties(node, [
    ['name', profile.name],
    ['description', profile.description ?? '', ''],
  ]);
  const permissions = new Map(
    rows(state, 'fieldpermission')
      .filter((row) => guid(refId(row.fieldsecurityprofileid)) === guid(profile.fieldsecurityprofileid))
      .map((row) => [permissionKey(row.entityname, row.attributelogicalname), row]),
  );
  const list = listOf(node, 'FieldPermissions');
  list.children = list.children.filter((item) => {
    const key = permissionKey(read(item, 'EntityName'), read(item, 'attributelogicalname', 'AttributeName'));
    const row = permissions.get(key);
    if (!row) return false;
    for (const [name, column] of PERMISSIONS)
      if (Number(read(item, name) ?? 0) !== Number(row[column] ?? 0)) write(item, [name], Number(row[column] ?? 0));
    return permissions.delete(key);
  });
  for (const row of permissions.values())
    list.children.push(
      element('FieldPermission', {}, '', [
        element('EntityName', {}, row.entityname),
        element('AttributeName', {}, row.attributelogicalname),
        ...PERMISSIONS.map(([name, column]) => element(name, {}, Number(row[column] ?? 0))),
      ]),
    );
}

const COMPONENTS = {
  Roles: { type: 20, table: 'role', kind: 'securityrole', node: 'Role', id: 'id', write: writeRole },
  FieldSecurityProfiles: {
    type: 70,
    table: 'fieldsecurityprofile',
    kind: 'fieldsecurityprofile',
    node: 'FieldSecurityProfile',
    id: 'fieldsecurityprofileid',
    write: writeProfile,
  },
};
// The id of a role or profile element. A file without one names what its import wrote.
const idOf = (state, node, { id, table, kind }) =>
  read(node, id, `${table}id`) ||
  Object.values(state.dataverse?.managedLayers ?? {}).find(
    (record) => record.kind === kind && lower(record.name) === lower(read(node, 'name')),
  )?.logical;

const isYaml = (name) => /\.ya?ml$/i.test(name);
const fileNode = ({ name, data }, component) =>
  isYaml(name)
    ? yamlNode(data.toString('utf8'), SECURITY_YAML_ROOTS[component])
    : parseSolutionXml(data.toString('utf8'));

/**
 * The roles and profiles of a file of their own (Roles/<name>.xml, or roles/ and fieldsecurityprofiles/ of a YAML repository)
 * where customizations.xml has them, or null for any other file and for one that cannot be read.
 */
export function securityDocument({ name, data }) {
  const { component } = classifyInventoryPath(name.split('/'), lower(name).split('/')) ?? {};
  const [list, { node: tag }] = Object.entries(COMPONENTS).find(([, item]) => item.table === component) ?? [null, {}];
  if (!list) return null;
  const node = readYaml(() => fileNode({ name, data }, component));
  const nodes = (node ? [node, ...node.children] : []).filter((item) => lower(item.name) === lower(tag));
  if (!nodes.length) return null;
  for (const item of nodes) item.name = tag;
  return element('ImportExportXml', {}, '', [element(list, {}, '', nodes)]);
}

// A role or profile that joined the solution and is no member any more: RemoveSolutionComponent took it out. The members a
// request or an import added stay noted by the name of the solution.
function isRemovedMember(state, solutionId, { table, type }, id) {
  const solution = solutionId && rowById(state, 'solution', solutionId);
  const noted = solution && state.dataverse?.solutionComponents?.[lower(solution.uniquename)];
  return (
    Boolean(noted?.some((item) => item.kind === table && guid(item.name) === guid(id))) &&
    !rows(state, 'solutioncomponent').some(
      (row) =>
        guid(row.solutionid) === guid(solutionId) && row.componenttype === type && guid(row.objectid) === guid(id),
    )
  );
}

/**
 * Whether a role or profile (component type 20 or 70) has no part in an export: it has no row (an import creates the row of
 * each one it brings), or it was removed from the solution of `solutionId`.
 */
export function isDeletedSecurity(state, type, id, solutionId = null) {
  const component = Object.values(COMPONENTS).find((item) => item.type === Number(type));
  if (!component || !id) return false;
  return !rowById(state, component.table, id) || isRemovedMember(state, solutionId, component, id);
}

/**
 * Writes the present state of the roles and profiles below `root` and adds the ones of `solutionId` that it does not have.
 * `diagnostic` receives a finding for each role with a value that an export does not hold.
 */
export function writePresentSecurity(root, state, solutionId = null, diagnostic = null) {
  const privilegeRows = rows(state, 'privilege');
  const privileges = {
    names: new Set(privilegeRows.map((row) => lower(row.name))),
    nameOf: new Map(privilegeRows.map((row) => [guid(row.privilegeid), row.name])),
    ofRole: new Map(),
  };
  for (const row of rows(state, 'roleprivileges')) {
    const role = guid(refId(row.roleid));
    if (privileges.ofRole.has(role)) privileges.ofRole.get(role).push(row);
    else privileges.ofRole.set(role, [row]);
  }
  for (const [name, component] of Object.entries(COMPONENTS)) {
    const added = rows(state, 'solutioncomponent')
      .filter((row) => solutionId && guid(row.solutionid) === guid(solutionId) && row.componenttype === component.type)
      .map((row) => rowById(state, component.table, row.objectid))
      .filter(Boolean);
    const list = added.length ? listOf(root, name) : childNamed(root, name);
    if (!list) continue;
    const written = new Set();
    list.children = list.children.filter((node) => {
      const id = idOf(state, node, component);
      if (lower(node.name) !== lower(component.node) || !id) return true;
      // Two imports of one role under two names leave two elements.
      if (written.has(guid(id)) || isDeletedSecurity(state, component.type, id, solutionId)) return false;
      written.add(guid(id));
      component.write(node, state, rowById(state, component.table, id), privileges, diagnostic);
      return true;
    });
    for (const row of added) {
      const id = guid(row[`${component.table}id`]);
      if (written.has(id)) continue;
      const node = element(component.node, { [component.id]: `{${id}}`, name: row.name });
      component.write(node, state, row, privileges, diagnostic);
      list.children.push(node);
    }
  }
}

/** Answers whether a root component (type, id) is a role or profile that `root` defines and that has no part in the export. */
export function deletedSecurityOf(root, state, solutionId = null) {
  const deleted = new Set(
    Object.entries(COMPONENTS).flatMap(([name, component]) =>
      ((root && childNamed(root, name)?.children) ?? [])
        .map((node) => idOf(state, node, component))
        .filter((id) => isDeletedSecurity(state, component.type, id, solutionId))
        .map((id) => `${component.type}|${guid(id)}`),
    ),
  );
  return ({ type, id }) => deleted.has(`${type}|${guid(id)}`);
}

// ---- Masking rules and their links

const MASKING_NAME = { maskingrule: 'name', attributemaskingrule: 'uniquename' };
// The name of a component is a folder of the archive.
export const folder = archiveFolder;

// The row of a masking file: the one its import wrote, also when it was renamed since, or else the one of that name. The file
// states the name; its folder cannot hold every character.
function maskingRowOf(state, table, name) {
  const imported = Object.values(state.dataverse?.managedLayers ?? {}).find(
    (record) => record.kind === table && lower(record.name) === lower(name),
  );
  return (
    (imported && rowById(state, table, imported.logical)) ??
    rows(state, table).find((row) => lower(row[MASKING_NAME[table]]) === lower(name))
  );
}

// The one rule of the values that a row writes into its element, for texts, labels and descriptions alike: undefined says
// nothing (the row does not have the column, or the value does not apply) and leaves the file as it is; null is a column that
// was emptied, and is written empty where the file has a text, or else the text would come back with the next import. A column
// that was never set gains no element.
const presentText = (value) => (value === undefined ? undefined : String(value ?? ''));

export function writeValues(node, values, textOf = read) {
  for (const [name, value] of values) {
    const text = presentText(value);
    if (text === undefined || (textOf(node, name) ?? (value === null ? '' : undefined)) === text) continue;
    write(node, [name], text);
  }
}
/**
 * Writes a label of its own element: <displayname default="..."><label description="..." languagecode="1033" /></displayname>.
 * `absent` is what the import takes for a missing element: with one, an emptied label is written also where the file has none.
 */
export function writeLabel(node, name, value, absent = '') {
  const text = presentText(value);
  const present = childNamed(node, name);
  const labels = present?.children.filter((entry) => lower(entry.name) === 'label') ?? [];
  let label =
    labels.find((entry) => entry.attrs.description === present.attrs.default) ??
    labels.find((entry) => entry.attrs.languagecode === LANGUAGE);
  const written = (present && read(present, 'default')) ?? label?.attrs.description ?? (text === '' ? absent : '');
  if (text === undefined || written === text) return;
  const item = listOf(node, name);
  if (!label) {
    label = element('label', { description: '', languagecode: LANGUAGE });
    item.children.push(label);
  }
  label.attrs.description = text;
  item.attrs.default = text;
}
/** Writes a text into a list of one element for each language: <Descriptions><Description description="..." languagecode="1033" />. */
export function writeLocalized(node, listName, name, value) {
  const text = presentText(value);
  const labels = childNamed(node, listName)?.children ?? [];
  const label = labels.find((entry) => String(entry.attrs.languagecode) === LANGUAGE);
  // A row has the text of another language when the file has none of this one (describedIn).
  if (text === undefined || ((label ?? labels[0])?.attrs.description ?? '') === text) return;
  if (label) label.attrs.description = text;
  else listOf(node, listName).children.push(element(name, { description: text, languagecode: LANGUAGE }));
}
const customizable = (row) => ((row.iscustomizable?.Value ?? row.iscustomizable) === false ? 0 : 1);
const userOf = (value) => (refId(value) ? `{${guid(refId(value))}}` : undefined);

const MASKING_WRITERS = {
  maskingrule(node, row) {
    writeValues(node, [
      ['name', row.name],
      ['modifiedby', userOf(row.modifiedby)],
    ]);
    const texts = [
      ['maskedcharacter', row.maskedcharacter],
      ['regularexpression', row.regularexpression],
    ];
    writeValues(node, texts, wholeText);
    writeLabel(node, 'description', row.description);
    writeLabel(node, 'displayname', row.displayname, row.name);
  },
  attributemaskingrule(node, row) {
    // Names of tables and columns compare without case, so another case is no change.
    writeValues(node, [
      ['uniquename', row.uniquename],
      ...[
        ['attributelogicalname', row.attributelogicalname],
        ['entityname', row.entityname],
      ].filter(([name, text]) => lower(read(node, name)) !== lower(text)),
    ]);
  },
};
function newMaskingNode(table, row) {
  const node = element(table, { [MASKING_NAME[table]]: row[MASKING_NAME[table]] });
  const creator = userOf(row.createdby);
  if (table === 'maskingrule' && creator) node.children.push(element('createdby', {}, creator));
  node.children.push(element('iscustomizable', {}, customizable(row)));
  return node;
}

// The path of a rule or link. A link whose rule is not known stays where it was.
function maskingPath(state, table, row, name) {
  if (table === 'maskingrule') return `maskingrules/${folder(row.name)}/maskingrule.xml`;
  const rule = rowById(state, 'maskingrule', refId(row.maskingruleid))?.name ?? row.maskingruleid?.name;
  const link = `attributemaskingrules/${folder(row.uniquename)}/attributemaskingrule.xml`;
  return rule ? `maskingrules/${folder(rule)}/${link}` : (name ?? link);
}

const maskingTableOf = (name) => {
  const { component, componentName } = classifyInventoryPath(name.split('/'), lower(name).split('/')) ?? {};
  return Object.hasOwn(MASKING_NAME, component ?? '') ? { table: component, name: componentName } : null;
};

function presentMaskingFile(state, table, row, file) {
  const node = file?.node ?? newMaskingNode(table, row);
  const before = file && !isYaml(file.entry.name) && serializeXml(node);
  MASKING_WRITERS[table](node, row);
  const text = serializeXml(node);
  const name = maskingPath(state, table, row, file?.entry.name.replace(/\.ya?ml$/i, '.xml'));
  return { ...file?.entry, name, data: text === before ? file.entry.data : Buffer.from(text) };
}

/** The files of an export with the masking rules and links in their present state, and the ones of `solutionId` added. */
export function presentMaskingFiles(files, state, solutionId = null) {
  const written = new Set();
  const present = files.flatMap((file) => {
    const masking = maskingTableOf(file.name);
    if (!masking) return [file];
    const node = fileNode(file, masking.table);
    const row = maskingRowOf(state, masking.table, read(node, MASKING_NAME[masking.table]) || masking.name);
    // A link outside the folder of its rule gets no row when its column has another link, so there no row is no deletion.
    if (!row) return masking.table === 'attributemaskingrule' && maskingRuleOf(file.name) === null ? [file] : [];
    const id = guid(row[`${masking.table}id`]);
    if (written.has(id)) return [];
    written.add(id);
    return [presentMaskingFile(state, masking.table, row, { entry: file, node })];
  });
  for (const { solutionid, componenttype, objectid } of rows(state, 'solutioncomponent')) {
    const kind = Object.keys(MASKING_NAME).find((table) => RECORD_COMPONENT_TYPE[table] === componenttype);
    if (!kind || guid(solutionid) !== guid(solutionId) || written.has(guid(objectid))) continue;
    const row = rowById(state, kind, objectid);
    if (row) present.push(presentMaskingFile(state, kind, row));
  }
  return present;
}
