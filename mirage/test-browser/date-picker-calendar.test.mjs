// @test-kind observation: the calendar of a date field: markup, views, placement, focus and values as recorded on a hosted Bootstrap 3 site on 2027-01-01
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../lib/browser-launch.mjs';
import { clientDateControlsRuntime } from '../lib/date-controls.mjs';

const require = createRequire(import.meta.url);
const lib = (name) => fileURLToPath(new URL(`../lib/${name}`, import.meta.url));
const WIDGET = '.bootstrap-datetimepicker-widget';
const GROUP =
  '<div class="input-group datetimepicker" id="group" style="display:flex;width:400px"><input type="text" class="form-control" id="box" style="height:40px"><span class="input-group-addon" role="button" tabindex="0" title="Choose a date" id="opener"><span class="fa fa-calendar">=</span></span></div>';

let browser;
before(async () => {
  browser = await chromium.launch(browserLaunchOptions({ headless: true }));
});
after(() => browser?.close());

/** A page with one picker; `target` marks it as a platform date field, which keeps its value in a hidden box. */
async function picker(
  t,
  { html = GROUP, selector = '#group', options = {}, target = true, now = '2027-01-01', zone } = {},
) {
  const page = await browser.newPage({ viewport: { width: 900, height: 900 }, timezoneId: zone });
  t.after(() => page.close());
  await page.clock.setFixedTime(new Date(now.includes('T') ? now : `${now}T12:00:00`));
  await page.setContent(
    `<!doctype html><html dir="ltr"><body style="margin:20px">${html}<p id="away">Away</p></body></html>`,
  );
  await page.addStyleTag({ content: await fs.readFile(lib('platform-chrome.css'), 'utf8') });
  await page.addScriptTag({ path: require.resolve('jquery/dist/jquery.js') });
  await page.addScriptTag({ path: require.resolve('moment/min/moment.min.js') });
  await page.addScriptTag({ path: lib('datetimepicker-compat.js') });
  await page.evaluate(
    ([selector, options, target]) => {
      const root = document.querySelector(selector);
      if (target) {
        root.__simDateTarget = document.createElement('input');
        window.Page_Validators = [{ id: 'DateFormatValidatorbox', errormessage: '' }];
      }
      window.seen = [];
      // Text in the options would be an ISO date, as on a site.
      for (const name of ['minDate', 'maxDate'])
        if (options[name]) options[name] = window.moment(options[name], 'DD/MM/YYYY');
      window
        .jQuery(root)
        .on('dp.show dp.hide dp.change', (event) =>
          window.seen.push(event.type + (event.namespace ? `.${event.namespace}` : '')),
        )
        .datetimepicker({ format: 'DD/MM/YYYY', useCurrent: false, ...options });
    },
    [selector, options, target],
  );
  return page;
}
const heading = (page) => page.locator(`${WIDGET} .picker-switch button:visible`).innerText();

test('the button opens the calendar below the field with the recorded markup', async (t) => {
  const page = await picker(t);
  await page.locator('#opener').click();
  const widget = page.locator(WIDGET);
  assert.equal(
    await widget.getAttribute('class'),
    'bootstrap-datetimepicker-widget dropdown-menu usetwentyfour bottom',
  );
  await page.waitForFunction(() => document.activeElement.title === 'Previous month');
  const found = await page.evaluate((selector) => {
    const widget = document.querySelector(selector);
    const group = document.getElementById('group').getBoundingClientRect();
    const box = widget.getBoundingClientRect();
    return {
      last: widget.parentElement.lastElementChild === widget && widget.parentElement.id === 'group',
      left: Math.round(box.left - group.left),
      gap: Math.round(box.top - group.bottom),
      views: [...widget.querySelectorAll('.datepicker > div')].map((view) => [view.className, view.style.display]),
      days: [...widget.querySelectorAll('.dow')].map((cell) => cell.textContent).join(' '),
      rows: widget.querySelectorAll('.datepicker-days tbody tr').length,
      today: widget.querySelector('td.today').outerHTML,
      focus: document.activeElement.title,
      expanded: document.getElementById('opener').getAttribute('aria-expanded'),
    };
  }, WIDGET);
  assert.deepEqual(found, {
    last: true,
    left: 0,
    gap: 2,
    views: [
      ['datepicker-days', ''],
      ['datepicker-months', 'none'],
      ['datepicker-years', 'none'],
      ['datepicker-decades', 'none'],
    ],
    days: 'Su Mo Tu We Th Fr Sa',
    rows: 6,
    today:
      '<td data-action="selectDay" data-day="01/01/2027" class="day today" role="application"><button type="button" aria-label="column 6 row 1  Friday January 1, 2027 Today Date">1</button></td>',
    focus: 'Previous month',
    expanded: 'true',
  });
});

test('the heading leads through months, years and decades and a choice leads back to the days', async (t) => {
  const page = await picker(t);
  await page.locator('#opener').click();
  const headings = [await heading(page)];
  for (let step = 0; step < 3; step++) {
    await page.locator(`${WIDGET} .picker-switch button:visible`).click();
    headings.push(await heading(page));
  }
  assert.deepEqual(headings, ['January 2027', '2027', '2022-2033', '2000-2107']);
  const active = page.locator(`${WIDGET} .decade.active`);
  assert.deepEqual([await active.innerText(), await active.getAttribute('data-selection')], ['2024 - 2035', '2029']);
  await page.locator(`${WIDGET} .decade`, { hasText: '2012 - 2023' }).click();
  await page.locator(`${WIDGET} .year`, { hasText: '2020' }).click();
  await page.locator(`${WIDGET} .month`, { hasText: 'Feb' }).click();
  assert.equal(await heading(page), 'February 2020');
  await page.locator(`${WIDGET} .datepicker-days th.next`).click();
  assert.equal(await heading(page), 'March 2020');
});

test('a chosen day closes the calendar, sets the box and returns the focus to the button', async (t) => {
  const page = await picker(t);
  await page.locator('#opener').click();
  await page.locator(`${WIDGET} td[data-day="01/10/2027"]`).click();
  assert.equal(await page.locator(WIDGET).count(), 0);
  assert.deepEqual(
    await page.evaluate(() => [
      document.getElementById('box').value,
      document.activeElement.id,
      document.getElementById('opener').getAttribute('aria-expanded'),
      window.seen,
    ]),
    ['10/01/2027', 'opener', 'false', ['dp.show', 'dp.change', 'dp.hide']],
  );
  await page.locator('#opener').click();
  assert.equal(await page.locator(`${WIDGET} td.active`).innerText(), '10');
});

test('the button and a click elsewhere close the calendar', async (t) => {
  const page = await picker(t);
  await page.locator('#opener').click();
  await page.locator('#opener').click();
  assert.equal(await page.locator(WIDGET).count(), 0);
  await page.locator('#opener').click();
  await page.mouse.click(700, 800);
  assert.equal(await page.locator(WIDGET).count(), 0);
  assert.equal(await page.locator('#box').inputValue(), '');
});

// @test-kind observation: the platform's own scripts of a Bootstrap 3 page, dist/preform.moment_2_29_4.bundle-750b699ecd.js (583160 bytes) and crmentityformview-datetime.js (46807 bytes), run in Chromium with the same steps on 2027-01-01: the first arrow marks today in an empty field, the next ones set the value, Enter and Escape close, and Escape goes on to the page
test('keys open the calendar, move through the days and close it', async (t) => {
  const page = await picker(t);
  await page.evaluate(() => {
    document.body.addEventListener('keydown', (event) => event.key === 'Escape' && window.seen.push('outer escape'));
  });
  const press = async (...keys) => {
    for (const key of keys) await page.keyboard.press(key);
    return page.locator('#box').inputValue();
  };
  const active = () =>
    page.evaluate(() => document.activeElement.closest('td')?.dataset.day ?? document.activeElement.id);
  await page.locator('#opener').focus();
  await press('Enter');
  await page.waitForFunction(() => document.activeElement.title === 'Previous month');
  assert.equal(await press('ArrowRight'), '');
  assert.equal(await active(), '01/01/2027');
  assert.equal(await press('ArrowRight'), '02/01/2027');
  assert.equal(await press('ArrowDown'), '09/01/2027');
  assert.equal(await press('PageDown'), '09/02/2027');
  assert.equal(await press('Control+ArrowUp'), '09/02/2026');
  assert.equal(await active(), '02/09/2026');
  await press('Enter');
  assert.equal(await page.locator(WIDGET).count(), 0);
  assert.equal(await active(), 'opener');
  await press('Enter', 'Escape');
  assert.equal(await page.locator(WIDGET).count(), 0);
  assert.ok((await page.evaluate(() => window.seen)).includes('outer escape'));
});

