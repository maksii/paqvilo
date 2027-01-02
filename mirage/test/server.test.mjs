// @test-kind contract: Paqvilo local configuration, administration, storage or runtime behavior
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { createSimulator } from '../server.mjs';
import {
  makeTemporaryDirectory,
  assertTemporaryDirectory,
  ownedFixture,
  removeFixtureDirectory,
} from '../testing/owned-fixture.mjs';
import { SCENARIO_HANG_GUARD_MS } from '../../test/helpers/bounded-command.mjs';
import { operationBudget } from '../../test/helpers/operation-budget.mjs';
import { readStateFile } from '../lib/state-storage.mjs';

test('embedded simulator rejects empty and malformed ports before reading sources', async () => {
  for (const port of ['', ' ', null, true, -1, '0x10', '1.5', 65536]) {
    await assert.rejects(
      createSimulator({ sourceDir: path.join(os.tmpdir(), 'invented-absent-source'), port, watch: false }),
      /port must be an integer from 0 to 65535/,
    );
  }
});

test('startup validates and applies one owned preset body without generating a second private candidate', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mirage-owned-preset-'));
  ownedFixture(t).remove(() => removeFixtureDirectory(root));
  await fs.writeFile(path.join(root, 'website.yml'), 'adx_websiteid: invented\nadx_name: Invented ownership');
  let calls = 0;
  const pack = {
    id: 'invented-owned',
    name: 'Invented owned',
    description: 'Invented',
    matches: () => true,
    presets: () => ({
      invented: {
        name: 'Invented factory',
        configurationPreset: 'source-defaults',
        createOwned() {
          calls++;
          return {
            tables: { x_item: [{ x_itemid: 'one', name: 'Invented ' + calls }] },
            mappings: { x_item: { idColumn: 'x_itemid', nameColumn: 'name' } },
          };
        },
      },
    }),
  };
  const sim = await createSimulator({
    sourceDir: root,
    stateFile: null,
    watch: false,
    packs: [pack],
    preset: 'invented',
    presetConfiguration: 'apply',
  });
  ownedFixture(t).add(() => sim.close());
  assert.equal(calls, 1);
  assert.equal(sim.store.state.tables.x_item[0].name, 'Invented 1');
  await sim.applyPreset('invented');
  assert.equal(calls, 2);
  assert.equal(sim.store.state.tables.x_item[0].name, 'Invented 2');
});

test('startup ownership keeps caller initial records and simulator settings detached', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mirage-owned-initial-'));
  ownedFixture(t).remove(() => removeFixtureDirectory(root));
  await fs.writeFile(path.join(root, 'website.yml'), 'adx_websiteid: invented\nadx_name: Invented ownership');
  const initial = {
    tables: { item: [{ itemid: 'one', nested: { value: 1 } }] },
    mappings: { item: { idColumn: 'itemid', fields: { nested: { type: 'object' } } } },
    simulator: { externalAssets: false },
  };
  const sim = await createSimulator({ sourceDir: root, stateFile: null, initial, watch: false });
  ownedFixture(t).add(() => sim.close());
  initial.tables.item[0].nested.value = 2;
  initial.simulator.externalAssets = true;
  assert.equal(sim.store.state.tables.item[0].nested.value, 1);
  assert.equal(sim.store.state.simulator.externalAssets, false);
  sim.store.state.tables.item[0].nested.value = 3;
  assert.equal(initial.tables.item[0].nested.value, 2);
  const reset = await fetch(new URL('/_sim/api/reset', sim.url), {
    method: 'POST',
    headers: { 'x-sim-csrf': sim.csrf },
  });
  assert.equal(reset.status, 200);
  await reset.arrayBuffer();
  // Reset still uses the caller's configured baseline, including later edits.
  assert.equal(sim.store.state.tables.item[0].nested.value, 2);
  assert.equal(sim.store.state.simulator.externalAssets, true);
  sim.store.state.tables.item[0].nested.value = 4;
  assert.equal(initial.tables.item[0].nested.value, 2);
});

async function setup(t, { liveBridge, onShutdown, allowLiveWrites = false, profileWrite = false } = {}) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-mirage-server-'));
  const files = {
    'website.yml': 'adx_name: Integration\nadx_websiteid: site',
    'sitesetting.yml':
      ['contact', 'account']
        .map(
          (entity) =>
            `- adx_name: Webapi/${entity}/enabled\n  adx_value: true\n- adx_name: Webapi/${entity}/fields\n  adx_value: '*'`,
        )
        .join('\n') +
      '\n- adx_sitesettingid: 10000000-0000-4000-8000-000000000001\n  adx_name: Inventory/Heading\n  adx_value: Original',
    'web-pages/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_pagetemplateid: main',
    'page-templates/Main.pagetemplate.yml':
      'adx_pagetemplateid: main\nadx_webtemplateid: main\nadx_usewebsiteheaderandfooter: false',
    'web-templates/Main.webtemplate.yml': 'adx_webtemplateid: main\nadx_name: Main',
    'web-templates/Main.webtemplate.source.html': `<!doctype html><html><head><title>Integration</title></head><body>{% fetchxml rows %}<fetch><entity name="contact"><attribute name="fullname"/></entity></fetch>{% endfetchxml %}<h1>{{rows.results.entities[0].fullname}}</h1></body></html>`,
  };
  for (const [name, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), body);
  }
  const initial = {
    version: 1,
    mappings: { contact: { entitySet: 'contacts', idColumn: 'contactid' } },
    tables: { contact: [{ contactid: 'one', fullname: 'Visible member' }] },
    permissions: [
      {
        id: 'read',
        entity: 'contact',
        roles: ['Reader'],
        operations: ['read'],
        scope: 'global',
      },
      ...(profileWrite
        ? [{ id: 'profile-write', entity: 'contact', roles: ['Reader'], operations: ['update'], scope: 'self' }]
        : []),
    ],
    plugins: [],
    presets: {},
    settings: { permissionMode: 'enforce' },
    simulator: {
      mode: 'local',
      pageMode: 'local',
      // Requests use the configured persona; session mechanics aren't under test here.
      identityScope: 'configured',
      identity: { id: profileWrite ? 'one' : 'person', roles: ['Reader'] },
      live: {},
      endpoints: [],
    },
  };
  const app = await createSimulator({
    sourceDir: dir,
    stateFile: path.join(dir, 'state.json'),
    port: 0,
    watch: false,
    initial,
    liveBridge,
    // Live writes need the runtime permission (cli --allow-live-writes).
    allowLiveWrites,
    onShutdown,
    // The fixture's Webapi/<table>/fields use the wildcard, which hosted sites reject
    // unless exempt.
    observed: { webApiWildcard: 'exempt', evidence: 'synthetic fixture with wildcard field lists' },
  });
  ownedFixture(t).add(async () => {
    await app.close();
    const resolved = await assertTemporaryDirectory(dir);
    await fs.rm(resolved, { recursive: true, force: true });
  });
  const state = await (await fetch(`${app.url}/__sim/api/state?summary=1`)).json();
  const call = (route, method = 'GET', body, headers = {}) =>
    fetch(app.url + route, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-sim-csrf': state.csrf,
        __RequestVerificationToken: state.csrf,
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return { app, call, dir, state };
}
test('status polling reuses unchanged local storage capabilities while public state remains detached', async (t) => {
  const { app, call } = await setup(t);
  const fromEntries = Object.fromEntries;
  let maps = 0;
  try {
    Object.fromEntries = (...args) => {
      const result = fromEntries(...args);
      if (
        result.contact?.create === true &&
        result.contact?.delete === true &&
        Object.keys(result.contact).length === 3
      )
        maps++;
      return result;
    };
    for (let i = 0; i < 5; i++)
      assert.equal((await (await call('/_sim/api/status')).json()).recordCapabilities.contact.create, true);
    assert.equal(maps, 1, 'Unchanged HTTP polls do not allocate another map and rights object per table.');
    app.store.state.mappings.invented_extra = { idColumn: 'id' };
    app.store.state.tables.invented_extra = [];
    assert.equal((await (await call('/_sim/api/status')).json()).recordCapabilities.invented_extra.create, true);
    assert.equal(maps, 2);
    delete app.store.state.mappings.invented_extra;
    delete app.store.state.tables.invented_extra;
    assert.equal((await (await call('/_sim/api/status')).json()).recordCapabilities.invented_extra, undefined);
    assert.equal(maps, 3);
  } finally {
    Object.fromEntries = fromEntries;
  }
  const first = app.state({ summary: true });
  first.recordCapabilities.contact.create = false;
  first.status.recordCapabilities.contact.update = false;
  assert.equal(first.status.recordCapabilities.contact.create, true);
  assert.equal(first.recordCapabilities.contact.update, true);
  const next = app.state({ summary: true });
  assert.equal(next.recordCapabilities.contact.create, true);
  assert.equal(next.status.recordCapabilities.contact.update, true);
  assert.equal((await (await call('/_sim/api/status')).json()).recordCapabilities.contact.create, true);
});

