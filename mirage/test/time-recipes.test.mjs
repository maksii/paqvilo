// @test-kind contract: the recipes of mirage/docs/time.md, run by the command against a running organization with rows
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../api.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { runTimeCommand } from '../time-command.mjs';

const NOW = Date.parse('2026-06-15T12:00:00Z');
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const id = (number) => `11111111-1111-4111-8111-${String(number).padStart(12, '0')}`;
const iso = (ms) => new Date(ms).toISOString().replace('.000', '');
const field = (dataverseType, extra = {}) => ({ dataverseType, ...extra });
const mappings = {
  x_task: {
    entitySet: 'x_tasks',
    idColumn: 'x_taskid',
    nameColumn: 'x_name',
    fields: {
      x_name: field('nvarchar'),
      x_duedate: field('datetime'),
      x_signedon: field('datetime'),
      createdon: field('datetime'),
      modifiedon: field('datetime'),
    },
  },
};
/** Four rows, one day apart, the newest 40 days old. */
const rows = Array.from({ length: 4 }, (_, index) => {
  const created = iso(NOW - (40 + index) * DAY);
  return {
    x_taskid: id(index + 1),
    x_name: `Task ${index + 1}`,
    x_duedate: iso(NOW - (30 + index) * DAY),
    x_signedon: created,
    createdon: created,
    modifiedon: created,
  };
});
const situations = {
  outage: {
    server: { at: '2026-06-15T12:00:00Z', frozen: true },
    records: [{ tables: ['x_task'], newest: { column: 'createdon', ago: '10m' } }],
  },
};

async function organization(t, { time = {}, preset = {}, packTime = null, solution = {} } = {}) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'time-recipes-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const pack = {
    id: 'contoso',
    name: 'Contoso',
    description: 'Invented rows',
    ...(packTime ? { time: packTime } : {}),
    personas: [],
    plugins: [],
    matches: () => true,
    generators: {},
    presets: () => ({
      tasks: {
        name: 'Tasks',
        description: 'Invented rows',
        mappings,
        tables: { x_task: structuredClone(rows) },
        ...preset,
      },
    }),
  };
  for (const [name, text] of Object.entries(solution)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), text);
  }
  let sim = null;
  ownedFixture(t).add(() => sim?.close());
  const start = async (changed = time) => {
    await sim?.close();
    sim = await createSimulator({
      runtime: { kind: 'dataverse-api' },
      dataverse: { enabled: true, tls: false, tds: { enabled: false } },
      projectRoot: root,
      solutionRoots: Object.keys(solution).length ? [path.join(root, 'solution')] : [],
      stateFile: path.join(root, 'state', 'state.json'),
      packs: [pack],
      preset: 'tasks',
      presetMode: 'bootstrap',
      port: 0,
      watch: false,
      time: { server: { at: iso(NOW), frozen: true }, situations, ...changed },
    });
    return sim;
  };
  await start();
  const run = async (...args) => {
    const out = [],
      err = [];
    const code = await runTimeCommand([...args, '--origin', sim.url, '--json'], {
      stdout: { write: (text) => out.push(text) },
      stderr: { write: (text) => err.push(text) },
    });
    assert.equal(code, 0, `${args.join(' ')}: ${out.join('')}${err.join('')}`);
    return JSON.parse(out.join(''));
  };
  /** The age of a column in each row, in the order of the rows; negative is in the future. */
  const ages = (column) =>
    sim.store
      .tableRows('x_task')
      .toSorted((a, b) => a.x_taskid.localeCompare(b.x_taskid))
      .map((row) => NOW - Date.parse(row[column]));
  return { run, ages, start, sim: () => sim, rows: () => structuredClone(sim.store.tableRows('x_task')) };
}
const before = (column) => rows.map((row) => NOW - Date.parse(row[column]));

