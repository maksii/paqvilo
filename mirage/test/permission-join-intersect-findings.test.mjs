// @test-kind contract: PERMISSION_JOIN_WITHOUT_READ and PERMISSION_VIEW_JOIN_UNCHECKED name a table whose rows a visitor reaches without a permission; the intersect table of a proven many-to-many join is none, as the portal Web API asks for no permission on it
import test from 'node:test';
import assert from 'node:assert/strict';
import { contactGrant, id, joinedViewSite, view } from './support/joined-view-site.mjs';

const LIQUID = 'PERMISSION_JOIN_WITHOUT_READ';
const VIEW = 'PERMISSION_VIEW_JOIN_UNCHECKED';
const PIPELINES = { default: undefined, 'native-classic': { tablePermissionQueryPipeline: 'native-classic' } };
const NAME = '<attribute name="x_name"/>';
const target = (type = 'inner') =>
  `<link-entity name="x_ref" from="x_refid" to="x_refid" alias="j" link-type="${type}">${NAME}</link-entity>`;
const intersect = (body, { type = 'inner', flag = ' intersect="true"' } = {}) =>
  `<link-entity name="x_item_ref" from="x_itemid" to="x_itemid" alias="i" link-type="${type}"${flag}>${body}</link-entity>`;
const items = (body) => `<fetch><entity name="x_item">${NAME}${body}</entity></fetch>`;
const cases = (body) =>
  `<fetch><entity name="x_case">${NAME}<link-entity name="x_item" from="x_itemid" to="x_item" alias="p">${body}</link-entity></entity></fetch>`;
const tag = (xml) => `{% fetchxml q %}${xml}{% endfetchxml %}{{ q.results.entities.size }}`;
const closeTarget = (state) => {
  state.permissions = state.permissions.filter(({ entity }) => entity !== 'x_ref');
};

/** The tables that the finding names for each query, read one after the other. */
async function reported(t, queries, options) {
  const { get, findings } = await joinedViewSite(t, {
    liquid: Object.fromEntries(Object.entries(queries).map(([key, xml]) => [key, tag(xml)])),
    ...options,
  });
  const answer = {};
  let seen = 0;
  for (const key of Object.keys(queries)) {
    const { status, body } = await get(`/${key}/`);
    assert.equal(status, 200, key);
    assert.ok(Number(body.trim()) > 0, `${key} returns rows: ${body}`);
    const all = await findings(LIQUID);
    answer[key] = all.slice(seen).map(({ table }) => table);
    seen = all.length;
  }
  return answer;
}

