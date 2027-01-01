// @test-kind observation: characters in a $filter literal on the direct Dataverse Web API over loopback HTTP, checked against live answers recorded on 2026-12-17 (dec17 runs open39 query.* and open40 path.zero.select, path.one.filter, path.unit.filter, path.nonchar.filter); invented schema, not replay cases
// The condition is written as XML (dataverse-records.mjs, xmlCharacterProblem in record-value-coercion.mjs): a character XML 1.0 cannot write
// fails the read with 500 0x0 and names the character, except U+0000, which shows as '.'.
import test from 'node:test';
import assert from 'node:assert/strict';
import { queryRulesApi } from './support/dataverse-query-rules.mjs';

const invalid = (shown, code) => [500, '0x0', `'${shown}', hexadecimal value 0x${code}, is an invalid character.`];

test('a $filter literal with a character XML cannot write fails the read and names the character', async (t) => {
  const { get } = await queryRulesApi(t);
  // [recorded step, $filter, [status, code, message]]
  const cases = [
    ['open39 query.zero', "name eq 'a%00b'", invalid('.', '00')],
    ['open40 path.zero.select', "contains(name,'a%00b')", invalid('.', '00')],
    ['open40 path.one.filter', "name eq 'a%01b'", invalid('\u0001', '01')],
    ['open40 path.unit.filter', "name eq 'a%1Fb'", invalid('\u001f', '1F')],
    ['open40 path.nonchar.filter', "name eq 'a%EF%BF%BFb'", invalid('\uffff', 'FFFF')],
  ];
  for (const [step, filter, expected] of cases) {
    const answer = await get(`widgets?$select=name&$filter=${filter}`);
    assert.deepEqual([answer.status, answer.json?.error?.code, answer.json?.error?.message], expected, step);
  }
  // open39 query.tab, query.plus, query.encoded, query.amp, query.question, query.double, query.angle: in the query a tab and
  // the signs the servers refuse in a path are read as text.
  for (const literal of ['a%09b', 'a+b', 'a%2Bb', 'a%26b', 'a?b', 'a%2541b', 'a%3Cb%3E']) {
    const answer = await get(`widgets?$select=name&$filter=name eq '${literal}'`);
    assert.equal(answer.status, 200, literal);
    assert.deepEqual(answer.json.value, [], literal);
  }
});
