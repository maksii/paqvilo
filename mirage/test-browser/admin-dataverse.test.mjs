// The /_sim/ Dataverse API view: registration shows a secret once, later admin reads never carry it,
// and a runtime without the API renders the disabled state.
// @test-kind contract: Paqvilo's own simulator administration, CLI, configuration and runtime behaviour
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { X509Certificate } from 'node:crypto';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../lib/browser-launch.mjs';
import { createSelfSignedCertificate } from '../lib/dataverse-tls.mjs';
import { createSimulator } from '../server.mjs';
import { adminPage, refreshWorkspace } from './shared-browser.mjs';
import { makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

let browser;
before(async () => {
  browser = await chromium.launch(browserLaunchOptions({ headless: true }));
});
after(() => browser?.close());

async function fixture(t, options = {}) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'pp-admin-dataverse-'));
  await fs.writeFile(path.join(directory, 'website.yml'), 'adx_websiteid: site\nadx_name: Dataverse admin\n');
  const app = await createSimulator({ sourceDir: directory, watch: false, ...options });
  const { page, errors } = await adminPage(t, browser, app, directory);
  // Secondary panels are collapsed; open one without closing it when it is already open.
  const open = async (key) => {
    const section = page.locator(`[data-disclosure="${key}"]`);
    if ((await section.getAttribute('open')) === null) await section.locator('summary').first().click();
    await page.locator(`[data-disclosure="${key}"][open] [data-disclosure-body] > *`).first().waitFor();
  };
  return { app, page, errors, open };
}

// @test-kind security: an application secret is returned once and never again on later reads
test('registering an application shows its secret once and later reads carry only the hint', async (t) => {
  const { app, page, errors, open } = await fixture(t, { dataverse: { enabled: true } });
  await page.goto(app.adminUrl + '#dataverse');
  await page.getByRole('heading', { name: 'Organization identity & API' }).waitFor();
  await open('dv-connect');
  await page.getByText(app.state().dataverse.origin, { exact: true }).waitFor();
  assert.notEqual(new URL(app.state().dataverse.origin).port, '80');
  const portNote = page.locator('[data-serviceclient-port]');
  await portNote.waitFor();
  assert.match(await portNote.innerText(), /port as 80.*restart Mirage/);
  assert.equal(await portNote.getByRole('link').getAttribute('href'), '/_setup/#runtime-configuration');
  await open('dv-register');
  await open('dv-users');
  await page.getByLabel('Display name', { exact: true }).fill('Browser client');
  await page.getByRole('button', { name: 'Register application' }).click();
  const secret = (await page.locator('#dv-secret').textContent()).trim();
  assert.ok(secret.length >= 20, 'a client secret is shown once');
  await page.getByRole('button', { name: 'Copy secret' }).waitFor();
  await page.getByText('not shown again').waitFor();
  const appRow = page.getByRole('row', { name: /Browser client/ }).first();
  await appRow.getByRole('button', { name: 'Add secret' }).waitFor();
  assert.match(
    await appRow.textContent(),
    new RegExp(RegExp.escape(secret.slice(0, 3)) + '…'),
    'the listing shows only the hint',
  );
  await page
    .getByRole('row', { name: /Browser client/ })
    .nth(1)
    .getByRole('button', { name: 'Disable' })
    .waitFor();
  const listing = await (await fetch(`${app.url}/_sim/api/dataverse`)).json();
  const entry = listing.applications.find((item) => item.displayName === 'Browser client');
  assert.equal(entry.secrets[0].hint, secret.slice(0, 3));
  assert.equal(JSON.stringify(listing).includes(secret), false, 'the admin read never carries the secret');
  assert.ok(
    listing.users.some((user) => user.fullname === 'Browser client'),
    'the application user is listed',
  );
  await page.getByRole('button', { name: 'Dismiss' }).click();
  await refreshWorkspace(page);
  await page.getByText('Workspace refreshed.', { exact: true }).waitFor();
  await page
    .getByRole('row', { name: /Browser client/ })
    .first()
    .waitFor();
  assert.equal(
    (await page.locator('#content').textContent()).includes(secret),
    false,
    'the secret is gone after dismissal',
  );
  await page
    .getByRole('row', { name: /Browser client/ })
    .nth(1)
    .getByRole('button', { name: 'Disable' })
    .click();
  await page.getByText('User disabled.', { exact: true }).waitFor();
  const after = await (await fetch(`${app.url}/_sim/api/dataverse`)).json();
  assert.equal(after.users.find((user) => user.fullname === 'Browser client').isdisabled, true);
  assert.deepEqual(errors, []);
});

