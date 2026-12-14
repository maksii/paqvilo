// @test-kind observation+contract: Dataverse v9.2 sandbox EntityDefinitions, direct and bulk intersect writes and LF batch results on 2026-12-14. Invented Solution verifies local routing and readbacks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { inspectMultipart } from '../dataverse-parity.mjs';
import { entityXml, relationshipsXml, solutionWebApi } from './support/solution-web-api.mjs';

async function fixture(t, mixed = false) {
  const definition = (table) =>
    entityXml({ table, set: table + 's', name: 'name', attributes: [['name', 'nvarchar']] });
  const api = await solutionWebApi({
    'Entities/widget/Entity.xml': definition('widget'),
    'Entities/gadget/Entity.xml': definition('gadget'),
    'Other/Relationships.xml': relationshipsXml([
      {
        type: 'ManyToMany',
        schemaName: 'new_widgets_gadgets',
        first: 'widget',
        second: 'gadget',
        intersect: 'new_widget_gadget',
      },
    ]),
  });
  t.after(api.close);
  const batch = async (lines) => {
    const response = await api.request('$batch', {
      method: 'POST',
      headers: { 'content-type': 'multipart/mixed; boundary=batch' },
      body: ['--batch', ...lines, '--batch--']
        .map((line, i) => (mixed && i % 2 ? line + '\r' : line))
        .join('\n')
        .trimEnd(),
    });
    const { parts } = inspectMultipart(Buffer.from(await response.arrayBuffer()), response.headers.get('content-type'));
    return { status: response.status, parts };
  };
  return { ...api, batch };
}

test('Solution N:N entity sets agree across metadata, direct reads and multipart reads', async (t) => {
  const { base, call, request, batch } = await fixture(t);
  for (const [logical, set] of [
    ['new_widget_gadget', 'new_widget_gadgetset'],
    ['systemuserroles', 'systemuserrolescollection'],
  ]) {
    const result = await call(`EntityDefinitions(LogicalName='${logical}')?$select=EntitySetName`);
    assert.equal(result.body.EntitySetName, set);
  }
  const xml = await (await request('$metadata')).text();
  assert.match(xml, /<EntitySet Name="new_widget_gadgetset" EntityType="mscrm.new_widget_gadget"/);
  const widgetid = randomUUID(),
    gadgetid = randomUUID();
  const post = (path, body) => call(path, { method: 'POST', body });
  assert.equal((await post('widgets', { widgetid, name: 'Linked' })).status, 204);
  assert.equal((await post('gadgets', { gadgetid, name: 'Target' })).status, 204);
  assert.equal(
    (await post(`widgets(${widgetid})/new_widgets_gadgets/$ref`, { '@odata.id': `${base}gadgets(${gadgetid})` }))
      .status,
    204,
  );
  const path = `new_widget_gadgetset?$filter=widgetid eq ${widgetid}&$select=widgetid,gadgetid&$top=1`;
  const row = await call(path);
  assert.equal(row.status, 200);
  assert.equal(row.body['@odata.context'], base + '$metadata#new_widget_gadgetset(widgetid,gadgetid)');
  assert.equal(row.body.value.length, 1);
  const [edge] = row.body.value;
  assert.equal(edge.widgetid, widgetid);
  assert.equal(edge.gadgetid, gadgetid);
  assert.ok(edge.new_widget_gadgetid);
  const result = await batch([
    'Content-Type: application/http',
    'Content-Transfer-Encoding: binary',
    '',
    `GET ${base}${path} HTTP/1.1`,
    '',
  ]);
  assert.equal(result.status, 200);
  assert.deepEqual(result.parts[0].json, row.body);
  const single = `new_widget_gadgetset(${edge.new_widget_gadgetid})`;
  const bulk = (action, id) =>
    post(`new_widget_gadgetset/Microsoft.Dynamics.CRM.${action}`, {
      Targets: [
        { '@odata.type': 'Microsoft.Dynamics.CRM.new_widget_gadget', new_widget_gadgetid: id, widgetid, gadgetid },
      ],
    });
  for (const [operation, denied] of [
    ['Create', await post('new_widget_gadgetset', { widgetid, gadgetid })],
    ['Update', await call(single, { method: 'PATCH', body: { widgetid } })],
    ['Delete', await call(single, { method: 'DELETE' })],
    ['CreateMultiple', await bulk('CreateMultiple', randomUUID())],
    ['UpdateMultiple', await bulk('UpdateMultiple', edge.new_widget_gadgetid)],
    ['CreateMultiple', await bulk('UpsertMultiple', randomUUID())],
    ['UpdateMultiple', await bulk('UpsertMultiple', edge.new_widget_gadgetid)],
  ]) {
    assert.equal(denied.status, 400);
    assert.equal(denied.body.error.code, '0x80040800');
    assert.ok(
      denied.body.error.message.includes(
        `The '${operation}' method does not support entities of type 'new_widget_gadget'`,
      ),
    );
  }
  assert.deepEqual((await call(path)).body, row.body);
  assert.equal((await call('new_widget_gadgetset')).body.value.length, 1);
});

for (const mode of ['LF', 'mixed']) {
  test(`${mode} change sets accept raw spaces on POST and roll back on duplicate ids`, async (t) => {
    const { call, batch } = await fixture(t, mode === 'mixed');
    const create = (ids) =>
      batch([
        'Content-Type: multipart/mixed; boundary=cs',
        '',
        ...ids.flatMap((widgetid, i) => [
          '--cs',
          'Content-Type: application/http',
          'Content-Transfer-Encoding: binary',
          `Content-ID: ${i + 1}`,
          '',
          'POST /api/data/v9.2/widgets?$select=widgetid, name HTTP/1.1',
          'Content-Type: application/json',
          'Prefer: return=representation',
          '',
          JSON.stringify({ widgetid, name: 'Item ' + i }),
        ]),
        '--cs--',
      ]);
    const ids = [randomUUID(), randomUUID()];
    const saved = await create(ids);
    assert.equal(saved.status, 200);
    assert.deepEqual(
      saved.parts[0].multipart.parts.map((part) => [part.status, part.json.widgetid]),
      ids.map((id) => [201, id]),
    );
    for (const id of ids) assert.equal((await call(`widgets(${id})`)).status, 200);
    const first = randomUUID();
    const failed = await create([first, ids[0]]);
    assert.equal(failed.status, 412);
    assert.equal(failed.parts[0].multipart.parts[0].status, 412);
    assert.equal((await call(`widgets(${first})`)).status, 404);
  });
}
