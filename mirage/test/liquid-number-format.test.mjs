// @test-kind compatibility: decimal.ToString of the .NET Framework as Microsoft Learn documents it (standard and custom numeric format strings); expected texts checked against the .NET SDK
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createFilters } from '../lib/liquid-filters.mjs';
import { NetDecimal } from '../lib/liquid-dotnet.mjs';
import { formatNetNumber, numberCulture } from '../lib/liquid-number-format.mjs';
import { createPortalRenderer } from '../lib/liquid.mjs';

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

// @test-kind unproven: the culture data is the .NET Framework recording of the Dataverse plug-in sandbox (mirage/lib/clr-sandbox-cultures.json); no portal recording has a culture argument
test('format, decimals and currency write numbers in the culture of their argument', async () => {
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
    assert.equal(filters.currency(1234.5, culture), positive, culture);
    assert.equal(filters.currency(-1234.5, culture), negative, culture);
  }
  assert.equal(
    filters.currency(NetDecimal.parse('12345678901234567890.12'), 'de-DE'),
    '12.345.678.901.234.567.890,12 €',
    'every digit of a large decimal stays',
  );
  // Every culture the portal has resources for that the filter took before is still taken.
  for (const culture of ['sr-Cyrl-CS', 'sr-Latn-CS']) {
    assert.match(filters.currency(1234.5, culture), /1\.234,50/);
    assert.equal(filters.format(1234.5, 'N2', culture), '1.234,50');
  }
  assert.equal(
    await render(
      "{{ 1234.5 | format: 'N2', 'de-DE' }}|{{ 1234.5 | decimals: 1, 'de-DE' }}|{{ 1234.5 | format: 'N2', '' }}",
    ),
    '1.234,50|1.234,5|1,234.50',
  );
});

// @test-kind unproven: every culture's number formats as the plug-in sandbox recorded them; en-US keeps the texts the filters wrote before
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
    () => filters.currency(5, 'xx-XX'),
  ])
    assert.throws(
      call,
      (error) =>
        error.netType === 'System.Globalization.CultureNotFoundException' &&
        error.message === 'Culture is not supported.\r\nParameter name: name\r\nActual value was xx-XX.',
    );
});

// @test-kind unproven: the published portal source (xRM Portals Community Edition, NumberFormatFilters) looks for the separator of the UI culture; no recording covers it
test('max_decimals removes zeros by the separator of the site culture, as the published portal source does', () => {
  assert.equal(filters.max_decimals(1234.5, 2), '1,234.5');
  assert.equal(filters.max_decimals(5, 2), '5');
  assert.equal(filters.max_decimals(1234.5, 2, 'de-DE'), '1.234,5');
  assert.equal(filters.max_decimals(1.5, 2, 'de-DE'), '1,50');
});
