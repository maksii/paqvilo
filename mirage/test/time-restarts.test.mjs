// @test-kind contract: what a start, a reset and an import make of the server time and the moved dates of a state (mirage/docs/time.md); a local feature without a hosted counterpart
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createSimulator } from '../api.mjs';
import { runTimeCommand } from '../time-command.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { contactId, contoso, mappings, packStateFixture } from './fixtures/pack-state.mjs';
import { date } from './support/record-dates-store.mjs';

const DAY = 86_400_000;
const fields = { x_when: date(), x_day: date('DateOnly') };
const TYPES = {
  contact: { ...mappings.contact, fields },
  account: { ...mappings.account, fields },
};
const [C1, C2, A1, LATER] = [1, 2, 3, 4].map(contactId);
const OF = { [C1]: 'contact', [C2]: 'contact', [A1]: 'account', [LATER]: 'account' };
const DATES = { [C1]: '2026-11-28T08:00:00Z', [C2]: '2026-11-20T08:00:00Z', [A1]: '2026-11-25T08:00:00Z' };
const text = (ms) => new Date(ms).toISOString().replace('.000Z', 'Z');
const row = (id) => ({ [`${OF[id]}id`]: id, x_when: DATES[id] ?? '2026-10-01T08:00:00Z' });
const packOf = (preset = {}, more = {}) =>
  contoso({
    presets: () => ({
      base: { name: 'Base', description: 'Rows', mappings: TYPES, tables: { contact: [row(C1), row(C2)] }, ...preset },
      ...more,
    }),
  });

const HOSTS = {
  portal: {},
  'portal of a shared organization': { shared: true },
  'dataverse-api': { runtime: { kind: 'dataverse-api' } },
  'model-driven': { runtime: { kind: 'model-driven' } },
};
/** Starts the same state again and again: `start(pack, { time, … })` closes the runtime before. */
async function hostOf(t, name) {
  const { root, start: startPortal } = await packStateFixture(t);
  const { shared, runtime } = HOSTS[name];
  let app = null;
  if (shared) {
    await fs.cp(path.join(root, 'portal'), path.join(root, 'sibling'), { recursive: true });
    const page = path.join(root, 'sibling', 'web-pages', 'home', 'Home.webpage.yml');
    await fs.writeFile(page, (await fs.readFile(page, 'utf8')).replaceAll('44444444', '55555555'));
    await fs.writeFile(
      path.join(root, 'sibling', 'website.yml'),
      'adx_name: Fabrikam\nadx_websiteid: 22222222-2222-4222-8222-222222222222\n',
    );
  }
  if (runtime) {
    await fs.mkdir(path.join(root, 'solution', 'Other'), { recursive: true });
    await fs.writeFile(
      path.join(root, 'solution', 'Other', 'Solution.xml'),
      '<ImportExportXml><SolutionManifest><UniqueName>Contoso</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
    );
  }
  const startStandalone = async (pack, options) => {
    const started = await createSimulator({
      runtime,
      projectRoot: root,
      solutionRoots: [path.join(root, 'solution')],
      stateFile: path.join(root, 'state', 'state.json'),
      packs: [pack],
      preset: 'base',
      port: 0,
      watch: false,
      dataverse: { enabled: true, tls: false, tds: { enabled: false } },
      ...options,
    });
    ownedFixture(t).add(() => started.close());
    return started;
  };
  const next = async (pack, options) => {
    await app?.close();
    app = null;
    if (runtime) app = await startStandalone(pack, options);
    else
      app = await startPortal(pack, {
        ...(shared ? { additionalPortals: [{ sourceDir: path.join(root, 'sibling'), port: 0 }] } : {}),
        ...options,
      });
    return app;
  };
  return Object.assign(next, { root });
}

const rowsOf = (app) =>
  Object.fromEntries(
    ['contact', 'account']
      .flatMap((table) => app.store.tableRows(table).map((item) => [item[`${table}id`], item.x_when]))
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  );
const movesOf = (app) =>
  app.time
    .status()
    .records.moves.map(({ source, label }) => `${source} ${label}`)
    .toReversed();
