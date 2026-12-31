// @test-kind contract: Paqvilo simulation levels (mirage/docs/simulation-levels.md): a table the runtime adds on first use is no schema change of a user, whose own schema changes stay refused
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { siblingPortal, writeSite } from './support/content-reload-site.mjs';
import {
  LOCAL_PROVIDER,
  choose,
  client,
  formBody,
  initialState,
  postBack,
  signInThrough,
  simulator,
} from './support/external-sign-in.mjs';

const LEVELS = ['dry-run', 'simulation', 'deep'];
const SESSION = 'adx_webformsession',
  IDENTITY = 'adx_externalidentity',
  REDEMPTION = 'adx_inviteredemption';
const field = (name) => ({ name, label: name });
const step = (stepId, mode, name, nextStepId) => ({
  stepId,
  nextStepId,
  entity: 'contact',
  title: stepId,
  mode,
  fields: [field(name)],
});
const invitation = {
  adx_invitationid: 'inv-single',
  adx_name: 'Casey',
  adx_invitationcode: 'WELCOME',
  adx_type: 756150000,
  adx_invitecontact: { id: 'casey', logical_name: 'contact' },
  statecode: 0,
  statuscode: 756150000,
};
// The business tables of the site with their pack DATA owner. None of the runtime's tables is declared or mapped.
const BUSINESS = { contact: 'contactid', customeraddress: 'customeraddressid', adx_invitation: 'adx_invitationid' };
const packText = (deep) => `const tables = {
  ${Object.entries(BUSINESS)
    .map(([table, idColumn]) => `${table}: { path: ['${table}'], idColumn: '${idColumn}' },`)
    .join('\n  ')}
};
export default {
  id: 'contoso',
  name: 'Contoso',
  description: 'Invented pack',
  matches: () => true,
  presets: () => ({}),
  dataFiles: [{ file: 'records.json', tables${deep ? ", newTablesPath: ['created'], schemaPath: ['schema']" : ''} }],
};`;

