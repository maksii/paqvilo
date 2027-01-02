// The tables of the recording about the order in which the portal Web API refuses a `$ref` and an `@odata.bind`
// (upstream-fixture-site.mjs opens it as the family `refusals`): a notice that points to a topic, is linked with topics
// through a many-to-many relationship and has child rows. The signed-in visitor holds every right on the three tables; the
// column list of the notices is the `settings` of a case.
const upq = (name) => `ctso_upq${name}`;
const key = (name) => `${upq(name)}id`;
const id = (n) => `c5c5c5c5-0000-4000-8000-${String(n).padStart(12, '0')}`;
const NOTICE = id(8702),
  TOPIC = { K1: id(8703), K2: id(8704) },
  CHILD = id(8705),
  // No row has this id.
  MISSING = id(8799);
const LINK = upq('topic_notice');
const CHILDREN = `${key('notice')}_${upq('notice')}_${upq('child')}`;

const text = { dataverseType: 'nvarchar', maxLength: 200 };
const lookup = (target) => ({ dataverseType: 'lookup', targets: [upq(target)] });
const single = (target) => ({ entity: upq(target), from: key(target), to: key(target), many: false });
const table = (name, fields, relationships) => ({
  logicalName: upq(name),
  entitySet: `${upq(name)}s`,
  ownership: 'UserOwned',
  idColumn: key(name),
  nameColumn: 'ctso_name',
  fields: { ctso_name: text, ...fields },
  relationships,
});
// As a Solution declares it: the rights on the two tables decide, not one on the table between them.
const between = (near, far) => ({
  type: 'many-to-many',
  schemaName: LINK,
  entity: upq(far),
  from: key(near),
  to: key(far),
  many: true,
  intersect: { entity: LINK, from: key(near), to: key(far) },
});

/** The Web API settings of the topics and children, whose lists name every column. */
export const REFUSAL_SETTINGS = Object.fromEntries(
  Object.entries({
    notice: [],
    topic: [key('topic'), 'ctso_name'],
    child: [key('child'), 'ctso_name', key('notice'), `_${key('notice')}_value`],
  }).flatMap(([name, fields]) => [
    [`Webapi/${upq(name)}/enabled`, 'true'],
    [`Webapi/${upq(name)}/fields`, fields.join(',')],
  ]),
);

/** Adds the tables, their rows and the permissions of the web role `own`. */
export function addRefusalFamily({ initial }, { own }) {
  Object.assign(initial.mappings, {
    [upq('notice')]: table(
      'notice',
      { [key('topic')]: lookup('topic') },
      {
        [key('topic')]: single('topic'),
        [LINK]: between('notice', 'topic'),
        [CHILDREN]: { entity: upq('child'), from: key('notice'), to: key('notice'), many: true },
      },
    ),
    [upq('topic')]: table('topic', {}, { [LINK]: between('topic', 'notice') }),
    [upq('child')]: table('child', { [key('notice')]: lookup('notice') }, { [key('notice')]: single('notice') }),
    [LINK]: {
      logicalName: LINK,
      entitySet: `${LINK}set`,
      idColumn: `${LINK}id`,
      intersect: true,
      fields: Object.fromEntries(
        [key('notice'), key('topic')].map((column) => [column, { dataverseType: 'uniqueidentifier' }]),
      ),
    },
  });
  const row = (name, rowId, title, more = {}) => ({
    [key(name)]: rowId,
    statecode: 0,
    ctso_name: title,
    ...more,
  });
  Object.assign(initial.tables, {
    [upq('notice')]: [
      row('notice', NOTICE, 'N1', { [key('topic')]: { id: TOPIC.K2, logical_name: upq('topic'), name: 'K2' } }),
    ],
    [upq('topic')]: Object.entries(TOPIC).map(([name, rowId]) => row('topic', rowId, name)),
    [upq('child')]: [row('child', CHILD, 'P1')],
    [LINK]: [{ [`${LINK}id`]: id(8710), [key('notice')]: NOTICE, [key('topic')]: TOPIC.K2 }],
  });
  for (const [index, name] of ['notice', 'topic', 'child'].entries())
    initial.permissions.push({
      id: id(8720 + index),
      entity: upq(name),
      roles: [own],
      operations: ['read', 'create', 'update', 'delete', 'append', 'appendTo'],
      scope: 'global',
    });
}

/** What the recording read after each request: the notice's topic and links by name, the child's notice, the missing row. */
export async function refusalState(organization) {
  const read = (target) => organization('GET', target);
  const notice = `${upq('notice')}s(${NOTICE})`;
  const lookupOf = async (target, column) =>
    (await read(`${target}?$select=_${column}_value`)).body[`_${column}_value`];
  const topic = await lookupOf(notice, key('topic'));
  const linked = (await read(`${notice}/${LINK}?$select=ctso_name`)).body.value.map((row) => row.ctso_name).sort();
  const parent = await lookupOf(`${upq('child')}s(${CHILD})`, key('notice'));
  return {
    lookup: Object.keys(TOPIC).find((name) => TOPIC[name] === topic) ?? topic,
    linked,
    child: parent && (parent === NOTICE ? 'N1' : parent),
    missingRow: (await read(`${upq('notice')}s(${MISSING})?$select=ctso_name`)).status,
  };
}

/** Puts the rows back to the state every request of the recording found: topic K2, linked with K2 only, no child. */
export async function resetRefusals(organization, origin) {
  const notice = `${upq('notice')}s(${NOTICE})`;
  const send = async (method, target, body) => {
    const { status, text: answer } = await organization(method, target, { body });
    if (status >= 400) throw new Error(`${method} ${target} answered HTTP ${status}: ${answer}`);
  };
  const now = await refusalState(organization);
  if (now.lookup !== 'K2')
    await send('PATCH', notice, { [`${key('topic')}@odata.bind`]: `/${upq('topic')}s(${TOPIC.K2})` });
  if (!now.linked.includes('K2'))
    await send('POST', `${notice}/${LINK}/$ref`, {
      '@odata.id': `${origin}/api/data/v9.2/${upq('topic')}s(${TOPIC.K2})`,
    });
  if (now.linked.includes('K1')) await send('DELETE', `${notice}/${LINK}(${TOPIC.K1})/$ref`);
  if (now.child) await send('DELETE', `${upq('child')}s(${CHILD})/${key('notice')}/$ref`);
}
