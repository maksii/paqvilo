// @test-kind observation: post and stored row of the radio lists of a basic form in Insert mode, recorded twice on a standard and an enhanced site, 2027-01-01 (untouched, chosen and required-empty cases); restated on an invented table.
import test from 'node:test';
import assert from 'node:assert/strict';
import { COLUMNS, REQUIRED_COLUMNS, radioInsertSite } from '../test/support/radio-insert-site.mjs';
import { sharedBrowser } from './shared-browser.mjs';

const browser = sharedBrowser({ headless: true });

async function openForm(t, bootstrap5, columns) {
  const { app, tickets } = await radioInsertSite(t, { bootstrap5, columns });
  const page = await browser.page(t);
  const posts = [];
  page.on('request', (request) => {
    if (request.method() !== 'POST' || !request.isNavigationRequest()) return;
    // The column names of the posted controls, without the form's control prefix.
    posts.push(
      [...new URLSearchParams(request.postData())]
        .filter(([name]) => /\$x_(?!name$)\w+$/.test(name))
        .map(([name, value]) => [name.split('$').at(-1), value]),
    );
  });
  await page.goto(app.url + '/');
  await page.locator('#x_name').fill('A-1');
  const submit = () => Promise.all([page.waitForNavigation(), page.locator('#InsertButton').click()]);
  const stored = () => {
    const [row] = tickets();
    return Object.fromEntries(columns.map(({ field }) => [field.name, row[field.name] ?? null]));
  };
  return { page, posts, submit, stored, tickets };
}

for (const [version, bootstrap5] of [
  ['Bootstrap 3', false],
  ['Bootstrap 5', true],
]) {
  test(`${version}: an untouched form posts no empty choice list and always both kinds of two-option value`, async (t) => {
    const { posts, submit, stored } = await openForm(t, bootstrap5, COLUMNS);
    await submit();
    assert.deepEqual(posts, [
      [
        ['x_impact', '2'],
        ['x_urgent', '0'],
        ['x_express', '1'],
        ['x_billable', '0'],
      ],
    ]);
    assert.deepEqual(stored(), {
      x_priority: null,
      x_impact: 2,
      x_channel: null,
      x_urgent: false,
      x_express: true,
      x_billable: false,
    });
  });

  test(`${version}: chosen radio buttons are posted and stored`, async (t) => {
    const { page, posts, submit, stored } = await openForm(t, bootstrap5, COLUMNS);
    for (const id of ['x_priority_0', 'x_impact_2', 'x_channel_1', 'x_urgent_1', 'x_express_0', 'x_billable_1'])
      await page.locator(`#${id}`).check();
    await submit();
    assert.equal(posts[0].length, 6);
    assert.deepEqual(stored(), {
      x_priority: 1,
      x_impact: 3,
      x_channel: 2,
      x_urgent: true,
      x_express: false,
      x_billable: true,
    });
  });

  test(`${version}: a required choice list without a value stops the post; a required "no" passes`, async (t) => {
    const { page, posts, submit, stored, tickets } = await openForm(t, bootstrap5, REQUIRED_COLUMNS);
    // Page scripts mark every radio of a required list and make the cell a radio group.
    assert.equal(await page.locator('#x_reason input[required]').count(), 3);
    assert.equal(await page.locator('#x_confirmed input[required]').count(), 2);
    for (const name of ['x_reason', 'x_confirmed'])
      assert.equal(await page.locator(`td:has(#${name})`).getAttribute('role'), 'radiogroup');
    await page.locator('#InsertButton').click();
    const summary = page.locator('.validation-summary:visible');
    await summary.waitFor();
    assert.deepEqual(
      (await summary.innerText())
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean),
      ['The form could not be submitted for the following reasons:', 'Reason is a required field.'],
    );
    assert.equal(await summary.locator('a').getAttribute('referencecontrolid'), 'x_reason');
    assert.equal(await page.locator('#RequiredFieldValidatorx_reason').getAttribute('style'), 'display: inline;');
    assert.equal(await page.locator('#x_reason').getAttribute('aria-invalid'), 'false');
    assert.deepEqual(posts, []);
    assert.deepEqual(tickets(), []);

    await page.locator('#x_reason_1').check();
    await submit();
    assert.deepEqual(posts, [
      [
        ['x_reason', '2'],
        ['x_queue', '2'],
        ['x_confirmed', '0'],
      ],
    ]);
    assert.deepEqual(stored(), { x_reason: 2, x_queue: 2, x_confirmed: false });
  });
}
