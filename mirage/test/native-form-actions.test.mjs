import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore } from '../lib/data.mjs';
import { submitPortalForm } from '../lib/form-service.mjs';
import { renderComponent } from '../lib/platform.mjs';
import { connectedCriterionFetchXml, nativeFormActionApplies } from '../lib/native-form-actions.mjs';

const id = '00000000-0000-4000-8000-000000000001';
const other = '00000000-0000-4000-8000-000000000002';
const fields = {
  title: { type: 'text', required: true },
  statecode: {
    dataverseType: 'state',
    states: [
      { value: 0, defaultStatus: 10 },
      { value: 1, defaultStatus: 30 },
    ],
  },
  statuscode: {
    dataverseType: 'status',
    statuses: [
      { value: 10, state: 0 },
      { value: 30, state: 1 },
      { value: 31, state: 1 },
    ],
  },
};
// A button that its criterion hides is in the page all the same (recorded 2026-12-24, two runs). The settings of the
// form tell the page script to hide Deactivate (two runs); the served HTML of Activate is not recorded.
const HIDDEN_DEACTIVATE = /&quot;DeactivateActionLink&quot;:{&quot;Type&quot;:17,&quot;Enabled&quot;:false,/;
const HIDDEN_ACTIVATE = /<button class="activate-link btn btn-default btn hidden" [^>]*style="display: none;">/;

async function fixture(state = { statecode: 0, statuscode: 10 }) {
  const store = await new DataStore({
    state: {
      mappings: { sample: { entitySet: 'samples', idColumn: 'sampleid', nameColumn: 'title', fieldMetadata: fields } },
      tables: {
        sample: [
          { sampleid: id, title: 'Original', ...state },
          { sampleid: other, title: 'Other', ...state },
        ],
      },
      permissions: [
        { entity: 'sample', scope: 'global', roles: ['Editor'], operations: ['read', 'update'] },
        { entity: 'sample', scope: 'global', roles: ['Reader'], operations: ['read'] },
      ],
      settings: { permissionMode: 'enforce', 'Webapi/sample/enabled': false },
    },
  }).init();
  const metadata = {
    adx_entitysourcetype: 756150001,
    adx_recordidquerystringparametername: 'row',
    adx_settings: JSON.stringify({
      Actions: [
        {
          Type: 'DeactivateAction',
          ButtonLabel: [{ LCID: 1033, Value: 'Close entry' }],
          SuccessMessage: [{ LCID: 1033, Value: 'Entry closed.' }],
        },
        { Type: 'ActivateAction', ButtonLabel: [{ LCID: 1033, Value: 'Reopen entry' }] },
      ],
    }),
  };
  return {
    store,
    portal: { forms: [{ id: 'entry-form', name: 'Entry', mode: 100000001, metadata }], pages: [] },
    schemas: {
      'entry-form': { entity: 'sample', fields: [{ name: 'title', label: 'Title', type: 'text', required: true }] },
    },
    identity: { id: 'editor', roles: ['Editor'] },
  };
}
const INACTIVE = { statecode: 1, statuscode: 30 };
const body = (action, overrides = {}) => ({ action, recordId: id, values: {}, query: { row: id }, ...overrides });
const submit = (options, input) => submitPortalForm('entityform', 'entry-form', input, options);

// @test-kind contract: local native actions apply metadata-derived state without writing unrelated fields.
test('native actions derive default status, skip field validation and keep unrelated values untouched', async () => {
  const options = await fixture();
  const closed = await submit(options, body('deactivate'));
  assert.equal(closed.operation, 'deactivate');
  assert.equal(closed.record.statecode, 1);
  assert.equal(closed.record.statuscode, 30);
  assert.equal(closed.record.title, 'Original');
  assert.deepEqual(closed.outcome, { type: 'message', message: 'Entry closed.', hideForm: false });
  const reopened = await submit(options, body('activate'));
  assert.equal(reopened.record.statecode, 0);
  assert.equal(reopened.record.statuscode, 10);
  assert.equal(reopened.record.title, 'Original');
  options.portal.forms[0].mode = 100000002;
  assert.equal(
    (await submit(options, body('deactivate'))).record.statuscode,
    30,
    'an explicit action on a read-only form still uses table update permissions',
  );
});

// @test-kind security+observation: native action requests cannot bypass resolved configuration, record source or permissions. The criterion of Deactivate refuses no request: recorded 2026-12-24 on a Power Pages site, two runs
test('native action requests re-resolve configured actions, record source, metadata and permissions', async () => {
  const options = await fixture();
  for (const [input, code] of [
    [body('submit', { values: { title: 'Forged submit' } }), 'FormSubmitNotEnabled'],
    [body('deactivate', { values: { title: 'Forged action' } }), 'FormActionInvalid'],
    [body('deactivate', { attachments: [{ name: 'injected.txt' }] }), 'FormActionInvalid'],
    [body('deactivate', { actionIndex: 1 }), 'FormActionNotEnabled'],
    [body('deactivate', { recordId: other }), 'FormRecordMismatch'],
    [body('deactivate', { query: {} }), 'FormRecordMismatch'],
  ])
    await assert.rejects(submit(options, input), (error) => error.code === code);
  await assert.rejects(
    submit({ ...options, identity: { id: 'reader', roles: ['Reader'] } }, body('deactivate')),
    (error) => error.status === 403,
  );
  const config = JSON.parse(options.portal.forms[0].metadata.adx_settings);
  config.Actions[0].FilterCriteria = '<filter><condition attribute="title" operator="eq" value="Allowed"/></filter>';
  options.portal.forms[0].metadata.adx_settings = JSON.stringify(config);
  // The configured action, the record source and the table permission protect the row under a criterion as without one.
  for (const [input, code] of [
    [body('deactivate', { values: { title: 'Forged action' } }), 'FormActionInvalid'],
    [body('deactivate', { actionIndex: 1 }), 'FormActionNotEnabled'],
    [body('deactivate', { recordId: other }), 'FormRecordMismatch'],
  ])
    await assert.rejects(submit(options, input), (error) => error.code === code);
  await assert.rejects(
    submit({ ...options, identity: { id: 'reader', roles: ['Reader'] } }, body('deactivate')),
    (error) => error.status === 403,
  );
  assert.equal((await options.store.get('sample', id, options.identity)).statecode, 0);
  // The record does not match the criterion, and the action runs all the same.
  assert.equal((await submit(options, body('deactivate'))).record.statecode, 1);
  assert.equal((await options.store.get('sample', other, options.identity)).statecode, 0);
  await options.store.update('sample', id, { statecode: 0, statuscode: 10 }, options.identity);
  config.Actions = config.Actions.filter(({ Type }) => Type !== 'DeactivateAction');
  options.portal.forms[0].metadata.adx_settings = JSON.stringify(config);
  await assert.rejects(submit(options, body('deactivate')), (error) => error.code === 'FormActionNotEnabled');
  config.Actions.unshift({ Type: 'DeactivateAction' });
  delete config.Actions[0].FilterCriteria;
  options.portal.forms[0].metadata.adx_settings = JSON.stringify(config);
  options.store.state.mappings.sample.fieldMetadata.statecode.states[1].defaultStatus = 999;
  await assert.rejects(submit(options, body('deactivate')), (error) => error.code === 'FormActionStateUnresolved');
  assert.equal((await options.store.get('sample', id, options.identity)).statecode, 0);
  assert.equal((await options.store.get('sample', other, options.identity)).statecode, 0);
});

// @test-kind contract: local basic form state actions re-evaluate the selected record against the exported FetchXML criterion.
test('basic form state-action filters gate rendering and are rechecked before the update', async () => {
  const options = await fixture(INACTIVE);
  const definition = options.portal.forms[0];
  const authored = JSON.parse(definition.metadata.adx_settings);
  const filter =
    '<fetch><entity name="sample"><attribute name="sampleid"/><filter><condition attribute="title" operator="eq" value="Original"/></filter></entity></fetch>';
  for (const action of authored.Actions) action.FilterCriteria = filter;
  definition.metadata.adx_settings = JSON.stringify(authored);
  const render = (row = id, renderOptions = {}) =>
    renderComponent(
      'entityform',
      'Entry',
      {
        identity: options.identity,
        request: { params: { row } },
      },
      { ...options, ...renderOptions },
    );

  const admitted = await render();
  assert.match(
    admitted,
    /data-url="\/__sim\/forms\/entityform\/entry-form\/submit"[^>]*data-pp-form-action="activate" data-pp-action-index="1"/,
  );
  // Deactivate posts to its service with a criterion as without one.
  assert.match(
    admitted,
    /<button class="deactivate-link [^"]*" data-url="\/_services\/action-deactivate\/[^>]*type="button">/,
  );
  for (const hidden of [HIDDEN_DEACTIVATE, HIDDEN_ACTIVATE]) {
    assert.doesNotMatch(admitted, hidden);
    assert.match(await render(other), hidden);
  }
  // Live mode evaluates the criterion through the live read provider (the connected portal) as it reads every row.
  const liveQueries = [];
  const live = (rows) => ({
    get: (entity, key, identity) => options.store.get(entity, key, identity),
    query: (...args) => options.store.query(...args),
    fetchXml: async (xml) => {
      liveQueries.push(xml);
      return { entities: rows };
    },
  });
  assert.match(
    await render(id, { config: { mode: 'live' }, readProvider: live([{ sampleid: id }]) }),
    /deactivate-link/,
  );
  assert.match(await render(id, { config: { mode: 'live' }, readProvider: live([]) }), HIDDEN_DEACTIVATE);
  assert.equal(liveQueries.length, 2);
  assert.match(liveQueries[0], new RegExp(`<condition attribute="sampleid" operator="eq" value="${id}"`));

  await options.store.update('sample', id, { title: 'No longer eligible' }, options.identity);
  await assert.rejects(
    submit(options, body('activate', { actionIndex: 1 })),
    (error) => error.code === 'FormActionNotEnabled' && error.status === 403,
  );
  assert.equal((await options.store.get('sample', id, options.identity)).statecode, 1);
  await options.store.update('sample', id, { title: 'Original' }, options.identity);
  await assert.rejects(
    submit({ ...options, actionFiltersAvailable: false }, body('activate', { actionIndex: 1 })),
    (error) => error.code === 'FormActionFilterUnsupported',
  );
  authored.Actions[1].FilterCriteria = filter.replace('name="sample"', 'name="account"');
  definition.metadata.adx_settings = JSON.stringify(authored);
  await assert.rejects(
    submit(options, body('activate', { actionIndex: 1 })),
    (error) => error.code === 'FormActionFilterUnsupported',
  );
  assert.equal((await options.store.get('sample', id, options.identity)).statecode, 1);
  authored.Actions[1].FilterCriteria = filter;
  definition.metadata.adx_settings = JSON.stringify(authored);
  const done = await submit(options, body('activate', { actionIndex: 1 }));
  assert.equal(done.record.statuscode, 10);
  assert.equal(done.record.title, 'Original');
});

