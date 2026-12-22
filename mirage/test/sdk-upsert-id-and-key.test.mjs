// @test-kind observation: recorded 2026-12-22, two runs: an SDK Upsert and Update whose Target carries an Id and key values, over SOAP and through a plug-in's IOrganizationService
// The key names the row; an Id and a key that do not go together are refused, and nothing is written.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { DataStore, emptyState } from '../lib/data.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { createOrganizationRuntime } from '../lib/dataverse-organization.mjs';
import { dispatchSdkCall } from '../lib/plugin-clr.mjs';
import { sdkFault } from '../lib/plugin-sdk-messages.mjs';
import { localOrganizationService } from '../lib/local-organization-service.mjs';
import { entity as soapEntity, faultText, soapSession, text } from './support/soap-session.mjs';
import { entityXml } from './support/solution-web-api.mjs';

const ROW = (n) => `7b000000-0000-0000-0000-00000000000${n}`;

const label = (value) => `<displaynames><displayname description="${value}" languagecode="1033"/></displaynames>`;
const MISSING = 'A record with the specified key values does not exist in x_key entity';
const DUPLICATE =
  'Entity Key Code key violated. A record with the same value for Code already exists. A duplicate record cannot be created. Select one or more unique values and try again.';

// Each case: the Target's Id and key value, then the answer { created, id } or { code, message } and the rows after it.
const BEFORE = [
  ['A', 'one', ROW(1)],
  ['B', 'two', ROW(2)],
];
const CASES = {
  'both name a row': {
    target: [ROW(1), 'B'],
    answer: { created: false, id: ROW(2) },
    rows: [BEFORE[0], ['B', 'written', ROW(2)]],
  },
  'only the Id names a row': {
    target: [ROW(1), 'C'],
    answer: { code: '0x80060891', message: MISSING },
    rows: BEFORE,
  },
  'only the key names a row': {
    target: [ROW(3), 'B'],
    answer: { code: '0x80060892', message: DUPLICATE },
    rows: BEFORE,
  },
  'neither names a row': {
    target: [ROW(3), 'C'],
    answer: { created: true, id: ROW(3) },
    rows: [...BEFORE, ['C', 'written', ROW(3)]],
  },
};

const signed = (code) => `0x${(Number(code) >>> 0).toString(16).padStart(8, '0')}`;

async function overSoap(t) {
  const session = await soapSession({
    files: {
      'Entities/x_key/Entity.xml': entityXml({
        table: 'x_key',
        set: 'x_keys',
        name: 'x_name',
        attributes: [
          ['x_name', 'nvarchar', '<MaxLength>200</MaxLength>'],
          ['x_code', 'nvarchar', `<MaxLength>200</MaxLength>${label('Code')}`],
        ],
      }).replace(
        '</entity>',
        `<EntityKeys><EntityKey Name="x_CodeKey"><LogicalName>x_codekey</LogicalName>${label('Code key')}` +
          '<EntityKeyAttributes><AttributeName>x_code</AttributeName></EntityKeyAttributes></EntityKey></EntityKeys></entity>',
      ),
    },
  });
  ownedFixture(t).add(() => session.close());
  for (const [x_code, x_name, x_keyid] of BEFORE)
    assert.equal((await session.call('x_keys', { method: 'POST', body: { x_keyid, x_code, x_name } })).status, 204);
  return {
    async send(message, [id, code]) {
      const target = soapEntity('x_key', { x_name: text('written') }, { id, keys: { x_code: text(code) } });
      const { status, xml } = await session.execute(message, { Target: target });
      if (status !== 200) return { code: signed(/<ErrorCode>(-?\d+)/.exec(xml)[1]), message: faultText(xml) };
      return message === 'Update'
        ? {}
        : {
            created: /RecordCreated<\/b:key><b:value[^>]*>(\w+)/.exec(xml)[1] === 'true',
            id: /<a:Id>([^<]*)/.exec(xml)[1],
          };
    },
    rows: async () =>
      (await session.call('x_keys?$orderby=x_code&$select=x_code,x_name')).body.value.map((row) => [
        row.x_code,
        row.x_name,
        row.x_keyid,
      ]),
  };
}

async function throughPlugin(t) {
  const state = emptyState();
  state.mappings.x_item = { entitySet: 'x_items', idColumn: 'x_itemid' };
  state.mappings.x_key = {
    entitySet: 'x_keys',
    idColumn: 'x_keyid',
    fields: { x_code: { dataverseType: 'nvarchar', labels: { 1033: 'Code' } } },
    alternateKeys: [{ name: 'x_codekey', attributes: ['x_code'], labels: { 1033: 'Code key' } }],
  };
  state.tables.x_item = [];
  state.tables.x_key = BEFORE.map(([x_code, x_name, x_keyid]) => ({ x_keyid, x_code, x_name }));
  const store = await new DataStore({ state }).init();
  const organization = await createOrganizationRuntime({ store, settings: dataverseSettings({ enabled: true }) });
  ownedFixture(t).add(() => organization.close());
  const userId = store.tableRows('systemuser').find((row) => row.fullname === 'SYSTEM').systemuserid;
  const profile = { userId, evidence: 'Invented calling step', grants: [] };
  let request;
  store.setPluginPipeline(
    (context) => {
      if (context.stage === 20) request?.();
    },
    (context) => context.entity === 'x_item' && context.operation === 'create',
  );
  const caller = localOrganizationService(store, {
    ...profile,
    grants: [{ entity: 'x_item', operations: ['create'] }],
  });
  return {
    async send(message, [id, code]) {
      let answer;
      const Target = {
        $type: 'Entity',
        logicalName: 'x_key',
        id,
        attributes: { x_name: 'written' },
        keyAttributes: { x_code: code },
      };
      request = () => {
        try {
          const response = dispatchSdkCall({
            store,
            profile,
            sdkParentContext: { $type: 'ExecutionContext', values: { MessageName: 'Create', Stage: 20, Depth: 1 } },
            message: {
              method: 'Execute',
              userId: null,
              arguments: [
                {
                  $type: 'OrganizationRequest',
                  requestName: message,
                  parameters: { $type: 'ParameterCollection', values: { Target } },
                },
              ],
            },
          });
          answer =
            message === 'Update' ? {} : { created: response.results.RecordCreated, id: response.results.Target.id };
        } catch (error) {
          const fault = sdkFault(error);
          answer = { code: signed(fault.errorCode), message: fault.message };
        }
      };
      // A step that catches the refusal of a duplicate key still loses its transaction.
      await store.transact(() => store.withOperationContext(() => caller.create('x_item', {}))).catch(() => {});
      return answer;
    },
    rows: async () =>
      store
        .tableRows('x_key')
        .map((row) => [row.x_code, row.x_name, row.x_keyid])
        .sort(([a], [b]) => a.localeCompare(b)),
  };
}

for (const [entry, open] of Object.entries({ SOAP: overSoap, 'a plug-in': throughPlugin })) {
  for (const [name, { target, answer, rows }] of Object.entries(CASES))
    test(`${entry}: an Upsert with an Id and a key, ${name}`, async (t) => {
      const service = await open(t);
      assert.deepEqual(await service.send('Upsert', target), answer);
      assert.deepEqual(await service.rows(), rows);
    });

  test(`${entry}: an Update with an Id and a key changes the key's row`, async (t) => {
    const service = await open(t);
    assert.deepEqual(await service.send('Update', [ROW(1), 'B']), {});
    assert.deepEqual(await service.rows(), CASES['both name a row'].rows);
  });
}
