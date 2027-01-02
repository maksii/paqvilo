// @test-kind contract: Paqvilo's browser-native date fallback is its own designed runtime behaviour (UserLocal storage)
import { ownedFixture } from '../testing/owned-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../lib/browser-launch.mjs';
import { clientDateControlsRuntime } from '../lib/date-controls.mjs';
import { closeServer } from './shared-browser.mjs';

test('browser date fallback builds the native picker group from the bound box and preserves low calendar years in UserLocal hidden values', async (t) => {
  const server = http.createServer((_request, response) => {
    response.setHeader('Content-Type', 'text/html');
    // The response markup is the platform's: the bound box alone, no picker group, no local attributes.
    response.end(`<!doctype html><html><head><link href="/dist/preform.BootstrapV5.bundle-x.css" rel="stylesheet"><script>window.setIsDirty=()=>{};</script></head><body>
      <label for="owned-date" id="owned-date_label">Date</label><span id="RequiredFieldValidatorowned-date" style="display:none;">*</span>
      <input id="owned-date" type="text" data-ui="datetimepicker" data-type="date" data-behavior="UserLocal">
      <input id="owned-time" type="text" data-ui="datetimepicker" data-type="datetime" data-behavior="UserLocal">
      <input id="owned-readonly" type="text" value="2026-03-04T10:30:00.0000000Z" data-ui="datetimepicker" data-type="datetime" data-behavior="UserLocal" readonly="readonly">
    </body></html>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  ownedFixture(t).add(() => closeServer(server));
  const browser = await chromium.launch(browserLaunchOptions({ headless: true }));
  ownedFixture(t).add(() => browser.close());
  const context = await browser.newContext({ timezoneId: 'UTC' });
  ownedFixture(t).add(() => context.close());
  const page = await context.newPage(),
    errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('http://127.0.0.1:' + server.address().port);
  await page.addScriptTag({ content: clientDateControlsRuntime() });
  // crmentityformview-datetime.js contract (live runtime DOM): hidden bound box, the picker
  // group with the *_datepicker_description box and the calendar button, the label retargeted.
  assert.equal(await page.locator('#owned-date').evaluate((input) => input.style.display), 'none');
  assert.equal(
    await page.locator('#owned-date + div').getAttribute('class'),
    'input-append input-group datetimepicker',
  );
  assert.equal(await page.locator('#owned-date + div').getAttribute('role'), 'none');
  assert.equal(await page.locator('#owned-date_datepicker_description').getAttribute('aria-required'), 'true');
  assert.equal(await page.locator('#owned-time_datepicker_description').getAttribute('aria-required'), null);
  assert.equal(await page.locator('label[for="owned-date_datepicker_description"]').count(), 1);
  assert.equal(
    await page
      .locator(
        '#owned-date + div > span.input-group-addon.btn[role="button"][title="Choose a date"] > span.fa-calendar',
      )
      .count(),
    1,
  );
  // A read-only picker keeps no input group, marks its box readonly and hides the button.
  assert.equal(await page.locator('#owned-readonly + div').getAttribute('class'), 'datetimepicker');
  assert.equal(await page.locator('#owned-readonly_datepicker_description').getAttribute('readonly'), 'readonly');
  assert.equal(
    await page.locator('#owned-readonly + div > span.input-group-addon').evaluate((span) => span.style.display),
    'none',
  );
  assert.equal(
    await page
      .locator('[data-sim-date-value], [data-sim-date-target], [data-sim-date-only], [data-sim-date-ready]')
      .count(),
    0,
  );
  const display = (id) => page.locator('#' + id + '_datepicker_description');
  assert.equal(await display('owned-date').getAttribute('type'), 'date');
  assert.equal(await display('owned-time').getAttribute('type'), 'datetime-local');
  await display('owned-date').fill('0026-02-28');
  await display('owned-date').dispatchEvent('change');
  await display('owned-time').fill('0099-12-31T12:34');
  await display('owned-time').dispatchEvent('change');
  assert.equal(await page.locator('#owned-date').inputValue(), '0026-02-28T00:00:00.0000000Z');
  assert.equal(await page.locator('#owned-time').inputValue(), '0099-12-31T12:34:00.0000000Z');
  await display('owned-date').fill('0004-02-29');
  await display('owned-date').dispatchEvent('change');
  assert.equal(await page.locator('#owned-date').inputValue(), '0004-02-29T00:00:00.0000000Z');
  assert.deepEqual(errors, []);
});

test('browser date fallback shows UserLocal values in the browser time zone and keeps the instant when the shown value is committed', async (t) => {
  const server = http.createServer((_request, response) => {
    response.setHeader('Content-Type', 'text/html');
    response.end(`<!doctype html><html><head><link href="/dist/preform.BootstrapV5.bundle-x.css" rel="stylesheet"><script>window.setIsDirty=()=>{};</script></head><body>
      <label for="owned-time" id="owned-time_label">When</label>
      <input id="owned-time" type="text" value="2026-03-04T22:30:00.0000000Z" data-ui="datetimepicker" data-type="datetime" data-behavior="UserLocal">
      <input id="owned-day" type="text" value="2026-03-04T23:00:00.0000000Z" data-ui="datetimepicker" data-type="date" data-behavior="UserLocal">
      <input id="owned-readonly" type="text" value="2026-03-04T22:30:00.0000000Z" data-ui="datetimepicker" data-type="datetime" data-behavior="UserLocal" readonly="readonly">
    </body></html>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  ownedFixture(t).add(() => closeServer(server));
  const browser = await chromium.launch(browserLaunchOptions({ headless: true }));
  ownedFixture(t).add(() => browser.close());
  const context = await browser.newContext({ timezoneId: 'Europe/Berlin' });
  ownedFixture(t).add(() => context.close());
  const page = await context.newPage(),
    errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('http://127.0.0.1:' + server.address().port);
  await page.addScriptTag({ content: clientDateControlsRuntime() });
  const display = (id) => page.locator('#' + id + '_datepicker_description');
  // The stored instant 22:30Z is 23:30 in Berlin; the date-only value 23:00Z is already the next day there.
  assert.equal(await display('owned-time').inputValue(), '2026-03-04T23:30');
  assert.equal(await display('owned-day').inputValue(), '2026-03-05');
  assert.equal(await display('owned-readonly').inputValue(), '2026-03-04T23:30');
  await display('owned-time').dispatchEvent('change');
  assert.equal(await page.locator('#owned-time').inputValue(), '2026-03-04T22:30:00.0000000Z');
  await display('owned-day').dispatchEvent('change');
  assert.equal(await page.locator('#owned-day').inputValue(), '2026-03-04T23:00:00.0000000Z');
  assert.deepEqual(errors, []);
});

// @test-kind contract: without the picker's library a page cancels the change event of a date field as it does with the picker
test('browser date fallback keeps the bound value when the page cancels the change event', async (t) => {
  const browser = await chromium.launch(browserLaunchOptions({ headless: true }));
  ownedFixture(t).add(() => browser.close());
  const page = await browser.newPage({ timezoneId: 'UTC' });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const field = (id, behavior) =>
    `<label for="${id}" id="${id}_label">${id}</label><input id="${id}" type="text" value="2027-02-03T10:20:00.0000000${behavior === 'UserLocal' ? 'Z' : ''}" data-ui="datetimepicker" data-type="datetime" data-behavior="${behavior}">`;
  await page.setContent(
    `<!doctype html><html><body>${field('fixed', 'TimeZoneIndependent')}${field('local', 'UserLocal')}</body></html>`,
  );
  await page.addScriptTag({ path: fileURLToPath(new URL('../node_modules/jquery/dist/jquery.js', import.meta.url)) });
  await page.evaluate(() => {
    window.setIsDirty = () => {};
    window.cancel = true;
    window.seen = [];
    window.jQuery(document).on('adx:datetimepicker:change', (event) => {
      window.seen.push([event.element.id, event.element.value, event.date?.toISOString() ?? null]);
      if (window.cancel) event.preventDefault();
    });
  });
  await page.addScriptTag({ content: clientDateControlsRuntime() });
  const type = async (id, value) => {
    const display = page.locator(`#${id}_datepicker_description`);
    await display.fill(value);
    return page.locator(`#${id}`).inputValue();
  };
  const seen = () => page.evaluate(() => window.seen.splice(0));
  for (const [id, zone] of [
    ['fixed', ''],
    ['local', 'Z'],
  ]) {
    const old = `2027-02-03T10:20:00.0000000${zone}`;
    const chosen = '2027-12-25T08:09:00.000Z';
    await page.evaluate(() => (window.cancel = true));
    assert.equal(await type(id, '2027-12-25T08:09'), old);
    assert.equal(await type(id, ''), old, 'an emptied field too');
    assert.deepEqual(await seen(), [
      [id, old, chosen],
      [id, old, null],
    ]);
    await page.evaluate(() => (window.cancel = false));
    assert.equal(await type(id, '2027-12-25T08:09'), `2027-12-25T08:09:00.0000000${zone}`);
    assert.deepEqual(await seen(), [[id, old, chosen]], 'the event comes before the new value');
    assert.equal(await type(id, ''), '');
    await seen();
  }
  assert.deepEqual(errors, []);
});

// @test-kind contract: without the picker's library the bound box gets the date that a page writes to the change event, as it does with the picker
test('browser date fallback stores the date that the page writes to the change event', async (t) => {
  const browser = await chromium.launch(browserLaunchOptions({ headless: true }));
  ownedFixture(t).add(() => browser.close());
  const page = await browser.newPage({ timezoneId: 'Europe/Berlin' });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const field = (id, type, behavior) =>
    `<label for="${id}" id="${id}_label">${id}</label><input id="${id}" type="text" data-ui="datetimepicker" data-type="${type}" data-behavior="${behavior}">`;
  await page.setContent(
    `<!doctype html><html><body>${field('fixed', 'datetime', 'TimeZoneIndependent')}${field('local', 'datetime', 'UserLocal')}${field('day', 'date', 'DateOnly')}</body></html>`,
  );
  await page.addScriptTag({ path: fileURLToPath(new URL('../node_modules/jquery/dist/jquery.js', import.meta.url)) });
  await page.evaluate(() => {
    window.setIsDirty = () => {};
    const write = {
      assigned: (event) => (event.date = new Date(2027, 0, 9, 7, 5, 30)),
      inPlace: (event) => event.date?.setDate(1),
      text: (event) => (event.date = '2027-01-09'),
      cleared: (event) => (event.date = null),
      nothing: () => {},
      noDate: (event) => (event.date = new Date('no date')),
    };
    window.jQuery(document).on('adx:datetimepicker:change', (event) => write[window.writes](event));
  });
  await page.addScriptTag({ content: clientDateControlsRuntime() });
  const type = async (id, value, writes) => {
    await page.evaluate((name) => (window.writes = name), writes);
    const display = page.locator(`#${id}_datepicker_description`);
    await display.fill('');
    await display.fill(value);
    assert.equal(await display.inputValue(), value, 'the visible box keeps the typed date, as with the picker');
    return page.locator(`#${id}`).inputValue();
  };
  for (const [id, typed, expected] of [
    [
      'fixed',
      '2027-07-25T08:09',
      {
        assigned: '2027-01-09T07:05:30.0000000',
        inPlace: '2027-07-01T08:09:00.0000000',
        text: '2027-01-09T00:00:00.0000000',
        cleared: '',
        nothing: '2027-07-25T08:09:00.0000000',
      },
    ],
    [
      'local',
      '2027-07-25T08:09',
      {
        assigned: '2027-01-09T06:05:30.0000000Z',
        inPlace: '2027-07-01T06:09:00.0000000Z',
        text: '2027-01-08T23:00:00.0000000Z',
        cleared: '',
        nothing: '2027-07-25T06:09:00.0000000Z',
      },
    ],
    [
      'day',
      '2027-07-25',
      {
        assigned: '2027-01-09T07:05:30.0000000',
        inPlace: '2027-07-01T00:00:00.0000000',
        text: '2027-01-09T00:00:00.0000000',
        cleared: '',
        nothing: '2027-07-25T00:00:00.0000000',
      },
    ],
  ])
    for (const [writes, value] of Object.entries(expected))
      assert.equal(await type(id, typed, writes), value, `${id}, ${writes}`);
  assert.deepEqual(errors, []);
  assert.equal(await type('fixed', '2027-07-25T08:09', 'noDate'), 'Invalid date');
});
