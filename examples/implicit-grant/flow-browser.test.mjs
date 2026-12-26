// @test-kind contract+security: a browser uses the real Azure Functions host and Mirage's Dataverse listener to authorize a synthetic portal contact.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../../mirage/lib/browser-launch.mjs';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../../mirage/testing/owned-fixture.mjs';
import { sampleRoot, startLocal } from './run-local.mjs';

const TOKEN_PATH = '/_services/auth/token';
const CONTACT = '/api/data/v9.2/contacts(';
const UUID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const REFERENCE = '00000000-0000-4000-8000-000000000001';
const outcomes = [
  { persona: 'allowed', status: 200, decision: 'allowed' },
  { persona: 'denied', status: 403, decision: 'denied' },
  { persona: 'allowed', status: 200, decision: 'allowed', path: '/de-DE/' },
];

async function requestGuide(page, demo, expected) {
  const response = page.waitForResponse((res) => res.request().method() === 'POST' && res.url() === demo.endpoint, {
    timeout: 30_000,
  });
  await page.getByTestId('contact-action').press('Enter');
  const invocation = await response;
  const headers = await invocation.request().allHeaders();
  assert.ok(headers.authorization?.startsWith('Bearer '), 'only the Authorization header carries the token');
  assert.ok(!headers.cookie && !new URL(invocation.url()).search, 'the Function gets neither cookies nor query values');
  assert.equal(invocation.status(), expected.status);
  const result = await invocation.json();
  assert.equal(result.decision, expected.decision);
  const correlationId =
    typeof result.correlationId === 'string' && UUID.test(result.correlationId) ? result.correlationId : null;
  assert.ok(correlationId, 'the Function returns an opaque request UUID');
  await page
    .getByTestId('action-status')
    .and(page.locator(`[data-state=${expected.decision}]`))
    .waitFor();
  const guide = page.getByTestId('contact-guide');
  assert.equal(await guide.isVisible(), expected.status === 200);
  if (expected.status !== 200) assert.equal(await guide.locator('h3').count(), 0);
  assert.equal(await page.getByTestId('action-reference').locator('code').innerText(), correlationId);
  assert.ok(
    await page.evaluate(() => {
      const containsJwt = (value) =>
        value.split(/[^\w.-]+/).some((candidate) => {
          const parts = candidate.split('.');
          return parts.some(
            (part, index) =>
              part.length >= 20 && (parts[index + 1]?.length ?? 0) >= 20 && (parts[index + 2]?.length ?? 0) >= 20,
          );
        });
      return [document.body.textContent, JSON.stringify(localStorage), JSON.stringify(sessionStorage)].every(
        (value) => !containsJwt(value),
      );
    }),
    'the page and browser storage contain no JWT',
  );
  return { status: expected.status, correlationId };
}

async function proveCsp(page, owner) {
  let arrived = false;
  const outside = createServer((_request, response) => {
    arrived = true;
    response.end();
  });
  outside.listen(0, '127.0.0.1');
  owner.add(() => new Promise((resolve, reject) => outside.close((error) => (error ? reject(error) : resolve()))));
  await once(outside, 'listening');
  const origin = `http://127.0.0.1:${outside.address().port}`;
  const blocked = await page.evaluate(
    (origin) =>
      new Promise((resolve) => {
        const result = (event) => {
          if (event.effectiveDirective !== 'connect-src' || !event.blockedURI.startsWith(origin)) return;
          clearTimeout(timeout);
          document.removeEventListener('securitypolicyviolation', result);
          resolve(true);
        };
        const timeout = setTimeout(() => {
          document.removeEventListener('securitypolicyviolation', result);
          resolve(false);
        }, 2000);
        document.addEventListener('securitypolicyviolation', result);
        fetch(origin + '/probe', { method: 'POST', mode: 'no-cors' }).catch(() => {});
      }),
    origin,
  );
  assert.equal(blocked, true, 'the browser reports connect-src blocking an undeclared loopback origin');
  assert.equal(arrived, false, 'the blocked request never reached the undeclared service');
}