test('1 and 12: the newest record gets an age, the others keep their distance, and a dry run only tells', async (t) => {
  const { run, ages } = await organization(t);
  const args = ['records', 'newest', '--table', 'x_task', '--column', 'createdon', '--ago', '5m'];
  const { change } = await run(...args, '--dry-run');
  assert.equal(change.records.rows, 4);
  const column = change.records.tables[0].columns.find(({ name }) => name === 'createdon');
  assert.equal(Date.parse(column.newest.before), NOW - 40 * DAY);
  assert.equal(Date.parse(column.newest.after), NOW - 5 * MINUTE);
  assert.deepEqual(ages('createdon'), before('createdon'));
  await run(...args);
  assert.deepEqual(
    ages('createdon'),
    [0, 1, 2, 3].map((days) => days * DAY + 5 * MINUTE),
  );
  assert.deepEqual(
    ages('x_duedate'),
    [0, 1, 2, 3].map((days) => (days - 10) * DAY + 5 * MINUTE),
  );
});

test('2: records are spread over the last day', async (t) => {
  const { run, ages } = await organization(t);
  await run('records', 'spread', '--table', 'x_task', '--last', '24h', '--mode', 'even', '--seed', 'demo');
  const sorted = ages('createdon').toSorted((a, b) => a - b);
  assert.ok(sorted[0] >= 0 && sorted.at(-1) <= DAY, String(sorted));
  const gaps = sorted.slice(1).map((age, index) => age - sorted[index]);
  assert.ok(Math.max(...gaps) - Math.min(...gaps) <= 1000, String(gaps));
});

test('4 and 5: some records or some columns only, with a time or a duration that starts with a minus', async (t) => {
  const { run, ages } = await organization(t);
  await run('records', 'at', '--table', 'x_task', '--id', id(1), '--column', 'x_duedate', '--at', '-1d');
  await run(
    'records',
    'at',
    '--table',
    'x_task',
    '--filter',
    "x_name eq 'Task 2'",
    '--column',
    'x_duedate',
    '--at',
    '+1d',
  );
  assert.deepEqual(ages('x_duedate').slice(0, 2), [DAY, -DAY]);
  await run('records', 'shift', '-1d', '--table', 'x_task', '--exclude', 'x_signedon');
  assert.deepEqual(ages('x_signedon'), before('x_signedon'));
  assert.deepEqual(
    ages('createdon'),
    before('createdon').map((age) => age + DAY),
  );
});

test('6: undo gives back the exact dates, also after a restart', async (t) => {
  const org = await organization(t);
  const original = org.rows().map(({ x_taskid, createdon, x_duedate }) => ({ x_taskid, createdon, x_duedate }));
  await org.run('records', 'shift', '+30d', '--table', 'x_task');
  await org.start();
  assert.equal((await org.run()).status.records.active, 1);
  assert.deepEqual(
    org.ages('createdon'),
    before('createdon').map((age) => age - 30 * DAY),
  );
  await org.run('records', 'undo');
  assert.deepEqual(
    org.rows().map(({ x_taskid, createdon, x_duedate }) => ({ x_taskid, createdon, x_duedate })),
    original,
  );
});

test('7: named days and a leap day', async (t) => {
  const { run } = await organization(t, { time: { zone: 'Europe/Berlin' } });
  assert.equal((await run('set', '2028-02-29', '--freeze')).status.server, '2028-02-28T23:00:00.000Z');
  assert.equal((await run('shift', '+1y')).status.server, '2029-02-27T23:00:00.000Z');
  const monday = new Date((await run('set', 'next', 'monday', '08:30', '--freeze')).status.server);
  assert.equal(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Berlin',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
    }).format(monday),
    'Mon 08:30',
  );
  await run('shift', '-1h');
});

test('10: a situation moves time and records in one step, from the command, the settings and a preset', async (t) => {
  const org = await organization(t, { time: { server: null } });
  assert.equal((await org.run('apply', 'outage')).status.situation, 'outage');
  assert.equal(org.ages('createdon')[0], 10 * MINUTE);
  await org.run('reset');
  assert.deepEqual(org.ages('createdon'), before('createdon'));

  const chosen = await organization(t, { time: { situation: 'outage' } });
  assert.equal(chosen.ages('createdon')[0], 10 * MINUTE);
  await chosen.start();
  assert.equal(chosen.ages('createdon')[0], 10 * MINUTE, 'a restart does not move them again');

  const named = await organization(t, { preset: { timeSituation: 'outage' } });
  assert.equal(named.sim().time.status().situation, 'outage');
  assert.equal(named.ages('createdon')[0], 10 * MINUTE);
});

