// @test-kind security+observation: rec-joined-columns, recorded twice on a standard and on an enhanced Power Pages site, 2027-01-01, signed in, standard authorization: what the table permissions of a joined table hide in Liquid fetchxml, the Web API, lists, subgrids and entityview
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BELOW_NO_ACCOUNT,
  BELOW_OWN_ACCOUNT,
  BROKEN,
  EVERY_ACCOUNT,
  EXPAND,
  SELF_BRANCH,
  accountBranch,
  fetchJoin,
  fetchNested,
  joinedContactSite,
} from './support/joined-contact-site.mjs';

const MODELS = ['standard', 'enhanced'];
const PIPELINES = { default: undefined, 'native-classic': { tablePermissionQueryPipeline: 'native-classic' } };
const DENIED = '403 90040120';
const OUTER = { all: 'R1/Ada;R2/Ben;R3/-', own: 'R1/Ada;R2/-;R3/-', none: 'R1/-;R2/-;R3/-', other: 'R1/-;R2/Ben;R3/-' };
const INNER = { all: 'R1/Ada;R2/Ben', own: 'R1/Ada', none: '', other: 'R2/Ben' };
const filterOf = (xml) => /<filter.*<\/filter>/.exec(xml)?.[0] ?? '';
const linkFilter = (...branches) => `<filter type="and"><filter type="or">${branches.join('')}</filter></filter>`;
const ofEveryAccount = accountBranch(EVERY_ACCOUNT);
const belowOwnAccount = accountBranch(BELOW_OWN_ACCOUNT);

/** Per case: the contacts that the join of a fetchxml tag shows and its filter on each data model, and what the Web API shows. */
const CASES = [
  {
    held: 'self',
    standard: ['own', linkFilter(SELF_BRANCH)],
    enhanced: ['all', ''],
    api: 'own',
  },
  {
    held: 'self and parent',
    standard: ['own', linkFilter(SELF_BRANCH, belowOwnAccount)],
    enhanced: ['none', linkFilter(belowOwnAccount)],
    api: 'own',
  },
  {
    held: 'self and parent of every account',
    standard: ['all', linkFilter(SELF_BRANCH, ofEveryAccount)],
    enhanced: ['all', linkFilter(ofEveryAccount)],
    api: 'all',
  },
  // Recorded on the standard site only.
  {
    held: 'self and parent',
    account: false,
    models: ['standard'],
    standard: ['own', linkFilter(SELF_BRANCH, accountBranch(BELOW_NO_ACCOUNT))],
    api: 'own',
  },
  {
    held: 'self and parent of every account',
    account: false,
    models: ['standard'],
    standard: ['all', linkFilter(SELF_BRANCH, ofEveryAccount)],
    api: 'all',
  },
  { held: 'self and global', standard: ['all', ''], enhanced: ['all', ''], api: 'all' },
  { held: 'none', standard: ['all', ''], enhanced: ['all', ''], api: null },
  {
    held: 'child without a role',
    standard: ['all', linkFilter(ofEveryAccount)],
    enhanced: ['all', linkFilter(ofEveryAccount)],
    api: 'all',
  },
  {
    held: 'child without a role',
    account: false,
    standard: ['other', linkFilter(ofEveryAccount)],
    enhanced: ['other', linkFilter(ofEveryAccount)],
    api: 'other',
  },
];
const PEOPLE = { all: ['Ada', 'Ben'], own: ['Ada'], other: ['Ben'] };

for (const [pipeline, observed] of Object.entries(PIPELINES))
  for (const dataModel of MODELS)
    for (const { held, account = true, api, ...expected } of CASES.filter(
      ({ models }) => !models || models.includes(dataModel),
    ))
      test(`${dataModel}, ${pipeline}: a joined contact, ${held}${account ? '' : ', visitor without an account'}`, async (t) => {
        const site = await joinedContactSite(t, { dataModel, held, account, observed });
        const [shown, filter] = expected[dataModel];
        for (const [name, rows] of [
          ['contact-outer', OUTER[shown]],
          ['contact-inner', INNER[shown]],
        ]) {
          const answer = await site.liquid(name);
          assert.deepEqual([answer.tag, answer.rows, filterOf(answer.xml)], ['', rows, filter], name);
        }
        // A query on the table itself, $expand and the list of contacts apply every permission on both data models.
        const contacts = api ? PEOPLE[api] : [];
        assert.equal((await site.liquid('own-contact')).rows, contacts.map((name) => `${name}/-`).join(';'));
        if (!account && held === 'self and parent')
          assert.match(
            (await site.liquid('own-contact')).xml,
            /attribute="parentaccountid" operator="eq" value="00000000-0000-0000-0000-000000000000"/,
          );
        assert.deepEqual(await site.api('contacts?$select=x_name&$orderby=x_name'), api ? contacts : DENIED);
        assert.deepEqual(await site.api(EXPAND), api ? OUTER[api].split(';') : DENIED);
        // Lists, subgrids and entityview never filter the joined contact.
        assert.deepEqual(await site.grids('contact-outer'), Array(3).fill('R1/Ada;R2/Ben;R3'));
        assert.deepEqual(await site.grids('contact-inner'), Array(3).fill('R1/Ada;R2/Ben'));
        const told = (await site.findings('PERMISSION_JOIN_SELF_UNFILTERED')).map(({ table }) => table);
        assert.equal(told.includes('contact'), held === 'self' && dataModel === 'enhanced');
      });