const tables = ['contact', 'account'];
const columns = ['x_when'];
const FORMS = {
  shift: { near: { shift: '+5d' }, far: { shift: '+20d' } },
  newest: { near: { newest: { column: 'x_when', ago: '10m' } }, far: { newest: { column: 'x_when', ago: '3d' } } },
};
const situationsOf = (form) =>
  Object.fromEntries(
    Object.entries(FORMS[form]).map(([name, move]) => [name, { records: [{ tables, columns, ...move }] }]),
  );
/** The dates that a situation gives `dates` when it is applied at `at`. */
function applied(form, name, dates, at) {
  const values = Object.values(dates).map(Date.parse);
  const by = {
    shift: () => ({ near: 5, far: 20 })[name] * DAY,
    newest: () => Math.floor(at / 1000) * 1000 - { near: 600_000, far: 3 * DAY }[name] - Math.max(...values),
  }[form]();
  return Object.fromEntries(Object.entries(dates).map(([id, value]) => [id, text(Date.parse(value) + by)]));
}
const plus = (dates, days) =>
  Object.fromEntries(Object.entries(dates).map(([id, value]) => [id, text(Date.parse(value) + days * DAY)]));

// What a state holds, in layers: the original dates, a move before the situation, the situation, and a move after it. A start
// with `presetMode: always` stores the contacts again, and a portal then has no other rows of the pack's tables.
async function walk(start, { form, presetMode, portal, began }) {
  const pack = packOf();
  const again = presetMode === 'always';
  const settings = (situation) => ({
    presetMode,
    time: { situations: situationsOf(form), ...(situation ? { situation } : {}) },
  });
  const stored = (dates) =>
    again && portal ? Object.fromEntries(Object.entries(dates).filter(([id]) => OF[id] === 'contact')) : dates;
  const kept = (dates, fresh) =>
    Object.fromEntries(
      Object.entries(stored(dates)).map(([id, value]) => [id, again && OF[id] === 'contact' ? fresh[id] : value]),
    );
  const create = (app, id) => app.store.create('account', row(id), { admin: true });
  const original = { ...DATES };
  let app,
    beneath,
    manual = 0;
  const at = () => Date.parse(app.time.status().records.moves.find(({ source }) => source === 'setting').at);
  const check = (expected, moves, note) => {
    const rows = rowsOf(app);
    delete rows[LATER];
    assert.deepEqual(rows, expected, note);
    assert.deepEqual(movesOf(app), moves, note);
  };

  if (began === 'new') {
    app = await start(pack, settings('near'));
    delete original[A1];
    beneath = original;
  } else {
    app = await start(pack, settings());
    await create(app, A1);
    if (began === 'kept, with a move') {
      await app.time.records({ tables, columns, shift: '+100d' });
      beneath = kept(plus(original, 100), original);
      manual = again && portal ? 0 : 1;
    } else beneath = stored(original);
    app = await start(pack, settings('near'));
  }
  const requests = manual ? ['request null'] : [];
  let dates = applied(form, 'near', beneath, at());
  check(dates, [...requests, 'setting near'], 'the situation is applied');
  const first = at();
  await create(app, LATER);
  for (const note of ['the same situation', 'the same situation, once more']) {
    app = await start(pack, settings('near'));
    check(dates, [...requests, 'setting near'], note);
    assert.equal(at(), first);
  }
  // A move on top of it goes with the rows that are stored again.
  await app.time.records({ tables, columns, shift: '+1d' });
  const top = kept(plus(dates, 1), dates);
  app = await start(pack, settings('near'));
  check(top, [...requests, 'setting near', ...(again && portal ? [] : ['request null'])], 'a move after it');

  for (const note of ['another situation', 'another situation, once more']) {
    app = await start(pack, settings('far'));
    if (note === 'another situation') dates = applied(form, 'far', { ...beneath, ...later(app) }, at());
    const expected = { ...dates };
    if (rowsOf(app)[LATER]) assert.equal(rowsOf(app)[LATER], expected[LATER], note);
    delete expected[LATER];
    check(expected, [...requests, 'setting far'], note);
  }
  for (const note of ['no situation', 'no situation, once more']) {
    app = await start(pack, settings());
    check(beneath, requests, note);
  }
  if (rowsOf(app)[LATER]) assert.equal(rowsOf(app)[LATER], '2026-10-01T08:00:00Z');
  if (requests.length) await app.time.undo();
  check(stored(original), [], 'everything taken back');
}
const later = (app) => (rowsOf(app)[LATER] ? { [LATER]: '2026-10-01T08:00:00Z' } : {});

