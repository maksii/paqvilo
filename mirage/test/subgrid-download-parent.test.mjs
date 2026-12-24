// @test-kind security: a subgrid shows no rows to a visitor who may not read the row of its form, so its downloads refuse them as its data request does; invented rows and names
import test from 'node:test';
import assert from 'node:assert/strict';
import { VISITOR, WEBSITE, grant, id, joinedViewSite, view } from './support/joined-view-site.mjs';

const refs = view('', { columns: ['x_name'] });
const SERVICES = ['entity-subgrid-data.json', 'download-as-csv', 'download-as-excel'];

/** The answers of the data request and of both downloads of a subgrid, with the configuration of a form read before `change`. */
async function answers(t, { item, change }) {
  const { app, get } = await joinedViewSite(t, {
    subgrids: { Refs: { view: refs, relationship: 'x_item_refs' } },
    edit(state) {
      if (!item) return;
      state.permissions[state.permissions.findIndex(({ entity }) => entity === 'x_item')] = item;
      state.mappings.x_item.fields.x_visitor = { dataverseType: 'lookup', targets: ['contact'] };
      state.tables.x_item[0].x_visitor = { id: VISITOR, logical_name: 'contact' };
    },
  });
  const html = (await get(`/item/?id=${id('11')}`)).body;
  const encoded = /data-view-layouts="([^"]*)"/.exec(html.slice(html.indexOf('id="Refs"')))[1];
  const [layout] = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
  await app.store.transact(() => change?.(app.store.state));
  const { cookieHeader: cookie } = app.signIn(VISITOR, { roles: ['Member'] });
  const found = {};
  for (const service of SERVICES) {
    const response = await fetch(`${app.url}/_services/${service}/${WEBSITE}`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', __RequestVerificationToken: app.portalToken },
      body: JSON.stringify({
        base64SecureConfiguration: layout.Base64SecureConfiguration,
        page: 1,
        pageSize: 10,
        viewName: 'Refs',
        columns: [{ LogicalName: 'x_name', Name: 'x_name', Type: 0 }],
      }),
    });
    found[service] = { status: response.status, body: await response.json() };
  }
  return found;
}

test('the downloads of a subgrid answer a visitor who may read the row of the form', async (t) => {
  const found = await answers(t, {});
  assert.equal(found['entity-subgrid-data.json'].body.Records.length, 3);
  for (const service of SERVICES.slice(1)) assert.ok(found[service].body.sessionKey, service);
});

test('the downloads of a subgrid refuse a visitor without a Read permission for the table of the form', async (t) => {
  const found = await answers(t, {
    change: ({ permissions }) => {
      permissions.find(({ entity }) => entity === 'x_item').operations = ['update'];
    },
  });
  for (const service of SERVICES) assert.equal(found[service].status, 403, service);
});

test('the downloads of a subgrid refuse a visitor whose permission does not reach the row of the form', async (t) => {
  const found = await answers(t, {
    item: grant('item', 'x_item', 'contact', { field: 'x_visitor' }),
    change: ({ tables }) => {
      tables.x_item[0].x_visitor = { id: id('0d'), logical_name: 'contact' };
    },
  });
  for (const service of SERVICES) assert.equal(found[service].status, 403, service);
});

test('the downloads of a subgrid deny access when the row of the form is gone', async (t) => {
  const found = await answers(t, {
    change: ({ tables }) => {
      tables.x_item = [];
    },
  });
  for (const service of SERVICES)
    assert.deepEqual(found[service], { status: 200, body: { AccessDenied: true } }, service);
});