test('editing a state report leaves runtime settings, observations and preset status unchanged', async (t) => {
  const { app } = await setup(t);
  app.store.state.simulator.activeExperiment = { id: 'invented' };
  for (const summary of [true, false]) {
    const view = app.state({ summary });
    const original = view.config.observed.evidence;
    view.config.observed.evidence = 'local edit';
    view.status.bootstrap.observed.evidence = 'another edit';
    view.runtime.kind = 'model-driven';
    view.status.solutionRoots.push('local edit');
    view.status.bootstrap.solutionRoots.push('another edit');
    const next = app.state({ summary });
    assert.equal(next.runtime.kind, 'power-pages');
    assert.deepEqual(next.status.solutionRoots, []);
    assert.deepEqual(next.status.bootstrap.solutionRoots, []);
    assert.equal(next.config.observed.evidence, original);
    assert.equal(next.status.bootstrap.observed.evidence, original);
    view.config.activeExperiment.id = 'local edit';
    assert.equal(view.status.activeConfigurationPreset.id, 'invented');
    assert.equal(app.store.state.simulator.activeExperiment.id, 'invented');
  }
});

test('state reports detach diagnostics containing raw JSON numbers', async (t) => {
  const { app, call } = await setup(t);
  app.store.onFinding({
    code: 'INVENTED_RAW',
    message: 'Invented amount',
    details: { amount: JSON.rawJSON('5'), large: JSON.rawJSON('9007199254740993'), fixed: JSON.rawJSON('1.0000') },
  });
  const details = (state) => state.diagnostics.find((entry) => entry.code === 'INVENTED_RAW').details;
  for (const summary of [true, false]) {
    const copy = details(app.state({ summary }));
    assert.equal(JSON.stringify(copy.amount), '5');
    assert.equal(JSON.stringify(copy.large), '9007199254740993');
    assert.equal(JSON.stringify(copy.fixed), '1.0000');
    copy.amount = 9;
  }
  assert.equal(details(await (await call('/_sim/api/state?summary=1')).json()).amount, 5);
});

test('status lists saved preset descriptors without cloning or reading their record bodies', async (t) => {
  const { app, call } = await setup(t);
  const preset = {
    name: 'Invented saved data',
    userConfigured: true,
    configurationPreset: { id: 'invented', settings: { enabled: true } },
  };
  Object.defineProperty(preset, 'tables', {
    enumerable: true,
    get() {
      throw Error('Record body read during status');
    },
  });
  app.store.state.presets.invented = preset;
  const response = await call('/_sim/api/status');
  assert.equal(response.status, 200);
  const descriptor = (await response.json()).presets.find((item) => item.id === 'invented');
  assert.equal(descriptor.name, preset.name);
  assert.deepEqual(descriptor.configurationPreset, preset.configurationPreset);
  descriptor.configurationPreset.settings.enabled = false;
  assert.equal(preset.configurationPreset.settings.enabled, true);
  delete app.store.state.presets.invented;
});

test('configuration lists match full state without reading saved data bodies', async (t) => {
  const { app, call } = await setup(t);
  let listed = false;
  app.store.state.presets.large = {
    name: 'Large data',
    get tables() {
      if (listed) throw Error('Unexpected saved data read');
      return {};
    },
  };
  try {
    const expected = JSON.parse(JSON.stringify(app.state().config));
    listed = true;
    for (const kind of ['plugins', 'mappings', 'permissions', 'endpoints', 'presets']) {
      const response = await call(`/_sim/api/${kind}`);
      assert.equal(response.status, 200, kind);
      const items = await response.json();
      assert.ok(Array.isArray(items), kind);
      assert.deepEqual(items, expected[kind], kind);
      if (kind === 'presets') assert.equal(items.find((item) => item.id === 'large').name, 'Large data');
    }
  } finally {
    delete app.store.state.presets.large;
  }
});

// @test-kind contract+security: a rejected membership edit checks all assignments and the selected persona before compiling grants.
test('membership validation checks inactive contacts and unresolved roles without reading table permissions', async (t) => {
  const { app, call } = await setup(t);
  const { tables } = app.store.state;
  tables.contact.push({ contactid: 'inactive', statecode: 1 });
  let reads = 0;
  app.portal.records.push(
    { kind: 'webrole', id: 'reader', name: 'Reader' },
    {
      kind: 'tablepermission',
      id: 'unrelated',
      get adx_entitylogicalname() {
        reads++;
        return 'contact';
      },
    },
  );
  const patch = (body) => call('/_sim/api/config', 'PATCH', body);
  const identity = (contactId) => ({ contactId, roleSource: 'memberships', roles: [] });
  for (const body of [
    { contactRoles: [{ contactId: 'one', roleId: 'missing' }] },
    { contactRoles: [{ contactId: 'inactive', roleId: 'reader' }], identity: identity('one') },
    { identity: identity('inactive') },
    { identity: identity('missing') },
  ]) {
    const response = await patch(body);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, 'PersonaConfigurationInvalid');
  }
  assert.equal(reads, 0);
  assert.equal(app.store.state.simulator.identity.id, 'person');
  assert.equal(app.store.state.simulator.contactRoles, undefined);
  tables.contact[0].parentcustomerid = { id: 'parent', logical_name: 'account' };
  tables.adx_webrole_account = [{ accountid: 'parent', adx_webroleid: 'reader' }];
  const accepted = await patch({ identity: identity('one'), contactRoles: [] });
  assert.equal(accepted.status, 200, 'an unapplied account role is a warning only');
  await accepted.arrayBuffer();
});

test('a stored role intersection remains authoritative in the summary after its final membership is removed', async (t) => {
  const { app } = await setup(t);
  const { simulator, tables } = app.store.state;
  simulator.contactRoles = [{ contactId: 'one', roleId: 'no-longer-assigned' }];
  tables.adx_webrole_contact = [];
  const diagnostics = (summary) =>
    app.state({ summary }).status.permissionModel.diagnostics.filter((item) => item.code.startsWith('PERSONA_'));
  assert.deepEqual(diagnostics(true), diagnostics(false));
  assert.deepEqual(diagnostics(true), []);
  tables.adx_webrole_contact.push({ contactid: 'one', adx_webroleid: 'unknown-stored-role' });
  assert.deepEqual(diagnostics(true), diagnostics(false));
  assert.equal(diagnostics(true)[0].roleId, 'unknown-stored-role');
});

test('full and summary state report a parent account role without granting it to the contact', async (t) => {
  const { app, call } = await setup(t);
  app.portal.records.push(
    { kind: 'webrole', id: 'reader', name: 'Reader' },
    { kind: 'webrole', id: 'partner', name: 'Partner' },
  );
  const { simulator, tables } = app.store.state;
  simulator.identity = { contactId: 'one', roleSource: 'memberships' };
  tables.contact[0].parentcustomerid = { id: 'parent', logical_name: 'account' };
  tables.adx_webrole_contact = [{ contactid: 'one', adx_webroleid: 'reader' }];
  tables.adx_webrole_account = [{ accountid: 'parent', adx_webroleid: 'reader' }];
  tables.powerpagecomponent_mspp_webrole_account = [{ accountid: 'parent', powerpagecomponentid: 'partner' }];
  for (const query of ['', '?summary=1']) {
    const response = await call('/_sim/api/state' + query);
    assert.equal(response.status, 200);
    const { effectiveIdentity } = (await response.json()).status;
    assert.deepEqual(effectiveIdentity.roles, ['Reader']);
    const warning = effectiveIdentity.diagnostics.find((entry) => entry.code === 'PERSONA_ACCOUNT_ROLES_NOT_APPLIED');
    assert.deepEqual(warning?.roles, ['Partner']);
  }
});

