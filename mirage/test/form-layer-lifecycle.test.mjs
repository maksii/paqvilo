// @test-kind contract: mirage/docs/forms-lists-parity.md "Layered forms": a form is merged from the layers that are there now, and changes that give it no name keep the name below
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { emptyState } from '../lib/data.mjs';
import { applySolutionPayloads, removeSolutionPayloads } from '../lib/dataverse-solution-components.mjs';
import { solutionImportJob } from '../lib/dataverse-solutions.mjs';
import { standardTableDef } from '../lib/dataverse-standard.mjs';
import { mergeFormLayers } from '../lib/form-layers.mjs';
import { importSolutionMetadata } from '../lib/solution-metadata.mjs';
import { parseSolutionXml, serializeXml } from '../lib/solution-xml.mjs';
import { zipOf } from '../lib/zip-writer.mjs';
import { makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { organization } from './support/solution-organization.mjs';

const FORM = '77777777-7777-4777-8777-777777777777';
const TEXT = '{4273EDBD-AC1D-40D3-9FB2-095C621B552D}';
const control = (name) => `<control id="x_${name}" classid="${TEXT}" datafieldname="x_${name}" disabled="false" />`;
const labels = (text, marks = '') => `<labels><label description="${text}" languagecode="1033"${marks} /></labels>`;
const row = (name, marks = '', content = labels(name) + control(name)) =>
  `<row><cell id="{${name}}" showlabel="true"${marks}>${content}</cell></row>`;
const section = (name, marks, ...rows) =>
  `<section name="${name}" id="{s-${name}}" showlabel="true" showbar="false" columns="1"${marks}>${rows.join('')}</section>`;
const rows = (...items) => `<rows>${items.join('')}</rows>`;
const form = (content, { tab = '', column = '', title = '' } = {}) =>
  `<form><tabs><tab name="general" id="{t}" showlabel="true"${tab}>${title}<columns><column width="100%"${column}><sections>${content}</sections></column></columns></tab></tabs></form>`;
const at = (ordinal, action) => ` ordinalvalue="${ordinal}"${action ? ` solutionaction="${action}"` : ''}`;

// @test-kind observation: recorded 2027-01-01 and 02 on an enhanced environment (two runs): the managed export of a changed form holds these changes only, and with both managed layers formxml equals the form that was edited before the export
test('two managed layers add up to the form that was edited before the export', () => {
  const title = labels('General');
  const first = form(
    section('first', '', labels('First'), rows(row('name'), row('one'), row('two'))) +
      section('second', '', labels('Second'), rows(row('three'))),
    { title },
  );
  const changes = form(
    section(
      'first',
      at(0),
      rows(
        row('name', at(10000), labels('Name changed', ' solutionaction="Modified"')),
        row('one', at(10001, 'Removed'), ''),
        row('two', at(10002, 'Removed'), ''),
        row('four', at(10001, 'Added')),
      ),
    ) +
      // The order of the file is not the order on the form.
      section('second', at(1), rows(row('three', at(10001, 'Modified'), ''), row('two', at(10000, 'Added')))) +
      section('third', at(2, 'Added'), labels('Third'), rows(row('five', at(10000)))),
    { tab: at(0), column: ' id="0"' },
  );
  const edited = form(
    section(
      'first',
      '',
      labels('First'),
      rows(row('name', '', labels('Name changed') + control('name')), row('four')),
    ) +
      section('second', '', labels('Second'), rows(row('two'), row('three'))) +
      section('third', '', labels('Third'), rows(row('five'))),
    { title },
  );
  assert.equal(mergeFormLayers([first, changes]).xml, serializeXml(parseSolutionXml(edited)));
});

const whole = (...names) => form(section('s', '', rows(...names.map((name) => row(name)))));
const adding = (...names) =>
  form(section('s', at(0), rows(...names.map((name) => row(name, at(10001 + 'bcd'.indexOf(name), 'Added'))))), {
    tab: at(0),
  });
const controlsOf = (formxml) => [...formxml.matchAll(/datafieldname="x_(\w+)"/g)].map(([, name]) => name).join(' ');

/** The component rows of an organization whose Solutions 0 to 3 are managed. */
function organizationRows(own) {
  const state = emptyState();
  const solution = (digit) => `88888888-8888-4888-8888-88888888888${digit}`;
  state.tables.solution = [0, 1, 2, 3].map((digit) => ({
    solutionid: solution(digit),
    uniquename: `Invented${digit}`,
    ismanaged: true,
  }));
  if (own) state.tables.systemform = [{ formid: FORM, name: 'Own', formxml: own }];
  const stored = () => state.tables.systemform[0];
  return {
    stored,
    controls: () => controlsOf(stored().formxml),
    install: (digit, formxml, { name = 'Ticket', takes } = {}) =>
      applySolutionPayloads(
        state,
        solution(digit),
        [
          {
            ...{ kind: 'systemform', logical: 'systemform', id: FORM, name: FORM, type: 60 },
            row: { formid: FORM, name, objecttypecode: 'x_ticket', type: 2, formxml },
          },
        ],
        { definitionOf: standardTableDef, overwrite: true, takes },
      ),
    remove: (...digits) => removeSolutionPayloads(state, digits.map(solution)),
  };
}

test('an uninstalled Solution leaves nothing in the form of the layers above it', () => {
  const rowsOf = organizationRows();
  rowsOf.install(0, whole('a'));
  rowsOf.install(1, adding('b'));
  rowsOf.install(2, adding('c'));
  rowsOf.install(3, adding('d'));
  assert.equal(rowsOf.controls(), 'a b c d');
  rowsOf.remove(1);
  assert.equal(rowsOf.controls(), 'a c d');
  rowsOf.remove(3);
  assert.equal(rowsOf.controls(), 'a c');
});

test('a Solution that is imported again brings its present changes only', () => {
  const alone = organizationRows();
  alone.install(1, adding('b', 'd'));
  assert.equal(alone.controls(), 'b d');
  alone.install(1, adding('b'));
  assert.equal(alone.controls(), 'b');

  const between = organizationRows();
  between.install(0, whole('a'));
  between.install(1, adding('b', 'd'));
  between.install(2, adding('c'));
  between.install(1, adding('b'));
  assert.equal(between.controls(), 'a b c');
});

test('changes that took over a form of the organization stay on that form when they are imported again', () => {
  const taken = organizationRows(whole('a'));
  taken.install(1, adding('b', 'd'), { takes: () => 'unmanaged' });
  assert.equal(taken.controls(), 'a b d');
  taken.install(1, adding('b'));
  assert.equal(taken.controls(), 'a b');
  taken.remove(1);
  assert.equal(taken.stored(), undefined, 'the form goes with the Solution that took it over');
});

test('changes that give the form no name keep the name of the nearest layer that has one', () => {
  const rowsOf = organizationRows();
  rowsOf.install(0, whole('a'), { name: 'Ticket' });
  rowsOf.install(1, adding('b'), { name: 'Renamed' });
  rowsOf.install(2, adding('c'), { name: '' });
  assert.equal(rowsOf.stored().name, 'Renamed');
  rowsOf.remove(1);
  assert.equal(rowsOf.stored().name, 'Ticket');
});

test('the form metadata and the systemform record of an unnamed differential have one name', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'form-layer-name-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const roots = [];
  for (const [index, [formxml, name]] of [
    [whole('a'), '<LocalizedName description="Ticket" languagecode="1033" />'],
    [adding('b'), ''],
  ].entries()) {
    const directory = path.join(root, String(index));
    roots.push(directory);
    const files = {
      'Other/Solution.xml': `<ImportExportXml><SolutionManifest><UniqueName>Invented${index}</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>`,
      [`Entities/x_ticket/FormXml/main/{${FORM}}.xml`]: `<forms type="main"><systemform><formid>{${FORM}}</formid>${formxml}<LocalizedNames>${name}</LocalizedNames></systemform></forms>`,
    };
    for (const [file, content] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(directory, file)), { recursive: true });
      await fs.writeFile(path.join(directory, file), content);
    }
  }
  const { forms, sourceComponents } = await importSolutionMetadata(roots, { order: 'explicit' });
  const record = sourceComponents.find(({ kind }) => kind === 'systemform');
  assert.deepEqual([forms[0].name, record.row.name], ['Ticket', 'Ticket']);
  assert.equal(controlsOf(record.row.formxml), 'a b');
});

