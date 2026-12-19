// @test-kind observation: dec17-portal spare-more3-a-1797646605273 and spare-more3-b-1797646665599 (paqvilo-developer webapi-contract-parity), main phase of both runs: fetchxml-aggregate-check-order 403 90040101 naming the aggregated primary key before an unlisted groupby column, and the key alone, under observed webApiFetchAggregateKey listed; apply-plain-groupby filtered and unfiltered and apply-aggregate-without-filter 200 with one empty object per row under observed webApiApply rows-only; invented schema and data, not a replay case
import test from 'node:test';
import assert from 'node:assert/strict';
import { startPortalSite } from './portal-webapi-site-fixture.mjs';

const G = (n) => `0dec1904-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SETTINGS = { 'Webapi/x_task/enabled': 'true', 'Webapi/x_task/fields': 'x_name,x_rank' };
const state = () => ({
  mappings: {
    x_task: {
      entitySet: 'x_tasks',
      idColumn: 'x_taskid',
      nameColumn: 'x_name',
      fields: {
        x_name: { dataverseType: 'nvarchar', maxLength: 100 },
        x_rank: { dataverseType: 'int' },
        x_done: { dataverseType: 'bit' },
      },
    },
  },
  tables: {
    x_task: [
      { x_taskid: G(1), x_name: 'Task one', x_rank: 1, x_done: false },
      { x_taskid: G(2), x_name: 'Task two', x_rank: 2, x_done: true },
      { x_taskid: G(3), x_name: 'Other', x_rank: 2, x_done: false },
    ],
  },
  permissions: [{ id: 'tasks', entity: 'x_task', scope: 'global', roles: ['Member'], operations: ['read'] }],
  settings: { permissionMode: 'enforce' },
  simulator: {
    mode: 'local',
    pageMode: 'local',
    identityScope: 'configured',
    identity: { id: G(99), contactId: G(99), roles: ['Member'] },
    live: {},
    endpoints: [],
  },
});
const start = (t, observed = null) =>
  startPortalSite(t, { settings: SETTINGS, initial: state(), observed, name: 'aggregate' });
const fetchXml = (attributes) =>
  '/_api/x_tasks?fetchXml=' +
  encodeURIComponent(`<fetch aggregate="true"><entity name="x_task">${attributes}</entity></fetch>`);
const groupDone = '<attribute name="x_done" alias="done" groupby="true"/>';
const groupRank = '<attribute name="x_rank" alias="rank" groupby="true"/>';
const countKey = '<attribute name="x_taskid" alias="n" aggregate="count"/>';
const countRank = '<attribute name="x_rank" alias="n" aggregate="count"/>';
const notEnabled = (name) => ({
  code: '90040101',
  message: `Attribute ${name} in table x_task is not enabled for Web Api.`,
});

test('FetchXML aggregated attributes are checked before the other attributes, the key against the list when observed', async (t) => {
  const plain = await start(t);
  assert.equal(
    (await plain(fetchXml(groupRank + countKey))).status,
    200,
    'by default the key is counted as it is read',
  );
  assert.deepEqual(
    (await plain(fetchXml(countRank + groupDone))).json.error,
    notEnabled('x_done'),
    'an unlisted groupby column is refused',
  );
  const call = await start(t, { webApiFetchAggregateKey: 'listed', evidence: 'Invented aggregate key site' });
  for (const [attributes, refused] of [
    [groupDone + countKey, 'x_taskid'],
    [countKey + groupDone, 'x_taskid'],
    [groupDone + countRank, 'x_done'],
    [groupRank + countKey, 'x_taskid'],
    [countKey + groupRank, 'x_taskid'],
  ]) {
    const answer = await call(fetchXml(attributes));
    assert.equal(answer.status, 403, attributes);
    assert.deepEqual(answer.json.error, notEnabled(refused), attributes);
  }
  const listed = await call(fetchXml(groupRank + countRank));
  assert.equal(listed.status, 200, JSON.stringify(listed.json));
});

test('observed rows-only $apply answers one empty object per row for a plain groupby or aggregate', async (t) => {
  const grouped = await (await start(t))('/_api/x_tasks?$apply=groupby((x_rank))');
  assert.deepEqual(
    grouped.json.value.map((row) => row.x_rank),
    [1, 2],
    'by default a plain groupby groups',
  );
  const call = await start(t, { webApiApply: 'rows-only', evidence: 'Invented rows-only $apply site' });
  for (const [route, rows] of [
    ["/_api/x_tasks?$apply=filter(startswith(x_name,'Task'))/groupby((x_rank))", 2],
    ['/_api/x_tasks?$apply=groupby((x_rank))', 3],
    ['/_api/x_tasks?$apply=aggregate($count as n)', 3],
  ]) {
    const answer = await call(route);
    assert.equal(answer.status, 200, JSON.stringify(answer.json));
    assert.deepEqual(
      answer.json.value,
      Array.from({ length: rows }, () => ({})),
      route,
    );
    assert.match(answer.json['@odata.context'], /#x_tasks\(x_name,x_rank\)$/, route);
  }
  const unlisted = await call('/_api/x_tasks?$apply=groupby((x_done))');
  assert.deepEqual(unlisted.json.error, notEnabled('x_done'));
});
