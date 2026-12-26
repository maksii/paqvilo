// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs with fresh rows that agree: any and all under or, not and in $expand over a table with a Contact permission, from tables with a Global one, for a signed-in contact in the portal Web API
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

const id = (tail) => `00000000-0000-4000-8000-${String(tail).padStart(12, '0')}`;
const ME = id('c1');
const OTHER = id('c2');
const MEMBERS = id('b1');
const ANONYMOUS = id('b2');
const text = { dataverseType: 'nvarchar' };
const lookup = (target) => ({ dataverseType: 'lookup', targets: [target] });
const ref = (key, logical) => ({ id: key, logical_name: logical });
const grant = (entity, scope, extra = {}) => ({
  id: entity,
  entity,
  scope,
  roles: ['Member', 'Anonymous Users'],
  operations: ['read'],
  ...extra,
});
const OWN_CHILDREN = grant('x_child', 'contact', { field: 'x_visitor' });

/** One parent for every subset of the four kinds of child: the number of the parent holds the bits of its children. */
const KINDS = [
  [1, ME, 'K'],
  [2, ME, 'N'],
  [4, OTHER, 'K'],
  [8, OTHER, 'N'],
];
const NUMBERS = Array.from({ length: 16 }, (_, number) => number);
const two = (number) => String(number).padStart(2, '0');
const children = NUMBERS.flatMap((number) =>
  KINDS.filter(([bit]) => number & bit).map(([bit, visitor, code]) => ({
    number,
    visitor,
    code,
    key: `${two(number)}${bit}`,
  })),
);

function initial(permissions = [OWN_CHILDREN]) {
  const mapping = (logicalName, fields = {}, relationships = {}) => ({
    logicalName,
    entitySet: `${logicalName}s`,
    idColumn: `${logicalName}id`,
    nameColumn: 'x_name',
    fields: { x_name: text, x_code: text, x_num: { dataverseType: 'int' }, ...fields },
    relationships,
  });
  const below = (entity, column, from) => ({ entity, from: `${from}id`, to: column, many: true });
  const above = (entity, column) => ({ entity, from: column, to: `${entity}id`, many: false });
  const linked = (entity, from) => ({
    entity,
    from: `${from}id`,
    to: `${entity}id`,
    many: true,
    intersect: { entity: 'x_parent_child', from: `${from}id`, to: `${entity}id` },
  });
  const named = (table, number, extra) => ({
    [`${table}id`]: id(`${table.length}${two(number)}`),
    x_name: two(number),
    x_num: number,
    ...extra,
  });
  return {
    version: 1,
    settings: { permissionMode: 'enforce' },
    permissions: [...['x_top', 'x_parent', 'x_grand'].map((table) => grant(table, 'global')), ...permissions],
    mappings: {
      contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname', fields: { fullname: text } },
      x_top: mapping('x_top', {}, { x_parents: below('x_parent', 'x_top', 'x_top') }),
      x_parent: mapping(
        'x_parent',
        { x_top: lookup('x_top') },
        {
          x_top: above('x_top', 'x_top'),
          x_children: below('x_child', 'x_parent', 'x_parent'),
          x_linked: linked('x_child', 'x_parent'),
        },
      ),
      x_child: mapping(
        'x_child',
        { x_parent: lookup('x_parent'), x_visitor: lookup('contact') },
        {
          x_parent: above('x_parent', 'x_parent'),
          x_visitor: above('contact', 'x_visitor'),
          x_grands: below('x_grand', 'x_child', 'x_child'),
        },
      ),
      x_grand: mapping('x_grand', { x_child: lookup('x_child') }, { x_child: above('x_child', 'x_child') }),
      x_parent_child: { entitySet: 'x_parent_childs', idColumn: 'x_parent_childid', isIntersect: true, fields: {} },
    },
    tables: {
      contact: [
        { contactid: ME, fullname: 'Ada', statecode: 0 },
        { contactid: OTHER, fullname: 'Ben', statecode: 0 },
      ],
      x_top: NUMBERS.map((number) => named('x_top', number)),
      x_parent: NUMBERS.map((number) =>
        named('x_parent', number, { x_code: 'P', x_top: ref(named('x_top', number).x_topid, 'x_top') }),
      ),
      x_child: children.map(({ number, visitor, code, key }) => ({
        x_childid: id(`7${key}`),
        x_name: `${two(number)}${visitor === ME ? 'own' : 'for'}${code}`,
        x_code: code,
        x_parent: ref(named('x_parent', number).x_parentid, 'x_parent'),
        x_visitor: ref(visitor, 'contact'),
      })),
      x_grand: children.map(({ code, key }) => ({
        x_grandid: id(`8${key}`),
        x_name: key,
        x_code: code,
        x_child: ref(id(`7${key}`), 'x_child'),
      })),
      x_parent_child: children.map(({ number, key }) => ({
        x_parent_childid: id(`9${key}`),
        x_parentid: named('x_parent', number).x_parentid,
        x_childid: id(`7${key}`),
      })),
    },
  };
}

