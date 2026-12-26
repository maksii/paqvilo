// @test-kind observation: online-behaviour-parity list-bk-enhancedread and list-bl-enhancedscope (2026-12-26, a site with enhanced authorization, each state in two runs that agree, writes read back in Dataverse): rows below a parent permission without Read, lists of notes, the read that Dataverse asks after a write, and rows of another contact
// Tables and people are invented: a request (Contact, Account or Global scope) with lines, below them steps, and notes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const G = (n) => '77777777-7777-4777-8777-' + String(n).padStart(12, '0');
const [ME, OTHER, ACCOUNT, OWN, FOREIGN, SPARE] = [4, 5, 6, 10, 11, 12].map(G);
const [LINE, FOREIGN_LINE, LOOSE_LINE, STEP, NOTE, FOREIGN_NOTE] = [20, 21, 22, 30, 40, 41].map(G);
const ALL = { read: true, create: true, write: true, delete: true, append: true, appendto: true };
const NO_READ = { ...ALL, read: false };
const only = (...rights) => Object.fromEntries(Object.keys(ALL).map((right) => [right, rights.includes(right)]));
const SCOPES = { global: 756150000, contact: 756150001, account: 756150002, parent: 756150003 };
const col = (name, type) => `<attribute PhysicalName="${name}"><Name>${name}</Name><Type>${type}</Type></attribute>`;
const link = (table, id) => ({ id, logical_name: table });

/** One portal; `rights` replaces the rights of a permission, `scope` is that of the request's. `anonymous`: nobody signs in.
 * `everyNote`: a second permission, Global, on notes. `more.activities`: a task below a request and a custom activity;
 * `more.ownLookup`: the contact names its request, instead of the other way round. */