// An activate action filtered by `filter`, a projection without the primary key, renders and saves on the record the
// filter selects only (`id`), never on another one.
async function assertProjectionSelectsRecord(filter) {
  const options = await fixture(INACTIVE);
  const definition = options.portal.forms[0];
  const authored = JSON.parse(definition.metadata.adx_settings);
  authored.Actions[1].FilterCriteria = filter;
  definition.metadata.adx_settings = JSON.stringify(authored);
  const render = (row) =>
    renderComponent('entityform', 'Entry', { identity: options.identity, request: { params: { row } } }, options);
  assert.equal((await render(id)).includes('data-pp-form-action="activate"'), true);
  assert.equal(HIDDEN_ACTIVATE.test(await render(id)), false);
  assert.equal(HIDDEN_ACTIVATE.test(await render(other)), true);
  await assert.rejects(
    submit(options, body('activate', { recordId: other, query: { row: other } })),
    (error) => error.code === 'FormActionNotEnabled',
  );
  const saved = await submit(options, body('activate'));
  assert.equal(saved.recordId, id);
  assert.equal(saved.record.statecode, 0);
  assert.equal((await options.store.get('sample', other, options.identity)).statecode, 1);
}

// @test-kind contract: a filtered state action binds the record before applying a distinct authored projection.
test('distinct form-action projections can omit the primary key and still filter the selected record', () =>
  assertProjectionSelectsRecord(
    '<fetch distinct="true"><entity name="sample"><attribute name="title"/><filter><condition attribute="title" operator="eq" value="Original"/></filter></entity></fetch>',
  ));

