import test from 'node:test';
import assert from 'node:assert/strict';
import { parseXmlDocument, planFetch } from '../lib/fetchxml-engine.mjs';
const joins = (n, prefix = 'j') =>
  Array.from(
    { length: n },
    (_, i) => '<link-entity name="record" from="recordid" to="recordid" alias="' + prefix + i + '"/>',
  ).join('');
const predicates = (count, inside = 0) =>
  '<filter>' +
  Array.from(
    { length: count },
    (_, i) =>
      '<filter><link-entity name="record" from="recordid" to="recordid" link-type="any" alias="a' +
      i +
      '">' +
      joins(inside, 'a' + i + 'j') +
      '</link-entity></filter>',
  ).join('') +
  '</filter>';
const plan = (body) =>
  planFetch(
    parseXmlDocument('<fetch><entity name="record"><attribute name="recordid"/>' + body + '</entity></fetch>'),
    { profile: 'sdk' },
  );
// @test-kind contract: the two limits of a query and the counts in the details of the error
test('Dataverse separately budgets ordinary joins and the complete ordinary-plus-filter link tree', () => {
  assert.equal(plan(joins(15)).links.length, 15);
  assert.throws(
    () => plan(joins(16)),
    (e) => e.details.innerCode === '0x8004430d' && e.details.ordinaryLinks === 16,
  );
  assert.equal(plan(predicates(27)).links.length, 27);
  assert.throws(
    () => plan(predicates(28)),
    (e) => e.details.innerCode === '0x8004430d' && e.details.filterLinks === 28,
  );
  assert.equal(plan(joins(15) + predicates(1)).links.length, 16);
  assert.equal(plan(joins(9) + predicates(2, 3)).links.length, 17);
  assert.equal(plan(predicates(1, 15)).links.length, 16);
  assert.throws(
    () => plan(joins(15) + predicates(1, 1)),
    (e) => e.details.ordinaryLinks === 16,
  );
  assert.equal(plan(predicates(13, 1)).links.length, 26);
  assert.throws(
    () => plan(predicates(14, 1)),
    (e) => e.details.ordinaryLinks === 14 && e.details.totalLinks === 28 && e.details.limit === 27,
  );
});

// @test-kind observation: measured 2026-12-23 on Dataverse, each query twice in one session: the check counts in the order of the query and stops at the first limit it meets
test('joins inside a filter link count in the order of the query', () => {
  const text = (body) => {
    try {
      planFetch(
        parseXmlDocument('<fetch><entity name="record"><attribute name="recordid"/>' + body + '</entity></fetch>'),
        { profile: 'sdk', linkBudgetError: 'reported-counts' },
      );
      return null;
    } catch (error) {
      return error.message;
    }
  };
  assert.equal(text(predicates(13, 1)), null);
  const refused = 'Number of link entity: 14, Number of link filter: 14 exceed limit 27.';
  assert.ok(text(predicates(14, 1)).startsWith(refused), text(predicates(14, 1)));
  assert.equal(text(predicates(16, 1)), text(predicates(14, 1)));
  // Links with "not any" and links nested in other filter links count as "any" does.
  const notAny = (count) => predicates(count).replaceAll('link-type="any"', 'link-type="not any"');
  const pairs = (count) =>
    '<filter>' +
    '<link-entity name="record" from="recordid" to="recordid" link-type="any"><filter>'.repeat(count) +
    '</filter></link-entity>'.repeat(count) +
    '</filter>';
  for (const links of [notAny, pairs]) {
    assert.equal(text(links(27)), null);
    assert.match(text(links(28)), /exceed limit 27/);
  }
});
