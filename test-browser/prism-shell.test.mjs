// @test-kind contract: run the Prism shell on invented loopback responses, including delayed saves and health changes.
import assert from 'node:assert/strict';
import test from 'node:test';
import { shell } from '../test/helpers/prism-shell.mjs';

const local = {
  id: 'local',
  kind: 'mirage',
  environment: 'local',
  name: 'Local test',
  url: 'http://127.0.0.1:9001',
  auth: { type: 'mirage-application' },
  health: { state: 'ready' },
  refract: { connectionId: 'local-profile' },
};

test('an unchanged connection check ages while the page remains open', async (t) => {
  const health = { state: 'ready', checkedAt: new Date().toISOString() };
  const page = await shell(t, { connections: [{ ...local, health }] }, 'connections');
  await page.clock.install();
  await page.reload();
  const age = page.locator('.prism-status-age');
  assert.equal(await age.textContent(), '· checked just now');
  await page.clock.fastForward(120_000);
  assert.equal(await age.textContent(), '· checked 2 min ago');
});

// @test-kind security: dismissing an import clears pasted credentials from the reusable editor without submitting.
test('Escape and Cancel both clear the imported connection string', async (t) => {
  const page = await shell(t, { connections: [] }, 'connections');
  for (const escape of [true, false]) {
    await page.getByRole('button', { name: 'New connection' }).click();
    await page.getByRole('button', { name: /Import a connection string/ }).click();
    const text = page.locator('#editor textarea');
    await text.fill('ClientSecret=synthetic');
    await page.locator('#editor').evaluate((dialog) => {
      // The chooser reuses this dialog. Its earlier close event may still be queued.
      dialog.addEventListener('close', function dismissed() {
        if (dialog.open) return;
        dialog.removeEventListener('close', dismissed);
        dialog.setAttribute('data-dismissed', '');
      });
      dialog.removeAttribute('data-dismissed');
    });
    if (escape) await page.keyboard.press('Escape');
    else await page.getByRole('button', { name: 'Cancel' }).click();
    await page.locator('#editor[data-dismissed]:not([open])').waitFor({ state: 'attached' });
    assert.equal(await text.inputValue(), '');
    assert.equal(await text.getAttribute('autocomplete'), 'off');
  }
});

test('Prism updates the page with a changed default and remembers an explicit choice to ask', async (t) => {
  const page = await shell(t, { connections: [local] }, 'home');
  await page.locator('#connection-chip').click();
  await page.getByRole('option', { name: /None/ }).click();
  await page.reload();
  await page.locator('#content .prism-page').waitFor();
  assert.match(await page.locator('#connection-chip').innerText(), /asks/);
  await page.locator('#connection-chip').click();
  await page.getByRole('option', { name: /Local test/ }).click();
  await page
    .locator('#content')
    .getByRole('heading', { name: /Local test/ })
    .waitFor();
  await page.locator('a[href="#connections"]').first().click();
  await page.locator('.prism-connection-list').waitFor();
  await page.locator('.skip-link').press('Enter');
  assert.equal(new URL(page.url()).hash, '#connections');
});

test('a late save cannot start browser sign-in after cancellation or overwrite a second editor', async (t) => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const refreshed = Promise.withResolvers();
  const calls = [];
  const data = {
    connections: [],
    async respond(path) {
      calls.push(path);
      if (path === '/api/prism/connections') {
        started.resolve();
        await release.promise;
        const saved = { ...local, auth: { type: 'browser' }, health: { state: 'signin' } };
        data.connections = [saved];
        return { json: saved };
      }
      return { json: local };
    },
  };
  const page = await shell(t, data, 'connections');
  await page.getByRole('button', { name: 'Add a Dataverse environment' }).click();
  await page.getByLabel('Environment URL').fill('https://invented.example');
  assert.equal(await page.getByRole('radio', { checked: true }).count(), 0);
  assert.equal(await page.locator('#editor form').evaluate((form) => form.checkValidity()), false);
  await page.getByText('Development', { exact: true }).click();
  await page.getByRole('button', { name: 'Save and sign in' }).click();
  await started.promise;
  const submitDisabled = await page.locator('#editor button[type=submit]').isDisabled();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'New connection' }).click();
  page.on('response', (response) => {
    if (
      response.url().endsWith('/api/prism/connections') &&
      response.request().method() === 'GET' &&
      data.connections.length
    )
      refreshed.resolve();
  });
  release.resolve();
  await refreshed.promise;
  assert.deepEqual(calls, ['/api/prism/connections']);
  assert.ok(submitDisabled);
  assert.equal(await page.locator('#editor-title').textContent(), 'New connection');
});