const BEGAN = ['new', 'kept', 'kept, with a move'];
for (const name of Object.keys(HOSTS))
  for (const presetMode of ['always', 'bootstrap'])
    for (const form of Object.keys(FORMS))
      // The other two hosts start through the same code as these, so one walk of each kind shows that it reaches them.
      for (const began of ['portal', 'dataverse-api'].includes(name) ? BEGAN : BEGAN.slice(2))
        test(`${name}, ${presetMode}, ${form}, a state that is ${began}: each date moves once and comes back`, async (t) => {
          await walk(await hostOf(t, name), { form, presetMode, portal: !HOSTS[name].runtime, began });
        });

const situation = (...records) => ({ records });
const shift = (by, more = {}) => ({ tables, columns, shift: by, ...more });

// The startup preset names the situation, and the settings choose none.
for (const name of ['portal', 'dataverse-api'])
  test(`${name}: the situation of a startup preset stays with the state until the preset names another one`, async (t) => {
    const start = await hostOf(t, name);
    const time = {
      situations: {
        near: { server: { at: '2026-12-10T12:00:00Z', frozen: true }, ...situation(shift('+5d')) },
        far: situation(shift('+20d')),
      },
    };
    const at = (days) => text(Date.parse(DATES[C1]) + days * DAY);
    const seen = (app) => [rowsOf(app)[C1], app.time.status().server.slice(0, 13), movesOf(app).join()];
    const near = packOf({ timeSituation: 'near' });
    let app = await start(near, { time, presetMode: 'always' });
    assert.deepEqual(seen(app), [at(5), '2026-12-10T12', 'setting near']);
    await app.time.shift('+1h');
    for (const presetMode of ['always', 'bootstrap', 'always']) {
      app = await start(near, { time, presetMode });
      assert.deepEqual(seen(app), [at(5), '2026-12-10T13', 'setting near'], presetMode);
    }
    // A kept state does not take the preset again, so what the preset names now says nothing.
    app = await start(packOf(), { time, presetMode: 'bootstrap' });
    assert.deepEqual(seen(app), [at(5), '2026-12-10T13', 'setting near']);
    app = await start(packOf({ timeSituation: 'far' }), { time, presetMode: 'always' });
    assert.deepEqual([rowsOf(app)[C1], app.time.status().moved, movesOf(app)], [at(20), false, ['setting far']]);
    app = await start(packOf(), { time, presetMode: 'always' });
    assert.deepEqual([rowsOf(app)[C1], app.time.status().moved, movesOf(app)], [at(0), false, []]);
    if (name !== 'portal') return;
    // A reset builds the state as its first start did.
    app = await start(near, { time, presetMode: 'always' });
    await app.time.reset();
    assert.deepEqual(seen(app), [at(5), '2026-12-10T12', 'setting near']);
    await app.time.undo();
    assert.equal((await app.call('/reset', 'POST', {})).status, 200);
    assert.deepEqual(seen(app), [at(5), '2026-12-10T12', 'setting near']);
  });

const KEYED = {
  ...TYPES,
  contact: { ...TYPES.contact, alternateKeys: [{ name: 'x_contact_day', attributes: ['x_day'] }] },
};
const keyed = (days, more) =>
  packOf(
    {
      mappings: KEYED,
      tables: { contact: days.map((x_day, index) => ({ contactid: contactId(index + 1), x_day })) },
    },
    more,
  );
const daysOf = (app) => app.store.tableRows('contact').map((item) => item.x_day);
const notMoved = (app) => app.state().diagnostics.filter(({ code }) => code === 'RECORD_DATES_NOT_MOVED').length;

