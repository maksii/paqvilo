// @test-kind contract: the Records editor preserves simultaneous changes on both real loopback admin hosts.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { sharedAdminBrowser, workspaceSettled } from './shared-browser.mjs';

const openPage = sharedAdminBrowser();
const recordPath = '/__sim/api/records/contact/alex';
const when = Date.parse('2026-03-10T10:00:00Z');
const original = {
  contactid: 'alex',
  fullname: 'Alex Local',
  emailaddress1: 'alex@example.invalid',
  preferences: { colour: 'blue', sizes: [1, 2] },
};

async function host(t, standalone = false, elastic = false) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'admin-record-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(directory, 'Home.webpage.yml'),
    'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\n',
  );
  await fs.writeFile(path.join(directory, 'Home.webpage.copy.html'), '<h1>Invented record test</h1>');
  const app = await createSimulator({
    ...(standalone
      ? {
          runtime: { kind: 'dataverse-api' },
          projectRoot: directory,
          solutionRoots: [],
          dataverse: { enabled: true, tls: false, tds: { enabled: false } },
        }
      : { sourceDir: directory, clock: () => when }),
    initial: {
      version: 1,
      mappings: {
        contact: {
          entitySet: 'contacts',
          idColumn: 'contactid',
          stateStatusDefaults: { 1: 2 },
          fields: { notes: { type: 'string' } },
          ...(elastic ? { tableType: 'Elastic' } : {}),
        },
      },
      tables: {
        contact: elastic
          ? [null, 'West', 'East'].map((partitionid) => ({ ...original, partitionid }))
          : [structuredClone(original), { contactid: 'blair', fullname: 'Blair Local' }],
      },
      permissions: [],
      plugins: [],
      presets: {},
      settings: { permissionMode: 'permissive' },
      simulator: { mode: 'local', pageMode: 'local', identity: { roles: [] }, live: {}, endpoints: [] },
    },
    simulation: { level: 'dry-run' },
    port: 0,
    watch: false,
  });
  ownedFixture(t).add(() => app.close());
  const page = await openPage(t, app.adminUrl);
  const api = new URL(recordPath, app.adminUrl).href;
  const read = async () => {
    const response = await page.request.get(api);
    assert.equal(response.status(), 200);
    return response.json();
  };
  const mutate = (method, data, headers) =>
    page.request.fetch(api, { method, headers: { 'X-Sim-CSRF': app.csrf ?? app.state().csrf, ...headers }, data });
  const edit = async (tab = page) => {
    await tab.goto(app.adminUrl + '#records?entity=contact');
    await workspaceSettled(tab);
    const buttons = tab.locator('[data-edit="records"][data-id="alex"]');
    await (elastic ? tab.locator('tr').filter({ hasText: 'West' }).locator('[data-edit="records"]') : buttons).click();
    return JSON.parse(await tab.locator('#editor-json').inputValue());
  };
  return { page, edit, read, mutate, api, store: app.store };
}

async function submit(tab, value) {
  if (value) await tab.locator('#editor-json').fill(JSON.stringify(value));
  await tab.locator('#editor-form button[type=submit]').click();
  await tab.waitForFunction(
    () => !document.querySelector('#editor').open || !document.querySelector('#editor-error').hidden,
  );
}

const expectClosed = async (page) =>
  assert.equal(await page.locator('#editor').isVisible(), false, await page.locator('#editor-error').textContent());

