// @test-kind unproven: finite Liquid filter cases that no recorded case set covers in full.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createPortalRenderer } from '../lib/liquid.mjs';

function renderer(observed, options = {}) {
  return createPortalRenderer(
    {
      templates: {},
      snippets: {},
      settings: { 'Fixture/Quantity': '2' },
      pages: [],
      webFiles: [],
      records: [],
      weblinks: {},
      sitemarkers: {},
      website: {},
      pageTemplates: [],
      observed,
    },
    options,
  );
}

test('observed decimal string multiplication converts literals and source settings through the renderer', async () => {
  const engine = renderer();
  const context = engine.contextForPage({ id: '00000000-0000-4000-8000-000000000001', url: '/', metadata: {} }, '/');
  const source =
    "{{ '2' | times: 1.0 }}|{{ settings['Fixture/Quantity'] | times: 1.0 }}|{{ '2' | decimal | times: 1.0 }}|{{ 2 | times: 1.0 }}";
  assert.equal(await engine.renderString(source, context), '2|2|2|2');
  assert.equal(
    await engine.renderString("{{ 'not-a-number' | times: 1.0 }}"),
    'Liquid error: Input string was not in a correct format.',
  );
});

test('the conversion does not change null, decimal arithmetic and integer repetition', async () => {
  const engine = renderer();
  assert.equal(
    await engine.renderString('{{ nil | times: 1.0 }}|{{ 10 | times: 2.2 }}|{{ 10.0 | divided_by: 3 }}'),
    '|22|3.3333333333333333333333333333',
  );
  assert.equal(
    await engine.renderString("{% assign repeated = '2' | times: 2 %}{{ repeated | size }}:{{ repeated | join: ',' }}"),
    '2:2,2',
  );
});

test('explicit renderer observations override a portal observation', async () => {
  const engine = renderer(
    { liquidStripHtmlScriptText: 'remove' },
    { observed: { liquidStripHtmlScriptText: 'preserve' } },
  );
  assert.equal(await engine.renderString("{{ 'a<script>b</script>' | strip_html }}"), 'ab');
});

test('a text times a decimal prints the recorded number', async () => {
  const facts = JSON.parse(
    readFileSync(new URL('./fixtures/power-pages-historical-numeric-facts.json', import.meta.url)),
  );
  assert.equal(facts.source, "{{ '2' | times: 1.0 }}");
  assert.equal(facts.output, '2');
  assert.equal(await renderer().renderString(facts.source), facts.output);
});

test('observed times dispatch preserves the verified integer operand and string-array rejection envelopes', async () => {
  const engine = renderer();
  assert.equal(
    await engine.renderString("{{ 2 | times: '2' }}|{{ 2 | times: 'bad' }}"),
    'Liquid error: Parameter count mismatch.|Liquid error: Parameter count mismatch.',
  );
  assert.equal(
    await engine.renderString("{% assign values = 'a,b' | split: ',' %}{{ values | times: 2 }}"),
    'Liquid error: Parameter count mismatch.',
  );
  assert.equal(
    await engine.renderString("{% assign values = 'a,b' | split: ',' %}{{ values | times: 2.0 }}"),
    "Liquid error: Unable to cast object of type 'System.String[]' to type 'System.IConvertible'.",
  );
  assert.equal(
    await engine.renderString(
      "{% assign values = 'abc' | times: 2 %}{{ values }}|{{ values | size }}|{{ values | join: ',' }}",
    ),
    'abcabc|2|abc,abc',
  );
});

test('times converts a text for a decimal input and refuses a mixed collection as an operator without a type pair', async () => {
  const observed = renderer();
  assert.equal(await observed.renderString("{{ 2.0 | times: '2' }}"), '4');
  assert.equal(
    await observed.renderString('{{ values | times: 2.0 }}', { values: [1, 'two'] }),
    "Liquid error: The binary operator Multiply is not defined for the types 'System.Object[]' and 'System.Decimal'.",
  );
});

test('observed filter errors preserve the verified invocation and collection envelopes', async () => {
  const engine = renderer();
  assert.equal(
    await engine.renderString('a{{ 1 | divided_by: 0 }}b'),
    'aLiquid error: Exception has been thrown by the target of an invocation.b',
  );
  assert.equal(
    await engine.renderString("a{{ 'invalid-number' | minus: 1 }}b"),
    'aLiquid error: Parameter count mismatch.b',
  );
  assert.equal(
    await engine.renderString("{% assign values = 'c,a,b,a' | split: ',' %}a{{ values | batch: 0 | size }}b"),
    'aLiquid error: Value must be positive and non-zero.\r\nParameter name: sizeb',
  );
  assert.equal(
    await engine.renderString("{% assign values = 'c,a,b,a' | split: ',' %}a{{ values | then_by: 'size' | size }}b"),
    "aLiquid error: Object of type 'System.String[]' cannot be converted to type 'System.Linq.IOrderedEnumerable`1[System.Object]'.b",
  );
});

