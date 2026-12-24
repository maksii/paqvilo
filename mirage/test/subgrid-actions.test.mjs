// @test-kind unproven: a local model of the platform's native grid services, actions and filters; no capture is linked to these assertions
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore } from '../lib/data.mjs';
import { renderComponent } from '../lib/platform.mjs';
import { deletePortalSubgridRecord, subgridActionApplies, subgridActionUrl } from '../lib/subgrid-actions.mjs';
import { subgridModel, gridData, formCells } from '../lib/native-services.mjs';
import {
  model,
  simulatorFixture,
  parentId,
  otherParentId,
  pendingId,
  acceptedId,
  foreignId,
} from './fixtures/subgrid.mjs';
import { signInHeaders } from '../testing/session.mjs';
import { SCENARIO_HANG_GUARD_MS } from '../../test/helpers/bounded-command.mjs';

const layoutsOf = (html) => {
  const start = html.indexOf('class="entity-grid subgrid');
  const encoded = /data-view-layouts="([^"]*)"/.exec(html.slice(start))[1];
  return JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
};

test('configured native dataset PCF without an exported control binding is diagnosed and keeps the native grid', async () => {
  const { portal, schemas, state } = model(),
    store = await new DataStore({ state }).init(),
    diagnostics = [],
    hosted = [];
  portal.records[0].adx_type = 100000003;
  portal.records[0].kind = 'basicformmetadata';
  portal.records[0].adx_controlstyle = 756150001;
  // The specific unsupported reason: the fixture exports no custom control for the subgrid cell and no grid control
  // for the list table, so no component is resolved and the PCF host is never asked to render.
  const codeComponent = (request) => {
    hosted.push(request);
    return '<div data-pcf-schema="unexpected"></div>';
  };
  assert.equal(
    formCells(schemas.parent).find((cell) => cell.id === 'Children').codeComponent,
    undefined,
    'the fixture subgrid cell must not export a custom control',
  );
  const context = {
    request: { url: 'http://localhost/?id=' + parentId, params: { id: parentId } },
    user: state.simulator.identity,
  };
  const html = await renderComponent('entityform', 'Parent', context, {
    portal,
    store,
    schemas,
    codeComponent,
    diagnostic: (entry) => diagnostics.push(entry),
  });
  assert.match(
    html,
    /Subgrid Children uses a configured dataset code component. No supported exported view binding is available locally; the native grid below is a fallback./,
  );
  assert.ok(diagnostics.some((entry) => entry.code === 'PCF_NATIVE_DATASET_UNSUPPORTED' && entry.grid === 'Children'));
  assert.match(html, /data-ref-id="11111111-1111-1111-1111-111111111111"/);
  assert.doesNotMatch(html, /data-pcf-schema|pcf-host.js/);
  portal.lists = [
    { id: 'children-list', name: 'Children list', entityName: 'child', metadata: { adx_iscodecomponent: true } },
  ];
  schemas['children-list'] = { entity: 'child', fields: [{ name: 'name' }] };
  const list = await renderComponent(
    'entitylist',
    'Children list',
    { ...context, key: 'Children list' },
    {
      portal,
      store,
      schemas,
      codeComponent,
      args: { key: 'Children list' },
      diagnostic: (entry) => diagnostics.push(entry),
    },
  );
  assert.match(
    list.html,
    /List Children list uses a configured dataset code component. No supported exported view binding is available locally; the native grid below is a fallback./,
  );
  assert.doesNotMatch(list.html, /not implemented locally/);
  assert.ok(
    diagnostics.some(
      (entry) =>
        entry.component === 'entitylist' &&
        entry.code === 'PCF_NATIVE_DATASET_UNSUPPORTED' &&
        entry.list === 'children-list',
    ),
  );
  assert.match(list.html, /class="entity-grid entitylist"[^>]*data-selected-view="children-list"/);
  assert.doesNotMatch(list.html, /data-pcf-schema|pcf-host.js/);
  assert.deepEqual(hosted, [], 'no PCF host is requested for an unbound native dataset');
});

