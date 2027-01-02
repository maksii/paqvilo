// The tables and permissions of the recordings about table permissions with a parent permission (upstream-fixture-site.mjs
// opens them as the families `below-*` and `levels-*`):
//   below-*   a child table whose exported permission names a permission on the parent table as its parent and has no web
//             role of its own: `none` has no permission on the child, `global` a Global one, `relation` the same with the
//             name of the relationship, `parent` one of Parent scope, `direct` a Global one with the web role
//   levels-*  five tables, each with a lookup to the next, and notes on the last: `g<n>` starts at a Global permission of
//             level n, `c<n>` at a Contact one, and `+` adds a Global Read for signed-in visitors
const id = (n) => `c5c5c5c5-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const isBelowFamily = (family) => family?.startsWith('below-') === true;
export const isLevelFamily = (family) => family?.startsWith('levels-') === true;

const [PARENT, CHILD, LOOKUP] = ['ctso_upbparent', 'ctso_upbpart', 'ctso_pparent'];
const RELATION = 'ctso_pparent_ctso_upbparent_ctso_upbpart';
const PERMISSIONS = { parent: 8401, child: 8402 };
const SCOPES = { global: 756150000, parent: 756150003 };
const LEVELS = [4, 5, 6, 7, 8];
const level = (n) => `ctso_uplevel${n}`;

const text = { dataverseType: 'nvarchar', maxLength: 200 };
const lookup = (target) => ({ dataverseType: 'lookup', targets: [target] });
const one = (column, target) => ({ [column]: { entity: target, from: column, to: `${target}id`, many: false } });
const table = (name, lookups = {}) => ({
  logicalName: name,
  entitySet: `${name}s`,
  ownership: 'UserOwned',
  idColumn: `${name}id`,
  nameColumn: 'ctso_name',
  fields: {
    ctso_name: text,
    ...Object.fromEntries(Object.entries(lookups).map(([column, target]) => [column, lookup(target)])),
  },
  relationships: Object.assign({}, ...Object.entries(lookups).map(([column, target]) => one(column, target))),
});
const row = (name, n, label, values = {}) => ({ [`${name}id`]: id(n), statecode: 0, ctso_name: label, ...values });

/** The view of the child table, which its list shows. */
const VIEW = {
  key: 'below',
  id: id(8410),
  table: CHILD,
  columns: ['ctso_name'],
  fetchXml: `<fetch version="1.0" mapping="logical"><entity name="${CHILD}"><attribute name="ctso_name" /><attribute name="${CHILD}id" /><order attribute="ctso_name" descending="false" /></entity></fetch>`,
};
export const BELOW_VIEWS = [VIEW];
/** The relationship file of the solution that holds the view. */
export const BELOW_RELATIONSHIPS = `<EntityRelationships><EntityRelationship Name="${RELATION}"><EntityRelationshipType>OneToMany</EntityRelationshipType><ReferencingEntityName>${CHILD}</ReferencingEntityName><ReferencedEntityName>${PARENT}</ReferencedEntityName><ReferencingAttributeName>${LOOKUP}</ReferencingAttributeName></EntityRelationship></EntityRelationships>`;

function belowTables({ mappings, tables }) {
  Object.assign(mappings, { [PARENT]: table(PARENT), [CHILD]: table(CHILD, { [LOOKUP]: PARENT }) });
  const parents = ['Q1', 'Q2'].map((name, index) => row(PARENT, 8421 + index, `ctso up ${name}`));
  const children = ['P1', 'P2', 'P3'].map((name, index) =>
    row(CHILD, 8431 + index, `ctso up ${name}`, {
      [LOOKUP]: parents[index] ? { id: id(8421 + index), logical_name: PARENT, name: parents[index].ctso_name } : null,
    }),
  );
  Object.assign(tables, { [PARENT]: parents, [CHILD]: children });
}

/** The exported permissions of a phase, by file name; `role` is the id of the visitor's web role. */
function belowPermissions(phase, role) {
  const exported = (n, name, entity, scope, rights, roles, parent, relation) =>
    [
      `adx_entitypermissionid: ${id(n)}`,
      `adx_entityname: ${name}`,
      `adx_entitylogicalname: ${entity}`,
      `adx_scope: ${SCOPES[scope]}`,
      ...['read', 'create', 'write', 'delete', 'append', 'appendto'].map(
        (right) => `adx_${right}: ${rights.includes(right)}`,
      ),
      ...(parent ? [`adx_parententitypermission: ${id(parent)}`] : []),
      ...(relation ? [`adx_parentrelationship: ${relation}`] : []),
      ...(roles.length ? ['adx_entitypermission_webrole:', ...roles.map((key) => `- ${key}`)] : []),
      '',
    ].join('\n');
  const files = {
    'below-parent.tablepermission.yml': exported(
      PERMISSIONS.parent,
      'ctso up root',
      PARENT,
      'global',
      ['read'],
      [role],
    ),
  };
  if (phase !== 'none')
    files['below-child.tablepermission.yml'] = exported(
      PERMISSIONS.child,
      'ctso up part',
      CHILD,
      phase === 'parent' ? 'parent' : 'global',
      ['read', 'create', 'appendto'],
      phase === 'direct' ? [role] : [],
      phase === 'direct' ? null : PERMISSIONS.parent,
      ['relation', 'parent'].includes(phase) ? RELATION : null,
    );
  return files;
}

function levelTables({ mappings, tables }, contacts) {
  const labels = ['own', 'foreign'];
  for (const n of LEVELS) {
    const name = level(n);
    const above = n > LEVELS[0] ? level(n - 1) : null;
    mappings[name] = table(name, { ctso_anchor: 'contact', ...(above ? { ctso_parent: above } : {}) });
    tables[name] = labels.map((label, index) =>
      row(name, 8400 + n * 10 + index, `ctso up L${n} ${label}`, {
        ctso_anchor: contacts[index],
        ...(above
          ? { ctso_parent: { id: id(8390 + n * 10 + index), logical_name: above, name: `ctso up L${n - 1} ${label}` } }
          : {}),
      }),
    );
  }
  mappings.annotation = {
    logicalName: 'annotation',
    entitySet: 'annotations',
    idColumn: 'annotationid',
    nameColumn: 'subject',
    fields: { subject: text, objectid: lookup(level(8)) },
    relationships: one('objectid', level(8)),
  };
  tables.annotation = labels.map((label, index) => ({
    annotationid: id(8491 + index),
    subject: `ctso up note ${label}`,
    objectid: { id: id(8480 + index), logical_name: level(8), name: `ctso up L8 ${label}` },
  }));
}

/** The permissions of a phase of the levels: `everyone` are the web roles of all visitors, `own` that of the signed-in one. */
function levelPermissions(phase, everyone, own) {
  const global = (n, entity) => ({ id: id(n), entity, roles: [own], operations: ['read'], scope: 'global' });
  // A signed-in visitor could always read all notes, through another web role.
  const always = [global(8450, 'annotation')];
  const [, kind, start, more] = /^([gc])(\d)(\+?)$/.exec(phase) ?? [];
  if (!kind) return always;
  const root = kind === 'g' ? { scope: 'global' } : { scope: 'contact', field: 'ctso_anchor' };
  const below = (n, column, target) => ({
    scope: 'parent',
    parentPermissionId: id(8450 + n),
    relationship: { entity: target, from: column, to: `${target}id` },
  });
  const grant = (n, entity, extra) => ({ id: id(8450 + n), entity, roles: everyone, operations: ['read'], ...extra });
  return [
    ...always,
    ...LEVELS.filter((n) => n >= Number(start)).map((n) =>
      grant(n, level(n), n === Number(start) ? root : below(n - 1, 'ctso_parent', level(n - 1))),
    ),
    grant(9, 'annotation', below(8, 'objectid', level(8))),
    ...(more ? [global(8460, level(8))] : []),
  ];
}

// The recorded site had the inner errors of the Web API on.
const INNER_ERRORS = { 'Webapi/error/innererror': 'true' };
const web = (name, fields) => ({ [`Webapi/${name}/enabled`]: 'true', [`Webapi/${name}/fields`]: fields });
/** The Web API settings of a family of these recordings. */
export function parentFamilySettings(family) {
  if (isBelowFamily(family))
    return {
      ...INNER_ERRORS,
      ...web(PARENT, `${PARENT}id,ctso_name`),
      ...web(CHILD, `${CHILD}id,ctso_name,${LOOKUP}`),
    };
  if (!isLevelFamily(family)) return {};
  return {
    ...INNER_ERRORS,
    ...web(level(8), `${level(8)}id,ctso_name,_ctso_parent_value`),
    ...web('annotation', 'annotationid,subject'),
  };
}
/** The files of a family: its exported permissions, and the page with the list of the child table (`listed` writes it). */
export function parentFamilyFiles(family, role, listed) {
  if (!isBelowFamily(family)) return {};
  return { ...belowPermissions(family.slice('below-'.length), role), ...listed(VIEW.key, VIEW, true) };
}
/** Adds the tables and permissions of a family to the options of the site. */
export function addParentFamily(options, family, { everyone, own, contacts }) {
  const { initial } = options;
  options.dataModel = 'enhanced';
  if (isBelowFamily(family)) {
    belowTables(initial);
    // The site reads the exported permissions beside those of the state.
    initial.simulator.permissionSource = 'combined';
  } else {
    levelTables(initial, contacts);
    initial.permissions.push(...levelPermissions(family.slice('levels-'.length), everyone, own));
    const [, other] = contacts;
    initial.tables.contact.push({ contactid: other.id, fullname: other.name, statecode: 0 });
  }
}
