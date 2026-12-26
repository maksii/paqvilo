import assert from 'node:assert/strict';
import { test } from 'node:test';
import { grant } from './support/joined-view-site.mjs';
import { many, viewLinkSite } from './support/view-link-site.mjs';

const ALL = ['I1', 'I2', 'I3', 'I4', 'I5'];
const rows = async (answer) => (await answer).rows;
/** The rows of the list and of the subgrid of a body. */
const grids = async (site, key) => [await rows(site.list(key)), await rows(site.subgrid(key))];
const twice = (expected) => [expected, expected];

// @test-kind security+observation: recorded 2026-12-24 on a Power Pages site, two runs, for a signed-in contact: a classic list and subgrid join a table to itself without a permission filter, while the portal Web API and Liquid write the filter into the join
test('a list and a subgrid read the rows that the listed table joins from itself', async (t) => {
  const site = await viewLinkSite(t);
  const cases = {
    'self-outer': { grid: ['I1/I2', 'I2/F1', 'I3', 'I4/F2', 'I5/I1'], api: ['I1/I2', 'I2', 'I3', 'I4', 'I5/I1'] },
    'self-inner': { grid: ['I1/I2', 'I2/F1', 'I4/F2', 'I5/I1'], api: ['I1/I2', 'I5/I1'] },
    'self-filtered': { grid: ['I2/F1'], api: [] },
    'self-down': { grid: ['I1/I5', 'I2/I1', 'I3/F1', 'I4', 'I5'], api: ['I1/I5', 'I2/I1', 'I3', 'I4', 'I5'] },
  };
  for (const [key, { grid, api }] of Object.entries(cases)) {
    assert.deepEqual(await grids(site, key), twice(grid), key);
    assert.deepEqual((await site.fetchApi(key)).rows, api, `${key}, Web API`);
    assert.deepEqual(await site.liquid(key), api, `${key}, Liquid`);
  }
  const told = await site.findings('PERMISSION_VIEW_JOIN_UNCHECKED');
  assert.deepEqual([...new Set(told.map(({ table }) => table))], ['x_ref']);
});

// @test-kind security+observation: recorded 2026-12-24 on a Power Pages site, two runs, for a signed-in contact: a list and a subgrid read a many-to-many join to a table with a Contact permission or none without a filter; Liquid and the Web API filter the link of the far table and none of the intersect table
test('a list and a subgrid read both links of a many-to-many join', async (t) => {
  const site = await viewLinkSite(t);
  const cases = [
    ['case', ['I1/C1', 'I2/C2', 'I3/C2', 'I3/C3', 'I4', 'I5/C4']],
    ['none', ['I1/N1', 'I2/N2', 'I3/N2', 'I3/N3', 'I4', 'I5/N4']],
  ];
  for (const [table, outer] of cases) {
    assert.deepEqual(await grids(site, `many-outer-${table}`), twice(outer), table);
    const inner = outer.filter((row) => row !== 'I4');
    assert.deepEqual(await grids(site, `many-inner-${table}`), twice(inner), table);
  }
  const outer = ['I1/C1', 'I2', 'I3', 'I3/C3', 'I4', 'I5'];
  assert.deepEqual((await site.fetchApi('many-outer-case')).rows, outer);
  assert.deepEqual(await site.liquid('many-outer-case'), outer);
  assert.deepEqual((await site.fetchApi('many-inner-case')).rows, ['I1/C1', 'I3/C3']);
  const refused = await site.fetchApi('many-outer-none');
  assert.equal(refused.status, 403);
  assert.equal(refused.body.error.code, '90040120');
  assert.deepEqual(await site.liquid('many-outer-none'), cases[1][1]);
  const told = await site.findings('PERMISSION_VIEW_JOIN_UNCHECKED');
  assert.deepEqual([...new Set(told.map(({ table }) => table))].sort(), ['x_case', 'x_none']);
});