/** The ZIP of a managed Solution with one main form of account. */
const managedZip = (name, formxml) =>
  zipOf(
    Object.entries({
      'solution.xml': `<ImportExportXml><SolutionManifest><UniqueName>${name}</UniqueName><Version>1.0.0.0</Version><Managed>1</Managed><Publisher><UniqueName>contoso</UniqueName><CustomizationPrefix>xx</CustomizationPrefix></Publisher><RootComponents><RootComponent type="60" id="{${FORM}}" behavior="0" /></RootComponents></SolutionManifest></ImportExportXml>`,
      'customizations.xml': `<ImportExportXml><Entities><Entity><Name>account</Name><FormXml><forms type="main"><systemform><formid>{${FORM}}</formid>${formxml}<LocalizedNames><LocalizedName description="Ticket" languagecode="1033" /></LocalizedNames></systemform></forms></FormXml></Entity></Entities></ImportExportXml>`,
    }).map(([file, content]) => ({ name: file, data: Buffer.from(content) })),
  ).toString('base64');

test('the Web API answers the form without the uninstalled Solution, under another ETag', async (t) => {
  const { call, sim } = await organization(t);
  for (const [name, formxml] of [
    ['Base', whole('a')],
    ['Middle', adding('b')],
    ['Top', adding('c')],
  ])
    await call('POST', 'ImportSolution', {
      ...{ CustomizationFile: managedZip(name, formxml), ImportJobId: randomUUID() },
      ...{ OverwriteUnmanagedCustomizations: false, PublishWorkflows: false },
    });
  const read = () => call('GET', `systemforms(${FORM})?$select=formxml`, undefined, 200);
  const before = await read();
  assert.equal(controlsOf(before.formxml), 'a b c');
  const { AsyncOperationId } = await call('POST', 'UninstallSolutionAsync', { SolutionUniqueName: 'Middle' }, 200);
  const job = await solutionImportJob({ store: sim.store }, AsyncOperationId);
  assert.equal(job.statuscode, 30, job.message);
  const after = await read();
  assert.equal(controlsOf(after.formxml), 'a c');
  assert.notEqual(after['@odata.etag'], before['@odata.etag']);
});