// @test-kind observation: the platform's own scripts of a Bootstrap 3 page, dist/preform.moment_2_29_4.bundle-750b699ecd.js (583160 bytes) and crmentityformview-datetime.js (46807 bytes), run in Chromium with the same steps on 2027-01-01: Tab goes around the calendar, and the arrows go past the last month into the next year
test('Tab goes around the calendar and the arrows through the months of two years', async (t) => {
  const page = await picker(t);
  await page.evaluate(() => window.jQuery('#group').data('DateTimePicker').date('12/12/2026'));
  await page.locator('#opener').click();
  const at = () =>
    page.evaluate(() => {
      const target = document.activeElement.closest('[data-action]');
      return (
        target &&
        (target.dataset.day ?? (target.dataset.action.startsWith('select') ? target.innerText : target.dataset.action))
      );
    });
  await page.waitForFunction(() => document.activeElement.title === 'Previous month');
  const way = async (...keys) => {
    const stops = [];
    for (const key of keys) {
      await page.keyboard.press(key);
      stops.push(await at());
    }
    return stops;
  };
  const around = await way('Tab', 'Tab', 'Tab', 'Tab', 'Shift+Tab');
  assert.deepEqual(around, ['pickerSwitch', 'next', '12/12/2026', 'previous', '12/12/2026']);
  await page.locator(`${WIDGET} .picker-switch button:visible`).click();
  assert.deepEqual(await way('Tab', 'Tab', 'ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp'), [
    'next',
    'Dec',
    'Jan',
    'May',
    'Apr',
    'Dec',
  ]);
  assert.equal(await heading(page), '2026');
  assert.equal(await page.locator('#box').inputValue(), '12/12/2026');
});

// @test-kind observation: the platform's own scripts of a Bootstrap 3 page, dist/preform.moment_2_29_4.bundle-750b699ecd.js (583160 bytes) and crmentityformview-datetime.js (46807 bytes), run in Chromium with the same steps on 2027-01-01: a pick in an empty field has the time of day at which the picker was made, so a limit at midnight refuses its last day; a field with a value has midnight, and a limit with a time takes the day until then
test('the last allowed day is refused in an empty field and taken in a filled one', async (t) => {
  const limits = { minDate: '05/01/2027', maxDate: '20/01/2027' };
  const run = async (setup, ...days) => {
    const page = await picker(t, { zone: 'UTC', now: '2027-01-10T12:34:56Z', ...setup });
    await page.evaluate((limits) => {
      const { jQuery, moment } = window;
      jQuery('#group')
        .on('dp.change dp.error', ({ namespace, date }) => window.seen.push(`${namespace} ${date.format('DD HH:mm')}`))
        .data('DateTimePicker')
        .options(
          Object.fromEntries(Object.entries(limits).map(([name, value]) => [name, moment(value, 'DD/MM/YYYY HH:mm')])),
        );
      window.seen.length = 0;
    }, setup.limits ?? limits);
    const found = [];
    for (const day of days) {
      await page.locator('#opener').click();
      await page.evaluate(() => (window.seen.length = 0));
      await page.locator(`${WIDGET} td[data-day="01/${day}/2027"]`).click();
      assert.equal(await page.locator(WIDGET).count(), 0, 'a refused day closes the calendar too');
      const seen = await page.evaluate(() => window.seen.filter((name) => / /.test(name)));
      found.push([await page.locator('#box').inputValue(), ...seen]);
    }
    return found;
  };
  // Empty: the last day is refused, the first one and the days between are not. Then the box gives midnight.
  assert.deepEqual(await run({}, '20', '19', '20', '05'), [
    ['', 'error 20 12:34'],
    ['19/01/2027', 'change 19 12:34'],
    ['20/01/2027', 'change 20 00:00'],
    ['05/01/2027', 'change 05 00:00'],
  ]);
  assert.deepEqual(await run({}, '05'), [['05/01/2027', 'change 05 12:34']]);
  // Made at midnight, or a limit later in the day than the picker: the last day is taken.
  assert.deepEqual(await run({ now: '2027-01-10T00:00:00Z' }, '20'), [['20/01/2027', 'change 20 00:00']]);
  const timed = { minDate: '05/01/2027 15:00', maxDate: '20/01/2027 15:00' };
  assert.deepEqual(await run({ limits: timed }, '20'), [['20/01/2027', 'change 20 12:34']]);
  // The first day is refused before the time of its limit, in an empty field and in a filled one.
  assert.deepEqual(await run({ limits: timed }, '05', '06', '05'), [
    ['', 'error 05 12:34'],
    ['06/01/2027', 'change 06 12:34'],
    ['06/01/2027', 'error 05 00:00'],
  ]);
  // The time of day is that of the browser's zone.
  const evening = { zone: 'America/New_York', now: '2027-01-11T04:30:00Z' };
  assert.deepEqual(await run(evening, '20'), [['', 'error 20 23:30']]);
  // A field with a time: the same, and the value keeps its time when the calendar opens again.
  const withTime = { options: { format: 'DD/MM/YYYY HH:mm' } };
  assert.deepEqual(await run(withTime, '20', '19', '20'), [
    ['', 'error 20 12:34'],
    ['19/01/2027 12:34', 'change 19 12:34'],
    ['19/01/2027 12:34', 'error 20 12:34'],
  ]);
});

// @test-kind observation: the platform's own scripts of a Bootstrap 3 page, dist/preform.moment_2_29_4.bundle-750b699ecd.js (583160 bytes) and crmentityformview-datetime.js (46807 bytes), run in Chromium with the same steps on 2027-01-01: days outside the limits and the arrows beyond them are disabled, and a click on one does nothing
test('limits disable days and the arrows beyond them', async (t) => {
  const page = await picker(t, { options: { minDate: '05/01/2027', maxDate: '20/01/2027' } });
  await page.locator('#opener').click();
  const day = (name) => page.locator(`${WIDGET} td[data-day="01/${name}/2027"]`);
  assert.match(await day('04').getAttribute('class'), /disabled/);
  assert.doesNotMatch(await day('05').getAttribute('class'), /disabled/);
  assert.match(await day('21').getAttribute('class'), /disabled/);
  await day('04').click();
  assert.equal(await page.locator('#box').inputValue(), '');
  assert.match(await page.locator(`${WIDGET} .datepicker-days th.next`).getAttribute('class'), /disabled/);
});

// @test-kind observation: the platform's own scripts of a Bootstrap 3 page, dist/preform.moment_2_29_4.bundle-750b699ecd.js (583160 bytes) and crmentityformview-datetime.js (46807 bytes), run in Chromium with the same steps on 2027-01-01: Today and Clear set and empty the value and leave the calendar open
test('the Today and Clear buttons that a page switches on change the value and leave the calendar open', async (t) => {
  const page = await picker(t);
  await page.evaluate(() => window.jQuery('#group').data('DateTimePicker').showTodayButton(true).showClear(true));
  await page.locator('#opener').click();
  await page.locator(`${WIDGET} [data-action="today"]`).click();
  assert.equal(await page.locator('#box').inputValue(), '01/01/2027');
  assert.equal(await page.locator(`${WIDGET} td.active`).innerText(), '1');
  await page.locator(`${WIDGET} [data-action="clear"]`).click();
  assert.equal(await page.locator('#box').inputValue(), '');
  assert.equal(await page.locator(WIDGET).count(), 1);
  assert.equal(await page.locator(`${WIDGET} td.active`).count(), 0);
});