test('subgrid quick search derives from the exported form control and filters related rows only', async () => {
  const { portal, schemas, state } = model();
  const cell = formCells(schemas.parent).find((cell) => cell.id === 'Children');
  cell.searchEnabled = true;
  cell.recordsPerPage = 4;
  const store = await new DataStore({ state }).init(),
    identity = state.simulator.identity;
  const html = await renderComponent(
    'entityform',
    'Parent',
    { request: { url: 'http://localhost/?id=' + parentId, params: { id: parentId } }, user: identity },
    { portal, store, schemas },
  );
  const [layout] = layoutsOf(html);
  assert.equal(layout.Configuration.Search.Enabled, true);
  assert.equal(layout.Configuration.PageSize, 4);
  const grid = subgridModel({
    portal,
    schemas,
    metadata: {},
    store,
    kind: 'entityform',
    formId: 'parent',
    gridId: 'Children',
  });
  const data = await gridData(
    grid,
    { page: 1, pageSize: 4, search: 'Pend' },
    {
      portal,
      store,
      readProvider: store,
      identity,
      metadata: {},
      config: { mode: 'local' },
      secure: { t: 'subgrid', parent: parentId, view: grid.views[0].id },
    },
  );
  assert.deepEqual(
    data.Records.map((record) => record.Id),
    [pendingId],
  );
  cell.searchEnabled = false;
  assert.equal(
    subgridModel({ portal, schemas, metadata: {}, store, kind: 'entityform', formId: 'parent', gridId: 'Children' })
      .search.enabled,
    false,
  );
});

test('a many-to-many subgrid uses the declared parent navigation without a reverse navigation', async () => {
  const { portal, schemas, state } = model();
  state.mappings.parent.relationships.children = {
    entity: 'child',
    from: 'parentkey',
    to: 'childkey',
    many: true,
    intersect: { entity: 'parent_child', from: 'parentref', to: 'childref' },
  };
  state.mappings.parent_child = { entitySet: 'parent_children', idColumn: 'linkid', intersect: true };
  state.tables.parent_child = [
    { linkid: 'first', parentref: parentId, childref: acceptedId },
    { linkid: 'second', parentref: otherParentId, childref: foreignId },
  ];
  state.permissions.push({
    id: 'reader-child',
    entity: 'child',
    roles: ['Reader'],
    scope: 'global',
    operations: ['read'],
  });
  const store = await new DataStore({ state }).init();
  const grid = subgridModel({
    portal,
    schemas,
    metadata: {},
    store,
    kind: 'entityform',
    formId: 'parent',
    gridId: 'Children',
  });
  const request = { page: 1, pageSize: 10 };
  let gridFetch;
  const context = {
    portal,
    store,
    readProvider: {
      fetchXml: (xml, identity, options) => {
        // The first read is the grid's; the criterion queries of its row actions follow.
        gridFetch ??= xml;
        return store.fetchXml(xml, identity, options);
      },
    },
    identity: state.simulator.identity,
    metadata: {},
    config: { mode: 'local' },
    secure: { t: 'subgrid', parent: parentId, view: grid.views[0].id },
  };
  const { Records } = await gridData(grid, request, context);
  assert.deepEqual(
    Records.map((record) => record.Id),
    [acceptedId],
  );
  assert.deepEqual(store.fetchXml(gridFetch, context.identity).entities, []);
  const childOnly = await gridData(grid, request, { ...context, identity: { id: 'reader', roles: ['Reader'] } });
  assert.deepEqual(childOnly.Records, []);

  const { relationship } = grid;
  await assert.rejects(
    gridData(
      { ...grid, relationship: { ...relationship, intersect: { ...relationship.intersect, from: '' } } },
      request,
      context,
    ),
    (error) => error.code === 'SUBGRID_RELATIONSHIP_REQUIRED',
  );
});

