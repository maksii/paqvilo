// @test-kind security+observation: recorded 2026-12-24 on a Power Pages site, two runs: a visitor who is not signed in, all rights on every permission, a Parent scope one and two levels below Account and one below Self
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { throughForm } from '../lib/inactive-parent.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

const id = (tail) => `40000000-0000-4000-8000-0000000000${tail}`;
const [ME, OTHER, ACCOUNT, OTHER_ACCOUNT] = ['0c', '0d', '0a', '0b'].map(id);
const ALL = ['read', 'create', 'update', 'delete', 'append', 'appendTo'];
const text = { dataverseType: 'nvarchar' };
const PIPELINES = {
  default: undefined,
  'native-classic': { tablePermissionQueryPipeline: 'native-classic', odataPermissionQueryPipeline: 'native-classic' },
};
/** Each table below another one, with its lookup to that one. */
const CHILDREN = {
  x_doc: ['x_account', 'account'],
  x_step: ['x_doc', 'x_doc'],
  x_line: ['x_step', 'x_step'],
  x_deep: ['x_line', 'x_line'],
  x_note: ['x_person', 'contact'],
  x_reply: ['x_note', 'x_note'],
};
const TABLES = Object.keys(CHILDREN);
/** The rows of a table: below the visitor's own row, below another one and with an empty lookup. */
const rowId = (table, number) => id(`${TABLES.indexOf(table) + 2}${number}`);
const targetId = (target, number) =>
  ({ account: [ACCOUNT, OTHER_ACCOUNT], contact: [ME, OTHER] })[target]?.[number - 1] ?? rowId(target, number);

/** Account <- x_doc <- x_step <- x_line <- x_deep and Self on contact <- x_note <- x_reply, all rights for each visitor. */
async function start(t, { observed, edit = () => {}, enhanced = false } = {}) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-anonymous-create-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  const files = {
    'website.yml': `adx_websiteid: ${id('01')}\nadx_name: Contoso`,
    'webrole.yml': `- adx_webroleid: ${id('71')}\n  adx_name: Visitors\n  adx_anonymoususersrole: true`,
    'sitesetting.yml': TABLES.map(
      (table) =>
        `- adx_name: Webapi/${table}/enabled\n  adx_value: 'true'\n- adx_name: Webapi/${table}/fields\n  adx_value: '${table}id,x_name,${CHILDREN[table][0]}'`,
    ).join('\n'),
  };
  for (const [name, content] of Object.entries(files)) await fs.writeFile(path.join(directory, name), content);
  const relationship = (table) => {
    const [column, target] = CHILDREN[table];
    return { entity: target, from: column, to: `${target}id`, many: false };
  };
  const permission = (entity, scope) => ({
    id: `on-${entity}`,
    entity,
    operations: ALL,
    roles: ['Visitors'],
    ...scope,
  });
  const below = (table) =>
    permission(table, {
      scope: 'parent',
      parentPermissionId: `on-${CHILDREN[table][1]}`,
      relationship: relationship(table),
    });
  const permissions = Object.fromEntries(
    [
      permission('x_doc', { scope: 'account', field: 'x_account' }),
      permission('contact', { scope: 'self' }),
      ...TABLES.slice(1).map(below),
    ].map((entry) => [entry.entity, entry]),
  );
  edit(permissions);
  const app = await createSimulator({
    sourceDir: directory,
    port: 0,
    watch: false,
    ...(observed && { observed }),
    initial: {
      version: 1,
      settings: { permissionMode: 'enforce', associationPermissions: 'enforce' },
      simulator: { permissionSource: 'configured' },
      permissions: Object.values(permissions),
      mappings: {
        contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname', fields: { fullname: text } },
        account: { entitySet: 'accounts', idColumn: 'accountid', nameColumn: 'name', fields: { name: text } },
        ...Object.fromEntries(
          TABLES.map((table) => {
            const [column, target] = CHILDREN[table];
            return [
              table,
              {
                entitySet: `${table}s`,
                idColumn: `${table}id`,
                nameColumn: 'x_name',
                fields: { x_name: text, [column]: { dataverseType: 'lookup', targets: [target] } },
                relationships: { [column]: relationship(table) },
              },
            ];
          }),
        ),
      },
      tables: {
        contact: [ME, OTHER].map((contactid) => ({ contactid, fullname: 'Invented', statecode: 0 })),
        account: [ACCOUNT, OTHER_ACCOUNT].map((accountid) => ({ accountid, name: 'Invented' })),
        ...Object.fromEntries(
          TABLES.map((table) => {
            const [column, target] = CHILDREN[table];
            return [
              table,
              [1, 2, 3].map((number) => ({
                [`${table}id`]: rowId(table, number),
                x_name: `row ${number}`,
                [column]: number === 3 ? null : { id: targetId(target, number), logical_name: target },
              })),
            ];
          }),
        ),
      },
    },
  });
  ownedFixture(t).add(() => app.close());
  if (enhanced) app.store.enhancedAuthorization = () => true;
  const headers = { 'content-type': 'application/json', __RequestVerificationToken: app.csrf };
  const call = async (method, route, body) => {
    const response = await fetch(`${app.url}/_api/${route}`, { method, headers, body: body && JSON.stringify(body) });
    const answer = JSON.parse((await response.text()) || '{}');
    return {
      answer: `${response.status} ${answer.error?.code ?? ''}`.trim(),
      value: answer.value,
      entityId: response.headers.get('entityid'),
    };
  };
  const rows = (table) => structuredClone(app.store.state.tables[table]);
  return { app, call, rows };
}
const RECORDED = ['x_step', 'x_line', 'x_note'];
/** What a create without a parent answers in each of `tables`; a refused one adds no row. */
async function creates({ call, rows }, tables) {
  const answers = {};
  for (const table of tables) {
    const before = rows(table);
    const { answer } = await call('POST', `${table}s`, { x_name: 'new' });
    answers[table] = answer;
    if (answer !== '204') assert.deepEqual(rows(table), before, table);
  }
  return answers;
}
const refusedIn = (tables) => Object.fromEntries(tables.map((table) => [table, '403 90040103']));

