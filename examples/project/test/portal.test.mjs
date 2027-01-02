// @test-kind contract+security: the example project runs end to end in Mirage (pages, forms, server logic, the cloud flow API with shell.ajaxSafePost headers) and refuses anonymous and reader writes by web role; Paqvilo design over invented data
import { ownedFixture } from 'paqvilo/mirage/testing/owned-fixture.mjs';
import { sdkMessages } from '../pack/dataverse-plugins.mjs';
import demo from '../pack/pack.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createSimulator } from 'paqvilo/mirage/server.mjs';
import { DataStore } from 'paqvilo/mirage/lib/data.mjs';
import { discoverPacks, presetLibrary } from 'paqvilo/mirage/lib/preset-registry.mjs';
import { signInHeaders } from 'paqvilo/mirage/testing/session.mjs';
const file = (name) => fileURLToPath(new URL('../' + name, import.meta.url));
test('account demo renders source metadata, enforces sign-in and supports related CRUD', async (t) => {
  const module = file('pack/pack.mjs'),
    packs = await discoverPacks({ explicit: [{ module }] });
  const store = new DataStore();
  await store.applyPreset('example-demo', { generatedPresets: presetLibrary({ packs }) });
  const component = /codecomponent name:([0-9a-f-]{36})/.exec(
    await fs.readFile(file('portal/web-pages/pcf-account/PCF-account.webpage.copy.html'), 'utf8'),
  )[1];
  const sim = await createSimulator({
    sourceDir: file('portal'),
    solutionRoots: [file('metadata'), file('code-solution'), file('solution')],
    solutionOrder: 'explicit',
    observed: {
      sdkMessages,
      codeComponents: { [component]: 'exa_ExamplePages.ExampleAccountFields' },
    },
    dataPacks: [{ module }],
    initial: store.snapshot(),
    port: 0,
    watch: false,
  });
  ownedFixture(t).add(() => sim.close());
  await sim.applyPreset('example-demo');
  const contact = 'a4300000-0000-4000-8000-000000002001',
    account = 'a4300000-0000-4000-8000-000000001001';
  const signed = signInHeaders(sim, contact);
  const read = async (route) => {
    const r = await fetch(sim.url + route, { headers: signed });
    assert.equal(r.status, 200, route + ': ' + (await r.clone().text()));
    return r;
  };
  const home = await (await fetch(sim.url)).text();
  assert.match(home, /Build it three ways/);
  assert.match(home, /Sign in to try CRUD/);
  assert.match(await (await fetch(sim.url + '/SignIn')).text(), /Alex Example 01/);
  const native = await (await read('/approach/out-of-the-box/account/?id=' + account + '&mode=edit')).text();
  assert.ok(native.includes('entity-subgrid-data'), 'native Contacts grid must be bound to its service');
  assert.ok(native.includes('Service score'));
  for (const route of ['/approach/web-api/', '/approach/pcf/', '/extended/']) await read(route);
  const write = async (set, method, body, headers = signed) =>
    fetch(sim.url + '/_api/' + set, {
      method,
      headers: { ...headers, 'Content-Type': 'application/json', __RequestVerificationToken: sim.state().csrf },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const pcf = await (await read('/approach/pcf/account/?id=' + account)).text();
  assert.match(pcf, /data-pcf-schema="exa_ExamplePages.ExampleAccountFields"/);
  const extended = await (await read('/extended/')).text();
  assert.match(extended, /388\.8/);
  const estimate = await write('serverlogics/paqvilo-estimate', 'POST', {
    units: 3,
    price: 120,
    discount: 10,
    tax: 20,
  });
  assert.equal(estimate.status, 200);
  assert.equal(JSON.parse((await estimate.json()).data).total, 388.8);
  const overview = await (await read('/_api/serverlogics/paqvilo-account-summary')).json();
  assert.equal(JSON.parse(overview.data).accountsRead, 12);
  const flow = sim.portal.cloudFlows?.[0];
  const flowPath = flow?.path ?? '/_api/cloudflow/v1.0/trigger/b4700000-0000-4000-8000-ce1f8f984154';
  const flowReply = await fetch(sim.url + flowPath, {
    method: 'POST',
    headers: {
      ...signed,
      'Content-Type': 'application/x-www-form-urlencoded',
      'X-Requested-With': 'XMLHttpRequest',
      __RequestVerificationToken: sim.state().csrf,
    },
    body: new URLSearchParams({ eventData: JSON.stringify({ Location: 'Amsterdam' }) }),
  });
  assert.equal(flowReply.status, 200);
  assert.equal((await flowReply.json()).Location, 'Amsterdam');
  assert.equal((await write('accounts', 'POST', { name: 'Anonymous attempt' }, {})).status, 403);
  const reader = signInHeaders(sim, 'a4300000-0000-4000-8000-000000002002');
  const readerPage = await (await fetch(sim.url + '/approach/web-api/', { headers: reader })).text();
  assert.match(readerPage, /data-demo-can-write="false"/);
  assert.match(readerPage, /Readers can view accounts/);
  assert.equal((await fetch(sim.url + '/_api/accounts', { headers: reader })).status, 200);
  assert.equal((await write('accounts(' + account + ')', 'PATCH', { name: 'Reader attempt' }, reader)).status, 403);
  assert.equal(
    (
      await write(
        'contacts',
        'POST',
        { lastname: 'Reader attempt', 'parentcustomerid_account@odata.bind': '/accounts(' + account + ')' },
        reader,
      )
    ).status,
    403,
  );
  const readerNotesResponse = await fetch(sim.url + '/_api/annotations?$select=annotationid', { headers: reader });
  assert.equal(readerNotesResponse.status, 200);
  const readerNotes = await readerNotesResponse.json();
  assert.equal(readerNotes.value.length, 2);
  const orphan = await write('contacts', 'POST', { firstname: 'Unlinked', lastname: 'Acceptance' });
  assert.equal(orphan.status, 204);
  const orphanId = orphan.headers.get('entityid');
  const hiddenResponse = await fetch(
    sim.url + '/_api/contacts?$select=contactid&$filter=' + encodeURIComponent('contactid eq ' + orphanId),
    { headers: reader },
  );
  assert.equal(hiddenResponse.status, 200);
  const hidden = await hiddenResponse.json();
  assert.equal(hidden.value.length, 0, 'parent-scoped reader grants must exclude an unlinked contact');
  assert.equal((await write('contacts(' + orphanId + ')', 'DELETE')).status, 204);
  const rows = await (await read('/_api/accounts?$select=accountid,name,statecode')).json();
  assert.equal(rows.value.length, 12);
  assert.equal(rows.value.filter((r) => r.statecode === 1).length, 2);
  const created = await write('accounts', 'POST', {
    name: 'Acceptance account',
    numberofemployees: 27,
    creditlimit: 900.5,
    pqvd_decimal: 81.25,
    pqvd_float: 12.345,
    industrycode: 33,
    donotemail: true,
    pqvd_dateonly: '2026-11-15T00:00:00Z',
    pqvd_datetime: '2026-12-16T10:30:00Z',
    'transactioncurrencyid@odata.bind': '/transactioncurrencies(a4300000-0000-4000-8000-000000000001)',
  });
  assert.equal(created.status, 204, await created.text());
  const id = created.headers.get('entityid');
  assert.match(id, /^[0-9a-f-]{36}$/);
  const related = await write('contacts', 'POST', {
    firstname: 'Sam',
    lastname: 'Acceptance',
    jobtitle: 'Director',
    'parentcustomerid_account@odata.bind': '/accounts(' + id + ')',
  });
  assert.equal(related.status, 204, await related.text());
  const relatedId = related.headers.get('entityid');
  const found = await (
    await read(
      '/_api/contacts?$select=contactid,fullname&$filter=' + encodeURIComponent('_parentcustomerid_value eq ' + id),
    )
  ).json();
  assert.equal(found.value.length, 1);
  assert.equal(found.value[0].fullname, 'Sam Acceptance');
  assert.equal(
    (await write('accounts(' + id + ')', 'PATCH', { statecode: 1, statuscode: 2, address1_city: 'York' })).status,
    204,
  );
  const saved = await (await read('/_api/accounts(' + id + ')')).json();
  assert.equal(saved.statecode, 1);
  assert.equal(saved.address1_city, 'York');
  assert.equal(saved.pqvd_decimal, 81.25);
  assert.equal(saved._transactioncurrencyid_value, 'a4300000-0000-4000-8000-000000000001');
  const note = await write('annotations', 'POST', {
    subject: 'Acceptance attachment',
    notetext: '*WEB*Local note',
    filename: 'acceptance.txt',
    isdocument: true,
    mimetype: 'text/plain',
    documentbody: Buffer.from('Local attachment').toString('base64'),
    'objectid_account@odata.bind': '/accounts(' + id + ')',
  });
  assert.equal(note.status, 204, await note.text());
  const noteId = note.headers.get('entityid');
  const attachment = await (await read('/_api/annotations(' + noteId + ')?$select=documentbody')).json();
  assert.equal(Buffer.from(attachment.documentbody, 'base64').toString(), 'Local attachment');
  for (const set of ['annotations(' + noteId + ')', 'contacts(' + relatedId + ')', 'accounts(' + id + ')'])
    assert.equal((await write(set, 'DELETE')).status, 204);
  assert.equal((await fetch(sim.url + '/_api/accounts(' + id + ')', { headers: signed })).status, 404);
  await sim.applyPreset('example-empty');
  assert.equal((await (await read('/_api/accounts')).json()).value.length, 0);
  await sim.applyPreset('example-demo');
  assert.equal((await (await read('/_api/accounts')).json()).value.length, 12);
});

test('office scenes edit new accounts as the editors of the selected preset', async (t) => {
  // Hold the second write until every editor has created a row, then advance all the waits together.
  const waits = [];
  let resume;
  const scenes = Object.fromEntries(
    Object.entries(demo.scenes).map(([id, scene]) => [
      id,
      {
        ...scene,
        run: (context) =>
          scene.run({
            ...context,
            wait(ms) {
              waits.push(ms);
              return resume.promise;
            },
          }),
      },
    ]),
  );
  const sim = await createSimulator({
    sourceDir: file('portal'),
    solutionRoots: [file('metadata'), file('code-solution'), file('solution')],
    solutionOrder: 'explicit',
    observed: { sdkMessages },
    packs: [{ ...demo, scenes }],
    preset: 'example-demo',
    port: 0,
    watch: false,
  });
  ownedFixture(t).add(() => sim.close());
  const { contact, account } = JSON.parse(await fs.readFile(file('pack/fixtures.json'), 'utf8'));
  const accounts = sim.url + '/_api/accounts';
  const reader = signInHeaders(sim, contact[1].contactid);
  const rows = async () => {
    const result = await fetch(accounts + '?$select=accountid,name,telephone1', { headers: reader });
    assert.equal(result.status, 200);
    return (await result.json()).value;
  };
  const denied = async (person) => {
    const response = await fetch(accounts, {
      method: 'POST',
      headers: {
        ...signInHeaders(sim, person.contactid),
        'Content-Type': 'application/json',
        __RequestVerificationToken: sim.csrf,
      },
      body: JSON.stringify({ name: 'Reader attempt' }),
    });
    assert.equal(response.status, 403);
  };
  async function run(id, editors, interval) {
    waits.length = 0;
    resume = Promise.withResolvers();
    const current = () => sim.scenes.list().scenes.find((entry) => entry.id === id).run;
    sim.scenes.start(id);
    await t.waitFor(() => assert.ok(waits.length === editors.length || current().status !== 'running'), {
      timeout: 30_000,
    });
    assert.deepEqual(
      waits.sort((a, b) => a - b),
      editors.map((_, i) => (i + 1) * interval),
    );
    assert.equal(current().completed, editors.length);
    const drafts = (await rows()).filter((item) => item.name.startsWith('Office of '));
    assert.equal(drafts.length, editors.length);
    assert.ok(drafts.every((item) => !item.telephone1));
    resume.resolve();
    await t.waitFor(() => assert.notEqual(current().status, 'running'), { timeout: 30_000 });
    const { status, completed, total } = current();
    assert.deepEqual([status, completed, total], ['completed', editors.length * 2, editors.length * 2]);
    const saved = await rows();
    assert.equal(saved.length, account.length + editors.length);
    const added = saved.filter((item) => item.name.startsWith('Office of '));
    assert.equal(new Set(added.map((item) => item.accountid)).size, editors.length);
    for (const editor of editors) {
      const edited = added.find((item) => item.name === 'Office of ' + editor.fullname);
      assert.equal(edited?.telephone1, editor.telephone1);
    }
  }
  await denied(contact[2]);
  await run('solo', [contact[0]], 2_000);
  await sim.applyPreset('example-team');
  await denied(contact[1]);
  await run('busy-office', contact.slice(2, 12), 4_000);
  await sim.applyPreset('example-demo');
  await denied(contact[2]);
  assert.equal((await rows()).length, account.length);
});
