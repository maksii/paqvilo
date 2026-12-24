// @test-kind contract: the guide's rule for ExportSolution: what the Solution holds, with the changes made since. A component that came from an import or from a Solution source follows it like one that a request added
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { child, childText, descendants } from '../lib/solution-xml.mjs';
import { IN_CONTOSO, id, organization, withSolution } from './support/solution-organization.mjs';

const [SCRIPT, FLOW, MAP] = ['20', '21', '22'].map(id);
const base64 = (text) => Buffer.from(text).toString('base64');
const definition = (inputs) =>
  JSON.stringify({ properties: { definition: { triggers: {}, actions: { step: { type: 'Compose', inputs } } } } });

const referenceId = async ({ call }) =>
  (await call('GET', 'connectionreferences?$select=connectionreferenceid', undefined, 200)).value[0]
    .connectionreferenceid;

/** The ZIP of an unmanaged Solution with a web resource, a cloud flow, a site map and a connection reference. */
async function solutionZip(t) {
  const org = await withSolution(t);
  const add = (route, body) => org.call('POST', route, body, 204, IN_CONTOSO);
  await add('webresourceset', {
    ...{ webresourceid: SCRIPT, name: 'xx_/run.js', displayname: 'first', webresourcetype: 3 },
    content: base64('// first'),
  });
  await add('workflows', {
    ...{ workflowid: FLOW, name: 'first', category: 5, type: 1, primaryentity: 'none' },
    clientdata: definition('first'),
  });
  await add('sitemaps', {
    ...{ sitemapid: MAP, sitemapname: 'first', sitemapnameunique: 'xx_Map' },
    sitemapxml: '<SiteMap><Area Id="first" /></SiteMap>',
  });
  await add('connectionreferences', {
    ...{ connectionreferencelogicalname: 'xx_mail', connectionreferencedisplayname: 'first' },
    connectorid: '/providers/Microsoft.PowerApps/apis/shared_x',
  });
  return (await org.exported()).zip;
}

/** Changes the parts as a developer does, without naming the Solution. */
async function change(org, text) {
  await org.call('PATCH', `webresourceset(${SCRIPT})`, { displayname: text, content: base64(`// ${text}`) });
  await org.call('PATCH', `workflows(${FLOW})`, { name: text, clientdata: definition(text) });
  await org.call('PATCH', `sitemaps(${MAP})`, {
    sitemapname: text,
    sitemapxml: `<SiteMap><Area Id="${text}" /></SiteMap>`,
  });
  await org.call('PATCH', `connectionreferences(${await referenceId(org)})`, { connectionreferencedisplayname: text });
  await org.call('POST', 'PublishAllXml', {});
}

/** What the exported Solution says of each part. */
async function exportedParts(org) {
  const { files, xml } = await org.exported();
  const root = xml('customizations.xml');
  const one = (name) => {
    const found = descendants(root, name);
    assert.equal(found.length, 1, name);
    return found[0];
  };
  const contentOf = (path) => files[path.replace(/^\//, '')].toString('utf8');
  const nameOf = (node) => child(node, 'LocalizedNames').children[0].attrs.description;
  const [script, flow, map] = ['WebResource', 'Workflow', 'AppModuleSiteMap'].map(one);
  return {
    script: [childText(script, 'DisplayName'), contentOf(childText(script, 'FileName'))],
    flow: [nameOf(flow), contentOf(childText(flow, 'JsonFileName'))],
    map: [nameOf(map), child(child(map, 'SiteMap'), 'Area').attrs.Id],
    reference: childText(one('connectionreference'), 'connectionreferencedisplayname'),
  };
}
const partsAs = (text) => ({
  script: [text, `// ${text}`],
  flow: [text, definition(text)],
  map: [text, text],
  reference: text,
});
const importZip = ({ call }, zip) =>
  call('POST', 'ImportSolution', {
    ...{ CustomizationFile: zip.toString('base64'), ImportJobId: randomUUID() },
    ...{ OverwriteUnmanagedCustomizations: false, PublishWorkflows: false },
  });

test('an export has the changes of what an import brought, also after the next import', async (t) => {
  const zip = await solutionZip(t);
  const org = await organization(t);
  await importZip(org, zip);
  assert.deepEqual(await exportedParts(org), partsAs('first'));
  await change(org, 'second');
  assert.deepEqual(await exportedParts(org), partsAs('second'));
  const next = await organization(t);
  await importZip(next, (await org.exported()).zip);
  assert.deepEqual(await exportedParts(next), partsAs('second'));
});

test('an export has the changes of what a Solution source defines', async (t) => {
  const org = await organization(t, [await solutionZip(t)]);
  assert.deepEqual(await exportedParts(org), partsAs('first'));
  await change(org, 'second');
  assert.deepEqual(await exportedParts(org), partsAs('second'));
});

// @test-kind contract: Learn "Import solutions": an unmanaged import overwrites the unmanaged customizations of its components
test('an import replaces what a request had changed, the content of a script and a flow included', async (t) => {
  const zip = await solutionZip(t);
  const org = await organization(t);
  await importZip(org, zip);
  for (const text of ['second', 'third']) {
    await change(org, text);
    await importZip(org, zip);
    assert.deepEqual(await exportedParts(org), partsAs('first'), text);
    const { content } = await org.call('GET', `webresourceset(${SCRIPT})?$select=content`, undefined, 200);
    assert.equal(content, base64('// first'));
  }
});