test('a runtime without the HTTP API retains organization identity administration', async (t) => {
  const { app, page, errors, open } = await fixture(t);
  await page.goto(app.adminUrl + '#dataverse');
  await page.getByText('HTTP API disabled · organization available', { exact: true }).waitFor();
  await open('dv-register');
  assert.equal(await page.locator('#dv-app-form').count(), 1);
  assert.deepEqual(errors, []);
});

test('user, role, secret and certificate forms round-trip through the admin endpoints', async (t) => {
  const { app, page, errors, open } = await fixture(t, { dataverse: { enabled: true } });
  const { generateKeyPairSync } = await import('node:crypto');
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  await page.goto(app.adminUrl + '#dataverse');
  await page.getByRole('heading', { name: 'Organization identity & API' }).waitFor();
  await open('dv-create-user');
  await open('dv-users');
  await page.getByLabel('Full name', { exact: true }).fill('Maker User');
  await page.getByLabel('Sign-in name (domainname)', { exact: true }).fill('maker@example.test');
  await page.getByLabel(/Password for ROPC sign-in/).fill('correct horse battery');
  await page.locator('#dv-user-form').getByLabel('System Customizer', { exact: true }).check();
  await page.getByRole('button', { name: 'Create user' }).click();
  await page.getByText('User created.', { exact: true }).waitFor();
  const userRow = page.getByRole('row', { name: /Maker User/ });
  await userRow.getByText('Password set', { exact: true }).waitFor();
  await userRow.getByRole('button', { name: 'Edit Maker User', exact: true }).click();
  const userEditor = page.locator('[data-dv-user-editor]');
  assert.equal(await userEditor.getByLabel('System Customizer', { exact: true }).isChecked(), true);
  await userEditor.getByLabel('System Customizer', { exact: true }).uncheck();
  await userEditor.getByLabel('Basic User', { exact: true }).check();
  await userEditor.getByRole('button', { name: 'Save roles' }).click();
  await page.getByText('Roles saved.', { exact: true }).waitFor();
  let listing = await (await fetch(`${app.url}/_sim/api/dataverse`)).json();
  const user = listing.users.find((item) => item.fullname === 'Maker User');
  assert.deepEqual(user.roles, ['Basic User']);
  assert.equal(user.passwordSet, true);
  assert.equal(JSON.stringify(listing).includes('correct horse battery'), false);

  await open('dv-register');
  await page.getByLabel('Display name', { exact: true }).fill('Cert client');
  await page.getByRole('button', { name: 'Register application' }).click();
  const first = (await page.locator('#dv-secret').textContent()).trim();
  const appRow = page.getByRole('row', { name: /Cert client/ }).first();
  await appRow.getByRole('button', { name: 'Add secret' }).click();
  await page.getByText('Secret added. Copy it now.', { exact: true }).waitFor();
  const second = (await page.locator('#dv-secret').textContent()).trim();
  assert.notEqual(second, first);
  await appRow.getByRole('button', { name: 'Remove' }).first().click();
  await page.getByText('Secret removed.', { exact: true }).waitFor();
  await open('dv-certificate');
  await page
    .getByLabel('Certificate or public key (PEM)', { exact: true })
    .fill(publicKey.export({ type: 'spki', format: 'pem' }));
  await page.getByRole('button', { name: 'Add certificate' }).click();
  await page.getByText('Certificate added.', { exact: true }).waitFor();
  listing = await (await fetch(`${app.url}/_sim/api/dataverse`)).json();
  const registration = listing.applications.find((item) => item.displayName === 'Cert client');
  assert.equal(registration.secrets.length, 1);
  assert.match(registration.certificates[0].thumbprint, /^[0-9A-F]{40}$/);
  await appRow.getByText(`SHA-1 ${registration.certificates[0].thumbprint}`, { exact: true }).waitFor();
  await appRow.getByText(`SHA-256 ${registration.certificates[0].thumbprint256}`, { exact: true }).waitFor();
  await appRow.getByRole('button', { name: 'Remove' }).last().click();
  await page.getByRole('button', { name: 'Remove application' }).click();
  await page.getByText('Application removed.', { exact: true }).waitFor();
  listing = await (await fetch(`${app.url}/_sim/api/dataverse`)).json();
  assert.equal(
    listing.applications.some((item) => item.displayName === 'Cert client'),
    false,
  );
  assert.equal(
    listing.users.some((item) => item.fullname === 'Cert client'),
    false,
  );
  assert.deepEqual(errors, []);
});

