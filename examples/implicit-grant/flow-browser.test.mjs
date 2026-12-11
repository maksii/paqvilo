// @test-kind contract+security: a browser uses the real Azure Functions host and Mirage's Dataverse listener to authorize a synthetic portal contact.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../../mirage/lib/browser-launch.mjs';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../../mirage/testing/owned-fixture.mjs';
import { sampleRoot, startLocal } from './run-local.mjs';

const TOKEN_PATH = '/_services/auth/token';
const CONTACT = '/api/data/v9.2/contacts(';
const outcomes = [
  { persona: 'allowed', status: 200, decision: 'allowed' },
  { persona: 'denied', status: 403, decision: 'denied' },
];

async function requestGuide(page, demo, expected) {
  const response = page.waitForResponse((res) => res.request().method() === 'POST' && res.url() === demo.endpoint, {
    timeout: 30_000,
  });
  await page.getByTestId('contact-action').click();
  const invocation = await response;
  assert.equal(invocation.status(), expected.status);
  const result = await invocation.json();
  assert.equal(result.decision, expected.decision);
  await page
    .getByTestId('action-status')
    .and(page.locator(`[data-state=${expected.decision}]`))
    .waitFor();
  assert.equal(await page.getByTestId('contact-guide').isVisible(), expected.status === 200);
  assert.match(await page.getByTestId('action-reference').innerText(), new RegExp(result.correlationId));
  return { status: invocation.status(), correlationId: result.correlationId };
}

test('a Power Pages browser session reaches Azure Functions and enforces live Mirage Dataverse permissions', async (t) => {
  const output = await makeTemporaryDirectory(path.join(sampleRoot, '.paqvilo', 'evidence', 'browser-'));
  const owner = ownedFixture(t);
  const workspace = await makeTemporaryDirectory(path.join(os.tmpdir(), 'implicit-grant-browser-'));
  owner.remove(() => removeFixtureDirectory(workspace));
  const chunks = [];
  const demo = await startLocal({
    stateFile: path.join(workspace, 'state.json'),
    watch: false,
    log: (chunk) => chunks.push(String(chunk)),
  });
  owner.add(() => demo.close());
  const browser = await chromium.launch(browserLaunchOptions({ channel: 'msedge', headless: true }));
  owner.add(() => browser.close());
  const anonymous = await browser.newPage();
  await anonymous.goto(demo.simulator.url);
  assert.equal(await anonymous.getByTestId('contact-action').isVisible(), false);
  assert.equal(await anonymous.locator('[data-contact-sign-in]').isVisible(), true);
  await anonymous.close();

  const report = [];
  for (const viewer of outcomes) {
    const page = await browser.newPage({ viewport: { width: 1260, height: 850 } });
    try {
      await page.goto(demo.simulator.url);
      await page.locator('[data-contact-sign-in]').click();
      await page.locator(`button[name=personaKey][value=${viewer.persona}]`).click();
      const status = page.getByTestId('action-status');
      await status.and(page.locator('[data-state=ready]')).waitFor();
      const tokenResponse = page.waitForResponse(
        (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === TOKEN_PATH,
        { timeout: 15_000 },
      );
      const [token, invocation] = await Promise.all([tokenResponse, requestGuide(page, demo, viewer)]);
      assert.equal(token.status(), 200);
      assert.equal(token.headers().state, new URL(token.url()).searchParams.get('state'));
      await page.screenshot({ path: path.join(output, `${viewer.decision}.png`) });
      report.push({
        scenario: viewer.decision,
        portal: { status: token.status(), stateMatched: true, expiresIn: token.headers().expires_in },
        function: invocation,
      });
      if (viewer.status === 200) {
        await page.setViewportSize({ width: 390, height: 850 });
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        await page.screenshot({ path: path.join(output, 'allowed-mobile.png'), fullPage: true });
        await demo.simulator.store.update(
          'contact',
          'c1410000-0000-4000-8000-000000000001',
          { pqdemo_allowaction: false },
          { admin: true },
        );
        const revoked = await requestGuide(page, demo, { status: 403, decision: 'denied' });
        report.push({ scenario: 'permission_revoked', function: revoked });
      }
    } finally {
      await page.close();
    }
  }

  const foreign = await fetch(demo.endpoint, {
    method: 'OPTIONS',
    headers: { Origin: 'http://127.0.0.1:7072', 'Access-Control-Request-Method': 'POST' },
  });
  assert.equal(foreign.status, 403);
  assert.equal(foreign.headers.get('access-control-allow-origin'), null);
  await foreign.body.cancel();
  const missing = await fetch(demo.endpoint, { method: 'POST' });
  assert.equal(missing.status, 401);
  assert.equal((await missing.json()).code, 'invalid_token');

  const requests = demo.simulator.dataverse.requests();
  const appId = 'c1410000-0000-4000-8000-000000000010';
  assert.ok(
    requests.some((row) => row.grant === 'client_credentials' && row.status === 200),
    'Dataverse issued a client_credentials access token',
  );
  const contacts = requests.filter((row) => row.method === 'GET' && row.path.startsWith(CONTACT));
  assert.equal(contacts.length, 3);
  assert.ok(contacts.every((row) => row.status === 200 && row.appId === appId));
  assert.equal(contacts[0].path, contacts[1].path);
  assert.notEqual(contacts[0].path, contacts[2].path);

  // Persist the decisions and individual request joins, never the token, nonce, session or application secret.
  const events = chunks
    .join('')
    .split('\n')
    .flatMap((line) => {
      const match = line.match(/\{"event":"contact_action".*\}/);
      return match ? [JSON.parse(match[0])] : [];
    });
  for (const item of report) {
    const event = events.find((row) => row.correlationId === item.function.correlationId);
    assert.equal(event?.status, item.function.status);
    assert.equal(event?.code, item.function.status === 200 ? 'allowed' : 'denied');
  }
  const evidence = {
    runtime: 'Azure Functions Core Tools + Mirage',
    results: report,
    security: { anonymousSignInRequired: true, foreignPreflight: foreign.status, missingBearer: missing.status },
    dataverse: { applicationToken: true, contactReads: contacts.map(({ status, method }) => ({ status, method })) },
    functionEvents: events,
  };
  await writeFile(path.join(output, 'result.json'), JSON.stringify(evidence, null, 2) + '\n');
  t.diagnostic(`Evidence: ${output}`);
});