test('summary and persona requests skip unrelated mappings and saved preset bodies', async (t) => {
  const { app, call } = await setup(t);
  app.store.state.presets.large = {
    name: 'Only the name',
    get tables() {
      throw Error('Read saved records');
    },
  };
  app.store.state.mappings.unrelated = {
    idColumn: 'unrelatedid',
    get fields() {
      throw Error('Read unrelated column metadata');
    },
  };
  try {
    const report = await call('/_sim/api/personas');
    assert.equal(report.status, 200);
    assert.equal((await report.json()).presets.find((item) => item.id === 'large').name, 'Only the name');
    const state = app.state({ summary: true });
    assert.equal(state.listed.mappings.count, Object.keys(app.store.state.mappings).length);
    assert.equal(state.status.permissionModel.personas.length, app.store.state.tables.contact.length);
  } finally {
    delete app.store.state.presets.large;
    delete app.store.state.mappings.unrelated;
  }
});

test('reading local pages, records and session identity leaves unrelated scenarios untouched', async (t) => {
  const { app, call } = await setup(t);
  let reads = 0;
  app.store.state.simulator.scenarios = [
    {
      get name() {
        reads++;
        return 'Unused';
      },
    },
  ];
  for (const route of ['/', '/_api/contacts?$select=fullname', '/_sim/api/session']) {
    const response = await call(route);
    assert.equal(response.status, 200);
    await response.text();
    assert.equal(reads, 0, route);
  }
});

test('one status poll shares its detached simulator snapshot across configuration projections', async (t) => {
  const { app, call } = await setup(t);
  const snapshot = app.store.snapshot;
  let simulatorCopies = 0;
  app.store.snapshot = function (options) {
    if (options?.sections?.includes('simulator')) simulatorCopies++;
    return snapshot.call(this, options);
  };
  const first = await (await call('/_sim/api/status')).json();
  assert.equal(
    simulatorCopies,
    1,
    'Synchronous classification and skipped portal authentication do not clone the simulator.',
  );
  app.store.state.simulator.activeExperiment = 'invented-change';
  const second = await (await call('/_sim/api/status')).json();
  assert.equal(simulatorCopies, 2);
  assert.equal(second.activeConfigurationPreset, 'invented-change');
  assert.notEqual(first.activeConfigurationPreset, second.activeConfigurationPreset);
});

