// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: a drop-down lookup on a basic form in insert mode whose view has an inner join to a table with a Contact scope permission, for a visitor without Append and Append To; invented rows and names
import test from 'node:test';
import assert from 'node:assert/strict';
import { id, join, joinedViewSite, view, isNamed } from './support/joined-view-site.mjs';

const columns = ['x_name', 'j.x_name'];
const lookup = (body) => view(body, { columns });
const named = (value) =>
  `<filter><condition entityname="j" attribute="x_name" operator="eq" value="${value}"/></filter>`;

// The form of x_item inserts a row and draws its lookup to x_ref as a drop-down list.
const insertDropdown = (rights) => (state) => {
  const schema = state.simulator.componentSchemas.item;
  schema.mode = 100000000;
  schema.fields.find((field) => field.name === 'x_pick').lookupStyle = 'dropdown';
  state.permissions.find((permission) => permission.id === 'item').operations.push('create');
  for (const [key, operation] of rights) state.permissions.find((entry) => entry.id === key).operations.push(operation);
};

// The texts of the options of the drop-down list, and the queries of its view.
async function dropdown(t, lookupView, rights = []) {
  const site = await joinedViewSite(t, { lookupView, edit: insertDropdown(rights) });
  const { body } = await site.get('/item/');
  const [, list] = /<select name="[^"]*x_pick"[^>]*>(.*?)<\/select>/s.exec(body);
  const options = [...list.matchAll(/<option[^>]*?(?: label="([^"]*)"[^>]*)?>([^<]*)<\/option>/g)];
  return {
    options: options.map(([, label, text]) => text || label),
    sent: site.sent.filter((query) => query.includes('<entity name="x_ref"')),
    findings: (await site.findings('LOOKUP_CHOICES_DENIED')).map((finding) => finding.message),
  };
}

for (const [name, body] of [
  ['without a filter', join('x_case', 'inner')],
  ['with a filter inside the join', join('x_case', 'inner', `<attribute name="x_name"/>${isNamed('X3')}`)],
  ['with a condition that names the join', named('X3') + join('x_case', 'inner')],
])
  test(`a drop-down lookup over an inner join to a scoped table ${name} has no choice and sends no query`, async (t) => {
    const { options, sent, findings } = await dropdown(t, lookup(body));
    assert.deepEqual([options, sent], [['Select'], []]);
    assert.equal(findings.length, 1);
    assert.match(findings[0], /inner join to x_case/);
  });

// @test-kind unproven: only the case without Append and Append To, over an inner join to a scoped table, is recorded; the other drop-down lists keep their rows
test('a drop-down lookup reads its view with a right to associate, over an outer join or without a join', async (t) => {
  for (const [body, rights] of [
    [join('x_case', 'inner'), [['ref', 'append']]],
    [join('x_case', 'inner'), [['item', 'appendTo']]],
    [join('x_case'), []],
    ['', []],
  ]) {
    const { options, sent, findings } = await dropdown(t, view(body, { columns: ['x_name'] }), rights);
    assert.ok(options.length > 1 && sent.length, `${body} ${JSON.stringify(rights)}: ${options}`);
    assert.deepEqual(findings, []);
  }
});

// @test-kind security+unproven: a post to a list without choices is not recorded; it is refused like any value that a drop-down list does not offer
test('a post that names a row in a drop-down list without choices saves nothing', async (t) => {
  for (const [rights, status] of [
    [[], 500],
    [
      [
        ['ref', 'append'],
        ['item', 'appendTo'],
      ],
      201,
    ],
  ]) {
    const site = await joinedViewSite(t, {
      lookupView: lookup(join('x_case', 'inner')),
      edit: insertDropdown(rights),
    });
    const { cookieHeader: cookie } = site.app.signIn(id('0c'), { roles: ['Member'] });
    // F1 leads to the visitor's own row of x_case.
    const response = await fetch(`${site.app.url}/__sim/forms/entityform/Item/submit`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', __RequestVerificationToken: site.app.csrf },
      body: JSON.stringify({ values: { x_name: 'New', 'x_pick@odata.bind': `/x_refs(${id('e1')})` } }),
    });
    assert.equal(response.status, status, await response.text());
    const saved = site.app.store.snapshot().tables.x_item.filter((row) => row.x_name === 'New');
    assert.equal(saved.length, status === 201 ? 1 : 0);
  }
});
