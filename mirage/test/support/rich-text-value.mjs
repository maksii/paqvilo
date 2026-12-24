/** The element the rich text editor writes around a value the author changed, with `html` in it as it is. */
export const wrappedRichText = (html) =>
  `<div class="ck-content" data-wrapper="true" dir="ltr" style="--ck-image-style-spacing: 1.5em; --ck-inline-image-style-spacing: calc(var(--ck-image-style-spacing) / 2); font-family: Segoe UI; font-size: 11pt;">${html}</div>`;

/** The value of changed text whose paragraphs and bulleted lists have no style of their own; no text has no wrapper. */
export const authoredRichText = (html) =>
  html &&
  wrappedRichText(
    html
      .replaceAll(/<p\b([^>]*)>/g, '<p$1 style="margin: 0;">')
      .replaceAll('<ul>', '<ul style="list-style-position: inside;">'),
  );

/** `html` without the random ids of its list items. */
export const withoutItemIds = (html) => html.replaceAll(/ data-list-item-id=\\?"e[0-9a-f]{32}\\?"/g, '');
