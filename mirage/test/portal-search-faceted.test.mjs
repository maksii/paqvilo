// @test-kind unproven: the request and answer keys are those that the platform's page script sends and reads; the hosted service of a standard site failed for every query, so its refusals here are a local model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { facetedSearchAnswer, searchServiceWebsite } from '../lib/portal-search-faceted.mjs';

const request = (values) => ({ isFacetedSearch: true, parameters: { Query: 'lantern' }, ...values });

test('a search request that Mirage cannot answer is refused with its reason', async () => {
  const refused = (body, code) => assert.rejects(facetedSearchAnswer(body, { portal: {} }), { code });
  await refused({ parameters: { Query: 'lantern' } }, 'PORTAL_SEARCH_REQUEST_UNSUPPORTED');
  await refused(
    request({ facetConstraints: [{ FacetName: 'rating', Constraints: ['4'] }] }),
    'PORTAL_SEARCH_FACET_UNSUPPORTED',
  );
  await refused(request({ pageNumber: 0 }), 'PORTAL_SEARCH_REQUEST_INVALID');
  await refused(request({ parameters: { Query: 7 } }), 'PORTAL_SEARCH_REQUEST_INVALID');
  await refused(request({ facetConstraints: 'x' }), 'PORTAL_SEARCH_REQUEST_INVALID');
});

test('the search service path names a website', () => {
  assert.equal(searchServiceWebsite('/_services/search/abc'), 'abc');
  assert.equal(searchServiceWebsite('/_services/search/abc/GetLocalizedLabels'), null);
});