async function site(t, { observed = {}, permissions, signedIn = true } = {}) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-lambda-filters-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  const files = {
    'website.yml': 'adx_websiteid: site\nadx_name: Contoso',
    'Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
    'webrole.yml': `- adx_webroleid: ${MEMBERS}\n  adx_name: Member\n- adx_webroleid: ${ANONYMOUS}\n  adx_name: Anonymous Users\n  adx_anonymoususersrole: true`,
    'sitesetting.yml': ['x_top', 'x_parent', 'x_child', 'x_grand']
      .map(
        (table) =>
          `- adx_name: Webapi/${table}/enabled\n  adx_value: 'true'\n- adx_name: Webapi/${table}/fields\n  adx_value: '${table}id,x_name,x_code,x_num,x_top,x_parent,x_child,x_visitor'`,
      )
      .join('\n'),
  };
  for (const [file, content] of Object.entries(files)) await fs.writeFile(path.join(directory, file), content);
  const app = await createSimulator({
    sourceDir: directory,
    port: 0,
    watch: false,
    observed: { evidence: 'Invented site of the lambda filters', ...observed },
    initial: initial(permissions),
  });
  ownedFixture(t).add(() => app.close());
  const cookie = signedIn ? app.signIn(ME, { roles: ['Member'] }).cookieHeader : '';
  const get = async (route) => {
    const response = await fetch(`${app.url}/_api/${route}`, { headers: { cookie } });
    return { status: response.status, body: await response.json() };
  };
  const list = (set, query) =>
    get(
      `${set}?${Object.entries({ $select: 'x_name', $orderby: 'x_name', ...query })
        .map(([name, value]) => `${name}=${encodeURIComponent(value)}`)
        .join('&')}`,
    );
  return {
    get,
    /** The numbers of the rows that a $filter finds, or the refusal. */
    async found(set, $filter) {
      const { status, body } = await list(set, { $filter });
      return status === 200
        ? body.value.map((row) => Number(row.x_name)).join()
        : [status, body.error.code, body.error.message, body.error.cdscode].join();
    },
    /** The numbers of the tops whose parent is in the answer of an $expand with a $filter. */
    async expanded($filter) {
      const { status, body } = await list('x_tops', { $expand: `x_parents($select=x_name;$filter=${$filter})` });
      return status === 200
        ? body.value
            .filter((top) => top.x_parents.length)
            .map((top) => Number(top.x_name))
            .join()
        : [status, body.error.code, body.error.message, body.error.cdscode].join();
    },
    list,
    async findings(code) {
      const listed = await (await fetch(`${app.url}/_sim/api/diagnostics`)).json();
      return (listed.diagnostics ?? listed).filter((entry) => entry.code === code);
    },
  };
}

const REFUSED = '400,9004010D,Common Data Service error occurred.,0x80060888';
const K = "o/x_code eq 'K'";
const N = "o/x_code eq 'N'";
const C = (kind, condition) => `x_children/${kind}(o:${condition})`;
const READABLE = '1,2,3,5,6,7,9,10,11,13,14,15';
const WITH_K = '1,3,5,6,7,9,11,13,14,15';
const PIPELINES = { default: {}, 'native-classic': { tablePermissionQueryPipeline: 'native-classic' } };

