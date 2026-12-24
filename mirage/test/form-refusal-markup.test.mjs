// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two passes each with Bootstrap 3 and with Bootstrap 5, an insert and an edit form, signed-in contact: the answer to a refused post has the same message panel and the same validation summary in both versions; only the class and the dismiss attribute of the panel's close button differ.
// The table, the texts and the plug-in rule are invented. Site/EnableCustomPluginError is on, so that the panel shows the rule's own text.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from 'parse5';
import { nativeFormControlIds } from '../lib/native-postback.mjs';
import { REFUSAL, refusedFormSite } from './support/refused-form-site.mjs';

const DANGEROUS =
  'Request validation has detected potentially dangerous input value(s) such as HTML, or script. Please review the input value(s) and try again.';
const HEADER = 'The form could not be submitted for the following reasons:';
const CLOSE = {
  3: { class: 'close', 'data-dismiss': 'alert' },
  5: { class: 'btn-close', 'data-bs-dismiss': 'alert' },
};

const attributes = (node, names) =>
  Object.fromEntries(node.attrs.filter(({ name }) => names.includes(name)).map(({ name, value }) => [name, value]));
const attribute = (node, name) => attributes(node, [name])[name];
const elements = (node) => (node.childNodes ?? []).filter((child) => child.tagName);
const descendants = (node) => elements(node).flatMap((child) => [child, ...descendants(child)]);
const text = (node) => node.value ?? (node.childNodes ?? []).map(text).join('');

/** The panel as it was recorded: its attributes, its close button, and the path from the label to the text. */
function panelOf(all) {
  const panel = all.find((node) => attribute(node, 'id') === 'MessagePanel');
  if (!panel) return null;
  const [close, label] = elements(panel);
  const [paragraph] = elements(label ?? { childNodes: [] });
  return {
    ...attributes(panel, ['class', 'role']),
    close: { tag: close?.tagName, ...attributes(close, ['id', 'class', 'data-dismiss', 'data-bs-dismiss']) },
    label: label && attribute(label, 'id'),
    paragraph: paragraph && { tag: paragraph.tagName, ...attributes(paragraph, ['class']) },
    icon: paragraph && elements(paragraph).map((node) => [node.tagName, attribute(node, 'class')]),
    text: text(panel).trim(),
  };
}

/** The validation summary as it was recorded. */
function summaryOf(all) {
  const summary = all.find((node) => attribute(node, 'id')?.startsWith('ValidationSummary'));
  const [header, list] = elements(summary);
  return {
    ...attributes(summary, ['class', 'role', 'style', 'tabindex', 'aria-live', 'aria-atomic']),
    ...(header && {
      header: { tag: header.tagName, ...attributes(header, ['class', 'role']), text: text(header).trim() },
      icon: elements(header).map((node) => node.tagName),
    }),
    ...(list && {
      list: { tag: list.tagName, ...attributes(list, ['role']) },
      items: elements(list).map((item) => ({
        ...attributes(item, ['role']),
        links: elements(item).map((link) => [link.tagName, attribute(link, 'href')]),
        text: text(item),
      })),
    }),
  };
}

const SUMMARY_CLASS = 'validation-summary alert alert-error alert-danger alert-block';
const EMPTY_SUMMARY = { class: SUMMARY_CLASS, role: 'alert', style: 'display:none;' };
const panel = (version, className, message) => ({
  class: className,
  role: 'alert',
  close: { tag: 'input', id: 'btnCloseMessage', ...CLOSE[version] },
  label: 'MessageLabel',
  paragraph: { tag: 'p', class: 'text-danger' },
  icon: [['span', 'fa fa-exclamation-triangle']],
  text: message,
});

for (const bootstrap of [3, 5])
  for (const edit of [false, true])
    test(`Bootstrap ${bootstrap}, ${edit ? 'edit' : 'insert'} form: the markup of three refused posts`, async (t) => {
      const { app, route, button, titles } = await refusedFormSite(t, { bootstrap, edit });
      const controls = nativeFormControlIds('entityform', 'item');
      const post = async (title) => {
        const response = await fetch(app.url + route, {
          method: 'POST',
          redirect: 'manual',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams([
            ['__EVENTTARGET', controls.buttons + button],
            ['__EVENTARGUMENT', ''],
            ['__RequestVerificationToken', app.csrf],
            [`${controls.names}title`, title],
          ]),
        });
        assert.equal(response.status, 200);
        const all = descendants(parse(await response.text()));
        return { panel: panelOf(all), summary: summaryOf(all) };
      };
      assert.deepEqual(await post('ab'), {
        panel: panel(bootstrap, 'message alert alert-danger', REFUSAL),
        summary: EMPTY_SUMMARY,
      });
      assert.deepEqual(await post('<script>x()</script>'), {
        panel: panel(bootstrap, 'message alert error alert alert-danger', DANGEROUS),
        summary: EMPTY_SUMMARY,
      });
      assert.deepEqual(await post(''), {
        panel: null,
        summary: {
          class: SUMMARY_CLASS,
          role: 'alert',
          header: { tag: 'h2', class: 'validation-header', text: HEADER },
          icon: ['span'],
          list: { tag: 'ul' },
          items: [{ links: [['a', '#title_label']], text: 'Title is a required field. ' }],
        },
      });
      assert.deepEqual(titles(), ['Stored title']);
    });