// Each route starts its own simulator and reloads it up to three times, and each phase's elapsed time is reported so a
// slow host shows where the time went. Hang guard only: each route's subtest carries the scenario guard, as a subtest
// without its own timeout gets the lane's, and the test the budget of its three routes.
// @test-kind contract+unproven: server behavior is local; portal and service behaviour have no native capture.
test(
  'HTTP: a source refresh during rendering retains the revision of the rendered source',
  { timeout: operationBudget(3, SCENARIO_HANG_GUARD_MS) },
  async (t) => {
    // @test-kind contract+unproven: server behavior is local; portal and service behaviour have no native capture.
    for (const route of ['/', '/SignIn/', '/_portal/modal-form-template-path/site?entityformid=modal-edit&id=one'])
      await t.test(route, { timeout: SCENARIO_HANG_GUARD_MS }, async (t) => {
        const started = Date.now();
        const phase = (name) => t.diagnostic(`${name}: ${Date.now() - started} ms`);
        const { app, call, dir } = await setup(t);
        let sourceFile = path.join(dir, 'web-templates/Main.webtemplate.source.html');
        if (route.startsWith('/_portal/')) {
          await fs.mkdir(path.join(dir, 'basic-forms'), { recursive: true });
          await fs.writeFile(
            path.join(dir, 'basic-forms/Modal.basicform.yml'),
            'adx_entityformid: modal-edit\nadx_name: Modal edit\nadx_entityname: contact\nadx_mode: 100000001',
          );
          await fs.writeFile(
            path.join(dir, 'basic-forms/Modal.basicform.custom_javascript.js'),
            'window.inventedModalSource = "{% include \'ModalMarker\' %}";',
          );
          await fs.writeFile(
            path.join(dir, 'web-templates/ModalMarker.webtemplate.yml'),
            'adx_webtemplateid: modal-marker\nadx_name: ModalMarker',
          );
          sourceFile = path.join(dir, 'web-templates/ModalMarker.webtemplate.source.html');
          await fs.writeFile(sourceFile, 'Original modal source');
          const configured = await call('/__sim/api/config', 'PATCH', {
            componentSchemas: { 'Modal edit': { entity: 'contact', mode: 100000001, fields: [{ name: 'fullname' }] } },
          });
          assert.equal(configured.status, 200);
          await app.reload();
        } else if (route === '/SignIn/') {
          await fs.appendFile(path.join(dir, 'website.yml'), '\nadx_headerwebtemplateid: header');
          await fs.writeFile(
            path.join(dir, 'web-templates/Header.webtemplate.yml'),
            'adx_webtemplateid: header\nadx_name: Header',
          );
          sourceFile = path.join(dir, 'web-templates/Header.webtemplate.source.html');
          await fs.writeFile(
            sourceFile,
            '{% fetchxml rows %}<fetch><entity name="contact"><attribute name="fullname"/></entity></fetch>{% endfetchxml %}<h1>{{rows.results.entities[0].fullname}}</h1>',
          );
          await app.reload();
        }
        phase('prepared');
        const baselineResponse = await fetch(app.url + route);
        const baseline = await baselineResponse.text();
        phase('baseline rendered');
        const revisionOf = (html) => Number(/simulation\.revision=(\d+)/.exec(html)?.[1]);
        const initialRevision = revisionOf(baseline);
        assert.ok(Number.isSafeInteger(initialRevision));
        let entered, release;
        const arrived = new Promise((resolve) => {
          entered = resolve;
        });
        const gate = new Promise((resolve) => {
          release = resolve;
        });
        t.signal.addEventListener('abort', release, { once: true });
        const read = app.store.readOperation.bind(app.store);
        let formRecordRead = false;
        if (route.startsWith('/_portal/')) {
          const get = app.store.get.bind(app.store);
          app.store.get = (...args) => {
            if (args[0] === 'contact' && args[1] === 'one') formRecordRead = true;
            return get(...args);
          };
        }
        let held = false;
        app.store.readOperation = async (...args) => {
          const value = await read(...args);
          if (!held && (!route.startsWith('/_portal/') || formRecordRead)) {
            held = true;
            entered();
            await gate;
          }
          return value;
        };
        const pending = fetch(app.url + route);
        try {
          await Promise.race([
            arrived,
            pending.then(() => assert.fail('The render did not reach its controlled read.')),
          ]);
          await fs.writeFile(
            sourceFile,
            route.startsWith('/_portal/')
              ? 'Changed source'
              : '<!doctype html><html><body><h1>Changed source</h1></body></html>',
          );
          if (route === '/')
            await fs.appendFile(
              path.join(dir, 'sitesetting.yml'),
              '\n- adx_name: HTTP/Referrer-Policy\n  adx_value: no-referrer',
            );
          phase('render held');
          await app.reload();
          phase('reloaded while held');
        } finally {
          release();
        }
        const staleResponse = await pending;
        const stale = await staleResponse.text();
        if (route === '/')
          assert.equal(staleResponse.headers.get('referrer-policy'), baselineResponse.headers.get('referrer-policy'));
        if (!route.startsWith('/_portal/'))
          assert.ok(/Visible(?:&#32;| )member/.test(stale), 'The original page read remains in the response.');
        assert.ok(!stale.includes('Changed source'), 'Nested Liquid must use the selected source renderer.');
        if (route.startsWith('/_portal/')) assert.ok(stale.includes('Original modal source'));
        assert.equal(revisionOf(stale), initialRevision, 'ready reconciliation must see the old source revision');
        phase('held render completed');
        const currentResponse = await fetch(app.url + route);
        const current = await currentResponse.text();
        if (route === '/') assert.equal(currentResponse.headers.get('referrer-policy'), 'no-referrer');
        assert.match(current, /Changed source/);
        assert.equal(revisionOf(current), initialRevision + 1);
      });
  },
);

// @test-kind contract: an admitted render that uses source-dependent form bindings retries on a source publication.
test(
  'HTTP: a source refresh during an entity form render answers the visitor from the refreshed source',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const { app, call, dir } = await setup(t);
    const sourceFile = path.join(dir, 'web-templates/Main.webtemplate.source.html');
    await fs.mkdir(path.join(dir, 'basic-forms'), { recursive: true });
    await fs.writeFile(
      path.join(dir, 'basic-forms/Reader.basicform.yml'),
      'adx_entityformid: reader-form\nadx_name: Reader form\nadx_entityname: contact\nadx_mode: 100000001',
    );
    await fs.writeFile(sourceFile, `<!doctype html><html><body>{% entityform name: 'Reader form' %}</body></html>`);
    const configured = await call('/__sim/api/config', 'PATCH', {
      componentSchemas: { 'Reader form': { entity: 'contact', mode: 100000001, fields: [{ name: 'fullname' }] } },
    });
    assert.equal(configured.status, 200);
    await app.reload();
    const url = `${app.url}/?id=one`;
    const initial = await fetch(url);
    assert.equal(initial.status, 200);
    assert.equal((await initial.text()).includes('Visible member'), true);

    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    t.signal.addEventListener('abort', release.resolve, { once: true });
    const read = app.store.readOperation.bind(app.store);
    let held = false;
    t.mock.method(app.store, 'readOperation', async (...args) => {
      const value = await read(...args);
      if (!held) {
        held = true;
        entered.resolve();
        await release.promise;
      }
      return value;
    });
    const pending = fetch(url);
    try {
      await Promise.race([
        entered.promise,
        pending.then(() => assert.fail('The form did not reach its controlled read.')),
      ]);
      await fs.writeFile(sourceFile, '<!doctype html><html><body>Replacement source</body></html>');
      await app.reload();
    } finally {
      release.resolve();
    }
    const raced = await pending;
    assert.equal(raced.status, 200);
    assert.match(await raced.text(), /Replacement source/);
    const current = await fetch(url);
    assert.equal(current.status, 200);
    assert.match(await current.text(), /Replacement source/);
  },
);
test('HTTP: an admitted Liquid read survives a profile write and detects a real management source publication', async (t) => {
  const { app, call, dir } = await setup(t, { profileWrite: true });
  await fs.writeFile(
    path.join(dir, 'web-templates/Main.webtemplate.source.html'),
    `<!doctype html><html><body><h1>{{settings['Inventory/Heading']}}</h1>{% fetchxml rows %}<fetch><entity name="contact"><attribute name="fullname"/></entity></fetch>{% endfetchxml %}<output>{{rows.results.entities.size}}</output></body></html>`,
  );
  await app.reload();
  const page = () => fetch(app.url);
  const baseline = await page();
  assert.equal(baseline.status, 200);
  assert.match(await baseline.text(), /<h1>Original<\/h1><output>1<\/output>/);
  const read = app.store.readOperation.bind(app.store);
  async function overlap(change) {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    t.signal.addEventListener('abort', release.resolve, { once: true });
    let gate = true;
    const mock = t.mock.method(app.store, 'readOperation', async (fn) => {
      if (gate) {
        gate = false;
        entered.resolve();
        await release.promise;
      }
      return read(fn);
    });
    const pending = page();
    try {
      await Promise.race([entered.promise, pending.then(() => assert.fail('Liquid did not reach its read.'))]);
      await change();
    } finally {
      release.resolve();
      mock.mock.restore();
      t.signal.removeEventListener('abort', release.resolve);
    }
    return pending;
  }

  const ordinary = await overlap(async () => {
    const response = await call('/_api/contacts(one)', 'PATCH', { fullname: 'Updated profile' });
    assert.equal(response.status, 204, await response.text());
  });
  assert.equal(ordinary.status, 200);
  assert.match(await ordinary.text(), /<h1>Original<\/h1><output>1<\/output>/);
  assert.equal(app.store.state.tables.contact[0].fullname, 'Updated profile');

  const stale = await overlap(async () => {
    await app.store.update(
      'adx_sitesetting',
      '10000000-0000-4000-8000-000000000001',
      { adx_value: 'Published' },
      { admin: true },
    );
    const current = await page();
    assert.equal(current.status, 200);
    assert.match(await current.text(), /<h1>Published<\/h1><output>1<\/output>/);
  });
  // The admitted read met the publication: the visitor page is rendered again, wholly from the published source.
  assert.equal(stale.status, 200);
  assert.match(await stale.text(), /<h1>Published<\/h1><output>1<\/output>/);
});

test('HTTP: source application-relative links redirect locally, retaining parameters and access checks', async (t) => {
  const { app } = await setup(t);
  for (const [route, target] of [
    ['/~/', '/'],
    ['/%7E/?id=local&orderId=1', '/?id=local&orderId=1'],
    ['/~//elsewhere.invalid/path', '/elsewhere.invalid/path'],
  ]) {
    const response = await fetch(app.url + route, { redirect: 'manual' });
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('location'), target);
    assert.equal(new URL(target, app.url).origin, app.url);
  }
  const followed = await fetch(app.url + '/~/');
  assert.equal(followed.status, 200);
  assert.match(await followed.text(), /Visible member/);
  const unknown = await fetch(app.url + '/~/missing-page/');
  assert.equal(unknown.status, 404);
  const crossOrigin = await fetch(app.url + '/~/', {
    redirect: 'manual',
    headers: { origin: 'https://elsewhere.invalid' },
  });
  assert.equal(crossOrigin.status, 403);
});

test('HTTP: explicit online frame providers preserve local API/script policy and reject malformed origins atomically', async (t) => {
  const { call } = await setup(t);
  const before = await (await call('/__sim/api/state?summary=1')).json();
  // Portal pages carry only site-setting headers unless confinement is opted in.
  assert.equal((await call('/')).headers.get('content-security-policy'), null);
  assert.equal((await call('/__sim/api/config', 'PATCH', { confinePortalPages: true })).status, 200);
  assert.match((await call('/')).headers.get('content-security-policy'), /frame-src 'self'$/);
  const allowed = await call('/__sim/api/config?summary=1', 'PATCH', {
    externalFrameOrigins: ['https://app.powerbi.com'],
  });
  assert.equal(allowed.status, 200);
  const state = await allowed.json();
  assert.equal(state.config.mode, 'local');
  assert.equal(state.config.pageMode, 'local');
  assert.deepEqual(state.config.identity, before.config.identity);
  const policy = (await call('/')).headers.get('content-security-policy');
  assert.match(policy, /frame-src 'self' https:\/\/app\.powerbi\.com$/);
  assert.match(policy, /connect-src 'self';/);
  assert.match(policy, /script-src 'self' 'unsafe-inline' 'unsafe-eval';/);
  for (const value of [
    ['*'],
    ['http://app.powerbi.com'],
    ['https://app.powerbi.com/view'],
    ['https://secret@app.powerbi.com'],
    ['https://app.powerbi.com?key=secret'],
    ['https://app.powerbi.com#fragment'],
    ['https://app.powerbi.com; script-src *'],
    'https://app.powerbi.com',
    Array(21).fill('https://example.com'),
  ]) {
    const rejected = await call('/__sim/api/config', 'PATCH', {
      externalFrameOrigins: value,
    });
    assert.equal(rejected.status, 400);
    assert.equal((await rejected.json()).error.code, 'ExternalFrameOriginInvalid');
  }
  const after = await (await call('/__sim/api/state?summary=1')).json();
  assert.deepEqual(after.config.externalFrameOrigins, ['https://app.powerbi.com']);
  assert.equal((await call('/_api/contacts')).status, 200);
});