// @test-kind observation: the platform's own scripts of a Bootstrap 3 page, dist/preform.moment_2_29_4.bundle-750b699ecd.js (583160 bytes) and crmentityformview-datetime.js (46807 bytes), run in Chromium with the same steps on 2027-01-01: the clock, its entries and a period that the limits close
test('a format with a time has a clock behind the toolbar', async (t) => {
  const page = await picker(t, { options: { format: 'DD/MM/YYYY h:mm A', showTodayButton: true, showClear: true } });
  await page.evaluate(() => window.jQuery('#group').data('DateTimePicker').date('10/01/2027 11:30 AM'));
  await page.locator('#opener').click();
  await page.locator(`${WIDGET} td[data-day="01/12/2027"]`).click();
  assert.equal(await page.locator('#box').inputValue(), '12/01/2027 11:30 AM');
  assert.equal(await page.locator(WIDGET).count(), 0);
  await page.locator('#opener').click();
  await page.getByTitle('Select Time').click();
  await page.getByTitle('Increment Minute').click();
  await page.getByTitle('Toggle Period').click();
  await page.getByTitle('Pick Hour').click();
  await page.locator(`${WIDGET} a.hour`, { hasText: '03' }).click();
  assert.equal(await page.locator('#box').inputValue(), '12/01/2027 3:31 PM');
  await page.evaluate(() => window.jQuery('#group').data('DateTimePicker').minDate('12/01/2027 10:00 AM'));
  await page.getByTitle('Toggle Period').click();
  assert.equal(await page.locator('#box').inputValue(), '12/01/2027 3:31 PM');
  await page.getByTitle('Clear selection').click();
  assert.equal(await page.locator('#box').inputValue(), '');
});

// @test-kind observation: the platform's preform.moment_2_29_4.bundle-750b699ecd.js in Edge uses the button's position before the widget changes which child is last.
test('an authored picker aligns right when inserting the widget moves the button away from the edge', async (t) => {
  const html = `<style>#group {margin-left:430px} #opener:last-child {margin-left:auto} #box {width:80px}</style>${GROUP}`;
  const page = await picker(t, { html, target: false });
  await page.locator('#opener').click();
  assert.match(await page.locator(WIDGET).getAttribute('class'), /\bpull-right\b/);
});

// @test-kind observation: the platform's preform.moment_2_29_4.bundle-750b699ecd.js in Edge raises a change only for a populated picker and retains its month on clearing.
test('clearing an authored picker retains its month and reports only a change of value', async (t) => {
  const page = await picker(t, { target: false });
  const clearAndShow = () =>
    page.evaluate(() => {
      window.seen.length = 0;
      window.jQuery('#group').data('DateTimePicker').date(null).show();
      return window.seen;
    });
  assert.deepEqual(await clearAndShow(), ['dp.show']);
  assert.equal(await page.locator(`${WIDGET} td.today`).count(), 1);
  await page.evaluate(() => window.jQuery('#group').data('DateTimePicker').hide().date('18/04/2026'));
  assert.deepEqual(await clearAndShow(), ['dp.change', 'dp.show']);
  assert.equal(await heading(page), 'April 2026');
  assert.equal(await page.locator(`${WIDGET} td.today`).count(), 0);
});

// @test-kind unproven: the placement above a field follows the documented options of the picker library; no hosted recording
test('an authored picker opens above its field at the end of the page and on the focus of a lone box', async (t) => {
  const html =
    '<div style="height:780px"></div><div style="position:relative"><input id="box" type="text" style="height:30px"></div>';
  const page = await picker(t, { html, selector: '#box', target: false });
  await page.locator('#box').focus();
  assert.match(await page.locator(WIDGET).getAttribute('class'), / top$/);
  const [box, widget] = await Promise.all([page.locator('#box').boundingBox(), page.locator(WIDGET).boundingBox()]);
  assert.ok(widget.y + widget.height <= box.y);
  await page.locator(`${WIDGET} td[data-day="01/10/2027"]`).click();
  assert.equal(await page.locator('#box').inputValue(), '10/01/2027');
  assert.equal(await page.locator(WIDGET).count(), 0);
});

// @test-kind observation: the picker library of the platform's own script bundle, run with the same steps on 2027-01-01: the current date is taken on opening only inside the limits, a limit beyond it moves the value, and each value raises one dp.change and no DOM change
test('an empty authored picker takes the current date only inside its limits and reports each value once', async (t) => {
  const html = '<div style="position:relative"><input id="box" type="text"></div>';
  const page = await picker(t, { html, selector: '#box', target: false });
  const open = async (limits) =>
    page.evaluate((limits) => {
      const { moment, jQuery } = window;
      const box = document.createElement('input');
      document.querySelector('#box').replaceWith(box);
      box.id = 'box';
      const log = [];
      const day = (date) => (date ? date.format('DD/MM') : 'none');
      box.addEventListener('change', () => log.push('DOM change'));
      jQuery(box).on('dp.change dp.error', (event) =>
        log.push(`${event.namespace || event.type} ${day(event.date)} after ${day(event.oldDate)}`),
      );
      const dates = Object.entries(limits).map(([name, value]) => [name, moment(value, 'DD/MM/YYYY')]);
      jQuery(box).datetimepicker({ format: 'DD/MM/YYYY', ...Object.fromEntries(dates) });
      const api = jQuery(box).data('DateTimePicker');
      api.show();
      const first = box.value;
      api.hide();
      api.clear();
      api.show();
      const again = box.value;
      api.hide();
      return { first, again, log };
    }, limits);

  const cleared = (day) => `change none after ${day}`;
  assert.deepEqual(await open({}), {
    first: '01/01/2027',
    again: '01/01/2027',
    log: ['change 01/01 after none', cleared('01/01'), 'change 01/01 after none'],
  });
  assert.deepEqual(await open({ minDate: '05/01/2027' }), {
    first: '05/01/2027',
    again: '',
    log: ['change 05/01 after none', cleared('05/01'), 'error 01/01 after none'],
  });
  assert.deepEqual(await open({ maxDate: '20/12/2026' }), {
    first: '20/12/2026',
    again: '',
    log: ['change 20/12 after none', cleared('20/12'), 'error 01/01 after none'],
  });
});

// @test-kind observation: script of the platform's Bootstrap 3 picker, dist/preform.moment_2_29_4.bundle-750b699ecd.js (583160 bytes, read 2027-01-01): its Today action and its setter check the limits, a refused date leaves the value and raises dp.error, and its change handler keeps a typed date and raises dp.change, then dp.error
test('only a typed date can lie outside the limits', async (t) => {
  const options = { minDate: '05/01/2027', maxDate: '20/01/2027', showTodayButton: true };
  const page = await picker(t, { options });
  await page.evaluate(() => {
    window.jQuery('#group').on('dp.error', () => window.seen.push('dp.error'));
    window.seen.length = 0;
  });
  const box = page.locator('#box');
  const events = () => page.evaluate(() => window.seen.splice(0).map((name) => name.replace(/^dp\.(dp\.)?/, '')));
  await page.locator('#opener').click();
  await page.locator(`${WIDGET} [data-action="today"]`).click();
  assert.equal(await box.inputValue(), '');
  assert.ok(!(await events()).some((name) => name.startsWith('change')));
  await page.locator(`${WIDGET} td[data-day="01/19/2027"]`).click();
  assert.equal(await box.inputValue(), '19/01/2027');
  await events();
  await page.evaluate(() => window.jQuery('#group').data('DateTimePicker').date('21/01/2027'));
  assert.equal(await box.inputValue(), '19/01/2027');
  assert.equal((await events()).length, 1);
  await box.fill('25/01/2027');
  await box.dispatchEvent('change');
  assert.equal(await box.inputValue(), '25/01/2027');
  assert.equal((await events()).length, 2);
});

