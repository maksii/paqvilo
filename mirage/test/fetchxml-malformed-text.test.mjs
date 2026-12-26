// @test-kind observation: recorded live 2026-12-22, two identical runs: a `<`, a quote and a bare `&` in a FetchXML attribute value, in Liquid (three texts), the portal Web API, the Dataverse Web API and a plug-in FetchExpression
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSimulator } from '../server.mjs';
import { parseXmlDocument } from '../lib/fetchxml-engine.mjs';
import { dispatchSdkCall } from '../lib/plugin-clr.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { signInHeaders } from '../testing/session.mjs';
import { ADMIN, readFixture } from './read-projection-fixture.mjs';

const id = (n) => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const HEAD =
  '<fetch><entity name="x_order"><attribute name="x_name"/><filter><condition attribute="x_name" operator="like" value="';
const query = (value) => `${HEAD}${value}"/></filter></entity></fetch>`;
const mappings = {
  x_order: {
    logicalName: 'x_order',
    entitySet: 'x_orders',
    idColumn: 'x_orderid',
    fields: { x_name: { dataverseType: 'nvarchar' } },
  },
};
const tables = { x_order: [{ x_orderid: id(1), x_name: 'Second <a&b> 50% order' }] };
// The position of the recorded queries: their value started at column 131.
const at = (offset) => `Line 1, position ${HEAD.length + 1 + offset}.`;
const LIVE = [
  ['%<a%', `'<', hexadecimal value 0x3C, is an invalid attribute character. ${at(1)}`],
  ['%"quoted"%', `'quoted' is an unexpected token. Expecting white space. ${at(2)}`],
  ['%a&b%', `'%' is an unexpected token. The expected token is ';'. ${at(4)}`],
];
const MALFORMED = ['%<a%', 'a<b', 'a"b', 'a & b'];

test('the text of a malformed value counts its position as the recorded queries do', () => {
  // The recorded queries differ in the value only, which starts at column 131.
  const recorded = (value) => query(value).replace('<fetch>', `<fetch${' '.repeat(130 - HEAD.length)}>`);
  for (const [value, position] of [
    ['%<a%', 132],
    ['%"quoted"%', 133],
    ['%a&b%', 135],
  ])
    assert.throws(
      () => parseXmlDocument(recorded(value)),
      (error) => error.message.endsWith(` Line 1, position ${position}.`),
      value,
    );
});

test('a Liquid page shows the text of the XML reader and no rows, and an escaped value still matches', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'fetch-malformed-'));
  const owned = ownedFixture(t);
  owned.remove(() => fs.rm(root, { recursive: true, force: true }));
  const sourceDir = path.join(root, 'site');
  await fs.mkdir(sourceDir);
  const block = (value, name) =>
    `[{% fetchxml ${name} %}${query(value)}{% endfetchxml %}|{{ ${name}.results.entities.size }}|{{ ${name}.xml }}]`;
  const setting = (name, value) => `- adx_name: ${name}\n  adx_value: "${value}"`;
  const files = {
    'website.yml': `adx_websiteid: ${id(9)}\nadx_name: Contoso`,
    'home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_pagetemplateid: page',
    'home.pagetemplate.yml': 'adx_pagetemplateid: page\nadx_webtemplateid: template',
    'home.webtemplate.yml': 'adx_webtemplateid: template\nadx_name: Home',
    'home.webtemplate.source.html': `<main>${LIVE.map(([value], n) => block(value, `q${n}`)).join('')}{% fetchxml c %}${query('%&lt;a%')}{% endfetchxml %}{{ c.results.entities.size }}</main>`,
    'sitesetting.yml': [
      setting('Webapi/x_order/enabled', 'true'),
      setting('Webapi/x_order/fields', 'x_orderid,x_name'),
      setting('Webapi/error/innererror', 'true'),
    ].join('\n'),
  };
  for (const [file, content] of Object.entries(files)) await fs.writeFile(path.join(sourceDir, file), content);
  const app = await createSimulator({
    sourceDir,
    watch: false,
    projectRoot: root,
    initial: {
      mappings,
      tables: structuredClone(tables),
      permissions: [{ id: 'read', entity: 'x_order', scope: 'global', roles: ['Reader'], operations: ['read'] }],
      settings: { permissionMode: 'enforce' },
      simulator: { permissionSource: 'configured' },
    },
  });
  owned.add(() => app.close());
  const headers = signInHeaders(app, id(8), { roles: ['Reader'] });
  const page = await fetch(`${app.url}/`, { headers });
  assert.equal(page.status, 200);
  assert.equal(
    /<main>([^]*?)<\/main>/.exec(await page.text())[1],
    `${LIVE.map(([, text]) => `[Liquid error: ${text}||]`).join('')}1`,
  );
  const api = async (value) => {
    const response = await fetch(`${app.url}/_api/x_orders?fetchXml=${encodeURIComponent(query(value))}`, { headers });
    return [response.status, await response.json()];
  };
  for (const value of MALFORMED)
    assert.deepEqual(
      await api(value),
      [500, { error: { code: '9004010A', message: 'An unexpected error occurred while processing the request' } }],
      value,
    );
  const [status, body] = await api('%&lt;a%');
  assert.deepEqual([status, body.value.length], [200, 1]);
});