// @test-kind contract: a filtered state action reads the record key whatever the authored projection selects; the portal's permission-trimmed read is distinct by default and returns only selected columns.
test('form-action projections without the primary key render and save the action on the matching record', () =>
  assertProjectionSelectsRecord(
    '<fetch><entity name="sample"><attribute name="title"/><filter><condition attribute="title" operator="eq" value="Original"/></filter></entity></fetch>',
  ));

// @test-kind contract: this same-table action subset refuses group and aggregate projections and other operation kinds.
test('native state filters fail closed before evaluating unqualified query or action types', async () => {
  const fetchXml = () => assert.fail('unsupported filters must not call the provider');
  const scope = { entity: 'sample', idColumn: 'sampleid', recordId: id, readProvider: { fetchXml } };
  for (const action of [
    {
      Type: 'DeactivateAction',
      FilterCriteria:
        '<fetch aggregate="true"><entity name="sample"><attribute name="title" alias="count" aggregate="count"/></entity></fetch>',
    },
    { Type: 'DeleteAction', FilterCriteria: '<fetch><entity name="sample" /></fetch>' },
  ])
    await assert.rejects(
      nativeFormActionApplies(action, scope),
      (error) => error.code === 'FormActionFilterUnsupported',
    );
});

// @test-kind unproven: local model (the request is recorded for Delete and Deactivate only): the request of an Activate action with a bare <filter> criterion reads it as a filter on the form table, one with an aggregate criterion is refused; the button is shown for both, with a diagnostic
test('the request of Activate under a bare filter or an aggregate criterion stays refused although the button is shown', async () => {
  const options = await fixture(INACTIVE);
  const definition = options.portal.forms[0];
  const authored = JSON.parse(definition.metadata.adx_settings);
  const setCriterion = (criterion) => {
    authored.Actions[1].FilterCriteria = criterion;
    definition.metadata.adx_settings = JSON.stringify(authored);
  };
  const diagnostics = [];
  const render = (row) =>
    renderComponent(
      'entityform',
      'Entry',
      { identity: options.identity, request: { params: { row } } },
      { ...options, diagnostic: (entry) => diagnostics.push(entry) },
    );
  setCriterion(' <filter type="and"><condition attribute="title" operator="eq" value="Original"/></filter>');
  for (const row of [id, other]) {
    const html = await render(row);
    assert.match(html, /data-pp-form-action="activate"/);
    assert.doesNotMatch(html, HIDDEN_ACTIVATE);
  }
  assert.match(diagnostics.at(-1).message, /a filter without a fetch.*Its request is still refused/);
  diagnostics.length = 0;
  await assert.rejects(
    submit(options, body('activate', { recordId: other, query: { row: other } })),
    (error) => error.code === 'FormActionNotEnabled',
  );
  assert.equal((await submit(options, body('activate'))).record.statecode, 0);
  await options.store.update('sample', id, INACTIVE, options.identity);

  setCriterion(
    '<fetch aggregate="true"><entity name="sample"><attribute name="sampleid" alias="rows" aggregate="count"/><filter><condition attribute="title" operator="eq" value="Original"/></filter></entity></fetch>',
  );
  const aggregated = await render(id);
  assert.match(aggregated, /data-pp-form-action="activate"/);
  assert.doesNotMatch(aggregated, HIDDEN_ACTIVATE);
  assert.deepEqual(
    diagnostics.map(({ code, action }) => [code, action]),
    [['FORM_ACTION_FILTER_UNRESOLVED', 'ActivateAction']],
  );
  assert.match(diagnostics[0].message, /aggregate or grouped FetchXML criterion/);
  await assert.rejects(
    submit(options, body('activate')),
    (error) => error.code === 'FormActionFilterUnsupported' && error.status === 403,
  );
  assert.equal((await options.store.get('sample', id, options.identity)).statecode, 1);
});