async function previewFailure(page, demo) {
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const interrupt = async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    started.resolve();
    await gate.promise;
    return route.fulfill({
      status: 502,
      headers: {
        'Access-Control-Allow-Origin': demo.simulator.url,
        'Access-Control-Expose-Headers': 'Retry-After, X-Correlation-Id',
        'Retry-After': '30',
        'X-Correlation-Id': REFERENCE,
      },
      json: { code: 'dependency_unavailable' },
    });
  };
  await page.route(demo.endpoint, interrupt);
  const button = page.getByTestId('contact-action');
  let functionRequests = 0;
  const observe = (request) => {
    if (request.url() === demo.endpoint && request.method() === 'POST') functionRequests++;
  };
  page.on('request', observe);
  try {
    await button.press('Enter');
    await started.promise;
    assert.equal(await button.getAttribute('aria-disabled'), 'true');
    assert.ok(await button.evaluate((element) => element === document.activeElement));
    await page.keyboard.press('Enter');
  } finally {
    gate.resolve();
  }
  const status = page.getByTestId('action-status');
  await status.and(page.locator('[data-state="service-unavailable"]')).waitFor();
  await page.unroute(demo.endpoint, interrupt);
  page.off('request', observe);
  assert.equal(functionRequests, 1);
  assert.equal(await button.getAttribute('aria-disabled'), null);
  assert.ok(await button.evaluate((element) => element === document.activeElement));
  assert.match(await status.ariaSnapshot(), /status:.*30 seconds/);
  assert.equal(await page.getByTestId('contact-guide').isVisible(), false);
  assert.equal((await page.getByTestId('contact-guide').textContent()).trim(), '');
  assert.match(await page.getByTestId('action-reference').innerText(), new RegExp(REFERENCE));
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
  await proveCsp(anonymous, owner);
  await anonymous.close();

  const report = [];
  for (const viewer of outcomes) {
    const context = await browser.newContext({
      viewport: { width: 1260, height: 850 },
      permissions: ['clipboard-read', 'clipboard-write'],
    });
    const page = await context.newPage();
    try {
      await page.goto(demo.simulator.url);
      if (viewer.path) {
        const panel = page.locator('[data-contact-demo]');
        const switchLanguage = async (name, code) => {
          await page.getByRole('link', { name, exact: true }).click();
          assert.equal(new URL(page.url()).searchParams.get('lang'), code);
          assert.equal(await panel.getAttribute('lang'), code);
        };
        await switchLanguage('Deutsch', 'de-DE');
        await switchLanguage('English', 'en-US');
        await switchLanguage('Deutsch', 'de-DE');

        const signInUrl = new URL(await page.locator('[data-contact-sign-in]').getAttribute('href'), page.url());
        const returnUrl = new URL(signInUrl.searchParams.get('returnUrl'), page.url());
        assert.equal(returnUrl.origin, demo.simulator.url);
        assert.equal(returnUrl.searchParams.get('lang'), 'de-DE');
      }
      const language = viewer.path ? 'de-DE' : 'en-US';
      assert.equal(await page.locator('[data-contact-demo]').getAttribute('lang'), language);
      await page.locator('[data-contact-sign-in]').click();
      await page.locator(`button[name=personaKey][value=${viewer.persona}]`).click();
      const status = page.getByTestId('action-status');
      await status.and(page.locator('[data-state=ready]')).waitFor();
      const stages = page.locator('.contact-demo__stages').and(page.getByRole('list'));
      assert.equal(await stages.getByRole('listitem').count(), 3);
      assert.equal(await stages.evaluate((list) => getComputedStyle(list).listStyleType), 'decimal');
      assert.equal(await page.getByTestId('contact-guide').locator('h3').count(), 0);
      const tokenResponse = page.waitForResponse(
        (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === TOKEN_PATH,
        { timeout: 15_000 },
      );
      const [token, invocation] = await Promise.all([tokenResponse, requestGuide(page, demo, viewer)]);
      assert.equal(token.status(), 200);
      assert.equal(token.headers().state, new URL(token.url()).searchParams.get('state'));
      assert.equal(token.headers().expires_in, '120');
      await page.screenshot({ path: path.join(output, `${viewer.decision}-${language}.png`) });
      report.push({
        scenario: viewer.decision,
        language,
        portal: { status: 200, stateMatched: true, expiresIn: 120 },
        function: invocation,
      });
      if (viewer.path) {
        assert.match(await status.ariaSnapshot(), /status: Zugriff gewährt/);
        assert.equal(
          await page
            .getByRole('region', { name: 'Leitfaden für den sicheren Zugriff' })
            .getByRole('heading', { level: 3 })
            .innerText(),
          'Leitfaden für den sicheren Zugriff',
        );
      }
      if (viewer.status === 200 && !viewer.path) {
        await page.setViewportSize({ width: 320, height: 850 });
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        const copy = page.getByRole('button', { name: 'Copy reference' });
        assert.ok((await copy.boundingBox())?.height >= 44);
        await copy.press('Enter');
        await page.getByRole('status').filter({ hasText: 'Request reference copied.' }).waitFor();
        assert.equal(await page.evaluate(() => navigator.clipboard.readText()), invocation.correlationId);
        await page.screenshot({ path: path.join(output, 'allowed-mobile.png'), fullPage: true });
        await previewFailure(page, demo);
        await page.screenshot({ path: path.join(output, 'retry-mobile.png'), fullPage: true });
        const recovered = await requestGuide(page, demo, viewer);
        report.push({ scenario: 'recovered', function: recovered });
        await demo.simulator.store.update(
          'contact',
          'c1410000-0000-4000-8000-000000000001',
          { pqdemo_allowaction: false },
          { admin: true },
        );
        const revoked = await requestGuide(page, demo, { status: 403, decision: 'denied' });
        report.push({ scenario: 'permission_revoked', function: revoked });
        await demo.simulator.store.update(
          'contact',
          'c1410000-0000-4000-8000-000000000001',
          { pqdemo_allowaction: true },
          { admin: true },
        );
        await page.getByRole('link', { name: 'Sign out' }).click();
        await page.goto(demo.simulator.url);
        assert.equal(await page.getByTestId('contact-action').isVisible(), false);
        const requiresLogin = await page.evaluate(async (tokenPath) => {
          const response = await fetch(tokenPath, {
            method: 'POST',
            headers: { 'X-Requested-With': 'XMLHttpRequest' },
            redirect: 'manual',
          });
          return (
            response.type === 'opaqueredirect' ||
            response.status === 401 ||
            JSON.parse(response.headers.get('X-Responded-JSON'))?.status === 401
          );
        }, TOKEN_PATH);
        assert.equal(requiresLogin, true);
      }
    } finally {
      await context.close();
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
  assert.equal(contacts.length, 5);
  assert.ok(contacts.every((row) => row.status === 200 && row.appId === appId));
  assert.equal(contacts[0].path, contacts[1].path);
  assert.equal(contacts[0].path, contacts[2].path);
  assert.notEqual(contacts[0].path, contacts[3].path);
  assert.equal(contacts[0].path, contacts[4].path);

  // Persist the decisions and individual request joins, never the token, nonce, session or application secret.
  const events = chunks
    .join('')
    .split('\n')
    .flatMap((line) => {
      const match = /\{"event":"contact_action".*\}/.exec(line);
      return match ? [JSON.parse(match[0])] : [];
    });
  const functionEvents = report.map(({ function: { status, correlationId } }) => {
    const event = events.find((row) => row.correlationId === correlationId);
    const code = status === 200 ? 'allowed' : 'denied';
    assert.equal(event?.status, status);
    assert.equal(event?.code, code);
    return { event: 'contact_action', correlationId, status, code };
  });
  const evidence = {
    runtime: 'Azure Functions Core Tools + Mirage',
    results: report,
    ux: { locales: ['en-US', 'de-DE'], keyboard: true, retryRecovery: true, copyReference: true, viewport: 320 },
    security: {
      anonymousSignInRequired: true,
      foreignPreflight: 403,
      missingBearer: 401,
      cspBlockedUndeclaredService: true,
      noJwtInPageOrStorage: true,
    },
    dataverse: { applicationToken: true, contactReads: contacts.map(() => ({ status: 200, method: 'GET' })) },
    functionEvents,
  };
  await writeFile(path.join(output, 'result.json'), JSON.stringify(evidence, null, 2) + '\n');
  t.diagnostic(`Evidence: ${output}`);
});
