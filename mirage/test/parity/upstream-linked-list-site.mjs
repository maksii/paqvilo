// The tables and exported permissions of the recording about a list whose view shows a column of a table that it joins
// with an outer join (upstream-fixture-site.mjs opens them as the families `linked-list-*`): a listed row has a lookup to a
// linked row, which has one to an upper row and one back to a listed row. Everybody reads the listed rows through a Global
// permission; the family says what the visitor holds on the linked table.
const id = (n) => `c5c5c5c5-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const isLinkedListFamily = (family) => family?.startsWith('linked-list-') === true;

const [UPPER, LINKED, LISTED] = ['upper', 'linked', 'listed'].map((name) => `ctso_upv${name}`);
const [UP, BACK, PERSON, FIRM] = ['ctso_up', 'ctso_back', 'ctso_person', 'ctso_firm'];
const SCOPES = { global: 756150000, contact: 756150001, account: 756150002, parent: 756150003 };
/** [table, scope, the column of its relationship, the table of its parent permission] of each permission beside the listed one. */
const HELD = {
  global: [[LINKED, 'global']],
  none: [],
  contact: [[LINKED, 'contact', PERSON]],
  account: [[LINKED, 'account', FIRM]],
  'parent-own-table': [[LINKED, 'parent', BACK, LISTED]],
  'parent-other-table': [
    [UPPER, 'contact', PERSON],
    [LINKED, 'parent', UP, UPPER],
  ],
};
const PERMISSION = { [LISTED]: id(8901), [LINKED]: id(8902), [UPPER]: id(8903) };

export const LINKED_LIST_VIEWS = [
  {
    key: 'linked',
    id: id(8910),
    table: LISTED,
    columns: ['ctso_name', 'n.ctso_name'],
    fetchXml: `<fetch version="1.0" mapping="logical"><entity name="${LISTED}"><attribute name="${LISTED}id" /><attribute name="ctso_name" /><order attribute="ctso_name" descending="false" /><link-entity name="${LINKED}" from="${LINKED}id" to="${UP}" link-type="outer" alias="n" visible="false"><attribute name="ctso_name" /></link-entity></entity></fetch>`,
  },
];

const relation = (column, child) => `${column}_${child}`;
const relationship = (column, child, parent) =>
  `<EntityRelationship Name="${relation(column, child)}"><EntityRelationshipType>OneToMany</EntityRelationshipType><ReferencingEntityName>${child}</ReferencingEntityName><ReferencedEntityName>${parent}</ReferencedEntityName><ReferencingAttributeName>${column}</ReferencingAttributeName></EntityRelationship>`;
/** The relationship file of the solution that holds the view. */
export const LINKED_LIST_RELATIONSHIPS = `<EntityRelationships>${[
  relationship(PERSON, UPPER, 'contact'),
  relationship(PERSON, LINKED, 'contact'),
  relationship(FIRM, LINKED, 'account'),
  relationship(UP, LINKED, UPPER),
  relationship(BACK, LINKED, LISTED),
  relationship(UP, LISTED, LINKED),
].join('')}</EntityRelationships>`;

const exported = (webRoles, table, scope, column, parent) =>
  [
    `adx_entitypermissionid: ${PERMISSION[table]}`,
    `adx_entityname: ctso up ${table}`,
    `adx_entitylogicalname: ${table}`,
    `adx_scope: ${SCOPES[scope]}`,
    'adx_read: true',
    ...(['contact', 'account'].includes(scope) ? [`adx_${scope}relationship: ${relation(column, table)}`] : []),
    ...(parent
      ? [`adx_parententitypermission: ${PERMISSION[parent]}`, `adx_parentrelationship: ${relation(column, table)}`]
      : []),
    'adx_entitypermission_webrole:',
    ...webRoles.map((role) => `- ${role}`),
    '',
  ].join('\n');
/** The exported permissions of a family and the page with its list (`listed` writes it), by file name. */
export function linkedListFiles(family, webRoles, listed) {
  if (!isLinkedListFamily(family)) return {};
  const held = [[LISTED, 'global'], ...HELD[family.slice('linked-list-'.length)]];
  const files = held.map((permission) => [`${permission[0]}.tablepermission.yml`, exported(webRoles, ...permission)]);
  const [view] = LINKED_LIST_VIEWS;
  return { ...Object.fromEntries(files), ...listed(view.key, view, true) };
}

const STATE = {
  dataverseType: 'state',
  options: [
    { value: 0, label: 'Active', defaultStatus: 1 },
    { value: 1, label: 'Inactive', defaultStatus: 2 },
  ],
};
const STATUS = {
  dataverseType: 'status',
  options: [
    { value: 1, label: 'Active', state: 0 },
    { value: 2, label: 'Inactive', state: 1 },
  ],
};
const table = (name, lookups) => ({
  logicalName: name,
  entitySet: `${name}s`,
  ownership: 'UserOwned',
  idColumn: `${name}id`,
  nameColumn: 'ctso_name',
  fields: {
    ctso_name: { dataverseType: 'nvarchar', maxLength: 200 },
    statecode: STATE,
    statuscode: STATUS,
    ...Object.fromEntries(
      Object.entries(lookups).map(([column, target]) => [column, { dataverseType: 'lookup', targets: [target] }]),
    ),
  },
  relationships: Object.fromEntries(
    Object.entries(lookups).map(([column, target]) => [
      column,
      { entity: target, from: column, to: `${target}id`, many: false },
    ]),
  ),
});

/** Adds the tables and their rows, a set for each of the two runs: the list shows the rows of both. */
export function addLinkedListFamily({ initial }, { contacts, accounts }) {
  const { mappings, tables } = initial;
  Object.assign(mappings, {
    [UPPER]: table(UPPER, { [PERSON]: 'contact' }),
    [LINKED]: table(LINKED, { [PERSON]: 'contact', [FIRM]: 'account', [UP]: UPPER, [BACK]: LISTED }),
    [LISTED]: table(LISTED, { [UP]: LINKED }),
  });
  for (const name of [UPPER, LINKED, LISTED]) tables[name] = [];
  const add = (name, n, title, values) => {
    tables[name].push({ [`${name}id`]: id(n), statecode: 0, statuscode: 1, ctso_name: title, ...values });
    return { id: id(n), logical_name: name, name: title };
  };
  for (const [index, set] of ['one', 'two'].entries()) {
    const n = 8920 + index * 20;
    const uppers = ['own3', 'foreign3'].map((name, of) =>
      add(UPPER, n + of, `${set} ${name}`, { [PERSON]: contacts[of] }),
    );
    const own5 = { id: id(n + 10), logical_name: LISTED, name: `${set} own5` };
    const [own, foreign] = ['own4', 'foreign4'].map((name, of) =>
      add(LINKED, n + 4 + of, `${set} ${name}`, {
        [PERSON]: contacts[of],
        [FIRM]: accounts[of],
        [UP]: uppers[of],
        [BACK]: of ? null : own5,
      }),
    );
    const bare = add(LINKED, n + 6, `${set} bare4`, { [PERSON]: null, [FIRM]: null, [UP]: null, [BACK]: null });
    for (const [of, [name, up]] of [
      ['own5', own],
      ['foreign5', foreign],
      ['loose5', null],
      ['onbare5', bare],
    ].entries())
      add(LISTED, n + 10 + of, `${set} ${name}`, { [UP]: up });
  }
  const [, other] = contacts;
  tables.contact.push({ contactid: other.id, fullname: other.name, statecode: 0 });
  initial.simulator.permissionSource = 'combined';
}
