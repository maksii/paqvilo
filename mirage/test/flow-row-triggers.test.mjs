// @test-kind observation: recorded on hosted flows, 2026-12-24, two runs: "When a row is added, modified or deleted" with the scope Organization, for rows that an administrator writes through the Web API, with an invented table
import test from 'node:test';
import assert from 'node:assert/strict';
import { addRow, callChild, rowTriggerHost } from './support/row-trigger-host.mjs';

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

test('filter rows have no effect on deleted rows, and one finding says so', async (t) => {
  const host = await rowTriggerHost(t, { message: 2, filter: "x_note eq 'go'" });
  for (const x_note of ['go', 'other']) {
    const id = await host.create({ x_name: 'Invented', x_note });
    await host.api('DELETE', `x_rows(${id})`);
    assert.deepEqual(messages(await host.starts()), ['Delete'], x_note);
  }
  assert.deepEqual(
    host.notes.filter(({ code }) => /FILTER|FAILED/.test(code)).map(({ code, severity }) => [code, severity]),
    [['FLOW_TRIGGER_FILTER_IGNORED', 'info']],
  );
});

// @test-kind unproven: the recording has a trigger of deleted rows only; the change types that include them follow it
test('filter rows of a trigger for added or deleted rows filter the added rows only', async (t) => {
  const host = await rowTriggerHost(t, { message: 5, filter: "x_note eq 'go'" }),
    id = await host.create({ x_name: 'Invented', x_note: 'other' });
  await host.api('DELETE', `x_rows(${id})`);
  assert.deepEqual(messages(await host.starts()), ['Delete']);
});

test('the outputs of an added or modified row are the row without its empty columns, those of a deleted row its id', async (t) => {
  const host = await rowTriggerHost(t, { message: 7 }),
    id = await host.create({ x_name: 'Invented', x_count: 1 });
  const bodyOf = async () => {
    const [{ outputs }, ...others] = await host.starts();
    assert.equal(others.length, 0);
    return outputs.body;
  };
  const created = await bodyOf();
  await host.api('PATCH', `x_rows(${id})`, { x_name: 'Changed' });
  const updated = await bodyOf();
  for (const [body, SdkMessage, x_name] of [
    [created, 'Create', 'Invented'],
    [updated, 'Update', 'Changed'],
  ]) {
    const { x_rowid, x_count, ItemInternalId, _createdby_type, _statecode_label, _statuscode_label } = body;
    assert.deepEqual([body.SdkMessage, body.x_name, x_rowid, x_count, ItemInternalId], [SdkMessage, x_name, id, 1, id]);
    assert.deepEqual([_createdby_type, _statecode_label, _statuscode_label], ['systemusers', 'Active', 'Active']);
    assert.equal(body['_createdby_value@Microsoft.Dynamics.CRM.lookuplogicalname'], 'systemuser');
    assert.equal(body.RowVersion, String(body.versionnumber));
    assert.deepEqual(
      Object.keys(body).filter((name) => body[name] === null || name.startsWith('x_note')),
      [],
    );
  }
  assert.ok(Number(updated.RowVersion) > Number(created.RowVersion));
  await host.api('DELETE', `x_rows(${id})`);
  assert.deepEqual(await bodyOf(), {
    x_rowid: id,
    ItemInternalId: id,
    SdkMessage: 'Delete',
    RunAsSystemUserId: created.RunAsSystemUserId,
  });
});

// @test-kind compatibility: https://learn.microsoft.com/power-automate/dataverse/create-update-delete-trigger names the flow owner as the default of "Run as"; the recording has the member, not whose id it is
test('RunAsSystemUserId is the flow owner', async (t) => {
  const host = await rowTriggerHost(t, { message: 1 });
  await host.create({ x_name: 'Invented' });
  assert.equal((await host.starts())[0].outputs.body.RunAsSystemUserId, host.owner);
});

const nextRow = {
  Next: addRow('x_row', { x_name: 'chain', x_count: "@add(triggerOutputs()?['body/x_count'],1)" }),
};

test('a flow that adds a row from its own trigger starts itself until its own condition ends it', async (t) => {
  const host = await rowTriggerHost(t, {
    message: 1,
    filter: "x_name eq 'chain' and x_count lt 14",
    conditions: ["@less(triggerOutputs()?['body/x_count'],14)"],
    actions: nextRow,
  });
  await host.create({ x_name: 'chain', x_count: 1 });
  await host.settle();
  assert.deepEqual(
    host.store.tableRows('x_row').map((row) => row.x_count),
    Array.from({ length: 14 }, (_, index) => index + 1),
  );
  assert.equal(host.runs().length, 13);
  assert.equal(host.notes.filter(({ code }) => code === 'FLOW_TRIGGER_LIMIT').length, 0);
});

