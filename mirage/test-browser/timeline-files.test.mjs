// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs that agree: the dialog of a timeline sends every chosen file unchecked, keeps a refused comment open with the message and closes after a stored one (Bootstrap 5; the same local script runs with Bootstrap 3, which was not recorded)
import test from 'node:test';
import assert from 'node:assert/strict';
import { signInContext } from '../testing/session.mjs';
import { CONTACT, ORDER, OWN_TEXTS, PLAIN, startTimeline, storedComments } from '../test/fixtures/timeline-files.mjs';
import { openPortalPage, sharedBrowser } from './shared-browser.mjs';

const browser = sharedBrowser({ headless: true });
const file = (name, mimeType, size) => ({ name, mimeType, buffer: Buffer.alloc(size, 65) });
const OK = file('ok.png', 'image/png', 200);
const TEXT = file('plain.txt', 'text/plain', 200);
const BIG = file('big.png', 'image/png', 1100 * 1024);
const FAILED =
  "We're sorry, but something went wrong. Please try again, and if this persists, contact the website administrator.";

/** Opens the timeline's dialog of a new site and answers what the page shows and sends. */
async function openDialog(t, options) {
  const app = await startTimeline(t, options);
  const page = await browser.page(t);
  await signInContext(page.context(), app, CONTACT, { roles: ['Editor'] });
  await openPortalPage(page, `${app.url}/?id=${ORDER}`);
  await page.locator('a.addnote').click();
  const modal = page.locator('.modal-addnote');
  await modal.locator('textarea[name="text"]').fill('A comment');
  const input = modal.locator('input[type="file"]');
  const primary = modal.locator('.modal-footer .primary');
  const send = async (files) => {
    await input.setInputFiles(files);
    const answer = page.waitForResponse((response) => response.url().endsWith('/EntityActivity/AddPortalComment'));
    await primary.click();
    const response = await answer;
    return { status: response.status(), request: response.request() };
  };
  const refusal = async () => {
    const alert = modal.locator('.modal-body > .alert.alert-block.alert-danger.error.clearfix');
    await alert.waitFor();
    return {
      text: await alert.innerText(),
      disabled: await primary.isDisabled(),
      files: await input.evaluate((element) => [...element.files].map((chosen) => chosen.name)),
    };
  };
  return { app, page, modal, input, primary, send, refusal };
}

test('a refused comment keeps its dialog and files, and a stored one closes it', async (t) => {
  for (const bootstrap5 of [true, false])
    await t.test(bootstrap5 ? 'Bootstrap 5' : 'Bootstrap 3', async (sub) => {
      const { app, page, modal, primary, send, refusal } = await openDialog(sub, { timeline: OWN_TEXTS, bootstrap5 });
      // The request waits for the test, so the button is read while it runs.
      const gate = Promise.withResolvers();
      await page.route('**/EntityActivity/AddPortalComment', async (route) => {
        await gate.promise;
        await route.continue();
      });
      const refused = send([OK, TEXT]);
      await page.waitForFunction(() => document.querySelector('.modal-addnote .modal-footer .primary').disabled);
      gate.resolve();
      assert.equal((await refused).status, 400);
      assert.deepEqual(await refusal(), { text: 'wrong type', disabled: false, files: ['ok.png', 'plain.txt'] });
      assert.deepEqual(storedComments(app).comments, []);

      assert.equal((await send([OK, { ...OK, name: 'second.png' }])).status, 201);
      await modal.waitFor({ state: 'hidden' });
      await page.locator('.note.activity .text', { hasText: 'A comment' }).waitFor();
      assert.deepEqual(
        storedComments(app).comments.map((comment) => comment.notes.map(([name, type, size]) => [name, type, size])),
        [
          [
            ['ok.png', 'image/png', 200],
            ['second.png', 'image/png', 200],
          ],
        ],
      );
      assert.equal(await primary.isDisabled(), false);
    });
});

test('a good file beside one that is too big stores the comment and shows the failure', async (t) => {
  const { app, send, refusal } = await openDialog(t, { timeline: PLAIN });
  assert.equal((await send([OK, BIG])).status, 500);
  assert.deepEqual(await refusal(), { text: FAILED, disabled: false, files: ['ok.png', 'big.png'] });
  assert.deepEqual(
    storedComments(app).comments.map((comment) => comment.notes.map(([name]) => name)),
    [['ok.png']],
  );
});

test('the request names its fields in the order of the live site', async (t) => {
  const { page, modal, send } = await openDialog(t, { timeline: PLAIN });
  await page.evaluate(() => {
    const original = XMLHttpRequest.prototype.send;
    globalThis.sent = [];
    XMLHttpRequest.prototype.send = function (body) {
      if (body instanceof FormData) globalThis.sent.push([...body.keys()]);
      return original.call(this, body);
    };
  });
  const fields = [
    'regardingEntityLogicalName',
    'regardingEntityId',
    'text',
    'isRequired',
    'isPrivate',
    'attachmentSettings',
  ];
  await send([OK, OK]);
  await modal.waitFor({ state: 'hidden' });
  assert.deepEqual(await page.evaluate(() => globalThis.sent), [
    [...fields, 'file', 'file', '__RequestVerificationToken'],
  ]);
  await page.locator('a.addnote').click();
  await modal.locator('textarea[name="text"]').fill('Without a file');
  const { status, request } = await send([]);
  assert.equal(status, 201);
  assert.match(request.headers()['content-type'], /^application\/x-www-form-urlencoded/);
  assert.deepEqual([...new URLSearchParams(request.postData()).keys()], [...fields, '__RequestVerificationToken']);
});
