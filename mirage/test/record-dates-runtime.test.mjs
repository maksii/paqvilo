// @test-kind contract: record dates in a running portal, over starts, resets and copies (mirage/docs/time.md, data-packs.md); a local feature without a hosted counterpart
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { contactId, contoso, mappings, packStateFixture } from './fixtures/pack-state.mjs';

const contact = (number, values) => ({ contactid: contactId(number), fullname: `Contact ${number}`, ...values });
const body = (tables) => ({ name: 'Base', description: 'Rows', mappings, tables });
const pack = (time, contacts, more) =>
  contoso({ time, presets: () => ({ base: body({ contact: contacts }) }), ...more });
const dates = (app, column = 'createdon') =>
  Object.fromEntries(app.store.tableRows('contact').map((row) => [row.fullname, row[column]]));
const at = (day) => ({ server: { at: `${day}T12:00:00Z`, frozen: true } });

test('a kept state stays fresh over starts, and a reset starts from the pack again', async (t) => {
  const { start } = await packStateFixture(t);
  const written = pack({ asOf: '2026-11-30' }, [
    contact(1, { createdon: '2026-11-28T08:00:00Z', birthdate: '1980-05-01' }),
    contact(2, { createdon: { $time: '-1h' } }),
  ]);
  const first = await start(written, { time: at('2026-12-10') });
  assert.deepEqual(dates(first), { 'Contact 1': '2026-12-08T08:00:00Z', 'Contact 2': '2026-12-10T11:00:00Z' });
  await first.store.create('contact', contact(9, { fullname: 'Mine' }), { admin: true });
  const mine = dates(first).Mine;
  await first.time.records([{ tables: ['contact'], ids: [contactId(1)], shift: '-7d' }]);
  assert.equal(dates(first)['Contact 1'], '2026-12-01T08:00:00Z');
  await first.close();

  const second = await start(written, { time: at('2026-12-12') });
  assert.deepEqual(dates(second), {
    'Contact 1': '2026-12-03T08:00:00Z',
    'Contact 2': '2026-12-12T11:00:00Z',
    Mine: mine,
  });
  assert.equal(second.time.status().records.active, 1);
  await second.time.undo();
  assert.equal(dates(second)['Contact 1'], '2026-12-10T08:00:00Z');
  assert.deepEqual(Object.values(dates(second, 'birthdate')).filter(Boolean), ['1980-05-01']);

  await second.time.records({ tables: ['contact'], shift: '-1y' });
  assert.equal((await second.call('/reset', 'POST', {})).status, 200);
  assert.equal(second.time.status().records.active, 0);
  assert.deepEqual(dates(second), { 'Contact 1': '2026-12-10T08:00:00Z', 'Contact 2': '2026-12-12T11:00:00Z' });
});

test('one name sets the time and moves the records, and a failed one changes neither', async (t) => {
  const { start } = await packStateFixture(t);
  const situations = {
    outage: {
      server: { at: '2026-12-31T16:00:00Z', frozen: true },
      records: [{ tables: ['contact'], newest: { column: 'createdon', ago: '10m' } }],
    },
    broken: { server: '+1y', records: [{ tables: ['contact'], shift: '-300y' }] },
  };
  const app = await start(pack({ situations }, [contact(1, { createdon: '2026-11-28T08:00:00Z' })]));
  assert.deepEqual(app.time.status().situations.toSorted(), ['broken', 'outage']);
  await app.time.apply('outage');
  assert.equal(app.time.status().server, '2026-12-31T16:00:00.000Z');
  assert.equal(dates(app)['Contact 1'], '2026-12-31T15:50:00Z');
  await assert.rejects(app.time.apply('broken'), { code: 'DateOutOfRange' });
  assert.equal(app.time.status().server, '2026-12-31T16:00:00.000Z');
  assert.equal(dates(app)['Contact 1'], '2026-12-31T15:50:00Z');
  await app.time.reset();
  assert.equal(dates(app)['Contact 1'], '2026-11-28T08:00:00Z');
});

test('datasets of a startup profile stay fresh, and one that a later start adds joins them', async (t) => {
  const { start } = await packStateFixture(t);
  const slice = (number) => () => ({
    provenance: { version: '1' },
    mappings,
    tables: { contact: [contact(number, { createdon: '2026-11-28T08:00:00Z' })] },
  });
  const written = pack({ asOf: '2026-11-30' }, [], { datasets: { one: slice(3), two: slice(4) } });
  const item = (id) => ({ id, pack: 'contoso' });
  await (await start(written, { datasets: [item('one')], time: at('2026-12-01') })).close();
  const second = await start(written, { datasets: [item('one'), item('two')], time: at('2026-12-05') });
  assert.deepEqual(dates(second), { 'Contact 3': '2026-12-03T08:00:00Z', 'Contact 4': '2026-12-03T08:00:00Z' });
  await second.close();
  const third = await start(written, { datasets: [item('one'), item('two')], time: at('2026-12-06') });
  assert.deepEqual(dates(third), { 'Contact 3': '2026-12-04T08:00:00Z', 'Contact 4': '2026-12-04T08:00:00Z' });
});

test('in a shared organization the rows of every site follow the pack of that site', async (t) => {
  const { root, start } = await packStateFixture(t);
  const sibling = path.join(root, 'sibling');
  await fs.cp(path.join(root, 'portal'), sibling, { recursive: true });
  await fs.writeFile(
    path.join(sibling, 'website.yml'),
    'adx_name: Fabrikam\nadx_websiteid: 22222222-2222-4222-8222-222222222222\n',
  );
  const page = path.join(sibling, 'web-pages', 'home', 'Home.webpage.yml');
  await fs.writeFile(
    page,
    (await fs.readFile(page, 'utf8')).replace(/webpageid: .*/, 'webpageid: 55555555-5555-4555-8555-555555555555'),
  );
  const values = {
    createdon: '2026-11-28T08:00:00Z',
    birthdate: '2026-11-28',
    lastusedincampaign: '2026-11-28T08:00:00Z',
  };
  const second = {
    ...pack({ asOf: '2026-11-29', exclude: ['lastusedincampaign'] }, [], {
      datasets: { two: () => ({ tables: { contact: [contact(2, values)] } }) },
    }),
    id: 'fabrikam',
    presets: () => ({}),
    matches: ({ portal }) => portal.website.id.startsWith('2222'),
  };
  const first = {
    ...pack({ asOf: '2026-11-30' }, [contact(1, values)]),
    matches: ({ portal }) => portal.website.id.startsWith('1111'),
  };
  const options = {
    packs: [first, second],
    additionalPortals: [
      {
        sourceDir: sibling,
        port: 0,
        startupProfile: { name: 'team', datasets: [{ id: 'two', pack: 'fabrikam' }] },
      },
    ],
  };
  for (const [day, one, two] of [
    ['2026-12-01', '2026-11-29', '2026-11-30'],
    ['2026-12-10', '2026-12-08', '2026-12-09'],
  ]) {
    const app = await start(first, { ...options, time: at(day) });
    assert.deepEqual(dates(app), { 'Contact 1': `${one}T08:00:00Z`, 'Contact 2': `${two}T08:00:00Z` }, day);
    assert.equal(dates(app, 'lastusedincampaign')['Contact 2'], '2026-11-28T08:00:00Z', day);
    await app.close();
  }
});