/** A site with a multistep form, a local identity provider and one open invitation. */
async function site(t, level, options = {}) {
  const state = initialState({
    tables: { adx_invitation: [invitation], customeraddress: [] },
    mappings: {
      adx_invitation: { entitySet: 'adx_invitations', idColumn: 'adx_invitationid', nameColumn: 'adx_name' },
    },
  });
  state.settings.permissionMode = 'permissive';
  state.simulator.componentSchemas = {
    wizard: {
      initialStepId: 'create',
      steps: [step('create', 100000000, 'fullname', 'edit'), step('edit', 100000001, 'jobtitle')],
    },
  };
  const rows = { contact: state.tables.contact, customeraddress: [], adx_invitation: [invitation] };
  const started = await simulator(
    t,
    [...LOCAL_PROVIDER, ['Authentication/Registration/OpenRegistrationEnabled', 'true']],
    state,
    {
      files: {
        'Wizard.advancedform.yml': 'adx_webformid: wizard\nadx_name: Contact wizard\n',
        'records.json': JSON.stringify({ ...rows, created: {}, schema: {} }),
      },
      fixturePack: packText(level === 'deep'),
      simulation: { level },
      // Simulation and deep simulation recover transactions from a state file of their own, and the restart reads it.
      stateFile: level !== 'dry-run',
      ...options,
    },
  );
  const { app } = started;
  const admin = async (route, method, body) => {
    const response = await fetch(`${app.adminOrigin}/_sim/api${route}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-sim-csrf': started.csrf },
      body: JSON.stringify(body ?? {}),
    });
    return { status: response.status, body: await response.json() };
  };
  return { ...started, admin, rows: (table) => app.store.tableRows(table) };
}

async function submitSteps(app, visitor) {
  const submit = async (body) => {
    const response = await visitor.request('/__sim/forms/webform/wizard/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json', __RequestVerificationToken: app.csrf },
      body: JSON.stringify({ pageUrl: '/', ...body }),
    });
    return { status: response.status, body: await response.json() };
  };
  await visitor.request('/');
  const first = await submit({ stepId: 'create', values: { fullname: 'Visitor' } });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const last = await submit({ stepId: 'edit', recordId: first.body.recordId, values: { jobtitle: 'Guest' } });
  assert.equal(last.status, 200, JSON.stringify(last.body));
}

/** Redeems the invitation for a new identity of the provider; answers the redemption activity rows. */
async function redeem({ app, csrf, idp, rows }) {
  const guest = client(app);
  const redeemPage = '/Account/Login/RedeemInvitation?ReturnUrl=%2F';
  const pending = await guest.request(
    redeemPage,
    formBody({ __RequestVerificationToken: csrf, InvitationCode: 'WELCOME' }),
  );
  assert.equal(pending.status, 302, await pending.text());
  const newUser = { given_name: 'Casey', family_name: 'Online', email: 'casey.online@example.test' };
  const answer = await choose(guest, pending.headers.get('location'), { newUser });
  const back = await postBack(guest, answer, idp.origin);
  const redeemed = await guest.request(back.headers.get('location'));
  assert.equal(redeemed.headers.get('x-sim-route'), 'external-sign-in-invitation', await redeemed.text());
  return rows(REDEMPTION).map((row) => row.regardingobjectid?.id);
}

for (const level of LEVELS)
  for (const dataverse of level === 'dry-run' ? [undefined, { enabled: false }] : [undefined])
    test(`level ${level}${dataverse ? ' without the Dataverse API' : ''}: the runtime's own tables are added on first use, a user's are refused`, async (t) => {
      const running = await site(t, level, dataverse ? { dataverse } : {});
      const { app, idp, admin, rows } = running;
      const mappings = () => app.store.state.mappings;
      assert.deepEqual(
        [SESSION, IDENTITY, REDEMPTION].filter((table) => mappings()[table]),
        [],
      );
      const visitor = client(app);
      await visitor.request('/');
      await submitSteps(app, visitor);
      assert.equal(rows(SESSION).length, 1);
      const signedIn = await signInThrough(client(app), idp, { contactId: 'alex' });
      assert.equal(signedIn.status, 302);
      assert.equal(rows(IDENTITY).length, 1);
      assert.deepEqual(await redeem(running), ['inv-single']);

      // None of it opened the schema: a new table, a new column, and a change of a table the runtime added.
      if (level !== 'deep') {
        const own = { entitySet: 'x_owns', idColumn: 'x_ownid' };
        const x_extra = { dataverseType: 'nvarchar' };
        for (const refused of [
          await admin('/mappings', 'POST', { id: 'x_own', ...own }),
          await admin('/mappings/contact', 'PATCH', { fields: { x_extra } }),
          await admin(`/mappings/${SESSION}`, 'PATCH', { fields: { x_extra } }),
        ])
          assert.deepEqual([refused.status, refused.body.error?.code], [403, 'SimulationSchemaDisabled']);
        assert.deepEqual([mappings().x_own, mappings().contact.fields?.x_extra], [undefined, undefined]);
      }
      const reset = await admin('/reset', 'POST');
      assert.equal(reset.status, 200, JSON.stringify(reset.body));
      await submitSteps(app, client(app));
      assert.equal(rows(SESSION).length, 1, 'first use again after a reset');
    });

test('a state exported after first use is imported at level dry-run, one with a table of its own is refused', async (t) => {
  const used = await site(t, 'dry-run');
  await submitSteps(used.app, client(used.app));
  assert.deepEqual(await redeem(used), ['inv-single']);
  const state = await (await fetch(`${used.app.adminOrigin}/_sim/api/state/export`)).json();
  const fresh = await site(t, 'dry-run');
  const mappings = { ...state.mappings, x_own: { entitySet: 'x_owns', idColumn: 'x_ownid' } };
  const refused = await fresh.admin('/state/import', 'POST', { ...state, mappings });
  assert.deepEqual([refused.status, refused.body.error?.code], [403, 'SimulationSchemaDisabled']);
  const imported = await fresh.admin('/state/import', 'POST', state);
  assert.equal(imported.status, 200, JSON.stringify(imported.body));
  assert.deepEqual(
    [SESSION, IDENTITY, REDEMPTION].map((table) => fresh.rows(table).length),
    [1, 1, 1],
  );
  await submitSteps(fresh.app, client(fresh.app));
  assert.equal(fresh.rows(SESSION).length, 2);
});

test('the runtime tables of level simulation stay private state and are used again after a restart', async (t) => {
  const running = await site(t, 'simulation');
  await submitSteps(running.app, client(running.app));
  assert.deepEqual(await redeem(running), ['inv-single']);
  const [file] = running.app.store.storageAdapter.dataFiles,
    folder = path.dirname(file);
  const { created, contact } = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.deepEqual(created, {});
  assert.ok(
    contact.some((row) => row.jobtitle === 'Guest'),
    'the business row is pack DATA',
  );
  await running.close();
  const again = await createSimulator({
    sourceDir: folder,
    projectRoot: folder,
    dataPacks: [{ module: path.join(folder, 'fixture-pack.mjs') }],
    stateFile: path.join(folder, 'state.json'),
    simulation: { level: 'simulation' },
    port: 0,
    watch: false,
  });
  ownedFixture(t).add(() => again.close());
  assert.deepEqual([again.store.tableRows(SESSION).length, again.store.tableRows(REDEMPTION).length], [1, 1]);
  await submitSteps(again, client(again));
  assert.equal(again.store.tableRows(SESSION).length, 2);
});

for (const level of LEVELS)
  test(`two portals of one organization start at level ${level} with the tables the second one names`, async (t) => {
    const folder = 'second';
    const files = siblingPortal(folder);
    const template = `${folder}/web-templates/main/Main.webtemplate.source.html`;
    files[template] = files[template].replace(
      '</body>',
      '{% fetchxml more %}<fetch><entity name="x_widget"><attribute name="x_widgetid"/></entity></fetch>{% endfetchxml %}[widgets {{ more.results.entities.size }}]</body>',
    );
    const { dir, start } = await writeSite(t, files);
    const app = await start('shared', {
      simulation: { level },
      additionalPortals: [{ sourceDir: path.join(dir, folder), port: 0 }],
    });
    const [second] = app.additionalPortals;
    assert.match(await (await fetch(second.url)).text(), /\[widgets 0\]/);
    assert.equal((await fetch(app.url)).status, 200);
    const { diagnostics } = await (await fetch(`${app.url}/_sim/api/diagnostics`)).json();
    const missing = diagnostics.filter(({ code }) => code === 'TABLE_METADATA_MISSING');
    assert.deepEqual(
      missing.map(({ entity }) => entity),
      ['x_widget'],
    );
  });
