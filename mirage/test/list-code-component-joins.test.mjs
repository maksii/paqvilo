// @test-kind security+observation: recorded 2026-12-24 on a Power Pages site, two runs: the grid requests of a dataset code component on a list whose view has an outer link to another table; invented rows and names
import test from 'node:test';
import assert from 'node:assert/strict';
import { joinedViewSite, join, view } from './support/joined-view-site.mjs';

const cases = view(join('x_case'));
const site = (t) => joinedViewSite(t, { views: { cases }, codeComponent: true });
const all = ['F1/X1', 'F2/X3', 'F3'];
const filtered = (condition) => `<filter type="and"><condition ${condition} operator="eq" value="X3" /></filter>`;

test('the code component of a list shows the joined value of a row that the visitor may not read', async (t) => {
  const { component } = await site(t);
  const listed = await component('cases');
  assert.deepEqual([listed.status, listed.rows], [200, all]);
});

test('a filter of the code component by the joined column of the link finds the foreign rows', async (t) => {
  const { component } = await site(t);
  const found = await component('cases', { pcfFilter: filtered('entityname="j" attribute="x_name"') });
  assert.deepEqual([found.status, found.rows, found.count], [200, ['F2/X3'], 1]);
});

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: a filter that names the joined column as "alias.column" answers 500 with the platform's message
test('a filter of the code component by the "alias.column" name of a joined column answers 500', async (t) => {
  const { component } = await site(t);
  const refused = await component('cases', { pcfFilter: filtered('attribute="j.x_name"') });
  assert.deepEqual(
    [refused.status, refused.body],
    [
      500,
      {
        InternalServerError: 500,
        Message:
          "'x_ref' entity doesn't contain attribute with Name = 'j.x_name' and NameMapping = 'Logical' (look up attribute by name is case-sensitive)",
      },
    ],
  );
});

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: a sort by the joined column sends the view without any order
test('a sort of the code component by a joined column sends no order', async (t) => {
  const { component } = await site(t);
  const sorted = await component('cases', { sortExpression: 'j.x_name DESC' });
  assert.deepEqual([sorted.status, sorted.rows], [200, all]);
  assert.doesNotMatch(sorted.sent, /<order\b/);
});
