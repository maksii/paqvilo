// @test-kind compatibility: full and differential FormXml as Microsoft documents them, https://learn.microsoft.com/power-platform/alm/form-alm#full-and-differential-form-xml
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { mergeFormLayers, stackedFormLayers } from '../lib/form-layers.mjs';
import { importSolutionMetadata } from '../lib/solution-metadata.mjs';
import { applySolutionPayloads } from '../lib/dataverse-solution-components.mjs';
import { standardTableDef } from '../lib/dataverse-standard.mjs';
import { compileForm } from '../lib/model-driven/solution.mjs';
import { emptyState } from '../lib/data.mjs';
import { child, descendants, parseSolutionXml } from '../lib/solution-xml.mjs';
import { createSimulator } from '../server.mjs';
import { makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const FORM = '77777777-7777-4777-8777-777777777777';
const QUICK = '77777777-7777-4777-8777-777777777778';
const TEXT = '{4273EDBD-AC1D-40d3-9FB2-095C621B552D}';

// "+", "-" and "~" before an id mark it Added, Removed or Modified; "@" gives its ordinal.
const ACTIONS = { '+': 'Added', '-': 'Removed', '~': 'Modified' };
function identity(spec) {
  const [, mark, id, ordinal] = /^([-+~]?)([^@]+)(?:@(\d+))?$/.exec(spec);
  const action = mark ? ` solutionaction="${ACTIONS[mark]}"` : '';
  return { id, attrs: `id="{${id}}"${action}${ordinal ? ` ordinalvalue="${ordinal}"` : ''}` };
}
function element(name, spec, attrs, content) {
  const { attrs: own } = identity(spec);
  return `<${name} ${own} ${attrs}>${content}</${name}>`;
}
const control = (name, attrs = '') =>
  `<control id="x_${name}" datafieldname="x_${name}" classid="${TEXT}" ${attrs}></control>`;
const label = (text, attrs = '') => `<labels><label description="${text}" languagecode="1033" ${attrs}/></labels>`;
const cell = (spec, attrs = '', content = label(identity(spec).id) + control(identity(spec).id)) =>
  element('cell', spec, attrs, content);
const mentioned = (spec, attrs = '') => cell(spec, attrs, label(identity(spec).id));
const row = (...cells) => `<row>${cells.join('')}</row>`;
const section = (spec, attrs, ...rows) =>
  element('section', spec, `name="${identity(spec).id}" ${attrs}`, `<rows>${rows.join('')}</rows>`);
const column = (attrs, ...sections) => `<column ${attrs}><sections>${sections.join('')}</sections></column>`;
const tab = (spec, attrs, ...columns) =>
  element('tab', spec, `name="${identity(spec).id}" ${attrs}`, `<columns>${columns.join('')}</columns>`);
const form = (...tabs) => `<form><tabs>${tabs.join('')}</tabs></form>`;
const simple = (...rows) => form(tab('t', '', column('width="100%"', section('s', 'columns="11"', ...rows))));

// The layout in short: tab(width%: section/columns[cell cell][cell])
const bare = (node) => node.attrs.id.replace(/[{}]/g, '');
const rowsOf = (node) =>
  (child(node, 'rows')?.children ?? []).map((item) => `[${item.children.map(bare).join(' ')}]`).join('');
const sectionText = (node) => `${bare(node)}/${node.attrs.columns ?? '-'}${rowsOf(node)}`;
const columnText = (node) => `${node.attrs.width}: ${child(node, 'sections').children.map(sectionText).join(', ')}`;
const layoutOf = (xml) =>
  child(parseSolutionXml(xml), 'tabs')
    .children.map((node) => `${bare(node)}(${child(node, 'columns').children.map(columnText).join(' | ')})`)
    .join(' ');
const merged = (...layers) => layoutOf(mergeFormLayers(layers).xml);
const base = simple(row(cell('a'), cell('b')), row(cell('c'), cell('d')));

test('a Removed cell goes and an Added cell comes, and what the layer does not mention stays as it is', () => {
  const layer = simple(row(cell('-d@20003')), row(cell('+e@20003')));
  assert.equal(merged(base, layer), 't(100%: s/11[a b][c e])');
  assert.equal(merged(base, simple(row(mentioned('-b@20001', '')))), 't(100%: s/11[a][c d])');
});

// @test-kind observation: an exported Solution pair, the differential of a form and the full copy saved from the merged form, whose cells have their ordinal as place
test('the ordinal of a cell is its column and its place among the cells of the section', () => {
  const between = simple(row(cell('+n@10002'), cell('+m@20003')));
  assert.equal(merged(base, between), 't(100%: s/11[a b][n m][c d])');
  // Cells that end in one row are written in rows of their own.
  const beside = simple(row(mentioned('a@10000')), row(cell('-b@20001')), row(cell('+n@20001')));
  assert.equal(merged(base, beside), 't(100%: s/11[a n][c d])');
});

test('a cell moved within a section, or to another one, is drawn once at its new place', () => {
  const within = simple(row(cell('-a@10000')), row(cell('+a@10003')));
  assert.equal(
    merged(simple(row(cell('a')), row(cell('b')), row(cell('c')), row(cell('d'))), within),
    't(100%: s/11[b][c][d][a])',
  );
  const two = form(
    tab(
      't',
      '',
      column(
        'width="100%"',
        section('s', 'columns="1"', row(cell('a')), row(cell('b'))),
        section('r', 'columns="1"', row(cell('c'))),
      ),
    ),
  );
  const move = form(
    tab(
      't',
      '',
      column(
        'id="0" width="100%"',
        section('s@0', 'columns="1"', row(cell('-a@10000'))),
        section('r@1', 'columns="1"', row(cell('+a@10001'))),
      ),
    ),
  );
  assert.equal(merged(two, move), 't(100%: s/1[b], r/1[c][a])');
});

test('a Modified element takes the attributes of the layer, and its unmarked content stays', () => {
  const layer = simple(
    row(element('cell', '~a@10000', 'visible="false"', label('New', 'solutionaction="Modified"'))),
    row(element('cell', 'b@20001', '', control('b', 'disabled="true" solutionaction="Modified"'))),
  );
  const result = parseSolutionXml(mergeFormLayers([base, layer]).xml);
  const [a, b] = descendants(result, 'cell');
  assert.deepEqual(a.attrs, { id: '{a}', visible: 'false' });
  assert.equal(descendants(a, 'label')[0].attrs.description, 'New');
  assert.equal(descendants(a, 'control')[0].attrs.datafieldname, 'x_a');
  assert.equal(descendants(b, 'control')[0].attrs.disabled, 'true');
  assert.equal(descendants(b, 'label')[0].attrs.description, 'b');
  assert.doesNotMatch(mergeFormLayers([base, layer]).xml, /solutionaction|ordinalvalue/);
});

test('a control can be added to a cell, taken out of it and given other parameters', () => {
  const inCell = (content) => simple(row(element('cell', 'a@10000', '', content)));
  const controls = (...layers) =>
    descendants(child(descendants(parseSolutionXml(mergeFormLayers(layers).xml), 'row')[0], 'cell'), 'control');
  const grid = (parameters) => `<control id="x_a" classid="${TEXT}"><parameters>${parameters}</parameters></control>`;
  const full = inCell(grid('<ViewId>one</ViewId><RecordsPerPage>4</RecordsPerPage><Old>1</Old>'));
  const change = inCell(
    grid(
      '<ViewId solutionaction="Modified">two</ViewId><Old solutionaction="Removed">1</Old><New solutionaction="Added">3</New>',
    ),
  );
  const [node] = controls(full, change);
  assert.deepEqual(
    child(node, 'parameters').children.map(({ name, text }) => [name, text]),
    [
      ['ViewId', 'two'],
      ['RecordsPerPage', '4'],
      ['New', '3'],
    ],
  );
  assert.equal(controls(full, inCell(control('a', 'solutionaction="Removed"'))).length, 0);
  assert.equal(controls(inCell(label('a')), inCell(control('a', 'solutionaction="Added"'))).length, 1);
});

test('tabs, sections and columns are added, removed and modified', () => {
  const full = form(
    tab(
      't',
      '',
      column('width="50%"', section('s', 'columns="11"', row(cell('a'))), section('r', 'columns="1"', row(cell('b')))),
      column('width="50%"', section('q', 'columns="1"', row(cell('c')))),
    ),
    tab('u', '', column('width="100%"', section('p', 'columns="1"', row(cell('d'))))),
  );
  const sections = form(
    tab(
      't@0',
      '',
      column(
        'id="0" width="50%"',
        section('-r@1', 'columns="1"'),
        section('+n@0', 'columns="111"', row(cell('e@10000'))),
        section('~s@1', 'columns="1"'),
      ),
    ),
  );
  assert.equal(merged(full, sections), 't(50%: n/111[e], s/1[a] | 50%: q/1[c]) u(100%: p/1[d])');
  const tabs = form(
    tab('-t@0', ''),
    tab('+v@0', '', column('id="0" width="100%"', section('o@0', 'columns="1"', row(cell('f@10000'))))),
  );
  assert.equal(merged(full, tabs), 'v(100%: o/1[f]) u(100%: p/1[d])');
  const columns = form(
    tab(
      't@0',
      '',
      column('id="0" width="100%" solutionaction="Modified"'),
      column('id="1" width="50%" solutionaction="Removed"'),
    ),
  );
  assert.equal(merged(full, columns), 't(100%: s/11[a], r/1[b]) u(100%: p/1[d])');
});

test('header cells, events, handlers, libraries and the attributes of the form are merged', () => {
  const handler = (id, attrs = '') =>
    `<Handler functionName="${id}" libraryName="x_lib" handlerUniqueId="{${id}}" ${attrs}/>`;
  const events = (...handlers) =>
    `<events><event name="onload"><Handlers>${handlers.join('')}</Handlers></event></events>`;
  const libraries = (...items) => `<formLibraries>${items.join('')}</formLibraries>`;
  const full = `<form showImage="true"><header id="{h}"><rows>${row(cell('a'))}</rows></header>${events(handler('one'), handler('two'))}${libraries('<Library name="x_lib" libraryUniqueId="{1}"/>')}</form>`;
  const layer = `<form showImage="false" solutionaction="Modified"><header id="{h}"><rows>${row(cell('+b@20001'))}</rows></header>${events(handler('one', 'solutionaction="Removed"'), handler('three', 'solutionaction="Added"'))}${libraries('<Library name="x_more" libraryUniqueId="{2}" solutionaction="Added"/>')}</form>`;
  const result = parseSolutionXml(mergeFormLayers([full, layer]).xml);
  assert.deepEqual(result.attrs, { showImage: 'false' });
  assert.equal(rowsOf(child(result, 'header')), '[a b]');
  const names = (kind, attribute) => descendants(result, kind).map((node) => node.attrs[attribute]);
  assert.deepEqual(names('Handler', 'functionName'), ['two', 'three']);
  assert.deepEqual(names('Library', 'name'), ['x_lib', 'x_more']);
});

test('a differential applies to the result of the one below it, and a full FormXml replaces everything below', () => {
  const first = simple(row(cell('-b@20001')), row(cell('+e@20001')));
  const second = simple(row(cell('-e@20001')), row(cell('+f@20001')));
  assert.equal(merged(base, first, second), 't(100%: s/11[a f][c d])');
  const whole = simple(row(cell('z')));
  assert.deepEqual(stackedFormLayers([base, first], whole), [whole]);
  assert.deepEqual(stackedFormLayers([base], first), [base, first]);
});

// @test-kind observation: exported differentials leave out the empty rows under a Modified cell of several rows, which the full copy saved from the merged form has
test('a cell that gets another number of rows has as many empty rows under it', () => {
  const full = simple(row(cell('a', 'rowspan="2"')), row(), row(cell('b')));
  const layer = simple(row(cell('~a@10000', 'rowspan="4"')));
  assert.equal(merged(full, layer), 't(100%: s/11[a][][][][b])');
  assert.equal(merged(full, simple(row(cell('-a@10000', 'rowspan="2"')))), 't(100%: s/11[b])');
});

// @test-kind unproven: no export shows these cases; each takes the least surprising result
test('cases without a recorded rule keep what is there', () => {
  // A Modified section that names no number of columns keeps it.
  assert.equal(merged(base, form(tab('t', '', column('id="0"', section('~s@0', ''))))), 't(100%: s/11[a b][c d])');
  // An addition without an ordinal comes last.
  assert.equal(merged(base, simple(row(cell('+e')))), 't(100%: s/11[a b][c d][e])');
  // Two layers that give one ordinal: the later addition stands there, the earlier one after it.
  const add = (name) => simple(row(cell(`+${name}@10000`)));
  assert.equal(merged(simple(row(cell('a'))), add('m'), add('n')), 't(100%: s/11[n][m][a])');
  // A column that the form below does not have is added.
  const wide = form(
    tab(
      't',
      '',
      column('id="1" width="40%" solutionaction="Added"', section('n@0', 'columns="1"', row(cell('e@10000')))),
    ),
  );
  assert.equal(merged(base, wide), 't(100%: s/11[a b][c d] | 40%: n/1[e])');
  // A change to an element that no layer has is drawn as written.
  assert.equal(merged(base, simple(row(cell('~x@10004')))), 't(100%: s/11[a b][c d][x])');
});

// @test-kind contract: without the form below, Mirage draws what the changes describe and says what is missing
test('without the form below it a differential draws what it adds or modifies and nothing that it removes', () => {
  const layer = form(
    tab(
      't@0',
      '',
      column(
        'id="0" width="100%"',
        section(
          's@0',
          'columns="11"',
          row(cell('-a@10000')),
          row(mentioned('b@10000'), cell('+c@20001')),
          row(mentioned('d@10002')),
        ),
        section('r@1', 'columns="1"', row(mentioned('e@10000'))),
      ),
    ),
    tab('u@1', '', column('id="0" width="100%"')),
  );
  const { xml, baseMissing } = mergeFormLayers([layer]);
  assert.equal(baseMissing, true);
  // "b" holds the place beside "c"; the unchanged "d", "e" and "u" are not described.
  assert.equal(layoutOf(xml), 't(100%: s/11[b c])');
  const [spacer] = descendants(parseSolutionXml(xml), 'cell');
  assert.deepEqual([spacer.attrs, spacer.children], [{ id: '{b}' }, []]);
  assert.equal(mergeFormLayers([base, layer]).baseMissing, false);
});

const attribute = (name) =>
  `<attribute PhysicalName="${name}"><Name>${name}</Name><LogicalName>${name}</LogicalName><Type>nvarchar</Type></attribute>`;
const systemForm = (xml, { id = FORM, name = 'Ticket', type = 'main' } = {}) =>
  `<forms type="${type}"><systemform><formid>{${id}}</formid>${xml}<LocalizedNames>${name ? `<LocalizedName description="${name}" languagecode="1033"/>` : ''}</LocalizedNames></systemform></forms>`;
const ENTITY = `<Entity><Name>x_ticket</Name><EntityInfo><entity Name="x_ticket"><EntitySetName>x_tickets</EntitySetName><PrimaryIdAttribute>x_ticketid</PrimaryIdAttribute><attributes><attribute PhysicalName="x_ticketid"><Name>x_ticketid</Name><Type>primarykey</Type></attribute>${['a', 'b', 'c', 'd', 'e'].map((name) => attribute(`x_${name}`)).join('')}</attributes></entity></EntityInfo></Entity>`;

async function write(root, files) {
  for (const [name, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), body);
  }
}

