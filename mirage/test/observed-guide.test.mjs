// @test-kind tooling: the guide's tables of observed settings name every setting once, with the default Mirage has
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { SETTING_SHAPES } from '../../scripts/config-schema-shapes.mjs';
import { REMOVED_SETTINGS } from '../lib/observed-choices.mjs';
import { observedValue } from '../lib/observed-settings.mjs';
import { GENERAL_DEFAULTS } from '../lib/platform-facts.mjs';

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

/** The settings in the table below a heading of the section. */
const under = (heading) =>
  [
    ...section
      .split(`#### ${heading}\n`)[1]
      .split('\n#### ')[0]
      .matchAll(/^\| `(\w+)`/gm),
  ].map(([, setting]) => setting);

test('the guide names exactly the settings that were removed', () => {
  const removed = section.split('#### Settings that were removed\n')[1].matchAll(/`(\w+)`/g);
  assert.deepEqual([...removed].map(([, setting]) => setting).sort(), [...REMOVED_SETTINGS].sort());
});

test('a setting whose default a platform fact selects is not listed as one with a fixed recorded default', () => {
  const fixed = under('The recorded behaviour is the default: another value still acts');
  assert.ok(fixed.length > 20);
  assert.deepEqual(
    fixed.filter((key) => Object.hasOwn(GENERAL_DEFAULTS, key)),
    [],
  );
});
