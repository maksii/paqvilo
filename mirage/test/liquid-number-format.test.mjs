// @test-kind compatibility: decimal.ToString of the .NET Framework as Microsoft Learn documents it (standard and custom numeric format strings); expected texts checked against the .NET SDK
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createFilters } from '../lib/liquid-filters.mjs';
import { NetDecimal } from '../lib/liquid-dotnet.mjs';
import { formatNetNumber, numberCulture } from '../lib/liquid-number-format.mjs';
import { createPortalRenderer } from '../lib/liquid.mjs';
import { drainFixture } from '../testing/owned-fixture.mjs';
import { monitorPortal, monitorState, startMonitorRuntime } from './support/monitor-runtime.mjs';

const NBSP = '\u00a0';
const filters = createFilters({});
const format = (value, pattern) => formatNetNumber(NetDecimal.parse(value), pattern);
const render = (source) =>
  createPortalRenderer({ templates: {}, pages: [], snippets: {}, settings: {} }).renderString(source);

test('custom formats pad with the zeros of the pattern, before the sign and the separators', () => {
  for (const [value, pattern, expected] of [
    ['5', '000', '005'],
    ['42', '00000', '00042'],
    ['-5', '000', '-005'],
    ['5', '00.0', '05.0'],
    ['1234.5', '0,000,000', '0,001,235'],
    ['1234.5', '#,##0.00', '1,234.50'],
    ['0', '#', ''],
    ['0.5', '#.##', '.5'],
    ['0.5', '0.##', '0.5'],
    ['1234567.891', '0,', '1235'],
    ['1234567.891', '0,,.0', '1.2'],
    ['0.125', '0%', '13%'],
    ['0.125', '0‰', '125‰'],
    ['1234.5', '0.0 kg', '1234.5 kg'],
    ['-1234.5', '0.00;(0.00)', '(1234.50)'],
    ['0', '0;;zero', 'zero'],
    ['-0.0004', '0.00;(0.00);nil', 'nil'],
    ['-0.0004', '0.00', '0.00'],
    ['1500', '0.###E+0', '1.5E+3'],
    ['5', String.raw`\#0'x'`, '#5x'],
    ['5', '0"a;b"', '5a;b'],
    ['12345678901234567890.123', '#,#.###', '12,345,678,901,234,567,890.123'],
  ])
    assert.equal(format(value, pattern), expected, `${value} as ${pattern}`);
});

test('a very long custom format takes time in proportion to its length', () => {
  const started = performance.now();
  assert.equal(format('5', '0,'.repeat(30000)).length, 30000 + 9999);
  assert.ok(performance.now() - started < 5000, 'the format is read once');
});

test('standard formats follow System.Decimal, which refuses D, X and R', async () => {
  for (const [value, pattern, expected] of [
    ['1234.5', 'N', '1,234.50'],
    ['1234.5', 'F0', '1235'],
    ['-1234.5', 'C', '($1,234.50)'],
    ['1.50', 'G', '1.50'],
    ['1.50', '', '1.50'],
    ['1234.5', 'G3', '1.23E+03'],
    ['1234.5', 'e2', '1.23e+003'],
    ['12345678901234567890.125', 'N2', '12,345,678,901,234,567,890.13'],
  ])
    assert.equal(format(value, pattern), expected, `${value} as ${pattern}`);
  for (const pattern of ['D', 'D3', 'X2', 'R', 'A5'])
    assert.throws(() => format('5', pattern), /Format specifier was invalid\./, pattern);
  assert.equal(await render("{{ 5 | format: 'D3' }}"), 'Liquid error: Format specifier was invalid.');
});

/** Rows of [output expression, recorded text], with the text Mirage prints in place of the recorded one. */
const printed = async (rows, options) => {
  const renderer = createPortalRenderer({ templates: {}, pages: [], snippets: {}, settings: {} }, options);
  const results = [];
  for (const [source] of rows) results.push([source, await renderer.renderString(`{{ ${source} }}`)]);
  return results;
};

// @test-kind observation: recorded on an English Power Pages site, 2026-12-22, two runs: percent formats without a culture, in de-DE and in fr-FR, with an ordinary space before the sign where there is one
test('a percent format has no space in English and an ordinary one in German and French', async () => {
  const rows = [
    ["0.5 | format: 'P'", '50.00%'],
    ["0.5 | format: 'P0'", '50%'],
    ["0.5 | format: 'P1'", '50.0%'],
    ["0.5 | format: '#0.##%'", '50%'],
    ["-1234.567 | format: 'P'", '-123,456.70%'],
    ["'0.5' | format: 'P'", '50.00%'],
    ["0.5 | format: 'P', 'de-DE'", '50,00 %'],
    ["-1234.567 | format: 'P', 'de-DE'", '-123.456,70 %'],
    ["0.5 | format: 'P', 'fr-FR'", '50,00 %'],
    ["-1234.567 | format: 'P', 'fr-FR'", `-123${NBSP}456,70 %`],
    ["0.5 | format: '#0.##%', 'de-DE'", '50%'],
    ["0.5 | format: '#0.##%', 'fr-FR'", '50%'],
  ];
  assert.deepEqual(await printed(rows), rows);
});