// @test-kind contract: a connected portal is asked for a criterion through its Web API, with the key as the only column and no aggregate
test('the criterion query for a connected portal reads the key of the matching row', () => {
  const filters = '<filter type="and"><condition attribute="title" operator="eq" value="Original" /></filter>';
  assert.equal(
    connectedCriterionFetchXml(
      `<fetch mapping="logical" version="1.0" aggregate="true"><entity name="sample"><no-attrs />${filters}</entity></fetch>`,
      'sampleid',
    ),
    `<fetch mapping="logical" version="1.0"><entity name="sample"><attribute name="sampleid" />${filters}</entity></fetch>`,
  );
});

// @test-kind contract: in live mode a filtered action's request re-evaluates its criterion through the live read provider
test('a filtered state action in live mode is rechecked through the live read provider before the update', async () => {
  const options = await fixture(INACTIVE);
  const definition = options.portal.forms[0];
  const authored = JSON.parse(definition.metadata.adx_settings);
  authored.Actions[1].FilterCriteria =
    '<fetch><entity name="sample"><filter><condition attribute="title" operator="eq" value="Original"/></filter></entity></fetch>';
  definition.metadata.adx_settings = JSON.stringify(authored);
  const queries = [];
  const live = (rows) => ({
    get: (entity, key, identity) => options.store.get(entity, key, identity),
    query: (...args) => options.store.query(...args),
    fetchXml: async (xml) => {
      queries.push(xml);
      return { entities: rows };
    },
  });
  await assert.rejects(
    submit({ ...options, readProvider: live([]) }, body('activate', { actionIndex: 1 })),
    (error) => error.code === 'FormActionNotEnabled',
  );
  const done = await submit(
    { ...options, readProvider: live([{ sampleid: id }]) },
    body('activate', { actionIndex: 1 }),
  );
  assert.equal(done.record.statecode, 0);
  assert.ok(queries.length >= 2);
  for (const xml of queries) assert.match(xml, new RegExp(`attribute="sampleid" operator="eq" value="${id}"`));
});