test('exported grid redirects, labels and row filters retain source actions and declared permissions', async () => {
  const { portal, schemas, state } = model(),
    store = await new DataStore({ state }).init(),
    identity = state.simulator.identity;
  const html = await renderComponent(
    'entityform',
    'Parent',
    { request: { url: 'http://localhost/?id=' + parentId, params: { id: parentId } }, user: identity },
    { portal, store, schemas },
  );
  // Native subgrid shell: relationship reference attributes and configuration-only layouts.
  assert.match(
    html,
    new RegExp(
      '<div id="Children" class="subgrid"><div class="entity-grid subgrid" [^>]*data-ref-entity="parent" data-ref-id="' +
        parentId +
        '" data-ref-rel="children"',
    ),
  );
  assert.doesNotMatch(html, /Pending child|Accepted child|Foreign child/);
  const [layout] = layoutsOf(html);
  const create = layout.Configuration.ViewActionLinks[0];
  // A web-page create target keeps its redirect URL; the client appends refentity/refid/refrel.
  assert.deepEqual(
    [create.Type, create.Target, create.URL.PathWithQueryString, create.Label],
    [3, 1, '/add/', '<svg data-source-icon></svg>Add child'],
  );
  assert.equal(layout.Columns.find((column) => column.LogicalName === 'name').Name, 'Child name');
  assert.deepEqual(
    layout.Configuration.ItemActionLinks.map((action) => [action.Type, action.Label, action.EntityForm?.Id ?? null]),
    [
      [2, 'Notify', 'notify'],
      [4, 'Remove', null],
    ],
  );
  assert.equal(layout.Columns.at(-1).LogicalName, 'col-action');
  // Rows and per-row action filters come from the native subgrid data service.
  const grid = subgridModel({
    portal,
    schemas,
    metadata: {},
    store,
    kind: 'entityform',
    formId: 'parent',
    gridId: 'Children',
  });
  const data = await gridData(
    grid,
    { page: 1, pageSize: 10, sortExpression: '' },
    {
      portal,
      store,
      readProvider: store,
      identity,
      metadata: {},
      config: { mode: 'local' },
      secure: { t: 'subgrid', parent: parentId, view: grid.views[0].id },
    },
  );
  assert.deepEqual(data.Records.map((record) => record.Id).sort(), [pendingId, acceptedId].sort());
  assert.ok(data.Records.every((record) => record.CanRead && record.CanWrite && record.CanDelete));
  assert.equal(data.DisabledItemActionLinks.length, 2);
  assert.ok(data.DisabledItemActionLinks.every((entry) => entry.EntityId === acceptedId));
  assert.deepEqual(
    new Set(data.DisabledItemActionLinks.map((entry) => entry.LinkUniqueId)),
    new Set(layout.Configuration.ItemActionLinks.map((action) => action.FilterCriteriaId)),
  );
  const name = data.Records[0].Attributes.find((attribute) => attribute.Name === 'name');
  assert.equal(name.Type, 'System.String');
  assert.throws(
    () =>
      subgridActionUrl({ RedirectUrl: 'javascript:alert(1)' }, { portal, parentId, requestUrl: 'http://localhost/' }),
    (e) => e.code === 'SUBGRID_REDIRECT_INVALID',
  );
});

test('native grid deletes reject unrelated rows and denied identities, and do not ask the action filter', async () => {
  const { portal, schemas, state } = model(),
    store = await new DataStore({ state }).init(),
    identity = state.simulator.identity;
  const options = { portal, store, schemas, identity };
  await assert.rejects(
    deletePortalSubgridRecord('entityform', 'parent', 'Children', foreignId, { parentId }, options),
    (e) => e.code === 'SubgridRowNotRelated',
  );
  await assert.rejects(
    deletePortalSubgridRecord('entityform', 'parent', 'Other', pendingId, { parentId }, options),
    (e) => e.code === 'SubgridNotBound',
  );
  await assert.rejects(
    deletePortalSubgridRecord(
      'entityform',
      'parent',
      'Children',
      pendingId,
      { parentId },
      { ...options, identity: { roles: [] } },
    ),
    (e) => e.status === 403,
  );
  assert.equal(store.snapshot().tables.child.length, 3);
  assert.deepEqual(
    await deletePortalSubgridRecord('entityform', 'parent', 'Children', pendingId, { parentId }, options),
    { deleted: true, id: pendingId },
  );
  assert.equal(store.snapshot().tables.child.length, 2);
  // Its status does not fit the filter of the action, which only hides the button.
  await deletePortalSubgridRecord('entityform', 'parent', 'Children', acceptedId, { parentId }, options);
  assert.equal(store.snapshot().tables.child.length, 1);
});

