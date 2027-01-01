// @test-kind contract: query-local metadata work and predicate evaluation over invented rows
import test from 'node:test';
import assert from 'node:assert/strict';
import { compileOperator } from '../lib/dataverse-conditions.mjs';
import { valuesEqual } from '../lib/dataverse-values.mjs';
import { compileODataPredicate, evaluateApply, parseApply, parseODataExpression } from '../lib/odata-query.mjs';
import { exactNumeric } from '../lib/exact-numeric.mjs';
import { queryRulesApi } from './support/dataverse-query-rules.mjs';

test('a Web API filter projects relationships once per table in each phase of a read', async (t) => {
  const { get, store } = await queryRulesApi(t);
  const resolveMapping = store.resolveMapping.bind(store);
  let walks = 0;
  store.resolveMapping = (...args) => {
    const mapping = resolveMapping(...args);
    if (mapping.logicalName === 'widget')
      mapping.relationships = new Proxy(mapping.relationships, {
        ownKeys(target) {
          walks++;
          return Reflect.ownKeys(target);
        },
      });
    return mapping;
  };
  const names = async (filter) => {
    walks = 0;
    const { status, json } = await get(`widgets?$select=name&$filter=${encodeURIComponent(filter)}`);
    assert.equal(status, 200);
    return json.value.map((row) => row.name);
  };
  const lookup = (n) => Array.from({ length: n }, (_, i) => `name eq 'W${i + 3} '`).join(' or ');
  assert.deepEqual(await names(lookup(1)), ['w3']);
  const one = walks;
  assert.ok(one > 0);
  assert.deepEqual(await names(lookup(50)), ['w3']);
  assert.equal(walks, one);
  assert.deepEqual(await names("contains(name,'3') or startswith(name,'xyz')"), ['w3']);
  assert.equal(walks, one);
  assert.deepEqual(await names("contains(makerid/name,'ac') and widget_parts/any(p:p/name eq 'p2')"), ['w1']);
  assert.deepEqual(await names("widget_parts/all(p:startswith(p/name,'p3'))"), ['w2']);
});

const definition = { dataverseType: 'nvarchar' };

test('an ungrouped count needs only the filtered length and extremes compare each candidate once', () => {
  let visits = 0,
    comparisons = 0;
  const rows = Array.from({ length: 500 }, (_, i) => ({ amount: (i * 179) % 500 }));
  const input = new Proxy(rows, {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) visits++;
      return Reflect.get(target, key, receiver);
    },
  });
  const ctx = {
    pathValue: (row) => row.amount,
    pathDefinition: () => ({ dataverseType: 'int' }),
    settings: {
      get collation() {
        comparisons++;
        return 'CI_AI';
      },
    },
  };
  assert.deepEqual(evaluateApply(parseApply('aggregate($count as n)'), input, ctx).rows, [{ n: 500 }]);
  assert.equal(visits, 0);
  const steps = parseApply('aggregate(amount with min as lo,amount with max as hi)');
  assert.deepEqual(evaluateApply(steps, input, ctx).rows, [{ lo: 0, hi: 499 }]);
  assert.ok(comparisons <= 2 * rows.length, `${comparisons} collation reads for two extremes`);
});

test('ungrouped extremes keep the first minimum and last maximum across ties and preserve exact values', () => {
  const steps = parseApply('aggregate(amount with min as lo,amount with max as hi,$count as n)');
  const run = (values, type) =>
    evaluateApply(steps, values, {
      pathValue: (value) => value,
      pathDefinition: () => ({ dataverseType: type }),
    }).rows[0];
  assert.deepEqual(run([], 'int'), { n: 0 });
  assert.deepEqual(run([null, '', undefined], 'int'), { n: 3 });
  assert.deepEqual(run(['Z', 'é', 'E ', 'z '], 'nvarchar'), { lo: 'é', hi: 'z ', n: 4 });
  const high = exactNumeric('9007199254740993', 'Int64');
  const precise = run([high, 9007199254740992, null], 'bigint');
  assert.deepEqual(precise, { lo: 9007199254740992, hi: high, n: 3 });
  assert.notEqual(precise.hi, high);
  assert.deepEqual(run([true, 'b', 1, 'a', false], 'nvarchar'), { lo: false, hi: 'b', n: 5 });
});

test('a same-column code list reads the value once and still checks each row for hidden columns', () => {
  const expression = Array.from({ length: 50 }, (_, i) => `code eq 'term ${i}'`).join(' or ');
  const predicate = compileODataPredicate(
    parseODataExpression(expression),
    { logicalName: 'term' },
    {
      definition: () => definition,
      hiddenColumn: (_, column) => (row) => row.hidden === column,
    },
  );
  let reads = 0;
  const row = {
    get code() {
      reads++;
      return 'Térm 49 ';
    },
  };
  assert.equal(predicate(row), true);
  assert.equal(reads, 1);
  row.hidden = 'code';
  assert.equal(predicate(row), false);
  assert.equal(predicate({ code: null }), false);
  assert.equal(predicate({ code: 'term 50' }), false);
});

test('text alternatives and in lists keep scalar comparison rules across collations', () => {
  const id = 'a0000000-0000-4000-8000-000000000001';
  const values = ['Café ', 'straße', id, '2026-01-03'];
  const expression = values.map((value) => `code eq '${value}'`).join(' or ');
  for (const collation of ['CI_AI', 'CI_AS', 'CS_AS']) {
    const settings = { collation };
    const matches = compileODataPredicate(
      parseODataExpression(expression),
      { logicalName: 'term' },
      {
        definition: () => definition,
        settings,
      },
    );
    const included = compileOperator('in', { definition, values, settings });
    const excluded = compileOperator('not-in', { definition, values, settings });
    for (const code of [
      'CAFE',
      'café',
      'Café',
      'STRASSE',
      'straße',
      id,
      `{${id.toUpperCase()}}`,
      'á' + id.slice(1),
      '2026-01-03T00:00:00Z',
      null,
      '',
    ]) {
      const expected = values.some((value) => valuesEqual(code, value, { kind: 'string', collation }));
      assert.equal(matches({ code }), expected, collation + ' or ' + code);
      assert.equal(included(code), expected, collation + ' in ' + code);
      assert.equal(excluded(code), !expected, collation + ' not-in ' + code);
    }
  }
});

test('a string filter resolves a protected path once per row and keeps hidden values unknown', () => {
  let visits = 0;
  let definitions = 0;
  const ctx = {
    hiddenColumn: () => (row) => {
      visits++;
      return row.hidden;
    },
    definition: () => {
      definitions++;
      return definition;
    },
  };
  const filter = (text) => compileODataPredicate(parseODataExpression(text), { logicalName: 'item' }, ctx);
  for (const expression of ["contains(name,'strasse')", "startswith(name,'stra')", "endswith(name,'sse')"]) {
    visits = 0;
    definitions = 0;
    const matches = filter(expression);
    assert.equal(matches({ name: 'Straße' }), true);
    assert.equal(visits, 1);
    assert.equal(matches({ name: 'Straße', hidden: true }), false);
    assert.equal(visits, 2);
    assert.equal(definitions, 1);
    assert.equal(filter('not ' + expression)({ name: 'other', hidden: true }), false);
  }
  assert.equal(filter("contains(name,'a_b')")({ name: 'a1b' }), true);
  assert.equal(filter("contains(name,'a[12]b')")({ name: 'a3b' }), false);
});
