// @test-kind tooling: the netfx-json parity driver (a test harness) pins its process to UTC, as the Dataverse sandbox runs, whatever zone the machine is in
import test from 'node:test';
import assert from 'node:assert/strict';
import { open } from './parity/adapters/netfx-json.mjs';

// The driver replaces .NET's cached local zone and the cached offset of DateTime.Now by reflection, whose private shape
// changes between .NET versions (.NET 11 dropped OffsetAndRule). Hosted runners are in UTC, where the driver changes
// nothing, so the zone is set here (TZ: macOS and Linux; on Windows the machine's own zone applies).
test('the netfx-json driver serializes a local date as UTC when its process starts in another time zone', async () => {
  const driver = await open(undefined, { timeZone: 'Asia/Kolkata' });
  try {
    const ticks = '639036692450000000';
    const utc = await driver.run({ op: 'serialize', value: ['date', ticks, 'Utc'] });
    const local = await driver.run({ op: 'serialize', value: ['date', ticks, 'Local'] });
    assert.equal(utc.json, '"\\/Date(1768072445000)\\/"');
    assert.equal(local.json, utc.json);
  } finally {
    await driver.close();
  }
});
