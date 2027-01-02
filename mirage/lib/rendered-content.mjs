// Whether the markup a page rendered gives a visitor anything: read by the render sweep's `empty` class.

/** Elements that show, load or run something without any text of their own. */
const SHOWS = new Set(
  'audio button canvas embed hr iframe img input math meter object picture progress script select svg textarea video'.split(
    ' ',
  ),
);
// A style sheet or the document's title, and their end tags as a browser reads them.
const SILENT_START = /<(style|title)(?=[\t\n\f\r />])/iy;
const SILENT_END = { style: /<\/style[\t\n\f\r />]/gi, title: /<\/title[\t\n\f\r />]/gi };
const TAG_START = /<\/?([a-z][\w:-]*)/iy;
const TAG_MARK = /["'>]/g;
const TEXT = /[^<]+/y;

const matchAt = (pattern, text, index) => {
  pattern.lastIndex = index;
  return pattern.exec(text);
};

/** The place after the first `mark` from `from` on, or `otherwise` when there is none. */
const after = (text, mark, from, otherwise) => {
  const at = text.indexOf(mark, from);
  return at < 0 ? otherwise : at + mark.length;
};

/** The end of the comment, doctype, style sheet or title at `index`, or -1 when none starts there or a doctype does not end. */
function silentEnd(html, index) {
  if (html.startsWith('<!--', index)) return after(html, '-->', index + 4, html.length);
  if (html.startsWith('<!', index)) return after(html, '>', index + 2, -1);
  const start = matchAt(SILENT_START, html, index);
  if (!start) return -1;
  const end = matchAt(SILENT_END[start[1].toLowerCase()], html, SILENT_START.lastIndex);
  // The match can hold the bracket already.
  return end ? after(html, '>', end.index + end[0].length - 1, html.length) : html.length;
}

/** The place after the bracket that ends a tag, or -1 when none does. A bracket in a quoted value does not end it. */
function tagEnd(html, from) {
  for (let mark = matchAt(TAG_MARK, html, from); mark; mark = matchAt(TAG_MARK, html, from)) {
    if (mark[0] === '>') return mark.index + 1;
    from = after(html, mark[0], mark.index + 1, -1);
    if (from < 0) return -1;
  }
  return -1;
}

/** The tag at `index` as `{ name, part }`, or null when none starts there or it does not end. */
function tagAt(html, index) {
  const start = matchAt(TAG_START, html, index);
  // The end is searched after the whole name only: a "<" before a long word is read once.
  const end = start ? tagEnd(html, TAG_START.lastIndex) : -1;
  return end < 0 ? null : { name: start[1].toLowerCase(), part: html.slice(index, end) };
}
const showsElement = ({ name, part }) =>
  !(name === 'input' && /\stype\s*=\s*["']?hidden\b/i.test(part)) && (SHOWS.has(name) || name.includes('-'));

/**
 * False when the markup holds only containers without text: comments, style sheets, white space (`&nbsp;` too) and hidden
 * inputs show nothing. A custom element counts as content, because its script draws it. Stops at the first content.
 */
export function showsContent(html) {
  const markup = String(html ?? '');
  for (let index = 0; index < markup.length;) {
    const silent = silentEnd(markup, index);
    const tag = silent < 0 ? tagAt(markup, index) : null;
    if (tag && showsElement(tag)) return true;
    if (silent >= 0) index = silent;
    else if (tag) index += tag.part.length;
    else {
      const text = matchAt(TEXT, markup, index);
      // A "<" that starts nothing is text as well.
      if (!text || text[0].replace(/&(?:nbsp|#160|#xa0);/gi, '').trim()) return true;
      index = TEXT.lastIndex;
    }
  }
  return false;
}
