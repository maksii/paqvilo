// @test-kind contract: the simulator editor protects competing saves in the shared administration router.
import assert from 'node:assert/strict';
import test from 'node:test';
import { conflictingFields, recordBaseline, recordChanges } from '../admin/record-edit.mjs';
import { DataStore, emptyState } from '../lib/data.mjs';
import { createRuntimeAdminRouter } from '../lib/runtime-admin.mjs';

const at = (hour) => '2027-01-11T' + String(hour).padStart(2, '0') + ':00:00Z';

async function appointmentEdit(draft, other, initial = {}) {
  const original = {
    activityid: '00000000-0000-4000-8000-000000000123',
    scheduledstart: at(9),
    scheduledend: at(12),
    scheduleddurationminutes: 180,
    ...initial,
  };
  const state = emptyState();
  state.mappings.appointment = { logicalName: 'appointment', entitySet: 'appointments', idColumn: 'activityid' };
  state.tables.appointment = [structuredClone(original)];
  const store = await new DataStore({ state }).init();
  const mapping = store.resolveMapping('appointment');
  const context = { original, mapping };
  const patch = recordChanges(context, { ...original, ...draft });
  const headers = { 'x-sim-csrf': 'invented', 'x-sim-record-base': await recordBaseline(mapping, original, patch) };
  const router = createRuntimeAdminRouter({
    store,
    json: (_res, status) => assert.equal(status, 200),
    jsonObjectBody: async () => patch,
    change: (fn) => fn(),
    csrf: () => 'invented',
  });
  const url = new URL('http://127.0.0.1/_sim/api/records/appointment/' + original.activityid);
  if (other) await store.update('appointment', original.activityid, other, { admin: true });
  const read = () => store.tableRows('appointment')[0];
  return {
    read,
    save: () => router({ method: 'PATCH', headers }, {}, url),
    conflicts: () => conflictingFields(context, read(), patch),
  };
}

for (const [key, hour, field, savedHour] of [
  ['scheduledstart', 11, 'scheduledend', 10],
  ['scheduledend', 10, 'scheduledstart', 11],
  ['scheduledstart', 13, 'scheduledend', 14],
]) {
  test('editing ' + key + ' at ' + hour + ' detects a change to the endpoint it would move', async () => {
    const { read, save, conflicts } = await appointmentEdit(
      { [key]: at(hour), subject: 'Draft' },
      { [field]: at(savedHour) },
    );
    const saved = structuredClone(read());
    await assert.rejects(save(), { status: 409, code: 'RecordConflict' });
    assert.deepEqual(read(), saved);
    assert.deepEqual(conflicts(), { keys: [key], fields: [field] });
  });
}

test('a time without a zone competes with the saved UTC endpoint in any editor time zone', async () => {
  const { save, conflicts } = await appointmentEdit(
    { scheduledend: '2027-01-11T10:00:00' },
    { scheduledstart: at(11) },
  );
  await assert.rejects(save(), { status: 409, code: 'RecordConflict' });
  assert.deepEqual(conflicts(), { keys: ['scheduledend'], fields: ['scheduledstart'] });
});

test('a start and end edited separately still merge when the appointment remains ordered', async () => {
  const { read, save, conflicts } = await appointmentEdit({ scheduledstart: at(10) }, { scheduledend: at(13) });
  assert.deepEqual(conflicts(), { keys: [], fields: [] });
  assert.equal(await save(), true);
  assert.equal(read().scheduledstart, at(10));
  assert.equal(read().scheduledend, at(13));
  assert.equal(read().scheduleddurationminutes, 180);
});

test('moving both endpoints implicitly preserves an independently saved subject', async () => {
  const { read, save } = await appointmentEdit({ scheduledstart: at(13) }, { subject: 'Saved' });
  assert.equal(await save(), true);
  assert.equal(read().scheduledstart, at(13));
  assert.equal(read().scheduledend, at(13));
  assert.equal(read().subject, 'Saved');
});

test('the editor directs appointment duration changes to the fields used to calculate it', async () => {
  await assert.rejects(appointmentEdit({ scheduleddurationminutes: 60 }), /scheduledstart.*scheduledend/);
});

for (const patch of [{ scheduledstart: 'not-a-time' }, { scheduledend: '2027-02-30T11:00:00Z' }]) {
  test('invalid appointment ' + Object.keys(patch)[0] + ' is refused without saving any fields', async () => {
    const { read, save } = await appointmentEdit({ ...patch, subject: 'Draft' });
    const before = structuredClone(read());
    await assert.rejects(save(), { status: 400, code: 'InvalidArgument' });
    assert.deepEqual(read(), before);
  });
}

test('a subject edit preserves the duration of an imported appointment with an unreadable time', async () => {
  const { read, save } = await appointmentEdit({ subject: 'Local edit' }, undefined, { scheduledstart: 'unknown' });
  assert.equal(await save(), true);
  assert.equal(read().subject, 'Local edit');
  assert.equal(read().scheduleddurationminutes, 180);
});
