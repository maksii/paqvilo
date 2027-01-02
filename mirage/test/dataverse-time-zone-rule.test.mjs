// @test-kind observation: recorded 2027-01-01 through the Dataverse Web API, two runs in each of two hosted environments, on rows of a custom table with date columns of every behaviour; the writing user had the time zone Chisinau (rule version 0) in one and UTC (4) in the other. Names and ids are invented
// timezoneruleversionnumber is the rule version of the time zone of the user who writes a date column of the table itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../lib/data.mjs';
import { pluginCatalogue } from '../lib/exported-plugins.mjs';
import { createOrganizationBackend } from '../lib/organization-backend.mjs';
import { timeZoneRuleVersion } from '../lib/time-zone-rule-versions.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { jsonRequests, signedInDataverse } from './support/signed-in-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000e1';
const SECRET = 'PAQVILO_TIME_ZONE_RULE_TEST_SECRET';
const SEEDED = '20000000-0000-4000-8000-0000000000e1';
const RULE = 'timezoneruleversionnumber';
const date = (dateTimeBehavior) => ({ dataverseType: 'datetime', dateTimeBehavior });
const ALL = {
  x_local: '2026-07-04T08:00:00Z',
  x_localday: '2026-07-04',
  x_day: '2026-07-04',
  x_plain: '2026-07-04T08:00:00Z',
};
const EMPTY = Object.fromEntries(Object.keys(ALL).map((name) => [name, null]));

async function start(t, timeZoneCode) {
  const state = emptyState();
  state.mappings.x_item = {
    logicalName: 'x_item',
    entitySet: 'x_items',
    idColumn: 'x_itemid',
    nameColumn: 'x_name',
    userConfigured: true,
    fields: {
      x_name: { dataverseType: 'nvarchar' },
      x_local: date('UserLocal'),
      x_localday: { ...date('UserLocal'), format: 'DateOnly' },
      x_day: date('DateOnly'),
      x_plain: date('TimeZoneIndependent'),
    },
  };
  state.tables.x_item = [{ x_itemid: SEEDED, x_name: 'seeded', x_local: ALL.x_local }];
  const client = await signedInDataverse(t, { app: APP, secret: SECRET, state });
  const send = jsonRequests(client);
  const ok = async (...request) => {
    const answer = await send(...request);
    assert.ok(answer.status < 300, answer.text);
    return answer;
  };
  const setZone = async (timezonecode) => {
    const me = (await ok('GET', 'WhoAmI')).json.UserId;
    await ok('PATCH', `usersettingscollection(${me})`, { timezonecode });
  };
  if (timeZoneCode !== undefined) await setZone(timeZoneCode);
  const versionOf = async (id) => (await ok('GET', `x_items(${id})?$select=${RULE}`)).json[RULE];
  const create = async (body) =>
    (await ok('POST', 'x_items', { x_name: 'row', ...body }, { Prefer: 'return=representation' })).json;
  const update = (id, body) => ok('PATCH', `x_items(${id})`, body);
  return { ...client, ok, setZone, versionOf, create, update };
}

for (const [zone, code, version] of [
  ['Chisinau', 115, 0],
  ['UTC', 92, 4],
])
  test(`a user with the time zone ${zone} stores rule version ${version} with a date, and none without`, async (t) => {
    const { create, update, versionOf } = await start(t, code);
    const stored = async (body) => {
      const row = await create(body);
      assert.equal(await versionOf(row.x_itemid), row[RULE]);
      return row[RULE];
    };
    assert.equal(await stored({}), null);
    for (const [name, value] of Object.entries(ALL)) assert.equal(await stored({ [name]: value }), version, name);
    assert.equal(await stored({ x_local: '2026-01-04T08:00:00Z' }), version, 'a date in winter');
    assert.equal(await stored(ALL), version);
    assert.equal(await stored({ [RULE]: 7 }), 7);
    assert.equal(await stored({ [RULE]: 7, x_local: ALL.x_local }), 7);

    const { x_itemid: id } = await create({});
    await update(id, { x_local: ALL.x_local });
    assert.equal(await versionOf(id), version);
    const { x_itemid: filled } = await create(ALL);
    await update(filled, EMPTY);
    assert.equal(await versionOf(filled), version);
  });

// @test-kind contract: an application user has no settings row locally and so has UTC, as the application users of the recorded environments have
test('a user without settings has the version of UTC', async (t) => {
  const { create } = await start(t);
  assert.equal((await create({ x_day: ALL.x_day }))[RULE], 4);
});