async function solutions(t, layers) {
  const root = await fs.realpath(await makeTemporaryDirectory(path.join(os.tmpdir(), 'form-layer-merge-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const [index, files] of layers.entries()) {
    await write(path.join(root, String(index)), {
      'Other/Solution.xml': `<ImportExportXml><SolutionManifest><UniqueName>Invented${index}</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>`,
      ...(index ? {} : { 'Entities/x_ticket/Entity.xml': ENTITY }),
      ...files,
    });
  }
  return { root, roots: layers.map((_, index) => path.join(root, String(index))) };
}
const main = (xml, options) => ({ [`Entities/x_ticket/FormXml/main/{${FORM}}.xml`]: systemForm(xml, options) });
const LAYER = simple(row(cell('-d@20003')), row(cell('+e@20003')));

// @test-kind contract: every reader of a form gets the one merged FormXml, with the files it came from
test('an import merges the layers of a form in the order of the Solutions', async (t) => {
  const { root, roots } = await solutions(t, [main(base), main(LAYER, { name: '' })]);
  const metadata = await importSolutionMetadata(roots, { order: 'explicit' });
  const [ticket, ...others] = metadata.forms;
  assert.deepEqual(others, []);
  assert.equal(layoutOf(ticket.xml), 't(100%: s/11[a b][c e])');
  assert.equal(ticket.name, 'Ticket', 'the name of the layer below when the differential has none');
  const layerOf = (file) => path.relative(root, file).split(path.sep)[0];
  assert.deepEqual([layerOf(ticket.file), ticket.lowerFiles.map(layerOf)], ['1', ['0']]);
  assert.deepEqual(
    metadata.diagnostics.filter(({ code }) => /SOLUTION_(?:LAYER|FORM)/.test(code)),
    [],
  );
  const record = metadata.sourceComponents.find(({ kind }) => kind === 'systemform');
  assert.equal(record.row.formxml, ticket.xml, 'the systemform record holds the same form');
  const app = compileForm(ticket, metadata.entities.x_ticket.fields);
  assert.deepEqual(
    app.tabs[0].sections[0].fields.map(({ name }) => name),
    ['x_a', 'x_b', 'x_c', 'x_e'],
    'a model-driven app',
  );
});

// @test-kind contract: a form without its base is a finding that names the form and the way out
test('an import names a form whose base no Solution holds, and a folder with the whole form completes it', async (t) => {
  const { roots } = await solutions(t, [main(LAYER), main(base)]);
  const missing = ({ diagnostics }) => diagnostics.filter(({ code }) => code === 'SOLUTION_FORM_BASE_MISSING');
  const alone = await importSolutionMetadata([roots[0]], { order: 'explicit' });
  const [finding, ...others] = missing(alone);
  assert.deepEqual(others, []);
  assert.deepEqual(
    [finding.id, finding.entity, finding.name, finding.file],
    [FORM, 'x_ticket', 'Ticket', alone.forms[0].file],
  );
  assert.match(finding.message, /'Ticket'.*x_ticket.*solutionRoots/s);
  for (const order of [roots, [...roots].reverse()])
    assert.deepEqual(missing(await importSolutionMetadata(order, { order: 'explicit' })), []);
});

// @test-kind contract: an imported differential is stored as the form it makes of the layer below it
test('a Solution import stores a differential form merged with the layer below it', () => {
  const state = emptyState();
  const id = FORM;
  const component = (formxml) => ({
    kind: 'systemform',
    logical: 'systemform',
    id,
    name: 'Ticket',
    type: 60,
    row: { formid: id, name: 'Ticket', objecttypecode: 'x_ticket', type: 2, formxml },
  });
  const solution = (digit) => `88888888-8888-4888-8888-88888888888${digit}`;
  for (const [index, xml] of [base, LAYER].entries())
    applySolutionPayloads(state, solution(index), [component(xml)], {
      definitionOf: standardTableDef,
      overwrite: true,
    });
  const [stored, ...others] = state.tables.systemform;
  assert.deepEqual(others, []);
  assert.equal(layoutOf(stored.formxml), 't(100%: s/11[a b][c e])');
});

// A portal with one basic form, one step and a quick view of the same table, each from the layers given.
async function portal(t, layers) {
  const { root, roots } = await solutions(t, layers);
  await write(path.join(root, 'portal'), {
    'website.yml': 'adx_websiteid: site\nadx_name: Contoso',
    'Home.webpage.yml':
      'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true\nadx_pagetemplateid: page',
    'Page.pagetemplate.yml': 'adx_pagetemplateid: page\nadx_webtemplateid: content',
    'Content.webtemplate.yml': 'adx_webtemplateid: content\nadx_name: Content',
    'Content.webtemplate.source.html': "{% entityform name: 'Ticket' %}",
    'Ticket.basicform.yml':
      'adx_entityformid: ticket\nadx_name: Ticket\nadx_entityname: x_ticket\nadx_formname: Ticket\nadx_mode: 100000000\nadx_entitypermissionsenabled: false',
    'Steps.webpage.yml':
      'adx_webpageid: steps\nadx_name: Steps\nadx_partialurl: steps\nadx_parentpageid: home\nadx_pagetemplateid: steps',
    'Steps.pagetemplate.yml': 'adx_pagetemplateid: steps\nadx_webtemplateid: steps',
    'Steps.webtemplate.yml': 'adx_webtemplateid: steps\nadx_name: Steps',
    'Steps.webtemplate.source.html': "{% webform name: 'Ticket steps' %}",
    'Ticket.advancedform.yml':
      'adx_webformid: wizard\nadx_name: Ticket steps\nadx_startstep: first\nadx_authenticationrequired: false',
    'First.advancedformstep.yml':
      'adx_webformstepid: first\nadx_name: First\nadx_webform: wizard\nadx_type: 100000001\nadx_mode: 100000000\nadx_targetentitylogicalname: x_ticket\nadx_formname: Ticket',
  });
  const simulator = await createSimulator({
    sourceDir: path.join(root, 'portal'),
    solutionRoots: roots,
    initial: {
      mappings: { x_ticket: { entitySet: 'x_tickets', idColumn: 'x_ticketid', nameColumn: 'x_a' } },
      tables: { x_ticket: [] },
      settings: { permissionMode: 'permissive' },
    },
    watch: false,
    port: 0,
  });
  t.after(() => simulator.close());
  const view = async (route) => {
    const html = await (await fetch(new URL(route, simulator.url))).text();
    const names = ['a', 'b', 'c', 'd', 'e'].filter((name) => html.includes(`id="x_${name}"`));
    const columns = /<colgroup>.*?<\/colgroup>/.exec(html)?.[0];
    return [names.join(''), columns?.match(/<col /g)?.length ?? columns];
  };
  return { basic: await view('/'), step: await view('/steps/') };
}

// @test-kind contract: the basic form and the step of a multistep form draw the merged form
test('the pages draw the merged form in the columns of the section', async (t) => {
  const withBase = await portal(t, [main(base), main(LAYER)]);
  assert.deepEqual(withBase, { basic: ['abce', 2], step: ['abce', 2] });
  const without = await portal(t, [main(LAYER)]);
  assert.deepEqual(without, { basic: ['e', 2], step: ['e', 2] });
});

// @test-kind observation: the hosted profile page of the Microsoft FAQ template site, whose form has sections without a number of columns, has an empty colgroup
test('a section that names no number of columns has a table without column widths', async (t) => {
  const plain = form(tab('t', '', column('width="100%"', section('s', '', row(cell('a'), cell('b'))))));
  assert.deepEqual((await portal(t, [main(plain)])).basic, ['ab', '<colgroup></colgroup>']);
});

// @test-kind contract: a quick view control draws the merged quick view form
test('a quick view draws the merged quick form', async (t) => {
  const quick = (xml) => ({
    [`Entities/x_ticket/FormXml/quick/{${QUICK}}.xml`]: systemForm(xml, { id: QUICK, name: 'Card', type: 'quick' }),
  });
  const { roots } = await solutions(t, [quick(base), quick(LAYER)]);
  const metadata = await importSolutionMetadata(roots, { order: 'explicit' });
  const card = metadata.forms.find(({ id }) => id === QUICK);
  assert.deepEqual([card.formType, layoutOf(card.xml)], ['quick', 't(100%: s/11[a b][c e])']);
});
