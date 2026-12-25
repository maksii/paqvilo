// @test-kind contract: what reads records after a move of their dates (mirage/docs/time.md); a local feature without a hosted counterpart
import test from 'node:test';
import assert from 'node:assert/strict';
import { createChangeLog } from '../lib/dataverse-changes.mjs';
import { EXTENSION } from '../lib/dataverse-rollup.mjs';
import { createRecordDates } from '../lib/record-dates.mjs';
import { checkMove } from '../lib/simulation-settings.mjs';
import { createTimeCalendar } from '../lib/time-calendar.mjs';
import { contractModuleFixture } from './contract-module-fixture.mjs';
import { date, guid, NOW, openDates, requests } from './support/record-dates-store.mjs';

const PARENT = guid(1);
const latest =
  '<fetch aggregate="true"><entity name="x_child"><attribute name="x_when" aggregate="max" alias="latest"/>' +
  '<filter type="and"><condition attribute="x_parentid" operator="eq" value="{id}"/></filter></entity></fetch>';

async function organization(t) {
  const fixture = await contractModuleFixture(t, {
    extension: EXTENSION,
    mappings: {
      x_parent: {
        logicalName: 'x_parent',
        entitySet: 'x_parents',
        idColumn: 'x_parentid',
        fields: {
          x_latest: { ...date(), columnMetadata: { sourceType: 2, formulaDefinition: latest } },
          x_latest_state: { dataverseType: 'int' },
          x_latest_date: date(),
        },
      },
      x_child: {
        logicalName: 'x_child',
        entitySet: 'x_children',
        idColumn: 'x_childid',
        changeTrackingEnabled: true,
        fields: { x_when: date(), x_other: date(), x_parentid: { dataverseType: 'lookup', targets: ['x_parent'] } },
        relationships: { x_parentid: { entity: 'x_parent', from: 'x_parentid', to: 'x_parentid', many: false } },
      },
    },
    tables: {
      x_parent: [{ x_parentid: PARENT }],
      x_child: [11, 12].map((number, index) => ({
        x_childid: guid(number),
        x_parentid: PARENT,
        x_when: `2026-11-0${index + 1}T08:00:00Z`,
        x_other: '2026-11-01T00:00:00Z',
      })),
    },
  });
  const { store } = fixture;
  const dates = createRecordDates({ store, calendar: createTimeCalendar({ zone: null }) });
  const step = (run) => store.transact(run, { tracked: true, cloneResult: false });
  return {
    ...fixture,
    apply: (move) => step(() => dates.apply([checkMove(move)], { now: NOW })),
    undo: () => step(() => dates.undo()),
  };
}

test('a query, an ETag and a delta answer the moved dates', async (t) => {
  const { request, json, apply } = await organization(t);
  const tracked = await json(
    await request('GET', '/x_children?$select=x_when', null, { prefer: 'odata.track-changes' }),
    200,
  );
  const etag = tracked.value[0]['@odata.etag'];
  const late = '/x_children?$select=x_childid&$filter=x_when gt 2026-11-05T00:00:00Z';
  assert.equal((await json(await request('GET', late), 200)).value.length, 0);
  await apply({ tables: ['x_child'], ids: [guid(12)], columns: ['x_when'], shift: '+7d' });
  assert.deepEqual(
    (await json(await request('GET', late), 200)).value.map((row) => row.x_childid),
    [guid(12)],
  );
  const link = tracked['@odata.deltaLink'];
  const delta = await json(await request('GET', link.slice(link.indexOf('/x_children'))), 200);
  assert.deepEqual(
    delta.value.map((row) => [row.x_childid, row.x_when]),
    [[guid(12), '2026-11-09T08:00:00Z']],
  );
  // An open page that read the row before the move cannot write over it.
  const other = tracked.value.find((row) => row.x_childid === guid(12))['@odata.etag'];
  assert.equal(
    (await request('PATCH', `/x_children(${guid(12)})`, { x_other: null }, { 'if-match': other })).status,
    412,
  );
  assert.equal(
    (await request('PATCH', `/x_children(${guid(11)})`, { x_other: null }, { 'if-match': etag })).status < 300,
    true,
  );
});

test('a rollup over a moved column is stale, one over other columns is not', async (t) => {
  const { api, request, json, apply, undo } = await organization(t);
  const query = new URLSearchParams({
    '@target': JSON.stringify({ '@odata.id': `x_parents(${PARENT})` }),
    '@field': "'x_latest'",
  });
  const calculate = async () =>
    (await json(await request('GET', `/CalculateRollupField(Target=@target,FieldName=@field)?${query}`), 200)).x_latest;
  const stale = () => api.rollups.isStale('x_parent', PARENT, 'x_latest');
  assert.equal(await calculate(), '2026-11-02T08:00:00Z');
  assert.equal(stale(), false);
  await apply({ tables: ['x_child'], columns: ['x_other'], shift: '+1d' });
  assert.equal(stale(), false);
  await apply({ tables: ['x_child'], columns: ['x_when'], shift: '+1d' });
  assert.equal(stale(), true);
  assert.equal(await calculate(), '2026-11-03T08:00:00Z');
  await undo();
  assert.equal(stale(), true);
  assert.equal(await calculate(), '2026-11-02T08:00:00Z');
});

test('a move of more rows than the change log holds asks readers for a full sync', async () => {
  const { store, apply } = await openDates({
    tables: { x_request: requests(20, () => ({ x_duedate: '2026-11-10' })) },
  });
  const log = createChangeLog(store, { limit: 10, clock: () => NOW });
  await apply({ tables: ['x_request'], ids: [guid(1), guid(2)], shift: '+1d' });
  const { revision } = log.parse(log.token());
  await apply({ tables: ['x_request'], ids: [guid(3)], shift: '+1d' });
  assert.deepEqual(await log.since('x_request', revision), { changed: [guid(3)], deleted: [] });
  const token = log.token();
  await apply({ shift: '+1d' });
  assert.throws(() => log.parse(token), /Please perform a full sync/);
  log.close();
  assert.equal(store.restampListeners.size, 0);
});

test('caches see a new revision after a move and after its undo', async () => {
  const { store, apply, undo } = await openDates({
    tables: { x_request: requests(1, () => ({ x_duedate: '2026-11-10' })) },
  });
  const seen = [store.dataRevision()];
  await apply({ shift: '+1d' });
  seen.push(store.dataRevision());
  await undo();
  seen.push(store.dataRevision());
  assert.equal(new Set(seen).size, 3);
});