for (const runtime of ['Power Pages', 'Dataverse']) {
  test(runtime + ' merges independent tab edits with a minimal patch and keeps the plain API compatible', async (t) => {
    const { page, edit, read, mutate } = await host(t, runtime === 'Dataverse');
    const second = await page.context().newPage();
    const a = await edit();
    const b = await edit(second);
    const patches = [];
    page.on('request', (request) => {
      if (request.method() === 'PATCH') patches.push(request.postDataJSON());
    });
    await submit(second, { ...b, emailaddress1: 'second@example.invalid' });
    await expectClosed(second);
    await submit(page, { ...a, fullname: 'Alex Renamed', preferences: { sizes: [1, 2], colour: 'blue' } });
    await expectClosed(page);
    const row = await read();
    assert.equal(row.emailaddress1, 'second@example.invalid');
    assert.equal(row.fullname, 'Alex Renamed');
    assert.deepEqual(patches, [{ fullname: 'Alex Renamed' }]);
    assert.equal((await mutate('PATCH', { fullname: 'API' })).status(), 200);
    assert.equal((await read()).fullname, 'API');
  });

  test(
    runtime + ' detects a competing write after Save has already sent the request and retains the draft',
    async (t) => {
      const { page, edit, read, mutate } = await host(t, runtime === 'Dataverse');
      assert.equal((await mutate('PATCH', { fullname: 'First' })).status(), 200);
      const a = await edit();
      const second = await page.context().newPage();
      const b = await edit(second);
      const draft = { ...a, fullname: 'My draft', notes: 'Keep my notes' };
      const arrived = Promise.withResolvers();
      const release = Promise.withResolvers();
      await page.route('**' + recordPath + '*', async (route) => {
        if (route.request().method() === 'PATCH') {
          arrived.resolve();
          await release.promise;
        }
        await route.continue();
      });
      const saving = submit(page, draft);
      try {
        await arrived.promise;
        await page.keyboard.press('Escape');
        assert.equal(await page.locator('#editor').isVisible(), true);
        await submit(second, { ...b, fullname: 'Competing name' });
        await expectClosed(second);
        if (runtime === 'Power Pages') assert.equal((await read()).modifiedon, a.modifiedon);
      } finally {
        release.resolve();
      }
      await saving;
      assert.equal((await read()).fullname, 'Competing name');
      assert.equal((await read()).notes, undefined);
      assert.equal(await page.locator('#editor-json').inputValue(), JSON.stringify(draft));
      assert.match(await page.locator('#editor-error').innerText(), /fullname/);
      const values = page.getByRole('textbox', { name: 'Saved values for fields you also edited' });
      assert.equal(await values.isVisible(), true);
      assert.equal(await values.evaluate((node) => node.readOnly), true);
      assert.match(await values.inputValue(), /Competing name/);
      assert.deepEqual(JSON.parse(await values.inputValue()), { fullname: 'Competing name' });
      await page.locator('#editor-json').focus();
      await page.keyboard.press('Tab');
      assert.equal(await values.evaluate((node) => document.activeElement === node), true);
      await page.keyboard.press('ControlOrMeta+a');
      assert.equal(
        await values.evaluate((node) => node.selectionEnd - node.selectionStart === node.value.length),
        true,
      );
      await page.keyboard.press('Tab');
      assert.equal(
        await page
          .getByRole('button', { name: 'Use saved values' })
          .evaluate((node) => node === document.activeElement),
        true,
      );
      await page.keyboard.press('Enter');
      await submit(page);
      await expectClosed(page);
      const row = await read();
      assert.equal(row.fullname, 'Competing name');
      assert.equal(row.notes, 'Keep my notes');
    },
  );
}

