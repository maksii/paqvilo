// @test-kind security+observation: rec-k4-4-joins-under-parent, recorded 2027-01-01 on a hosted standard Bootstrap 3 site and an enhanced Bootstrap 5 site, two runs each, signed in: a joined table under a Parent permission below a Contact one, alone and together with a Contact permission
import test from 'node:test';
import assert from 'node:assert/strict';
import { VISITOR, contactGrant, grant, id, join, joinedViewSite, view } from './support/joined-view-site.mjs';

const MODELS = ['standard', 'enhanced'];
const PIPELINES = { default: undefined, 'native-classic': { tablePermissionQueryPipeline: 'native-classic' } };
const pointsAt = (tail, logical) => ({ id: id(tail), logical_name: logical });
const fetchOf = (type) => view(join('x_case', type)).fetchXml;
// The rows of x_case by what reaches them: their own contact, their parent row in x_acct, neither, both.
const CASES = [
  ['contact', '0c', '32'],
  ['parent', '0d', '31'],
  ['none', '0d', '32'],
  ['both', '0c', '31'],
];
const CONTACT = contactGrant('case', 'x_case');
const PARENT = grant('below', 'x_case', 'parent', {
  parentPermissionId: 'acct',
  relationship: { entity: 'x_acct', from: 'x_acct', to: 'x_acctid', many: false },
});
const all = ['contact', 'parent', 'none', 'both'];
/** What the visitor holds on the joined table, and the joined rows that a fetchxml tag then shows. */
const HELD = {
  'Parent below Contact': [[PARENT], ['parent', 'both']],
  'Contact and Parent': [
    [CONTACT, PARENT],
    ['contact', 'parent', 'both'],
  ],
  'no permission': [[], all],
  Global: [[grant('case', 'x_case', 'global')], all],
};
const person = (type) =>
  `<link-entity name="contact" from="contactid" to="x_visitor" link-type="${type}"><filter><condition attribute="contactid" operator="eq" value="${VISITOR}" /></filter></link-entity>`;
const parentBranch = `<link-entity name="x_acct" from="x_acctid" to="x_acct" link-type="any">${person('inner')}</link-entity>`;
const filterOf = (...branches) => `<filter type="and"><filter type="or">${branches.join('')}</filter></filter>`;
const FILTERS = {
  'Parent below Contact': filterOf(parentBranch),
  'Contact and Parent': filterOf(parentBranch, person('any')),
  'no permission': '',
  Global: '',
};

/** x_ref has a row for each row of x_case and one without a lookup. */
function edit(permissions) {
  return (state) => {
    const { x_case: cases } = state.mappings;
    cases.fields.x_acct = { dataverseType: 'lookup', targets: ['x_acct'] };
    cases.relationships.x_acct = PARENT.relationship;
    state.permissions = [
      grant('item', 'x_item', 'global'),
      grant('ref', 'x_ref', 'global'),
      contactGrant('acct', 'x_acct'),
      ...permissions,
    ];
    state.tables.x_case = CASES.map(([x_name, visitor, parent], index) => ({
      x_caseid: id(`2${index + 1}`),
      x_name,
      x_visitor: pointsAt(visitor, 'contact'),
      x_acct: pointsAt(parent, 'x_acct'),
    }));
    const [own, foreign] = [0, 2].map((index) => state.tables.x_acct[index]);
    state.tables.x_acct = [own, { ...foreign, x_acctid: id('32') }];
    state.tables.x_ref = [...CASES, null].map((row, index) => ({
      x_refid: id(`e${index + 1}`),
      x_name: `R${index + 1}`,
      x_item: pointsAt('11', 'x_item'),
      ...(row && { x_case: pointsAt(`2${index + 1}`, 'x_case') }),
    }));
  };
}
/** The rows of a view: an inner join leaves out a listed row without a joined one, an outer join shows it without a value. */
const rowsOf = (type, shown) =>
  [...CASES.map(([name]) => name), null].flatMap((name, index) => {
    const value = shown.includes(name) ? `/${name}` : '';
    return value || type === 'outer' ? [`R${index + 1}${value}`] : [];
  });

for (const [pipeline, observed] of Object.entries(PIPELINES))
  for (const dataModel of MODELS)
    for (const [held, [permissions, shown]] of Object.entries(HELD))
      test(`${dataModel}, ${pipeline}: a joined table under ${held}`, async (t) => {
        const views = { outer: view(join('x_case', 'outer')), inner: view(join('x_case', 'inner')) };
        const site = await joinedViewSite(t, {
          dataModel,
          observed,
          views,
          subgrids: Object.fromEntries(
            Object.entries(views).map(([name, listed]) => [name, { view: listed, relationship: 'x_item_refs' }]),
          ),
          liquid: Object.fromEntries(
            ['outer', 'inner'].map((type) => [
              `q-${type}`,
              `{% fetchxml q %}${fetchOf(type)}{% endfetchxml %}{% for r in q.results.entities %}{{ r.x_name }}{% if r['j.x_name'] %}/{{ r['j.x_name'] }}{% endif %};{% endfor %}XML{{ q.xml }}`,
            ]),
          ),
          edit: edit(permissions),
        });
        for (const type of ['outer', 'inner']) {
          const [rows, xml] = (await site.get(`/q-${type}/`)).body.split('XML');
          assert.deepEqual(rows.trim().split(';').slice(0, -1), rowsOf(type, shown), `fetchxml ${type}`);
          const filter = /<filter.*<\/filter>/.exec(xml.replaceAll(/>\s+</g, '><'))?.[0] ?? '';
          assert.equal(filter, FILTERS[held], `filter ${type}`);
          // A subgrid and an entityview never filter the joined table.
          const whole = rowsOf(type, all);
          assert.deepEqual((await site.subgrid(type)).rows, whole, `subgrid ${type}`);
          assert.deepEqual((await site.entityview(type)).rows, whole, `entityview ${type}`);
        }
      });
