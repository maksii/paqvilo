// @test-kind contract: which of several look-alike places of a served page a changed template line is laid over: the one its own line wrote, or none, with a note
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PortalModel } from '../lense/portal-model.mjs';
import { GitBaseline } from '../lense/git.mjs';
import { HtmlRewriter } from '../lense/html-rewriter.mjs';
import { createSourceInspector } from '../lense/source-inspection.mjs';
import { createFixture, SITE } from './fixture.mjs';

const writeTemplate = (fx, name, source) => {
  const file = `web-templates/${name.toLowerCase()}/${name}.webtemplate`;
  fx.write(`${file}.yml`, `adx_name: ${name}\nadx_webtemplateid: ${name.toLowerCase()}-id\n`);
  fx.write(`${file}.source.html`, source);
};
/** The page template's own markup around the template under test. */
const around = (inner) => `<nav><a href="/p1" class="note">News</a></nav>\n${inner}<footer>Save</footer>\n`;
const document = (inner, above = '') =>
  `<!DOCTYPE html>\n<html><head><title>Invented</title></head><body>\n${above}${around(inner)}</body></html>\n`;

/**
 * What a page that shows `served` becomes when the template `base` is changed to `next`. `index: false` is a session
 * without the export's view of the page. `above` is markup that the page template prints before it, with what the portal
 * made of it.
 */
async function overlay(t, { base, next, served, index = true, above = { source: '', served: '' } }) {
  const fx = createFixture();
  t.after(() => fx.cleanup());
  const home = 'web-pages/home/Home.webpage.yml';
  fx.write(home, `${fx.read(home).trimEnd()}\nadx_pagetemplateid: main\n`);
  fx.write(
    'page-templates/Main.pagetemplate.yml',
    'adx_pagetemplateid: main\nadx_name: Main\nadx_webtemplateid: main-id\nadx_usewebsiteheaderandfooter: false\n',
  );
  writeTemplate(fx, 'Main', above.source + around("{% include 'Cases' %}\n"));
  writeTemplate(fx, 'Cases', base);
  fx.commit();
  writeTemplate(fx, 'Cases', next);
  const rewriter = new HtmlRewriter({
    model: new PortalModel(fx.dir),
    site: SITE,
    baseline: new GitBaseline(fx.dir, 'HEAD'),
  });
  const options = index
    ? {
        isDocument: true,
        provenance: false,
        sourceIndex: await createSourceInspector({ sourceDir: fx.dir }).sourceIndexFor('/'),
      }
    : {};
  const result = rewriter.rewrite(document(served, above.served), '/', options);
  const lines = (html) =>
    html
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
  return {
    ...result,
    /** The page is exactly what it would be with `inner` in place of the served markup. */
    shows: (inner) => assert.deepEqual(lines(result.html), lines(document(inner, above.served))),
    reasons: result.notes.map((note) => note.reason),
  };
}

const rendered = (source) => source.replaceAll('{{ page.title }}', 'Home').replaceAll('{{ user.fullname }}', 'Pat Doe');
const card = ({ outer = 'a', first = 'Close', text = 'Total amount', second = 'Open the case', more = '' } = {}) =>
  `<section class="${outer}" id="${outer}-area">\n  <b class="col">${first} {{ page.title }}</b>\n  <p>${text}</p>\n` +
  `  <b class="btn">${second} {{ user.fullname }}</b>\n${more}</section>\n`;

for (const [name, change] of [
  ['the second of two tags of one name, holding a value,', { second: 'Open this case' }],
  ['a line after one that holds a value', { more: '  <u>Contact</u>\n' }],
  ['both tags of one name', { first: 'Hide', second: 'Open this case' }],
])
  test(`${name} is laid over where the template wrote it`, async (t) => {
    const result = await overlay(t, { base: card(), next: card(change), served: rendered(card()) });
    result.shows(rendered(card(change)));
    assert.deepEqual(result.reasons, []);
  });

test('a line is laid over where the portal already serves the changed outer tag of the template', async (t) => {
  for (const change of [
    { second: 'Open this case' },
    { text: 'Whole amount' },
    { text: 'Whole amount', second: 'Open this case' },
  ]) {
    const next = card({ outer: 'b', ...change });
    const result = await overlay(t, { base: card(), next, served: rendered(card({ outer: 'b' })) });
    result.shows(rendered(next));
    assert.deepEqual(result.reasons, []);
  }
});