// @test-kind observation: script of the platform's Bootstrap 3 picker, dist/preform.moment_2_29_4.bundle-750b699ecd.js (583160 bytes, read 2027-01-01): an arrow of the year and decade views is disabled when the limit lies within the years shown, and a block of years when the limits do not reach it
test('limits within one block of years leave the block and the way to it open', async (t) => {
  const open = async (minDate, maxDate) => {
    const page = await picker(t, { options: { minDate, maxDate } });
    await page.locator('#opener').click();
    for (let step = 0; step < 3; step += 1)
      await page.locator(`${WIDGET} [data-action="pickerSwitch"]:visible`).click();
    return page.evaluate((selector) => {
      const widget = document.querySelector(selector);
      const closed = (view) =>
        [...widget.querySelectorAll(`.datepicker-${view} .disabled`)].map(
          (node) => node.dataset.action.replace('select', '') + (node.dataset.selection ?? ''),
        );
      const decades = [...widget.querySelectorAll('[data-action="selectDecade"]:not(.disabled)')];
      return {
        open: decades.map((node) => node.textContent),
        years: closed('years').filter((name) => name !== 'Year'),
      };
    }, WIDGET);
  };
  // Today is in 2027, so the years shown are 2022 to 2033.
  assert.deepEqual(await open('01/01/2026', '31/12/2030'), {
    open: ['2024 - 2035'],
    years: ['previous', 'next'],
  });
  assert.deepEqual(await open('01/01/2020', '31/12/2034'), {
    open: ['2012 - 2023', '2024 - 2035'],
    years: [],
  });
  assert.deepEqual(await open('01/01/2040', '31/12/2042'), { open: ['2036 - 2047'], years: ['previous'] });
});

// @test-kind observation: script of the platform's Bootstrap 3 picker, dist/preform.moment_2_29_4.bundle-750b699ecd.js (583160 bytes, read 2027-01-01): destroy removes the change, key, focus and button listeners and the jQuery data; run with its field script crmentityformview-datetime.js (46807 bytes) in Chromium with the same steps on 2027-01-01: a picker made again closes once after a typed date
test('a destroyed picker leaves the field, and a new one reports a typed date once', async (t) => {
  const page = await picker(t);
  const box = page.locator('#box');
  const type = async (text) => {
    await page.evaluate(() => (window.seen.length = 0));
    await box.fill(text);
    await box.dispatchEvent('change');
    return page.evaluate(() => window.seen.length);
  };
  assert.equal(await type('02/01/2027'), 1);
  const data = await page.evaluate(() => {
    const $group = window.jQuery('#group');
    $group.data('DateTimePicker').destroy();
    return $group.data('DateTimePicker') ?? null;
  });
  assert.equal(data, null);
  assert.equal(await type('03/01/2027'), 0);
  await page.locator('#opener').click();
  assert.equal(await page.locator(WIDGET).count(), 0);
  await page.evaluate(() => window.jQuery('#group').datetimepicker({ format: 'DD/MM/YYYY', useCurrent: false }));
  assert.equal(await type('04/01/2027'), 1);
  // The focus that leaves the typed box closes the calendar again; the next click on the button leaves it open.
  await page.locator('#opener').click();
  await page.waitForFunction(() => window.seen.includes('dp.hide'));
  assert.equal(await page.locator(WIDGET).count(), 0);
  await page.evaluate(() => (window.seen.length = 0));
  await page.locator('#opener').click();
  await page.waitForFunction(() => document.activeElement.title === 'Previous month');
  assert.equal(await page.locator(WIDGET).count(), 1);
  assert.deepEqual(await page.evaluate(() => window.seen), ['dp.show']);
});

// @test-kind observation: the platform's own scripts of a Bootstrap 3 page, dist/preform.moment_2_29_4.bundle-750b699ecd.js (583160 bytes) and crmentityformview-datetime.js (46807 bytes), run in Chromium with the same steps on 2027-01-01: a form field takes only its own format and keeps other text, a picker without the form's validator waits until the calendar opens
test('a typed date is read strictly in a form field and on opening in an authored picker', async (t) => {
  const type = async (page, text) => {
    await page.locator('#box').fill(text);
    await page.locator('#box').dispatchEvent('change');
    return page.evaluate(() => [
      document.getElementById('box').value,
      window.jQuery('#group').data('DateTimePicker').date()?.format('YYYY-MM-DD') ?? null,
    ]);
  };
  const field = await picker(t, { options: { useStrict: true } });
  assert.deepEqual(await type(field, '12/01/2027'), ['12/01/2027', '2027-01-12']);
  assert.deepEqual(await type(field, '5/1/2027'), ['5/1/2027', '2027-01-12']);
  assert.deepEqual(await type(field, ''), ['', null]);

  const authored = await picker(t, { target: false });
  assert.deepEqual(await type(authored, '5/1/2027'), ['5/1/2027', null]);
  await authored.locator('#opener').click();
  assert.equal(await authored.locator('#box').inputValue(), '05/01/2027');
  assert.equal(await authored.locator(`${WIDGET} td.active`).innerText(), '5');
});

// @test-kind observation: the platform's own scripts of a Bootstrap 3 page, dist/preform.moment_2_29_4.bundle-750b699ecd.js (583160 bytes) and crmentityformview-datetime.js (46807 bytes), run in Chromium with the same steps on 2027-01-01: only a form field closes on a click elsewhere, an authored group stays open, and a lone box closes when it loses the focus, also to the heading
test('what closes the calendar of an authored picker', async (t) => {
  const group = await picker(t, { target: false });
  await group.locator('#opener').click();
  await group.mouse.click(700, 800);
  assert.equal(await group.locator(WIDGET).count(), 1);
  await group.locator('#opener').click();
  assert.equal(await group.locator(WIDGET).count(), 0);

  const html = '<div style="position:relative"><input id="box" type="text"></div>';
  const lone = await picker(t, { html, selector: '#box', target: false });
  await lone.locator('#box').click();
  await lone.locator(`${WIDGET} .picker-switch button:visible`).click();
  assert.equal(await lone.locator(WIDGET).count(), 0);
  await lone.locator('#box').click();
  await lone.locator('#box').press('Escape');
  assert.equal(await lone.locator(WIDGET).count(), 0);
});

/** Runs a script with the picker of `#group` as `picker` and its element as `group`. */
const run = (page, body, ...given) =>
  page.evaluate(
    ([body, given]) => {
      const group = window.jQuery('#group');
      return new Function('group', 'picker', 'moment', 'given', body)(
        group,
        group.data('DateTimePicker'),
        window.moment,
        given,
      );
    },
    [body, given],
  );
/** A page with a group and no picker yet; `make` is the source of the options. */
async function optionsPage(t, make, format = 'DD/MM/YYYY') {
  const page = await picker(t, { target: false });
  await run(
    page,
    `picker.destroy(); group.datetimepicker({ format: '${format}', useCurrent: false, ...(${make}) }); window.seen.length = 0;`,
  );
  return page;
}
/** The errors of a page, once its last step has run. */
const expectTexts = async (page, texts, expected) => {
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve)));
  assert.deepEqual(texts, expected);
};
const closedDays = (page) =>
  page.evaluate(
    (selector) =>
      [...document.querySelectorAll(`${selector} td.day.disabled:not(.old, .new)`)].map((cell) => cell.textContent),
    WIDGET,
  );