// @test-kind contract: the local safeguard against an endless loop, which no recording has
test('a flow that starts itself without an end stops after 32 runs and says so', async (t) => {
  const host = await rowTriggerHost(t, { message: 1, actions: nextRow });
  await host.create({ x_name: 'chain', x_count: 1 });
  await host.settle();
  assert.equal(host.runs().length, 32);
  const [limit, ...others] = host.notes.filter(({ code }) => code === 'FLOW_TRIGGER_LIMIT');
  assert.deepEqual([limit.depth, others.length], [32, 0]);
  assert.match(limit.message, /32 runs of row triggers started each other.*local safeguard/);
});

// @test-kind contract: the nesting of child flows is counted apart from the runs of row triggers that start each other
test('a flow deep in a chain of row triggers still runs its child flow', async (t) => {
  const host = await rowTriggerHost(t, {
    message: 1,
    filter: 'x_count lt 20',
    actions: { ...nextRow, Child: callChild({ Next: ['Succeeded'] }) },
    child: {
      triggers: { manual: { type: 'Request', kind: 'Button', inputs: { schema: {} } } },
      actions: { Answer: { type: 'Response', kind: 'Http', inputs: { statusCode: 200, body: 'ran' } } },
    },
  });
  await host.create({ x_name: 'chain', x_count: 1 });
  await host.settle();
  assert.deepEqual([...new Set(host.runs().map(({ status }) => status))], ['Succeeded']);
  assert.equal(host.runs().length, 2 * 19);
});

const bindTo = (id) => ({ 'x_Parent@odata.bind': id ? `/x_rows(${id})` : null });

test('a lookup in the select columns starts a run whenever an update writes it, and the body stays the whole row', async (t) => {
  for (const [message, columns, noteStarts] of [
    [3, 'x_parent', false],
    [3, 'x_note,x_parent', true],
    [4, 'x_parent', false],
  ]) {
    const host = await rowTriggerHost(t, { message, columns }),
      [first, second, id] = [
        await host.create({ x_name: 'First' }),
        await host.create({ x_name: 'Second' }),
        await host.create({ x_name: 'Invented', x_note: 'note', x_count: 5 }),
      ];
    await host.starts();
    // Set, bound again to the same row, bound to another row, cleared.
    for (const parent of [first, first, second, null]) {
      assert.equal((await host.api('PATCH', `x_rows(${id})`, bindTo(parent))).status, 204);
      const [{ outputs }, ...others] = await host.starts(),
        { body } = outputs;
      assert.equal(others.length, 0);
      assert.deepEqual([body.x_name, body.x_note, body.x_count], ['Invented', 'note', 5]);
      assert.deepEqual(
        [
          body._x_parent_value,
          body['_x_parent_value@Microsoft.Dynamics.CRM.lookuplogicalname'],
          body._x_parent_type,
          '_x_parent_value' in body,
        ],
        parent ? [parent, 'x_row', 'x_rows', true] : [undefined, undefined, undefined, false],
      );
    }
    assert.deepEqual(await updates(host, id, [{ x_note: 'other' }, { x_count: 6 }, { x_name: 'Other' }]), [
      noteStarts ? ['Update'] : [],
      [],
      [],
    ]);
  }
});

test('a lookup named _x_parent_value in the select columns never runs the flow, and one finding names the right name', async (t) => {
  const host = await rowTriggerHost(t, { message: 3, columns: '_x_parent_value' }),
    id = await host.create({ x_name: 'Invented' });
  assert.deepEqual(await updates(host, id, [bindTo(id), bindTo(null), { x_note: 'other' }]), [[], [], []]);
  const [{ code, error, message }, ...others] = host.notes;
  assert.deepEqual([code, others.length], ['FLOW_TRIGGER_SUBSCRIPTION_FAILED', 0]);
  assert.deepEqual(error, {
    code: '0x80040203',
    message: 'The following filtering attributes are not valid in entity x_row: _x_parent_value',
  });
  assert.match(message, /by its logical name in the select columns: x_parent\./);
});

test('rows written while the flow is off start no run after it is on again', async (t) => {
  for (const message of [1, 7]) {
    const host = await rowTriggerHost(t, { message }),
      [changed, removed] = [await host.create({ x_name: 'Changed' }), await host.create({ x_name: 'Removed' })];
    await host.starts();
    host.turn(false);
    await host.create({ x_name: 'Added' });
    await host.api('PATCH', `x_rows(${changed})`, { x_note: 'other' });
    await host.api('DELETE', `x_rows(${removed})`);
    await host.settle();
    host.turn(true);
    assert.deepEqual(messages(await host.starts()), []);
    await host.create({ x_name: 'Later' });
    assert.deepEqual(messages(await host.starts()), ['Create']);
  }
});
