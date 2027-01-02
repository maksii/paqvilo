// The tables and exported permissions of the recording about the rights of an `@odata.bind` in the portal Web API
// (upstream-fixture-site.mjs opens them as the families `binds-*`): a child row whose lookup names a parent row, which has
// a lookup to an upper row. The first parent and its upper row belong to the signed-in visitor, the second pair to another
// contact. Every permission has the web role of the visitor, unless the family says that it has none.
const id = (n) => `c5c5c5c5-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const isBindFamily = (family) => family?.startsWith('binds-') === true;

const [UPPER, PARENT, CHILD] = ['upper', 'parent', 'child'].map((name) => `ctso_upb${name}row`);
const LOOKUP = 'ctso_up';
const PERSON = 'ctso_person';
const ROWS = { first: id(8801), second: id(8802) };
const OLD = id(8820);
const SCOPES = { global: 756150000, contact: 756150001, parent: 756150003 };
const RIGHTS = { R: 'read', C: 'create', W: 'write', D: 'delete', A: 'append', T: 'appendto' };
const ALL = 'RCWDAT';

const on = (table, rights, more = {}) => ({ table, rights, scope: 'global', ...more });
const contact = { scope: 'contact' };
const below = (parent, more = {}) => ({ scope: 'parent', parent, related: true, ...more });
// Without a web role, as a Global permission below the permission of `parent`.
const roleless = (parent, more = {}) => ({ parent, related: true, role: false, ...more });
/** The permissions of each family; a parent permission is named by its table. */
const PHASES = {
  full: [on(CHILD, 'RCWA'), on(PARENT, 'RT')],
  'no-appendto': [on(CHILD, 'RCWA'), on(PARENT, 'R')],
  'no-append': [on(CHILD, 'RCW'), on(PARENT, 'RT')],
  'no-parent-read': [on(CHILD, 'RCWA'), on(PARENT, 'T')],
  'no-parent-permission': [on(CHILD, 'RCWA')],
  'column-unlisted': [on(CHILD, 'RCWA'), on(PARENT, 'RT')],
  reversed: [on(CHILD, 'RCWT'), on(PARENT, 'RA')],
  'child-both': [on(CHILD, 'RCWAT'), on(PARENT, 'RT')],
  'parent-both': [on(CHILD, 'RCWA'), on(PARENT, 'RAT')],
  'appendto-both': [on(CHILD, 'RCWT'), on(PARENT, 'RT')],
  'all-both': [on(CHILD, 'RCWAT'), on(PARENT, 'RAT')],
  'rev-no-parent-append': [on(CHILD, 'RCWT'), on(PARENT, 'R')],
  'rev-no-parent-read': [on(CHILD, 'RCWT'), on(PARENT, 'A')],
  'rev-no-parent-permission': [on(CHILD, 'RCWT')],
  'rev-column-unlisted': [on(CHILD, 'RCWT'), on(PARENT, 'RA')],
  'shape-a-no-parent': [on(CHILD, ALL)],
  'shape-a-append-contact': [on(CHILD, ALL), on(UPPER, 'R', contact), on(PARENT, 'A', below(UPPER))],
  'shape-a-append-global': [on(CHILD, ALL), on(UPPER, 'R'), on(PARENT, 'A', below(UPPER))],
  'shape-b-roleless': [on(PARENT, 'RWDAT'), on(CHILD, ALL, roleless(PARENT))],
  'shape-b-roleless-no-relationship': [on(PARENT, 'RWDAT'), on(CHILD, ALL, roleless(PARENT, { related: false }))],
  'shape-b-contact-parent': [on(PARENT, 'RWAT', contact), on(CHILD, ALL, roleless(PARENT))],
  'shape-b-contact-third-table': [
    on(UPPER, 'RWAT', contact),
    on(CHILD, ALL, roleless(UPPER, { related: false })),
    on(PARENT, 'A'),
  ],
  'shape-b-roleless-parent-scope': [on(PARENT, 'RWDAT'), on(CHILD, ALL, roleless(PARENT, { scope: 'parent' }))],
  'shape-b-second-with-role': [on(PARENT, 'RWDAT'), on(CHILD, ALL, roleless(PARENT)), on(CHILD, 'RCWT', below(PARENT))],
  // Not recorded: Create and no Append To with Parent scope; Write on every child row, Append To only below the visitor's own parents (webapi-bind-rights.test.mjs).
  'local-narrow-append-to': [
    on(PARENT, 'RWDAT', contact),
    on(PARENT, 'A'),
    on(CHILD, 'RCW'),
    on(CHILD, 'T', below(PARENT)),
  ],
  'local-parent-create': [on(PARENT, 'RWDAT'), on(CHILD, 'RCW', below(PARENT))],
  'local-parent-create-column-unlisted': [on(PARENT, 'RWDAT'), on(CHILD, 'RCW', below(PARENT))],
};
const phaseOf = (family) => family.slice('binds-'.length);

const text = { dataverseType: 'nvarchar', maxLength: 200 };
const table = (name, lookups) => ({
  logicalName: name,
  entitySet: `${name}s`,
  ownership: 'UserOwned',
  idColumn: `${name}id`,
  nameColumn: 'ctso_name',
  fields: {
    ctso_name: text,
    ctso_shown: text,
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

const relation = (column, child) => `${column}_${child}`;
const relationship = (column, child, parent) =>
  `<EntityRelationship Name="${relation(column, child)}"><EntityRelationshipType>OneToMany</EntityRelationshipType><ReferencingEntityName>${child}</ReferencingEntityName><ReferencedEntityName>${parent}</ReferencedEntityName><ReferencingAttributeName>${column}</ReferencingAttributeName></EntityRelationship>`;
/** The relationship file of the solution that the permissions name. */
export const BIND_RELATIONSHIPS = `<EntityRelationships>${[
  relationship(PERSON, UPPER, 'contact'),
  relationship(PERSON, PARENT, 'contact'),
  relationship(LOOKUP, PARENT, UPPER),
  relationship(LOOKUP, CHILD, PARENT),
].join('')}</EntityRelationships>`;

function exported({ table: name, rights, scope, parent, related, role = true }, n, numbers, webRole) {
  return [
    `adx_entitypermissionid: ${id(n)}`,
    `adx_entityname: ctso up bind ${n}`,
    `adx_entitylogicalname: ${name}`,
    `adx_scope: ${SCOPES[scope]}`,
    ...Object.entries(RIGHTS).map(([letter, right]) => `adx_${right}: ${rights.includes(letter)}`),
    ...(scope === 'contact' ? [`adx_contactrelationship: ${relation(PERSON, name)}`] : []),
    ...(parent ? [`adx_parententitypermission: ${id(numbers.get(parent))}`] : []),
    ...(related ? [`adx_parentrelationship: ${relation(LOOKUP, name)}`] : []),
    ...(role ? ['adx_entitypermission_webrole:', `- ${webRole}`] : []),
    '',
  ].join('\n');
}
/** The exported permissions of a family, by file name; `webRole` is the id of the visitor's web role. */
export function bindFamilyFiles(family, webRole) {
  if (!isBindFamily(family)) return {};
  const phase = PHASES[phaseOf(family)];
  const numbers = new Map(phase.map(({ table: name }, index) => [name, 8840 + index]));
  for (const [index, { table: name }] of [...phase.entries()].reverse()) numbers.set(name, 8840 + index);
  return Object.fromEntries(
    phase.map((permission, index) => [
      `bind-${index}.tablepermission.yml`,
      exported(permission, 8840 + index, numbers, webRole),
    ]),
  );
}

/** The Web API settings of a family; two recorded phases do not list the lookup. */
export function bindFamilySettings(family) {
  if (!isBindFamily(family)) return {};
  const lookup = phaseOf(family).endsWith('column-unlisted') ? '' : `,${LOOKUP},_${LOOKUP}_value`;
  return {
    'Webapi/error/innererror': 'true',
    [`Webapi/${CHILD}/enabled`]: 'true',
    [`Webapi/${CHILD}/fields`]: `${CHILD}id,ctso_name,ctso_shown${lookup}`,
    [`Webapi/${PARENT}/enabled`]: 'true',
    [`Webapi/${PARENT}/fields`]: `${PARENT}id,ctso_name`,
  };
}

/** Adds the tables and their rows; the site reads the exported permissions beside those of the state. */
export function addBindFamily({ initial }, contacts) {
  const { mappings, tables } = initial;
  Object.assign(mappings, {
    [UPPER]: table(UPPER, { [PERSON]: 'contact' }),
    [PARENT]: table(PARENT, { [PERSON]: 'contact', [LOOKUP]: UPPER }),
    [CHILD]: table(CHILD, { [LOOKUP]: PARENT }),
  });
  const uppers = { first: id(8811), second: id(8812) };
  const row = (name, rowId, title, more) => ({ [`${name}id`]: rowId, statecode: 0, ctso_name: title, ...more });
  const to = (target, rowId, name) => ({ id: rowId, logical_name: target, name });
  const [own, foreign] = contacts;
  Object.assign(tables, {
    [UPPER]: [
      row(UPPER, uppers.first, 'own3', { [PERSON]: own }),
      row(UPPER, uppers.second, 'foreign3', { [PERSON]: foreign }),
    ],
    [PARENT]: [
      row(PARENT, ROWS.first, 'own4', { [PERSON]: own, [LOOKUP]: to(UPPER, uppers.first, 'own3') }),
      row(PARENT, ROWS.second, 'foreign4', { [PERSON]: foreign, [LOOKUP]: to(UPPER, uppers.second, 'foreign3') }),
      row(PARENT, id(8803), 'bare4', { [PERSON]: null, [LOOKUP]: null }),
    ],
    [CHILD]: [
      row(CHILD, id(8821), 'own5', { [LOOKUP]: to(PARENT, ROWS.first, 'own4') }),
      row(CHILD, id(8822), 'foreign5', { [LOOKUP]: to(PARENT, ROWS.second, 'foreign4') }),
      row(CHILD, id(8823), 'loose5', { [LOOKUP]: null }),
      row(CHILD, id(8824), 'onbare5', { [LOOKUP]: to(PARENT, id(8803), 'bare4') }),
    ],
  });
  tables.contact.push({ contactid: foreign.id, fullname: foreign.name, statecode: 0 });
  initial.simulator.permissionSource = 'combined';
}

const isMade = (name) => name.startsWith('bind ');
/**
 * Sends one request of the recording and reads the rows afterwards as an administrator does: the rows with the name of
 * the create, and the row that an update addresses, which stands there with `ctso_shown` = `before` and an empty lookup. A
 * read answers its status, and with `names` the names of the rows that the requests do not make.
 */
export async function sendBind(site, { method, path: target, body, names }) {
  const administrator = async (verb, address, sent) => {
    const { status, text: answer, body: read } = await site.organization(verb, address, { body: sent });
    if (status >= 400) throw new Error(`${verb} ${address} answered HTTP ${status}: ${answer}`);
    return read;
  };
  const rows = async () =>
    (await administrator('GET', `${CHILD}s?$select=ctso_name,ctso_shown,_${LOOKUP}_value`)).value.filter((row) =>
      isMade(row.ctso_name),
    );
  for (const row of await rows()) await administrator('DELETE', `${CHILD}s(${row[`${CHILD}id`]})`);
  await administrator('POST', `${CHILD}s`, { [`${CHILD}id`]: OLD, ctso_name: 'bind old', ctso_shown: 'before' });
  const sent = await site.portal(method, target, body);
  const error = sent.body?.error ?? null;
  if (method === 'GET') {
    const found = names && sent.body?.value?.map((row) => row.ctso_name).filter((name) => !isMade(name));
    return { status: sent.status, ...(names ? { names: found ?? null } : {}) };
  }
  const project = (row) => {
    const parent = row[`_${LOOKUP}_value`];
    return {
      shown: row.ctso_shown ?? null,
      parent: Object.keys(ROWS).find((name) => ROWS[name] === parent) ?? parent ?? null,
    };
  };
  const after = await rows();
  const existing = after.find((row) => row[`${CHILD}id`] === OLD);
  return {
    status: sent.status,
    error,
    created: after.filter((row) => row !== existing).map(project),
    existing: existing ? project(existing) : null,
  };
}