// Hang guard only: it drives a runtime, the CLI or child processes through this file's fixtures; on a loaded slow host that is slow, not hung.
test(
  'HTTP native grid services enforce CSRF, declared actions and relationship scope independent of Web API settings',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const app = await simulatorFixture(t);
    // Portal requests are signed in explicitly as the fixture's Editor persona.
    const session = signInHeaders(app, 'editor', { roles: ['Editor'] });
    const page = await (await fetch(app.url + '/?id=' + parentId, { headers: session })).text();
    const secure = layoutsOf(page)[0].Base64SecureConfiguration;
    const call = (action, body, headers = { __RequestVerificationToken: app.csrf }) =>
      fetch(app.url + '/_services/' + action + '/site', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
          ...session,
          ...headers,
        },
        body: JSON.stringify(body),
      });
    assert.equal((await fetch(app.url + '/_api/children')).status, 404);
    const request = {
      base64SecureConfiguration: secure,
      sortExpression: '',
      search: '',
      page: 1,
      pageSize: 10,
      pagingCookie: '',
      filter: null,
      metaFilter: null,
      nlSearchFilter: '',
      timezoneOffset: 0,
      customParameters: [],
    };
    assert.equal((await call('entity-subgrid-data.json', request, {})).status, 403);
    let response = await call('entity-subgrid-data.json', request);
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.deepEqual(Object.keys(data), [
      'MoreRecords',
      'Records',
      'ItemCount',
      'PageCount',
      'PageNumber',
      'PageSize',
      'NextPagePagingCookie',
      'ViewConfiguration',
      'CompleteViewLayout',
      'CreateActionMetadata',
      'DisabledItemActionLinks',
    ]);
    assert.deepEqual(
      [data.ItemCount, data.PageCount, data.PageNumber, data.PageSize, data.MoreRecords],
      [2, 1, 1, 10, false],
    );
    // Without read on the subgrid table the service answers AccessDenied with the page no-cache policy (live subgrid service; list grids answer private).
    const before = app.store.snapshot();
    const revoked = structuredClone(before);
    revoked.permissions = revoked.permissions.filter((rule) => rule.entity !== 'child');
    await app.store.replaceState(revoked);
    const denied = await call('entity-subgrid-data.json', request);
    assert.deepEqual(
      [denied.status, denied.headers.get('cache-control'), denied.headers.get('pragma'), denied.headers.get('expires')],
      [200, 'no-cache, no-store, must-revalidate', 'no-cache', '-1'],
    );
    assert.deepEqual(await denied.json(), { AccessDenied: true });
    await app.store.replaceState(before);
    // The configuration is opaque and signed; a tampered blob or another endpoint kind is refused.
    response = await call('entity-subgrid-data.json', {
      ...request,
      base64SecureConfiguration: Buffer.from('{"t":"subgrid","w":"site"}.forged').toString('base64'),
    });
    assert.equal(response.status, 403);
    response = await call('entity-grid-data.json', request);
    assert.equal(response.status, 403);
    const remove = (id, headers) =>
      call('entity-grid-delete', { LogicalName: 'child', Id: id, base64SecureConfiguration: secure }, headers);
    // Without the token the service answers the error page (recorded 2026-12-24 on a Power Pages site, two runs).
    assert.equal((await remove(pendingId, {})).status, 500);
    assert.equal(app.store.snapshot().tables.child.length, 3);
    assert.equal((await remove(foreignId)).status, 403);
    assert.equal(app.store.snapshot().tables.child.length, 3);
    assert.equal((await remove(pendingId)).status, 204);
    assert.equal(app.store.snapshot().tables.child.length, 2);
  },
);