// @test-kind observation: recorded on an English Power Pages site, 2026-12-22, two runs: optional digits, the scaling comma, D and D3, and N with a precision of two and of three digits
test('optional digits, a scaling comma, D and a precision of three digits print as a portal prints them', async () => {
  const refused = 'Liquid error: Format specifier was invalid.';
  const rows = [
    ["0 | format: '#'", ''],
    ["0.4 | format: '#'", ''],
    ["0.5 | format: '#.##'", '.5'],
    ["-0.5 | format: '#.##'", '-.5'],
    ["0 | format: '#.##'", ''],
    ["12345 | format: '0,'", '12'],
    ["499 | format: '0,'", '0'],
    ["12500 | format: '0,'", '13'],
    ["13500 | format: '0,'", '14'],
    ["5 | format: 'D'", refused],
    ["5 | format: 'D3'", refused],
    ["1.5 | format: 'D'", refused],
    ["1.5 | format: 'D3'", refused],
    ["1.5 | format: 'N99'", `1.5${'0'.repeat(98)}`],
    ["1.5 | format: 'N100'", 'N102'],
    ["1 | format: 'N100'", 'N101'],
  ];
  assert.deepEqual(await printed(rows), rows);
});

// @test-kind observation: recorded on an English Power Pages site whose base currency is not the dollar, 2026-12-22, two runs: format C by culture, and the text for an unknown culture
test('a currency format follows the culture argument, and an unknown culture is refused', async () => {
  const rows = [
    ["1234567.89 | format: 'C'", '$1,234,567.89'],
    ["-1234.57 | format: 'C'", '($1,234.57)'],
    ["1234567.89 | format: 'C', 'en-US'", '$1,234,567.89'],
    ["-1234.57 | format: 'C', 'en-US'", '($1,234.57)'],
    ["1234567.89 | format: 'C', 'de-DE'", '1.234.567,89 €'],
    ["-1234.57 | format: 'C', 'de-DE'", '-1.234,57 €'],
    ["1234567.89 | format: 'C', 'fr-FR'", `1${NBSP}234${NBSP}567,89 €`],
    [
      "0.5 | format: 'P', 'nowhere'",
      'Liquid error: Culture is not supported.\r\nParameter name: name\r\nnowhere is an invalid culture identifier.',
    ],
  ];
  assert.deepEqual(await printed(rows, { baseCurrency: () => ({ currencysymbol: '€' }) }), rows);
});

// @test-kind observation: recorded on an English Power Pages site, 2026-12-22: there is no percent filter, currency takes no culture alone, and base_currency ignores its argument
test('percent does nothing, currency needs a record and a column, and base_currency ignores its argument', async () => {
  const missing = (name) =>
    `Liquid syntax error: Error - Filter 'currency' does not have a default value for '${name}' and no value was supplied`;
  const rows = [
    ['0.5 | percent', '0.5'],
    ["0.5 | percent: 'de-DE'", '0.5'],
    ["5 | currency: 'de-DE'", missing('attribute')],
    ['5 | currency', missing('record')],
    ['1234.5 | base_currency', '$1,234.50'],
  ];
  assert.deepEqual(await printed(rows), rows);
  const euro = ['N0', 'C3', 'P0', 'anything'].flatMap((argument) => [
    [`1234.567 | base_currency: '${argument}'`, '€1,234.57'],
    [`-1234.567 | base_currency: '${argument}'`, '(€1,234.57)'],
  ]);
  assert.deepEqual(await printed(euro, { baseCurrency: () => ({ currencysymbol: '€' }) }), euro);
});

// @test-kind observation: recorded on an English Power Pages site, 2026-12-22, two runs: a page with the syntax error of currency still answers 200
test('a page with a currency filter without a column prints the syntax error and answers 200', async (t) => {
  const closers = [];
  t.after(() => drainFixture(closers));
  const files = monitorPortal({ name: 'Money', source: "[{{ 5 | currency: 'de-DE' }}]" });
  const { sim } = await startMonitorRuntime(closers, { prefix: 'liquid-currency-', files, state: monitorState() });
  const response = await fetch(`${sim.url}/`);
  assert.equal(response.status, 200);
  assert.match(
    await response.text(),
    /\[Liquid syntax error: Error - Filter 'currency' does not have a default value for 'attribute' and no value was supplied\]/,
  );
});

