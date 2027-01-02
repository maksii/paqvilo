// @test-kind security+observation: rec-joined-columns, recorded 2027-01-01 on a hosted standard Bootstrap 3 site and an enhanced Bootstrap 5 site, two runs each, signed in: a Contact or Account permission that names no relationship on the table that a list, a page or the Web API reads
import test from 'node:test';
import assert from 'node:assert/strict';
import { EXPAND, brokenText, fetchJoin, joinedContactSite } from './support/joined-contact-site.mjs';

const MODELS = ['standard', 'enhanced'];
const PIPELINES = { default: undefined, 'native-classic': { tablePermissionQueryPipeline: 'native-classic' } };
const FAILED = '500 9004010A',
  DENIED = '403 90040120';
const INVOCATION = 'Liquid error: Exception has been thrown by the target of an invocation.';
/** The message of a refused Web API request, which names the table without Read. */
const refusal = async (site, route) => {
  const { status, body } = await site.get(`/_api/${route}`);
  return [status, JSON.parse(body).error.message];
};
const noReadOfContact = [403, "You don't have permission to read the contact table."];

for (const [pipeline, observed] of Object.entries(PIPELINES))
  for (const dataModel of MODELS) {
    for (const scope of ['contact', 'account'])
      test(`${dataModel}, ${pipeline}: a list, a subgrid and a page fail on the ${scope} permission without its relationship`, async (t) => {
        const listed = `${scope} without relationship`;
        const site = await joinedContactSite(t, { dataModel, held: 'global', listed, observed });
        for (const name of ['contact-outer', 'contact-inner', 'case-outer', 'case-inner']) {
          for (const grid of ['list', 'subgrid']) {
            const { status, body } = await site[grid](name);
            assert.deepEqual(
              [status, body],
              [500, { InternalServerError: 500, Message: brokenText(8) }],
              `${grid} ${name}`,
            );
          }
          // One error for `records` and one for `total_records`; the rest of the page renders.
          assert.equal((await site.get(`/${name}-view/`)).body.trim(), INVOCATION + INVOCATION, name);
          assert.equal((await site.liquid(name)).tag, `Liquid error: ${brokenText(8)}`, name);
        }
        const [finding] = await site.findings('PERMISSION_RELATIONSHIP_MISSING');
        assert.match(finding.message, /'Rule 8' on x_ref has \w+ scope and names no relationship/);
        assert.equal(await site.api('x_refs?$select=x_name'), FAILED);
      });

    test(`${dataModel}, ${pipeline}: a Global permission beside the one without its relationship prevents every error`, async (t) => {
      const listed = 'contact without relationship and global';
      const site = await joinedContactSite(t, { dataModel, held: 'global', listed, observed });
      assert.deepEqual(await site.grids('contact-outer'), Array(3).fill('R1/Ada;R2/Ben;R3'));
      assert.deepEqual(await site.grids('contact-inner'), Array(3).fill('R1/Ada;R2/Ben'));
      assert.equal((await site.liquid('own-ref')).rows, 'R1/-;R2/-;R3/-');
      assert.deepEqual(await site.api('x_refs?$select=x_name&$orderby=x_name'), ['R1', 'R2', 'R3']);
      assert.deepEqual(await site.api(fetchJoin('inner')), ['R1', 'R2']);
      assert.deepEqual(await site.findings('PERMISSION_RELATIONSHIP_MISSING'), []);
    });

    // The probe of both sites: the table itself, with a Parent permission that reaches every row.
    test(`${dataModel}, ${pipeline}: a Parent permission beside the one without its relationship does not rescue a Web API list`, async (t) => {
      const site = await joinedContactSite(t, {
        dataModel,
        held: 'contact without relationship and parent',
        observed,
      });
      assert.equal(await site.api('contacts?$select=x_name'), FAILED);
      assert.deepEqual(await site.api('x_refs?$select=x_name&$orderby=x_name'), ['R1', 'R2', 'R3']);
    });
  }

for (const [pipeline, observed] of Object.entries(PIPELINES)) {
  // @test-kind security+observation: rec-joined-columns, recorded 2027-01-01 on the standard site only, two runs: a visitor without Read on contact
  test(`standard, ${pipeline}: a joined or expanded table without Read is refused before the permission without its relationship fails`, async (t) => {
    const listed = 'contact without relationship';
    const site = await joinedContactSite(t, { dataModel: 'standard', held: 'none', listed, observed });
    for (const route of [EXPAND, fetchJoin('outer'), fetchJoin('inner')])
      assert.deepEqual(await refusal(site, route), noReadOfContact, route);
    assert.equal(await site.api('x_refs?$select=x_name'), FAILED);
  });

  // @test-kind security+observation: rec-joined-columns, recorded 2027-01-01 on the enhanced site only, two runs each: a visitor with Read on contact
  test(`enhanced, ${pipeline}: a Web API fetchXml fails on the permission without its relationship`, async (t) => {
    const listed = 'contact without relationship';
    const own = await joinedContactSite(t, { dataModel: 'enhanced', held: 'global', listed, observed });
    for (const route of [EXPAND, fetchJoin('outer'), fetchJoin('inner')])
      assert.equal(await own.api(route), FAILED, route);
    const held = 'contact without relationship and parent';
    const joined = await joinedContactSite(t, { dataModel: 'enhanced', held, observed });
    for (const type of ['outer', 'inner']) assert.equal(await joined.api(fetchJoin(type)), FAILED, type);
    assert.deepEqual(await joined.api('x_refs?$select=x_name&$orderby=x_name'), ['R1', 'R2', 'R3']);
    assert.deepEqual(await joined.grids('contact-inner'), Array(3).fill('R1/Ada;R2/Ben'));
  });
}

// @test-kind security+unproven: no recording has a Web API fetchXml of a standard site over such a permission alone, nor a request that also names a table without Read on an enhanced site; the answers stay as they were and show no row
test('an unrecorded request over the permission without its relationship stays refused', async (t) => {
  const listed = 'contact without relationship';
  const standard = await joinedContactSite(t, { dataModel: 'standard', held: 'global', listed });
  assert.equal(await standard.api(fetchJoin('inner')), DENIED);
  // The permission alone on a joined table.
  const joined = await joinedContactSite(t, {
    dataModel: 'enhanced',
    held: 'contact without relationship on contacts',
  });
  assert.equal(await joined.api(fetchJoin('inner')), DENIED);
  const enhanced = await joinedContactSite(t, { dataModel: 'enhanced', held: 'none', listed });
  assert.equal(await enhanced.api(EXPAND), FAILED);
  assert.equal(await enhanced.api(fetchJoin('inner')), DENIED);
});
