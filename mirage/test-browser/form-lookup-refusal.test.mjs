// @test-kind unproven: the postback's summary entry is recorded (mirage/test/form-lookup-saves.test.mjs on a page; mirage/test/insert-form-parent-permission.test.mjs in the dialog, two runs); the JSON transport is Mirage's own and shows the same one
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../lib/browser-launch.mjs';
import { signInContext } from '../testing/session.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { ticketSite, basicForm, rowId, CONTACT, OTHER_CONTACT } from '../test/support/ticket-forms-site.mjs';

const UNREADABLE = rowId('a', 2);

test('both transports show an unreadable lookup record as a summary entry without a link, on a page and in the dialog', async (t) => {
  const browser = await chromium.launch(browserLaunchOptions({ headless: true }));
  ownedFixture(t).add(() => browser.close());
  for (const transport of ['postback', 'json']) {
    const site = await ticketSite(t, {
      liquid: '{% entityform name: "new" %}',
      files: { 'new.basicform.yml': basicForm('new', 'insert') },
      schemas: {
        new: {
          entity: 'x_ticket',
          mode: 100000000,
          fields: [
            { name: 'x_name', type: 'text', label: 'Name' },
            {
              name: 'x_customerref',
              type: 'lookup',
              dataverseType: 'lookup',
              label: 'Customer',
              targets: ['x_customer'],
            },
          ],
        },
      },
      mutate: (initial) => {
        initial.mappings.x_customer.fields.x_owner = { dataverseType: 'lookup', targets: ['contact'] };
        initial.tables.x_customer.forEach((row, index) => {
          row.x_owner = { id: index ? OTHER_CONTACT : CONTACT, logical_name: 'contact' };
        });
        Object.assign(
          initial.permissions.find((rule) => rule.entity === 'x_customer'),
          { scope: 'contact', field: 'x_owner' },
        );
        initial.simulator.observed = { nativeFormTransport: transport, evidence: 'Invented loopback fixture' };
      },
    });
    for (const route of ['/', '/_portal/modal-form-template-path/site?entityformid=new']) {
      const context = await browser.newContext();
      await signInContext(context, site.app, CONTACT, { roles: ['Member'] });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.goto(site.app.url + route);
      await page.locator('#x_name').fill('Typed');
      // A page script fills the lookup's hidden inputs, as a custom picker does.
      await page.evaluate((id) => {
        for (const [name, value] of [
          ['x_customerref', id],
          ['x_customerref_name', 'Picked'],
          ['x_customerref_entityname', 'x_customer'],
        ])
          document.getElementById(name).value = value;
      }, UNREADABLE);
      await page.locator('#InsertButton').click();
      const summary = page.locator('.validation-summary');
      await summary.locator('li').waitFor();
      assert.deepEqual(await summary.locator('li').allInnerTexts(), ["You don't have the appropriate permissions."]);
      assert.equal(await summary.locator('a').count(), 0, `${transport} ${route}`);
      assert.equal(await summary.getAttribute('tabindex'), '0', `${transport} ${route}`);
      assert.equal(await page.locator('#MessagePanel').count(), 0, `${transport} ${route}`);
      assert.equal(await page.locator('#x_name').inputValue(), 'Typed', `${transport} ${route}`);
      assert.equal(await page.locator('#x_customerref').inputValue(), UNREADABLE, `${transport} ${route}`);
      assert.equal(await page.locator('#x_customerref_name').inputValue(), 'Picked', `${transport} ${route}`);
      assert.equal(site.rows('x_ticket').length, 2, `${transport} ${route}`);
      assert.deepEqual(errors, [], `${transport} ${route}`);
      await context.close();
    }
  }
});
