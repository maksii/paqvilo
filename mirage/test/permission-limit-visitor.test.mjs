import test from 'node:test';
import assert from 'node:assert/strict';
import { grant, id, joinedViewSite, view, VISITOR } from './support/joined-view-site.mjs';

const TEXT = 'Number of link entity: 16 exceed limit 15. isReport=False.';
const RELATION = `Liquid error: ${TEXT}`;
const INVOCATION = 'Liquid error: Exception has been thrown by the target of an invocation.';
const REFUSED = { InternalServerError: 500, Message: TEXT };
const DENIED = "You don't have the appropriate permissions.";
const plain = view('', { columns: ['x_name'] });
const refForm = (key, more = '') => ({
  [`portal/${key}.basicform.yml`]: `adx_entityformid: ${key}\nadx_name: ${key}\nadx_entityname: x_ref\n${more}`,
});
const results =
  'size[{{ entityview.records.size }}]records[{{ entityview.total_records }}]pages[{{ entityview.total_pages }}]loop[{% for r in entityview.records %}{{ r.x_name }};{% endfor %}]error[{{ entityview.error }}]end';
const liquid = {
  assigned: `{% assign p = entities['x_item']['${id('11')}'] %}parent[{{ p.x_name }}]assign[{% assign rel = p.x_item_refs %}]size[{{ rel.size }}]loop[{% for c in rel %}{{ c.x_name }};{% endfor %}]end`,
  looped: `{% assign p = entities['x_item']['${id('11')}'] %}parent[{{ p.x_name }}]loop[{% for c in p.x_item_refs %}{{ c.x_name }};{% endfor %}]end`,
  named: `{% entityview logical_name: 'x_ref', name: 'refs' %}${results}{% endentityview %}`,
  nested: `{% entitylist name: 'refs' %}{% entityview %}${results}{% endentityview %}{% endentitylist %}`,
  shown: '{% entityform name: "Shown" %}',
  steps: '{% webform name: "Steps" %}',
};

/** A site where the visitor reads x_ref through `count` Parent permissions over one lookup; F4 has no parent row. */
const openSite = (t, count, options) =>
  joinedViewSite(t, {
    views: { refs: plain },
    subgrids: { Refs: { view: plain, relationship: 'x_item_refs' } },
    lookupView: plain,
    liquid,
    files: {
      ...refForm('Shown', 'adx_mode: 100000002'),
      'portal/Steps.advancedform.yml': 'adx_webformid: steps\nadx_name: Steps\nadx_startstep: step',
      'portal/Step.advancedformstep.yml':
        'adx_webformstepid: step\nadx_name: Step\nadx_webform: steps\nadx_type: 100000001\nadx_mode: 100000001\nadx_targetentitylogicalname: x_ref\nadx_entitysourcetype: 100000001\nadx_primarykeyquerystringparametername: id',
    },
    edit(state) {
      state.permissions = state.permissions.filter(({ entity }) => entity !== 'x_ref');
      const relationship = { entity: 'x_item', from: 'x_item', to: 'x_itemid', many: false };
      for (let index = 1; index <= count; index++) {
        const field = `x_v${index}`;
        state.mappings.x_item.fields[field] = { dataverseType: 'lookup', targets: ['contact'] };
        state.tables.x_item[0][field] = { id: VISITOR, logical_name: 'contact' };
        state.permissions.push(
          grant(`item-${index}`, 'x_item', 'contact', { field, operations: ['read', 'update'] }),
          grant(`ref-${index}`, 'x_ref', 'parent', {
            parentPermissionId: `item-${index}`,
            relationship,
            operations: ['read', 'update'],
          }),
        );
      }
      state.simulator.componentSchemas.steps = {
        initialStepId: 'step',
        steps: [{ ...state.simulator.componentSchemas.ref, stepId: 'step', nextStepId: null, title: 'Step' }],
      };
      state.tables.x_ref.push({ x_refid: id('e4'), x_name: 'F4' });
    },
    ...options,
  });
