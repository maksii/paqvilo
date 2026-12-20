// @test-kind observation: every user has a calendar and weekly calendar rule that the platform creates with the user (recorded user calendar read with GETs of calendars and their rules, dataverse-security.mjs userCalendar); the rows therefore belong to the installation, not to a pack DATA file. Invented schema and ids.
// Calendar and calendar rule rows are runtime tables of simulation persistence: they persist in the private runtime state
// without a declared pack DATA target, survive a restart, and never land in a pack's new-tables location.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { DataStore } from '../lib/data.mjs';
import { loadPack } from '../lib/preset-registry.mjs';
import { createSimulationPersistence } from '../lib/simulation-persistence.mjs';

const ITEM = '11111111-1111-4111-8111-111111111111';
const CALENDAR = '22222222-2222-4222-8222-222222222222';
const RULE = '33333333-3333-4333-8333-333333333333';

const seed = () => ({
  version: 1,
  mappings: {
    x_item: { entitySet: 'x_items', idColumn: 'x_itemid', fields: { x_name: { type: 'text' } } },
    calendar: { entitySet: 'calendars', idColumn: 'calendarid', fields: { name: { type: 'text' } } },
    calendarrule: { entitySet: 'calendarrules', idColumn: 'calendarruleid', fields: { pattern: { type: 'text' } } },
  },
  tables: { x_item: [], calendar: [], calendarrule: [] },
  settings: { permissionMode: 'permissive' },
});

async function workspace(t, newTables = {}) {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'paqvilo-calendar-pack-')));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const files = [
    {
      file: 'data.json',
      tables: { x_item: { path: ['records'], idColumn: 'x_itemid' } },
      newTablesPath: ['newTables'],
    },
  ];
  await fs.writeFile(
    path.join(directory, 'data.json'),
    JSON.stringify({ records: [{ x_itemid: ITEM, x_name: 'Original' }], newTables }, null, 2),
  );
  await fs.writeFile(path.join(directory, 'data-files.json'), JSON.stringify(files));
  const packModule = path.join(directory, 'pack.mjs');
  await fs.writeFile(
    packModule,
    `import dataFiles from './data-files.json' with { type: 'json' }; export default {id:'invented',name:'Invented',description:'Invented fixture',matches:()=>true,presets:()=>({}),dataFiles};`,
  );
  const pack = await loadPack(packModule),
    stateFile = path.join(directory, '.runtime', 'state.json');
  const open = async () => {
    const storageAdapter = await createSimulationPersistence({
      settings: { level: 'simulation' },
      packs: [pack],
      stateFile,
    });
    const store = await new DataStore({ file: stateFile, state: seed(), storageAdapter }).init();
    storageAdapter.activate(store.state);
    return { store, storageAdapter };
  };
  return { open, stateFile, dataFile: path.join(directory, 'data.json') };
}

test('calendar and calendar rule rows persist in the runtime state through a restart, outside the pack DATA', async (t) => {
  const { open, dataFile, stateFile } = await workspace(t);
  const { store, storageAdapter } = await open();
  for (const table of ['calendar', 'calendarrule'])
    assert.equal(storageAdapter.recordCapabilities(table).create, true, table);
  const before = await fs.readFile(dataFile, 'utf8');
  await store.transact(() => {
    store.state.tables.calendar.push({ calendarid: CALENDAR, name: 'Invented calendar' });
    store.state.tables.calendarrule.push({
      calendarruleid: RULE,
      calendarid: CALENDAR,
      pattern: 'FREQ=WEEKLY;INTERVAL=1;BYDAY=SU,MO,TU,WE,TH,FR,SA',
    });
  });
  // The pack's new-tables location does not take them, and its file is unchanged.
  assert.equal(await fs.readFile(dataFile, 'utf8'), before);
  const saved = await fs.readFile(stateFile, 'utf8');
  assert.ok(saved.includes(CALENDAR) && saved.includes(RULE));

  const reopened = (await open()).store;
  assert.deepEqual(
    reopened.tableRows('calendar').map((row) => row.calendarid),
    [CALENDAR],
  );
  assert.deepEqual(
    reopened.tableRows('calendarrule').map((row) => [row.calendarruleid, row.calendarid]),
    [[RULE, CALENDAR]],
  );
});

test('a pack new-tables location may not claim the calendar tables', async (t) => {
  for (const table of ['calendar', 'calendarrule']) {
    const { open } = await workspace(t, { [table]: [] });
    await assert.rejects(open(), { message: `Invalid or conflicting new table owner ${table}.` }, table);
  }
});
