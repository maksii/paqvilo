// @test-kind observation: recorded live 2026-12-24, two runs: Parent permissions of one table through a many-to-many relationship, each below its own Contact permission
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  braced,
  contact,
  failedCheck,
  grant,
  id,
  openPathSite,
  ref,
  refused,
} from './support/permission-path-site.mjs';

const LIST = '<fetch><entity name="x_child"><attribute name="x_name"/><order attribute="x_name"/></entity></fetch>';
const COUNT =
  '<fetch aggregate="true"><entity name="x_child"><attribute name="x_childid" alias="n" aggregate="count"/></entity></fetch>';
const INVOCATION = 'Liquid error: Exception has been thrown by the target of an invocation.';
const byFetch = (xml) => `x_children?fetchXml=${encodeURIComponent(xml)}`;
const ROWS = ['BOTH', 'R01', 'R02', 'R03', 'R04', 'R05', 'R06', 'R07', 'R08'];
const own = `x_children(${id('b1')})?$select=x_name`;
const foreign = `x_children(${id('bf')})?$select=x_name`;

/** Nine rows of the visitor's teams 1 to 7, BOTH in two of them, and one of another team; `count` paths, one for each lead. */
function openTeamSite(t, count) {
  const leads = Array.from({ length: count }, (_, index) => index + 1);
  const teams = Array.from({ length: 8 }, (_, index) => index + 1);
  const rows = [...ROWS, 'X'];
  const child = (index) => id(rows[index] === 'X' ? 'bf' : `b${index + 1}`);
  // BOTH has the teams 1 and 2, R01 to R07 one team each and R08 the seventh too. No lead is the visitor in team 8.
  const members = [[0, 1], [0, 2], ...[1, 2, 3, 4, 5, 6, 7].map((team) => [team, team]), [8, 7], [9, 8]];
  const relationship = {
    entity: 'x_team',
    from: 'x_childid',
    to: 'x_teamid',
    many: true,
    intersect: { entity: 'x_child_team', from: 'x_childid', to: 'x_teamid' },
  };
  const state = {
    mappings: {
      contact: { entitySet: 'contacts', idColumn: 'contactid' },
      x_child: { entitySet: 'x_children', idColumn: 'x_childid', nameColumn: 'x_name' },
      x_team: { entitySet: 'x_teams', idColumn: 'x_teamid', nameColumn: 'x_name' },
      x_child_team: { entitySet: 'x_child_teams', idColumn: 'x_child_teamid', isIntersect: true },
    },
    tables: {
      contact: [{ contactid: contact.id }],
      x_child: rows.map((x_name, index) => ({ x_childid: child(index), x_name })),
      x_team: teams.map((team) => ({
        x_teamid: id(`f${team}`),
        ...(team < 8 && { [`x_lead${team}`]: ref('0c', 'contact') }),
      })),
      x_child_team: members.map(([row, team], index) => ({
        x_child_teamid: id(String(20 + index)),
        x_childid: child(row),
        x_teamid: id(`f${team}`),
      })),
    },
    permissions: leads.flatMap((lead) => [
      grant(`team-${lead}`, 'x_team', 'contact', { field: `x_lead${lead}` }),
      grant(`child-${lead}`, 'x_child', 'parent', { parentPermissionId: `team-${lead}`, relationship }),
    ]),
  };
  return openPathSite(t, state, {
    columns: { x_child: 'x_childid,x_name' },
    listed: 'x_child',
    liquid: {
      rows: `{% fetchxml q %}${LIST}{% endfetchxml %}[{{ q.results.entities.size }}]`,
      one: `{% assign row = entities['x_child']['${id('b1')}'] %}[{{ row.x_name }}]`,
    },
  });
}

const names = (rows) => rows.map((row) => row.x_name);
const LISTS = ['', '&$count=true', "&$filter=x_name ne 'R02'"].map(
  (options) => `x_children?$select=x_name&$orderby=x_name${options}`,
);

test('seven many-to-many paths answer every read, and an aggregate counts each pair of their joins', async (t) => {
  const { api, text, list, findings } = await openTeamSite(t, 7);
  const [all, counted, filtered] = await Promise.all(LISTS.map(api));
  assert.deepEqual([all.status, names(all.body.value)], [200, ROWS]);
  assert.equal(counted.body['@odata.count'], 9);
  assert.deepEqual(
    names(filtered.body.value),
    ROWS.filter((name) => name !== 'R02'),
  );
  assert.equal((await api(own)).body.x_name, 'BOTH');
  assert.equal((await api(foreign)).status, 403);
  assert.deepEqual(names((await api(byFetch(LIST))).body.value), ROWS);
  // Eight rows with one team each, and 96 of the 128 pairs of BOTH.
  assert.equal((await api(byFetch(COUNT))).body.value[0].n, 104);
  assert.equal(await text('/rows/'), '[9]');
  assert.equal(await text('/one/'), '[BOTH]');
  assert.equal((await list()).body.ItemCount, 9);
  assert.deepEqual(await findings('PERMISSION_LINK_BUDGET_EXCEEDED'), []);
});

test('eight many-to-many paths have sixteen joins, so only the OData list answers', async (t) => {
  const { api, text, list } = await openTeamSite(t, 8);
  for (const read of [own, foreign]) assert.deepEqual(await api(read), failedCheck);
  for (const query of [LIST, COUNT]) assert.deepEqual(await api(byFetch(query)), refused);
  assert.equal(await text('/rows/'), `[${INVOCATION}]`);
  assert.equal(await text('/one/'), '[]');
  assert.deepEqual(await list(), {
    status: 500,
    body: { InternalServerError: 500, Message: 'Number of link entity: 16 exceed limit 15. isReport=False.' },
  });
});

test('an OData list answers with thirteen many-to-many paths and is refused with fourteen', async (t) => {
  const works = await openTeamSite(t, 13);
  for (const read of LISTS) assert.equal((await works.api(read)).status, 200, read);
  assert.deepEqual(await works.findings('PERMISSION_LINK_BUDGET_EXCEEDED'), []);
  const { api, findings } = await openTeamSite(t, 14);
  for (const read of LISTS) assert.deepEqual(await api(read), refused, read);
  const [finding] = await findings('PERMISSION_LINK_BUDGET_EXCEEDED');
  assert.deepEqual([finding.ordinaryLinks, finding.filterLinks, finding.limit], [14, 14, 27]);
});

test('an OData list sends one filter link with a join inside for each many-to-many path', async (t) => {
  const { api, observe } = await openTeamSite(t, 3);
  const sent = observe('x_child');
  const path = (lead) =>
    '<filter type="and"><link-entity name="x_child_team" to="x_childid" from="x_childid" link-type="any">' +
    '<link-entity name="x_team" to="x_teamid" from="x_teamid" link-type="inner"><filter type="and" anyallalias="x_child_team1">' +
    `<condition attribute="x_teamid" operator="not-null" /><condition attribute="x_lead${lead}" operator="eq" value="${braced}" />` +
    '</filter></link-entity></link-entity></filter>';
  assert.equal((await api(LISTS[0])).status, 200);
  assert.deepEqual(sent, [
    '<fetch distinct="false" useraworderby="true" no-lock="false" mapping="logical" page="1" count="5000"><entity name="x_child">' +
      `<attribute name="x_name" /><filter type="or"><filter type="or">${path(1)}${path(2)}</filter>${path(3)}</filter>` +
      '<order attribute="x_name" descending="false" /></entity></fetch>',
  ]);
});
