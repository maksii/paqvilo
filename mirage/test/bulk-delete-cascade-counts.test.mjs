// @test-kind observation: recorded 2026-12-22, two runs: the counts of a BulkDelete job whose rows a cascade removes before their turn
import test from 'node:test';
import assert from 'node:assert/strict';
import { entityXml, relationshipsXml, solutionWebApi } from './support/solution-web-api.mjs';

const table = (name, attributes) =>
  entityXml({
    table: name,
    set: `${name}s`,
    name: 'x_name',
    attributes: [['x_name', 'nvarchar', '<MaxLength>200</MaxLength>'], ...attributes],
  });
const cascade = (schemaName, referencing, lookup) => ({
  schemaName,
  type: 'OneToMany',
  referencing,
  referenced: 'x_item',
  lookup,
  cascade: { Delete: 'Cascade' },
});
const query = (EntityName, ...names) => ({
  EntityName,
  ColumnSet: { AllColumns: false, Columns: [] },
  Criteria: {
    FilterOperator: 'Or',
    Conditions: names.map((name) => ({
      AttributeName: 'x_name',
      Operator: 'Equal',
      Values: [{ Type: 'System.String', Value: name }],
    })),
  },
});

test('a child the cascade removed counts for the query that found it and not for a later one', async (t) => {
  const session = await solutionWebApi({
    'Entities/x_item/Entity.xml': table('x_item', [['x_parent', 'lookup']]),
    'Entities/x_line/Entity.xml': table('x_line', [['x_item', 'lookup']]),
    'Other/Relationships/x_item.xml': relationshipsXml([
      cascade('x_item_parent', 'x_item', 'x_parent'),
      cascade('x_item_line', 'x_line', 'x_item'),
    ]),
  });
  t.after(() => session.close());
  const create = async (set, body) => {
    const answer = await session.call(set, { method: 'POST', body, headers: { prefer: 'return=representation' } });
    assert.equal(answer.status, 201, JSON.stringify(answer.body));
    return answer.body;
  };
  const run = async (...QuerySet) => {
    const { body } = await session.call('BulkDelete', {
      method: 'POST',
      body: {
        QuerySet,
        JobName: 'Cascade',
        SendEmailNotification: false,
        ToRecipients: [],
        CCRecipients: [],
        RecurrencePattern: '',
        StartDateTime: '2026-01-01T00:00:00Z',
      },
    });
    assert.ok(body.JobId, JSON.stringify(body));
    for (let turn = 0; turn < 200; turn += 1) {
      const job = (await session.call(`asyncoperations(${body.JobId})?$select=statecode,statuscode`)).body;
      if (job.statecode === 3) {
        assert.equal(job.statuscode, 30);
        const [counts] = (
          await session.call(
            `bulkdeleteoperations?$select=successcount,failurecount&$filter=_asyncoperationid_value eq ${body.JobId}`,
          )
        ).body.value;
        return [counts.successcount, counts.failurecount];
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    return assert.fail('The job did not end.');
  };
  const parentAndChild = async () => {
    // The parent has the lower id, so its turn comes first.
    const x_itemid = '71000000-0000-4000-8000-000000000001';
    await create('x_items', { x_itemid, x_name: 'parent' });
    await create('x_items', {
      x_itemid: '71000000-0000-4000-8000-000000000002',
      x_name: 'child',
      'x_parent@odata.bind': `/x_items(${x_itemid})`,
    });
    await create('x_lines', { x_name: 'line', 'x_item@odata.bind': `/x_items(${x_itemid})` });
  };
  const left = async () =>
    (await Promise.all(['x_items', 'x_lines'].map((set) => session.call(set)))).flatMap(({ body }) => body.value);

  await parentAndChild();
  assert.deepEqual(await run(query('x_item', 'parent', 'child')), [2, 0]);
  assert.deepEqual(await left(), []);

  await parentAndChild();
  assert.deepEqual(await run(query('x_item', 'parent'), query('x_line', 'line'), query('x_item', 'child')), [1, 0]);
  assert.deepEqual(await left(), []);
  assert.deepEqual((await session.call('bulkdeletefailures')).body.value, []);
});