test('the Dataverse Web API and a plug-in answer Invalid XML, and an escaped value still matches', async (t) => {
  const f = await readFixture(t, { mappings, tables });
  const user = f.store.state.tables.systemuser.find((row) => String(row.applicationid ?? '').toLowerCase() === ADMIN);
  const profile = {
    userId: user.systemuserid,
    evidence: 'Invented fixture',
    grants: [{ entity: 'x_order', operations: ['read'] }],
  };
  const sdk = (value) =>
    dispatchSdkCall({
      store: f.store,
      profile,
      message: {
        userId: user.systemuserid,
        method: 'RetrieveMultiple',
        arguments: [{ $type: 'FetchExpression', query: query(value) }],
      },
    });
  const read = (value) => f.request('GET', `/x_orders?fetchXml=${encodeURIComponent(query(value))}`);
  for (const value of MALFORMED) {
    const { error } = await f.json(await read(value), 400);
    assert.deepEqual([error.code, error.message], ['0x80040201', 'Invalid XML.'], value);
    assert.throws(
      () => sdk(value),
      (fault) => fault.status === 400 && fault.details.innerCode === '0x80040201' && fault.message === 'Invalid XML.',
      value,
    );
  }
  assert.equal((await f.json(await read('%&lt;a%'), 200)).value.length, 1);
  assert.equal(sdk('%&lt;a%').entities.length, 1);
});

// @test-kind compatibility: the texts and positions of System.Xml.XmlReader (.NET 11.0.100) for the same documents; its "Expecting whitespace" is written as recorded live
test('other malformed references, quotes and lines read as in the XML reader', () => {
  const value = HEAD.length + 1;
  for (const [xml, message] of [
    [query('%a"b%'), `'b' is an unexpected token. Expecting white space. Line 1, position ${value + 3}.`],
    [query('%"'), `Name cannot begin with the '"' character, hexadecimal value 0x22. Line 1, position ${value + 2}.`],
    [
      query('%"%"%'),
      `Name cannot begin with the '%' character, hexadecimal value 0x25. Line 1, position ${value + 2}.`,
    ],
    [query('""'), `Name cannot begin with the '"' character, hexadecimal value 0x22. Line 1, position ${value + 1}.`],
    [query('a & b'), `An error occurred while parsing EntityName. Line 1, position ${value + 3}.`],
    [query('a&'), `An error occurred while parsing EntityName. Line 1, position ${value + 2}.`],
    [query('a&nbsp;b'), `Reference to undeclared entity 'nbsp'. Line 1, position ${value + 2}.`],
    [query('a&b<'), `'<' is an unexpected token. The expected token is ';'. Line 1, position ${value + 3}.`],
    [
      '<fetch><value>a&b</value></fetch>',
      "'<' is an unexpected token. The expected token is ';'. Line 1, position 18.",
    ],
    [
      '<fetch>\n  <entity name="a<b"/></fetch>',
      "'<', hexadecimal value 0x3C, is an invalid attribute character. Line 2, position 18.",
    ],
    [
      "<fetch>\r\n<entity name='a<b'/></fetch>",
      "'<', hexadecimal value 0x3C, is an invalid attribute character. Line 2, position 16.",
    ],
    [
      '<fetch a="x\ny"><entity name="a<b"/></fetch>',
      "'<', hexadecimal value 0x3C, is an invalid attribute character. Line 2, position 19.",
    ],
    ['<fetch a="1"b="2"/>', "'b' is an unexpected token. Expecting white space. Line 1, position 13."],
  ])
    assert.throws(
      () => parseXmlDocument(xml),
      (error) => {
        assert.equal(error.message, message, xml);
        return error.status === 400 && error.code === 'InvalidRequest';
      },
    );
  const well = parseXmlDocument(
    '<fetch\n a = "1"\tb=\'"&lt;&#60;>\'><!-- a<b & "c --><value><![CDATA[a<b&c]]>&amp;</value></fetch>',
  );
  assert.deepEqual({ ...well.attrs }, { a: '1', b: '"<<>' });
  assert.equal(well.children[0].text, 'a<b&c&');
});