test('a situation that cannot be taken back stays as a whole, and each start tries again', async (t) => {
  const start = await hostOf(t, 'portal');
  const move = (by) => situation({ tables: ['contact'], ids: [C1], shift: by });
  const situations = {
    near: { server: { at: '2026-12-10T12:00:00Z', frozen: true }, ...move('+5d') },
    far: { server: { at: '2027-01-01T00:00:00Z', frozen: true }, ...move('+20d') },
  };
  const pack = keyed(['2026-11-28']);
  let app = await start(pack, { time: { situations, situation: 'near' } });
  await app.store.create('contact', { contactid: LATER, x_day: '2026-11-28' }, { admin: true });
  const seen = () => [daysOf(app), app.time.status().server.slice(0, 13), app.time.status().situation, movesOf(app)];
  const near = [['2026-12-03', '2026-11-28'], '2026-12-10T12', 'near', ['setting near']];
  for (const settings of [{ situation: 'far' }, { situation: 'far' }, {}]) {
    app = await start(pack, { time: { situations, ...settings } });
    assert.deepEqual([...seen(), notMoved(app)], [...near, 1]);
  }
  // A change of the time does not make the state one that started with `far`.
  app = await start(pack, { time: { situations, situation: 'far' } });
  await app.time.shift('+1h');
  app = await start(pack, { time: { situations, situation: 'far' } });
  assert.deepEqual([daysOf(app), app.time.status().server.slice(0, 13), notMoved(app)], [near[0], '2026-12-10T13', 1]);
  await assert.rejects(app.time.reset(), { code: 'DuplicateKey' });
  await app.store.remove('contact', LATER, { admin: true });
  const far = [['2026-12-18'], '2027-01-01T00', 'far', ['setting far']];
  const dry = await app.time.reset({ dryRun: true });
  assert.equal(daysOf(app)[0], '2026-12-03');
  const { change } = await app.time.reset();
  assert.deepEqual(seen(), far);
  assert.deepEqual([dry.change.records, dry.change.again], [change.records, change.again]);
  app = await start(pack, { time: { situations, situation: 'far' } });
  assert.deepEqual([...seen(), notMoved(app)], [...far, 0]);
});

test('a situation that a start refuses leaves the state as it was', async (t) => {
  const start = await hostOf(t, 'dataverse-api');
  const move = (by) => situation({ tables: ['contact'], shift: by });
  const situations = { near: move('+5d'), bad: move('+1mo') };
  const pack = keyed(['2026-01-29', '2026-01-31']);
  const options = { presetMode: 'bootstrap' };
  await start(pack, { ...options, time: { situations, situation: 'near' } });
  for (const _ of [1, 2])
    await assert.rejects(start(pack, { ...options, time: { situations, situation: 'bad' } }), { code: 'DuplicateKey' });
  const app = await start(pack, { ...options, time: { situations, situation: 'near' } });
  assert.deepEqual([daysOf(app), movesOf(app)], [['2026-02-03', '2026-02-05'], ['setting near']]);
});

test('a preset and its situation are applied both or not at all', async (t) => {
  const start = await hostOf(t, 'portal');
  const rows = ['2026-01-29', '2026-01-31'].map((x_day, index) => ({ contactid: contactId(index + 11), x_day }));
  const named = (timeSituation) => ({
    name: timeSituation,
    description: 'Rows',
    mappings: KEYED,
    tables: { contact: rows },
    timeSituation,
  });
  const move = (by) => situation({ tables: ['contact'], shift: by });
  const later = { server: { at: '2027-06-01T00:00:00Z', frozen: true } };
  const app = await start(keyed(['2026-11-28'], { bad: named('bad'), good: named('good') }), {
    time: { situations: { bad: { ...later, ...move('+1mo') }, good: { ...later, ...move('+1d') } } },
  });
  const before = JSON.stringify(app.store.snapshot());
  const refused = await app.call('/presets/bad/apply', 'POST', {});
  assert.deepEqual([refused.status, refused.value.error.code], [409, 'DuplicateKey']);
  assert.equal(JSON.stringify(app.store.snapshot()), before);
  assert.equal(app.time.status().moved, false);
  assert.equal((await app.call('/presets/good/apply', 'POST', {})).status, 200);
  assert.deepEqual(daysOf(app), ['2026-01-30', '2026-02-01']);
  assert.equal(app.time.status().server, '2027-06-01T00:00:00.000Z');
});