for (const [pipeline, observed] of Object.entries(PIPELINES)) {
  test(`a $filter with any or all reads every child, and the parent needs one child that the visitor may read (${pipeline})`, async (t) => {
    const { found } = await site(t, { observed });
    const recorded = {
      [C('any', K)]: WITH_K,
      [C('any', N)]: '2,3,6,7,9,10,11,13,14,15',
      [C('all', K)]: '1,5',
      [C('all', N)]: '2,10',
      [`${C('any', K)} or x_code eq 'zz'`]: WITH_K,
      [`${C('all', K)} or x_code eq 'zz'`]: '1,5',
      [`${C('any', K)} or ${C('any', N)}`]: READABLE,
      [`${C('all', K)} or ${C('all', N)}`]: '1,2,5,10',
      [`${C('any', K)} or ${C('all', N)}`]: READABLE,
      [`${C('any', K)} or x_num eq 4`]: WITH_K,
      [`${C('any', K)} or x_num eq 0`]: WITH_K,
      [`${C('all', K)} or x_num eq 8`]: '1,5',
      [`not ${C('any', K)}`]: '2,10',
      [`not (${C('any', K)} or x_code eq 'zz')`]: '2,10',
      [`not ${C('all', K)}`]: '2,3,6,7,9,10,11,13,14,15',
      [`not ${C('any', K)} or x_num eq 4`]: '2,10',
      "x_children/any(c:c/x_grands/any(g:g/x_code eq 'K'))": WITH_K,
      "x_children/any(c:c/x_grands/all(g:g/x_code eq 'K'))": WITH_K,
      "x_children/all(c:c/x_grands/any(g:g/x_code eq 'K'))": '1,5',
      "x_children/all(c:c/x_grands/all(g:g/x_code eq 'K'))": '1,5',
      "x_children/any(c:c/x_code eq 'K' and c/x_grands/any(g:g/x_code eq 'K'))": WITH_K,
    };
    const answers = {};
    for (const filter of Object.keys(recorded)) answers[filter] = await found('x_parents', filter);
    assert.deepEqual(answers, recorded);
  });

  test(`a lambda around a lambda over the scoped table is refused (${pipeline})`, async (t) => {
    const { found } = await site(t, { observed });
    for (const outer of ['any', 'all'])
      for (const inner of ['any', 'all'])
        assert.equal(await found('x_tops', `x_parents/${outer}(p:p/${C(inner, K)})`), REFUSED, `${outer} ${inner}`);
  });

  test(`a $filter inside $expand asks no permission of the table of its any or all (${pipeline})`, async (t) => {
    const { expanded, findings } = await site(t, { observed });
    const recorded = {
      [C('any', K)]: '1,3,4,5,6,7,9,11,12,13,14,15',
      [`${C('any', K)} or x_code eq 'zz'`]: '1,3,4,5,6,7,9,11,12,13,14,15',
      [C('all', K)]: '1,4,5',
      [`not ${C('any', K)}`]: '0,2,8,10',
    };
    const answers = {};
    for (const filter of Object.keys(recorded)) answers[filter] = await expanded(filter);
    assert.deepEqual(answers, recorded);
    assert.ok((await findings('PERMISSION_LAMBDA_UNCHECKED')).some((entry) => entry.table === 'x_child'));
  });

  test(`$expand of the scoped children gives only those of the visitor, also with an any or all (${pipeline})`, async (t) => {
    const { list } = await site(t, { observed });
    const names = async (options) => {
      const { status, body } = await list('x_parents', { $expand: `x_children($select=x_name${options})` });
      assert.equal(status, 200);
      return body.value.flatMap((row) => row.x_children.map((child) => child.x_name)).sort();
    };
    const own = children.filter(({ visitor }) => visitor === ME);
    const named = (rows) => rows.map(({ number, code }) => `${two(number)}own${code}`).sort();
    assert.deepEqual(await names(''), named(own));
    for (const kind of ['any', 'all'])
      assert.deepEqual(
        await names(`;$filter=x_grands/${kind}(g:g/x_code eq 'K')`),
        named(own.filter(({ code }) => code === 'K')),
        kind,
      );
  });
}

test('any and not any over a many-to-many relationship test the condition and the permission on separate rows', async (t) => {
  const { found } = await site(t);
  assert.equal(await found('x_parents', `x_linked/any(o:${K})`), WITH_K);
  assert.equal(await found('x_parents', `not x_linked/any(o:${K})`), '2,10');
});

// @test-kind unproven: the hosted answers to these requests are not recorded; Mirage keeps to the rows that the visitor may read
test('a combination that is not recorded reads only the rows that the visitor may read', async (t) => {
  const either = `${C('any', K)} or x_num eq 4`;
  const cases = {
    'an Account permission': {
      permissions: [grant('x_child', 'account', { field: 'x_account' })],
      filter: either,
      rows: '4',
    },
    'a visitor who is not signed in': { signedIn: false, filter: either, rows: '4' },
    'or over a many-to-many relationship': {
      filter: `x_linked/any(o:${K}) or x_num eq 4`,
      rows: '1,3,4,5,7,9,11,13,15',
    },
    'or over two relationships': { filter: `${C('any', K)} or x_linked/any(o:${N})`, rows: READABLE },
    'a lambda around another one inside or': {
      set: 'x_tops',
      filter: `x_parents/any(p:p/${C('any', K)}) or x_num eq 4`,
      rows: '1,3,4,5,7,9,11,13,15',
    },
  };
  for (const [name, { set = 'x_parents', filter, rows, ...options }] of Object.entries(cases))
    assert.equal(await (await site(t, options)).found(set, filter), rows, name);
  assert.equal(await (await site(t)).expanded(`not ${C('all', K)}`), '0,2,3,4,6,7,8,10,11,12,14,15');
  assert.equal(await (await site(t)).expanded(`x_linked/any(o:${K})`), '1,3,5,7,9,11,13,15');
});

// @test-kind security: a read by id is not part of the recording, so its $expand tests only rows that the visitor may read
test('a $filter inside $expand asks the permission in a read by id', async (t) => {
  const { get } = await site(t);
  const parents = async (number) => {
    const { status, body } = await get(
      `x_tops(${id(`5${two(number)}`)})?$select=x_name&$expand=x_parents($select=x_name;$filter=${encodeURIComponent(C('any', K))})`,
    );
    assert.equal(status, 200);
    return body.x_parents.length;
  };
  assert.equal(await parents(4), 0);
  assert.equal(await parents(1), 1);
});