test('a certificate PEM shows its SHA-256 fingerprint in the table', async (t) => {
  const { app, page, errors, open } = await fixture(t, { dataverse: { enabled: true } });
  const { cert } = createSelfSignedCertificate();
  const fingerprint256 = new X509Certificate(cert).fingerprint256.replaceAll(':', '');
  await page.goto(app.adminUrl + '#dataverse');
  await page.getByRole('heading', { name: 'Organization identity & API' }).waitFor();
  await open('dv-register');
  await open('dv-certificate');
  await page.getByLabel('Display name', { exact: true }).fill('Pem client');
  await page.getByRole('button', { name: 'Register application' }).click();
  await page.getByRole('button', { name: 'Dismiss' }).click();
  const listing = await (await fetch(`${app.url}/_sim/api/dataverse`)).json();
  const appId = listing.applications.find((item) => item.displayName === 'Pem client').appId;
  await page.locator('#dv-cert-app').selectOption(appId);
  await page.getByLabel('Certificate or public key (PEM)', { exact: true }).fill(cert);
  await page.getByRole('button', { name: 'Add certificate' }).click();
  await page.getByText('Certificate added.', { exact: true }).waitFor();
  const appRow = page.getByRole('row', { name: /Pem client/ }).first();
  await appRow.getByText(`SHA-256 ${fingerprint256}`, { exact: true }).waitFor();
  const after = await (await fetch(`${app.url}/_sim/api/dataverse`)).json();
  const stored = after.applications.find((item) => item.appId === appId).certificates[0];
  assert.equal(stored.thumbprint256, fingerprint256);
  assert.deepEqual(errors, []);
});

