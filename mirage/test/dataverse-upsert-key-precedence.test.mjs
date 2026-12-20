// Alternate-key upsert precedence (dataverse-records.mjs upsertNow): the body's value of a key column is written even when it
// differs from the URL. A new row copies the key values the body lacks from the URL, an existing one keeps its own.
import { ownedFixture } from '../testing/owned-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { startDataverseApi } from '../lib/dataverse-api.mjs';
import { EXTENSIONS } from '../lib/dataverse-extensions.mjs';

const APP = '77777777-7777-4777-8777-777777777777';
const A = '77777777-7777-4777-8777-7777777777c1';

async function start(t, { codeType = 'nvarchar', initial } = {}) {
  const secret = `PAQVILO_UPSERT_KEYS_${process.pid}`;
  process.env[secret] = 'invented-secret';
  const state = emptyState();
  state.mappings.x_item = {
    logicalName: 'x_item',
    entitySet: 'x_items',
    idColumn: 'x_itemid',
    nameColumn: 'x_name',
    fields: { x_name: { dataverseType: 'nvarchar' }, x_code: { dataverseType: 'nvarchar' } },
    alternateKeys: [{ name: 'x_code_key', attributes: ['x_code'] }],
  };
  state.tables.x_item = [{ x_itemid: A, x_name: 'Alpha', x_code: 'A1' }];
  state.mappings.x_item.fields.x_code.dataverseType = codeType;
  if (initial) state.tables.x_item = initial;
  const store = await new DataStore({ state }).init();
  const server = await startDataverseApi({
    store,
    extensions: EXTENSIONS,
    log: () => {},
    settings: dataverseSettings({
      enabled: true,
      applications: [
        { appId: APP, displayName: 'Invented app', secretEnvironmentVariable: secret, roles: ['System Administrator'] },
      ],
    }),
  });
  ownedFixture(t).add(async () => {
    delete process.env[secret];
    await server.close();
  });
  const token = (
    await (
      await fetch(`${server.origin}/${server.tenantId}/oauth2/v2.0/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          client_id: APP,
          client_secret: 'invented-secret',
          scope: `${server.origin}/.default`,
        }),
      })
    ).json()
  ).access_token;
  const patch = async (path, body) =>
    (
      await fetch(`${server.origin}/api/data/v9.2${path}`, {
        method: 'PATCH',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    ).status;
  return { rows: () => store.state.tables.x_item.map((row) => `${row.x_name}:${row.x_code}`), patch };
}

// @test-kind observation: live December 2026 PATCH requests by key whose body names another value, another case or none.
test('an upsert that updates writes the key value its body carries and keeps the stored spelling without one', async (t) => {
  const { rows, patch } = await start(t);
  assert.equal(await patch("/x_items(x_code='a1 ')", { x_name: 'Alpha 2' }), 204);
  assert.deepEqual(rows(), ['Alpha 2:A1']);
  assert.equal(await patch("/x_items(x_code='A1')", { x_code: 'a1' }), 204);
  assert.deepEqual(rows(), ['Alpha 2:a1']);
  assert.equal(await patch("/x_items(x_code='a1')", { x_code: 'Z9' }), 204);
  assert.deepEqual(rows(), ['Alpha 2:Z9']);
  assert.equal(await patch("/x_items(x_code='Z9')", { x_code: null }), 204);
  assert.deepEqual(rows(), ['Alpha 2:null']);
});

// @test-kind observation: live December 2026 PATCH requests by a missing key whose body names another value or none.
test("an upsert that creates keeps the body's key values and copies only missing ones from the URL", async (t) => {
  const { rows, patch } = await start(t);
  assert.equal(await patch("/x_items(x_code='N1')", { x_code: 'B2', x_name: 'Beta' }), 204);
  assert.equal(await patch("/x_items(x_code='N3')", { x_name: 'Gamma' }), 204);
  assert.deepEqual(rows(), ['Alpha:A1', 'Beta:B2', 'Gamma:N3']);
});

// @test-kind unproven: the refusal follows the recorded text-key collision; typed keys have no recording.
test('native upsert-create refuses typed datetime and decimal key collisions despite differing source spellings', async (t) => {
  for (const [codeType, existing, urlKey, bodyValue] of [
    ['datetime', '2026-01-01', "x_code='2026-01-02T00:00:00Z'", '2026-01-01T02:00:00+02:00'],
    ['decimal', { value: '1.00' }, 'x_code=2', 1],
  ]) {
    await t.test(codeType, async (inner) => {
      const { rows, patch } = await start(inner, {
        codeType,
        initial: [{ x_itemid: A, x_name: 'original', x_code: existing }],
      });
      const before = rows();
      assert.equal(await patch(`/x_items(${urlKey})`, { x_name: 'must not create', x_code: bodyValue }), 412);
      assert.deepEqual(rows(), before);
    });
  }
});