const table = (cells, { open = '', close = '' } = {}) =>
  `<table class="t" id="t">\n${open}  <tr>\n${cells.map((cell) => `    <td>${cell}</td>\n`).join('')}  </tr>\n${close}</table>\n`;

for (const index of [true, false])
  test(`one of several equal lines is changed in its own place and once, ${index ? 'with' : 'without'} the export's view of the page`, async (t) => {
    for (const count of [3, 4, 5])
      for (const at of [0, count - 2, count - 1]) {
        const cells = Array.from({ length: count }, () => '');
        const next = table(cells.with(at, 'Total'));
        const result = await overlay(t, { base: table(cells), next, served: table(cells), index });
        // A place that cannot be told may be refused with a note; it is never another line, and never twice.
        if (result.applied.length) result.shows(next);
        else {
          result.shows(table(cells));
          assert.ok(result.reasons.length, `cell ${at} of ${count}`);
        }
        if (index) assert.equal(result.applied.length, 1, `cell ${at} of ${count} is laid over`);
      }
  });

test('the last of several equal lines in a loop body is changed in every round', async (t) => {
  const loop = { open: '  {% for row in rows %}\n', close: '  {% endfor %}\n' };
  const rounds = (cells) => {
    const [head, ...rest] = table(cells).split('\n');
    const row = rest.slice(0, -2).join('\n');
    return `${head}\n${`${row}\n`.repeat(3)}</table>\n`;
  };
  const cells = ['', '', ''];
  const next = ['', '', 'Total'];
  const result = await overlay(t, { base: table(cells, loop), next: table(next, loop), served: rounds(cells) });
  result.shows(rounds(next));
});

const branch = (line) =>
  `<section class="case" id="case">\n  <h2>Case</h2>\n  {% if user %}\n${line}  {% endif %}\n` +
  `  <div class="card">\n    <p class="who">{{ page.title }}</p>\n  </div>\n</section>\n`;
const branchPage = (line) =>
  `<section class="case" id="case">\n  <h2>Case</h2>\n${line}  <div class="card">\n    <p class="who">Home</p>\n  </div>\n</section>\n`;
const WHO = '    <p class="who">{{ user.fullname }}</p>\n';

test('a change in a branch the portal did not render is not laid over its look-alike', async (t) => {
  for (const [name, next] of [
    ['edited', WHO.replace('{{', 'Signed in: {{')],
    ['removed', ''],
    ['followed by a new line', `${WHO}    <p class="more">More</p>\n`],
  ])
    for (const index of [true, false]) {
      const result = await overlay(t, { base: branch(WHO), next: branch(next), served: branchPage(''), index });
      result.shows(branchPage(''));
      assert.deepEqual(result.applied, [], name);
      assert.equal(result.reasons.length, 1, name);
      assert.match(result.reasons[0], /^line \d+: the same text stands at several places of this file .* not applied$/);
    }
});

test('the same change is laid over where the portal rendered the branch', async (t) => {
  const next = WHO.replace('{{', 'Signed in: {{');
  const served = branchPage('    <p class="who">Pat Doe</p>\n');
  const result = await overlay(t, { base: branch(WHO), next: branch(next), served });
  result.shows(branchPage('    <p class="who">Signed in: Pat Doe</p>\n'));
  assert.deepEqual(result.reasons, []);
});

const loops = ({ hint = '', open = 'Open', closed = 'Closed', separator = '\n' } = {}) =>
  [
    '<section class="case" id="case">',
    `<h2>Case</h2>${hint}`,
    '{% for group in open %}',
    '{% for item in group.rows %}',
    `<i title="{{ item.name }}">${open}</i>`,
    '{% endfor %}',
    '{% endfor %}',
    '{% for item in closed %}',
    `<i title="{{ item.name }}">${closed}</i>`,
    '{% endfor %}',
    '</section>',
    '',
  ].join(separator);
const loopsPage = ({ hint = '', open = 'Open', closed = 'Closed', separator = '\n' } = {}) => {
  const items = (names, text) => names.flatMap((name) => ['', `<i title="${name}">${text}</i>`]);
  const group = ['', ...items(['A', 'B'], open), ''];
  return [
    '<section class="case" id="case">',
    `<h2>Case</h2>${hint}`,
    ...group,
    ...group,
    ...group,
    '',
    ...items(['X', 'Y', 'Z'], closed),
    '',
    '</section>',
    '',
  ].join(separator);
};

