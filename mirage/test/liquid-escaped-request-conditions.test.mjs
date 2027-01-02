// @test-kind observation: read 2026-12-31 on a hosted Power Pages site, one run, signed in: a text that is percent-encoded twice, then url_decode, split and escape inside a FetchXML like condition
import test from 'node:test';
import assert from 'node:assert/strict';
import { startPortalSite } from './portal-webapi-site-fixture.mjs';

const NAMES = [
  ...['plain', 'say "hi" now', 'salt & pepper', 'a <b> c', "O'Hara", 'one+two', 'no #5', '5% off', '5x0 off'],
  ...['a_b', 'aXb', 'a[b]c', 'caf\u00e9', '\u03a9mega', '&quot; stored', '&amp; stored'],
];
const query = (assigns, value) =>
  `${assigns}\n{% fetchxml q %}<fetch><entity name="x_item"><attribute name="x_name"/><order attribute="x_name"/><filter><condition attribute="x_name" operator="like" value="%{{ ${value} | escape }}%"/></filter></entity></fetch>{% endfetchxml %}\n[{% for r in q.results.entities %}{{ r.x_name }}~{% endfor %}]`;
const TEMPLATES = {
  decoded: query(
    `{% assign list = params.f | url_decode | split: "||" %}\n{% assign term = list[0] | strip %}`,
    'term',
  ),
  direct: query('', "request.params['f']"),
  assigned: query(`{% assign term = request.params['f'] %}`, 'term'),
};

/** Finds the names through one of the templates, with the text percent-encoded `times` times. */
async function site(t) {
  const files = {
    'webrole.yml': '- adx_webroleid: r1\n  adx_name: Anonymous Users\n  adx_anonymoususersrole: true',
    'home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
  };
  for (const [name, source] of Object.entries(TEMPLATES)) {
    files[`${name}.webpage.yml`] =
      `adx_webpageid: ${name}\nadx_name: ${name}\nadx_partialurl: ${name}\nadx_parentpageid: home\nadx_isroot: true\nadx_pagetemplateid: t-${name}`;
    files[`${name}.pagetemplate.yml`] =
      `adx_pagetemplateid: t-${name}\nadx_webtemplateid: w-${name}\nadx_usewebsiteheaderandfooter: false`;
    files[`${name}.webtemplate.yml`] = `adx_webtemplateid: w-${name}\nadx_name: ${name}`;
    files[`${name}.webtemplate.source.html`] = source;
  }
  const { url } = await startPortalSite(t, {
    name: 'escaped-conditions',
    files,
    initial: {
      version: 1,
      settings: { permissionMode: 'enforce' },
      permissions: [
        { id: 'item', entity: 'x_item', roles: ['Anonymous Users'], operations: ['read'], scope: 'global' },
      ],
      mappings: {
        x_item: {
          entitySet: 'x_items',
          idColumn: 'x_itemid',
          nameColumn: 'x_name',
          fields: { x_name: { dataverseType: 'nvarchar' } },
        },
      },
      tables: {
        x_item: NAMES.map((x_name, at) => ({ x_itemid: `20000000-0000-4000-8000-0000000000${at + 10}`, x_name })),
      },
    },
  });
  return async (template, text, times) => {
    let sent = text;
    for (let time = 0; time < times; time += 1) sent = encodeURIComponent(sent);
    const response = await fetch(`${url}/${template}/?f=${sent}`);
    assert.equal(response.status, 200);
    const [, rows] = /\[([^]*)\]/.exec(await response.text());
    return rows.split('~').filter(Boolean).toSorted();
  };
}
async function assertFinds(find, template, times, expected) {
  for (const [text, names] of expected)
    assert.deepEqual(await find(template, text, times), names.toSorted(), `${template} ${times} ${text}`);
}

test('a text encoded twice, decoded and escaped finds the stored text, with % and _ as wildcards', async (t) => {
  const find = await site(t);
  assert.deepEqual(await find('decoded', 'O%2527H', 0), ["O'Hara"]);
  await assertFinds(find, 'decoded', 2, [
    ['"hi"', ['say "hi" now']],
    ['salt & pepper', ['salt & pepper']],
    ['<b>', ['a <b> c']],
    ['b>', ['a <b> c']],
    ['+', ['one+two']],
    ['#', ['no #5']],
    ['5%0', ['5x0 off']],
    ['a_b', ['a_b', 'aXb', 'a[b]c']],
    // encodeURIComponent leaves an apostrophe alone: the portal encodes it in the address, and escape does so again.
    ["O'H", []],
  ]);
});

// @test-kind unproven: the other characters and ways to send a text; they follow from the recorded encoding of request text and the FetchXML parser. The replay suite portal-dataverse-query/upstream-request-conditions has the direct and assigned conditions for request.params.q; these use request.params['f']
test('other characters, and a text encoded once, follow the same steps', async (t) => {
  const find = await site(t);
  await assertFinds(find, 'decoded', 2, [
    // LIKE reads a bracket as a set of characters.
    ['a[b]c', []],
    ['caf\u00e9', ['caf\u00e9']],
    ['\u03a9m', ['\u03a9mega']],
    ['one two', []],
  ]);
  await assertFinds(find, 'direct', 1, [
    ['"hi"', ['say "hi" now']],
    ['salt & pepper', ['salt & pepper']],
    ["O'H", ["O'Hara"]],
    ['one+two', ['one+two']],
    ['no #5', ['no #5']],
    ['caf\u00e9', ['caf\u00e9']],
  ]);
  await assertFinds(find, 'direct', 2, [['"hi"', []]]);
  // Encoded at the assign and again by escape: only a stored entity matches.
  await assertFinds(find, 'assigned', 1, [
    ['"', ['&quot; stored']],
    ['&', ['&amp; stored']],
    ["O'H", []],
    ['one+two', ['one+two']],
    ['no #5', ['no #5']],
  ]);
});