test('HTTP: audit correlates page Liquid and browser API calls, records denial, redacts secrets and protects clearing', async (t) => {
  const { call, app } = await setup(t);
  const page = await call('/?access_token=DO_NOT_RETAIN');
  await page.text();
  const traceId = page.headers.get('x-sim-trace-id');
  assert.match(traceId, /^[\da-f-]{36}$/);
  await (
    await call('/_api/contacts?$select=fullname', 'GET', undefined, {
      'X-Sim-Parent-Trace': traceId,
    })
  ).json();
  assert.equal(
    (
      await call('/_api/contacts', 'POST', {
        fullname: 'WRITE_BODY_MUST_NOT_BE_LOGGED',
      })
    ).status,
    403,
  );
  const report = await (await call('/__sim/api/audit?pageSize=2')).json();
  assert.equal(report.total, 4);
  assert.equal(report.items.length, 2);
  assert.equal(report.pageCount, 2);
  assert.equal(report.summary.denied, 1);
  const all = await (await call('/__sim/api/audit/export')).json();
  const root = all.items.find((item) => item.kind === 'page'),
    liquid = all.items.find((item) => item.kind === 'liquid-fetchxml'),
    api = all.items.find((item) => item.method === 'GET' && item.kind === 'api');
  assert.equal(root.id, traceId);
  assert.equal(root.status, 200);
  assert.equal(liquid.parentId, root.id);
  assert.equal(liquid.correlationId, root.correlationId);
  assert.equal(liquid.entity, 'contact');
  assert.equal(liquid.rowCount, 1);
  assert.match(liquid.query, /<fetch>/);
  assert.equal(api.parentId, root.id);
  assert.equal(api.correlationId, root.correlationId);
  assert.equal(api.rowCount, 1);
  assert.equal(api.identity.contactId, 'person');
  assert.deepEqual(api.identity.roles, ['Reader']);
  for (const entry of all.items) {
    assert.equal(typeof entry.durationMs, 'number');
    assert.equal(entry.provider, 'local');
  }
  assert.doesNotMatch(JSON.stringify(all), /DO_NOT_RETAIN|WRITE_BODY_MUST_NOT_BE_LOGGED/);
  assert.equal((await fetch(app.url + '/__sim/api/audit/clear', { method: 'POST' })).status, 403);
  assert.equal((await (await call('/__sim/api/audit?outcome=denied')).json()).total, 1);
  assert.equal((await (await call('/__sim/api/audit/clear', 'POST')).json()).total, 0);
});

test('HTTP: summary omits database payloads and record pages preserve CRUD and search', async (t) => {
  const { call } = await setup(t);
  await call('/__sim/api/records/contact', 'POST', {
    fullname: 'Second member',
    description: 'unique matching detail',
  });
  const summary = await (await call('/__sim/api/state?summary=1')).json();
  assert.equal(Object.hasOwn(summary, 'data'), false);
  assert.equal(summary.status.tableCounts.contact, 2);
  const mappings = await (await call(summary.listed.mappings.route)).json();
  assert.equal(mappings[0].logicalName, 'contact');
  assert.equal(mappings.length, summary.listed.mappings.count);
  const first = await (await call('/__sim/api/records/contact?page=1&pageSize=1')).json();
  const second = await (await call('/__sim/api/records/contact?page=2&pageSize=1')).json();
  assert.equal(first.total, 2);
  assert.equal(first.pageCount, 2);
  assert.equal(second.items.length, 1);
  assert.notEqual(first.items[0].contactid, second.items[0].contactid);
  const found = await (await call('/__sim/api/records/contact?page=99&pageSize=1&search=UNIQUE')).json();
  assert.equal(found.total, 1);
  assert.equal(found.page, 1);
  assert.equal(found.items[0].fullname, 'Second member');
  const full = await (await call('/__sim/api/records/contact')).json();
  assert.equal(full.value.length, 2);
});

// @test-kind contract+unproven: server behavior is local; portal and service behaviour have no native capture.
test('HTTP: Liquid and API share identity/data; admin CRUD is protected and persists', async (t) => {
  const { app, call, dir } = await setup(t);
  let response = await call('/');
  assert.equal(response.status, 200);
  assert.match(await response.text(), /<h1>Visible member<\/h1>/);
  response = await call('/_api/contacts?$select=fullname&$count=true');
  assert.equal(response.status, 200);
  // Dataverse/Power Pages rows carry their row version and primary key.
  const { value: listed, ...collection } = await response.json();
  assert.deepEqual(collection, {
    '@odata.context': `${app.url}/_api/$metadata#contacts(fullname)`,
    '@odata.count': 1,
    '@Microsoft.Dynamics.CRM.totalrecordcount': 1,
    '@Microsoft.Dynamics.CRM.totalrecordcountlimitexceeded': false,
    '@Microsoft.Dynamics.CRM.globalmetadataversion': collection['@Microsoft.Dynamics.CRM.globalmetadataversion'],
  });
  assert.equal(listed.length, 1);
  const { '@odata.etag': etag, ...columns } = listed[0];
  assert.match(etag, /^W\/"\d+"$/);
  assert.deepEqual(columns, { fullname: 'Visible member', contactid: 'one' });
  assert.equal((await call('/_api/contacts', 'POST', { fullname: 'No write' })).status, 403);
  assert.equal(
    (
      await fetch(`${app.url}/__sim/api/config`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await call('/__sim/api/config', 'PATCH', {
        identity: { id: null, roles: [] },
      })
    ).status,
    200,
  );
  assert.equal((await call('/_api/contacts')).status, 403);
  response = await call('/__sim/api/records/contact', 'POST', {
    fullname: 'Admin-created',
  });
  assert.equal(response.status, 201);
  const row = await response.json();
  assert.equal(
    (
      await call(`/__sim/api/records/contact/${row.contactid}`, 'PATCH', {
        fullname: 'Updated',
      })
    ).status,
    200,
  );
  const disk = await readStateFile(path.join(dir, 'state.json'));
  assert.equal(disk.tables.contact.find((r) => r.contactid === row.contactid).fullname, 'Updated');
  assert.equal((await call(`/__sim/api/records/contact/${row.contactid}`, 'DELETE')).status, 204);
  assert.equal((await call('/_api/contacts(missing)')).status, 404);
  // /<column> is refused before the row is read (hosted session F1 summary-F1 API-02c, two runs); /$value is not.
  assert.equal((await call('/_api/contacts(missing)/fullname')).status, 403);
  assert.equal((await call('/_api/contacts(missing)/fullname/$value')).status, 404);
});

// @test-kind contract+unproven: server behavior is local; portal and service behaviour have no native capture.
test('HTTP: Liquid AJAX POST reads form parameters without mutating records', async (t) => {
  const { app, dir } = await setup(t);
  await fs.writeFile(
    path.join(dir, 'web-templates/Main.webtemplate.source.html'),
    '{{request.method}}|{{request.params.filter}}|{{request.params.fixed}}',
  );
  await app.reload();
  const before = app.store.snapshot().tables;
  let response = await fetch(app.url + '/?fixed=query', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'filter=Helios+tablet&fixed=body',
  });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'POST|Helios tablet|query\r\n');
  response = await fetch(app.url + '/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ filter: 'Medicine', fixed: 12 }),
  });
  assert.equal(await response.text(), 'POST|Medicine|12\r\n');
  assert.deepEqual(app.store.snapshot().tables, before);
  response = await fetch(app.url + '/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ filter: { nested: true } }),
  });
  assert.equal(response.status, 400);
  // A write without __RequestVerificationToken is a 401 HttpAntiForgeryException
  // (90040107).
  response = await fetch(app.url + '/_api/contacts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(response.status, 401);
  assert.equal((await response.json()).error.code, '90040107');
});