test('3 and 11: data written for a date follows the days, and a preset states times relative to now', async (t) => {
  const { ages } = await organization(t, { time: { asOf: '2026-06-05' } });
  assert.deepEqual(
    ages('createdon'),
    before('createdon').map((age) => age - 10 * DAY),
  );
  const relative = [
    { x_taskid: id(9), x_name: 'Relative', x_duedate: { $time: '-1h' }, createdon: { $time: 'startOfDay' } },
  ];
  const written = await organization(t, { preset: { tables: { x_task: relative } } });
  assert.deepEqual([written.ages('x_duedate'), written.ages('createdon')], [[HOUR], [12 * HOUR]]);
});

test('10: another situation in the settings takes back the record moves of the one before', async (t) => {
  const shifted = (by) => ({ records: [{ tables: ['x_task'], shift: by }] });
  const time = { situations: { near: shifted('+1d'), far: shifted('+10d') }, situation: 'near' };
  const { ages, run, start } = await organization(t, { time });
  const moved = (days) => before('createdon').map((age) => age - days * DAY);
  assert.deepEqual(ages('createdon'), moved(1));
  await start({ ...time, situation: 'far' });
  assert.deepEqual(ages('createdon'), moved(10));
  await run('records', 'shift', '+5d', '--table', 'x_task');
  await start({ ...time, situation: 'far' });
  assert.deepEqual(ages('createdon'), moved(15), 'the same setting goes on with the state');
  await start(time);
  assert.deepEqual(ages('createdon'), moved(1));
  await start({ ...time, situation: undefined });
  assert.deepEqual(ages('createdon'), moved(0));
});

test('10: changed moves of the chosen situation count at the next start, as another situation does', async (t) => {
  const near = (by) => ({
    situations: { near: { records: [{ tables: ['x_task'], shift: by }] } },
    situation: 'near',
  });
  const { ages, start } = await organization(t, { time: near('+1d') });
  const moved = (days) => before('createdon').map((age) => age - days * DAY);
  await start(near('+4d'));
  assert.deepEqual(ages('createdon'), moved(4));
  await start(near('+4d'));
  assert.deepEqual(ages('createdon'), moved(4));
});

test('3: a pack states the date of its own data, and the status names it until the settings say another', async (t) => {
  const packTime = { asOf: '2026-06-05' };
  const { ages, run } = await organization(t, { packTime });
  assert.deepEqual(
    ages('createdon'),
    before('createdon').map((age) => age - 10 * DAY),
  );
  const { status } = await run();
  assert.deepEqual([status.asOf, status.asOfPacks], [null, [{ pack: 'contoso', date: '2026-06-05', apply: 'start' }]]);
  const own = await organization(t, { packTime, time: { asOf: { date: '2026-06-05', apply: 'never' } } });
  assert.deepEqual(own.ages('createdon'), before('createdon'));
  assert.deepEqual((await own.run()).status.asOfPacks, []);
});

test('3: a row without a creation date gets the server time, which the date of the pack does not move', async (t) => {
  const attribute = (name, type) =>
    `<attribute PhysicalName="${name}"><Type>${type}</Type><Name>${name}</Name><LogicalName>${name}</LogicalName></attribute>`;
  const attributes = [
    attribute('x_taskid', 'primarykey'),
    attribute('x_name', 'nvarchar'),
    attribute('createdon', 'datetime'),
    attribute('modifiedon', 'datetime'),
  ].join('');
  const solution = {
    'solution/Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>Contoso</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
    'solution/Entities/x_Task/Entity.xml': `<Entity><Name>x_Task</Name><EntityInfo><entity Name="x_Task"><EntitySetName>x_tasks</EntitySetName><attributes>${attributes}</attributes></entity></EntityInfo></Entity>`,
  };
  const preset = { tables: { x_task: [{ x_taskid: id(7), x_name: 'No date' }] } };
  for (const packTime of [null, { asOf: '2026-06-05' }]) {
    const { ages } = await organization(t, { packTime, preset, solution });
    assert.deepEqual([ages('createdon'), ages('modifiedon')], [[0], [0]], JSON.stringify(packTime));
  }
});