for (const [pipeline, observed] of Object.entries(PIPELINES)) {
  // @test-kind observation: rec-joined-columns, recorded twice on the enhanced site, 2027-01-01, not signed in
  test(`enhanced, ${pipeline}: a joined contact without any permission shows without a sign-in`, async (t) => {
    const site = await joinedContactSite(t, { dataModel: 'enhanced', held: 'none', observed, anonymous: true });
    assert.equal((await site.liquid('contact-outer')).rows, OUTER.all);
    assert.equal((await site.liquid('contact-inner')).rows, INNER.all);
  });

  // @test-kind security+unproven: a visitor without an account was not recorded beside a Self permission; the Parent branch reaches nobody, so the contact stays hidden as in the recorded query
  test(`enhanced, ${pipeline}: a Parent branch of a visitor without an account hides the visitor's own contact too`, async (t) => {
    const site = await joinedContactSite(t, {
      dataModel: 'enhanced',
      held: 'self and parent',
      account: false,
      observed,
    });
    assert.equal((await site.liquid('contact-outer')).rows, OUTER.none);
    assert.equal((await site.liquid('contact-inner')).rows, INNER.none);
  });

  // @test-kind security+unproven: on the enhanced data model Self was recorded as left out of a fetchxml tag and a lookup of the listed table only; a deeper join and a Web API fetchXml were not recorded, so they keep the filter
  test(`enhanced, ${pipeline}: a Self permission filters the contact behind another join and in a Web API fetchXml`, async (t) => {
    const site = await joinedContactSite(t, { dataModel: 'enhanced', held: 'self', observed });
    const { rows, xml } = await site.liquid('deeper');
    assert.doesNotMatch(rows, /Ben/);
    assert.match(rows, /Ada/);
    assert.ok(xml.includes(SELF_BRANCH));
    assert.deepEqual(await site.api(fetchJoin('inner')), ['R1']);
  });

  for (const dataModel of MODELS) {
    for (const scope of ['contact', 'account'])
      // @test-kind observation: rec-joined-columns, recorded twice on a standard and on an enhanced site, 2027-01-01: a Contact or Account permission without its relationship
      test(`${dataModel}, ${pipeline}: fetchxml fails on the ${scope} permission without its relationship`, async (t) => {
        const site = await joinedContactSite(t, { dataModel, held: `${scope} without relationship`, observed });
        for (const name of ['own-case', 'case-outer', 'case-inner']) {
          const { tag, rows, xml } = await site.liquid(name);
          assert.deepEqual([tag, rows, xml], [BROKEN, '', ''], name);
        }
        // The variable keeps the result of the query before, and the other queries work.
        const after = await site.liquid('case-after');
        assert.deepEqual([after.tag, after.rows], [BROKEN, 'R1/-;R2/-;R3/-']);
        assert.match(after.xml, /<entity name="x_ref">/);
        assert.deepEqual((await site.liquid('contact-inner')).rows, INNER.all);
        assert.deepEqual(await site.grids('case-outer'), Array(3).fill('R1/X1;R2/X3;R3'));
        assert.deepEqual(await site.grids('case-inner'), Array(3).fill('R1/X1;R2/X3'));
        const findings = await site.findings('liquid-runtime-error');
        assert.match(findings[0].message, /'Rule 6' on x_case has \w+ scope and names no relationship/);
      });

    // @test-kind observation: rec-joined-columns, recorded twice on a standard and on an enhanced site, 2027-01-01: a valid Global permission beside the broken one
    test(`${dataModel}, ${pipeline}: a Global permission beside the one without its relationship prevents the error`, async (t) => {
      const held = 'contact without relationship and global';
      const site = await joinedContactSite(t, { dataModel, held, observed });
      assert.deepEqual((await site.liquid('own-case')).rows, 'X1/-;X2/-;X3/-');
      const { tag, rows, xml } = await site.liquid('case-inner');
      assert.deepEqual([tag, rows, filterOf(xml)], ['', 'R1/X1;R2/X3', '']);
    });
  }

  for (const dataModel of MODELS)
    // @test-kind observation: rec-joined-columns, recorded twice on a standard and on an enhanced site, 2027-01-01: the broken permission beside a Parent one that reaches every row
    test(`${dataModel}, ${pipeline}: a Parent permission beside the one without its relationship does not prevent the error`, async (t) => {
      const held = 'contact without relationship and parent';
      const site = await joinedContactSite(t, { dataModel, held, observed });
      for (const name of ['own-contact', 'contact-outer', 'contact-inner', 'nested-outer', 'nested-inner'])
        assert.equal((await site.liquid(name)).tag, BROKEN, name);
      assert.deepEqual(await site.grids('contact-inner'), Array(3).fill('R1/Ada;R2/Ben'));
    });

  for (const [held, shown] of [
    ['self behind a case', 'own'],
    ['self and parent of every account behind a case', 'all'],
  ])
    // @test-kind security+observation: rec-joined-columns, recorded twice on the standard site only, 2027-01-01
    test(`standard, ${pipeline}: ${held} filters the contact behind another join`, async (t) => {
      const site = await joinedContactSite(t, { dataModel: 'standard', held, observed });
      for (const [type, rows] of Object.entries({ outer: OUTER[shown], inner: INNER[shown] })) {
        const answer = await site.liquid(`nested-${type}`);
        assert.deepEqual([answer.tag, answer.rows], ['', rows], type);
        assert.ok(answer.xml.includes(SELF_BRANCH), type);
        const listed = rows.split(';').map((row) => row.split('/')[0]);
        assert.deepEqual(await site.api(fetchNested(type)), listed, type);
      }
    });
}