test('Back defers linked editors before and during a contested save and never opens a fallback table', async (t) => {
  const { page, mutate, read, api } = await host(t);
  await page.goto(new URL('/_sim/', api).href);
  await workspaceSettled(page);
  const link = async (id) => {
    await page.evaluate((key) => {
      location.hash = 'records?entity=contact&id=' + key;
    }, id);
    await page.locator('#editor').waitFor();
  };
  await link('blair');
  await page.locator('#editor-cancel').click();
  await link('alex');
  // The draft starts from what the editor shows: it also holds the version, and an omitted field is refused.
  const shown = JSON.parse(await page.locator('#editor-json').inputValue());
  assert.equal(shown.contactid, 'alex');
  const draft = { ...shown, fullname: 'My draft' };
  await page.locator('#editor-json').fill(JSON.stringify(draft));
  const back = async (id) => {
    await page.goBack();
    await page.locator('[data-edit="records"][data-id="' + id + '"]').waitFor();
    await page.waitForFunction(
      () =>
        document.querySelector('#editor-route')?.hidden === false ||
        document.querySelector('#editor-json').value.includes('Blair Local'),
    );
    assert.equal(await page.locator('#editor-json').inputValue(), JSON.stringify(draft));
    assert.equal(await page.locator('#editor-route').isVisible(), true);
  };
  await back('blair');
  await page.goForward();
  await page.locator('[data-edit="records"][data-id="alex"]').waitFor();
  const arrived = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route('**' + recordPath, async (route) => {
    if (route.request().method() === 'PATCH') {
      arrived.resolve();
      await release.promise;
    }
    await route.continue();
  });
  const saving = submit(page);
  try {
    await arrived.promise;
    await back('blair');
    assert.equal((await mutate('PATCH', { fullname: 'Changed Alex' })).status(), 200);
  } finally {
    release.resolve();
  }
  await saving;
  await page.locator('#record-keep-draft').click();
  await page.locator('#editor-form button[type=submit]').click();
  await page.waitForFunction(() => document.querySelector('#editor-json').value.includes('Blair Local'));
  assert.equal((await read()).fullname, 'My draft');
  await page.locator('#editor-cancel').click();
  await page.evaluate(() => {
    location.hash = 'records?entity=missing&id=alex';
  });
  await page.getByText(/Table missing is unavailable/).waitFor();
  assert.equal(await page.locator('#editor').isVisible(), false);
});

test('lookup bindings and default status changes protect the stored fields they replace', async (t) => {
  const { page, edit, read, mutate } = await host(t);
  const a = await edit();
  const changed = { ownerid: 'another', statuscode: 8 };
  assert.equal((await mutate('PATCH', changed)).status(), 200);
  const saved = await read();
  assert.ok(saved.versionnumber > a.versionnumber, `${saved.versionnumber} follows ${a.versionnumber}`);
  await submit(page, { ...a, 'ownerid@odata.bind': null, statecode: 1, notes: 'Keep' });
  assert.deepEqual(await read(), saved);
  assert.equal(saved.ownerid, changed.ownerid);
  assert.equal(saved.statuscode, changed.statuscode);
  assert.match(await page.locator('#editor-error').innerText(), /Changed elsewhere: ownerid, statuscode\./);
  const conflict = await page.locator('#record-conflict textarea').inputValue();
  assert.match(conflict, /ownerid/);
  assert.match(conflict, /statuscode/);
  await page.locator('#record-use-saved').click();
  await submit(page);
  await expectClosed(page);
  assert.deepEqual(await read(), { ...saved, notes: 'Keep', versionnumber: saved.versionnumber + 1 });
});

test('elastic records edit, compare and delete the selected partition even with identical IDs and values', async (t) => {
  const { page, edit, read, mutate, api } = await host(t, false, true);
  const a = await edit();
  assert.equal(a.partitionid, 'West');
  await submit(page, { ...a, partitionid: 'East', fullname: 'Wrong target' });
  assert.match(await page.locator('#editor-error').innerText(), /partitionid/);
  assert.equal((await mutate('PATCH', { partitionid: 'West', fullname: 'West saved' })).status(), 200);
  await submit(page, { ...a, fullname: 'West draft' });
  assert.match(await page.locator('#record-conflict textarea').inputValue(), /West saved/);
  await page.locator('#record-keep-draft').click();
  assert.equal((await mutate('PATCH', { partitionid: 'West', fullname: 'Second change' })).status(), 200);
  await submit(page);
  assert.match(await page.locator('#record-conflict textarea').inputValue(), /Second change/);
  await page.locator('#record-keep-draft').click();
  await submit(page);
  await expectClosed(page);
  assert.equal((await (await page.request.get(api + '?partitionid=West')).json()).fullname, 'West draft');
  await page.locator('tr').filter({ hasText: 'West draft' }).locator('[data-delete="records"]').click();
  await page.locator('#confirm-submit').click();
  await page.locator('#confirm').waitFor({ state: 'hidden' });
  assert.equal((await page.request.get(api + '?partitionid=West')).status(), 404);
  assert.equal((await read()).fullname, original.fullname);
  assert.equal((await (await page.request.get(api + '?partitionid=East')).json()).fullname, original.fullname);
});

