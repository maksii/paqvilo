// @test-kind observation: recorded on a hosted Power Pages site, 2026-12-24, two agreeing runs, one page for each template: a quoted text does not protect an end mark
import test from 'node:test';
import assert from 'node:assert/strict';
import { scanTokens } from '../liquid-inventory.mjs';
import { drainFixture } from '../testing/owned-fixture.mjs';
import { monitorPortal, monitorState, startMonitorRuntime } from './support/monitor-runtime.mjs';

const STOPPED = String.raw`Variable '{{ "a %}' was not properly terminated with regexp: (?-mix:\}\})`;
// [template, what the whole page prints]
const PAGES = [
  ['{% assign x = "a %} b" %}X[{{ x }}]', ' b" %}X[]'],
  ["{% assign x = 'a %} b' %}X[{{ x }}]", " b' %}X[]"],
  ["I[{% if 'a %} b' == 'a %} b' %}yes{% else %}no{% endif %}]", 'I[no]'],
  [`I[{% include 'x_part' v: "a %} b" %}]`, 'I[V[] b" %}]'],
  ['{% assign x = "a b" %}X[{{ x }}]', 'X[a b]'],
  ['{% assign x = "a }} b" %}X[{{ x }}]', 'X[a }} b]'],
  ['X[{{ "a }} b" }}]', 'X[ b" }}]'],
  ['X[{{ "a %} b" }}]', STOPPED],
  ["X[{{ 'a }} b' }}] after", "X[ b' }}] after"],
  ['X[{{ "a }} b" | upcase }}] after', 'X[ b" | upcase }}] after'],
  ['before X[{{ "a %} b" }}] after', STOPPED],
  ['X[{{ "a {{ b" }}] Y[{{ "a {% b" }}] after', 'X[a {{ b] Y[a {% b] after'],
];

test('a tag ends at its first %} and an output at its first }} or %}, quoted or not', async (t) => {
  const closers = [];
  t.after(() => drainFixture(closers));
  const extra = {
    'Part.webtemplate.yml': 'adx_webtemplateid: part\nadx_name: x_part',
    'Part.webtemplate.source.html': 'V[{{ v }}]',
  };
  for (const [index, [source]] of PAGES.entries()) {
    const name = `p${index}`;
    extra[`${name}.webpage.yml`] =
      `adx_webpageid: ${name}\nadx_name: ${name}\nadx_partialurl: ${name}\nadx_parentpageid: home\nadx_pagetemplateid: ${name}`;
    extra[`${name}.pagetemplate.yml`] =
      `adx_pagetemplateid: ${name}\nadx_name: ${name}\nadx_webtemplateid: ${name}\nadx_usewebsiteheaderandfooter: false`;
    extra[`${name}.webtemplate.yml`] = `adx_webtemplateid: ${name}\nadx_name: ${name}`;
    extra[`${name}.webtemplate.source.html`] = source;
  }
  const files = monitorPortal({ name: 'Ends', source: '', extra });
  const { sim } = await startMonitorRuntime(closers, { prefix: 'liquid-ends-', files, state: monitorState() });
  for (const [index, [source, printed]] of PAGES.entries()) {
    const response = await fetch(`${sim.url}/p${index}/`);
    assert.deepEqual([response.status, await response.text()], [200, `${printed}\r\n`], source);
  }
});

// @test-kind contract: mirage/docs/liquid-parity.md: the inventory of a template reads the same tags and outputs as the page
test('the template inventory ends a tag and an output at the same marks', () => {
  const read = (source) => scanTokens(source, new Set()).map(({ markup, closed }) => [markup, closed]);
  assert.deepEqual(read('{{ "a }} b" }}{% assign x = "a %} b" %}'), [
    [' "a ', true],
    [' assign x = "a ', true],
  ]);
  assert.deepEqual(read('{{ "a %}{{ b }}'), [
    [' "a ', false],
    [' b ', true],
  ]);
});