test('HTTP: origin/host isolation, prototype protection, configuration validation, no silent fallback', async (t) => {
  const { app, call } = await setup(t);
  assert.equal(
    (
      await call('/__sim/api/state', 'GET', undefined, {
        Origin: 'https://attacker.invalid',
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await call('/__sim/api/mappings', 'POST', {
        id: '__proto__',
        entitySet: 'unsafe',
        idColumn: 'unsafeid',
      })
    ).status,
    400,
  );
  assert.equal((await call('/__sim/api/config', 'PATCH', { mode: 'typo' })).status, 400);
  assert.equal((await call('/__sim/api/config', 'PATCH', { permissionMode: 'typo' })).status, 400);
  assert.equal(
    (
      await call('/__sim/api/endpoints', 'POST', {
        id: 'bad',
        path: '/__sim/api/state',
        body: {},
      })
    ).status,
    400,
  );
  for (const invalid of [
    { mode: 'liv' },
    { status: '200' },
    { method: {} },
    { path: '/%5f%5fsim/api/state' },
    { path: '/x/../data' },
  ])
    assert.equal(
      (
        await call('/__sim/api/endpoints', 'POST', {
          id: 'bad-config',
          path: '/custom',
          mode: 'local',
          method: 'GET',
          ...invalid,
        })
      ).status,
      400,
    );
  assert.equal((await call('/not-exported/')).status, 404);
  assert.equal((await call('/_api/contacts?$apply=aggregate(fullname)')).status, 400);
  const status = await new Promise((resolve, reject) => {
    const req = http.get(app.url, { headers: { Host: 'evil.invalid' } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
  });
  assert.equal(status, 403);
});
// @test-kind contract+unproven: server behavior is local; portal and service behaviour have no native capture.
test('HTTP: declarative plugins enforce validation and atomic secondary side effects', async (t) => {
  const { call } = await setup(t);
  await call('/__sim/api/permissions', 'POST', {
    id: 'writer',
    entity: 'contact',
    scope: 'global',
    operations: ['create', 'update', 'delete'],
    roles: ['Reader'],
  });
  await call('/__sim/api/mappings', 'POST', {
    logicalName: 'audit',
    entitySet: 'audits',
    idColumn: 'auditid',
  });
  const plugin = {
    id: 'validate-name',
    entity: 'contact',
    operations: ['create', 'update'],
    validate: [{ field: 'firstname', required: true, message: 'First name required' }],
    set: {
      fullname: {
        op: 'concat',
        args: ['$record.firstname', ' ', '$record.lastname'],
      },
    },
    secondary: [
      {
        entity: 'audit',
        operation: 'create',
        set: { name: '$record.fullname' },
      },
    ],
  };
  assert.equal((await call('/__sim/api/plugins', 'POST', plugin)).status, 201);
  assert.equal((await call('/_api/contacts', 'POST', { lastname: 'Rejected' })).status, 400);
  let response = await call('/_api/contacts', 'POST', { firstname: 'Ada', lastname: 'Lovelace' });
  assert.equal(response.status, 204);
  const id = response.headers.get('entityid');
  const row = await (await call(`/_api/contacts(${id})?$select=fullname`)).json();
  assert.equal(row.fullname, 'Ada Lovelace');
  response = await call('/__sim/api/records/audit');
  assert.equal((await response.json()).value[0].name, 'Ada Lovelace');
});
test('HTTP: explicit local endpoint wins over global live mode', async (t) => {
  let forwarded = 0;
  const liveBridge = {
    configure() {},
    status() {
      return { connected: true };
    },
    async close() {},
    async request() {
      forwarded++;
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from('{"live":true}'),
      };
    },
  };
  const { call } = await setup(t, { liveBridge });
  await call('/__sim/api/endpoints', 'POST', {
    id: 'local-contact',
    path: '/local-contacts',
    method: 'GET',
    mode: 'local',
    entity: 'contacts',
  });
  await call('/__sim/api/config', 'PATCH', { mode: 'live' });
  let response = await call('/local-contacts');
  assert.equal(response.status, 200);
  assert.equal((await response.json()).value[0].fullname, 'Visible member');
  assert.equal(forwarded, 0);
  response = await call('/_api/contacts');
  assert.equal((await response.json()).live, true);
  assert.equal(forwarded, 1);
});
test('HTTP: an empty Liquid endpoint remains a valid empty response', async (t) => {
  const { app, call, dir } = await setup(t);
  await fs.writeFile(
    path.join(dir, 'web-templates/Main.webtemplate.source.html'),
    '{% if false %}not emitted{% endif %}',
  );
  await app.reload();
  const response = await call('/');
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '\r\n', 'only the line end of a page from a bare web template');
});
// @test-kind contract+unproven: server behavior is local; portal and service behaviour have no native capture.
test('HTTP: the current Liquid user reflects contact edits and explicit role switches', async (t) => {
  const { app, call, dir } = await setup(t);
  await call('/__sim/api/records/contact/one', 'PATCH', {
    emailaddress1: 'local.person@example.test',
    parentcustomerid: {
      id: 'company-one',
      logical_name: 'account',
      name: 'Local company',
    },
  });
  await call('/__sim/api/config', 'PATCH', {
    identity: { id: 'one', roles: ['Reader'] },
  });
  await fs.writeFile(
    path.join(dir, 'web-templates/Main.webtemplate.source.html'),
    '<html><body><h1>{{user.fullname}}</h1><p>{{user.emailaddress1}}:{{user.accountId}}</p>{% if user.roles contains "Reader" %}<button>Read workspace</button>{% endif %}</body></html>',
  );
  await app.reload();
  let html = await (await call('/')).text();
  assert.match(html, /Visible member/);
  assert.match(html, /local.person@example.test:company-one/);
  assert.match(html, /<button>Read workspace<\/button>/);
  await call('/__sim/api/records/contact/one', 'PATCH', {
    fullname: 'Changed current contact',
  });
  html = await (await call('/')).text();
  assert.match(html, /Changed current contact/);
  await call('/__sim/api/config', 'PATCH', {
    identity: { id: 'one', roles: [] },
  });
  html = await (await call('/')).text();
  assert.match(html, /Changed current contact/);
  assert.doesNotMatch(html, /Read workspace/);
  assert.equal((await call('/_api/contacts')).status, 403);
});
test('HTTP: built-in presets are discoverable and apply to an older persisted state', async (t) => {
  const { call } = await setup(t);
  const state = await (await call('/__sim/api/state')).json();
  assert.ok(
    state.status.availablePresets.some((preset) => preset.id === 'open-sandbox' && preset.source === 'builtin'),
  );
  const response = await call('/__sim/api/presets/open-sandbox/apply?summary=1', 'POST');
  assert.equal(response.status, 200);
  assert.equal((await response.json()).config.permissionMode, 'permissive');
});
// @test-kind contract+unproven: server behavior is local; portal and service behaviour have no native capture.
test('HTTP: forms, lists, lookups, and Liquid use the selected live data provider', async (t) => {
  const requests = [];
  const liveBridge = {
    configure() {},
    status() {
      return { connected: true };
    },
    async close() {},
    async request(path, options) {
      requests.push({ path, options });
      let value;
      if (path === '/_api/contacts(one)')
        value = {
          contactid: 'one',
          fullname: 'Live contact',
          _parentcustomerid_value: 'live-org',
          '_parentcustomerid_value@OData.Community.Display.V1.FormattedValue': 'Live organisation',
          '_parentcustomerid_value@Microsoft.Dynamics.CRM.lookuplogicalname': 'account',
        };
      else
        return {
          status: 403,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from('{"error":{"message":"No live access"}}'),
        };
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify(value)),
      };
    },
    async fetchXml(xml, mapping) {
      requests.push({ xml, mapping });
      return {
        entities: [{ contactid: 'one', fullname: 'Live FetchXML contact' }],
      };
    },
  };
  const { app, call, dir } = await setup(t, { liveBridge });
  await call('/__sim/api/mappings/contact', 'PATCH', {
    relationships: {
      parentcustomerid: {
        entity: 'account',
        from: 'parentcustomerid',
        to: 'accountid',
        many: false,
      },
    },
  });
  await call('/__sim/api/mappings', 'POST', {
    logicalName: 'account',
    entitySet: 'accounts',
    idColumn: 'accountid',
    nameColumn: 'name',
  });
  await call('/__sim/api/config', 'PATCH', {
    mode: 'live',
    componentSchemas: {
      'Contact edit': {
        entity: 'contact',
        mode: 100000001,
        fields: [{ name: 'fullname' }, { name: 'parentcustomerid', type: 'lookup' }],
      },
      Contacts: { entity: 'contact', fields: [{ name: 'fullname' }] },
    },
  });
  // Native lists are source records; an authored {% entitylist %} only exposes
  // the list and {% entityview %} reads the rows of its default view.
  await fs.mkdir(path.join(dir, 'lists'), { recursive: true });
  await fs.writeFile(
    path.join(dir, 'lists/Contacts.list.yml'),
    'adx_entitylistid: contacts-list\nadx_name: Contacts\nadx_entityname: contact\n',
  );
  await fs.writeFile(
    path.join(dir, 'web-templates/Main.webtemplate.source.html'),
    `<!doctype html><html><body><h1>{{ entities.contact['one'].fullname }}</h1>{% fetchxml rows %}<fetch><entity name="contact"><attribute name="fullname"/></entity></fetch>{% endfetchxml %}<p>{{rows.results.entities[0].fullname}}</p>{% entityform name: "Contact edit" %}{% entitylist name: "Contacts" %}{% entityview %}<table>{% for row in entityview.records %}<tr><td>{{ row.fullname }}</td></tr>{% endfor %}</table>{% endentityview %}{% endentitylist %}</body></html>`,
  );
  await app.reload();
  let response = await call('/?id=one');
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /<h1>Live contact<\/h1>/);
  assert.match(html, /Live FetchXML contact/);
  assert.match(html, /value="Live contact"/);
  assert.match(html, /value="Live organisation"/);
  assert.match(html, /<td>Live FetchXML contact<\/td>/);
  assert.doesNotMatch(html, /Visible member/);
  assert.ok(requests.some((r) => r.path === '/_api/contacts(one)'));
  // The {% fetchxml %} tag and the {% entityview %} both read through the live provider.
  assert.equal(requests.filter((r) => r.mapping?.entitySet === 'contacts').length, 2);
  // Without a write grant the native Edit form is read-only: the lookup shows the
  // live record's formatted value and never queries the target table.
  assert.ok(!requests.some((r) => r.path?.startsWith('/_api/accounts')));
  assert.ok(!requests.some((r) => r.mapping?.entitySet === 'accounts'));
  assert.doesNotMatch(html, /parentcustomerid_lookupmodal/);
  assert.ok(requests.filter((r) => r.path).every((r) => r.options.prefer === 'odata.include-annotations="*"'));
  assert.equal(app.store.snapshot().tables.contact[0].fullname, 'Visible member');
  response = await call('/?id=denied');
  assert.equal(response.status, 403);
  assert.match(await response.text(), /Live data read returned HTTP 403/);
});