// @test-kind security+observation: recorded 2026-12-24 on a Power Pages site, two runs, for a signed-in contact: no lane adds a permission filter to a link with link-type="any" in a filter, to a child table or over a lookup, under a Contact permission or none
test('a list and a subgrid read the rows behind a link with link-type="any" in a filter', async (t) => {
  const site = await viewLinkSite(t);
  for (const key of ['any-child-case', 'any-row-case', 'any-child-none', 'any-row-none']) {
    assert.deepEqual(await grids(site, key), twice(['I1', 'I2']), key);
    assert.deepEqual((await site.fetchApi(key)).rows, ['I1', 'I2'], `${key}, Web API`);
    assert.deepEqual(await site.liquid(key), ['I1', 'I2'], `${key}, Liquid`);
  }
});

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs, for a signed-in contact: a view with a "not any" link in a filter makes the data request of a classic list and subgrid answer 502 with the page of the web server, while the Web API answers 400
test('a "not any" link in the filter of a view makes a list and a subgrid answer 502', async (t) => {
  const site = await viewLinkSite(t);
  for (const key of ['not-any-child-case', 'not-any-row-none'])
    for (const answer of [await site.list(key), await site.subgrid(key)]) {
      assert.equal(answer.status, 502, key);
      assert.match(answer.body, /<title>502 - Web server received an invalid response/);
    }
  const api = await site.fetchApi('not-any-child-case');
  assert.equal(api.status, 400);
  assert.equal(api.body.error.cdscode, '0x8004111c');
  const [finding] = await site.findings('PORTAL_VIEW_LINK_REFUSED');
  assert.equal(finding.table, 'x_ref');
  assert.match(finding.message, /not any/);
});

// @test-kind security+unproven: these kinds of join are recorded for a classic list and subgrid, not for entityview
test('entityview keeps the permissions of a self join, a many-to-many join and a link in a filter', async (t) => {
  const site = await viewLinkSite(t);
  const answers = {
    'self-outer': ['I1/I2', 'I2', 'I3', 'I4', 'I5/I1'],
    'many-outer-case': ['I1/C1', 'I2', 'I3/C3', 'I4', 'I5'],
    'any-child-case': ['I1'],
    'any-child-none': [],
  };
  for (const [key, expected] of Object.entries(answers))
    assert.deepEqual((await site.entityview(key)).rows.filter(Boolean), expected, key);
});

// @test-kind security+unproven: not recorded: a many-to-many join whose two links differ in type, and one under another scope
test('a many-to-many join keeps its permission in any other form', async (t) => {
  const mixed = await viewLinkSite(t, { bodies: { mixed: many('x_case', 'outer', 'inner') } });
  for (const answer of [await mixed.list('mixed'), await mixed.subgrid('mixed')])
    assert.doesNotMatch(answer.rows.join(), /C[24]/);
  const account = await viewLinkSite(t, {
    edit: (state) =>
      Object.assign(
        state.permissions.find(({ entity }) => entity === 'x_case'),
        { scope: 'account', field: 'x_account' },
      ),
  });
  assert.deepEqual(await grids(account, 'many-outer-case'), twice(ALL));
  assert.deepEqual(await grids(account, 'any-child-case'), twice([]));
});

// @test-kind security+unproven: every recording of these joins and links was made by a signed-in contact
test('a visitor who is not signed in keeps the permissions of these joins and links', async (t) => {
  const site = await viewLinkSite(t, {
    anonymous: true,
    edit: (state) => {
      state.permissions.find(({ entity }) => entity === 'x_item').roles.push('Anonymous Users');
      state.permissions.push(grant('open', 'x_ref', 'global', { roles: ['Anonymous Users'] }));
    },
  });
  // The visitor reads every x_ref here; no name of a row of x_case or x_none shows.
  const every = ['F1', 'F2', ...ALL];
  assert.deepEqual((await site.list('many-outer-case')).rows, every);
  assert.deepEqual((await site.list('many-outer-none')).rows, every);
  assert.deepEqual((await site.list('any-child-case')).rows, []);
  assert.deepEqual((await site.list('any-row-none')).rows, []);
});
