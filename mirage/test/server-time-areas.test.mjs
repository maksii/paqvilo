// @test-kind contract: moved time and moved dates in a running organization: history, duplicate rules, expiring rows, rollups and shared sites (mirage/docs/time.md); a local feature without a hosted counterpart
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../api.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { adminCaller } from './support/admin-hosts.mjs';
import { packStateFixture, contoso, contactId } from './fixtures/pack-state.mjs';
import { date, guid, table } from './support/record-dates-store.mjs';
import { accessToken, inventedSecret } from './support/signed-in-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000d1';
const SECRET = 'SIM_TIME_AREAS_SECRET';
const START = '2026-12-10T12:00:00Z';
const CASE = guid(1);
const lookup = (...targets) => ({ dataverseType: 'lookup', targets });
const latest =
  '<fetch aggregate="true"><entity name="x_step"><attribute name="x_when" aggregate="max" alias="latest"/>' +
  '<filter type="and"><condition attribute="x_caseid" operator="eq" value="{id}"/></filter></entity></fetch>';
const MAPPINGS = {
  x_case: table('x_case', {
    createdon: date(),
    x_latest: { ...date(), columnMetadata: { sourceType: 2, formulaDefinition: latest } },
    x_latest_state: { dataverseType: 'int' },
    x_latest_date: date(),
  }),
  x_step: table(
    'x_step',
    { x_when: date(), x_caseid: lookup('x_case') },
    { relationships: { x_caseid: { entity: 'x_case', from: 'x_caseid', to: 'x_caseid', many: false } } },
  ),
  x_log: table(
    'x_log',
    { partitionid: { dataverseType: 'nvarchar' }, ttlinseconds: { dataverseType: 'int' }, modifiedon: date() },
    { tableType: 'Elastic' },
  ),
};
const ofCase = { id: CASE, logical_name: 'x_case' };
const TABLES = {
  x_case: [{ x_caseid: CASE, x_name: 'Case', createdon: '2026-12-01T08:00:00Z' }],
  x_step: [
    {
      x_stepid: guid(11),
      x_name: 'First',
      x_caseid: { id: CASE, logical_name: 'x_case' },
      x_when: '2026-12-02T08:00:00Z',
    },
    {
      x_stepid: guid(12),
      x_name: 'Second',
      x_caseid: { id: CASE, logical_name: 'x_case' },
      x_when: '2026-12-03T08:00:00Z',
    },
  ],
  x_log: [],
};