// @test-kind observation: script of the platform's Bootstrap 3 picker, dist/preform.moment_2_29_4.bundle-750b699ecd.js (583160 bytes), run in Chromium with the same steps on 2027-01-01: a second call changes nothing, options() and the setters do, and the calls by name answer as the library's
test('a repeated datetimepicker() call leaves a picker as it is', async (t) => {
  const page = await picker(t, { target: false });
  const found = await run(
    page,
    `group.datetimepicker({ format: 'YYYY', showClear: true, unheard: 1 });
    const same = group.data('DateTimePicker') === picker;
    const first = [same, picker.format(), picker.showClear()];
    picker.options({ format: 'YYYY-MM-DD' }).showClear(true);
    group.datetimepicker('date', moment('2027-01-12'));
    return [...first, picker.format(), picker.showClear(), group.datetimepicker('date').format('D MMM'),
      group.datetimepicker('show') === group, document.getElementById('box').value];`,
  );
  assert.deepEqual(found, [true, 'DD/MM/YYYY', false, 'YYYY-MM-DD', true, '12 Jan', true, '2027-01-12']);
  const failures = await run(
    page,
    `const fail = (act) => { try { act(); return 'nothing'; } catch (error) { return error.name + ': ' + error.message; } };
    return [
      fail(() => picker.options({ unheard: 1 })),
      fail(() => group.clone().attr('id', 'other').datetimepicker({ unheard: 1 })),
      fail(() => window.jQuery('#away').datetimepicker('show')),
      fail(() => group.datetimepicker(5)),
      fail(() => picker.showClose('yes')),
    ];`,
  );
  assert.deepEqual(failures, [
    'TypeError: option unheard is not recognized!',
    'TypeError: option unheard is not recognized!',
    'Error: bootstrap-datetimepicker("show") method was called on an element that is not using DateTimePicker',
    'TypeError: Invalid arguments for DateTimePicker: 5',
    'TypeError: showClose() expects a boolean parameter',
  ]);
});

// @test-kind observation: script of the platform's Bootstrap 3 picker, dist/preform.moment_2_29_4.bundle-750b699ecd.js (583160 bytes), run in Chromium with the same steps on 2027-01-01: days that the options close are disabled in the calendar and a date typed or set by a script is still taken
test('a page closes single days and days of the week', async (t) => {
  const page = await optionsPage(t, "{ disabledDates: [moment('2027-01-12'), moment('2027-01-13')] }");
  await page.locator('#opener').click();
  assert.deepEqual(await closedDays(page), ['12', '13']);
  await page.locator(`${WIDGET} td[data-day="01/12/2027"]`).click();
  assert.equal(await page.locator('#box').inputValue(), '');
  await run(page, "picker.enabledDates([moment('2027-01-05'), moment('2027-01-06')])");
  assert.equal((await closedDays(page)).length, 29);
  assert.equal(await run(page, 'return picker.disabledDates()'), false);
  await run(page, 'picker.enabledDates(false).daysOfWeekDisabled([0, 6])');
  assert.deepEqual(await closedDays(page), ['2', '3', '9', '10', '16', '17', '23', '24', '30', '31']);
  await run(page, "picker.date(moment('2027-01-16'))");
  assert.equal(await page.locator('#box').inputValue(), '16/01/2027');
});

// @test-kind observation: script of the platform's Bootstrap 3 picker, dist/preform.moment_2_29_4.bundle-750b699ecd.js (583160 bytes), run in Chromium with the same steps on 2027-01-01: the default date fills an empty box, the calendar opens in the view that viewMode names and its Close button closes it
test('a default date, the first view and a Close button', async (t) => {
  const page = await optionsPage(
    t,
    "{ defaultDate: moment('2027-01-07'), viewMode: 'months', showClose: true, toolbarPlacement: 'top' }",
  );
  assert.equal(await page.locator('#box').inputValue(), '07/01/2027');
  await page.locator('#opener').click();
  assert.equal(await heading(page), '2027');
  assert.equal(await page.locator(`${WIDGET} li`).first().getAttribute('class'), 'picker-switch accordion-toggle');
  await page.locator(`${WIDGET} .month`, { hasText: 'Mar' }).click();
  assert.equal(await heading(page), 'March 2027');
  await page.getByTitle('Close the picker').click();
  assert.equal(await page.locator(WIDGET).count(), 0);
  // The next time it starts with the days.
  await page.locator('#opener').click();
  assert.equal(await heading(page), 'January 2027');
});

// @test-kind observation: hosted preform bundles 750b699ecd (Bootstrap 3) and e6db58f462 (Bootstrap 5), run offline in Edge with show, hide, show, clear and the Clear button on a readonly box with ignoreReadonly
test('a read-only month or year picker reopens on days and keeps its value on Clear', async (t) => {
  for (const [format, viewMode, value] of [
    ['MM/YYYY', 'months', '01/2027'],
    ['YYYY', 'years', '2027'],
  ]) {
    const page = await picker(t, {
      html: GROUP.replace('<input ', '<input readonly '),
      target: false,
      options: { format, viewMode, ignoreReadonly: true, showClear: true },
    });
    await run(page, "picker.date(moment('2027-01-01')); picker.show()");
    assert.equal(await page.locator(`${WIDGET} .datepicker-${viewMode}`).isVisible(), true, format);
    await run(page, 'picker.hide(); picker.show(); window.seen.length = 0;');
    assert.equal(await page.locator(`${WIDGET} .datepicker-days`).isVisible(), true, format);
    await run(page, 'picker.clear()');
    assert.equal(await page.locator('#box').inputValue(), value);
    await page.locator(`${WIDGET} [data-action="clear"]`).click();
    assert.equal(await page.locator('#box').inputValue(), value);
    assert.equal(await run(page, 'return picker.date().format(given[0])', format), value);
    assert.deepEqual(await run(page, "return window.seen.filter(event => event === 'dp.change')"), []);
  }
});

// @test-kind observation: script of the platform's Bootstrap 3 picker, dist/preform.moment_2_29_4.bundle-750b699ecd.js (583160 bytes), run in Chromium with the same steps on 2027-01-01: minutes move in steps and are rounded to one, and closed hours are disabled and not reached
test('steps of minutes and closed hours', async (t) => {
  const page = await optionsPage(t, '{ stepping: 15, disabledHours: [11, 14], sideBySide: true }', 'DD/MM/YYYY HH:mm');
  const box = page.locator('#box');
  await run(page, "picker.date(moment('2027-01-12T10:20'))");
  assert.equal(await box.inputValue(), '12/01/2027 10:15');
  await page.locator('#opener').click();
  assert.equal(await page.locator(`${WIDGET}.timepicker-sbs .row > .col-md-6:visible`).count(), 2);
  await page.getByTitle('Increment Minute').click();
  assert.equal(await box.inputValue(), '12/01/2027 10:30');
  await page.getByTitle('Increment Hour').click();
  assert.equal(await box.inputValue(), '12/01/2027 10:30');
  await page.getByTitle('Pick Minute').click();
  assert.deepEqual(await page.locator(`${WIDGET} a.minute`).allInnerTexts(), ['00', '15', '30', '45']);
  await page.locator(`${WIDGET} a.minute`, { hasText: '45' }).click();
  await page.getByTitle('Pick Hour').click();
  assert.deepEqual(await page.locator(`${WIDGET} a.hour.disabled`).allInnerTexts(), ['11', '14']);
  await page.locator(`${WIDGET} a.hour`, { hasText: '15' }).click();
  assert.equal(await box.inputValue(), '12/01/2027 15:45');
});