test('the registration, edit, federated credential and managed identity forms round-trip through the admin endpoints', async (t) => {
  const { app, page, errors, open } = await fixture(t, { dataverse: { enabled: true } });
  await page.goto(app.adminUrl + '#dataverse');
  await page.getByRole('heading', { name: 'Organization identity & API' }).waitFor();
  await open('dv-connect');
  await open('dv-register');
  await page.getByRole('heading', { name: 'Connect', exact: true }).waitFor();
  await page.getByLabel('Display name', { exact: true }).fill('Grant client');
  await page.locator('#dv-app-public').check();
  await page.locator('#dv-app-redirect').fill('https://client.test/callback');
  await page.getByRole('button', { name: 'Register application' }).click();
  await page.getByRole('button', { name: 'Dismiss' }).click();
  const appId = (await (await fetch(`${app.url}/_sim/api/dataverse`)).json()).applications.find(
    (item) => item.displayName === 'Grant client',
  ).appId;
  await page
    .locator('code', { hasText: `ClientId=${appId};ClientSecret=<client secret>` })
    .first()
    .waitFor();

  await page
    .getByRole('row', { name: /Grant client/ })
    .first()
    .getByRole('button', { name: 'Edit', exact: true })
    .click();
  await page.getByLabel('Edit display name', { exact: true }).fill('Grant client renamed');
  await page.locator('#dv-edit-grant-authorization_code').check();
  await page.locator('#dv-edit-public').uncheck();
  await page.getByRole('button', { name: 'Save application' }).click();
  await page.getByText('Application saved.', { exact: true }).waitFor();
  let entry = (await (await fetch(`${app.url}/_sim/api/dataverse`)).json()).applications.find(
    (item) => item.appId === appId,
  );
  assert.equal(entry.displayName, 'Grant client renamed');
  assert.deepEqual(entry.allowedGrants, ['client_credentials', 'authorization_code']);
  assert.equal(entry.publicClient, false);
  assert.deepEqual(entry.redirectUris, ['https://client.test/callback']);

  await open('dv-federated');
  await page.locator('#dv-fed-issuer').fill('https://issuer.test/tenant');
  await page.locator('#dv-fed-subject').fill('repo:invented/app:ref:refs/heads/main');
  await page.locator('#dv-fed-jwks').fill(JSON.stringify({ keys: [{ kty: 'RSA', kid: 'k1', n: 'AQAB', e: 'AQAB' }] }));
  await page.getByRole('button', { name: 'Add federated credential' }).click();
  await page.getByText('Federated credential added.', { exact: true }).waitFor();
  await page
    .getByRole('row', { name: /issuer\.test/ })
    .getByRole('button', { name: 'Remove', exact: true })
    .click();
  await page.getByText('Federated credential removed.', { exact: true }).waitFor();

  await open('dv-managed-identities');
  // The managed identity endpoint summary renders (mode and endpoint, or why it is off).
  await page
    .locator('[data-disclosure="dv-managed-identities"]')
    .getByText(/Identity header|managed identity endpoint is off/)
    .first()
    .waitFor();
  await page.getByLabel('Identity name', { exact: true }).fill('Invented identity');
  await page.getByRole('button', { name: 'Add managed identity' }).click();
  await page.getByText('Managed identity added.', { exact: true }).waitFor();
  const identityRow = page.getByRole('row', { name: /Invented identity/ });
  await identityRow.getByText('Added here', { exact: true }).waitFor();
  await identityRow.getByRole('button', { name: 'Remove', exact: true }).click();
  await page.getByRole('button', { name: 'Remove managed identity', exact: true }).click();
  await page.getByText('Managed identity removed.', { exact: true }).waitFor();
  const listing = await (await fetch(`${app.url}/_sim/api/dataverse`)).json();
  entry = listing.applications.find((item) => item.appId === appId);
  assert.deepEqual(entry.federatedCredentials, []);
  assert.equal(
    listing.managedIdentities.some((item) => item.displayName === 'Invented identity'),
    false,
  );
  assert.deepEqual(errors, []);
});

test('the environment form saves the runtime settings, and a user password is set and cleared from its row', async (t) => {
  const { app, page, errors, open } = await fixture(t, { dataverse: { enabled: true } });
  await page.goto(app.adminUrl + '#dataverse');
  await page.getByRole('heading', { name: 'Organization identity & API' }).waitFor();
  await open('dv-environment');
  await page.getByRole('heading', { name: 'Environment settings', exact: true }).waitFor();
  await page.locator('#dv-env-auditing').check();
  await page.locator('#dv-env-tds').uncheck();
  await page.locator('#dv-env-plugin-timeout').fill('45');
  await page.locator('#dv-env-requests').fill('7');
  await page.locator('#dv-env-execution').fill('90000');
  await page.locator('#dv-env-concurrent').fill('4');
  await page.getByRole('button', { name: 'Save environment settings' }).click();
  await page.getByText('Environment settings saved.', { exact: true }).waitFor();
  const environment = (await (await fetch(`${app.url}/_sim/api/dataverse`)).json()).environment;
  assert.deepEqual(
    {
      auditing: environment.auditing,
      tdsEnabled: environment.tdsEnabled,
      pluginTimeoutSeconds: environment.pluginTimeoutSeconds,
      requestsPer300s: environment.requestsPer300s,
      executionMsPer300s: environment.executionMsPer300s,
      concurrentRequests: environment.concurrentRequests,
    },
    {
      auditing: true,
      tdsEnabled: false,
      pluginTimeoutSeconds: 45,
      requestsPer300s: 7,
      executionMsPer300s: 90000,
      concurrentRequests: 4,
    },
  );
  await page.getByRole('heading', { name: 'Restart required', exact: true }).waitFor();

  await open('dv-create-user');
  await open('dv-users');
  await page.getByLabel('Full name', { exact: true }).fill('Password User');
  await page.getByLabel('Sign-in name (domainname)', { exact: true }).fill('password@example.test');
  await page.getByRole('button', { name: 'Create user' }).click();
  await page.getByText('User created.', { exact: true }).waitFor();
  const userRow = page.getByRole('row', { name: /Password User/ });
  await userRow.getByRole('button', { name: 'Edit Password User', exact: true }).click();
  const editor = page.locator('[data-dv-user-editor]');
  await editor.getByLabel('New password for Password User', { exact: true }).fill('another password');
  await editor.getByRole('button', { name: 'Set password', exact: true }).click();
  await page.getByText('Password set.', { exact: true }).waitFor();
  await userRow.getByText('Password set', { exact: true }).waitFor();
  await editor.getByRole('button', { name: 'Clear password', exact: true }).click();
  await page.getByText('Password cleared.', { exact: true }).waitFor();
  assert.equal(await userRow.getByText('Password set', { exact: true }).count(), 0);
  assert.deepEqual(errors, []);
});

