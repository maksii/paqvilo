// @test-kind compatibility: Microsoft Learn "Behavior and format of the Date and Time column", "Attribute requirement level" and Xrm.WebApi updateRecord; the 2200000007 refusal keeps the shape recorded for a visible empty required column
// Dates, required columns and script writes on a real record form: what is stored, and what the form shows after a reload.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { modelDrivenFixture } from '../test/model-driven-fixture.mjs';
import { sharedBrowser, appsOrigin } from './shared-browser.mjs';

const chrome = sharedBrowser();
const COPPER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const label = (name) => `<labels><label description="${name}" languagecode="1033"/></labels>`;
const attribute = (name, type, extra = '') =>
  `<attribute PhysicalName="${name}"><Name>${name}</Name><LogicalName>${name}</LogicalName><Type>${type}</Type>${extra}<displaynames><displayname description="${name}" languagecode="1033"/></displaynames></attribute>`;
const row = (name, cell = '') =>
  `<row><cell ${cell}>${label(name)}<control id="${name}" datafieldname="${name}"/></cell></row>`;
const section = (name, rows, extra = '') =>
  `<section name="${name}" ${extra}>${label(name)}<rows>${rows}</rows></section>`;
const tab = (name, sections, extra = '') =>
  `<tab name="${name}" ${extra}>${label(name)}<columns><column><sections>${sections}</sections></column></columns></tab>`;

/** The invented app with extra columns and form parts; `open` shows a record form and waits until its API is ready. */
async function fixture(t, { attributes = '', rows = '', sections = '', tabs = '', columns = '', timezoneId } = {}) {
  const project = await modelDrivenFixture(t, { defer: true, modelDriven: { trustedExtensions: true } });
  const edit = async (relative, change) => {
    const file = path.join(project.solutionDir, 'Entities/x_item', relative);
    await fs.writeFile(file, change(await fs.readFile(file, 'utf8')));
  };
  await edit('Entity.xml', (xml) => xml.replace('</attributes>', `${attributes}</attributes>`));
  await edit('FormXml/main/item.xml', (xml) =>
    xml.replace('</rows></section>', `${rows}</rows></section>${sections}`).replace('</tabs>', `${tabs}</tabs>`),
  );
  await edit('SavedQueries/items.xml', (xml) => xml.replace('</row></grid>', `${columns}</row></grid>`));
  const sim = await project.start();
  const page = await chrome.page(t, timezoneId ? { timezoneId } : undefined);
  const open = async (id) => {
    const target = `/main.aspx?appname=x_example&pagetype=entityrecord&etn=x_item${id ? `&id=${id}` : ''}`;
    await page.goto(appsOrigin(sim, sim.origin ?? sim.url) + target);
    await page.waitForFunction(
      () => document.documentElement.dataset.mirageAppState === 'ready' && Boolean(globalThis.Xrm),
    );
  };
  return { page, open };
}
/** Saves the open form; answers 'saved' or the refusal. */
const save = (page) =>
  page.evaluate(async () => {
    try {
      await window.Xrm.Page.data.save();
      return 'saved';
    } catch (error) {
      return { code: error.errorCode, message: error.message };
    }
  });

