// @test-kind observation: recorded on a hosted Power Pages site, 2026-12-24, two agreeing runs: a variable with a name of one letter cannot name the template of an include
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPortalRenderer } from '../lib/liquid.mjs';

const LENGTH = 'Liquid error: Length cannot be less than zero.\r\nParameter name: length';
// [template, what it prints]
const INCLUDES = [
  ["{% assign p = 'x_part' %}{% include p %}", LENGTH],
  ["{% assign p = 'x_none' %}{% include p %}", LENGTH],
  ["{% assign pa = 'x_part' %}{% include pa %}", 'part'],
  ["{% assign part = 'x_part' %}{% include part %}", 'part'],
  ["{% assign none = 'x_none' %}{% include none %}", 'Template "x_none" not found.'],
];

test('an include by a variable of one letter answers an error, also when the template exists', async () => {
  const renderer = createPortalRenderer({
    templates: { x_part: { id: 'part', name: 'x_part', source: 'part' } },
    snippets: {},
    settings: {},
    pages: [],
    webFiles: [],
    records: [],
    website: {},
  });
  for (const [source, printed] of INCLUDES)
    assert.equal(await renderer.renderString(`A[${source}]B`), `A[${printed}]B`, source);
});
