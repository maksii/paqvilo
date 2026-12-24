// @test-kind observation: recorded on hosted flows, 2026-12-24, two runs: "When a row is added, modified or deleted" with the scope Organization, for rows that an administrator writes through the Web API, with an invented table
import test from 'node:test';
import assert from 'node:assert/strict';
import { rowTriggerHost } from './support/row-trigger-host.mjs';

const messages = (starts) => starts.map(({ message }) => message);
// The messages of the runs that each update of one row starts.
async function updates(host, id, changes) {
  const found = [];
  for (const change of changes) {
    assert.equal((await host.api('PATCH', `x_rows(${id})`, change)).status, 204);
    found.push(messages(await host.starts()));
  }
  return found;
}

test('without select columns every update starts a run, also one that changes nothing', async (t) => {
  const host = await rowTriggerHost(t, { message: 3 }),
    id = await host.create({ x_name: 'Invented', x_note: 'old' });
  assert.deepEqual(messages(await host.starts()), []);
  assert.deepEqual(await updates(host, id, [{ x_note: 'new' }, { x_note: 'new' }, {}]), [
    ['Update'],
    ['Update'],
    ['Update'],
  ]);
});

test('select columns start a run when an update writes one of them, and do not filter added and deleted rows', async (t) => {
  const host = await rowTriggerHost(t, { message: 7, columns: 'x_note' }),
    id = await host.create({ x_name: 'Invented' });
  assert.deepEqual(messages(await host.starts()), ['Create']);
  assert.deepEqual(
    await updates(host, id, [{ x_note: 'new' }, { x_note: 'new' }, { x_name: 'Other' }, { x_count: 1 }, {}]),
    [['Update'], ['Update'], [], [], []],
  );
  await host.api('DELETE', `x_rows(${id})`);
  assert.deepEqual(messages(await host.starts()), ['Delete']);
});

test('the filter rows of an update read the row after it', async (t) => {
  const host = await rowTriggerHost(t, { message: 3, filter: "x_note eq 'go'" }),
    id = await host.create({ x_name: 'Invented', x_note: 'wait' });
  assert.deepEqual(
    await updates(host, id, [{ x_name: 'Other' }, { x_note: 'go' }, { x_note: 'go' }, { x_note: 'stop' }]),
    [[], ['Update'], ['Update'], []],
  );
});

test('a trigger condition that is not met makes no run', async (t) => {
  const host = await rowTriggerHost(t, {
    message: 4,
    conditions: ["@equals(triggerOutputs()?['body/x_note'],'go')"],
  });
  await host.create({ x_name: 'Invented', x_note: 'wait' });
  assert.deepEqual([messages(await host.starts()), host.runs().length], [[], 0]);
  await host.create({ x_name: 'Invented', x_note: 'go' });
  assert.deepEqual([messages(await host.starts()), host.runs().length], [['Create'], 1]);
});

test('a change set that is rolled back starts no run', async (t) => {
  const host = await rowTriggerHost(t, { message: 1 });
  const part = (id, method, path, row) =>
    `--set\r\nContent-Type: application/http\r\nContent-Transfer-Encoding: binary\r\nContent-ID: ${id}\r\n\r\n${method} ${path} HTTP/1.1\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(row)}\r\n`;
  const changeSet = (second) =>
    host.api(
      'POST',
      '$batch',
      `--batch\r\nContent-Type: multipart/mixed; boundary=set\r\n\r\n${part(1, 'POST', 'x_rows', { x_name: 'First' })}${second}--set--\r\n--batch--\r\n`,
      'multipart/mixed; boundary=batch',
    );
  const missing = 'x_rows(00000000-0000-4000-8000-000000000000)';
  assert.equal((await changeSet(part(2, 'PATCH', missing, { x_count: 'no number' }))).status, 400);
  assert.deepEqual([messages(await host.starts()), host.store.tableRows('x_row').length], [[], 0]);
  assert.equal((await changeSet(part(2, 'POST', 'x_rows', { x_name: 'Second' }))).status, 200);
  assert.deepEqual(messages(await host.starts()), ['Create', 'Create']);
});

test('a trigger for added rows only never runs with select columns, and one finding tells why', async (t) => {
  const host = await rowTriggerHost(t, { message: 1, columns: 'x_note' });
  await host.create({ x_name: 'Invented', x_note: 'one' });
  await host.create({ x_name: 'Invented', x_note: 'two' });
  assert.deepEqual([messages(await host.starts()), host.runs().length], [[], 0]);
  assert.deepEqual(
    host.notes.map(({ code, severity, name, error }) => ({ code, severity, name, error })),
    [
      {
        code: 'FLOW_TRIGGER_SUBSCRIPTION_FAILED',
        severity: 'warning',
        name: 'Invented row flow',
        error: {
          code: '0x80040203',
          message: 'To use FilteringAttributes, your trigger must include an Update event',
        },
      },
    ],
  );
});