const editForm = (site, row) => site.get(`/ref/?id=${id(row)}`);
/** The aliases and link types of the joins of a query, in order. */
const joins = (xml) =>
  [...xml.matchAll(/<link-entity ([^>]*)>/g)].map(([, text]) => [
    /alias="([^"]*)"/.exec(text)?.[1],
    /link-type="([^"]*)"/.exec(text)?.[1] ?? null,
  ]);
const exceeded = (site) => site.findings('PERMISSION_LINK_BUDGET_EXCEEDED');
function assertErrorPage({ status, body }) {
  assert.equal(status, 500);
  assert.match(body, /<title>We(?:'|&#39;)re sorry, but something went wrong \(500\)<\/title>/);
  assert.match(
    body,
    /<h1>We(?:'|&#39;)re sorry, but something went wrong\. Please try again, and if this persists, contact the website administrator\.<\/h1>/,
  );
  assert.match(body, /<h1>Error ID # \[[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\]<\/h1>/);
  assert.match(body, /<small>\d{1,2}\/\d{1,2}\/\d{4} \d{1,2}:\d\d:\d\d [AP]M&nbsp;UTC<\/small>/);
  assert.doesNotMatch(body, /F1|class="crmEntityFormView/);
}

// @test-kind observation: recorded live 2026-12-24, two runs: sixteen Parent permissions through one lookup
test('over the join limit a relation prints the text of Dataverse once and the page goes on', async (t) => {
  const site = await openSite(t, 16);
  assert.deepEqual(await site.get('/assigned/'), {
    status: 200,
    body: `parent[I1]assign[${RELATION}]size[]loop[]end`,
  });
  assert.deepEqual(await site.get('/looped/'), { status: 200, body: `parent[I1]loop[${RELATION}]end` });
  assert.equal((await exceeded(site)).length, 2);
});

// @test-kind observation: recorded live 2026-12-24, two runs: sixteen Parent permissions through one lookup
test('over the join limit each use of the results of an entityview prints the failed invocation', async (t) => {
  const site = await openSite(t, 16);
  const body = `size[${INVOCATION}]records[${INVOCATION}]pages[${INVOCATION}]loop[${INVOCATION}]error[]end`;
  for (const page of ['named', 'nested']) assert.deepEqual(await site.get(`/${page}/`), { status: 200, body }, page);
  const findings = await exceeded(site);
  assert.deepEqual(findings.map(({ path, count }) => [path, count]).toSorted(), [
    ['/named/', 1],
    ['/nested/', 1],
  ]);
});

// @test-kind observation: recorded live 2026-12-24, two runs: an Edit form with the ID in the query string, with a row that a path allows and one without a path
test('over the join limit an edit form answers the error page of the portal for every row', async (t) => {
  const site = await openSite(t, 16);
  for (const row of ['e1', 'e4']) assertErrorPage(await editForm(site, row));
  const [finding, ...rest] = await exceeded(site);
  assert.deepEqual(rest, []);
  assert.deepEqual([finding.path, finding.count, finding.table, finding.generatedLinks], ['/ref/', 2, 'x_ref', 16]);
});

// @test-kind observation: recorded live 2026-12-24, two runs: the data requests of a subgrid and of a lookup dialog
test('over the join limit a subgrid and a lookup dialog answer the text of Dataverse and the form is shown', async (t) => {
  const site = await openSite(t, 16);
  assert.equal((await site.get(`/item/?id=${id('11')}`)).status, 200);
  for (const answer of [await site.subgrid('Refs'), await site.lookupDialog()])
    assert.deepEqual([answer.status, answer.body], [500, REFUSED]);
  assert.equal((await exceeded(site)).length, 2);
});

// @test-kind observation: recorded live 2026-12-24, two runs: fifteen Parent permissions through one lookup
test('at the join limit a relation, an entityview and an edit form work, and a row without a path is denied', async (t) => {
  const site = await openSite(t, 15);
  assert.equal((await site.get('/assigned/')).body, 'parent[I1]assign[]size[3]loop[F1;F2;F3;]end');
  assert.equal((await site.get('/looped/')).body, 'parent[I1]loop[F1;F2;F3;]end');
  for (const page of ['named', 'nested'])
    assert.equal((await site.get(`/${page}/`)).body, 'size[3]records[3]pages[1]loop[F1;F2;F3;]error[]end', page);
  const own = await editForm(site, 'e1');
  assert.equal(own.status, 200);
  assert.match(own.body, /value="F1"/);
  const foreign = await editForm(site, 'e4');
  assert.equal(foreign.status, 200);
  assert.ok(foreign.body.includes(DENIED));
  assert.deepEqual(await exceeded(site), []);
});

// @test-kind observation: recorded live 2026-12-24, two runs: a subgrid under fifteen Parent permissions and its query
test('a subgrid adds a join to its parent row, so it fails with fifteen permission paths', async (t) => {
  const site = await openSite(t, 15);
  const { status, body } = await site.subgrid('Refs');
  assert.deepEqual([status, body], [500, REFUSED]);
  const [{ authoredLinks, generatedLinks, totalLinks }] = await exceeded(site);
  assert.deepEqual([authoredLinks, generatedLinks, totalLinks], [1, 15, 16]);
});

// @test-kind observation: recorded live 2026-12-24, two runs: a subgrid under fourteen Parent permissions and the joins of its query
test('a subgrid works with fourteen permission paths, whose joins count from the join to the parent row', async (t) => {
  const site = await openSite(t, 14);
  const listed = await site.subgrid('Refs');
  assert.deepEqual([listed.status, listed.rows], [200, ['F1', 'F2', 'F3']]);
  const parent = `<link-entity name="x_item" from="x_itemid" to="x_item" alias="generated_alias_x_item_0"><filter type="and"><condition attribute="x_itemid" operator="eq" value="${id('11')}" /></filter></link-entity>`;
  assert.ok(listed.sent.replaceAll(/>\s+</g, '><').includes(parent), listed.sent);
  assert.deepEqual(joins(listed.sent), [
    ['generated_alias_x_item_0', null],
    ...Array.from({ length: 14 }, (_, index) => [`generated_alias_x_item_${index + 1}`, 'outer']),
  ]);
  assert.equal((await site.lookupDialog()).status, 200);
});

// @test-kind observation: recorded live 2026-12-24, two runs: the first page of a lookup dialog with 16 rows under fourteen and fifteen Parent permissions
test('a lookup dialog shows its first page and the number of all rows with fourteen and fifteen permission paths', async (t) => {
  const names = Array.from({ length: 16 }, (_, index) => `F${String(index + 1).padStart(2, '0')}`);
  for (const count of [14, 15]) {
    const site = await openSite(t, count);
    site.app.store.state.tables.x_ref = names.map((x_name, index) => ({
      x_refid: id(`${index + 40}`),
      x_name,
      x_item: { id: id('11'), logical_name: 'x_item' },
    }));
    const listed = await site.lookupDialog();
    assert.deepEqual([listed.status, listed.rows, listed.count], [200, names.slice(0, 10), 16], String(count));
    assert.deepEqual(await exceeded(site), []);
  }
});

// @test-kind unproven: a lookup dialog under fifteen paths is assumed to work, because its query has no join of its own
test('a lookup dialog works with fifteen permission paths', async (t) => {
  const site = await openSite(t, 15);
  const { status, rows } = await site.lookupDialog();
  assert.deepEqual([status, rows], [200, ['F1', 'F2', 'F3']]);
});

// @test-kind unproven: not recorded over the limit: a Read-only form, a multistep form, the form of a dialog and a download; they follow an Edit form and a grid
test('over the join limit the other forms and a download fail as their recorded siblings', async (t) => {
  const site = await openSite(t, 16);
  const urls = {
    '/shown/': `/shown/?id=${id('e1')}`,
    '/steps/': `/steps/?id=${id('e1')}`,
    '/_portal/modal-form-template-path/': `/_portal/modal-form-template-path/${id('99')}?id=${id('e1')}&entityformid=ref`,
  };
  for (const url of Object.values(urls)) assertErrorPage(await site.get(url));
  assert.deepEqual(await site.download('refs'), { status: 500, body: REFUSED });
  const findings = await exceeded(site);
  assert.equal(findings.length, 4);
  for (const { count, path } of findings) assert.equal(count, 1, path);
});
