// @test-kind contract: a field list with capital letters stays readable when the sources use its names as columns, and is a hash otherwise (mirage/docs/hosted-comparison.md, "Values that nothing proves harmless"); the site is invented
import test from 'node:test';
import assert from 'node:assert/strict';
import { hostedSite, recordId } from './support/hosted-site.mjs';

const LIST = 'Webapi/x_order/fields';
const SOURCES = {
  'a binding in a script': ['portal/web-files/orders.js', 'send({ "x_Customer@odata.bind": "/x_customers(1)" });'],
  'an expanded navigation': [
    'portal/web-files/orders.js',
    "open('/_api/x_orders?$expand=x_Customer($select=x_name)');",
  ],
  'a second expanded navigation': [
    'portal/web-files/orders.js',
    "open('/_api/x_orders?$expand=x_region($select=x_name),x_Customer($select=x_name)');",
  ],
  'a link': ['portal/web-files/orders.js', "send('PUT', `/_api/x_orders(${id})/x_Customer/$ref`);"],
  'a relationship of a Solution': [
    'solution/Other/Relationships/x_customer.xml',
    '<EntityRelationships><EntityRelationship Name="x_any"><EntityRelationshipRole><NavigationPropertyName>x</NavigationPropertyName></EntityRelationshipRole><ReferencingEntityNavigationPropertyName>x_Customer</ReferencingEntityNavigationPropertyName></EntityRelationship></EntityRelationships>',
  ],
  'a column of a Solution': [
    'solution/Entities/x_order/Entity.xml',
    '<attribute PhysicalName="x_Customer"></attribute>',
  ],
};

async function captured(t, value, files = [], records = []) {
  const site = hostedSite(t, { records: [['sitesetting', recordId(1), LIST, { value }], ...records] });
  for (const [file, text] of files) site.write(file, text);
  const { capture } = await site.capture();
  return { site, value: capture.records.sitesetting[0].values.value };
}

for (const [name, file] of Object.entries(SOURCES))
  test(`a list with a capital letter is text: ${name}`, async (t) => {
    const list = 'x_orderid,x_name,x_Customer';
    assert.deepEqual((await captured(t, list, [file])).value, { text: list });
  });

test('a page of the hosted site can show that the name is one', async (t) => {
  const template = ['webtemplate', recordId(2), 'Orders', { source: SOURCES['a binding in a script'][1] }];
  assert.deepEqual((await captured(t, 'x_name,x_Customer', [], [template])).value, { text: 'x_name,x_Customer' });
});

test('a name that no source uses as a column stays a hash, and so does generated text', async (t) => {
  const files = [
    SOURCES['a binding in a script'],
    ['portal/web-files/note.js', 'const note = "x_Region aB3_xK9qLm2Zt";'],
  ];
  for (const value of [
    'x_name,x_Region',
    'x_name,x_customer,x_CUSTOMER',
    'aB3_xK9qLm2Zt',
    'x_name,x_Customer,aB3_xK9qLm2Zt',
  ]) {
    const { value: kept } = await captured(t, value, files);
    assert.deepEqual([kept.unclassified, 'text' in kept], [true, false], value);
  }
});

test('the comparison judges the list here with the names of the capture', async (t) => {
  const { site } = await captured(t, 'x_name,x_Customer', [
    SOURCES['a binding in a script'],
    ['portal/sitesetting.yml', `- adx_sitesettingid: ${recordId(1)}\n  adx_name: ${LIST}\n  adx_value: x_Customer\n`],
  ]);
  const { comparison } = await site.compare();
  const row = comparison.rows.find(({ key, field }) => key === LIST && field === 'value');
  // A letter stands for a long value that is readable. One that nothing proves harmless has none.
  assert.deepEqual([row.local.value, row.hosted.value], ['A', 'B']);
});
