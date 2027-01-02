// @test-kind contract: which page code a correction changes, for the check of the Web API field lists; an entry that names no single source changes nothing, as in a run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { correctedUnits } from '../lense/analysis/code-corrections.mjs';

const id = (number) => `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
const record = (file, kind, number, name, more = {}) => ({
  file,
  kind,
  fields: { name, [`${kind}id`]: id(number), ...more },
});
const unit = (file, more = {}) => ({ file, text: 'ask(old)', ...more });
const RECORDS = [
  record('web-pages/Home.webpage.yml', 'webpage', 1, 'Home', { isroot: 'true' }),
  record('web-pages/content/Home.en-US.webpage.yml', 'webpage', 2, 'Home', { isroot: 'false' }),
  record('web-pages/content/Home.de-DE.webpage.yml', 'webpage', 3, 'Home', { isroot: 'false' }),
  record('web-files/orders.js.webfile.yml', 'webfile', 4, 'orders.js'),
  record('parts/file/powerpagecomponent.xml', 'webfile', 5, 'lines.js'),
  record('parts/template/powerpagecomponent.xml', 'webtemplate', 6, 'Orders'),
  record('snippets/Total.contentsnippet.yml', 'contentsnippet', 7, 'Total'),
];
const UNITS = [
  unit('web-pages/Home.webpage.custom_javascript.js'),
  unit('web-pages/content/Home.en-US.webpage.custom_javascript.js'),
  unit('web-pages/content/Home.de-DE.webpage.custom_javascript.js'),
  unit('web-files/orders.js'),
  unit('parts/file/filecontent/lines.js'),
  unit('parts/template/powerpagecomponent.xml', { field: 'source', recordId: id(6) }),
  unit('snippets/Total.contentsnippet.value.html'),
];
const changedBy = (target, field, more = {}) => {
  const entry = {
    id: 'code',
    change: 'replace',
    replace: [{ find: 'old', with: 'new', count: 1 }],
    target,
    field,
    ...more,
  };
  return [...correctedUnits(RECORDS, UNITS, { code: [entry], profiles: null }, null)].map(([{ file }, changed]) => {
    assert.equal(changed.unit.text, 'ask(new)');
    return file;
  });
};
const script = (record, language) => [
  { table: 'webpage', record, ...(language ? { language } : {}) },
  'customjavascript',
];

const FOUND = [
  ['a page in a language', script('Home', 'en-us'), 'web-pages/content/Home.en-US.webpage.custom_javascript.js'],
  ['a page by its id', script(`{${id(1)}}`), 'web-pages/Home.webpage.custom_javascript.js'],
  ['a web file', [{ table: 'webfile', record: 'orders.js' }, 'filecontent'], 'web-files/orders.js'],
  [
    'a web file of a component',
    [{ table: 'webfile', record: 'lines.js' }, 'filecontent'],
    'parts/file/filecontent/lines.js',
  ],
  [
    'a web template of a component',
    [{ table: 'webtemplate', record: 'Orders' }, 'source'],
    'parts/template/powerpagecomponent.xml',
  ],
  ['a snippet', [{ table: 'contentsnippet', record: 'Total' }, 'value'], 'snippets/Total.contentsnippet.value.html'],
];
for (const [name, given, file] of FOUND)
  test(`a correction changes ${name}`, () => assert.deepEqual(changedBy(...given), [file]));

const NOTHING = [
  ['a page with several languages', script('Home')],
  ['a language that the page lacks', script('Home', 'fr-FR')],
  ['another column', [{ table: 'webpage', record: 'Home', language: 'en-US' }, 'copy']],
  [
    'a text that the source no longer has',
    [...script('Home', 'en-US'), { replace: [{ find: 'gone', with: 'new', count: 1 }] }],
  ],
  ['another profile', [...script('Home', 'en-US'), { profiles: ['test'] }]],
];
for (const [name, given] of NOTHING)
  test(`a correction changes nothing for ${name}`, () => assert.deepEqual(changedBy(...given), []));
