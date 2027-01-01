// @test-kind observation: a changed app, view and form before and after the publish, as recorded 2026-12-24, two runs with the same answers
import assert from 'node:assert/strict';
import test from 'node:test';
import { carryOver } from '../lib/reset-carryover.mjs';
import { childText, descendants } from '../lib/solution-xml.mjs';
import { IN_CONTOSO, TABLE, id, organization, withSiteMap, withSolution } from './support/solution-organization.mjs';

const [APP, VIEW, FORM] = [id('10'), id('11'), id('12')];
const FETCH = '<fetch><entity name="xx_box"><attribute name="xx_name" /></entity></fetch>';
const LAYOUT =
  '<grid name="resultset"><row name="result" id="xx_boxid"><cell name="xx_name" width="100" /></row></grid>';
const FORM_XML = '<form><tabs><tab id="{77777777-7777-4777-8777-0000000000a1}" /></tabs></form>';
const KINDS = [`appmodules(${APP})`, `savedqueries(${VIEW})`, `systemforms(${FORM})`];
const UNPUBLISHED = 'Microsoft.Dynamics.CRM.RetrieveUnpublished';
const WHOLE_TABLE = '<entities><entity>xx_box</entity></entities>';
const ALL = `${WHOLE_TABLE}<appmodules><appmodule>${APP}</appmodule></appmodules>`;

/** An organization whose Solution holds a published app, view and form, each named "Old". */
async function published(t, options) {
  const org = await withSolution(t, [], options);
  const { call } = org;
  await call('POST', 'EntityDefinitions', TABLE);
  const view = { savedqueryid: VIEW, name: 'Old', returnedtypecode: 'xx_box', querytype: 0 };
  await call('POST', 'savedqueries', { ...view, fetchxml: FETCH, layoutxml: LAYOUT }, 204, IN_CONTOSO);
  const form = { formid: FORM, name: 'Old', objecttypecode: 'xx_box', type: 2, formxml: FORM_XML };
  await call('POST', 'systemforms', form, 204, IN_CONTOSO);
  const app = { appmoduleid: APP, name: 'Old', description: 'Old text', uniquename: 'xx_boxes', clienttype: 4 };
  await call('POST', 'appmodules', app, 204, IN_CONTOSO);
  await withSiteMap(org, APP);
  return withReads(org);
}

function withReads(org) {
  const { call } = org;
  const publish = (xml) => call('POST', 'PublishXml', { ParameterXml: `<importexportxml>${xml}</importexportxml>` });
  const read = async (route) => {
    const { name, componentstate } = await call('GET', `${route}?$select=name,componentstate`, undefined, 200);
    return [name, componentstate ?? 0]; // an app of a source has no componentstate
  };
  const reads = (suffix = '') => Promise.all(KINDS.map((kind) => read(`${kind}${suffix}`)));
  const pending = () => org.sim.store.state.dataverse.unpublishedComponents ?? {};
  return { ...org, publish, plain: () => reads(), unpublished: () => reads(`/${UNPUBLISHED}()`), pending };
}
const patchAll = ({ call }, body, status, headers = { 'If-Match': '*' }) =>
  Promise.all(KINDS.map((kind) => call('PATCH', kind, body, status, headers)));
const each = (name, state) => KINDS.map(() => [name, state]);

async function exportedNames({ exported }) {
  const { xml } = await exported();
  const document = xml('customizations.xml');
  const [app, view, form] = ['AppModule', 'savedquery', 'systemform'].map((node) => descendants(document, node)[0]);
  const texts = (node) => descendants(node, 'LocalizedName').map(({ attrs }) => attrs.description);
  assert.ok(childText(view, 'savedqueryid').includes(VIEW));
  const descriptions = descendants(app, 'Description').map(({ attrs }) => attrs.description);
  return [...new Set([app, view, form].flatMap(texts))].concat(descriptions);
}

test('a changed app, view and form stay as they are in plain reads and in the export until they are published', async (t) => {
  const org = await published(t);
  await org.publish(ALL);
  assert.deepEqual([await org.plain(), await org.unpublished()], [each('Old', 0), each('Old', 0)]);

  await patchAll(org, { name: 'New' });
  await org.call('PATCH', KINDS[0], { description: 'New text' });
  assert.deepEqual([await org.plain(), await org.unpublished()], [each('Old', 0), each('New', 1)]);
  assert.deepEqual(await exportedNames(org), ['Old', 'Old text']);

  await org.publish(ALL);
  assert.deepEqual([await org.plain(), await org.unpublished()], [each('New', 0), each('New', 0)]);
  assert.deepEqual(await exportedNames(org), ['New', 'New text']);
  assert.deepEqual(org.pending(), {});
});

// @test-kind unproven: the recording has GET by id, SOAP, SQL and savedQuery; the other reads follow them here
test('every read of the published rows leaves a change out, and RetrieveUnpublishedMultiple filters by it', async (t) => {
  const org = await published(t);
  await org.publish(ALL);
  await patchAll(org, { name: 'New' });
  const names = async (path) => (await org.call('GET', path, undefined, 200)).value.map((row) => row.name);
  const of = (name) => `$select=name&$filter=returnedtypecode eq 'xx_box' and name eq '${name}'`;
  assert.deepEqual([await names(`savedqueries?${of('Old')}`), await names(`savedqueries?${of('New')}`)], [['Old'], []]);
  const multiple = `savedqueries/${UNPUBLISHED}Multiple()`;
  assert.deepEqual([await names(`${multiple}?${of('Old')}`), await names(`${multiple}?${of('New')}`)], [[], ['New']]);
  const fetch = `<fetch><entity name="savedquery"><attribute name="name" /><order attribute="name" /><filter><condition attribute="savedqueryid" operator="eq" value="${VIEW}" /></filter></entity></fetch>`;
  assert.deepEqual(await names(`savedqueries?fetchXml=${encodeURIComponent(fetch)}`), ['Old']);
  const counted = await org.call('GET', `savedqueries?${of('New')}&$count=true`, undefined, 200);
  assert.equal(counted['@odata.count'], 0);
});