for (const { timezoneId, midnight } of [
  { timezoneId: 'Europe/Berlin', midnight: '2026-03-04T23:00:00' },
  { timezoneId: 'America/New_York', midnight: '2026-03-05T05:00:00' },
])
  test(`dates set by a script or typed by the user stay the same day after a save and reload in ${timezoneId}`, async (t) => {
    const { page, open } = await fixture(t, {
      timezoneId,
      attributes:
        attribute('x_day', 'datetime', '<Format>date</Format><Behavior>2</Behavior>') +
        attribute('x_clock', 'datetime', '<Format>datetime</Format><Behavior>3</Behavior>') +
        attribute('x_localday', 'datetime', '<Format>date</Format><Behavior>1</Behavior>'),
      rows: row('x_day') + row('x_clock') + row('x_localday'),
      columns: '<cell name="x_day" width="90"/><cell name="x_localday" width="90"/>',
    });
    await open(COPPER);
    await page.evaluate(() => {
      const set = (name, value) => window.Xrm.Page.getAttribute(name).setValue(value);
      set('x_day', new Date(2026, 2, 5));
      set('x_clock', new Date(2026, 2, 5, 14, 30));
    });
    await page.locator('#field-x_localday').fill('3/5/2026');
    await page.locator('#field-x_localday').press('Tab');
    assert.equal(await save(page), 'saved');
    await open(COPPER);
    const read = await page.evaluate(async (id) => {
      const stored = await window.Xrm.WebApi.retrieveRecord('x_item', id, '?$select=x_day,x_clock,x_localday');
      const local = (name) => {
        const date = window.Xrm.Page.getAttribute(name).getValue();
        return [date.getFullYear(), date.getMonth() + 1, date.getDate(), date.getHours(), date.getMinutes()].join(' ');
      };
      return {
        stored: [stored.x_day, stored.x_clock.slice(0, 19), stored.x_localday.slice(0, 19)],
        values: ['x_day', 'x_clock', 'x_localday'].map(local),
        shown: ['x_day', 'x_clock', 'x_localday'].map((name) => document.querySelector(`#field-${name}`).value),
        dirty: window.Xrm.Page.data.entity.getIsDirty(),
      };
    }, COPPER);
    assert.deepEqual(read, {
      stored: ['2026-03-05', '2026-03-05T14:30:00', midnight],
      values: ['2026 3 5 0 0', '2026 3 5 14 30', '2026 3 5 0 0'],
      shown: ['3/5/2026', '3/5/2026', '3/5/2026'],
      dirty: false,
    });
    await page.goto(new URL('/main.aspx?appname=x_example&pagetype=entitylist&etn=x_item', page.url()).href);
    const listed = page.locator('tr', { hasText: 'Copper' });
    assert.deepEqual(
      [
        await listed.locator('td[data-id="x_day"]').textContent(),
        await listed.locator('td[data-id="x_localday"]').textContent(),
      ],
      ['3/5/2026', '3/5/2026'],
      'the list shows the day of the form',
    );
  });

const CODE = attribute('x_code', 'nvarchar', '<RequiredLevel>required</RequiredLevel>');

test('a business-required column that the form does not show keeps neither the form nor a script from saving', async (t) => {
  for (const [name, parts] of [
    ['absent', {}],
    ['hidden control', { rows: row('x_code', 'visible="false"') }],
    ['hidden section', { sections: section('closed', row('x_code'), 'visible="false"') }],
    ['hidden tab', { tabs: tab('closed', section('inside', row('x_code')), 'visible="false"') }],
    ['disabled control', { rows: row('x_code').replace('<control ', '<control disabled="true" ') }],
  ])
    await t.test(name, async (t) => {
      const { page, open } = await fixture(t, { attributes: CODE, ...parts });
      await open();
      await page.locator('#field-x_name').fill('New item');
      assert.equal(await save(page), 'saved');
      const created = await page.evaluate(async () => {
        const { id } = await window.Xrm.WebApi.createRecord('x_item', { x_name: 'From a script' });
        return (await window.Xrm.WebApi.retrieveRecord('x_item', id)).x_name;
      });
      assert.equal(created, 'From a script');
    });
});

test('an empty required column on another visible tab refuses the save and shows the field', async (t) => {
  const { page, open } = await fixture(t, {
    attributes: CODE,
    tabs: tab('codes', section('inside', row('x_code'))),
  });
  await open();
  await page.locator('#field-x_name').fill('New item');
  assert.deepEqual(await save(page), {
    code: 2200000007,
    message: 'Please make sure all the field requirements are met.',
  });
  const code = page.locator('#field-x_code');
  assert.equal(await code.getAttribute('aria-invalid'), 'true');
  assert.equal(await code.evaluate((node) => node === document.activeElement), true);
  await code.fill('C-1');
  assert.equal(await save(page), 'saved');
  const saved = await page.evaluate(async () => {
    const { x_name, x_code } = await window.Xrm.WebApi.retrieveRecord('x_item', window.Xrm.Page.data.entity.getId());
    return [x_name, x_code];
  });
  assert.deepEqual(saved, ['New item', 'C-1'], 'the values of both tabs are saved');
});

