// @test-kind observation: recorded on a hosted environment (2026-12-23, two runs): steps on Create, Update and Delete of transactioncurrency in stages 10, 20, 40 and 40 asynchronous, and the messages of the table that allow a custom step
import test from 'node:test';
import assert from 'node:assert/strict';
import { registeredSteps } from './support/registered-steps.mjs';

const CURRENCY = '61000000-0000-4000-8000-0000000000c1';
const mappings = {
  transactioncurrency: {
    logicalName: 'transactioncurrency',
    entitySet: 'transactioncurrencies',
    idColumn: 'transactioncurrencyid',
    fields: {},
  },
};

test('a write of a currency runs its steps of every stage, also when the rate stays the same', async (t) => {
  const f = await registeredSteps(t, { mappings });
  const allowed = Object.fromEntries(
    f.store
      .tableRows('sdkmessagefilter')
      .filter((row) => row.primaryobjecttypecode === 'transactioncurrency')
      .map((row) => [
        f.store.tableRows('sdkmessage').find((item) => item.sdkmessageid === row.sdkmessageid).name,
        row.iscustomprocessingstepallowed,
      ]),
  );
  assert.deepEqual(allowed, {
    ...{ Create: true, Update: true, Delete: true, SetState: true, SetStateDynamicEntity: true },
    ...{ RetrieveExchangeRate: true, Retrieve: false, RetrieveMultiple: false },
  });
  for (const message of ['Create', 'Update', 'Delete'])
    for (const [stage, mode] of [
      [10, 0],
      [20, 0],
      [40, 0],
      [40, 1],
    ])
      await f.json(await f.step(message, 'transactioncurrency', stage, mode), 201);
  const record = `/transactioncurrencies(${CURRENCY})`;
  const euro = { currencyname: 'Euro', isocurrencycode: 'EUR', currencysymbol: '€', currencyprecision: 2 };
  for (const [message, method, path, body] of [
    ['Create', 'POST', '/transactioncurrencies', { transactioncurrencyid: CURRENCY, ...euro, exchangerate: 2 }],
    ['Update', 'PATCH', record, { exchangerate: 3 }],
    ['Update', 'PATCH', record, { exchangerate: 3 }],
    ['Delete', 'DELETE', record],
  ]) {
    const answer = await f.request(method, path, body, method === 'PATCH' ? { 'If-Match': '*' } : {});
    assert.ok(answer.status < 300, `${message}: ${await answer.text()}`);
    await f.backend.settle();
    assert.deepEqual(
      f.events().map((context) => [context.MessageName, context.Stage, context.Mode, context.Depth]),
      [
        [message, 10, 0, 1],
        [message, 20, 0, 1],
        [message, 40, 0, 1],
        [message, 40, 1, 1],
      ],
    );
  }
});