test('a record link opens the matching partition beyond the first page in one bounded read', async (t) => {
  const { page, store, api, read } = await host(t, true, true);
  await store.transact(() => {
    const rows = store.state.tables.contact;
    for (let i = 0; i < 120; i++) rows.push({ ...original, partitionid: 'Area-' + i });
  });
  const requests = [];
  page.on('response', (response) => {
    if (new URL(response.url()).pathname.startsWith('/__sim/api/records/')) requests.push(response);
  });
  await page.goto(new URL('/_sim/#records?entity=contact&id=alex&partitionid=Area-119', api).href);
  await workspaceSettled(page);
  assert.equal(requests.length, 1);
  const result = await requests[0].json();
  assert.equal(result.total, 123);
  assert.ok(result.items.length <= result.pageSize);
  assert.equal(await page.locator('#editor').isVisible(), true);
  assert.equal(result.page, result.pageCount);
  const draft = JSON.parse(await page.locator('#editor-json').inputValue());
  assert.equal(draft.partitionid, 'Area-119');
  await submit(page, { ...draft, fullname: 'Updated last' });
  await expectClosed(page);
  assert.equal((await (await page.request.get(api + '?partitionid=Area-119')).json()).fullname, 'Updated last');
  assert.equal((await read()).fullname, original.fullname);
});

test('rejected baselines and deletion during conflict recovery leave no phantom record or lost draft', async (t) => {
  const { api, page, edit, mutate, read } = await host(t);
  const a = await edit();
  assert.equal((await mutate('PATCH', { fullname: 'Invalid' }, { 'X-Sim-Record-Base': 'bad' })).status(), 400);
  assert.equal((await read()).fullname, a.fullname);
  assert.equal((await mutate('PATCH', { notes: null })).status(), 200);
  await page.route('**' + recordPath, async (route) => {
    if (route.request().method() === 'GET') assert.equal((await mutate('DELETE')).status(), 204);
    await route.continue();
  });
  const draft = { ...a, notes: 'Unsaved' };
  await submit(page, draft);
  assert.match(await page.locator('#editor-error').innerText(), /no longer exists/i);
  await submit(page);
  assert.match(await page.locator('#editor-error').innerText(), /no longer exists/i);
  assert.equal(await page.locator('#editor-json').inputValue(), JSON.stringify(draft));
  assert.equal((await page.request.get(api)).status(), 404);
});

test('missing fields, changed IDs and no-op edits never claim success or issue a write', async (t) => {
  const { page, edit, read } = await host(t);
  const a = await edit();
  const writes = [];
  page.on('request', (request) => {
    if (request.method() === 'PATCH') writes.push(request.url());
  });
  for (const [draft, expected] of [
    [{ ...a, emailaddress1: undefined }, /emailaddress1.*null/],
    [{ ...a, contactid: 'other' }, /contactid/],
    [a, /No fields changed/],
  ]) {
    await submit(page, draft);
    assert.deepEqual(writes, []);
    assert.equal(await page.locator('#editor').isVisible(), true);
    assert.match(await page.locator('#editor-error').innerText(), expected);
  }
  await submit(page, { ...a, emailaddress1: null });
  await expectClosed(page);
  assert.equal((await read()).emailaddress1, null);
});