test('Prism reports failed Mirage checks and finds new runtimes when connections have not changed', async (t) => {
  const data = {
    connections: [],
    targets: [{ site: 'First', adminUrl: 'http://127.0.0.1:9000', dataverse: { origin: local.url } }],
    async respond(path) {
      assert.equal(path, '/api/prism/mirage/connect');
      const connection = { ...local, health: { state: 'error', message: 'WhoAmI was refused' } };
      data.connections = [connection];
      data.targets = [];
      return { json: connection };
    },
  };
  const page = await shell(t, data, 'connections');
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.locator('.prism-connection-row').waitFor();
  assert.equal(await page.locator('#feedback').getAttribute('data-tone'), 'error');
  data.targets = [{ site: 'Second', adminUrl: 'http://127.0.0.1:9002', dataverse: { origin: local.url } }];
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.getByText('Second', { exact: true }).waitFor();
  await page.locator('a[href="#settings"]').click();
  await page.locator('.prism-folder-list').waitFor();
  assert.equal(await page.getByRole('button', { name: /Stop watching/ }).count(), 0);
});

test('a linked Mirage asks for the existing shared application and shows the local sign-in authority', async (t) => {
  const tenantId = '00000000-0000-4000-8000-000000000001';
  const issuer = 'http://127.0.0.1:9002';
  const target = {
    site: 'Linked',
    stateFile: '/test/linked.json',
    pid: 123,
    adminUrl: 'http://127.0.0.1:9000',
    dataverse: { origin: local.url, trustedAuthority: [issuer], tenantId },
  };
  const calls = [];
  const data = {
    connections: [],
    targets: [target],
    async respond(path, request) {
      calls.push({ path, body: request.postDataJSON() });
      data.connections = [local];
      data.targets = [];
      return { json: local };
    },
  };
  const page = await shell(t, data, 'connections');
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  const authority = page.getByLabel('Sign-in authority');
  await authority.waitFor({ timeout: 5000 });
  assert.equal(await authority.inputValue(), issuer + '/' + tenantId);
  assert.equal(await page.getByLabel('Organization address').isEditable(), false);
  assert.deepEqual(calls, []);
  await page.getByLabel('Application (client) id').fill('00000000-0000-4000-8000-000000000002');
  await page.getByLabel('Secret environment variable').fill('LOCAL_SHARED_SECRET');
  await page.getByRole('button', { name: 'Save and connect' }).click();
  await page.locator('.prism-connection-row').waitFor();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/api/prism/mirage/connect');
  const { body } = calls[0];
  assert.equal(body.auth.authority, issuer + '/' + tenantId);
  assert.equal(body.auth.secretEnvironmentVariable, 'LOCAL_SHARED_SECRET');
  for (const key of ['adminUrl', 'site', 'stateFile', 'pid']) assert.equal(body[key], target[key]);
});

test('editing a name preserves an unavailable browser profile and a custom authority', async (t) => {
  const browser = { browser: 'edge', profile: 'Profile 4' };
  const secret = {
    type: 'client-secret',
    authority: 'https://login.microsoftonline.us/example.test',
    tenantId: 'example.test',
    clientId: '00000000-0000-4000-8000-000000000001',
    secretEnvironmentVariable: 'EXAMPLE_SECRET',
  };
  const patches = [];
  const data = {
    connections: [
      { ...local, kind: 'dataverse', name: 'First', url: 'https://one.example', auth: { type: 'browser', browser } },
      { ...local, id: 'secret', kind: 'dataverse', name: 'Second', url: 'https://two.example', auth: secret },
    ].map((item) => ({ ...item, environment: 'test' })),
    async respond(path, request) {
      assert.equal(request.method(), 'PATCH');
      const body = request.postDataJSON();
      patches.push(body);
      const item = data.connections.find((entry) => path.endsWith('/' + entry.id));
      Object.assign(item, body);
      return { json: item };
    },
  };
  const page = await shell(t, data, 'connections');
  for (const name of ['First', 'Second']) {
    await page.getByRole('button', { name: 'Actions for ' + name }).click();
    await page.getByRole('menuitem', { name: 'Edit' }).click();
    await page.getByRole('textbox', { name: 'Name' }).fill(name + ' renamed');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await page.getByRole('button', { name: 'Actions for ' + name + ' renamed' }).waitFor();
  }
  assert.deepEqual(patches[0].auth.browser, browser);
  assert.deepEqual(patches[1].auth, secret);
});

test('a denied device sign-in reports the refusal even when an older sign-in is ready', async (t) => {
  const connection = { ...local, auth: { type: 'device-code' }, health: { state: 'signin' } };
  const page = await shell(
    t,
    {
      connections: [connection],
      async respond(path) {
        if (path.endsWith('/device'))
          return {
            json: { attemptId: 'one', verificationUri: 'https://example.test', userCode: 'TEST', pollAfterSeconds: 0 },
          };
        assert.equal(path, '/api/prism/connections/local/device/one');
        return { json: { status: 'denied', connection: local } };
      },
    },
    'home',
  );
  await page.getByRole('button', { name: 'Sign in with a code' }).click();
  await page
    .getByRole('dialog')
    .getByText(/denied/i)
    .waitFor();
  assert.equal(await page.locator('#feedback').isVisible(), false);
});