test('advanced grid actions bind the selected exported step and live deletes use upstream reads without local mutations', async () => {
  const { portal, schemas, state } = model(),
    store = await new DataStore({ state }).init(),
    identity = state.simulator.identity;
  portal.advancedForms = [{ id: 'wizard', name: 'Wizard' }];
  portal.records[0].adx_webformstep = 'selected';
  delete portal.records[0].adx_entityform;
  schemas.wizard = {
    initialStepId: 'selected',
    steps: [
      { ...schemas.parent, stepId: 'selected' },
      { entity: 'parent', stepId: 'other', fields: [] },
    ],
  };
  const calls = [],
    upstream = {
      get: async (entity, id, user) => {
        calls.push({ operation: 'get', entity, id, user });
        return entity === 'parent'
          ? { parentkey: parentId }
          : { childkey: pendingId, parentlookup: parentId, status: 2 };
      },
      fetchXml: async (xml, user) => {
        calls.push({ operation: 'fetchXml', xml, user });
        return { entities: [{ childkey: pendingId }] };
      },
    };
  const writeProvider = { delete: async (entity, id, user) => calls.push({ operation: 'delete', entity, id, user }) };
  const options = { portal, store, schemas, identity, readProvider: upstream, writeProvider };
  await assert.rejects(
    deletePortalSubgridRecord('webform', 'wizard', 'Children', pendingId, { parentId, stepId: 'other' }, options),
    (e) => e.code === 'SubgridNotBound',
  );
  assert.equal(calls.length, 0);
  await deletePortalSubgridRecord(
    'webform',
    'wizard',
    'Children',
    pendingId,
    { parentId, stepId: 'selected' },
    options,
  );
  assert.equal(calls.at(-1).operation, 'delete');
  assert.equal(calls.at(-1).entity, 'child');
  assert.equal(calls.at(-1).id, pendingId);
  assert.ok(calls.every((call) => call.user === identity));
  assert.equal(store.snapshot().tables.child.length, 3);
});

test('native grid action filters use the current exported website context', async () => {
  const { portal, state, settings } = model();
  state.tables.child[0].site = 'site';
  settings.ItemActions[1].FilterCriteria = settings.ItemActions[1].FilterCriteria.replace(
    '<filter>',
    '<filter><condition attribute="site" operator="eq" uitype="adx_website" value="source-design-placeholder"/>',
  );
  const store = await new DataStore({ state }).init();
  const applies = await subgridActionApplies(settings.ItemActions[1], {
    entity: 'child',
    idColumn: 'childkey',
    recordId: pendingId,
    readProvider: store,
    identity: state.simulator.identity,
    context: { website: portal.website },
  });
  assert.equal(applies, true);
});

// @test-kind contract: a grid action filter reads the row key whatever the authored projection selects; the portal's permission-trimmed read is distinct by default and returns only selected columns.
test('native grid action filters that select other columns than the key still admit the matching row', async () => {
  for (const projection of [
    '<attribute name="name"/>',
    '<attribute name="childkey" alias="key"/><attribute name="name"/>',
  ]) {
    const { state, settings } = model();
    settings.ItemActions[1].FilterCriteria = settings.ItemActions[1].FilterCriteria.replace(
      '<entity name="child">',
      `<entity name="child">${projection}`,
    );
    const store = await new DataStore({ state }).init();
    const applies = (recordId) =>
      subgridActionApplies(settings.ItemActions[1], {
        entity: 'child',
        idColumn: 'childkey',
        recordId,
        readProvider: store,
        identity: state.simulator.identity,
      });
    assert.deepEqual([await applies(acceptedId), await applies(pendingId)], [false, true], projection);
  }
});

