// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: which Delete and Deactivate buttons of an edit form a FilterCriteria hides, and the query a PreValidation step received for it
import assert from 'node:assert/strict';
import test from 'node:test';
import { signInHeaders } from '../testing/session.mjs';
import { CONTACT, ORDER, SITE, fetchOf, named, startOrderForm } from './fixtures/form-action-criteria.mjs';

const COUNT = '<attribute name="x_name" alias="n" aggregate="count" />';
const AGGREGATE = { attributes: ' aggregate="true"' };
/** The query of a criterion with `filter`, as the step received it. */
const sent = (filter, attributes = '') =>
  `<fetch mapping="logical" version="1.0"${attributes}><entity name="x_order"><no-attrs />${filter}` +
  `<filter type="and"><condition attribute="x_orderid" operator="eq" value="${ORDER}" /></filter></entity></fetch>`;

const SERVICES = { delete: 'entity-grid-delete', deactivate: 'action-deactivate' };
const SERVICE = { ...SERVICES, activate: 'action-activate' };

async function start(t, criterion, options) {
  const app = await startOrderForm(t, criterion, options);
  const queries = [];
  app.store.setPluginPipeline(
    (context) => {
      // The text without the line breaks between its elements.
      if (context.stage === 10 && context.query?.query?.includes('<no-attrs'))
        queries.push(context.query.query.replaceAll(/>\s+</g, '><'));
    },
    (context) => context.entity === 'x_order' && context.operation === 'retrievemultiple',
  );
  const session = signInHeaders(app, CONTACT, { roles: ['Editor'] });
  const html = await (await fetch(`${app.url}/?id=${ORDER}`, { headers: session })).text();
  // The request that the button sends, with the reference of the row flat (Delete) or wrapped (Deactivate).
  const post = (action, { roles = ['Editor'], token = app.portalToken } = {}) => {
    const reference = { LogicalName: 'x_order', Id: ORDER };
    return fetch(`${app.url}/_services/${SERVICE[action]}/${SITE}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-requested-with': 'XMLHttpRequest',
        ...(token ? { __RequestVerificationToken: token } : {}),
        ...(roles ? signInHeaders(app, CONTACT, { roles }) : {}),
      },
      body: JSON.stringify(action === 'delete' ? reference : { entityReference: reference }),
    });
  };
  const rows = () => app.store.tableRows('x_order').map((row) => [row.statecode, row.statuscode]);
  const button = (kind) => new RegExp(`<button class="${kind}-link [^>]*>`).exec(html)?.[0];
  const layout = JSON.parse(
    /data-form-layout="([^"]*)"/.exec(html)[1].replaceAll(/&(quot|lt|gt|amp);/g, (_, name) => CHARACTERS[name]),
  );
  const links = [layout.DeleteActionLink, layout.DeactivateActionLink];
  return { html, queries, post, rows, button, links, activate: layout.ActivateActionLink };
}
const CHARACTERS = { quot: '"', lt: '<', gt: '>', amp: '&' };

