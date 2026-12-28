// The paging cookies and next links of a visitor whose query a RetrieveMultiple step orders by a column that the visitor
// reads masked or not at all: Liquid fetchxml, the portal Web API with fetchXml and with $orderby. Invented schema and values.
// @test-kind security: no cookie or next link of a visitor holds the stored value of a column the visitor may not see; not recorded
import test from 'node:test';
import assert from 'node:assert/strict';
import { rowId, ticketSite } from './support/ticket-forms-site.mjs';

const SITE = '77777777-7777-4777-8777-777777777777';
const ROLE = '77777777-7777-4777-8777-777777777701';
const STORED = /77700\d\d/;
const FETCH =
  '<fetch count="1" page="1"><entity name="x_ticket"><attribute name="x_name"/><order attribute="x_name"/></entity></fetch>';
const decoded = (text) => {
  let out = text;
  for (let round = 0; round < 3; round++) out = decodeURIComponent(out);
  return out;
};
const lookupId = (id) => ({ id });

function maskedColumns(tables, columns, reader) {
  const rule = { id: rowId('f', 1), logical_name: 'maskingrule' };
  const profile = lookupId(rowId('e', 1));
  tables.maskingrule = [{ maskingruleid: rule.id, name: 'x_All', regularexpression: '.', maskedcharacter: '*' }];
  tables.attributemaskingrule = columns.map(([entityname, attributelogicalname], index) => ({
    attributemaskingruleid: rowId('f', 2 + index),
    entityname,
    attributelogicalname,
    maskingruleid: rule,
  }));
  tables.fieldsecurityprofile = [{ fieldsecurityprofileid: profile.id, name: 'Readers' }];
  tables.systemuserprofiles = [
    {
      systemuserprofileid: rowId('e', 2),
      systemuserid: lookupId(reader.systemuserid),
      fieldsecurityprofileid: profile,
    },
  ];
  tables.fieldpermission = columns.map(([entityname, attributelogicalname], index) => ({
    fieldpermissionid: rowId('e', 3 + index),
    fieldsecurityprofileid: profile,
    entityname,
    attributelogicalname,
    canread: 4,
    cancreate: 0,
    canupdate: 0,
    canreadunmasked: 0,
  }));
}

/** A site of one security model whose visitor reads x_second and the customer's x_rank masked, or not at all. */
async function securedSite(t, { enhanced, masked, observed = null }) {
  const site = await ticketSite(t, {
    liquid: `BEGIN{% fetchxml rows %}${FETCH}{% endfetchxml %}{{ rows.results.paging_cookie }}|{{ rows.results.entities.size }}END`,
    files: {
      'website.yml': `adx_websiteid: ${SITE}\nadx_name: Contoso\nadx_enhancedauthorization: ${enhanced ? 3 : 1}`,
      'webrole.yml': `- adx_webroleid: ${ROLE}\n  adx_name: Member`,
    },
    mutate: ({ mappings, tables }) => {
      const secured = { dataverseType: 'int', columnMetadata: { isSecured: true } };
      mappings.x_ticket.fields.x_second = secured;
      mappings.x_customer.fields.x_rank = secured;
      tables.x_ticket.forEach((row, index) => (row.x_second = 7770011 + index));
      tables.x_customer.forEach((row, index) => (row.x_rank = 7770021 + index));
    },
    ...(observed ? { options: { observed } } : {}),
  });
  // The first request maps the visitor to a Dataverse user.
  await site.api('/_api/x_customers?$select=x_name');
  const { store } = site.app;
  await store.transact(() => {
    const { tables } = store.state;
    const reader = tables.systemuser.find((row) =>
      enhanced ? row.systemmanagedusertype === 1 : row.applicationid != null,
    );
    assert.ok(reader, 'the user that the portal reads as');
    if (masked)
      maskedColumns(
        tables,
        [
          ['x_ticket', 'x_second'],
          ['x_customer', 'x_rank'],
        ],
        reader,
      );
    // Without System Administrator, the application user reads no secured column.
    else
      tables.systemuserroles = tables.systemuserroles.filter(
        (row) => (row.systemuserid?.id ?? row.systemuserid) !== reader.systemuserid,
      );
  });
  return site;
}

function orderBy({ store }, order) {
  store.setPluginPipeline(
    ({ stage, query }) => {
      if (stage !== 20) return;
      if (typeof query.query === 'string')
        query.query = query.query.replace(/<order [^>]*>/g, '').replace('</entity>', `${order}</entity>`);
      else query.orders = [{ $type: 'OrderExpression', attributeName: 'x_second', orderType: 'Ascending' }];
    },
    ({ operation }) => operation === 'retrievemultiple',
    () => false,
  );
}
const OWN = '<order attribute="x_second"/>';
const LINKED =
  '<link-entity name="x_customer" from="x_customerid" to="x_customerref"><order attribute="x_rank"/></link-entity>';

for (const enhanced of [true, false])
  for (const masked of [true, false])
    test(`${enhanced ? 'enhanced' : 'standard'} model, ${masked ? 'masked' : 'hidden'} column: a step's order leaves no value in a FetchXML cookie`, async (t) => {
      const site = await securedSite(t, { enhanced, masked });
      const liquid = async () => decoded(/BEGIN(.*?)END/s.exec(await site.page('/'))[1]);
      const webApi = async () => {
        const { status, text } = await site.api(`/_api/x_tickets?fetchXml=${encodeURIComponent(FETCH)}`);
        assert.equal(status, 200, text);
        // One line, whatever the layout of the answer.
        return decoded(JSON.stringify(JSON.parse(text)));
      };
      for (const read of [liquid, webApi]) assert.match(await read(), /x_name last=\W+Ticket 1/);
      for (const order of [OWN, LINKED]) {
        orderBy(site.app, order);
        assert.match(await liquid(), /\|1$/);
        assert.match(await webApi(), /"@Microsoft.Dynamics.CRM.morerecords":true.*Ticket 1/);
        for (const read of [liquid, webApi]) assert.doesNotMatch(await read(), STORED, order);
      }
    });

for (const enhanced of [true, false])
  test(`${enhanced ? 'enhanced' : 'standard'} model: a next link by the last row holds no value of a masked or hidden order`, async (t) => {
    const site = await securedSite(t, {
      enhanced,
      masked: enhanced,
      observed: { webApiPagingCursor: 'keyset', evidence: 'invented site' },
    });
    const read = async (route) => {
      const response = await fetch(new URL(route, site.app.url), {
        headers: { cookie: site.headers.cookie, prefer: 'odata.maxpagesize=1' },
      });
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      const token = new URL(body['@odata.nextLink'] ?? 'x:').searchParams.get('$skiptoken') ?? '';
      return { body, cursor: Buffer.from(token.split('.')[0], 'base64url').toString() };
    };
    const route = `/_api/x_tickets?$select=x_name&$filter=${encodeURIComponent('x_name ne null')}&$orderby=x_name`;
    assert.match((await read(route)).cursor, /"values":\{"x_name":"Ticket 1"\}/);
    orderBy(site.app, OWN);
    const first = await read(route);
    assert.match(first.cursor, /"after"/);
    assert.doesNotMatch(first.cursor, STORED);
    // The next page resumes after the last row all the same.
    const next = await read(first.body['@odata.nextLink']);
    assert.deepEqual(
      [first, next].map(({ body }) => body.value.map((row) => row.x_name)),
      [['Ticket 1'], ['Ticket 2']],
    );
  });