test('a script raises, hides and lowers the requirement of a column', async (t) => {
  const { page, open } = await fixture(t, { attributes: CODE, rows: row('x_code') });
  await open(COPPER);
  const script = (run) => page.evaluate(run);
  await script(() => window.Xrm.Page.getAttribute('x_quantity').setValue(null));
  await script(() => window.Xrm.Page.getAttribute('x_quantity').setRequiredLevel('required'));
  await script(() => window.Xrm.Page.getAttribute('x_code').setValue('C-1'));
  assert.equal((await save(page)).code, 2200000007);
  await script(() => window.Xrm.Page.getControl('x_quantity').setVisible(false));
  assert.equal(await save(page), 'saved', 'nobody can fill in a hidden column');
  assert.equal(
    await script(() => window.Xrm.Page.getAttribute('x_quantity').getRequiredLevel()),
    'required',
    'the level itself stays',
  );
  await script(() => window.Xrm.Page.getAttribute('x_code').setValue(null));
  assert.equal((await save(page)).code, 2200000007);
  await script(() => window.Xrm.Page.getAttribute('x_code').setRequiredLevel('none'));
  assert.equal(await save(page), 'saved');
});

test('a script that hides a section or tab and saves at once is not refused for its required column', async (t) => {
  const { page, open } = await fixture(t, {
    attributes: CODE,
    tabs: tab('codes', section('inside', row('x_code')) + section('beside', row('x_quantity'))),
  });
  for (const part of ['section', 'tab']) {
    await open(COPPER);
    await page.getByRole('tab', { name: 'codes' }).click();
    await page.locator('#field-x_code').waitFor();
    const outcome = await page.evaluate(async (part) => {
      const tab = window.Xrm.Page.ui.tabs.get('codes');
      window.Xrm.Page.getAttribute('x_quantity').setValue(part === 'tab' ? 7 : 8);
      (part === 'tab' ? tab : tab.sections.get('inside')).setVisible(false);
      return window.Xrm.Page.data.save().then(
        () => 'saved',
        (error) => error.errorCode,
      );
    }, part);
    assert.equal(outcome, 'saved', part);
  }
});

test('an update is refused for an empty required column that another visible tab shows', async (t) => {
  const { page, open } = await fixture(t, {
    attributes: CODE,
    tabs: tab('codes', section('inside', row('x_code'))),
  });
  await open(COPPER);
  await page.locator('#field-x_name').fill('Changed');
  assert.equal((await save(page)).code, 2200000007);
  await page.locator('#field-x_code').fill('C-1');
  assert.equal(await save(page), 'saved');
  await open(COPPER);
  assert.equal(await page.locator('#field-x_name').inputValue(), 'Changed', 'the edit of the first tab is not lost');
});

test('script updates of one row at the same time keep every column, and a missing row stays missing', async (t) => {
  const { page, open } = await fixture(t);
  await open(COPPER);
  const result = await page.evaluate(async (id) => {
    const { WebApi } = window.Xrm;
    const settled = await Promise.allSettled([
      WebApi.updateRecord('x_item', id, { x_quantity: 5 }),
      WebApi.updateRecord('x_item', id, { x_name: 'Bronze' }),
    ]);
    const { x_name, x_quantity } = await WebApi.retrieveRecord('x_item', id);
    const missing = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    const refusals = [];
    for (const write of [
      () => WebApi.updateRecord('x_item', missing, { x_name: 'Ghost' }),
      () => WebApi.deleteRecord('x_item', missing),
    ])
      refusals.push(
        await write().then(
          () => 'written',
          (error) => error.message,
        ),
      );
    const { entities } = await WebApi.retrieveMultipleRecords('x_item', "?$filter=x_name eq 'Ghost'");
    // The open form still holds the version it loaded, so its save must not overwrite the script's.
    window.Xrm.Page.getAttribute('x_name').setValue('Stale');
    const stale = await window.Xrm.Page.data.save().then(
      () => 'saved',
      () => 'refused',
    );
    return {
      states: settled.map((entry) => entry.status),
      x_name,
      x_quantity,
      refusals,
      ghosts: entities.length,
      stale,
    };
  }, COPPER);
  assert.deepEqual(
    { ...result, refusals: null },
    {
      states: ['fulfilled', 'fulfilled'],
      x_name: 'Bronze',
      x_quantity: 5,
      refusals: null,
      ghosts: 0,
      stale: 'refused',
    },
  );
  for (const message of result.refusals) assert.match(message, /Does Not Exist/i);
});