// @test-kind contract+unproven: server behavior is local; portal and service behaviour have no native capture.
test('HTTP: explicit live page endpoints preserve request bytes, content type, and Prefer', async (t) => {
  const requests = [];
  const liveBridge = {
    configure() {},
    status() {
      return { connected: true };
    },
    async close() {},
    async request(path, options) {
      requests.push({ path, options });
      return {
        status: 201,
        headers: { 'content-type': 'text/plain' },
        body: Buffer.from('accepted'),
      };
    },
  };
  const { app, call, state } = await setup(t, { liveBridge, allowLiveWrites: true });
  await call('/__sim/api/endpoints', 'POST', {
    id: 'form',
    path: '/form',
    method: 'POST',
    mode: 'live',
  });
  const body = 'title=R%26D&__RequestVerificationToken=local';
  let response = await fetch(app.url + '/form', {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      __RequestVerificationToken: state.csrf,
      prefer: 'return=representation',
    },
    body,
  });
  assert.equal(response.status, 201);
  assert.equal(await response.text(), 'accepted');
  assert.equal(requests[0].options.body.toString(), body);
  assert.equal(requests[0].options.contentType, 'application/x-www-form-urlencoded');
  assert.equal(requests[0].options.prefer, 'return=representation');
  response = await fetch(app.url + '/form', {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: Buffer.alloc(8 * 1024 * 1024 + 1),
  });
  assert.equal(response.status, 413);
  assert.equal(requests.length, 1);
});
// @test-kind contract+unproven: server behavior is local; portal and service behaviour have no native capture.
test('HTTP: explicit stylesheet observation preserves profile on partial failure and yields immediately to local edits', async (t) => {
  const requests = [];
  const liveBridge = {
    origin: 'https://portal.example',
    context: {},
    configure() {},
    status() {
      return { connected: true };
    },
    async close() {},
    async request(url, options) {
      requests.push({ url, method: options.method });
      return {
        status: 200,
        headers: { 'content-type': 'text/css; charset=utf-8' },
        body: Buffer.from('body{color:#666}'),
      };
    },
  };
  const { app, call, dir } = await setup(t, { liveBridge });
  await fs.mkdir(path.join(dir, 'web-files'), { recursive: true });
  await fs.writeFile(
    path.join(dir, 'web-files/theme.webfile.yml'),
    'adx_webfileid: theme\nadx_name: theme.css\nadx_partialurl: theme.css\nadx_parentpageid: home\nfilename: theme.css\nmimetype: text/css',
  );
  const file = path.join(dir, 'web-files/theme.css');
  await fs.writeFile(file, 'body{color:navy}');
  await app.reload();
  assert.equal(
    (
      await fetch(app.url + '/__sim/api/assets/capture-stylesheets', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ paths: ['/theme.css'] }),
      })
    ).status,
    403,
  );
  assert.equal(requests.length, 0);
  const captured = await call('/__sim/api/assets/capture-stylesheets', 'POST', {
    paths: ['/theme.css'],
  });
  assert.equal(captured.status, 200);
  assert.equal((await captured.json()).applied, true);
  const observed = await call('/theme.css');
  assert.equal(observed.headers.get('content-type'), 'text/css; charset=utf-8');
  assert.equal(observed.headers.get('x-sim-resource-provider'), 'observed-stylesheet');
  assert.equal(await observed.text(), 'body{color:#666}');
  const profile = app.store.snapshot().simulator.shellProfile;
  const failed = await call('/__sim/api/assets/capture-stylesheets', 'POST', {
    paths: ['/theme.css', '/unmapped.css'],
  });
  assert.equal(failed.status, 409);
  assert.equal((await failed.json()).applied, false);
  assert.deepEqual(app.store.snapshot().simulator.shellProfile, profile);
  await fs.writeFile(file, 'body{color:green}');
  const edited = await call('/theme.css');
  assert.equal((await edited.text()).split('\n/*# sourceMappingURL=')[0], 'body{color:green}');
  assert.equal(edited.headers.get('x-sim-resource-provider'), null);
  assert.ok(requests.every((request) => request.method === 'GET' && request.url === '/theme.css'));
});