test('time reset takes back a move that lies under the situation, and applies the situation again', async (t) => {
  const start = await hostOf(t, 'portal');
  const situations = {
    near: {
      server: { at: '2026-12-10T12:00:00Z', frozen: true },
      ...situation({ tables: ['contact'], ids: [C1], columns, shift: '+5d' }),
    },
  };
  let app = await start(packOf(), {});
  await app.time.records({ tables: ['contact'], columns, shift: '+100d' });
  const time = { situations, situation: 'near' };
  app = await start(packOf(), { time });
  await app.time.shift('+9d');
  await app.time.records({ tables: ['contact'], columns, shift: '+1h' });
  const moved = rowsOf(app);
  const dry = await app.time.reset({ dryRun: true });
  let printed = '';
  const stdout = { write: (chunk) => (printed += chunk) };
  assert.equal(
    await runTimeCommand(['reset', '--dry-run', '--origin', app.url], { stdout, stderr: stdout }),
    0,
    printed,
  );
  assert.match(printed, /applied again, the situation of the settings:/);
  assert.deepEqual([rowsOf(app), movesOf(app).length], [moved, 3]);
  const { change } = await app.time.reset();
  assert.deepEqual([dry.change.records, dry.change.again], [change.records, change.again]);
  assert.deepEqual(rowsOf(app), { [C1]: '2026-12-03T08:00:00Z', [C2]: DATES[C2] });
  assert.deepEqual([app.time.status().server, movesOf(app)], ['2026-12-10T12:00:00.000Z', ['setting near']]);
  const reset = rowsOf(app);
  app = await start(packOf(), { time });
  assert.deepEqual(rowsOf(app), reset);
  app = await start(packOf(), {});
  assert.deepEqual([rowsOf(app), movesOf(app)], [{ [C1]: DATES[C1], [C2]: DATES[C2] }, []]);
});

test('an imported state gets the situation of the settings once, and gives back the one it came with', async (t) => {
  const [first, second] = [await hostOf(t, 'portal'), await hostOf(t, 'portal')];
  const situations = { near: situation(shift('+5d')), far: situation(shift('+20d')) };
  const near = { time: { situations, situation: 'near' } };
  const at = (days) => text(Date.parse(DATES[C1]) + days * DAY);
  const seen = (app) => [rowsOf(app)[C1], ...movesOf(app)];
  const exported = async (app) => (await app.call('/state/export')).value;
  const importInto = async (app, state) => {
    const { status, value } = await app.call('/state/import', 'POST', state);
    assert.equal(status, 200, JSON.stringify(value));
  };
  let source = await first(packOf(), near);
  await source.time.records(shift('+1d'));
  const own = await exported(source);
  source = await first(packOf(), { time: { situations } });
  const plain = await exported(source);
  source = await first(packOf(), { time: { situations, situation: 'far' } });
  const other = await exported(source);

  for (const [state, expected, settings] of [
    [own, [at(6), 'setting near', 'request null'], near],
    [plain, [at(5), 'setting near'], near],
    [other, [at(5), 'setting near'], near],
    [other, [at(0)], { time: { situations } }],
    [plain, [at(0)], { time: { situations } }],
  ]) {
    let app = await second(packOf(), settings);
    await importInto(app, structuredClone(state));
    assert.deepEqual(seen(app), expected);
    for (const _ of [1, 2]) {
      app = await second(packOf(), settings);
      assert.deepEqual(seen(app), expected, 'the next start');
    }
  }
});

test('an import whose dates the situation cannot move changes nothing', async (t) => {
  const start = await hostOf(t, 'portal');
  const situations = { month: situation({ tables: ['contact'], shift: '+1mo' }) };
  let app = await start(keyed(['2026-01-29', '2026-01-31']), { time: { situations } });
  const state = (await app.call('/state/export')).value;
  state.tables.contact.forEach((item, index) => (item.contactid = contactId(index + 21)));
  await app.store.remove('contact', C2, { admin: true });
  app = await start(keyed([]), { time: { situations, situation: 'month' } });
  const before = [daysOf(app), movesOf(app)];
  assert.deepEqual(before, [['2026-02-28'], ['setting month']]);
  const { status, value } = await app.call('/state/import', 'POST', state);
  assert.deepEqual([status, value.error.code], [409, 'DuplicateKey']);
  assert.deepEqual([daysOf(app), movesOf(app)], before);
});