async function start(
  t,
  { enhanced = 3, scope = 'contact', rights = {}, anonymous = false, everyNote = false, more = {} } = {},
) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-mapped-reads-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const portal = path.join(root, 'portal'),
    solution = path.join(root, 'solution');
  await fs.mkdir(portal, { recursive: true });
  await fs.mkdir(path.join(solution, 'Other'), { recursive: true });
  const write = (file, value) =>
    fs.writeFile(path.join(portal, file), typeof value === 'string' ? value : JSON.stringify(value));
  await write('website.yml', `adx_name: Invented\nadx_websiteid: ${G(90)}\nadx_enhancedauthorization: ${enhanced}\n`);
  await write('webrole.yml', [{ adx_webroleid: G(1), adx_name: 'Member', adx_anonymoususersrole: anonymous }]);
  const permission = (n, table, name, level, extra = {}) => ({
    adx_entitypermissionid: G(n),
    adx_entityname: name,
    adx_entitylogicalname: table,
    adx_scope: SCOPES[level],
    adx_entitypermission_webrole: [G(1)],
    ...Object.fromEntries(Object.entries(rights[name] ?? ALL).map(([right, on]) => ['adx_' + right, on])),
    ...extra,
  });
  const below = (n, relationship) => ({ adx_parententitypermission: G(n), adx_parentrelationship: relationship });
  await write('tablepermission.yml', [
    permission(50, 'x_request', 'request', scope, {
      ...(scope === 'contact' && { adx_contactrelationship: more.ownLookup ? 'x_main_request' : 'x_contact_request' }),
      ...(scope === 'account' && { adx_accountrelationship: 'x_account_request' }),
    }),
    permission(51, 'x_line', 'line', 'parent', below(50, 'x_request_line')),
    permission(52, 'x_step', 'step', 'parent', below(51, 'x_line_step')),
    permission(53, 'annotation', 'note', 'parent', below(50, 'x_request_Annotations')),
    ...(everyNote ? [permission(54, 'annotation', 'every note', 'global')] : []),
    ...(more.activities
      ? [
          permission(55, 'task', 'task', 'parent', below(50, 'x_request_Tasks')),
          permission(56, 'x_call', 'call', 'global'),
        ]
      : []),
  ]);
  await write('home.webpage.yml', {
    adx_webpageid: G(80),
    adx_name: 'Home',
    adx_partialurl: '/',
    adx_isroot: true,
    adx_pagetemplateid: G(82),
  });
  await write('home.pagetemplate.yml', {
    adx_pagetemplateid: G(82),
    adx_webtemplateid: G(81),
    adx_usewebsiteheaderandfooter: false,
  });
  await write('home.webtemplate.yml', { adx_webtemplateid: G(81), adx_name: 'Home' });
  await write(
    'home.webtemplate.source.html',
    Object.entries({ x_request: 'x_name', x_line: 'x_name', annotation: 'subject' })
      .map(
        ([table, column]) =>
          `{% fetchxml q %}<fetch><entity name="${table}"><attribute name="${column}"/><order attribute="${column}"/></entity></fetch>{% endfetchxml %}[${table}: {% for row in q.results.entities %}{{ row.${column} }},{% endfor %} {{ q.results.total_record_count }}]`,
      )
      .join(''),
  );
  const fields = {
    x_request: 'x_requestid,x_name,x_visitor,x_firm,x_request_line',
    x_line: 'x_lineid,x_name,x_request',
    x_step: 'x_stepid,x_name,x_line',
    annotation: 'annotationid,subject,notetext,objectid,objectid_x_request',
    ...(more.activities && { task: 'activityid,subject', x_call: 'activityid,subject,x_name' }),
  };
  await write(
    'sitesetting.yml',
    [
      ['error/innererror', 'true'],
      ...Object.entries(fields).flatMap(([table, columns]) => [
        [table + '/enabled', 'true'],
        [table + '/fields', columns],
      ]),
    ].map(([name, value]) => ({ adx_name: 'Webapi/' + name, adx_value: value })),
  );
  for (const [table, lookups] of [
    ['x_request', ['x_visitor', 'x_firm']],
    ['x_line', ['x_request']],
    ['x_step', ['x_line']],
    ...(more.activities ? [['x_call', ['regardingobjectid']]] : []),
    ...(more.ownLookup ? [['contact', ['x_main']]] : []),
  ]) {
    const activity = table === 'x_call';
    await fs.mkdir(path.join(solution, 'Entities', table), { recursive: true });
    await fs.writeFile(
      path.join(solution, 'Entities', table, 'Entity.xml'),
      `<Entity><Name>${table}</Name><EntityInfo><entity Name="${table}"><EntitySetName>${table}s</EntitySetName><HasNotes>${table === 'x_request' ? 1 : 0}</HasNotes><OwnershipTypeMask>UserOwned</OwnershipTypeMask><IsActivity>${activity ? 1 : 0}</IsActivity><attributes>${col(activity ? 'activityid' : table + 'id', 'primarykey')}${col('x_name', 'nvarchar')}${lookups.map((name) => col(name, 'lookup')).join('')}</attributes></entity></EntityInfo></Entity>`,
    );
  }
  const one = (name, from, to, column) =>
    `<EntityRelationship Name="${name}"><EntityRelationshipType>OneToMany</EntityRelationshipType><ReferencingEntityName>${from}</ReferencingEntityName><ReferencedEntityName>${to}</ReferencedEntityName><ReferencingAttributeName>${column}</ReferencingAttributeName></EntityRelationship>`;
  await fs.writeFile(
    path.join(solution, 'Other/Relationships.xml'),
    `<EntityRelationships>${one('x_contact_request', 'x_request', 'contact', 'x_visitor')}${one('x_account_request', 'x_request', 'account', 'x_firm')}${one('x_request_line', 'x_line', 'x_request', 'x_request')}${one('x_line_step', 'x_step', 'x_line', 'x_line')}${one('x_request_Annotations', 'annotation', 'x_request', 'objectid')}${more.activities ? one('x_request_Tasks', 'task', 'x_request', 'regardingobjectid') : ''}${more.ownLookup ? one('x_main_request', 'contact', 'x_request', 'x_main') : ''}</EntityRelationships>`,
  );
  const sim = await createSimulator({
    sourceDir: portal,
    solutionRoots: [solution],
    solutionOrder: 'explicit',
    watch: false,
    port: 0,
    observed: null,
  });
  ownedFixture(t).add(() => sim.close());
  const { store } = sim;
  await store.transact(() => {
    const T = store.state.tables;
    const firm = link('account', ACCOUNT);
    T.account = [{ accountid: ACCOUNT, name: 'Contoso', statecode: 0 }];
    T.contact = [
      { contactid: ME, fullname: 'Member', parentcustomerid: firm, statecode: 0 },
      { contactid: OTHER, fullname: 'Other', statecode: 0 },
    ];
    const mine = { x_visitor: link('contact', ME), x_firm: firm };
    T.x_request = [
      { x_requestid: OWN, x_name: 'own', ...mine },
      { x_requestid: SPARE, x_name: 'spare', ...mine },
      { x_requestid: FOREIGN, x_name: 'foreign', x_visitor: link('contact', OTHER) },
    ];
    T.x_line = [
      { x_lineid: LINE, x_name: 'own line', x_request: link('x_request', OWN) },
      { x_lineid: FOREIGN_LINE, x_name: 'foreign line', x_request: link('x_request', FOREIGN) },
      { x_lineid: LOOSE_LINE, x_name: 'loose line' },
    ];
    T.x_step = [{ x_stepid: STEP, x_name: 'step', x_line: link('x_line', LINE) }];
    T.annotation = [
      { annotationid: NOTE, subject: 'own note', objectid: link('x_request', OWN) },
      { annotationid: FOREIGN_NOTE, subject: 'foreign note', objectid: link('x_request', FOREIGN) },
    ];
    if (more.ownLookup) T.contact[0].x_main = link('x_request', OWN);
    if (more.activities) {
      T.task = [
        { activityid: G(71), subject: 'own task', regardingobjectid: link('x_request', OWN) },
        { activityid: G(72), subject: 'foreign task', regardingobjectid: link('x_request', FOREIGN) },
      ];
      T.x_call = [{ activityid: G(73), subject: 'call' }];
    }
  });
  const cookie = anonymous ? '' : sim.signIn(ME, { roles: ['Member'] }).cookieHeader;
  /** 'ok' for a write, the names for a read, else the code; for a refusal by Dataverse also what its inner error names. */
  const call = async (method, route, body) => {
    const response = await fetch(`${sim.url}/_api/${route}`, {
      method,
      headers: {
        cookie,
        __RequestVerificationToken: sim.csrf,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (response.status === 204) return 'ok';
    const answer = await response.json();
    const name = (row) => row.x_name ?? row.subject;
    if (response.status === 200) return answer.value ? answer.value.map(name).join() : name(answer);
    assert.equal(response.status, 403, JSON.stringify(answer));
    const { code, message, innererror } = answer.error;
    if (code !== '9004010D') return code;
    assert.equal(message, 'Common Data Service error occurred.');
    const privilege = /is missing (prv\w+) .* for entity '\w+'/.exec(innererror.message);
    // The owner of a new row is asked with a text of its own.
    const owner = innererror.message.startsWith('Read Privilege Check For Owner failed with exception: ');
    assert.equal(
      owner,
      method === 'POST' && !route.endsWith('$ref') && /prvread/i.test(privilege?.[1]),
      innererror.message,
    );
    assert.equal(innererror.code, privilege ? '0x80040220' : '0x80048306');
    return `9004010D ${privilege?.[1] ?? /does not have (\w+) right/.exec(innererror.message)[1]}`;
  };
  const find = (table, id) => store.tableRows(table).find((row) => row[store.resolveMapping(table).idColumn] === id);
  const parentOf = (table, id) => {
    const row = find(table, id);
    const value = row.x_request ?? row.x_line ?? row.objectid;
    return value?.id ?? value ?? null;
  };
  const reference = (set, id) => ({ '@odata.id': `${sim.url}/_api/${set}(${id})` });
  const fetchXml = (table, set, name) =>
    call(
      'GET',
      `${set}?fetchXml=${encodeURIComponent(`<fetch><entity name="${table}"><attribute name="${name}"/></entity></fetch>`)}`,
    );
  /** What a Liquid page lists of each table: `[table: names, total_record_count]`. */
  const page = async () =>
    (await (await fetch(sim.url, { headers: { cookie } })).text()).match(/\[x_request:.*\]/)?.[0];
  return { sim, store, call, find, parentOf, reference, fetchXml, page };
}
const bind = (id) => ({ 'x_request@odata.bind': `/x_requests(${id})` });
const noteBind = (id) => ({ 'objectid_x_request@odata.bind': `/x_requests(${id})` });

for (const scope of ['contact', 'account', 'global'])
  for (const rights of [ALL, NO_READ])
    test(`below a ${scope} permission ${rights.read ? 'with' : 'without'} Read the visitor uses the lines and notes`, async (t) => {
      const site = await start(t, { scope, rights: { request: rights } });
      const { call } = site;
      const requests = scope === 'global' ? 'own,foreign,spare' : 'own,spare';
      assert.equal(await call('GET', 'x_requests?$select=x_name'), rights.read ? requests : '90040120');
      assert.equal(await call('GET', `x_requests(${OWN})?$select=x_name`), rights.read ? 'own' : '90040120');
      const lines = scope === 'global' ? 'own line,foreign line' : 'own line';
      assert.equal(await call('GET', 'x_lines?$select=x_name'), lines);
      assert.equal(await site.fetchXml('x_line', 'x_lines', 'x_name'), lines);
      assert.equal(await call('GET', `x_lines(${LINE})?$select=x_name`), 'own line');
      assert.equal(await call('GET', `annotations(${NOTE})?$select=subject`), 'own note');
      // Only the list of notes asks for Read on the parent table, and not below a Global permission.
      const allNotes = scope === 'global' ? 'own note,foreign note' : 'own note';
      const notes = rights.read || scope === 'global' ? allNotes : '9004010D prvReadx_request';
      assert.equal(await call('GET', 'annotations?$select=subject'), notes);
      assert.equal(await site.fetchXml('annotation', 'annotations', 'subject'), notes);

      assert.equal(await call('PATCH', `x_lines(${LINE})`, { x_name: 'changed' }), 'ok');
      assert.equal(site.find('x_line', LINE).x_name, 'changed');
      assert.equal(await call('POST', 'x_lines', { x_name: 'new', ...bind(OWN) }), 'ok');
      assert.equal(await call('POST', 'annotations', { subject: 'new', ...noteBind(OWN) }), 'ok');
      assert.equal(await call('PATCH', `x_lines(${LINE})`, bind(SPARE)), 'ok');
      assert.equal(site.parentOf('x_line', LINE), SPARE);
      assert.equal(await call('PUT', `x_lines(${LINE})/x_request/$ref`, site.reference('x_requests', OWN)), 'ok');
      assert.equal(site.parentOf('x_line', LINE), OWN);
      assert.equal(
        await call('POST', `x_requests(${SPARE})/x_request_line/$ref`, site.reference('x_lines', LINE)),
        'ok',
      );
      assert.equal(site.parentOf('x_line', LINE), SPARE);
      assert.equal(await call('PATCH', `annotations(${NOTE})`, { subject: 'changed' }), 'ok');
      assert.equal(await call('DELETE', `annotations(${NOTE})`), 'ok');
      assert.equal(await call('DELETE', `x_lines(${LINE})`), 'ok');
      assert.equal(site.find('x_line', LINE), undefined);
    });

for (const [label, request] of [
  ['Write only', only('write')],
  ['Create only', only('create')],
  ['no right', only()],
])
  test(`below a Contact permission with ${label} the visitor changes rows but links none`, async (t) => {
    const site = await start(t, { rights: { request } });
    const { call } = site;
    assert.equal(await call('GET', 'x_lines?$select=x_name'), 'own line');
    assert.equal(await call('GET', 'annotations?$select=subject'), '9004010D prvReadx_request');
    assert.equal(await call('PATCH', `x_lines(${LINE})`, { x_name: 'changed' }), 'ok');
    assert.equal(await call('PATCH', `annotations(${NOTE})`, { subject: 'changed' }), 'ok');
    const count = () => site.store.tableRows('x_line').length;
    const before = count();
    for (const [method, route, body] of [
      ['POST', 'x_lines', { x_name: 'new', ...bind(OWN) }],
      ['PATCH', `x_lines(${LINE})`, bind(SPARE)],
      ['POST', `x_requests(${SPARE})/x_request_line/$ref`, site.reference('x_lines', LINE)],
      ['DELETE', `x_requests(${OWN})/x_request_line(${LINE})/$ref`],
      ['DELETE', `x_lines(${LINE})/x_request/$ref`],
    ])
      assert.equal(await call(method, route, body), '90040106', `${method} ${route}`);
    assert.equal(count(), before);
    assert.equal(site.parentOf('x_line', LINE), OWN);
    assert.equal(await call('DELETE', `x_lines(${LINE})`), 'ok');
    assert.equal(await call('DELETE', `annotations(${NOTE})`), 'ok');
  });

for (const rights of [{ request: NO_READ }, { line: NO_READ }, { request: NO_READ, line: NO_READ }])
  test(`a chain of three without Read on ${Object.keys(rights).join(' and ')}`, async (t) => {
    const site = await start(t, { rights });
    const { call } = site;
    const parent = (id) => ({ 'x_line@odata.bind': `/x_lines(${id})` });
    assert.equal(await call('GET', 'x_steps?$select=x_name'), 'step');
    assert.equal(await call('GET', `x_steps(${STEP})?$select=x_name`), 'step');
    assert.equal(await call('PATCH', `x_steps(${STEP})`, { x_name: 'changed' }), 'ok');
    assert.equal(await call('POST', 'x_steps', { x_name: 'new', ...parent(LINE) }), 'ok');
    assert.equal(await call('POST', 'x_steps', { x_name: 'new', ...parent(FOREIGN_LINE) }), '90040106');
    assert.equal(await call('DELETE', `x_steps(${STEP})`), 'ok');
  });

test('Dataverse refuses a create and an update of a visitor without Read on the table, and no delete', async (t) => {
  for (const enhanced of [3, 0])
    for (const [scope, name, table, set, id, more] of [
      ['contact', 'line', 'x_line', 'x_lines', LINE, bind(OWN)],
      ['global', 'request', 'x_request', 'x_requests', OWN, {}],
    ])
      for (const [rights, update, remove] of [
        [NO_READ, true, true],
        [only('create', 'write', 'append', 'appendto'), true, false],
        [only('create', 'append', 'appendto'), false, false],
      ]) {
        const site = await start(t, { enhanced, scope, rights: { [name]: rights } });
        const { call } = site;
        const label = `${enhanced} ${name} ${JSON.stringify(rights)}`;
        const refused = `9004010D prvRead${table}`;
        const before = JSON.stringify(site.store.tableRows(table));
        assert.equal(await call('GET', `${set}?$select=x_name`), '90040120', label);
        assert.equal(await call('GET', `${set}(${id})?$select=x_name`), '90040120', label);
        const written = [
          await call('POST', set, { x_name: 'new', ...more }),
          await call('PATCH', `${set}(${id})`, { x_name: 'changed' }),
        ];
        const accepted = enhanced ? refused : 'ok';
        assert.deepEqual(written, [accepted, update ? accepted : '90040102'], label);
        if (name === 'line' && update) assert.equal(await call('PATCH', `${set}(${id})`, bind(SPARE)), accepted, label);
        if (enhanced) assert.equal(JSON.stringify(site.store.tableRows(table)), before, label);
        assert.equal(await call('DELETE', `${set}(${id})`), remove ? 'ok' : '90040104', label);
      }
});

test('a line without Read of its own is not created, changed, moved or unlinked, only deleted', async (t) => {
  const { store, call, parentOf, reference } = await start(t, { rights: { line: NO_READ } });
  const missing = '9004010D prvReadx_line';
  const count = store.tableRows('x_line').length;
  for (const [method, route, body] of [
    ['POST', 'x_lines', { x_name: 'new', ...bind(OWN) }],
    ['PATCH', `x_lines(${LINE})`, { x_name: 'changed' }],
    ['PATCH', `x_lines(${LINE})`, bind(SPARE)],
    ['PUT', `x_lines(${LINE})/x_request/$ref`, reference('x_requests', SPARE)],
    ['POST', `x_requests(${SPARE})/x_request_line/$ref`, reference('x_lines', LINE)],
    ['DELETE', `x_requests(${OWN})/x_request_line(${LINE})/$ref`],
    ['DELETE', `x_lines(${LINE})/x_request/$ref`],
    ['PATCH', `x_lines(${LINE})`, { x_request: null }],
  ])
    assert.equal(await call(method, route, body), missing, `${method} ${route} ${JSON.stringify(body)}`);
  assert.equal(store.tableRows('x_line').length, count);
  assert.equal(parentOf('x_line', LINE), OWN);
  for (const route of [
    'x_lines?$select=x_name',
    `x_lines(${LINE})?$select=x_name`,
    `x_lines(${LINE})?$select=x_name&$expand=x_request($select=x_name)`,
    `x_requests(${OWN})?$select=x_name&$expand=x_request_line($select=x_name)`,
  ])
    assert.equal(await call('GET', route), '90040120', route);
  assert.equal(await call('GET', `x_requests(${OWN})?$select=x_name`), 'own');
  assert.equal(await call('DELETE', `x_lines(${LINE})`), 'ok');
});

test('the portal itself refuses every write to a table that no permission gives the visitor', async (t) => {
  const none = only();
  for (const enhanced of [3, 0]) {
    const { store, call } = await start(t, { enhanced, rights: { line: none, note: none } });
    const count = () => store.tableRows('x_line').length + store.tableRows('annotation').length;
    const before = count();
    assert.equal(await call('POST', 'x_lines', { x_name: 'new', ...bind(OWN) }), '90040103');
    assert.equal(await call('POST', 'x_lines', { x_name: 'new' }), '90040103');
    assert.equal(await call('POST', 'annotations', { subject: 'new', ...noteBind(OWN) }), '90040103');
    assert.equal(await call('PATCH', `x_lines(${LINE})`, { x_name: 'changed' }), '90040102');
    assert.equal(await call('DELETE', `x_lines(${LINE})`), '90040104');
    assert.equal(count(), before);
  }
});

test('activities below a request and custom activities are written with the activity privileges', async (t) => {
  for (const enhanced of [3, 0]) {
    const { store, call } = await start(t, { enhanced, more: { activities: true } });
    assert.equal(await call('GET', 'tasks?$select=subject'), 'own task');
    assert.equal(await call('PATCH', `tasks(${G(71)})`, { subject: 'changed' }), 'ok');
    assert.equal(await call('PATCH', `tasks(${G(72)})`, { subject: 'changed' }), '90040102');
    assert.equal(await call('PATCH', `x_calls(${G(73)})`, { subject: 'changed' }), 'ok');
    assert.equal(await call('POST', 'x_calls', { subject: 'new' }), 'ok');
    assert.deepEqual(
      ['task', 'x_call'].map((table) => store.tableRows(table).map(({ subject }) => subject)),
      [
        ['changed', 'foreign task'],
        ['changed', 'new'],
      ],
    );
  }
  const { call } = await start(t, { rights: { call: NO_READ, task: NO_READ }, more: { activities: true } });
  assert.equal(await call('PATCH', `x_calls(${G(73)})`, { subject: 'changed' }), '9004010D prvReadActivity');
});

test('a column of a line changes also where the record filter of its permission is not known', async (t) => {
  const { store, call } = await start(t, { more: { ownLookup: true } });
  assert.equal(await call('GET', 'x_lines?$select=x_name'), 'own line');
  assert.equal(await call('PATCH', `x_lines(${LINE})`, { x_name: 'changed' }), 'ok');
  assert.equal(store.tableRows('x_line')[0].x_name, 'changed');
});

test('the permissive mode asks a mapped user for nothing', async (t) => {
  const none = only();
  for (const enhanced of [3, 0]) {
    const { store, call } = await start(t, { enhanced, rights: { request: none, line: none, note: none } });
    await store.transact(() => {
      store.state.settings.permissionMode = 'permissive';
    });
    assert.equal(await call('PATCH', `x_lines(${LINE})`, { x_name: 'changed' }), 'ok');
    assert.equal(await call('POST', 'x_lines', { x_name: 'new', ...bind(OWN) }), 'ok');
    assert.equal(await call('POST', 'annotations', { subject: 'new', ...noteBind(OWN) }), 'ok');
    assert.equal(await call('DELETE', `x_lines(${LINE})`), 'ok');
  }
});

test('a visitor who is not signed in needs Read to create and update rows too', async (t) => {
  for (const enhanced of [3, 0])
    for (const [request, create, update, remove] of [
      [ALL, 'ok', 'ok', 'ok'],
      [NO_READ, 'read', 'read', 'ok'],
      [only('create'), 'read', '90040102', '90040104'],
    ]) {
      const site = await start(t, { enhanced, scope: 'global', rights: { request }, anonymous: true });
      const { call, store } = site;
      const label = `${enhanced} ${JSON.stringify(request)}`;
      const answer = (expected) => {
        if (expected !== 'read') return expected;
        return enhanced ? '9004010D prvReadx_request' : 'ok';
      };
      const count = store.tableRows('x_request').length;
      assert.equal(await call('GET', `x_requests(${OWN})?$select=x_name`), request.read ? 'own' : '90040120', label);
      assert.equal(await call('POST', 'x_requests', { x_name: 'new' }), answer(create), label);
      assert.equal(store.tableRows('x_request').length, answer(create) === 'ok' ? count + 1 : count, label);
      assert.equal(await call('PATCH', `x_requests(${OWN})`, { x_name: 'changed' }), answer(update), label);
      assert.equal(await call('DELETE', `x_requests(${OWN})`), remove, label);
    }
});

test('a Global permission on notes opens their list, whatever the permission above them lacks', async (t) => {
  for (const request of [ALL, NO_READ]) {
    const { call, fetchXml } = await start(t, { rights: { request }, everyNote: true });
    assert.equal(await call('GET', 'annotations?$select=subject&$orderby=subject'), 'foreign note,own note');
    assert.equal(await fetchXml('annotation', 'annotations', 'subject'), 'own note,foreign note');
    assert.equal(await call('GET', `annotations(${FOREIGN_NOTE})?$select=subject`), 'foreign note');
  }
});

test('a Liquid page lists the notes that the portal Web API refuses to list', async (t) => {
  for (const [request, everyNote, expected] of [
    [ALL, false, '[x_request: own,spare, -1][x_line: own line, -1][annotation: own note, -1]'],
    [NO_READ, false, '[x_request:  0][x_line: own line, -1][annotation: own note, -1]'],
    [NO_READ, true, '[x_request:  0][x_line: own line, -1][annotation: foreign note,own note, -1]'],
  ]) {
    const { call, page } = await start(t, { rights: { request }, everyNote });
    assert.equal(await page(), expected);
    const list = everyNote || request.read ? /own note/ : /^9004010D prvReadx_request$/;
    assert.match(await call('GET', 'annotations?$select=subject'), list);
  }
});

test('a line is taken from its request under standard authorization only', async (t) => {
  for (const [enhanced, scope, request] of [
    [3, 'contact', ALL],
    [3, 'contact', NO_READ],
    [3, 'account', ALL],
    [3, 'global', ALL],
    [0, 'contact', ALL],
  ])
    for (const route of [`x_requests(${OWN})/x_request_line(${LINE})/$ref`, `x_lines(${LINE})/x_request/$ref`]) {
      const site = await start(t, { enhanced, scope, rights: { request } });
      const label = `${enhanced} ${scope} ${route}`;
      assert.equal(await site.call('DELETE', route), enhanced ? '9004010D ReadAccess' : 'ok', label);
      assert.equal(site.parentOf('x_line', LINE), enhanced ? OWN : null, label);
    }
});

// @test-kind security+observation: online-behaviour-parity list-bl-enhancedscope (2026-12-26, two runs in each state): every request on the rows of another contact is refused and changes nothing, with and without Read on the parent permission
test('the rows of another contact stay closed, also without Read on the parent permission', async (t) => {
  for (const request of [ALL, NO_READ]) {
    const site = await start(t, { rights: { request } });
    const { call } = site;
    const tables = () =>
      JSON.stringify(['x_request', 'x_line', 'annotation'].map((name) => site.store.tableRows(name)));
    const before = tables();
    const bindAnswer = '90040106';
    for (const [method, route, body, answer] of [
      ['GET', `x_requests(${FOREIGN})?$select=x_name`, undefined, '90040120'],
      ['GET', `x_lines(${FOREIGN_LINE})?$select=x_name`, undefined, '90040120'],
      ['GET', `annotations(${FOREIGN_NOTE})?$select=subject`, undefined, '90040120'],
      ['POST', 'x_lines', { x_name: 'new', ...bind(FOREIGN) }, bindAnswer],
      ['POST', 'annotations', { subject: 'new', ...noteBind(FOREIGN) }, bindAnswer],
      ['PATCH', `x_lines(${FOREIGN_LINE})`, { x_name: 'changed' }, '90040102'],
      ['PATCH', `annotations(${FOREIGN_NOTE})`, { subject: 'changed' }, '90040102'],
      ['PATCH', `x_lines(${LINE})`, bind(FOREIGN), bindAnswer],
      ['PATCH', `annotations(${NOTE})`, noteBind(FOREIGN), bindAnswer],
      ['PUT', `x_lines(${LINE})/x_request/$ref`, site.reference('x_requests', FOREIGN), '9004010D AppendToAccess'],
      [
        'PUT',
        `annotations(${NOTE})/objectid_x_request/$ref`,
        site.reference('x_requests', FOREIGN),
        '9004010D AppendToAccess',
      ],
      ['PATCH', `x_lines(${FOREIGN_LINE})`, bind(OWN), '90040102'],
      ['PATCH', `annotations(${FOREIGN_NOTE})`, noteBind(OWN), '90040102'],
      ['DELETE', `x_lines(${FOREIGN_LINE})`, undefined, '90040104'],
      ['DELETE', `annotations(${FOREIGN_NOTE})`, undefined, '90040104'],
    ])
      assert.equal(await call(method, route, body), answer, `${method} ${route}, Read: ${request.read}`);
    assert.equal(tables(), before);
  }
});

// @test-kind security+unproven: with enhanced authorization a Global or Account permission and one in a chain are recorded without Read only with every other right, so fewer rights still close the rows below
test('fewer rights than all but Read close the rows below a Global or Account permission and in a chain', async (t) => {
  const request = { ...NO_READ, delete: false };
  for (const [options, table, set, id] of [
    [{ scope: 'global', rights: { request } }, 'x_line', 'x_lines', LINE],
    [{ scope: 'account', rights: { request } }, 'x_line', 'x_lines', LINE],
    [{ rights: { request } }, 'x_step', 'x_steps', STEP],
    [{ rights: { line: request } }, 'x_step', 'x_steps', STEP],
  ]) {
    const site = await start(t, options);
    const label = `${JSON.stringify(options)} ${set}`;
    const before = JSON.stringify(site.store.tableRows(table));
    assert.equal(await site.call('GET', `${set}?$select=x_name`), '', label);
    assert.equal(await site.fetchXml(table, set, 'x_name'), '', label);
    assert.equal(await site.call('GET', `${set}(${id})?$select=x_name`), '90040120', label);
    assert.equal(await site.call('PATCH', `${set}(${id})`, { x_name: 'changed' }), '90040102', label);
    assert.equal(await site.call('DELETE', `${set}(${id})`), '90040104', label);
    assert.equal(JSON.stringify(site.store.tableRows(table)), before, label);
  }
});

test('a generated role that lost Read on the parent table answers as a permission without it', async (t) => {
  const site = await start(t);
  const { store, call } = site;
  assert.equal(await call('GET', 'annotations?$select=subject'), 'own note');
  await store.transact(() => {
    const [{ privilegeid }] = store.tableRows('privilege').filter(({ name }) => /^prvReadx_request$/i.test(name));
    const rows = store.state.tables.roleprivileges;
    const kept = rows.filter((row) => String(row.privilegeid?.id ?? row.privilegeid) !== privilegeid);
    assert.ok(kept.length < rows.length);
    rows.splice(0, rows.length, ...kept);
  });
  assert.equal(await call('GET', 'x_requests?$select=x_name'), '90040120');
  assert.equal(await call('GET', 'x_lines?$select=x_name'), 'own line');
  assert.equal(await call('GET', `annotations(${NOTE})?$select=subject`), 'own note');
  assert.equal(await call('GET', 'annotations?$select=subject'), '9004010D prvReadx_request');
});