// @test-kind observation: script of the platform's Bootstrap 3 picker, dist/preform.moment_2_29_4.bundle-750b699ecd.js (583160 bytes), run in Chromium with the same steps on 2027-01-01: an inline calendar stays in its element, week numbers have a column, and a page's own symbols, titles, keys and classes are used
test('an inline calendar with weeks, symbols, keys and classes of the page', async (t) => {
  const page = await optionsPage(
    t,
    `{ inline: true, calendarWeeks: true, icons: { next: 'mine' }, tooltips: { nextMonth: 'Onwards' },
      keyBinds: { right() { this.date(moment('2027-01-20')); } } }`,
  );
  const widget = page.locator(`#group > ${WIDGET}`);
  assert.equal(await widget.getAttribute('class'), 'bootstrap-datetimepicker-widget usetwentyfour');
  assert.deepEqual(await page.locator(`${WIDGET} .cw`).allInnerTexts(), ['#', '1', '2', '3', '4', '5', '6']);
  assert.equal(await page.getByTitle('Onwards').locator('span').getAttribute('class'), 'mine');
  await page.locator(`${WIDGET} td[data-day="01/12/2027"]`).click();
  assert.equal(await page.locator('#box').inputValue(), '12/01/2027');
  assert.equal(await widget.count(), 1);
  await page.locator('#box').press('ArrowRight');
  assert.equal(await page.locator('#box').inputValue(), '20/01/2027');
  await run(
    page,
    `group.on('dp.classify', (event) => { if (event.date.date() === 5) event.classNames.push('payday'); });
    picker.date(moment('2027-01-21'));`,
  );
  assert.equal(await page.locator(`${WIDGET} td.payday:not(.old, .new)`).innerText(), '5');
});

// @test-kind observation: script of the platform's Bootstrap 3 picker, dist/preform.moment_2_29_4.bundle-750b699ecd.js (583160 bytes), run in Chromium with the same steps on 2027-01-01: data-date-* attributes of the box count as options, before those of the call
test('options in the markup of the box', async (t) => {
  const html = GROUP.replace('id="box"', 'id="box" data-date-format="YYYY-MM-DD" data-date-show-clear="true"');
  const page = await picker(t, { html, target: false });
  assert.deepEqual(await run(page, 'return [picker.format(), picker.showClear()]'), ['YYYY-MM-DD', true]);
});

// @test-kind observation: script of the platform's Bootstrap 3 picker, dist/preform.moment_2_29_4.bundle-750b699ecd.js (583160 bytes), run in Chromium with the same steps on 2027-01-01: on a day that starts at 01:00 the hours before the first full row are in no row, and the calendar opens
test('a calendar with a clock opens on a day that does not start at midnight', async (t) => {
  const page = await picker(t, {
    target: false,
    zone: 'Africa/Cairo',
    now: '2027-04-30T10:00:00Z',
    options: { format: 'DD/MM/YYYY HH:mm' },
  });
  await page.locator('#opener').click();
  const hours = await page.locator(`${WIDGET} .timepicker-hours a`).allTextContents();
  assert.deepEqual(
    hours,
    Array.from({ length: 20 }, (_, hour) => String(hour + 4).padStart(2, '0')),
  );
});

// @test-kind observation: script of the platform's Bootstrap 3 picker, dist/preform.moment_2_29_4.bundle-750b699ecd.js (583160 bytes), run in Chromium with the same steps on 2027-01-01: its change handler fails without the DateFormatValidator, in the caller of a scripted trigger too, and the handlers bound after the picker do not run
test('a typed date without a DateFormatValidator stops the page as on the platform', async (t) => {
  for (const [validators, error] of [
    [undefined, 'ReferenceError'],
    [[], 'TypeError'],
  ]) {
    const page = await picker(t, { target: false });
    const warnings = [];
    page.on('console', (message) => message.type() === 'warning' && warnings.push(message.text()));
    const seen = await run(
      page,
      `if (given[0]) window.Page_Validators = given[0];
       const box = jQuery('#box'), seen = [];
       picker.destroy();
       box.on('change', () => seen.push('bound before'));
       group.datetimepicker({ format: 'DD/MM/YYYY', useCurrent: false });
       box.on('change', () => seen.push('bound after'));
       try { box.val('12/01/2027').trigger('change'); seen.push('caller goes on'); } catch (error) { seen.push(error.name); }
       return seen;`,
      validators,
    );
    assert.deepEqual(seen, ['bound before', error]);
    assert.ok(warnings.some((text) => text.includes('no DateFormatValidator for box')));
  }
});

const FIELD = (id, attributes = '') =>
  `<div style="position:relative;width:400px" data-dateformat="dd/MM/yyyy"><input id="${id}" type="text" data-ui="datetimepicker" data-type="date" data-behavior="DateOnly" ${attributes}></div>`;
/** A page with form fields; `early` runs before their pickers are made. */
async function fieldsPage(t, html, early = '') {
  const page = await browser.newPage({ viewport: { width: 900, height: 900 } });
  t.after(() => page.close());
  await page.clock.setFixedTime(new Date('2027-01-10T12:00:00'));
  await page.setContent(
    `<!doctype html><html dir="ltr" lang="en"><body style="margin:20px">${html}<p id="away">Away</p></body></html>`,
  );
  await page.addStyleTag({ content: await fs.readFile(lib('platform-chrome.css'), 'utf8') });
  await page.addScriptTag({ path: require.resolve('jquery/dist/jquery.js') });
  await page.addScriptTag({ path: require.resolve('moment/min/moment.min.js') });
  await page.addScriptTag({ path: lib('datetimepicker-compat.js') });
  await page.addScriptTag({
    content: `window.setIsDirty = () => {}; window.seen = []; window.Page_Validators = ['first', 'second'].map((id) => ({ id: 'DateFormatValidator' + id, errormessage: '' })); ${early}`,
  });
  await page.addScriptTag({ content: clientDateControlsRuntime() });
  return page;
}
const opener = (page, id) => page.locator(`#${id} + .datetimepicker .input-group-addon`);
const openFields = (page) =>
  page.evaluate(
    (selector) =>
      [...document.querySelectorAll(selector)].map((widget) => widget.parentElement.previousElementSibling.id),
    WIDGET,
  );

// @test-kind observation: the platform's own scripts of a Bootstrap 3 page, dist/preform.moment_2_29_4.bundle-750b699ecd.js (583160 bytes) and crmentityformview-datetime.js (46807 bytes), run in Chromium with the same steps on 2027-01-01: the class of the clicked element itself decides whether the calendar of a form field stays open
test('which clicks leave the calendar of a form field open', async (t) => {
  const marks =
    '<i id="icon" class="my icon-calendar">I</i> <b id="late" class="my input-text-box">U</b> <b id="early" class="input-text-box">T</b>';
  const page = await fieldsPage(t, `${FIELD('first')}<div style="margin:0 0 0 440px">${FIELD('second')}${marks}</div>`);
  await opener(page, 'first').click();
  await opener(page, 'second').click();
  assert.deepEqual(await openFields(page), ['first', 'second']);
  for (const id of ['icon', 'late']) await page.locator(`#${id}`).click();
  assert.deepEqual(await openFields(page), ['first', 'second']);
  await page.locator('#early').click();
  assert.deepEqual(await openFields(page), []);
});

// @test-kind observation: the platform's own scripts of a Bootstrap 3 page, dist/preform.moment_2_29_4.bundle-750b699ecd.js (583160 bytes) and crmentityformview-datetime.js (46807 bytes), run in Chromium with the same steps on 2027-01-01: its key handler looks for days in the whole page, so an arrow in the second calendar moves the focus to the first
test('an arrow key with two open calendars acts as on the platform', async (t) => {
  const page = await fieldsPage(t, `${FIELD('first')}<div style="margin:0 0 0 440px">${FIELD('second')}</div>`);
  await page.evaluate(() => {
    for (const [id, day] of [
      ['first', 12],
      ['second', 20],
    ])
      window
        .jQuery(`#${id}`)
        .next()
        .data('DateTimePicker')
        .date(window.moment([2027, 0, day]));
  });
  await opener(page, 'first').click();
  await opener(page, 'second').click();
  await page.waitForFunction(() => document.activeElement.closest('#second + .datetimepicker .prev'));
  await page.keyboard.press('ArrowRight');
  assert.deepEqual(
    await page.evaluate(() => [
      document.getElementById('first').value.slice(0, 10),
      document.getElementById('second').value.slice(0, 10),
      document.activeElement.closest('td')?.dataset.day,
    ]),
    ['2027-01-12', '2027-01-21', '01/12/2027'],
  );
});

