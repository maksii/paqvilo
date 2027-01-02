// @test-kind contract: the debugger comment that Mirage adds to an authored script stays inside that script's element, so a page never shows a source URL or a source map as text
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'parse5';
import { debugScript, strayDebugComments } from '../lib/source-debug.mjs';
import { profileFixture } from './fixtures/deployment-profiles.mjs';
import { basicForm, rowId, ticketSite } from './support/ticket-forms-site.mjs';

const COMMENT = /sourceURL=|sourceMappingURL=/;
/** The text of a page outside its script elements, attribute values included, and the bodies of its scripts. */
function read(html) {
  const outside = [];
  const scripts = [];
  const visit = (node, script) => {
    if (node.nodeName === '#text') (script ? scripts : outside).push(node.value);
    for (const { name, value } of node.attrs ?? []) outside.push(name, value);
    for (const child of node.childNodes ?? []) visit(child, node.nodeName === 'script');
    if (node.content) visit(node.content, false);
  };
  visit(parse(html), false);
  return { outside: outside.join('\n'), scripts };
}
const annotated = (scripts, code) => scripts.some((body) => body.includes(code) && COMMENT.test(body));
// Ends the element it stands in and opens one of its own.
const CLOSING = '</script>\n<script>\nwindow.x_ready = true;\n</script>';
const list = `adx_entitylistid: ${rowId('f', 1)}\nadx_name: Tickets\nadx_entityname: x_ticket\nadx_pagesize: 10`;
const FORM = { entity: 'x_ticket', mode: 100000000, fields: [{ name: 'x_name', label: 'Name' }] };

for (const [place, liquid, files, schemas] of [
  [
    'list',
    "{% include 'entity_list' key: 'Tickets' %}",
    (script) => ({ 'Tickets.list.yml': list, 'Tickets.list.custom_javascript.js': script }),
  ],
  [
    'basic form',
    "{% entityform name: 'ticketform' %}",
    (script) => ({
      'Ticket.basicform.yml': basicForm('ticketform', 'insert'),
      'Ticket.basicform.custom_javascript.js': script,
    }),
    { ticketform: FORM },
  ],
  [
    'multistep form step',
    "{% webform name: 'wizard' %}",
    (script) => ({
      'wizard.advancedform.yml': 'adx_webformid: wizard\nadx_name: wizard\nadx_startstep: one',
      'one.advancedformstep.yml':
        'adx_webformstepid: one\nadx_name: one\nadx_webform: wizard\nadx_type: 100000001\nadx_mode: 100000000\nadx_targetentitylogicalname: x_ticket',
      'one.advancedformstep.custom_javascript.js': script,
    }),
    { one: FORM },
  ],
  ['page', '', (script) => ({ 'Home.webpage.custom_javascript.js': script })],
])
  test(`custom JavaScript of a ${place} that closes its script element leaves no comment on the page`, async (t) => {
    const show = async (script) => {
      const site = await ticketSite(t, { liquid, files: files(script), schemas });
      return read(await site.page('/'));
    };
    const closing = await show(CLOSING);
    assert.ok(
      closing.scripts.some((body) => body.includes('x_ready')),
      'the script is on the page',
    );
    assert.doesNotMatch(closing.outside, COMMENT);
    const plain = await show('window.x_ready = true;');
    assert.ok(annotated(plain.scripts, 'x_ready'), 'a script that stays in its element keeps its comment');
    assert.doesNotMatch(plain.outside, COMMENT);
  });

test('template output that ends, prints or escapes a script leaves no comment on the page', async (t) => {
  const site = await ticketSite(t, {
    liquid:
      `{% assign close = '</scr' | append: 'ipt><b>after</b>' %}<script>window.x_cut = 1;{{ close }}</script>` +
      `{% capture sample %}<script>window.x_sample = 1;</script>{% endcapture %}<pre>{{ sample | escape }}</pre>` +
      `<textarea>{{ sample }}</textarea><p title='{{ sample }}'></p><script>window.x_kept = 1;</script>`,
  });
  const { outside, scripts } = read(await site.page('/'));
  assert.match(outside, /after/);
  assert.match(outside, /<script>window\.x_sample = 1;<\/script>/, 'the escaped sample is shown as written');
  assert.doesNotMatch(outside, COMMENT);
  assert.ok(annotated(scripts, 'x_kept'), 'the script after them keeps its comment');
});

test('debugScript adds no comment to text that holds or starts its own end tag', async (t) => {
  const { sourceDir } = await profileFixture(t);
  const file = path.join(sourceDir, 'x_helper.js');
  await fs.writeFile(file, 'x');
  for (const tail of ['</script>', '</SCRIPT >', '</script', '</script\n>', '</script/'])
    assert.equal(debugScript(`x = 1;${tail}`, file), `x = 1;${tail}`, tail);
  for (const body of ['x = 1;', String.raw`x = '<\/script>';`, "x = '</scripts>';", "x = '<script>';"])
    assert.match(debugScript(body, file), COMMENT, body);
});

test('only a comment outside a script element is stray', () => {
  const comment = '\n//# sourceURL=file:///x/a.js\n//# sourceMappingURL=data:application/json;base64,e30=\n';
  const find = (html) => strayDebugComments(html).map(({ start, end }) => html.slice(start, end));
  assert.deepEqual(find(`<script>a${comment}</script>`), []);
  assert.deepEqual(find(`<script>a</script>b${comment}</script><script>c${comment}</script>`), [comment]);
  assert.deepEqual(find(`<script>a</script${comment}</script>`), [comment]);
  assert.deepEqual(find(`<textarea><script>a${comment}</script></textarea>`), [comment]);
  assert.deepEqual(find(`<template><script>a${comment}</script></template>`), []);
  assert.deepEqual(find('<p>plain</p>'), []);
});