// @test-kind unproven: one user with two zones after each other, a second user's write, bulk requests and a zone other than UTC and Chisinau are not recorded on rows; they follow the recorded rule, and a zone whose rules have different versions gets the version of UTC
test('a later date is stored with the zone that its writer has then', async (t) => {
  const { create, update, versionOf, setZone, ok, store } = await start(t, 92);
  const { x_itemid: id } = await create({ x_day: ALL.x_day });
  await setZone(115);
  await update(id, { x_name: 'another column' });
  assert.equal(await versionOf(id), 4);
  await update(id, { x_day: '2026-07-05' });
  assert.equal(await versionOf(id), 0);

  const type = 'Microsoft.Dynamics.CRM.x_item';
  const targets = [
    { '@odata.type': `#${type}`, x_name: 'bulk', x_plain: ALL.x_plain },
    { '@odata.type': `#${type}`, x_name: 'bulk without a date' },
  ];
  const { Ids } = (await ok('POST', 'x_items/Microsoft.Dynamics.CRM.CreateMultiple', { Targets: targets })).json;
  assert.deepEqual([await versionOf(Ids[0]), await versionOf(Ids[1])], [0, null]);

  // Taipei has one rule, of version 1. The rules of Samoa have different versions.
  await setZone(220);
  assert.equal((await create({ x_day: ALL.x_day }))[RULE], 1);
  await setZone(1);
  assert.equal((await create({ x_day: ALL.x_day }))[RULE], 4);

  // A seeded row with a date has no stored version: it reads as the one of UTC, and another column does not change that.
  await setZone(115);
  assert.equal(await versionOf(SEEDED), 4);
  await update(SEEDED, { x_name: 'renamed' });
  assert.equal(store.tableRows('x_item').find((row) => row.x_itemid === SEEDED)[RULE], 4);
  assert.equal(await versionOf(SEEDED), 4);
});

// @test-kind tooling: guards the generated table; the captures it comes from are private, so their hashes and the way to generate it again are in the module
test('the generated table holds 88 time zones, and a zone whose rules differ gets the version of UTC', () => {
  const counts = {};
  for (let code = 0; code <= 310; code += 1) {
    const version = timeZoneRuleVersion(code);
    counts[version] = (counts[version] ?? 0) + 1;
  }
  // Every code outside the table has the 4 of UTC, and UTC is the only zone of the table with a 4: 87 others and UTC.
  const { 4: ofUtc, ...others } = counts;
  assert.deepEqual(others, { 0: 57, 1: 1, 6: 1, 7: 3, 17: 3, 22: 4, 24: 12, 26: 1, 27: 1, 33: 1, 53: 3 });
  assert.equal(ofUtc, 311 - 87);
  assert.deepEqual([92, 115, 220, 303].map(timeZoneRuleVersion), [4, 0, 1, 33]);
  // Pacific Time has several rules, all of version 0. The rules of Samoa and Baja California have different versions.
  assert.deepEqual([4, 1, 5].map(timeZoneRuleVersion), [0, 4, 4]);
});

// @test-kind unproven: a date that a PreOperation step fills is not recorded; the row that the write stores has a date, so it follows the recorded rule
test('a date that a PreOperation step fills counts as a date of the write', async (t) => {
  const { create, update, versionOf, store } = await start(t, 115);
  const step = (message, n) => ({
    id: `30000000-0000-4000-8000-0000000000e${n}`,
    name: `Invented ${message}`,
    entity: 'x_item',
    message,
    stage: 20,
    enabled: true,
    rank: 1,
    mode: 0,
    typeName: 'Contoso.Dates',
    assemblyId: 'contoso',
    supportedDeployment: 0,
    filteringAttributes: [],
    images: [],
  });
  let values = {};
  const handlers = new Map([['Contoso.Dates', () => ({ target: values })]]);
  const plugins = { steps: [step('Create', 1), step('Update', 2)] };
  const backend = await createOrganizationBackend({
    store,
    handlers,
    items: () => pluginCatalogue({ plugins, handlers, overrides: {}, uploadedAssemblies: 'placeholder' }),
    diagnostic: () => {},
    operations: () => [],
    workflows: () => new Map(),
    identities: () => new Map(),
  });
  ownedFixture(t).add(() => backend.close());
  const { x_itemid: bare } = await create({});
  assert.equal(await versionOf(bare), null);
  values = { x_plain: ALL.x_plain };
  assert.equal((await create({}))[RULE], 0);
  await update(bare, { x_name: 'renamed' });
  assert.equal(await versionOf(bare), 0);
});