async function organization(t, tables = {}) {
  inventedSecret(t, SECRET);
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'time-areas-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const pack = {
    ...contoso(),
    presets: () => ({
      base: {
        name: 'Base',
        description: 'Rows',
        mappings: MAPPINGS,
        tables: structuredClone({ ...TABLES, ...tables }),
      },
    }),
  };
  const sim = await createSimulator({
    runtime: { kind: 'dataverse-api' },
    projectRoot: root,
    packs: [pack],
    preset: 'base',
    port: 0,
    watch: false,
    time: { server: { at: START, frozen: true }, tokens: 'real' },
    dataverse: {
      enabled: true,
      tls: false,
      tds: { enabled: false },
      applications: [
        { appId: APP, displayName: 'Client', secretEnvironmentVariable: SECRET, roles: ['System Administrator'] },
      ],
    },
  });
  ownedFixture(t).add(() => sim.close());
  const authorization = `Bearer ${await accessToken(sim.dataverse, APP, SECRET)}`;
  const api = async (method, url, { body, headers = {} } = {}) => {
    const response = await fetch(`${sim.dataverse.origin}/api/data/v9.2/${url}`, {
      method,
      headers: { authorization, 'content-type': 'application/json', prefer: 'return=representation', ...headers },
      body: body && JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  const row = (name, id) => sim.store.tableRows(name).find((item) => item[`${name}id`] === id);
  return { sim, api, row };
}

test('SLA instances and queue items follow the record, and undo brings both back', async (t) => {
  const sla = { slakpiinstanceid: guid(31), name: 'First answer', regarding: ofCase };
  const { sim, row } = await organization(t, {
    slakpiinstance: [{ ...sla, createdon: '2026-12-01T08:00:00Z', failuretime: '2026-12-02T08:00:00Z' }],
    queueitem: [{ queueitemid: guid(32), title: 'Case', objectid: ofCase, enteredon: '2026-12-01T09:00:00Z' }],
  });
  const seen = () => [
    row('x_case', CASE).createdon,
    row('slakpiinstance', guid(31)).failuretime,
    row('queueitem', guid(32)).enteredon,
  ];
  const before = seen();
  const { change } = await sim.time.records({ tables: ['x_case'], shift: '+7d' });
  assert.deepEqual(seen(), ['2026-12-08T08:00:00Z', '2026-12-09T08:00:00Z', '2026-12-08T09:00:00Z']);
  assert.deepEqual(
    change.records.tables
      .filter(({ history }) => history)
      .map((item) => item.table)
      .toSorted(),
    ['queueitem', 'slakpiinstance'],
  );
  await sim.time.undo();
  assert.deepEqual(seen(), before);
  await sim.time.records({ tables: ['x_case'], shift: '+7d', history: false });
  assert.deepEqual(seen(), ['2026-12-08T08:00:00Z', ...before.slice(1)]);
});

test('a duplicate rule on a date compares the moved date', async (t) => {
  const { sim, api } = await organization(t, {
    duplicaterule: [
      {
        duplicateruleid: guid(41),
        name: 'Same day',
        baseentityname: 'x_step',
        matchingentityname: 'x_step',
        statecode: 1,
        statuscode: 2,
      },
    ],
    duplicaterulecondition: [
      {
        duplicateruleconditionid: guid(42),
        regardingobjectid: guid(41),
        baseattributename: 'x_when',
        matchingattributename: 'x_when',
        operatorcode: 3,
      },
    ],
  });
  const create = async (day) => {
    const { status } = await api('POST', 'x_steps', {
      body: { x_name: 'New', x_when: `${day}T18:00:00Z` },
      headers: { 'MSCRM.SuppressDuplicateDetection': 'false' },
    });
    return status;
  };
  assert.equal(await create('2026-12-03'), 412);
  // The move itself is an operation of the platform: a duplicate rule does not stop it.
  await sim.time.records({ tables: ['x_step'], shift: '+10d' });
  assert.equal(await create('2026-12-13'), 412, 'the new day is taken');
  assert.equal(await create('2026-12-03'), 201, 'the old day is free');
});

test('a row of an elastic table expires with the server time, and by a move back of its date', async (t) => {
  const { sim, api, row } = await organization(t);
  const create = async (name) => {
    const { status, body } = await api('POST', 'x_logs', { body: { x_name: name, ttlinseconds: 7200 } });
    assert.equal(status, 201, JSON.stringify(body));
    return body.x_logid;
  };
  const status = async (id) => (await api('GET', `x_logs(${id})`)).status;
  const first = await create('First');
  await sim.time.advance('1h');
  assert.equal(await status(first), 200);
  const second = await create('Second');
  await sim.time.advance('1h');
  assert.deepEqual([await status(first), await status(second)], [404, 200]);
  await sim.time.set(START, { frozen: true });
  assert.equal(await status(first), 404, 'what expired does not come back');
  assert.ok(row('x_log', second));
  await sim.time.records({ tables: ['x_log'], shift: '-1d' });
  assert.equal(await status(second), 404);
});

test('the hourly rollup job of an advance counts moved dates', async (t) => {
  const { sim, api, row } = await organization(t);
  const value = () => row('x_case', CASE).x_latest;
  await sim.time.advance('1h');
  const calculate = new URLSearchParams({
    '@target': JSON.stringify({ '@odata.id': `x_cases(${CASE})` }),
    '@field': "'x_latest'",
  });
  assert.equal((await api('GET', `CalculateRollupField(Target=@target,FieldName=@field)?${calculate}`)).status, 200);
  assert.equal(value(), '2026-12-03T08:00:00Z');
  await sim.time.records({ tables: ['x_step'], shift: '+2d' });
  assert.equal(value(), '2026-12-03T08:00:00Z', 'the platform calculates it, so it does not move with the records');
  await sim.time.advance('1h');
  assert.equal(value(), '2026-12-05T08:00:00Z');
  assert.equal(row('x_case', CASE).x_latest_date.slice(0, 16), '2026-12-10T14:00');
});

test('the sites of a shared organization have one time, and each refuses to replace the state during an advance', async (t) => {
  const { root, start } = await packStateFixture(t);
  const sibling = path.join(root, 'sibling');
  await fs.cp(path.join(root, 'portal'), sibling, { recursive: true });
  await fs.writeFile(
    path.join(sibling, 'website.yml'),
    'adx_name: Fabrikam\nadx_websiteid: 22222222-2222-4222-8222-222222222222\n',
  );
  const page = path.join(sibling, 'web-pages', 'home', 'Home.webpage.yml');
  const text = await fs.readFile(page, 'utf8');
  await fs.writeFile(page, text.replace(/webpageid: .*/, 'webpageid: 55555555-5555-4555-8555-555555555555'));
  const contacts = [{ contactid: contactId(1), fullname: 'Contact 1', createdon: '2026-12-01T08:00:00Z' }];
  const pack = contoso();
  const { base } = pack.presets();
  const app = await start(
    { ...pack, presets: () => ({ base: { ...base, tables: { contact: contacts } } }) },
    { time: { server: { at: START, frozen: true } }, additionalPortals: [{ sourceDir: sibling, port: 0 }] },
  );
  const [second] = app.additionalPortals;
  const call = adminCaller(second);
  await second.time.shift('+1d');
  assert.equal(app.time.status().server, '2026-12-11T12:00:00.000Z');
  await app.time.records({ tables: ['contact'], shift: '+3d' });
  assert.equal((await call('GET', '/api/time')).body.records.active, 1);
  assert.equal(second.store.tableRows('contact')[0].createdon, '2026-12-04T08:00:00Z');

  let release, begun;
  const reached = new Promise((resolve) => (begun = resolve)),
    released = new Promise((resolve) => (release = resolve));
  app.store.scheduler.schedule(() => (begun(), released), 60_000);
  const advance = app.time.advance('1h');
  await reached;
  const refused = await call('POST', '/api/reset', { body: {} });
  assert.deepEqual([refused.status, refused.body.error.code], [409, 'TimeAdvancing']);
  release();
  await advance;
  assert.equal((await call('POST', '/api/reset', { body: {} })).status, 200);
  assert.deepEqual([app.time.status().server, app.time.status().records.active], ['2026-12-10T12:00:00.000Z', 0]);
});