// @test-kind security: a filtered form action fails closed without a read provider that can evaluate its criterion (live mode with no live FetchXML reads): it is hidden with a diagnostic, its request is refused and nothing is written
test('a filtered state action without a FetchXML read provider is hidden and refused in live mode', async () => {
  const options = await fixture(INACTIVE);
  const definition = options.portal.forms[0];
  const authored = JSON.parse(definition.metadata.adx_settings);
  const criterion =
    '<fetch><entity name="sample"><filter><condition attribute="title" operator="eq" value="Original"/></filter></entity></fetch>';
  for (const action of authored.Actions) action.FilterCriteria = criterion;
  definition.metadata.adx_settings = JSON.stringify(authored);
  // A live read provider that reads records but cannot run FetchXML.
  const readProvider = {
    get: (entity, key, identity) => options.store.get(entity, key, identity),
    query: (...args) => options.store.query(...args),
  };
  const diagnostics = [];
  const html = await renderComponent(
    'entityform',
    'Entry',
    { identity: options.identity, request: { params: { row: id } } },
    { ...options, config: { mode: 'live' }, readProvider, diagnostic: (entry) => diagnostics.push(entry) },
  );
  assert.doesNotMatch(html, /activate-link/);
  assert.deepEqual(
    diagnostics.map(({ code, action }) => [code, action]),
    [
      ['FORM_ACTION_FILTER_UNRESOLVED', 'DeactivateAction'],
      ['FORM_ACTION_FILTER_UNRESOLVED', 'ActivateAction'],
    ],
  );
  await assert.rejects(
    submit({ ...options, readProvider }, body('activate', { actionIndex: 1 })),
    (error) => error.code === 'FormActionFilterUnsupported',
  );
  const stored = await options.store.get('sample', id, options.identity);
  assert.deepEqual([stored.statecode, stored.statuscode, stored.title], [1, 30, 'Original']);
  // The request of Deactivate asks no criterion; the table permission decides.
  await assert.rejects(
    submit({ ...options, readProvider, identity: { id: 'reader', roles: ['Reader'] } }, body('deactivate')),
    (error) => error.status === 403,
  );
});