// @test-kind unproven: what a second change, a publish of another table and a restart do is not recorded
test('changes add up, and a publish applies only what it names', async (t) => {
  const org = await published(t, { stateFile: true });
  await org.publish(ALL);
  const representation = { Prefer: 'return=representation' };
  const written = await patchAll(org, { name: 'New' }, 200, representation);
  assert.deepEqual(
    written.map((row) => [row.name, row.componentstate]),
    each('New', 1),
  );
  await org.call('PATCH', KINDS[1], { description: 'Text' });
  await patchAll(org, { name: 'Old' });
  assert.deepEqual([await org.plain(), await org.unpublished()], [each('Old', 0), each('Old', 1)]);
  assert.equal(org.pending()[`savedquery/${VIEW}`].description, 'Text');
  await org.call('PATCH', KINDS[1], { statecode: 1, statuscode: 2 });
  assert.deepEqual(await org.unpublished(), each('Old', 1));

  await patchAll(org, { name: 'New' });
  await org.publish('<entities><entity>account</entity></entities>');
  assert.deepEqual(await org.plain(), each('Old', 0));
  await org.publish(WHOLE_TABLE);
  assert.deepEqual(await org.plain(), [['Old', 0], ...each('New', 0).slice(1)]);

  await patchAll(org, { name: 'Newer' });
  await org.sim.close();
  const again = withReads(await organization(t, [], { dir: org.dir, stateFile: true }));
  assert.deepEqual(
    [await again.plain(), await again.unpublished()],
    [[['Old', 0], ...each('New', 0).slice(1)], each('Newer', 1)],
  );
  await again.call('POST', 'PublishAllXml', {});
  assert.deepEqual(await again.plain(), each('Newer', 0));
  await patchAll(again, { name: 'Newest' });
  for (const kind of KINDS) await again.call('DELETE', kind);
  assert.deepEqual(again.pending(), {});
});

// @test-kind unproven: the import is Mirage's own here: online it waits for a publish itself (recorded 2026-12-24 for a view, two runs)
test('an import writes the columns of its file at once and drops only the changes of those', async (t) => {
  const org = await published(t);
  await org.publish(ALL);
  const { zip } = await org.exported();
  await patchAll(org, { name: 'New' });
  await org.call('PATCH', KINDS[1], { description: 'Not in the file' });
  const file = { CustomizationFile: zip.toString('base64'), ImportJobId: id('20'), PublishWorkflows: false };
  await org.call('POST', 'ImportSolution', { ...file, OverwriteUnmanagedCustomizations: true });
  assert.deepEqual(await org.plain(), each('Old', 0));
  assert.deepEqual(await org.unpublished(), [
    ['Old', 0],
    ['Old', 1],
    ['Old', 0],
  ]);
  assert.equal(org.pending()[`savedquery/${VIEW}`].description, 'Not in the file');
});

// @test-kind unproven: which version If-Match takes while a change waits is not recorded; both reads are taken here
test('If-Match takes the version of the plain read and the one that the answer of the change names', async (t) => {
  const org = await published(t);
  await org.publish(ALL);
  const change = (tag, status) => {
    const headers = { 'If-Match': tag, Prefer: 'return=representation' };
    return org.call('PATCH', KINDS[1], { name: 'New' }, status, headers);
  };
  const plainTag = async () => (await org.call('GET', KINDS[1], undefined, 200))['@odata.etag'];
  const first = await plainTag();
  const written = await change(first, 200);
  assert.notEqual(written['@odata.etag'], await plainTag());
  const { error } = await change(first, 412);
  assert.equal(error.code, '0x80060882');
  await change(written['@odata.etag'], 200);
  await change(await plainTag(), 200);
});

// @test-kind contract: a source file is shown at once, and a change that a person made stays through a restart
test('a changed source file shows at once, and the change of a person stays until it is published', async (t) => {
  const author = await published(t);
  await author.publish(ALL);
  const { zip: first } = await author.exported();
  await patchAll(author, { name: 'Changed' });
  await author.publish(ALL);
  const { zip: second } = await author.exported();

  const org = withReads(await organization(t, [first], { stateFile: true }));
  assert.deepEqual(await org.plain(), each('Old', 0));
  await patchAll(org, { name: 'New' });
  await org.sim.close();
  const start = async () => withReads(await organization(t, [second], { dir: org.dir, stateFile: true }));
  const again = await start();
  assert.deepEqual([await again.plain(), await again.unpublished()], [each('Changed', 0), each('New', 1)]);
  await again.publish(ALL);
  assert.deepEqual(await again.plain(), each('New', 0));
  await again.sim.close();
  const last = await start();
  assert.deepEqual(await last.plain(), each('New', 0));

  await patchAll(last, { name: 'Newer' });
  const reset = {};
  carryOver(last.sim.store.state, reset);
  assert.ok(reset.dataverse && !('unpublishedComponents' in reset.dataverse), 'a reset keeps no change');
});