test('a session awaiting a startup dialog is restored alongside running sessions', async (t) => {
  const reads = [];
  const page = await shell(
    t,
    {
      connections: [local],
      running: ['starting', 'running', 'closed'].map((status) => ({
        id: status,
        status,
        packageId: 'Sample',
        version: '1',
      })),
      async respond(path, request) {
        assert.equal(path, '/api/refract/rpc');
        const { method, params } = request.postDataJSON();
        if (method === 'refract/sessions/files') return { json: { result: [] } };
        assert.equal(method, 'refract/sessions/state');
        reads.push(params.sessionId);
        return { json: { result: { state: { kind: 'root', loaded: true } } } };
      },
    },
    'workbench',
  );
  await page.getByText(/^Reopened/).waitFor();
  assert.deepEqual(reads.sort(), ['running', 'starting']);
  assert.equal(await page.getByRole('tab').count(), 2);
});

// @test-kind security: tabs keep the original classification after another page replaces a connection profile
test('a manual connection change updates aliases but never relabels a running worker with a replacement profile', async (t) => {
  const data = {
    connections: [{ ...local }],
    running: [
      { id: 'one', packageId: 'Sample', status: 'running', version: '1', connectionId: local.refract.connectionId },
    ],
    async respond(path, request) {
      assert.equal(path, '/api/refract/rpc');
      const { method } = request.postDataJSON();
      if (method === 'refract/sessions/files') return { json: { result: [] } };
      assert.equal(method, 'refract/sessions/state');
      return { json: { result: { state: { kind: 'root', loaded: true } } } };
    },
  };
  const page = await shell(t, data, 'workbench');
  await page.getByText(/^Reopened/).waitFor();
  const pill = page.locator('.prism-connection-pill-button');
  data.connections[0].name = 'Renamed';
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.locator('#connection-chip').getByText('Renamed').waitFor();
  assert.match(await pill.innerText(), /Renamed/);
  data.connections[0] = { ...local, name: 'Live', environment: 'prod', refract: { connectionId: 'new-profile' } };
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.locator('#connection-chip').getByText('Live').waitFor();
  assert.match(await pill.innerText(), /Local.*Renamed.*Changed/s);
  assert.doesNotMatch(await pill.innerText(), /Live|Production/);
});

test('restored tools keep separate tabs, keyboard focus and a cancellable force close', async (t) => {
  const running = ['one', 'two'].map((id) => ({
    id,
    packageId: 'Sample',
    status: 'running',
    version: '1.0',
    connectionId: local.refract.connectionId,
  }));
  const closed = [];
  const page = await shell(
    t,
    {
      connections: [local],
      running,
      async respond(path, request) {
        assert.equal(path, '/api/refract/rpc');
        const { method, params } = request.postDataJSON();
        if (method === 'refract/sessions/state') return { json: { result: { state: { kind: 'root', loaded: true } } } };
        if (method === 'refract/sessions/files') return { json: { result: [] } };
        assert.ok(['refract/sessions/requestClose', 'refract/sessions/close'].includes(method));
        closed.push(params.sessionId);
        return { json: { result: { closed: true } } };
      },
    },
    'workbench',
  );
  await page.getByText('Reopened 2 running tools.').waitFor();
  const first = page.getByRole('tab', { name: '1 · Sample' });
  const second = page.getByRole('tab', { name: '2 · Sample' });
  await second.press('Home');
  assert.equal(await first.evaluate((node) => node === document.activeElement), true);
  await first.press('End');
  assert.equal(await second.evaluate((node) => node === document.activeElement), true);
  await page.getByRole('button', { name: 'Sample actions' }).click();
  await page.getByRole('menuitem', { name: 'Force close' }).click();
  await page.getByRole('dialog', { name: 'Force close 2 · Sample?' }).getByRole('button', { name: 'Cancel' }).click();
  assert.deepEqual(closed, []);
  await first.press('Delete');
  await first.waitFor({ state: 'detached' });
  assert.equal(await second.evaluate((node) => node === document.activeElement), true);
  await second.press('Delete');
  await second.waitFor({ state: 'detached' });
  assert.equal(await page.getByRole('tablist').count(), 0);
  assert.deepEqual(closed, ['one', 'two']);
});

test('health refresh keeps keyboard focus on the same connection action', async (t) => {
  const data = {
    targets: [{ site: 'Forest', adminUrl: 'http://127.0.0.1:9010', dataverse: { origin: local.url } }],
    connections: [
      { ...local, health: { state: 'offline' } },
      { ...local, id: 'other', name: 'Other', health: { state: 'error' } },
    ],
  };
  const page = await shell(t, data, 'connections');
  const check = page.getByRole('button', { name: 'Check now' });
  await check.focus();
  data.connections[0].health.state = 'error';
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await check.nth(1).waitFor();
  assert.ok(await check.nth(1).evaluate((node) => node === document.activeElement));
  const connect = page.getByRole('button', { name: 'Connect', exact: true });
  await connect.focus();
  data.targets.unshift({ site: 'Tower', adminUrl: 'http://127.0.0.1:9020', dataverse: { origin: local.url } });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await connect.nth(1).waitFor();
  assert.ok(await connect.nth(1).evaluate((node) => node === document.activeElement));
});