test('the workflows panel saves a run mode and its mock result in one round trip', async (t) => {
  const { app, page, errors, open } = await fixture(t, { dataverse: { enabled: true } });
  // An activated on-demand classic workflow (invented) on systemuser; the panel lists it with the default run mode.
  const WORKFLOW = 'bbbbbbbb-0000-0000-0000-000000000078';
  app.store.transact(() => {
    (app.store.state.tables.workflow ??= []).push({
      workflowid: WORKFLOW,
      name: 'Invented panel run',
      uniquename: null,
      category: 0,
      type: 1,
      mode: 0,
      scope: 4,
      ondemand: true,
      triggeroncreate: false,
      triggerondelete: false,
      primaryentity: 'systemuser',
      statecode: 1,
      statuscode: 2,
      runas: 0,
      istransacted: true,
      asyncautodelete: false,
      syncworkflowlogonfailure: false,
    });
  });
  await page.goto(app.adminUrl + '#dataverse');
  await page.getByRole('heading', { name: 'Organization identity & API' }).waitFor();
  await open('dv-workflows');
  await page.getByRole('heading', { name: 'Workflows', exact: true }).waitFor();
  const row = page.getByRole('row', { name: /Invented panel run/ });
  await row.getByRole('button', { name: 'Edit run mode for Invented panel run', exact: true }).click();
  const editor = page.locator('[data-dv-workflow-editor]');
  await editor.getByLabel('Run mode for Invented panel run', { exact: true }).selectOption('mock');
  await editor
    .getByLabel(/Mock result as JSON for Invented panel run/)
    .fill('{"status": 31, "message": "Invented panel failure"}');
  await editor.getByRole('button', { name: 'Save run mode' }).click();
  await page.getByText('Run mode saved.', { exact: true }).waitFor();
  const listing = await (await fetch(`${app.url}/_sim/api/dataverse`)).json();
  assert.deepEqual(listing.workflows.find((item) => item.workflowid === WORKFLOW).override, {
    mode: 'mock',
    status: 31,
    message: 'Invented panel failure',
  });
  assert.deepEqual(errors, []);
});