// @test-kind observation: the platform's own scripts of a Bootstrap 3 page, dist/preform.moment_2_29_4.bundle-750b699ecd.js (583160 bytes) and crmentityformview-datetime.js (46807 bytes), run in Chromium with the same steps on 2027-01-01: the picker of a read-only field is bound to its button, which works once a page unlocks the field and shows the button
test('a read-only date field that a page unlocks has a working button', async (t) => {
  const page = await fieldsPage(t, FIELD('first', 'readonly="readonly"'));
  assert.equal(await page.locator('.datetimepicker').getAttribute('class'), 'datetimepicker');
  await page.evaluate(() => {
    document.getElementById('first_datepicker_description').removeAttribute('readonly');
    document.querySelector('.input-group-addon').style.display = 'inline-block';
  });
  await opener(page, 'first').click();
  await page.locator(`${WIDGET} td[data-day="01/12/2027"]`).click();
  assert.equal(await page.locator('#first_datepicker_description').inputValue(), '12/01/2027');
});

// @test-kind observation: the platform's own scripts of a Bootstrap 3 page, dist/preform.moment_2_29_4.bundle-750b699ecd.js (583160 bytes) and crmentityformview-datetime.js (46807 bytes), run in Chromium with the same steps on 2027-01-01: the failing field ends the loop over the fields, and the next ones stay without a picker
test('an option that the picker refuses leaves the later fields without a picker', async (t) => {
  const page = await fieldsPage(
    t,
    FIELD('first') + FIELD('second'),
    `jQuery(document).on('adx:datetimepicker:init', (event) => { if (event.target.id === 'first') event.config.minDate = '05/01/2027'; });`,
  );
  const made = () => page.evaluate(() => [...document.querySelectorAll('.datetimepicker input')].map(({ id }) => id));
  assert.deepEqual(await made(), ['first_datepicker_description']);
  await page.evaluate(() => window.__portalSimulation.initializeDateControls());
  assert.deepEqual(await made(), ['first_datepicker_description']);
});

// @test-kind observation: the platform's own scripts of a Bootstrap 3 page, dist/preform.moment_2_29_4.bundle-750b699ecd.js (583160 bytes) and crmentityformview-datetime.js (46807 bytes), run in Chromium with the same steps on 2027-01-01: the two attributes give the classes of the button, and a click on a symbol without icon-calendar closes the calendar that it opened
test('the symbols of the button come from the attributes around the field', async (t) => {
  const page = await fieldsPage(
    t,
    `<div data-datetimepicker-date-icon="my-date" data-datetimepicker-time-icon="my-time">${FIELD('first')}</div>`,
  );
  const symbol = page.locator('.input-group-addon > span');
  assert.deepEqual(await symbol.evaluate((node) => [node.className, node.dataset.dateIcon, node.dataset.timeIcon]), [
    'my-date iconBorder',
    'my-date',
    'my-time',
  ]);
  await symbol.evaluate((node) => node.click());
  assert.deepEqual(await openFields(page), []);
  await opener(page, 'first').evaluate((node) => node.click());
  assert.deepEqual(await openFields(page), ['first']);
});

// @test-kind observation: the platform's own scripts of a Bootstrap 3 page, dist/preform.moment_2_29_4.bundle-750b699ecd.js (583160 bytes) and crmentityformview-datetime.js (46807 bytes), run in Chromium with the same steps on 2027-01-01: Shift+Tab from the next arrow leaves the focus nowhere until the heading had it once
test('Shift+Tab right after opening goes back as on the platform', async (t) => {
  const page = await fieldsPage(t, FIELD('first'));
  await opener(page, 'first').click();
  await page.waitForFunction(() => document.activeElement.closest('.prev'));
  const focus = [];
  for (let step = 0; step < 5; step++) {
    await page.keyboard.press('Shift+Tab');
    focus.push(await page.evaluate(() => document.activeElement.closest('[data-action]')?.dataset.action ?? 'nowhere'));
  }
  assert.deepEqual(focus, ['selectDay', 'next', 'nowhere', 'pickerSwitch', 'previous']);
});

// @test-kind observation: script of the platform's Bootstrap 3 picker, dist/preform.moment_2_29_4.bundle-750b699ecd.js (583160 bytes), run in Chromium with the same steps on 2027-01-01: the switch between days and clock calls the page's collapse plugin on both parts, and the calendar stays open while one of them moves
test('the switch to the clock uses the collapse plugin of the page', async (t) => {
  const page = await optionsPage(t, '{}', 'DD/MM/YYYY HH:mm');
  await page.evaluate(() => {
    const $ = window.jQuery;
    $.fn.collapse = function (action) {
      return this.each(function () {
        $(this)
          .toggleClass('in', action === 'show')
          .data('collapse', { transitioning: 1 })
          .trigger(`${action}.bs.collapse`);
      });
    };
    $(document).on('show.bs.collapse hide.bs.collapse', (event) =>
      window.seen.push(`${event.type} ${event.target.firstElementChild.className}`),
    );
  });
  await page.locator('#opener').click();
  await page.evaluate(() => (window.seen.length = 0));
  await page.locator(`${WIDGET} [data-action="togglePicker"]`).click();
  assert.deepEqual(await page.evaluate(() => window.seen), ['hide datepicker', 'show timepicker']);
  await run(page, 'picker.hide()');
  assert.equal(await page.locator(WIDGET).count(), 1);
  await run(page, `jQuery('.collapse').data('collapse', { transitioning: 0 }); picker.hide()`);
  assert.equal(await page.locator(WIDGET).count(), 0);
});

// @test-kind observation: script of the platform's Bootstrap 3 picker, dist/preform.moment_2_29_4.bundle-750b699ecd.js (583160 bytes), run in Chromium with the same steps on 2027-01-01: a choice that ends the calendar of a month format fails after the value is set, and its click goes on to the page
test('the click on a month reaches the page when the month is the whole choice', async (t) => {
  for (const [format, clicks] of [
    ['MM/YYYY', ['selectMonth']],
    ['DD/MM/YYYY', []],
  ]) {
    const page = await optionsPage(t, '{}', format);
    await page.locator('#opener').click();
    if (format !== 'MM/YYYY') await page.locator(`${WIDGET} .picker-switch button:visible`).click();
    await page.evaluate(() => {
      window.seen.length = 0;
      document.addEventListener('click', (event) =>
        window.seen.push(event.target.closest('[data-action]')?.dataset.action),
      );
    });
    await page.locator(`${WIDGET} .datepicker-months tbody [data-action="selectMonth"]`).nth(2).click();
    assert.deepEqual(
      await page.evaluate(() => window.seen.filter((entry) => !entry?.startsWith('dp'))),
      clicks,
      format,
    );
  }
});

