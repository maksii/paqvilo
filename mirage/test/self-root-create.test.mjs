// @test-kind observation: recorded 2026-12-24 on a Power Pages site with standard authorization, two runs that agree: creates one and two levels below a Self permission on contact, with the lookup to the parent left empty, own and foreign (mirage/docs/dataverse-parity.md "Parent-scope create")
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

const id = (tail) => `40000000-0000-4000-8000-0000000000${tail}`;
const [ME, OTHER] = [id('0c'), id('0d')];
const [OWN, FOREIGN, LOOSE] = [id('61'), id('62'), id('63')];
const ALL = ['read', 'create', 'update', 'delete', 'append', 'appendTo'];
const text = { dataverseType: 'nvarchar' };
const lookup = (target) => ({ dataverseType: 'lookup', targets: [target] });
const PIPELINES = [
  undefined,
  { tablePermissionQueryPipeline: 'native-classic', odataPermissionQueryPipeline: 'native-classic' },
];

/** Self on contact, a Parent scope on x_case below it and one on x_part below that. */
async function start(t, observed) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-self-root-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  const role = (tail, name, more = '') => `- adx_webroleid: ${id(tail)}\n  adx_name: ${name}${more}`;
  const files = {
    'website.yml': `adx_websiteid: ${id('01')}\nadx_name: Contoso`,
    'webrole.yml': [role('70', 'Member'), role('71', 'Visitors', '\n  adx_anonymoususersrole: true')].join('\n'),
    'sitesetting.yml': ['x_case', 'x_part']
      .map(
        (table) =>
          `- adx_name: Webapi/${table}/enabled\n  adx_value: 'true'\n- adx_name: Webapi/${table}/fields\n  adx_value: 'x_name,x_visitor,x_case'`,
      )
      .join('\n'),
  };
  for (const [name, content] of Object.entries(files)) await fs.writeFile(path.join(directory, name), content);
  const permission = (entity, operations, scope) => ({
    id: `on-${entity}`,
    entity,
    operations,
    roles: ['Member', 'Visitors'],
    ...scope,
  });
  const below = (entity, from, to) => ({
    scope: 'parent',
    parentPermissionId: `on-${entity}`,
    relationship: { entity, from, to },
  });
  const table = (name, column, target) => ({
    entitySet: `${name}s`,
    idColumn: `${name}id`,
    nameColumn: 'x_name',
    fields: { x_name: text, [column]: lookup(target) },
    relationships: { [column]: { entity: target, from: column, to: `${target}id`, many: false } },
  });
  const app = await createSimulator({
    sourceDir: directory,
    port: 0,
    watch: false,
    ...(observed && { observed: { ...observed, evidence: 'Invented site of the Self root' } }),
    initial: {
      version: 1,
      settings: { permissionMode: 'enforce', associationPermissions: 'enforce' },
      simulator: { permissionSource: 'configured', contactRoles: [{ contactId: ME, roleId: id('70') }] },
      permissions: [
        permission('contact', ['read', 'append', 'appendTo'], { scope: 'self' }),
        permission('x_case', ALL, below('contact', 'x_visitor', 'contactid')),
        permission('x_part', ALL, below('x_case', 'x_case', 'x_caseid')),
      ],
      mappings: {
        contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname', fields: { fullname: text } },
        x_case: table('x_case', 'x_visitor', 'contact'),
        x_part: table('x_part', 'x_case', 'x_case'),
      },
      tables: {
        contact: [ME, OTHER].map((contactid) => ({ contactid, fullname: 'Invented', statecode: 0 })),
        x_case: [
          { x_caseid: OWN, x_name: 'own', x_visitor: { id: ME, logical_name: 'contact' } },
          { x_caseid: FOREIGN, x_name: 'foreign', x_visitor: { id: OTHER, logical_name: 'contact' } },
          { x_caseid: LOOSE, x_name: 'loose', x_visitor: null },
        ],
        x_part: [],
      },
    },
  });
  ownedFixture(t).add(() => app.close());
  const { cookieHeader: cookie } = app.signIn(ME, { roles: ['Member'] });
  const call = async (headers, method, route, body) => {
    const response = await fetch(`${app.url}/_api/${route}`, {
      method,
      headers: { 'content-type': 'application/json', __RequestVerificationToken: app.csrf, ...headers },
      body: body && JSON.stringify(body),
    });
    const { error } = JSON.parse((await response.text()) || '{}');
    return [response.status, ...(error ? [error.code, error.message] : [])];
  };
  return {
    app,
    call: (...request) => call({ cookie }, ...request),
    anonymous: (...request) => call({}, ...request),
    /** The new rows of a table: name and parent. */
    created: (name, column) =>
      app.store.state.tables[name]
        .filter((row) => row.x_name.startsWith('new'))
        .map((row) => [row.x_name, row[column]?.id ?? row[column] ?? null]),
  };
}
const noLink = (table, to) => [
  403,
  '90040106',
  `You don’t have permission to associate or disassociate table ${table} to ${to}`,
];