// @test-kind security: a current-user action cannot replace its target with a different contact.
test('native current-user actions cannot select another contact even with broad table grants', async () => {
  const options = await fixture();
  options.portal.forms[0].metadata.adx_entitysourcetype = 756150002;
  options.identity.contactId = id;
  await assert.rejects(
    submit(options, body('deactivate', { recordId: other, query: { row: other } })),
    (error) => error.code === 'FormRecordMismatch',
  );
  assert.equal((await submit(options, body('deactivate'))).recordId, id);
});

// @test-kind contract: invalid native action configuration gives explicit local render and write errors.
test('malformed exported native action settings fail explicitly before rendering or writing', async () => {
  const options = await fixture();
  for (const settings of [null, [], { Actions: null }, { Actions: {} }, { Actions: [null] }, { Actions: [{}] }]) {
    options.portal.forms[0].metadata.adx_settings = JSON.stringify(settings);
    await assert.rejects(
      submit(options, body('deactivate')),
      (error) => error.code === 'FormActionConfigurationInvalid',
    );
    await assert.rejects(
      renderComponent('entityform', 'Entry', { identity: options.identity, request: { params: { row: id } } }, options),
      (error) => error.code === 'FormActionConfigurationInvalid',
    );
  }
  assert.equal((await options.store.get('sample', id, options.identity)).statecode, 0);
});

// @test-kind compatibility: the rendered state action buttons retain the platform client markup.
test('native rendering keeps state action-only forms and does not invent unresolved action controls', async () => {
  const options = await fixture(),
    diagnostics = [];
  const render = () =>
    renderComponent(
      'entityform',
      'Entry',
      { identity: options.identity, request: { url: `http://localhost/form/?row=${id}`, params: { row: id } } },
      { ...options, diagnostic: (item) => diagnostics.push(item) },
    );
  // The platform's action bar (entityform.js): both state buttons render as button.*-link with
  // the inapplicable one hidden by the app bundle (lib/platform-app-compat.js); no postback inputs
  // and no invented submit button.
  const active = await render();
  assert.match(
    active,
    /<button class="deactivate-link btn btn-default btn" data-url="\/_services\/action-deactivate\/[^"]*"[^>]*>Close entry<\/button>/,
  );
  assert.match(
    active,
    /<button class="activate-link btn btn-default btn" data-url="\/_services\/action-activate\/[^"]*" href="[^"]*" type="button">Reopen entry<\/button>/,
  );
  assert.doesNotMatch(active, /id="(?:ActivateButton|DeactivateButton|UpdateButton)"/);
  await submit(options, body('deactivate'));
  const inactive = await render();
  assert.match(
    inactive,
    /<button class="activate-link btn btn-default btn" data-url="\/_services\/action-activate\/[^"]*"[^>]*>Reopen entry<\/button>/,
  );
  assert.match(
    inactive,
    /<button class="deactivate-link btn btn-default btn" data-url="\/_services\/action-deactivate\/[^"]*" href="[^"]*" type="button">Close entry<\/button>/,
  );
  assert.doesNotMatch(inactive, /id="(?:ActivateButton|DeactivateButton|UpdateButton)"/);
  assert.deepEqual(
    diagnostics.filter((item) => item.code === 'FORM_ACTION_UNSUPPORTED'),
    [],
  );
});