test('rows that a dataset adds or a refresh stores again get the situation once, on every site', async (t) => {
  const start = await hostOf(t, 'portal of a shared organization');
  const dated = (id, days) => ({
    tables: { [OF[id]]: [{ ...row(id), x_when: text(Date.parse(DATES[id] ?? DATES[C1]) + days * DAY) }] },
  });
  const data = (days) => ({ ...packOf(), datasets: { own: () => dated(A1, days), more: () => dated(LATER, days) } });
  const dataset = (id) => ({ id, pack: 'contoso' });
  const situations = { near: situation({ tables, columns, newest: { column: 'x_when', ago: '10m' } }) };
  const options = (own, more = {}) => ({
    startupProfile: { name: 'team', datasets: own.map(dataset) },
    time: { situations, situation: 'near' },
    ...more,
  });
  let app = await start(data(0), options([]));
  const first = rowsOf(app);
  app = await start(data(0), options(['own', 'more']));
  const added = rowsOf(app);
  assert.deepEqual([added[C1], added[C2]], [first[C1], first[C2]], 'the rows it had stay');
  // The newest of the new ones lands where the situation put the newest row at the first start.
  assert.deepEqual([added[LATER], added[A1]], [first[C1], text(Date.parse(first[C1]) - 3 * DAY)]);
  assert.deepEqual(movesOf(app), ['setting near']);
  app = await start(data(0), options(['own', 'more']));
  assert.deepEqual(rowsOf(app), added);
  app = await start(data(0), options(['own', 'more'], { refreshDatasets: ['own'] }));
  assert.deepEqual([rowsOf(app), movesOf(app)], [added, ['setting near']], 'a refresh stores the same row again');
  await app.time.undo();
  assert.deepEqual(rowsOf(app), { ...DATES, [LATER]: DATES[C1] });
});

test('a record that somebody deleted does not stop the start of a state whose situation names it', async (t) => {
  const start = await hostOf(t, 'portal');
  const pack = { ...packOf(), datasets: { own: () => ({ tables: { account: [row(A1)] } }) } };
  const situations = {
    near: situation({ tables: ['contact'], ids: [C1], shift: '+5d' }, shift('+1d', { tables: ['account'] })),
  };
  const options = { time: { situations, situation: 'near' }, presetMode: 'bootstrap' };
  let app = await start(pack, options);
  await app.store.remove('contact', C1, { admin: true });
  app = await start(pack, { ...options, startupProfile: { name: 'team', datasets: [{ id: 'own', pack: 'contoso' }] } });
  assert.deepEqual(rowsOf(app), { [C2]: DATES[C2], [A1]: '2026-11-26T08:00:00Z' });
});

test('undo takes the ID of one move or all, in the methods and over HTTP', async (t) => {
  const app = await (await hostOf(t, 'portal'))(packOf(), {});
  await app.time.records(shift('+1d'));
  const before = rowsOf(app);
  for (const id of ['m1', 'm9']) {
    await assert.rejects(app.time.undo({ id, all: true }), { status: 400, code: 'InvalidRequest' });
    const { status, value } = await app.call('/time', 'POST', { action: 'undo', id, all: true });
    assert.deepEqual([status, value.error.code], [400, 'InvalidRequest']);
  }
  assert.deepEqual([rowsOf(app), movesOf(app)], [before, ['request null']]);
  await app.time.undo({ id: 'm1', all: false });
  assert.deepEqual(movesOf(app), []);
});