for (const [pipeline, observed] of Object.entries(PIPELINES))
  test(`without a sign-in a create needs no parent, and nothing can be read or changed (${pipeline})`, async (t) => {
    const { call, rows } = await start(t, { observed });
    for (const table of RECORDED) {
      const [column, target] = CHILDREN[table];
      const created = await call('POST', `${table}s`, { x_name: 'new' });
      assert.equal(created.answer, '204', table);
      const row = rows(table).at(-1);
      assert.deepEqual([row.x_name, row[column] ?? null, row[`${table}id`]], ['new', null, created.entityId], table);
      const before = rows(table);
      for (const number of [1, 2]) {
        const bound = { x_name: 'bound', [`${column}@odata.bind`]: `/${target}s(${targetId(target, number)})` };
        assert.equal((await call('POST', `${table}s`, bound)).answer, '403 90040106', `${table} ${number}`);
      }
      const list = await call('GET', `${table}s?$select=x_name`);
      assert.deepEqual([list.answer, list.value], ['200', []], table);
      const fetchXml = `<fetch><entity name="${table}"><attribute name="x_name"/></entity></fetch>`;
      assert.deepEqual((await call('GET', `${table}s?fetchXml=${encodeURIComponent(fetchXml)}`)).value, [], table);
      // The third row has an empty lookup, as the new one.
      for (const key of [1, 2, 3].map((number) => rowId(table, number)).concat(created.entityId)) {
        assert.equal((await call('GET', `${table}s(${key})?$select=x_name`)).answer, '403 90040120', table);
        assert.equal((await call('PATCH', `${table}s(${key})`, { x_name: 'changed' })).answer, '403 90040102', table);
        assert.equal((await call('DELETE', `${table}s(${key})`)).answer, '403 90040104', table);
      }
      assert.deepEqual(rows(table), before, table);
    }
  });

// @test-kind security+unproven: another scope at the top, a longer chain, a permission of the chain with fewer rights or for another web role, enhanced authorization and an observed setting are not recorded for a visitor who is not signed in
test('without a sign-in every other create without a parent is refused', async (t) => {
  assert.deepEqual(await creates(await start(t), ['x_deep', 'x_reply']), refusedIn(['x_deep', 'x_reply']));
  const everywhere = (change) => (permissions) => ['x_doc', 'contact'].forEach((name) => change(permissions[name]));
  const without = (right) => (permission) => {
    permission.operations = ALL.filter((name) => name !== right);
  };
  const cases = [
    ...['create', 'appendTo', 'append', 'update', 'delete'].map((right) => ({ edit: everywhere(without(right)) })),
    { edit: everywhere((permission) => Object.assign(permission, { roles: ['Member'] })) },
    { edit: everywhere((permission) => Object.assign(permission, { scope: 'global' })) },
    { edit: everywhere((permission) => Object.assign(permission, { scope: 'contact', field: 'x_account' })) },
    { edit: (permissions) => RECORDED.forEach((table) => without('delete')(permissions[table])) },
    { enhanced: true },
    { observed: { parentScopeUnboundCreate: 'parent-required' } },
  ];
  for (const [index, options] of cases.entries())
    assert.deepEqual(await creates(await start(t, options), RECORDED), refusedIn(RECORDED), `case ${index}`);
});