const GROUPED = '<attribute name="x_name" alias="g" groupby="true" />';
for (const [title, criterion, hidden, queries] of [
  ['no criterion', null, false, []],
  ['a fetch that matches', fetchOf('<attribute name="x_name" />' + named('Row%')), false, [sent(named('Row%'))]],
  ['a fetch that does not match', fetchOf(named('Other%')), true, [sent(named('Other%'))]],
  ['a filter that matches', named('Row%'), false, []],
  ['a filter that does not match', named('Other%'), false, []],
  [
    'an aggregate that matches',
    fetchOf(COUNT + named('Row%'), AGGREGATE),
    false,
    [sent(named('Row%'), AGGREGATE.attributes)],
  ],
  [
    'an aggregate that does not match',
    fetchOf(COUNT + named('Other%'), AGGREGATE),
    true,
    [sent(named('Other%'), AGGREGATE.attributes)],
  ],
  [
    'a grouped aggregate without a filter',
    fetchOf(COUNT + GROUPED, AGGREGATE),
    false,
    [sent('', AGGREGATE.attributes)],
  ],
  ['a fetch on another table with rows', fetchOf(named('Note%'), { entity: 'x_note' }), false, []],
  ['a fetch on another table without a row', fetchOf(named('Other%'), { entity: 'x_note' }), false, []],
  ['text that is no XML', 'Row red', false, []],
  ['a fetch cut off in the middle', fetchOf(named('Row%')).slice(0, 80), false, []],
  [
    'a condition on a column that does not exist',
    fetchOf('<filter type="and"><condition attribute="x_absent" operator="eq" value="1" /></filter>'),
    false,
    [sent('<filter type="and"><condition attribute="x_absent" operator="eq" value="1" /></filter>')],
  ],
])
  test(`${title}: Delete and Deactivate are ${hidden ? 'hidden' : 'shown'}`, async (t) => {
    const site = await start(t, criterion);
    // The page script hides the button of a link that is not enabled (test-browser/form-action-criteria.test.mjs).
    assert.deepEqual(
      site.links.map((link) => link.Enabled),
      [!hidden, !hidden],
    );
    // One query for both actions, and no error text in the page.
    assert.deepEqual(site.queries, queries);
    assert.doesNotMatch(site.html, /The action's filter criteria/);
  });

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: the served page holds the buttons without `hidden`, also those that the page script hides, and the settings of the form hold the criterion in clear text and an id for it
test('the served page holds the button without the class hidden, and its criterion in the settings of the form', async (t) => {
  for (const criterion of [fetchOf(named('Other%')), fetchOf(named('Row%'))]) {
    const { button, links } = await start(t, criterion);
    for (const [kind, service] of Object.entries(SERVICES)) {
      const tag = button(kind);
      assert.ok(
        tag.startsWith(`<button class="${kind}-link btn btn-default btn" data-url="/_services/${service}/${SITE}"`),
      );
      assert.doesNotMatch(tag, /hidden|display/);
    }
    for (const link of links) {
      assert.equal(link.FilterCriteria, criterion);
      assert.match(link.FilterCriteriaId, /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/);
    }
  }
});

for (const [title, criterion] of [
  ['a fetch that matches', fetchOf(named('Row%'))],
  ['a fetch that does not match', fetchOf(named('Other%'))],
  ['an aggregate that does not match', fetchOf(COUNT + named('Other%'), AGGREGATE)],
  ['a filter that does not match', named('Other%')],
  ['a fetch cut off in the middle', fetchOf(named('Row%')).slice(0, 80)],
  ['text that is no XML', 'Row red'],
  ['a fetch on another table', fetchOf(named('Note%'), { entity: 'x_note' })],
])
  // @test-kind security+observation: recorded 2026-12-24 on a Power Pages site, two runs: the request of Delete and of Deactivate runs whatever the criterion answers. The table permission, its scope and the anti-forgery token protect the row
  test(`${title}: Delete and Deactivate run for whoever holds the table right, and for nobody else`, async (t) => {
    const { post, queries, rows } = await start(t, criterion);
    queries.length = 0;
    for (const [action, after] of [
      ['deactivate', [[1, 2]]],
      ['delete', []],
    ]) {
      const before = rows();
      assert.equal(before.length, 1);
      for (const [refusal, options, expected] of [
        ['only the right to read', { roles: ['Reader'] }, [403, undefined]],
        ['a row out of reach', { roles: ['Owner'] }, [403, undefined]],
        ['not signed in', { roles: null }, [200, 403]],
        ['no anti-forgery token', { token: null }, [500, undefined]],
      ]) {
        const refused = await post(action, options);
        // The site answers a visitor who is not signed in with 200 and the 403 in this header.
        const responded = JSON.parse(refused.headers.get('x-responded-json') ?? '{}').status;
        assert.deepEqual([refused.status, responded], expected, `${action}: ${refusal}`);
        assert.deepEqual(rows(), before, `${action}: ${refusal}`);
      }
      const answer = await post(action);
      assert.deepEqual([answer.status, await answer.text()], [204, ''], action);
      assert.deepEqual(rows(), after, action);
    }
    // No query for the criterion goes out.
    assert.deepEqual(queries, []);
  });

for (const [title, criterion, enabled, loaded] of [
  ['a fetch that matches', fetchOf(named('Row%')), true, [sent(named('Row%'))]],
  ['a fetch that does not match', fetchOf(named('Other%')), false, [sent(named('Other%'))]],
  ['a filter that does not match', named('Other%'), true, []],
  [
    'an aggregate that does not match',
    fetchOf(COUNT + named('Other%'), AGGREGATE),
    false,
    [sent(named('Other%'), AGGREGATE.attributes)],
  ],
])
  // @test-kind security+observation: recorded 2026-12-24 on a Power Pages site, two runs: the criterion of Activate hides its button as that of Deactivate does, and its request runs whatever the criterion answers
  test(`Activate, ${title}: the button is ${enabled ? 'shown' : 'hidden'}, the table right decides the request`, async (t) => {
    const options = { types: ['ActivateAction'], state: [1, 2] };
    const { post, queries, rows, button, activate } = await start(t, criterion, options);
    assert.ok(button('activate').includes(` data-url="/_services/action-activate/${SITE}"`));
    assert.doesNotMatch(button('activate'), /hidden|display|data-pp-form-action/);
    assert.deepEqual([activate.Enabled, activate.FilterCriteria], [enabled, criterion]);
    // A bare filter is not asked.
    assert.deepEqual(queries, loaded);
    queries.length = 0;
    for (const roles of [['Reader'], ['Owner'], null]) {
      const refused = await post('activate', { roles });
      assert.equal(refused.status, roles ? 403 : 200);
      assert.equal(refused.headers.has('x-responded-json'), !roles);
      assert.deepEqual(rows(), [[1, 2]]);
    }
    const answer = await post('activate');
    assert.deepEqual([answer.status, await answer.text()], [204, '']);
    assert.deepEqual(rows(), [[0, 1]]);
    // No query for the criterion goes out.
    assert.deepEqual(queries, []);
  });

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: on an active row the settings of the form still say what the criterion of Activate answered
test('the settings of an active row keep the answer of the criterion of Activate', async (t) => {
  for (const [criterion, enabled] of [
    [fetchOf(named('Row%')), true],
    [fetchOf(named('Other%')), false],
  ]) {
    const { activate } = await start(t, criterion, { types: ['ActivateAction'], state: [0, 1] });
    assert.deepEqual([activate.Enabled, activate.FilterCriteria], [enabled, criterion]);
  }
});
