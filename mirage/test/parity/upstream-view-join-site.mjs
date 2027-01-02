// The tables, views and exported permissions of the recording about a joined table in a list, a subgrid, an entityview and a
// fetchxml tag (upstream-fixture-site.mjs opens them as the families `view-joins-*`). Everybody signed in reads the listed
// rows through a Global permission; the family says what the visitor holds on the joined table. A listed row has two lookups
// to a near row and one to a contact, a near row one to a top row and one to a contact.
const id = (n) => `c6c6c6c6-0000-4000-8000-${String(n).padStart(12, '0')}`;
const PREFIX = 'view-joins-';
export const isViewJoinFamily = (family) => family?.startsWith(PREFIX) === true;

const [TOP, NEAR, LISTED] = ['top', 'near', 'row'].map((name) => `ctso_upw${name}`);
const [UP, PEER, PERSON, METHOD] = ['ctso_up', 'ctso_peer', 'ctso_person', 'preferredcontactmethodcode'];
const SCOPES = { global: 756150000, contact: 756150001, parent: 756150003, self: 756150004 };
/** Each permission as [number in the order of the recorded ids, table, scope, the column of its relationship, the number of its parent permission]. */
const LISTED_GLOBAL = [1, LISTED, 'global'];
const NEAR_PARENT = [2, NEAR, 'parent', UP, 3];
const TOP_CONTACT = [3, TOP, 'contact', PERSON];
const CONTACT_SELF = [4, 'contact', 'self'];
const NEAR_GLOBAL = [5, NEAR, 'global'];
const NEAR_CONTACT = [6, NEAR, 'contact', PERSON];
const HELD = {
  global: [NEAR_GLOBAL],
  parent: [NEAR_PARENT, TOP_CONTACT],
  'parent-and-global': [NEAR_PARENT, TOP_CONTACT, NEAR_GLOBAL],
  contact: [NEAR_CONTACT],
  self: [CONTACT_SELF, NEAR_GLOBAL],
  'parent-and-contact': [NEAR_PARENT, TOP_CONTACT, NEAR_CONTACT],
  none: [],
};

/** The views: each joins one table with the alias `j` and shows one column of it. */
const VIEWS = [
  ['peer', NEAR, PEER, 'ctso_name'],
  ['contact', 'contact', PERSON, METHOD],
  ['up', NEAR, UP, 'ctso_name'],
].flatMap(([name, table, by, column], index) =>
  ['outer', 'inner'].map((type, inner) => ({
    key: `${name}-${type}`,
    id: id(10 + index * 2 + inner),
    columns: ['ctso_name', `j.${column}`],
    fetchXml: `<fetch version="1.0" mapping="logical"><entity name="${LISTED}"><attribute name="${LISTED}id" /><attribute name="ctso_name" /><order attribute="ctso_name" descending="false" /><link-entity name="${table}" from="${table}id" to="${by}" link-type="${type}" alias="j" visible="false"><attribute name="${column}" /></link-entity></entity></fetch>`,
  })),
);
/** The form of a near row shows a subgrid for each of these views. */
const ON_FORM = VIEWS.slice(0, 4);
const CHILDREN = `${UP}_${LISTED}`;

const LOOKUPS = {
  [TOP]: { [PERSON]: 'contact' },
  [NEAR]: { [UP]: TOP, [PERSON]: 'contact' },
  [LISTED]: { [UP]: NEAR, [PEER]: NEAR, [PERSON]: 'contact' },
};
const LABELS = { [PEER]: 'ctso_Peer' };

const exported = (role, [number, table, scope, column, parent]) =>
  [
    `adx_entitypermissionid: ${id(number)}`,
    `adx_entityname: ctso up view join ${number}`,
    `adx_entitylogicalname: ${table}`,
    `adx_scope: ${SCOPES[scope]}`,
    'adx_read: true',
    ...(scope === 'contact' ? [`adx_contactrelationship: ${column}_${table}`] : []),
    ...(parent ? [`adx_parententitypermission: ${id(parent)}`, `adx_parentrelationship: ${column}_${table}`] : []),
    `adx_entitypermission_webrole:\n- ${role}`,
    '',
  ].join('\n');
/** The exported permissions of a family, its lists and its form, by file name. */
export function viewJoinFiles(family, role, { listed, form, page }) {
  if (!isViewJoinFamily(family)) return {};
  const held = [LISTED_GLOBAL, ...HELD[family.slice(PREFIX.length)]];
  return Object.assign(
    Object.fromEntries(held.map((one) => [`viewjoin${one[0]}.tablepermission.yml`, exported(role, one)])),
    ...VIEWS.map((view) => listed(view.key, { ...view, table: LISTED }, true)),
    form('nearform', 'ctso up Near Form', NEAR),
    page('ctso-up-near-form', "{% entityform name: 'ctso up Near Form' %}", false),
  );
}

