// @test-kind contract: an include, render or extends name selects the same web template as a search through every record, at one lookup per tag.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createPortalRenderer } from '../lib/liquid.mjs';
import { webTemplateLookup } from '../lib/portal-records.mjs';
import { makeFixtureDirectory, startLocalSimulator, writeFixtureFiles } from './support/origin-requests.mjs';

const nameKey = (value) =>
  String(value ?? '')
    .trim()
    .toLowerCase();

/** The rule read plainly: the first record of exactly that name, else the first equal without case and outer space. */
function searched(portal, reference) {
  if (reference == null) return undefined;
  const named = Object.entries(portal.templates ?? {})
    .filter(([, template]) => template && typeof template === 'object')
    .map(([key, template]) => ({ name: template.name ?? key, template }));
  return (
    named.find(({ name }) => name === String(reference)) ??
    named.find(({ name }) => nameKey(name) === nameKey(reference))
  )?.template;
}

const NAMES = ['Row', 'row', ' ROW ', 'row ', 'Rów', 'RÓW', '', ' ', '7', 'constructor', '__proto__'];

test('a name selects the record that a search through every template selects', () => {
  // Every ordered pair and triple of names, so each spelling comes before and after the others.
  for (const first of NAMES)
    for (const second of NAMES)
      for (const third of NAMES) {
        const portal = {
          templates: {
            a: { id: 1, name: first },
            b: { id: 2, name: second },
            [third]: { id: 3 },
            c: null,
            row: 'text',
            d: { id: 4, name: 7 },
          },
        };
        for (const reference of [...NAMES, 7, null, undefined, 'absent'])
          assert.equal(
            webTemplateLookup(portal)(reference),
            searched(portal, reference),
            JSON.stringify([first, second, third, reference]),
          );
      }
  assert.equal(webTemplateLookup({})('row'), undefined);
  assert.equal(webTemplateLookup(undefined)('row'), undefined);
});

function site(includes) {
  let names = 0;
  const template = (id, name, source) => ({
    id,
    source,
    metadata: {},
    get name() {
      names++;
      return name;
    },
  });
  const templates = Object.fromEntries(
    Array.from({ length: 200 }, (_, n) => [`part-${n}`, template(`part-${n}`, `Part-${n}`, 'unused')]),
  );
  templates.last = template('last', 'Row', '{{ i }};');
  const html = `{% for i in (1..${includes}) %}{% include 'row' %}{% endfor %}`;
  const page = { id: 'home', name: 'Home', url: '/', metadata: {}, html };
  const portal = { website: {}, settings: {}, snippets: {}, templates, records: [], pageTemplates: [], pages: [page] };
  const renderer = createPortalRenderer(portal);
  const render = async () => {
    names = 0;
    const { html: body } = await renderer.renderPage('/');
    return { body, names };
  };
  return { templates, template, render };
}

test('the cost of an include does not depend on the number of web templates', async () => {
  const one = await site(1).render();
  const many = await site(500).render();
  assert.ok(one.body.includes('1;') && many.body.includes('499;500;'), many.body);
  assert.equal(many.names, one.names, 'names read for 500 includes and for one');
});

test('a template added, replaced or removed in the loaded portal decides the next render', async () => {
  const { templates, template, render } = site(1);
  assert.ok((await render()).body.includes('1;'));
  templates.exact = template('exact', 'row', 'exact {{ i }}');
  assert.ok((await render()).body.includes('exact 1'), 'an exact name wins over an earlier one of another case');
  templates.exact = template('exact', 'other', 'exact {{ i }}');
  assert.ok((await render()).body.includes('1;'));
  delete templates.last;
  templates.exact = template('exact', 'ROW', 'folded {{ i }}');
  assert.ok((await render()).body.includes('folded 1'));
});

test('an include follows a renamed record or an unnamed template moved under a different key', async () => {
  const { templates, render } = site(1);
  const part = { id: 'exact', name: 'row', source: 'exact {{ i }}', metadata: {} };
  templates.exact = part;
  assert.ok((await render()).body.includes('exact 1'));
  part.name = 'other';
  assert.ok((await render()).body.includes('1;'), 'the earlier folded match wins again');
  delete part.name;
  delete templates.exact;
  templates.row = part;
  assert.ok((await render()).body.includes('exact 1'));
  delete templates.row;
  templates.other = part;
  assert.ok((await render()).body.includes('1;'), 'an unnamed record follows its current key');
});

test('a reload selects among the templates of the source as it is now', async (t) => {
  const dir = await makeFixtureDirectory(t, 'web-template-lookup-');
  await writeFixtureFiles(dir, {
    'website.yml': 'adx_websiteid: site\nadx_name: Contoso',
    'Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
    'Home.webpage.copy.html': '<p id="row">{% include \'row\' %}</p>',
    'web-templates/Upper/Upper.webtemplate.yml': 'adx_webtemplateid: upper\nadx_name: ROW',
    'web-templates/Upper/Upper.webtemplate.source.html': 'upper',
  });
  const sim = await startLocalSimulator(t, dir, { version: 1, simulator: { mode: 'local', pageMode: 'local' } });
  const shown = async () =>
    /<p id="row">(.*?)<\/p>/s.exec(await fetch(`${sim.url}/`).then((response) => response.text()))[1].trim();
  assert.equal(await shown(), 'upper');
  const { csrf } = await fetch(`${sim.adminOrigin}/_sim/api/state?summary=1`).then((response) => response.json());
  const reload = async () => {
    const response = await fetch(`${sim.adminOrigin}/_sim/api/reload`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sim-csrf': csrf },
      body: '{}',
    });
    assert.equal(response.status, 200, await response.text());
  };
  await writeFixtureFiles(dir, {
    'web-templates/Lower/Lower.webtemplate.yml': 'adx_webtemplateid: lower\nadx_name: row',
    'web-templates/Lower/Lower.webtemplate.source.html': 'lower',
  });
  await reload();
  assert.equal(await shown(), 'lower');
  await fs.rm(path.join(dir, 'web-templates/Lower'), { recursive: true });
  await reload();
  assert.equal(await shown(), 'upper');
});