for (const [pipeline, observed] of Object.entries(PIPELINES)) {
  const proven = {
    inner: items(intersect(target())),
    outer: items(intersect(target('outer'), { type: 'outer' })),
    unflagged: items(intersect(target(), { flag: '' })),
    nested: cases(intersect(target())),
    'nested-outer': cases(intersect(target('outer'), { type: 'outer' })),
  };
  test(`a many-to-many join of two readable tables is not reported (${pipeline})`, async (t) => {
    assert.deepEqual(
      await reported(t, proven, { observed }),
      Object.fromEntries(Object.keys(proven).map((key) => [key, []])),
    );
  });

  test(`a many-to-many join to a table without a permission names that table only (${pipeline})`, async (t) => {
    assert.deepEqual(
      await reported(t, proven, { observed, edit: closeTarget }),
      Object.fromEntries(Object.keys(proven).map((key) => [key, ['x_ref']])),
    );
  });

  test(`an intersect table that a query reads for itself is reported, as an ordinary table is (${pipeline})`, async (t) => {
    const queries = {
      'own-column': items(intersect(`<attribute name="x_item_refid"/>${target()}`)),
      'key-column': items(intersect(`<attribute name="x_refid"/>${target()}`)),
      'all-columns': items(intersect(`<all-attributes/>${target()}`)),
      'no-target': items(intersect('')),
      'other-target': items(intersect(target().replaceAll('x_ref', 'x_case').replace('to="x_caseid"', 'to="x_refid"'))),
      'proven-and-not': items(intersect(target()) + intersect('').replace('alias="i"', 'alias="k"')),
      ordinary: items(
        `<link-entity name="x_none" from="x_item" to="x_itemid" alias="j" link-type="inner">${NAME}</link-entity>`,
      ),
    };
    // The keys of the pairs match no case, so that join has rows only as an outer one.
    queries['other-target'] = queries['other-target'].replaceAll('link-type="inner"', 'link-type="outer"');
    const expected = Object.fromEntries(Object.keys(queries).map((key) => [key, ['x_item_ref']]));
    assert.deepEqual(await reported(t, queries, { observed }), { ...expected, ordinary: ['x_none'] });
  });

  test(`a view shows the rows of others through a many-to-many join and names their table, not the intersect table (${pipeline})`, async (t) => {
    const listed = (body) => view(body, { root: 'x_item' });
    const site = await joinedViewSite(t, {
      views: {
        flagged: listed(intersect(target())),
        unflagged: listed(intersect(target(), { flag: '' })),
        outer: listed(intersect(target('outer'), { type: 'outer' })),
        columns: listed(intersect(`<attribute name="x_refid"/>${target()}`, { flag: '' })),
        beyond: listed(
          intersect(
            target()
              .replace(' alias="j"', ' alias="r"')
              .replace(
                NAME,
                `<link-entity name="x_none" from="x_noneid" to="x_none" alias="j" link-type="inner">${NAME}</link-entity>`,
              ),
          ),
        ),
        unproven: listed(intersect(target()).replace('to="x_itemid"', 'to="x_pick"')),
      },
      observed,
      edit: (state) => {
        closeTarget(state);
        state.permissions.push(contactGrant('ref', 'x_ref'));
        state.tables.x_item[0].x_pick = { id: id('11'), logical_name: 'x_ref' };
      },
    });
    const native = pipeline === 'native-classic';
    const found = async (key) => {
      const seen = (await site.findings(VIEW)).length;
      const { rows } = await site.list(key);
      return [rows.toSorted(), (await site.findings(VIEW)).slice(seen).map(({ table }) => table)];
    };
    const open = {};
    for (const key of ['flagged', 'unflagged', 'outer', 'columns']) open[key] = await found(key);
    const others = [['I1/F1', 'I1/F2', 'I1/F3'], ['x_ref']];
    const permitted = [['I1/F1', 'I1/F3'], []];
    // Recorded with intersect="true" and no column of the intersect table; any other form keeps the permission.
    assert.deepEqual(open, { flagged: others, unflagged: permitted, outer: others, columns: permitted });
    assert.deepEqual(await found('beyond'), native ? [['I1/X1'], ['x_none']] : [[], []]);
    assert.deepEqual(
      await found('unproven'),
      native
        ? [
            ['I1/F1', 'I1/F2', 'I1/F3'],
            ['x_item_ref', 'x_ref'],
          ]
        : [[], []],
    );
  });

  test(`a view that joins a table to itself from the far column names it when its rows are open (${pipeline})`, async (t) => {
    const peers = (near, far) =>
      view(
        `<link-entity name="x_peer" from="${near}" to="x_caseid" alias="i" intersect="true"><link-entity name="x_case" from="x_caseid" to="${far}" alias="j">${NAME}</link-entity></link-entity>`,
        { root: 'x_case' },
      );
    const site = await joinedViewSite(t, {
      views: { forward: peers('x_oneid', 'x_twoid'), backward: peers('x_twoid', 'x_oneid') },
      observed,
      edit: (state) => {
        const pair = { entity: 'x_peer', from: 'x_oneid', to: 'x_twoid' };
        state.mappings.x_peer = { entitySet: 'x_peers', idColumn: 'x_peerid', isIntersect: true, fields: {} };
        state.mappings.x_case.relationships.x_peers = {
          entity: 'x_case',
          from: 'x_caseid',
          to: 'x_caseid',
          many: true,
          intersect: pair,
        };
        // X1 is the visitor's and X3 is not; each is the first of a pair with the other.
        state.tables.x_peer = [
          { x_peerid: id('f5'), x_oneid: id('21'), x_twoid: id('23') },
          { x_peerid: id('f6'), x_oneid: id('23'), x_twoid: id('21') },
        ];
      },
    });
    const found = async (key) => {
      const seen = (await site.findings(VIEW)).length;
      const { rows } = await site.list(key);
      return [rows, (await site.findings(VIEW)).slice(seen).map(({ table }) => table)];
    };
    assert.deepEqual(await found('forward'), [[], []]);
    assert.deepEqual(await found('backward'), pipeline === 'native-classic' ? [['X1/X3'], ['x_case']] : [[], []]);
  });
}