// @test-kind contract: a served page takes the symbol of base_currency from the local organization's base currency
test('base_currency on a page prints the symbol of the local base currency', async (t) => {
  const closers = [];
  t.after(() => drainFixture(closers));
  const files = monitorPortal({ name: 'Money', source: "[{{ -1234.5 | base_currency: 'N0' }}]" });
  const { sim } = await startMonitorRuntime(closers, {
    prefix: 'liquid-base-currency-',
    files,
    state: monitorState(),
    dataverse: { currencyCode: 'EUR', currencySymbol: '€' },
  });
  const page = await (await fetch(`${sim.url}/`)).text();
  assert.match(page, /\[\(€1,234\.50\)\]/);
});

// @test-kind unproven: the culture data is the .NET Framework recording of the Dataverse plug-in sandbox (mirage/lib/clr-sandbox-cultures.json); a portal recording covers only P and C in de-DE and fr-FR
test('format and decimals write numbers in the culture of their argument', async () => {
  assert.equal(filters.format(1234.5, 'N2', 'de-DE'), '1.234,50');
  assert.equal(filters.format(1234.5, 'N2', 'DE-de'), '1.234,50', 'a culture name has no case');
  assert.equal(filters.format(1234.5, '#,##0.0', 'de-DE'), '1.234,5');
  assert.equal(filters.format(1234.5, 'C', 'de-DE'), '1.234,50 €');
  assert.equal(filters.decimals(1234.5, 2, 'fr-FR'), `1${NBSP}234,50`);
  assert.equal(filters.decimals(12345678, 0, 'hi-IN'), '1,23,45,678', 'three digits, then groups of two');
  for (const [culture, positive, negative] of [
    ['es-ES', '1.234,50 €', '-1.234,50 €'],
    ['hu-HU', `1${NBSP}234,50 Ft`, `-1${NBSP}234,50 Ft`],
    ['zh-HK', 'HK$1,234.50', '(HK$1,234.50)'],
    ['zh-TW', 'NT$1,234.50', '-NT$1,234.50'],
    ['en-GB', '£1,234.50', '-£1,234.50'],
    ['de', '1.234,50 €', '-1.234,50 €'],
    ['ja-JP', '¥1,235', '-¥1,235'],
  ]) {
    assert.equal(filters.format(1234.5, 'C', culture), positive, culture);
    assert.equal(filters.format(-1234.5, 'C', culture), negative, culture);
  }
  assert.equal(
    filters.format(NetDecimal.parse('12345678901234567890.12'), 'C', 'de-DE'),
    '12.345.678.901.234.567.890,12 €',
    'every digit of a large decimal stays',
  );
  // The portal has resources for these cultures; the recording has only their successors.
  for (const culture of ['sr-Cyrl-CS', 'sr-Latn-CS']) assert.equal(filters.format(1234.5, 'N2', culture), '1.234,50');
  assert.equal(
    await render(
      "{{ 1234.5 | format: 'N2', 'de-DE' }}|{{ 1234.5 | decimals: 1, 'de-DE' }}|{{ 1234.5 | format: 'N2', '' }}",
    ),
    '1.234,50|1.234,5|1,234.50',
  );
});

// @test-kind unproven: every culture's number formats as the plug-in sandbox recorded them; an unknown name gives the recorded portal text
test('every recorded culture formats, and an unknown one is refused by each filter that takes a culture', () => {
  const recorded = JSON.parse(fs.readFileSync(new URL('../lib/clr-sandbox-cultures.json', import.meta.url), 'utf8'));
  for (const name of Object.keys(recorded.cultures)) {
    const culture = numberCulture(name);
    for (const pattern of ['N', 'C', 'P', 'F', '#,##0.00'])
      assert.doesNotMatch(formatNetNumber(-1234.5, pattern, culture), /undefined|NaN/, `${name} ${pattern}`);
  }
  for (const call of [
    () => filters.format(5, 'N2', 'xx-XX'),
    () => filters.decimals(5, 2, 'xx-XX'),
    () => filters.max_decimals(5, 2, 'xx-XX'),
  ])
    assert.throws(
      call,
      (error) =>
        error.netType === 'System.Globalization.CultureNotFoundException' &&
        error.message ===
          'Culture is not supported.\r\nParameter name: name\r\nxx-XX is an invalid culture identifier.',
    );
});

// @test-kind unproven: the published portal source (xRM Portals Community Edition, NumberFormatFilters) looks for the separator of the UI culture; no recording covers it
test('max_decimals removes zeros by the separator of the site culture, as the published portal source does', () => {
  assert.equal(filters.max_decimals(1234.5, 2), '1,234.5');
  assert.equal(filters.max_decimals(5, 2), '5');
  assert.equal(filters.max_decimals(1234.5, 2, 'de-DE'), '1.234,5');
  assert.equal(filters.max_decimals(1.5, 2, 'de-DE'), '1,50');
});
