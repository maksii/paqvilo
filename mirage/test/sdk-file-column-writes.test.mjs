// @test-kind observation: recorded 2026-12-22, two runs: a value of a file column in an SDK create or update (another row's file id, an unknown id, null) answers success and changes no file, over SOAP, through a plug-in's IOrganizationService and through the service of a JavaScript handler
import test from 'node:test';
import assert from 'node:assert/strict';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { DataStore, emptyState } from '../lib/data.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { createOrganizationRuntime } from '../lib/dataverse-organization.mjs';
import { dispatchSdkCall, pluginHandlerServices } from '../lib/plugin-clr.mjs';
import { entity, faultText, soapSession, text, typed } from './support/soap-session.mjs';

const UNKNOWN = '90000000-0000-4000-8000-000000000001';

test('SOAP: a file column in a create, an update, an upsert or a bulk write is left out', async (t) => {
  const session = await soapSession();
  t.after(() => session.close());
  const upload = async (id, content) => {
    const { status } = await session.request(`x_items(${id})/x_doc`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/octet-stream', 'x-ms-file-name': 'note.txt' },
      body: Buffer.from(content),
    });
    assert.equal(status, 204);
    return (await session.call(`x_items(${id})?$select=x_doc`)).body.x_doc;
  };
  const other = await session.create({ x_name: 'other' });
  const row = await session.create({ x_name: 'row', x_code: 'row' });
  const foreign = await upload(other, 'other');
  const own = await upload(row, 'own');
  const values = {
    foreign: typed('e:guid', foreign),
    unknown: typed('e:guid', UNKNOWN),
    null: '<b:value i:nil="true"/>',
  };
  for (const [name, x_doc] of Object.entries(values)) {
    const execute = async (message, parameters) => {
      const { status, xml } = await session.execute(message, parameters);
      assert.equal(status, 200, `${name} ${message}: ${faultText(xml)}`);
      return xml;
    };
    const stored = async () => {
      const { x_name, x_doc: file, x_doc_name } = (await session.call(`x_items(${row})`)).body;
      return [x_name, file, x_doc_name];
    };
    const created = await execute('Create', { Target: entity('x_item', { x_name: text(`new ${name}`), x_doc }) });
    const id = /<b:value i:type="[^"]*guid"[^>]*>([^<]+)/.exec(created)[1];
    assert.equal((await session.call(`x_items(${id})?$select=x_doc`)).body.x_doc, null, name);
    await execute('Update', { Target: entity('x_item', { x_name: text(`update ${name}`), x_doc }, { id: row }) });
    assert.deepEqual(await stored(), [`update ${name}`, own, 'note.txt']);
    await execute('Update', { Target: entity('x_item', { x_doc }, { id: row }) });
    const keys = { x_code: text('row') };
    await execute('Upsert', { Target: entity('x_item', { x_name: text(`upsert ${name}`), x_doc }, { keys }) });
    assert.deepEqual(await stored(), [`upsert ${name}`, own, 'note.txt']);
  }
  for (const [id, content] of [
    [row, 'own'],
    [other, 'other'],
  ])
    assert.equal(await (await session.request(`x_items(${id})/x_doc/$value`)).text(), content);
});

test('a plug-in: a file column in a create, an update or a bulk write is left out', async (t) => {
  const FOREIGN = '90000000-0000-4000-8000-000000000002';
  const OWN = '90000000-0000-4000-8000-000000000003';
  const ID = '7b000000-0000-0000-0000-000000000001';
  const state = emptyState();
  state.mappings.x_thing = {
    entitySet: 'x_things',
    idColumn: 'x_thingid',
    fields: { x_name: { dataverseType: 'nvarchar' }, x_doc: { dataverseType: 'file', MaxSizeInKB: 64 } },
  };
  state.tables.x_thing = [{ x_thingid: ID, x_name: 'row', x_doc: OWN }];
  const store = await new DataStore({ state }).init();
  const organization = await createOrganizationRuntime({ store, settings: dataverseSettings({ enabled: true }) });
  ownedFixture(t).add(() => organization.close());
  const userId = store.tableRows('systemuser').find((row) => row.fullname === 'SYSTEM').systemuserid;
  const call = (method, args) =>
    store.transact(() =>
      dispatchSdkCall({
        store,
        profile: { userId, evidence: 'Invented calling step', grants: [] },
        message: { method, userId: null, arguments: args },
      }),
    );
  const thing = (attributes, id = '00000000-0000-0000-0000-000000000000') => ({
    $type: 'Entity',
    logicalName: 'x_thing',
    id,
    attributes,
  });
  const collection = (...entities) => [{ $type: 'EntityCollection', entities }];
  const rows = () => store.tableRows('x_thing');
  for (const value of [{ $type: 'Guid', value: FOREIGN }, null]) {
    await call('Update', [thing({ x_name: 'updated', x_doc: value }, ID)]);
    assert.deepEqual([rows()[0].x_name, rows()[0].x_doc], ['updated', OWN]);
    await call('UpdateMultiple', collection(thing({ x_name: 'bulk', x_doc: value }, ID)));
    assert.deepEqual([rows()[0].x_name, rows()[0].x_doc], ['bulk', OWN]);
    await call('Create', [thing({ x_name: 'new', x_doc: value })]);
    await call('CreateMultiple', collection(thing({ x_name: 'new bulk', x_doc: value })));
  }
  assert.deepEqual(
    rows()
      .slice(1)
      .map((row) => [row.x_name, row.x_doc ?? null]),
    [
      ['new', null],
      ['new bulk', null],
      ['new', null],
      ['new bulk', null],
    ],
  );

  const { service } = pluginHandlerServices({ store, invokingUserId: userId, active: () => true });
  for (const x_doc of [FOREIGN, null]) {
    await store.transact(() => service.update('x_thing', ID, { x_name: `handler ${x_doc}`, x_doc }));
    assert.deepEqual([rows()[0].x_name, rows()[0].x_doc], [`handler ${x_doc}`, OWN]);
    const created = await store.transact(() => service.create('x_thing', { x_name: 'by a handler', x_doc }));
    assert.equal(rows().find((row) => row.x_thingid === created).x_doc ?? null, null);
  }
});