// The account of these belongs to a DATA file of the pack, and the contacts to the preset.
const DATA_HOSTS = ['portal', 'dataverse-api'];
for (const name of DATA_HOSTS)
  for (const presetMode of ['always', 'bootstrap'])
    test(`${name}, ${presetMode}: a DATA file of the pack and the state agree on what the situation moved`, async (t) => {
      const start = await hostOf(t, name);
      const root = await fs.realpath(start.root);
      const file = path.join(root, 'data.json'),
        pack = path.join(root, 'pack.mjs');
      await fs.writeFile(file, JSON.stringify({ rows: [row(A1)], schema: {} }));
      const presets = JSON.stringify({
        base: { name: 'Base', description: 'Rows', mappings: TYPES, tables: { contact: [row(C1), row(C2)] } },
      });
      await fs.writeFile(
        pack,
        `export default { id: 'contoso', name: 'Contoso', description: 'Invented pack', matches: () => true,
  presets: () => (${presets}),
  dataFiles: [{ file: 'data.json', tables: { account: { path: ['rows'], idColumn: 'accountid' } }, schemaPath: ['schema'] }] };`,
      );
      const inFile = async () => JSON.parse(await fs.readFile(file, 'utf8')).rows[0].x_when;
      const situations = { near: situation(shift('+5d')), far: situation(shift('+20d')) };
      for (const [chosen, days] of [
        ['near', 5],
        ['near', 5],
        ['near', 5],
        ['far', 20],
        ['far', 20],
        [null, 0],
        [null, 0],
      ]) {
        const app = await start(pack, {
          presetMode,
          simulation: { level: 'simulation' },
          time: { situations, ...(chosen ? { situation: chosen } : {}) },
        });
        const expected = plus(DATES, days);
        assert.deepEqual([rowsOf(app), await inFile()], [expected, expected[A1]], chosen);
        assert.deepEqual(movesOf(app), chosen ? [`setting ${chosen}`] : [], chosen);
        // What the running host refuses for a table without a DATA file, it refuses as before.
        await assert.rejects(app.time.records(shift('+1d', { tables: ['contact'] })), {
          code: 'SimulationDataTargetRequired',
        });
      }
    });

const RELATIVE = {
  shift: { shift: '+5d' },
  newest: { newest: { column: 'x_when', ago: '10m' } },
  at: { at: { column: 'x_when', ago: '10m', keep: true } },
  spread: { spread: { last: '24h', column: 'x_when' } },
};
for (const name of DATA_HOSTS)
  for (const [form, move] of Object.entries(RELATIVE))
    test(`${name}, ${form}: a date relative to now and the fixed ones beside it move once`, async (t) => {
      const start = await hostOf(t, name);
      const mapping = { ...TYPES.contact, fields: { ...fields, x_other: date() } };
      const contacts = (other = '2026-06-01T00:00:00Z', more = []) => [
        { contactid: C1, x_when: { $time: '-1h' }, x_other: other },
        { contactid: C2, x_when: '2026-12-10T11:30:00Z', x_other: '2026-06-02T00:00:00Z' },
        ...more,
      ];
      let now = Date.parse('2026-12-10T12:00:00Z');
      const run = async (rows, situations = { near: situation({ tables: ['contact'], ...move }) }) => {
        const app = await start(packOf({ mappings: { contact: mapping }, tables: { contact: rows } }), {
          presetMode: 'always',
          clock: { now: () => now },
          time: { situations, ...(situations.near ? { situation: 'near' } : {}) },
        });
        now += 10 * DAY;
        assert.deepEqual(movesOf(app), situations.near ? ['setting near'] : []);
        return Object.fromEntries(
          app.store.tableRows('contact').map((item) => [item.contactid, [item.x_when, item.x_other]]),
        );
      };
      const first = await run(contacts());
      assert.notEqual(first[C1][1], '2026-06-01T00:00:00Z');
      for (const _ of [2, 3]) assert.deepEqual(await run(contacts()), first);
      // A date that the preset changed moves as far as the first start would have moved it, and the others stay.
      const changed = { ...first, [C1]: [first[C1][0], text(Date.parse(first[C1][1]) + 2 * DAY)] };
      assert.deepEqual(await run(contacts('2026-06-03T00:00:00Z')), changed);
      assert.deepEqual(await run(contacts('2026-06-03T00:00:00Z')), changed);
      // A new row beside them, with a time relative to the first start.
      const added = [{ contactid: LATER, x_when: { $time: '-2h' }, x_other: '2026-06-05T00:00:00Z' }];
      const more = await run(contacts('2026-06-03T00:00:00Z', added));
      assert.deepEqual({ [C1]: more[C1], [C2]: more[C2] }, changed);
      assert.match(more[LATER][0], form === 'shift' ? /^2026-12-15T10:00/ : /^2026-12-(09|10)T/);
      assert.deepEqual(await run(contacts('2026-06-03T00:00:00Z', added)), more);
      const back = await run(contacts('2026-06-03T00:00:00Z', added), {});
      assert.deepEqual(
        [back[C1][1], back[C2]],
        ['2026-06-03T00:00:00Z', ['2026-12-10T11:30:00Z', '2026-06-02T00:00:00Z']],
      );
    });