for (const [name, change] of [
  ['a line above two loops', { hint: '<p class="hint">New hint</p>' }],
  ['the item of the first loop', { open: 'Active' }],
  ['the item of the second loop', { closed: 'Done' }],
  ['the items of both loops', { open: 'Active', closed: 'Done' }],
])
  test(`with ${name} changed, the items of each loop keep their own text`, async (t) => {
    const result = await overlay(t, { base: loops(), next: loops(change), served: loopsPage() });
    result.shows(loopsPage(change));
    assert.deepEqual(result.drift?.files ?? [], [], 'the page is what the baseline renders');
  });

test('two loops written on one line keep their own text as well', async (t) => {
  const change = { hint: '<p class="hint">New hint</p>', separator: ' ' };
  const result = await overlay(t, {
    base: loops({ separator: ' ' }),
    next: loops(change),
    served: loopsPage({ separator: ' ' }),
  });
  const text = (html) => html.replace(/\s+/g, '');
  assert.equal(text(result.html), text(document(loopsPage(change))));
});

test('a changed line of a loop is laid over in every one of many rounds', async (t) => {
  const list = (text, rows) =>
    `<section class="list" id="list">\n  <h2>Cases</h2>\n${rows(text)}  <p class="end">End of list</p>\n</section>\n`;
  const source = (text) => `  {% for row in rows %}\n    <a href="/case?id={{ row.id }}">${text}</a>\n  {% endfor %}\n`;
  const page = (text) => Array.from({ length: 2000 }, (_, id) => `    <a href="/case?id=${id}">${text}</a>\n`).join('');
  const result = await overlay(t, {
    base: list('Open', source),
    next: list('Show', source),
    served: list('Open', page),
  });
  result.shows(list('Show', page));
});

test('a line is not laid over its look-alike in a loop of another template', async (t) => {
  const row = (date) => `    <em>${date}</em>\n    <p class="row">Cancel</p>\n`;
  const news = (rows) =>
    `<section class="news" id="news">\n  <p class="col">Save</p>\n${rows}  <h2 id="end">Save</h2>\n</section>\n`;
  const above = {
    source: news(`  {% for item in news %}\n${row('{{ item.date }}')}  {% endfor %}\n`),
    served: news(row('Home').repeat(3)),
  };
  const cases = (more, rows) =>
    `<section class="case" id="case">\n  <p class="row">Cancel</p>\n${more}${rows}  <a href="/p4" class="row">Cancel</a>\n</section>\n`;
  const loop = '  {% for item in cases %}\n    <span>Open the case</span>\n  {% endfor %}\n';
  const rows = '    <span>Open the case</span>\n'.repeat(3);
  const more = '  <p class="new">New</p>\n';
  const result = await overlay(t, { base: cases('', loop), next: cases(more, loop), served: cases('', rows), above });
  result.shows(cases(more, rows));
  assert.ok(result.reasons.every((reason) => /this text is written here by "Main", change not applied$/.test(reason)));
});

test('a change that reaches only some of the places its line may have written says so', async (t) => {
  const line = (text) => `      <b class="col">${text} the case {{ row.name }}</b>\n`;
  const source = (text) =>
    `<section class="list" id="list">\n  {% for row in rows %}\n    {% if row.new %}\n      <b class="row">Open the case {{ row.name }}</b>\n` +
    `${line('Open')}    {% else %}\n${line(text)}    {% endif %}\n  {% endfor %}\n  <p class="row">Cancel</p>\n  <h2 id="end">End</h2>\n</section>\n`;
  const shown = `      <b class="col">Open the case </b>\n`;
  const served = `<section class="list" id="list">\n${shown.repeat(3)}  <p class="row">Cancel</p>\n  <h2 id="end">End</h2>\n</section>\n`;
  const result = await overlay(t, { base: source('Open'), next: source('Show'), served });
  result.shows(served.replace('>Open the case <', '>Show the case <'));
  assert.deepEqual(result.reasons, [
    'line 7: changed in 1 of 3 places; for the others the page does not show that this line wrote them',
  ]);
});
