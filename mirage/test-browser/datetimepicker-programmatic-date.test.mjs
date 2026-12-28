// @test-kind contract: the native Bootstrap date/time picker's date() sets the box and raises dp.change only;
// it never raises the box's own DOM change, so an authored change handler may call date() without re-entering.
import { ownedFixture } from '../testing/owned-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../lib/browser-launch.mjs';

test('date() on a picker whose box is its own field does not dispatch the box change event', async (t) => {
  const browser = await chromium.launch(browserLaunchOptions({ headless: true }));
  ownedFixture(t).add(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.setContent('<div id="group" class="input-group"><input id="when" type="text" class="form-control"></div>');
  const require = createRequire(import.meta.url);
  await page.addScriptTag({ path: require.resolve('jquery/dist/jquery.js') });
  await page.addScriptTag({ path: require.resolve('moment/min/moment.min.js') });
  await page.addScriptTag({ path: fileURLToPath(new URL('../lib/datetimepicker-compat.js', import.meta.url)) });
  await page.evaluate(() => {
    const $ = globalThis.jQuery;
    globalThis.seen = { boxChanges: 0, dpChanges: 0 };
    $('#group')
      .datetimepicker({ format: 'DD/MM/YYYY' })
      .on('dp.change', () => {
        globalThis.seen.dpChanges += 1;
      });
    // Authored pattern: replace the box's change handler with one that normalises through date().
    $('#when')
      .off('change')
      .on('change', function () {
        globalThis.seen.boxChanges += 1;
        if (globalThis.seen.boxChanges > 5) throw new Error('re-entered the box change handler');
        const value = $(this).val().trim();
        $(this)
          .parent()
          .data('DateTimePicker')
          .date(value ? globalThis.moment(value, 'DD/MM/YYYY', true) : null);
        return false;
      });
  });
  await page.locator('#when').fill('05/12/2026');
  await page.locator('#when').dispatchEvent('change');
  const result = await page.evaluate(() => ({
    ...globalThis.seen,
    value: document.getElementById('when').value,
    date: globalThis.jQuery('#group').data('DateTimePicker').date()?.format('YYYY-MM-DD') ?? null,
  }));
  assert.deepEqual(errors, []);
  assert.equal(result.boxChanges, 1);
  assert.ok(result.dpChanges >= 1, 'date() still announces dp.change');
  assert.equal(result.value, '05/12/2026');
  assert.equal(result.date, '2026-12-05');
});