test('a runtime with a Code App and no model-driven app shows the staff selector, and the chosen user is who the app acts as', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'pp-admin-code-app-'));
  await fs.mkdir(path.join(directory, 'alpha'));
  await fs.writeFile(path.join(directory, 'alpha', 'power.config.json'), JSON.stringify({ appId: 'alpha-id' }));
  const app = await createSimulator({
    projectRoot: directory,
    solutionRoots: [],
    runtime: { kind: 'dataverse-api' },
    simulation: { level: 'dry-run' },
    dataverse: { enabled: true, tls: false, tds: { enabled: false } },
    codeApps: [{ name: 'alpha', dir: 'alpha' }],
    port: 0,
    watch: false,
  });
  const { page, errors } = await adminPage(t, browser, app, directory);
  const calls = [];
  page.on('request', (request) => calls.push(new URL(request.url()).pathname));
  const csrf = app.state().csrf;
  const users = [];
  for (const name of ['Invented First', 'Invented Second']) {
    const made = await page.request.post(app.url + '/_sim/api/dataverse/users', {
      headers: { 'x-sim-csrf': csrf },
      data: {
        fullname: name,
        domainname: `${name.replace(' ', '.').toLowerCase()}@example.test`,
        roles: ['System Administrator'],
      },
    });
    assert.equal(made.status(), 201);
    users.push({ name, id: (await made.json()).systemuserid });
  }
  // A Code App reads its identity from context and makes Dataverse calls as the same staff principal.
  const context = () => page.request.get(app.url + '/_apps/code/alpha/context');
  const dataCall = () =>
    page.request.get(app.url + '/_apps/code/alpha/dataverse/systemusers?$top=1', {
      headers: { 'x-sim-csrf': csrf },
    });
  assert.equal((await context()).status(), 401, 'no staff user is selected yet');
  await page.goto(app.adminUrl + '#dataverse');
  await page.locator('[data-panel="staff-session"]').waitFor();
  assert.equal(await page.locator('#open-model-driven').isVisible(), false);
  assert.equal(await page.locator('#open-portal').isVisible(), false);
  const workbench = page.getByRole('link', { name: 'Code apps', exact: true });
  const href = await workbench.getAttribute('href');
  const response = await page.request.get(new URL(href, app.adminUrl).href);
  assert.equal(response.status(), 200);
  assert.match(await response.text(), /Code apps/i);
  assert.equal(calls.includes('/__sim/api/dataverse/requests'), false, 'request counts arrive with the status');
  const reveal = await page.request.get(app.url + '/_sim/api/dataverse');
  assert.ok(
    (await reveal.json()).managedIdentity.header,
    'viewing organization identity did not consume the one-time header',
  );
  const select = page.getByLabel('Staff user', { exact: true });
  for (const user of users) {
    // The console calls its own API root, /__sim/api.
    const saved = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/__sim/api/dataverse/session' && response.request().method() === 'POST',
    );
    await select.selectOption(user.id);
    await page.getByRole('button', { name: 'Use staff user', exact: true }).click();
    assert.equal((await saved).status(), 200);
    const response = await context();
    assert.equal(response.status(), 200);
    assert.equal((await response.json()).user.systemUserId, user.id, `Code Apps act as ${user.name}`);
    assert.equal((await dataCall()).status(), 200, `the Dataverse call runs as ${user.name}`);
  }
  assert.deepEqual(errors, []);
});

test('the view groups the requests of an application by query, with their share of the request limit', async (t) => {
  const { app, page, errors } = await fixture(t, {
    trace: { level: 'summary' },
    dataverse: { enabled: true, serviceProtection: { requestsPer300s: 40 } },
  });
  const { origin, tenantId } = app.state().dataverse;
  const made = await (
    await fetch(`${app.url}/_sim/api/dataverse/applications`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
      body: JSON.stringify({ displayName: 'Order sync', roles: ['System Administrator'] }),
    })
  ).json();
  const signedIn = await fetch(`${origin}/${tenantId}/oauth2/v2.0/token`, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: made.appId,
      client_secret: made.secret,
      scope: `${origin}/.default`,
    }),
  });
  const headers = { authorization: `Bearer ${(await signedIn.json()).access_token}` };
  const fetchXml =
    '<fetch><entity name="systemuser"><attribute name="fullname"/><filter><condition attribute="fullname" operator="eq" value="Invented"/></filter></entity></fetch>';
  for (const query of [
    `$filter=fullname eq 'Invented one'`,
    `$filter=fullname eq 'Invented two'`,
    `fetchXml=${encodeURIComponent(fetchXml)}`,
  ])
    assert.equal((await fetch(`${origin}/api/data/v9.2/systemusers?${query}`, { headers })).status, 200);
  await page.goto(app.adminUrl + '#dataverse');
  const groups = page.locator('[data-panel="dv-requests"] table[data-table="dv-request-groups"]');
  const row = groups.getByRole('row').filter({ hasText: '$filter=fullname eq ?' });
  await row.waitFor();
  assert.match(await row.innerText(), /Order sync[^]*\t2\t0\t5\.0 %\s+2 of 40/);
  const fetched = groups
    .getByRole('row')
    .filter({ hasText: 'fetchXml=' })
    .locator('.row-detail')
    .filter({ hasText: 'fetchXml=' });
  assert.match(await fetched.innerText(), /value="\?"/);
  assert.ok(
    await fetched.evaluate((element) => element.scrollWidth <= element.clientWidth),
    'the whole query is readable',
  );
  assert.equal((await groups.innerText()).includes('Invented'), false);
  assert.deepEqual(errors, []);
});