test('division of a decimal by zero is a number, and then_by names the type of a mixed collection', async () => {
  const observed = renderer();
  assert.equal(await observed.renderString('{{ 1.0 | divided_by: 0 }}'), '∞');
  assert.equal(
    await observed.renderString("{{ values | then_by: 'size' }}", { values: [1, 'two'] }),
    "Liquid error: Object of type 'System.Object[]' cannot be converted to type 'System.Linq.IOrderedEnumerable`1[System.Object]'.",
  );
  assert.equal(
    await observed.renderString(
      "{% assign values = 'a,b' | split: ',' | order_by: 'size' %}{{ values | then_by: 'size' | join: ',' }}",
    ),
    'a,b',
  );
});

test('observed followups distinguish string math, negative batches and empty collection types', async () => {
  const engine = renderer();
  assert.equal(
    await engine.renderString("{{ '2' | minus: 1 }}|{{ 'bad' | minus: 1.0 }}|{{ 1 | divided_by: '0' }}"),
    'Liquid error: Parameter count mismatch.|Liquid error: Input string was not in a correct format.|Liquid error: Parameter count mismatch.',
  );
  assert.equal(
    await engine.renderString('{{ values | batch: -1 }}', { values: [] }),
    'Liquid error: Value must be positive and non-zero.\r\nParameter name: size',
  );
  assert.equal(
    await engine.renderString("{{ values | then_by: 'size' }}", { values: [] }),
    "Liquid error: Object of type 'System.Linq.Enumerable+WhereArrayIterator`1[System.Object]' cannot be converted to type 'System.Linq.IOrderedEnumerable`1[System.Object]'.",
  );
});

test('observed decimal-zero division remains a numeric scalar through verified downstream filters', async () => {
  const engine = renderer();
  assert.equal(
    await engine.renderString(
      '{% assign v = 1 | divided_by: 0.0 %}{{ v }}|{{ v | size }}|{{ v | plus: 1 }}|{{ v | times: 2 }}',
    ),
    '∞|0|∞|∞',
  );
  assert.equal(await engine.renderString('{{ 10.0 | divided_by: 3 }}'), '3.3333333333333333333333333333');
});

test('observed filter registration preserves unknown-filter passthrough and required currency parameter names', async () => {
  const engine = renderer();
  assert.equal(
    await engine.renderString(
      "{{ '<b>x</b>' | json }}|{% assign v = 'c,a,b,a' | split: ',' %}{{ v | json | join: ',' }}|{{ v | sort_natural | join: ',' }}",
    ),
    '<b>x</b>|c,a,b,a|c,a,b,a',
  );
  assert.equal(
    await engine.renderString("{{ 1234.5 | currency }}|{{ 1234.5 | currency: 'amount' }}"),
    "Liquid syntax error: Error - Filter 'currency' does not have a default value for 'record' and no value was supplied|Liquid syntax error: Error - Filter 'currency' does not have a default value for 'attribute' and no value was supplied",
  );
  assert.equal(
    await engine.renderString(
      "{{ '<b>x</b>' | json }}|{{ 1234.5 | currency: 'en-US' }}|{{ 'a,B' | split: ',' | sort_natural | join: ',' }}",
    ),
    "<b>x</b>|Liquid syntax error: Error - Filter 'currency' does not have a default value for 'attribute' and no value was supplied|a,B",
  );
});

test('observed HTML void serialization preserves sanitized attributes and independently gates input elements', async () => {
  const engine = renderer();
  assert.equal(
    await engine.renderString('{{ \'<img src=x alt="value/>suffix"><br><hr>\' | html_safe_escape }}'),
    '<img src="x" alt="value/&gt;suffix"><br><hr>',
  );
  assert.equal(
    await engine.renderString(
      "{{ '<b onclick=alert(1)>label</b><img src=javascript:alert(1) onerror=alert(1)><script>alert(1)</script>' | html_safe_escape }}",
    ),
    '<b>label</b><img>',
  );
  assert.equal(await engine.renderString("{{ '<input type=text value=probe disabled>' | html_safe_escape }}"), '');
  const inputs = renderer({ liquidHtmlSafeInput: 'observed' });
  assert.equal(
    await inputs.renderString(
      "{{ '<input type=text value=probe disabled onclick=alert(1) formaction=javascript:alert(1)>' | html_safe_escape }}",
    ),
    '<input type="text" value="probe" disabled="">',
  );
});

test('generated breaks are HTML void elements and user text stays', async () => {
  const source = '{% capture v %}first\nsecond{% endcapture %}{{ v | newline_to_br }}|{{ v | text_to_html }}';
  assert.equal(await renderer().renderString(source), 'first<br>\nsecond|<p>first<br>second</p>');
});

test('observed path_and_query includes fragments in a present query without changing other URL filters', async () => {
  const engine = renderer();
  const source = "{{ 'https://example.test:8443/path?existing=one#fragment' | path_and_query }}";
  assert.equal(await engine.renderString(source), '/path?existing=one%23fragment');
  assert.equal(
    await engine.renderString("{{ '/path?existing=one#fragment#two' | path_and_query }}"),
    '/path?existing=one%23fragment%23two',
  );
  assert.equal(
    await engine.renderString("{{ 'https://example.test/path?existing=one%23fragment' | path_and_query }}"),
    '/path?existing=one%23fragment',
  );
  assert.equal(
    await engine.renderString(
      "{{ 'https://example.test/path#fragment' | path_and_query }}|{{ '#fragment' | path_and_query }}|{{ 'https://example.test/path?x=1#fragment' | path }}",
    ),
    '/path||/path',
  );
});
