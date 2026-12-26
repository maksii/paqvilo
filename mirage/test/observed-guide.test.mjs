// @test-kind tooling: the guide's tables of observed settings name every setting once, with the default Mirage has
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { SETTING_SHAPES } from '../../scripts/config-schema-shapes.mjs';
import { observedValue } from '../lib/observed-settings.mjs';

const guide = fs.readFileSync(new URL('../../docs/configuration.md', import.meta.url), 'utf8');
const section = guide.split('### Which settings does your project need?')[1].split('### What the values do')[0];
/** Setting -> its Default cell, from the rows of the tables. */
const rows = [...section.matchAll(/^\| `(\w+)`\s*\| (.*?)\s*\|/gm)].map(([, setting, value]) => [setting, value]);
const table = new Map(rows);
const settings = Object.keys(SETTING_SHAPES.observed.properties).filter((key) => key !== 'evidence');

test('the guide names every observed setting once', () => {
  assert.equal(table.size, rows.length, 'a setting stands in one table only');
  assert.deepEqual([...table.keys()].sort(), settings.sort(), 'the tables in docs/configuration.md');
});

test('the guide states the default that Mirage has', () => {
  const withDefault = settings.filter((key) => observedValue({}, key) !== undefined);
  assert.ok(withDefault.length > 50);
  assert.deepEqual(
    withDefault.map((key) => [key, table.get(key)]),
    withDefault.map((key) => [key, `\`${observedValue({}, key)}\``]),
  );
});