test('the first situation again ends a blocked change, and keeps the moves and the time a person set', async (t) => {
  const start = await hostOf(t, 'portal');
  const situations = {
    near: situation(shift('+5d', { columns: ['x_day'] })),
    far: situation(shift('+20d', { columns: ['x_day'] })),
  };
  const pack = keyed(['2026-11-28']);
  const run = (chosen) => start(pack, { time: { situations, ...(chosen ? { situation: chosen } : {}) } });
  let app = await run('near');
  await app.store.create('contact', { contactid: LATER, x_day: '2026-11-28' }, { admin: true });
  await app.time.records({ tables: ['contact'], ids: [C1], shift: '+1d' });
  await app.time.set('2027-03-01T00:00:00Z', { frozen: true });
  const seen = () => [daysOf(app), app.time.status().server, movesOf(app), notMoved(app)];
  const near = [['2026-12-04', '2026-11-28'], '2027-03-01T00:00:00.000Z', ['setting near', 'request null']];
  for (const [chosen, findings] of [
    ['far', 1],
    ['near', 0],
    ['near', 0],
    [null, 1],
    ['near', 0],
  ]) {
    app = await run(chosen);
    assert.deepEqual(seen(), [...near, findings], String(chosen));
  }
  await app.store.remove('contact', LATER, { admin: true });
  app = await run('near');
  assert.deepEqual(seen(), [['2026-12-04'], ...near.slice(1), 0]);
});

test('rows that a preset stores again keep the earlier situation while the change is blocked', async (t) => {
  const start = await hostOf(t, 'dataverse-api');
  const account = { ...TYPES.account, alternateKeys: [{ name: 'x_account_day', attributes: ['x_day'] }] };
  const pack = packOf({ mappings: { ...TYPES, account } });
  const situations = Object.fromEntries(
    Object.entries({ near: '+5d', far: '+20d' }).map(([key, by]) => [key, situation({ tables, shift: by })]),
  );
  const run = (chosen) =>
    start(pack, { presetMode: 'always', time: { situations, ...(chosen ? { situation: chosen } : {}) } });
  let app = await run();
  const create = (id) => app.store.create('account', { accountid: id, x_day: '2026-11-28' }, { admin: true });
  await create(A1);
  app = await run('near');
  await create(LATER);
  const near = [rowsOf(app)[C1], rowsOf(app)[C2]];
  assert.deepEqual(near, [plus(DATES, 5)[C1], plus(DATES, 5)[C2]]);
  for (const [chosen, findings] of [
    ['far', 1],
    ['far', 1],
    ['near', 0],
  ]) {
    app = await run(chosen);
    assert.deepEqual([rowsOf(app)[C1], rowsOf(app)[C2]], near, chosen);
    assert.deepEqual([movesOf(app), notMoved(app)], [['setting near'], findings], chosen);
  }
  await app.store.remove('account', LATER, { admin: true });
  app = await run();
  assert.deepEqual([rowsOf(app)[C1], movesOf(app)], [DATES[C1], []]);
});

test('a dry run of a reset that has to undo and apply is refused inside a transaction', async (t) => {
  const start = await hostOf(t, 'portal');
  let app = await start(packOf(), {});
  await app.time.records(shift('+100d'));
  app = await start(packOf(), { time: { situations: { near: situation(shift('+5d')) }, situation: 'near' } });
  const before = JSON.stringify(app.store.snapshot());
  await app.store.transact(() =>
    assert.rejects(app.time.reset({ dryRun: true }), { status: 409, code: 'TransactionOpen' }),
  );
  assert.equal(JSON.stringify(app.store.snapshot()), before);
  assert.equal((await app.time.reset({ dryRun: true })).change.again.rows, 2);
  assert.equal(JSON.stringify(app.store.snapshot()), before);
});