// @test-kind security+unproven: a parent that does not exist, a $ref and a form are not recorded for a visitor who is not signed in
test('without a sign-in no other way creates or links a row below an Account or a Self permission', async (t) => {
  const { app, call, rows } = await start(t);
  const before = TABLES.map(rows);
  for (const table of RECORDED) {
    const [column, target] = CHILDREN[table];
    const missing = { x_name: 'new', [`${column}@odata.bind`]: `/${target}s(${id('99')})` };
    assert.match((await call('POST', `${table}s`, missing)).answer, /^40[034] /, table);
    const parent = { '@odata.id': `/_api/${target}s(${targetId(target, 1)})` };
    assert.match((await call('PUT', `${table}s(${rowId(table, 3)})/${column}/$ref`, parent)).answer, /^403 /, table);
    const visitor = { roles: ['Visitors'] };
    assert.equal(app.store.rules(table, 'create', visitor).length, 1, table);
    assert.deepEqual(app.store.rules(table, 'create', throughForm(visitor)), [], table);
  }
  assert.deepEqual(TABLES.map(rows), before);
});

for (const [pipeline, observed] of Object.entries(PIPELINES))
  // @test-kind security+unproven: a longer chain is not recorded for a visitor who is not signed in: its rows cannot name a parent either, also not one that the visitor has just created
  test(`without a sign-in no row of a longer chain names a parent (${pipeline})`, async (t) => {
    const { call, rows } = await start(t, { observed });
    for (const table of ['x_deep', 'x_reply']) {
      const [column, target] = CHILDREN[table];
      const own = await call('POST', `${target}s`, { x_name: 'own' });
      assert.equal(own.answer, '204', target);
      const before = rows(table);
      for (const key of [1, 2, 3].map((number) => rowId(target, number)).concat(own.entityId)) {
        const bound = { x_name: 'new', [`${column}@odata.bind`]: `/${target}s(${key})` };
        assert.equal((await call('POST', `${table}s`, bound)).answer, '403 90040106', `${table} ${key}`);
      }
      assert.deepEqual(rows(table), before, table);
    }
  });

/** The tables whose first permission has one of the recorded scopes, with the change that gives x_note a Contact scope. */
const FIRST_SCOPES = [
  [['x_doc', 'x_step', 'x_line', 'x_note'], () => {}],
  [['x_note'], ({ x_note }) => Object.assign(x_note, { scope: 'contact', field: 'x_person' })],
];
const REFUSED = { list: '200', byId: '403 90040120', patch: '403 90040102', remove: '403 90040104' };

// @test-kind security+observation: recorded 2026-12-24 on a Power Pages site, two runs: a visitor who is not signed in, a first permission with all rights in the Contact, Account, Parent or Parent below Self scope and a Global one with only Write, only Delete or only Create beside it: each right is decided by the permissions that give it, and reads stay closed
test('without a sign-in a Global permission with one right opens exactly this right', async (t) => {
  for (const observed of Object.values(PIPELINES))
    for (const [right, opened] of [
      ['update', { patch: '204' }],
      ['delete', { remove: '204' }],
      ['create', {}],
    ])
      for (const [tables, change] of FIRST_SCOPES) {
        const edit = (permissions) => {
          change(permissions);
          for (const table of tables) {
            const { id: first, entity, roles } = permissions[table];
            permissions[`second-${table}`] = {
              id: `second-${first}`,
              entity,
              roles,
              scope: 'global',
              operations: [right],
            };
          }
        };
        const { call, rows } = await start(t, { observed, edit });
        const inParentScope = (table) => tables.length > 1 && RECORDED.includes(table);
        // The rows of the tables below come first: a removed row empties the lookups that name it.
        for (const table of tables.toReversed()) {
          const [column, target] = CHILDREN[table];
          const label = `${table} ${right} ${tables.length}`;
          for (const number of [1, 2]) {
            const body = { x_name: 'bound', [`${column}@odata.bind`]: `/${target}s(${targetId(target, number)})` };
            const { answer } = await call('POST', `${table}s`, body);
            // The site answers 90040106 in every scope. Mirage refuses with 90040103 below a Contact or an Account permission.
            if (inParentScope(table)) assert.equal(answer, '403 90040106', label);
            else assert.match(answer, /^403 900401(?:03|06)$/, label);
          }
          assert.equal(rows(table).length, 3, label);
          for (const key of [1, 2, 3].map((number) => rowId(table, number))) {
            const list = await call('GET', `${table}s?$select=x_name`);
            const found = {
              list: list.answer,
              byId: (await call('GET', `${table}s(${key})?$select=x_name`)).answer,
              patch: (await call('PATCH', `${table}s(${key})`, { x_name: 'changed' })).answer,
            };
            const row = rows(table).find((entry) => entry[`${table}id`] === key);
            assert.equal(row.x_name === 'changed', right === 'update', label);
            found.remove = (await call('DELETE', `${table}s(${key})`)).answer;
            assert.deepEqual([found, list.value], [{ ...REFUSED, ...opened }, []], label);
          }
          assert.equal(rows(table).length, right === 'delete' ? 0 : 3, label);
          // The first permission in Parent scope admits this row alone; the others need the Create of the second one here.
          if (right === 'create' || inParentScope(table))
            assert.equal((await call('POST', `${table}s`, { x_name: 'new' })).answer, '204', label);
        }
      }
});
