// Layout pieces shared by Prism's pages.
import { h } from '../tools/dom.mjs';

/** A page heading: title, one sentence and the page's own actions. */
export const pageHeading = (title, text, ...actions) =>
  h(
    'header',
    { class: 'prism-page-heading' },
    h('div', {}, h('h1', { text: title }), text ? h('p', { text }) : null),
    actions.length ? h('div', { class: 'prism-page-actions' }, ...actions) : null,
  );

/** A titled section with an optional line under the title and actions on the right. */
export const section = (title, { text, actions = [], label } = {}, ...children) =>
  h(
    'section',
    { class: 'prism-section', 'aria-label': label ?? title },
    h(
      'div',
      { class: 'prism-section-head' },
      h('div', {}, h('h2', { text: title }), text ? h('p', { class: 'prism-muted', text }) : null),
      actions.length ? h('div', { class: 'prism-section-actions' }, ...actions) : null,
    ),
    ...children,
  );

/** The last folder name of a path, for short labels. */
export const folderName = (value) =>
  String(value ?? '')
    .split(/[\\/]/)
    .findLast(Boolean) ?? String(value ?? '');