test('a create below a Self permission needs no parent, one and two levels below it', async (t) => {
  for (const observed of PIPELINES) {
    const { app, call, created } = await start(t, observed);
    assert.deepEqual(await call('POST', 'x_cases', { x_name: 'new' }), [204]);
    assert.deepEqual(created('x_case', 'x_visitor'), [['new', null]]);
    const row = app.store.state.tables.x_case.find(({ x_name }) => x_name === 'new');
    assert.deepEqual((await call('GET', `x_cases(${row.x_caseid})?$select=x_name`)).slice(0, 2), [403, '90040120']);
    assert.deepEqual(await call('POST', 'x_parts', { x_name: 'new' }), [204]);
    assert.deepEqual(created('x_part', 'x_case'), [['new', null]]);
  }
});

test('a create below a Self permission checks the parent that it names', async (t) => {
  for (const observed of PIPELINES) {
    const { call, created } = await start(t, observed);
    const newCase = (contact) =>
      call('POST', 'x_cases', { x_name: 'new', 'x_visitor@odata.bind': `/contacts(${contact})` });
    const newPart = (parent) => call('POST', 'x_parts', { x_name: 'new', 'x_case@odata.bind': `/x_cases(${parent})` });
    assert.deepEqual(await newCase(OTHER), noLink('contact', 'x_case'));
    for (const parent of [FOREIGN, LOOSE]) assert.deepEqual(await newPart(parent), noLink('x_case', 'x_part'));
    assert.deepEqual([created('x_case', 'x_visitor'), created('x_part', 'x_case')], [[], []]);
    assert.deepEqual(await newCase(ME), [204]);
    assert.deepEqual(await newPart(OWN), [204]);
    assert.deepEqual([created('x_case', 'x_visitor'), created('x_part', 'x_case')], [[['new', ME]], [['new', OWN]]]);
  }
});

// @test-kind security+unproven: a visitor who is not signed in has no contact, so a Self root gives them no create; the recording has signed-in visitors only
test('a Self permission opens no create to a visitor who is not signed in', async (t) => {
  for (const observed of PIPELINES) {
    const { anonymous, created } = await start(t, observed);
    assert.deepEqual(
      await anonymous('GET', 'x_cases?$select=x_name'),
      [200],
      'the visitor holds the role of the permissions',
    );
    for (const [route, bind] of [
      ['x_cases', { 'x_visitor@odata.bind': `/contacts(${ME})` }],
      ['x_parts', { 'x_case@odata.bind': `/x_cases(${OWN})` }],
    ])
      for (const extra of [{}, bind]) {
        const [status, code] = await anonymous('POST', route, { x_name: 'new', ...extra });
        assert.deepEqual([status, /^900401/.test(code)], [403, true], `${route} ${code}`);
      }
    assert.deepEqual([created('x_case', 'x_visitor'), created('x_part', 'x_case')], [[], []]);
  }
});