test('a subgrid without a relationship lists its whole view with no parent filter', async () => {
  const { portal, schemas, state } = model();
  const cell = formCells(schemas.parent).find((cell) => cell.id === 'Children');
  cell.relationship = '';
  const store = await new DataStore({ state }).init(),
    identity = state.simulator.identity;
  const grid = subgridModel({
    portal,
    schemas,
    metadata: {},
    store,
    kind: 'entityform',
    formId: 'parent',
    gridId: 'Children',
  });
  assert.equal(grid.relationship, null);
  const data = await gridData(
    grid,
    { page: 1, pageSize: 10, search: '' },
    {
      portal,
      store,
      readProvider: store,
      identity,
      metadata: {},
      config: { mode: 'local' },
      secure: { t: 'subgrid', parent: parentId, view: grid.views[0].id },
    },
  );
  // The foreign child (another parent) is listed too: no parent filter applies.
  assert.ok(
    data.Records.some((record) => record.Id === foreignId),
    JSON.stringify(data.Records.map((record) => record.Id)),
  );
});

// @test-kind security+unproven: a subgrid's delete is not recorded; like the recorded delete service it asks no criterion, so the Delete right alone protects the row, with the refusals recorded for that service
test('a subgrid delete removes no row that the visitor may not delete, whatever the criterion of the button says', async (t) => {
  const refusal = {
    Message: 'Permission Denied. You do not have the appropriate Table Permissions to delete this record.',
  };
  // The visitor deletes the children of the own contact only, and reads the others or not at all. The row that the
  // criterion matches is another's.
  for (const others of ['readable', 'out of reach']) {
    const app = await simulatorFixture(t, {
      edit: (state) => {
        state.tables.child[0].owner = 'somebody';
        state.tables.child[1].owner = 'editor';
        const child = state.permissions.find(({ entity }) => entity === 'child');
        const own = { ...child, id: 'own-child', scope: 'contact', field: 'owner', operations: ['read', 'delete'] };
        if (others === 'readable') state.permissions.push(own);
        child.operations = ['read'];
        if (others !== 'readable') Object.assign(child, own, { id: child.id });
      },
    });
    const session = signInHeaders(app, 'editor', { roles: ['Editor'] });
    const page = await (await fetch(app.url + '/?id=' + parentId, { headers: session })).text();
    const secure = layoutsOf(page)[0].Base64SecureConfiguration;
    const remove = (id, headers = session) =>
      fetch(app.url + '/_services/entity-grid-delete/site', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-requested-with': 'XMLHttpRequest',
          __RequestVerificationToken: app.csrf,
          ...headers,
        },
        body: JSON.stringify({ LogicalName: 'child', Id: id, base64SecureConfiguration: secure }),
      });
    const rows = () => app.store.tableRows('child').map((row) => row.childkey);
    const contact = await remove(pendingId);
    assert.deepEqual([contact.status, await contact.json()], [403, refusal], others);
    // A visitor who is not signed in gets the refusal as 200 with the status in the header.
    const visitor = await remove(pendingId, {});
    assert.deepEqual([visitor.status, await visitor.json()], [200, refusal], others);
    assert.equal(JSON.parse(visitor.headers.get('x-responded-json')).status, 403, others);
    assert.deepEqual(rows(), [pendingId, acceptedId, foreignId], others);
    assert.equal((await remove(acceptedId)).status, 204, others);
    assert.deepEqual(rows(), [pendingId, foreignId], others);
  }
});

// @test-kind unproven: a subgrid without a relationship lists its whole view, so a delete on it names no parent; no capture
test('a delete on a subgrid without a relationship removes the row of its view', async () => {
  const { portal, schemas, state } = model();
  formCells(schemas.parent).find((cell) => cell.id === 'Children').relationship = '';
  const store = await new DataStore({ state }).init(),
    identity = state.simulator.identity;
  await deletePortalSubgridRecord(
    'entityform',
    'parent',
    'Children',
    foreignId,
    {},
    { portal, store, schemas, identity },
  );
  assert.deepEqual(
    store.snapshot().tables.child.map((row) => row.childkey),
    [pendingId, acceptedId],
  );
});