// @test-kind observation: the platform's Bootstrap 5 picker, dist/preform.BootstrapV5.moment_2_29_4.bundle-e6db58f462.js (539110 bytes), run in Chromium with the same steps on 2027-01-01: its tables have table-sm, the clock has the role application, the open part has show, and the symbols are of Font Awesome
test('on a Bootstrap 5 page the calendar has the markup of the platform picker for Bootstrap 5', async (t) => {
  const markup = async (bootstrap5) => {
    const link = bootstrap5 ? '<link href="data:text/css,/*.BootstrapV5.*/">' : '';
    const page = await picker(t, {
      html: link + GROUP,
      target: false,
      options: { format: 'DD/MM/YYYY h:mm A', showClose: true },
    });
    await page.locator('#opener').click();
    const found = () =>
      page.evaluate((selector) => {
        const widget = document.querySelector(selector);
        return {
          tables: [...new Set([...widget.querySelectorAll('table')].map((table) => table.className))],
          clock: widget.querySelector('.timepicker-picker table').getAttribute('role'),
          symbols: ['previous', 'today', 'close'].map(
            (name) => window.jQuery('#group').data('DateTimePicker').icons()[name],
          ),
          parts: [...widget.querySelectorAll('ul > .collapse')].map((part) => part.className),
          shown: [...widget.querySelectorAll('.datepicker, .timepicker')].map((part) => part.getClientRects().length),
        };
      }, WIDGET);
    const opened = await found();
    await page.locator(`${WIDGET} [data-action="togglePicker"]`).click();
    const { parts, shown } = await found();
    return { ...opened, toggled: { parts, shown } };
  };
  assert.deepEqual(await markup(true), {
    tables: ['table-sm'],
    clock: 'application',
    symbols: ['fa fa-chevron-left', 'fa fa-crosshairs', 'fa fa-remove'],
    parts: ['collapse show', 'collapse'],
    shown: [1, 0],
    toggled: { parts: ['collapse', 'collapse show'], shown: [0, 1] },
  });
  assert.deepEqual(await markup(false), {
    tables: ['table-condensed'],
    clock: 'alert',
    symbols: ['glyphicon glyphicon-chevron-left', 'glyphicon glyphicon-screenshot', 'glyphicon glyphicon-remove'],
    parts: ['collapse in', 'collapse'],
    shown: [1, 0],
    toggled: { parts: ['collapse', 'collapse in'], shown: [0, 1] },
  });
});

// @test-kind observation: hosted markup of a date and time field, one reading on a Bootstrap 3 and one on a Bootstrap 5 site on 2027-01-01: the switch to the clock has fa-clock-o on Bootstrap 3 and fa-clock on Bootstrap 5, as in the field scripts of the platform
test('the switch to the clock has the symbol of the Bootstrap version in a form field', async (t) => {
  const field =
    '<div style="position:relative"><input id="first" type="text" data-ui="datetimepicker" data-type="datetime" data-behavior="DateOnly"></div>';
  for (const [html, symbol] of [
    [field, 'icon-time fa fa-clock-o'],
    [`<link href="data:text/css,/*.BootstrapV5.*/">${field}`, 'icon-time fa fa-clock'],
  ]) {
    const page = await fieldsPage(t, html);
    await opener(page, 'first').click();
    assert.equal(await page.locator(`${WIDGET} [data-action="togglePicker"] span`).getAttribute('class'), symbol);
  }
});

// @test-kind observation: recorded 2027-01-01 on a hosted standard Bootstrap 3 site and an enhanced Bootstrap 5 site, one reading each: the titles of the clock, and 5 pixels of space in the cells of the days only, which a Bootstrap 5 site leaves to its stylesheet
test('the clock has the titles of the platform and the cells their space by version', async (t) => {
  for (const [link, day] of [
    ['', '5px'],
    [
      '<link href="data:text/css,/*.BootstrapV5.*/"><style>.table-sm > :not(caption) > * > * { padding: 4px }</style>',
      '4px',
    ],
  ]) {
    const icons = { time: 'icon-time fa fa-clock-o', date: 'icon-calendar fa fa-calendar' };
    const page = await picker(t, { html: link + GROUP, options: { format: 'DD/MM/YYYY h:mm A', icons } });
    await page.locator('#opener').click();
    await page.getByTitle('Select time', { exact: true }).click();
    const found = await page.evaluate((selector) => {
      const clock = document.querySelector(`${selector} .timepicker-picker`);
      const space = (query) => getComputedStyle(document.querySelector(`${selector} ${query}`)).padding;
      return {
        titles: [...clock.querySelectorAll('[title]')].map((entry) => entry.title),
        spaces: [space('td.day'), space('th.dow')],
        clock: getComputedStyle(clock.querySelector('td')).padding,
        days: document.querySelector(`${selector} .datepicker-days`).getAttribute('style'),
      };
    }, WIDGET);
    assert.deepEqual(found.titles, [
      'Increment hour',
      'Increment minute',
      'Pick hour',
      'Pick minute',
      'Toggle period AM/PM',
      'Decrement hour',
      'Decrement minute',
    ]);
    assert.deepEqual(found.spaces, [day, day]);
    assert.notEqual(found.clock, '5px');
    assert.equal(found.days, '');
    assert.equal(await page.getByTitle('Select date', { exact: true }).count(), 1);
  }
});

// @test-kind observation: the platform's own scripts of a Bootstrap 3 page, dist/preform.moment_2_29_4.bundle-750b699ecd.js (583160 bytes) and crmentityformview-datetime.js (46807 bytes), and those of a Bootstrap 5 page, run in Chromium with the same steps on 2027-01-01: the texts of three errors that the scripts run into
test('the errors that the scripts of the platform run into have their texts', async (t) => {
  const failures = (page) => {
    const texts = [];
    page.on('pageerror', (error) => texts.push(`${error.name}: ${error.message}`));
    return texts;
  };
  const months = await optionsPage(t, '{}', 'MM/YYYY');
  const closed = failures(months);
  await months.locator('#opener').click();
  await months.locator(`${WIDGET} .datepicker-months tbody [data-action="selectMonth"]`).nth(2).click();
  await expectTexts(months, closed, ['TypeError: m.find is not a function']);

  const early = await picker(t, { target: false });
  assert.equal(
    await run(
      early,
      `picker.destroy(); try { group.datetimepicker({ clear: true, show: 1 }); } catch (error) { return error.name + ': ' + error.message; }`,
    ),
    "TypeError: Cannot read properties of undefined (reading 'toLowerCase')",
  );

  const hours = await fieldsPage(
    t,
    '<div style="position:relative;width:400px" data-dateformat="dd/MM/yyyy" data-timeformat="h:mm tt"><input id="first" type="text" value="2027-01-10T11:30:00" data-ui="datetimepicker" data-type="datetime" data-behavior="DateOnly"></div>',
  );
  const past = failures(hours);
  await opener(hours, 'first').click();
  await hours.locator(`${WIDGET} [data-action="togglePicker"]`).click();
  await hours.locator(`${WIDGET} [data-action="showHours"]`).click();
  await hours.keyboard.press('ArrowRight');
  await expectTexts(hours, past, ['TypeError: Object.defineProperty called on non-object']);
});

// @test-kind observation: the platform's own scripts of a Bootstrap 3 page, dist/preform.moment_2_29_4.bundle-750b699ecd.js (583160 bytes) and crmentityformview-datetime.js (46807 bytes), run in Chromium with the same steps on 2027-01-01: the button of a destroyed picker still takes the focus under the pointer, Enter and Escape find no picker, and a picker made again answers each key once
test('the keys and the button of a form field outlive its destroyed picker', async (t) => {
  const page = await fieldsPage(t, FIELD('first'));
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.name));
  const make = (script) =>
    page.evaluate((code) => {
      const root = window.jQuery('.datetimepicker');
      new Function('root', code)(root);
    }, script);
  await make("root.data('DateTimePicker').destroy()");
  await opener(page, 'first').hover();
  const focused = () => page.evaluate(() => document.activeElement.className);
  assert.equal(await focused(), 'input-group-addon');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Escape');
  await page.keyboard.press('ArrowDown');
  assert.deepEqual(errors, ['TypeError', 'TypeError']);
  await make(
    "root.datetimepicker({ format: 'DD/MM/YYYY', useCurrent: false }); window.shows = 0; root.on('dp.show', () => window.shows++)",
  );
  await page.keyboard.press('Enter');
  assert.deepEqual(await openFields(page), ['first']);
  await page.keyboard.press('Escape');
  assert.deepEqual(await openFields(page), []);
  assert.equal(await page.evaluate(() => window.shows), 1);
  assert.equal(errors.length, 2);
});
