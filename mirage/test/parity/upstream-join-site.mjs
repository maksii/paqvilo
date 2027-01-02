// The tables and permissions of the recording about deeper joins (upstream-fixture-site.mjs opens them as the families
// `joins-*`): areas, notices and what they lead to by lookups, child rows and many-to-many relationships, one of them from
// notices to notices, and notes on two notices. A family names the phase of the recording, and so the permissions that every
// visitor holds; a table that a phase does not name has none:
//   deep      Global on areas and notices
//   itemnear  Global on areas and topics
//   dcontact  Contact on tags, daccount Account on tags
//   eother    Global on areas, notices and parents, Parent on children below parents and on notes below another table
//   enotes    Global on areas and notices, Parent on notes below notices
//   nearcontact, nearaccount, nearparent
//             Global on areas, and on the first joined table Contact (notices), Account (tags) or Parent (notices below
//             parents, which are Global)
//   nearself  Global on notices and accounts, Self on contacts; the signed-in contact could also read all contacts
const id = (n) => `c5c5c5c5-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const isJoinFamily = (family) => family?.startsWith('joins-') === true;

const upq = (name) => `ctso_upq${name}`;
const key = (name) => `${upq(name)}id`;
const PEOPLE = { ctso_visitor: 'contact', ctso_person: 'contact', ctso_account: 'account' };
/** The lookups of each table: a column that is no person's names a table of the fixture. */
const LOOKUPS = {
  topic: { ctso_person: 'contact' },
  tag: { ctso_visitor: 'contact', ctso_account: 'account', [key('topic')]: 'topic' },
  extra: { [key('topic')]: 'topic' },
  step: { [key('topic')]: 'topic' },
  parent: { [key('step')]: 'step', [key('notice')]: 'notice' },
  notice: {
    ctso_visitor: 'contact',
    [key('topic')]: 'topic',
    [key('parent')]: 'parent',
    [key('tag')]: 'tag',
    [key('twin')]: 'notice',
  },
  child: { [key('notice')]: 'notice', [key('topic')]: 'topic', [key('parent')]: 'parent' },
  area: {
    [key('notice')]: 'notice',
    [key('tag')]: 'tag',
    [key('topic')]: 'topic',
    [key('parent')]: 'parent',
    [key('child')]: 'child',
  },
  level8: {},
};
/** [number of the first row, letter, the rows by what their columns name: a letter and a number, or a person] */
const ROWS = {
  topic: [8602, 'K', [{ ctso_person: 0 }, { ctso_person: 1 }, {}]],
  tag: [
    8605,
    'T',
    [
      { ctso_visitor: 0, ctso_account: 0, [key('topic')]: 1 },
      { ctso_visitor: 1, ctso_account: 1, [key('topic')]: 2 },
      {},
    ],
  ],
  extra: [8608, 'X', [1, 2, 1].map((n) => ({ [key('topic')]: n }))],
  step: [8611, 'S', [1, 2].map((n) => ({ [key('topic')]: n }))],
  // The third and fourth parent name a notice, on a second path between the two tables.
  parent: [8613, 'O', [{ [key('step')]: 1 }, { [key('step')]: 2 }, { [key('notice')]: 1 }, { [key('notice')]: 2 }]],
  notice: [
    8617,
    'N',
    [
      { [key('topic')]: 1, [key('parent')]: 1, [key('tag')]: 1, ctso_visitor: 0 },
      { [key('topic')]: 2, [key('parent')]: 2, [key('tag')]: 2, ctso_visitor: 1, [key('twin')]: 1 },
      {},
    ],
  ],
  child: [
    8620,
    'P',
    [
      { [key('notice')]: 1, [key('topic')]: 1, [key('parent')]: 3 },
      { [key('notice')]: 1, [key('topic')]: 2 },
      { [key('notice')]: 2, [key('parent')]: 1 },
      { [key('parent')]: 4 },
    ],
  ],
  area: [
    8624,
    'A',
    [
      { [key('notice')]: 1, [key('tag')]: 1, [key('topic')]: 1, [key('parent')]: 1 },
      { [key('notice')]: 2, [key('tag')]: 2, [key('topic')]: 2, [key('parent')]: 2 },
      { [key('notice')]: 3 },
      {},
    ],
  ],
  level8: [8628, 'L', []],
};
/** The many-to-many relationships: [intersect table, table and column of each side, the pairs]. */
const PAIRS = [
  [
    upq('topic_notice'),
    ['notice', key('notice')],
    ['topic', key('topic')],
    [
      [1, 1],
      [1, 2],
      [2, 2],
    ],
  ],
  [
    upq('topic_child'),
    ['topic', key('topic')],
    ['child', key('child')],
    [
      [1, 1],
      [1, 3],
      [2, 2],
    ],
  ],
  [
    upq('notice_twin'),
    ['notice', `${key('notice')}one`],
    ['notice', `${key('notice')}two`],
    [
      [1, 2],
      [2, 3],
    ],
  ],
];
const NOTED = ['notice', 'level8'];

const text = { dataverseType: 'nvarchar', maxLength: 200 };
const lookup = (...targets) => ({ dataverseType: 'lookup', targets });
const mapping = (name) => ({
  logicalName: upq(name),
  entitySet: `${upq(name)}s`,
  ownership: 'UserOwned',
  idColumn: key(name),
  nameColumn: 'ctso_name',
  fields: { ctso_name: text },
  relationships: {},
});
const targetOf = (column, target) => (PEOPLE[column] ? target : upq(target));

function addMappings(mappings) {
  for (const [name, lookups] of Object.entries(LOOKUPS)) {
    const table = mapping(name);
    for (const [column, target] of Object.entries(lookups)) {
      const entity = targetOf(column, target);
      table.fields[column] = lookup(entity);
      table.relationships[column] = { entity, from: column, to: `${entity}id`, many: false };
    }
    mappings[upq(name)] = table;
  }
  for (const [name, near, far] of PAIRS) {
    mappings[name] = {
      logicalName: name,
      entitySet: `${name}set`,
      idColumn: `${name}id`,
      intersect: true,
      fields: Object.fromEntries([near, far].map(([, column]) => [column, { dataverseType: 'uniqueidentifier' }])),
    };
    mappings[upq(near[0])].relationships[name] = {
      entity: upq(far[0]),
      from: key(near[0]),
      to: key(far[0]),
      many: true,
      intersect: { entity: name, from: near[1], to: far[1] },
    };
  }
  mappings.annotation = {
    logicalName: 'annotation',
    entitySet: 'annotations',
    idColumn: 'annotationid',
    nameColumn: 'subject',
    fields: { subject: text, objectid: lookup(...NOTED.map(upq)) },
    relationships: Object.fromEntries(
      NOTED.map((name) => [
        `objectid_${upq(name)}`,
        { entity: upq(name), from: 'objectid', to: key(name), many: false },
      ]),
    ),
  };
}

function addCompanies(contact) {
  contact.fields.parentcustomerid = { dataverseType: 'customer', targets: ['account', 'contact'] };
  contact.relationships = {
    ...contact.relationships,
    parentcustomerid_account: { entity: 'account', from: 'parentcustomerid', to: 'accountid', many: false },
  };
}

function addRows(tables, contacts, accounts) {
  const to = (column, target, n) => {
    if (PEOPLE[column]) return { contact: contacts, account: accounts }[target][n];
    const [first, letter] = ROWS[target];
    return { id: id(first + n - 1), logical_name: upq(target), name: `${letter}${n}` };
  };
  for (const [name, [first, letter, rows]] of Object.entries(ROWS))
    tables[upq(name)] = rows.map((columns, index) => ({
      [key(name)]: id(first + index),
      statecode: 0,
      ctso_name: `${letter}${index + 1}`,
      ...Object.fromEntries(
        Object.entries(columns).map(([column, n]) => [column, to(column, LOOKUPS[name][column], n)]),
      ),
    }));
  for (const [at, [name, near, far, pairs]] of PAIRS.entries())
    tables[name] = pairs.map(([one, two], index) => ({
      [`${name}id`]: id(8640 + at * 10 + index),
      [near[1]]: id(ROWS[near[0]][0] + one - 1),
      [far[1]]: id(ROWS[far[0]][0] + two - 1),
    }));
  tables.annotation = [1, 2].map((n) => ({
    annotationid: id(8670 + n),
    subject: `note N${n}`,
    objectid: to('objectid', 'notice', n),
  }));
  const [visitor, other] = contacts;
  tables.contact.find(({ contactid }) => contactid === visitor.id).parentcustomerid = accounts[0];
  tables.contact.push({ contactid: other.id, fullname: other.name, statecode: 0, parentcustomerid: accounts[1] });
  tables.account.push(...accounts.map(({ id: accountid, name }) => ({ accountid, name, statecode: 0 })));
}

/** What every visitor may read in each phase. */
const GLOBAL = { scope: 'global' };
const below = (parent, column) => ({
  scope: 'parent',
  parentPermissionId: id(8690 + Object.keys(ROWS).indexOf(parent)),
  relationship: { entity: upq(parent), from: column, to: key(parent) },
});
const PHASES = {
  deep: { area: GLOBAL, notice: GLOBAL },
  itemnear: { area: GLOBAL, topic: GLOBAL },
  dcontact: { tag: { scope: 'contact', field: 'ctso_visitor' } },
  daccount: { tag: { scope: 'account', field: 'ctso_account' } },
  eother: {
    area: GLOBAL,
    notice: GLOBAL,
    parent: GLOBAL,
    child: below('parent', key('parent')),
    level8: GLOBAL,
    annotation: below('level8', 'objectid'),
  },
  enotes: { area: GLOBAL, notice: GLOBAL, annotation: below('notice', 'objectid') },
  nearcontact: { area: GLOBAL, notice: { scope: 'contact', field: 'ctso_visitor' } },
  nearaccount: { area: GLOBAL, tag: { scope: 'account', field: 'ctso_account' } },
  nearparent: { area: GLOBAL, parent: GLOBAL, notice: below('parent', key('parent')) },
  nearself: { notice: GLOBAL, contact: { scope: 'self' }, account: GLOBAL },
};
/** The tables that are not the recording's own. */
const STANDARD = ['annotation', 'contact', 'account'];

const web = (name, fields) => ({ [`Webapi/${name}/enabled`]: 'true', [`Webapi/${name}/fields`]: fields.join(',') });
/** The Web API settings of the tables: every table is enabled, with the columns that the joins compare. */
export const JOIN_SETTINGS = Object.assign(
  web('annotation', ['annotationid', 'subject', 'objectid']),
  web('contact', ['contactid', 'fullname', 'parentcustomerid', '_parentcustomerid_value']),
  web('account', ['accountid', 'name']),
  ...Object.entries(LOOKUPS).map(([name, lookups]) =>
    web(upq(name), [key(name), 'ctso_name', ...Object.keys(lookups).flatMap((column) => [column, `_${column}_value`])]),
  ),
  ...PAIRS.map(([name, [, near], [, far]]) => web(name, [`${name}id`, near, far])),
);

/** Adds the tables and permissions of a family: `everyone` are the web roles of all visitors, `own` that of the signed-in one. */
export function addJoinFamily({ initial }, family, { everyone, own, contacts, accounts }) {
  addMappings(initial.mappings);
  addCompanies(initial.mappings.contact);
  addRows(initial.tables, contacts, accounts);
  const grant = (n, entity, roles, extra) => ({ id: id(n), entity, roles, operations: ['read'], ...extra });
  const tables = [...Object.keys(ROWS), ...STANDARD];
  const phase = PHASES[family.slice('joins-'.length)];
  initial.permissions.push(
    // The signed-in contact could always read all notes and all contacts, through another web role.
    grant(8689, 'annotation', [own], GLOBAL),
    ...(phase.contact ? [grant(8688, 'contact', [own], GLOBAL)] : []),
    ...Object.entries(phase).map(([name, extra]) =>
      grant(8690 + tables.indexOf(name), STANDARD.includes(name) ? name : upq(name), everyone, extra),
    ),
  );
}