/** The files of the Solution with the tables, the relationships and the views. */
export function viewJoinSolution() {
  const attribute = (name, type, label) =>
    `<attribute PhysicalName="${name}"><Name>${name}</Name><LogicalName>${name}</LogicalName><Type>${type}</Type><displaynames><displayname description="${label}" languagecode="1033" /></displaynames></attribute>`;
  const relationships = Object.entries(LOOKUPS).flatMap(([table, lookups]) =>
    Object.entries(lookups).map(
      ([column, target]) =>
        `<EntityRelationship Name="${column}_${table}"><EntityRelationshipType>OneToMany</EntityRelationshipType><ReferencingEntityName>${table}</ReferencingEntityName><ReferencedEntityName>${target}</ReferencedEntityName><ReferencingAttributeName>${column}</ReferencingAttributeName></EntityRelationship>`,
    ),
  );
  const tables = Object.entries(LOOKUPS).map(([table, lookups]) => [
    `Entities/${table}/Entity.xml`,
    `<Entity><Name>${table}</Name><EntityInfo><entity><attributes>${attribute(`${table}id`, 'primarykey', table)}${attribute('ctso_name', 'nvarchar', 'Name')}${Object.keys(
      lookups,
    )
      .map((column) => attribute(column, 'lookup', LABELS[column] ?? column))
      .join('')}</attributes></entity></EntityInfo></Entity>`,
  ]);
  const views = VIEWS.map(({ key, id: saved, columns, fetchXml }) => [
    `Entities/${LISTED}/SavedQueries/${saved}.xml`,
    `<savedquery><savedqueryid>${saved}</savedqueryid><querytype>0</querytype><LocalizedNames><LocalizedName description="ctso up ${key}" languagecode="1033" /></LocalizedNames><fetchxml>${fetchXml}</fetchxml><layoutxml><grid name="resultset" jump="ctso_name" select="1" icon="1" preview="1"><row name="result" id="${LISTED}id">${columns.map((name) => `<cell name="${name}" width="200" />`).join('')}</row></grid></layoutxml></savedquery>`,
  ]);
  return Object.fromEntries([
    [
      'Other/Solution.xml',
      '<ImportExportXml><SolutionManifest><UniqueName>InventedJoins</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
    ],
    ['Other/Relationships/joins.xml', `<EntityRelationships>${relationships.join('')}</EntityRelationships>`],
    ...tables,
    ...views,
  ]);
}

const choice = (dataverseType, label, options) => ({
  dataverseType,
  label,
  options: options.map(([value, text, more]) => ({ value, label: text, ...more })),
});
const STATE_COLUMNS = {
  statecode: choice('state', 'Status', [
    [0, 'Active', { defaultStatus: 1 }],
    [1, 'Inactive', { defaultStatus: 2 }],
  ]),
  statuscode: choice('status', 'Status Reason', [
    [1, 'Active', { state: 0 }],
    [2, 'Inactive', { state: 1 }],
  ]),
};
const mapping = (name, lookups) => ({
  logicalName: name,
  entitySet: `${name}s`,
  ownership: 'UserOwned',
  idColumn: `${name}id`,
  nameColumn: 'ctso_name',
  fields: {
    ctso_name: { dataverseType: 'nvarchar', label: 'Name', maxLength: 200 },
    ...STATE_COLUMNS,
    ...Object.fromEntries(
      Object.entries(lookups).map(([column, target]) => [
        column,
        { dataverseType: 'lookup', label: LABELS[column] ?? column, targets: [target] },
      ]),
    ),
  },
  relationships: Object.fromEntries(
    Object.entries(lookups).map(([column, target]) => [
      column,
      { entity: target, from: column, to: `${target}id`, many: false },
    ]),
  ),
});

const nearForm = () => ({
  entity: NEAR,
  fields: [{ name: 'ctso_name', label: 'Name', type: 'text' }],
  layout: [
    {
      name: 'general',
      columns: [
        {
          sections: [
            {
              name: 'general',
              rows: [
                [{ name: 'ctso_name' }],
                ...ON_FORM.map((view) => [
                  {
                    type: 'subgrid',
                    id: view.key.replace('-', '_'),
                    entity: LISTED,
                    relationship: CHILDREN,
                    viewId: view.id,
                    label: view.key,
                    recordsPerPage: 10,
                    fields: view.columns.map((name) => ({ name, label: name })),
                    fetchXml: view.fetchXml,
                  },
                ]),
              ],
            },
          ],
        },
      ],
    },
  ],
});

/** Adds the tables, their rows and the form. The lists show the rows of both runs, `one` and `two`. */
export function addViewJoinFamily({ initial }, { contacts }) {
  const { mappings, tables } = initial;
  for (const [name, lookups] of Object.entries(LOOKUPS)) {
    mappings[name] = mapping(name, lookups);
    tables[name] = [];
  }
  mappings[NEAR].relationships[CHILDREN] = { entity: LISTED, from: `${NEAR}id`, to: UP, many: true };
  mappings.contact.fields[METHOD] = choice('picklist', 'Preferred Method of Contact', [
    [1, 'Any'],
    [2, 'Email'],
  ]);
  const [, other] = contacts;
  tables.contact.push({ contactid: other.id, fullname: other.name, statecode: 0 });
  for (const contact of tables.contact) contact[METHOD] = 1;
  const add = (name, n, title, values) => {
    tables[name].push({ [`${name}id`]: id(n), statecode: 0, statuscode: 1, ctso_name: title, ...values });
    return { id: id(n), logical_name: name, name: title };
  };
  for (const [index, set] of ['one', 'two'].entries()) {
    const n = 100 + index * 20;
    const tops = ['own3', 'foreign3'].map((name, of) => add(TOP, n + of, `${set} ${name}`, { [PERSON]: contacts[of] }));
    const [own, foreign] = ['own4', 'foreign4'].map((name, of) =>
      add(NEAR, n + 4 + of, `${set} ${name}`, { [PERSON]: contacts[of], [UP]: tops[of] }),
    );
    const bare = add(NEAR, n + 6, `${set} bare4`, { [PERSON]: null, [UP]: null });
    for (const [of, [name, up, peer, person]] of [
      ['own5', own, foreign, contacts[0]],
      ['foreign5', foreign, null, other],
      ['loose5', null, null, null],
      ['onbare5', bare, null, null],
    ].entries())
      add(LISTED, n + 10 + of, `${set} ${name}`, { [UP]: up, [PEER]: peer, [PERSON]: person });
  }
  initial.simulator.permissionSource = 'combined';
  initial.simulator.componentSchemas.nearform = nearForm();
}