// @test-kind contract+unproven: server behavior is local; portal and service behaviour have no native capture.
test('HTTP: explicit snippet composition keeps source gates, preserves profiles on failure and yields to source edits', async (t) => {
  const requests = [];
  let broken = false;
  const parent = '<div class="empty"><p>Use filters</p></div>';
  const child = '<button id="create" style="display:none;" title="Create">Create</button>';
  const liveBridge = {
    origin: 'https://portal.example',
    context: {},
    configure() {},
    status() {
      return { connected: true };
    },
    async close() {},
    async request(url, options) {
      requests.push({ url, method: options.method });
      return {
        status: 200,
        headers: { 'content-type': 'text/html' },
        body: `<html><body><div class="empty"><p>${broken ? 'Unexpected private content' : 'Use filters'}</p>${child.replace(' style="display:none;"', '')}</div></body></html>`,
      };
    },
  };
  const { app, call, dir } = await setup(t, { liveBridge });
  const snippets = path.join(dir, 'content-snippets');
  await fs.mkdir(snippets);
  for (const [name, value] of [
    ['Parent', parent],
    ['Child', child],
  ]) {
    await fs.writeFile(
      path.join(snippets, `${name}.contentsnippet.yml`),
      `adx_contentsnippetid: ${name}\nadx_name: ${name}`,
    );
    await fs.writeFile(path.join(snippets, `${name}.contentsnippet.value.html`), value);
  }
  await fs.writeFile(
    path.join(dir, 'web-templates/Main.webtemplate.source.html'),
    "<!doctype html><html><body>{{snippets['Parent']}}</body></html>",
  );
  await app.reload();
  const route = '/__sim/api/assets/capture-snippet-composition';
  const body = { path: '/', parentName: 'Parent', childName: 'Child' };
  assert.equal(
    (
      await fetch(app.url + route, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    ).status,
    403,
  );
  assert.equal(requests.length, 0);
  const captured = await call(route, 'POST', body);
  assert.equal(captured.status, 200);
  assert.equal((await captured.json()).applied, true);
  const profile = app.store.snapshot().simulator.shellProfile;
  assert.doesNotMatch(JSON.stringify(profile), /<button|<div|Unexpected private content/);
  assert.match(await (await call('/')).text(), /id="create" style="display:none;"/);
  broken = true;
  assert.equal((await call(route, 'POST', body)).status, 422);
  assert.deepEqual(app.store.snapshot().simulator.shellProfile, profile);
  await fs.writeFile(
    path.join(snippets, 'Child.contentsnippet.value.html'),
    child.replace('Create</button>', 'Edited</button>'),
  );
  await app.reload();
  assert.doesNotMatch(await (await call('/')).text(), /id="create"/);
  assert.ok(requests.every((request) => request.url === '/' && request.method === 'GET'));
});

// @test-kind contract+unproven: server behavior is local; portal and service behaviour have no native capture.
test('HTTP: shell capture persists a complete profile and preserves it on capture failure', async (t) => {
  const requests = [];
  const managedStyle = '/_pcfwebresource/11111111-1111-1111-1111-111111111111?v=2';
  let broken = false;
  const liveBridge = {
    origin: 'https://portal.example',
    context: {},
    configure() {},
    status() {
      return { connected: true };
    },
    async close() {},
    async request(path, options) {
      requests.push({ path, options });
      if (path === '/workspace/')
        return {
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: Buffer.from(
            `<html><head><link rel="stylesheet" media="screen" href="/platform.css"><link rel="stylesheet" href="${managedStyle}"><script src="/jquery.min.js"></script>${broken === true ? '<link rel="stylesheet" href="/missing.css?access_token=DO_NOT_PERSIST">' : ''}</head><body><script>const privatePageValue="not persisted";</script></body></html>`,
          ),
        };
      if (path === managedStyle)
        return {
          status: 200,
          headers: { 'content-type': broken === 'wrong-role' ? 'application/javascript' : 'text/css; charset=utf-8' },
          body: Buffer.from(broken === 'wrong-role' ? 'window.unexpected=1;' : '.editor{color:blue}'),
        };
      if (path === '/platform.css')
        return {
          status: 200,
          headers: { 'content-type': 'text/css' },
          body: Buffer.from('body{color:navy}'),
        };
      if (path === '/jquery.min.js')
        return {
          status: 200,
          headers: { 'content-type': 'application/javascript' },
          body: Buffer.from('window.jQuery = {};'),
        };
      return {
        status: 404,
        headers: { 'content-type': 'text/html' },
        body: Buffer.from('missing'),
      };
    },
  };
  const { app, call, dir } = await setup(t, { liveBridge });
  let response = await call('/__sim/api/assets/capture-shell', 'POST', {
    path: '/workspace/',
  });
  assert.equal(response.status, 200);
  const report = await response.json();
  assert.equal(report.complete, true);
  assert.equal(report.captured.length, 3);
  assert.ok(Number.isFinite(Date.parse(report.shellProfile.platformStyles.capturedAt)));
  assert.deepEqual(report.shellProfile, {
    stylesheets: [{ href: '/platform.css', media: 'screen' }, managedStyle],
    headScripts: ['/jquery.min.js'],
    bodyScripts: [],
    beforeContentScripts: [],
    afterFooterScripts: [],
    jquery: {
      source: '/jquery.min.js',
      sourceOrigin: liveBridge.origin,
      kind: 'captured',
      sha256: createHash('sha256').update('window.jQuery = {};').digest('hex'),
    },
    platformStyles: {
      mode: 'captured',
      capturedAt: report.shellProfile.platformStyles.capturedAt,
      origin: liveBridge.origin,
      missingHeadStylesheets: [],
    },
  });
  assert.deepEqual(app.store.snapshot().simulator.shellProfile, report.shellProfile);
  // Without the shell only the editor is read: no page is requested, and the captured shell stays.
  requests.length = 0;
  response = await call('/__sim/api/assets/capture-shell', 'POST', { path: '/workspace/', shell: false });
  assert.equal(response.status, 200);
  assert.deepEqual(requests, []);
  assert.deepEqual(app.store.snapshot().simulator.shellProfile, report.shellProfile);
  response = await call('/__sim/api/assets/capture-shell', 'POST', {
    path: '/workspace/',
    shell: false,
    richText: false,
  });
  assert.equal(response.status, 400);
  broken = 'wrong-role';
  response = await call('/__sim/api/assets/capture-shell', 'POST', { path: '/workspace/' });
  assert.equal(response.status, 409);
  assert.ok(
    (await response.json()).failures.some((failure) => failure.code === 'ASSET_CONTENT_TYPE' && failure.blocking),
  );
  assert.deepEqual(app.store.snapshot().simulator.shellProfile, report.shellProfile);
  assert.ok(requests.every((r) => !r.options?.method || r.options.method === 'GET'));
  const saved = await fs.readFile(path.join(dir, 'state.json'), 'utf8');
  assert.doesNotMatch(saved, /privatePageValue|not persisted/);
  broken = true;
  response = await call('/__sim/api/assets/capture-shell', 'POST', {
    path: '/workspace/',
  });
  assert.equal(response.status, 409);
  assert.ok(
    (await response.json()).failures.some(
      (f) => f.path === '/missing.css' && f.code === 'SHELL_RESOURCE_CREDENTIAL' && f.blocking,
    ),
  );
  assert.deepEqual(app.store.snapshot().simulator.shellProfile, report.shellProfile);
  response = await call('/__sim/api/assets/capture-shell', 'POST', {
    path: 'https://other.example/',
  });
  assert.equal(response.status, 400);
});

test('HTTP: shutdown requires CSRF, acknowledges before callback and closes idempotently', async (t) => {
  let finishShutdown;
  const shutdownDone = new Promise((resolve) => {
    finishShutdown = resolve;
  });
  let shutdownCalls = 0;
  const fixture = await setup(t, {
    onShutdown: async () => {
      shutdownCalls++;
      await fixture.app.close();
      finishShutdown();
    },
  });
  const state = await (await fetch(fixture.app.url + '/_sim/api/state?summary=1')).json();
  const unauthorized = await fetch(fixture.app.url + '/_sim/api/shutdown', { method: 'POST' });
  assert.equal(unauthorized.status, 403);
  const accepted = await fetch(fixture.app.url + '/_sim/api/shutdown', {
    method: 'POST',
    headers: { 'x-sim-csrf': state.csrf },
  });
  assert.equal(accepted.status, 202);
  assert.deepEqual(await accepted.json(), { accepted: true, message: 'Mirage shutdown accepted.' });
  // The callback's own completion is the signal; a callback that never runs fails at the test timeout.
  await shutdownDone;
  assert.equal(shutdownCalls, 1);
  await fixture.app.close();
});
