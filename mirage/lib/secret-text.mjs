// Credentials in captured text that audit-log.mjs masks: where a quoted value ends, and the secret values of XML and HTML
// text. Every function reads its text once, forwards, so the cost of an untrusted text grows with its length only.
const REDACTED = '[redacted]';
/**
 * A quote as text writes it: plain, escaped in a JSON string (backslashes before it, or before u0022 and u0027), or as a
 * character reference; up to four levels deep. A source for a RegExp with the i flag.
 */
export const QUOTE = String.raw`(?:\\{0,15}["']|\\{1,15}u002[27]|&(?:amp;){0,4}(?:quot|apos|#3[49]|#x2[27]);)`;
const OPENING_QUOTE = new RegExp(QUOTE, 'iy');

const slashesBefore = (text, index, from) => {
  let start = index;
  while (start > from && text[start - 1] === '\\') start--;
  return index - start;
};

// JSON doubles the backslashes of a value at each nesting level, so with n of them before the opening quote the closing
// one has n too, plus 2(n + 1) for each backslash that ends the value; any other number belongs to a quote inside it.
const closesValue = (written, opening) => written >= opening && (written - opening) % (2 * (opening + 1)) === 0;

/**
 * The quoted value that starts at `from`, or null when no quote is there: the value is text.slice(start, close) and `end`
 * is the index after its closing quote; without one both are the end of the text. `json` says that a backslash escapes a
 * quote of the value. Else the value ends at its first quote that is not doubled (OData literals, connection strings), and
 * `escaped` says that a backslash precedes that quote, so it may belong to the value.
 */
export function quotedValue(text, from, { json = false } = {}) {
  OPENING_QUOTE.lastIndex = from;
  const opening = OPENING_QUOTE.exec(text)?.[0];
  if (!opening) return null;
  const start = from + opening.length;
  const mark = opening.replace(/^\\+/, '');
  const slashes = opening.length - mark.length;
  let at = text.indexOf(mark, start);
  while (at >= 0) {
    const end = at + mark.length;
    const written = slashesBefore(text, at, start);
    const doubled = !json && text.startsWith(opening, end);
    const closes = json ? closesValue(written, slashes) : written >= slashes && !doubled;
    if (closes) return { start, close: at - slashes, end, escaped: !json && written > slashes };
    at = text.indexOf(mark, doubled ? end + opening.length : end);
  }
  return { start, close: text.length, end: text.length, escaped: false };
}

// How text writes < and >: as they are, or escaped one or more times because the markup is itself a value. An escaped
// text may keep its > as it is. Each form is read on its own, so an escaped < inside a value never ends that value.
const FORMS = [
  { open: /</g, close: '>' },
  { open: /&lt;/gi, close: '>|&gt;' },
  { open: /&amp;lt;/gi, close: '>|&amp;gt;' },
  { open: /&#(?:60|x3c);/gi, close: '>|&#(?:62|x3e);' },
  { open: /\\u003c/gi, close: String.raw`>|\\u003e` },
].map(({ open, close }) => ({
  open,
  // What can end a tag: its > outside the quotes of an attribute.
  close: new RegExp(`(${QUOTE})|${close}`, 'gi'),
  // A text that starts with a tag or closes one holds markup, not only words in angle brackets.
  markup: new RegExp(String.raw`^\s*${open.source}|${open.source}/|/>`, 'i'),
}));
const TAG_NAME = /(\/?)((?:[\w.-]+:)?([\w.-]+))/y;
const CDATA = '![CDATA[';
const KEY_ATTRIBUTE = new RegExp(String.raw`\b(?:key|name)\s*=\s*(?:(${QUOTE})(.*?)\1|([^\s"'&\\]+))`, 'gis');
const VALUE_ATTRIBUTE = /\bvalue\s*=\s*/gi;
// A FetchXML paging cookie names the last row of a page and is no credential.
const PAGE_ATTRIBUTE = /\bpage\s*=/i;
const BLANK = /^(?:\s|\\+[rnt])*$/;
// What follows a word in angle brackets that is a placeholder of a message ("pass --token <token> to ...").
const AFTER_PLACEHOLDER = /^(?:[\s.,;:)\]'"`|]|$)/;
const MAX_NAME = 200;

// The index of the > that ends a tag, outside the quotes of its attributes, and the index after it; null without one.
function tagEnd(text, from, stop, close) {
  const tag = text.slice(from, stop);
  close.lastIndex = 0;
  for (let match = close.exec(tag); match; match = close.exec(tag)) {
    if (match[1] === undefined) return { at: from + match.index, after: from + match.index + match[0].length };
    const closing = tag.indexOf(match[0], close.lastIndex);
    if (closing >= 0) close.lastIndex = closing + match[0].length;
  }
  return null;
}

/** One pass over the tags of `text` that are written in `form`. */
class MarkupPass {
  constructor(text, form, isSecretName) {
    this.text = text;
    this.form = form;
    this.secretName = (name) => name.length <= MAX_NAME && isSecretName(name.trim());
    this.result = '';
    this.cursor = 0;
    // The element whose content is hidden: { name, depth, start }.
    this.hidden = null;
    // A <key> or <name> element: { name, start } while it is open, { after } once it closed over a secret name. Also
    // { after } inside a tag whose key or name attribute is one.
    this.key = null;
  }

  run() {
    let mark = this.next(0);
    while (mark) {
      let following = this.next(mark.index + mark[0].length);
      const resume = this.read(mark, following?.index ?? this.text.length);
      if (following && resume > following.index) following = this.next(resume);
      mark = following;
    }
    if (this.hidden) this.hide(this.hidden.start, this.text.length);
    return this.result + this.text.slice(this.cursor);
  }

  next(from) {
    this.form.open.lastIndex = from;
    return this.form.open.exec(this.text);
  }

  hide(from, to) {
    if (to <= from) return;
    this.result += this.text.slice(this.cursor, from) + REDACTED;
    this.cursor = to;
  }

  // Reads the tag at mark, which ends before stop, the next tag. Answers the index where the pass goes on.
  read(mark, stop) {
    const from = mark.index + mark[0].length;
    if (this.hidden && this.text.startsWith(CDATA, from)) {
      const end = this.text.indexOf(']]', from);
      return end < 0 ? this.text.length : end;
    }
    TAG_NAME.lastIndex = from;
    const [written, slash, name, local] = TAG_NAME.exec(this.text) ?? [];
    if (!written) return from;
    const end = tagEnd(this.text, from + written.length, stop, this.form.close);
    const tag = {
      index: mark.index,
      attributes: from + written.length,
      stop: end?.at ?? stop,
      after: end?.after ?? null,
      name: name.toLowerCase(),
      local: local.toLowerCase(),
      closing: slash !== '',
      empty: end !== null && this.text[end.at - 1] === '/',
    };
    if (this.hidden) this.readHidden(tag);
    else if (tag.closing) this.readClosing(tag);
    else return this.readOpening(tag);
    return from;
  }

  readHidden({ name, closing, empty, index }) {
    if (name !== this.hidden.name || empty) return;
    this.hidden.depth += closing ? -1 : 1;
    if (this.hidden.depth > 0) return;
    this.hide(this.hidden.start, index);
    this.hidden = null;
  }

  readClosing({ name, index, after }) {
    const key = this.key;
    const named = key?.name === name && this.secretName(this.text.slice(key.start, Math.min(index, key.start + 1000)));
    this.key = named && after !== null ? { after } : null;
  }

  readOpening(tag) {
    const { local, name, index, after, empty } = tag;
    const key = this.key;
    this.key = null;
    const secret = this.secretName(local) && !this.pagingCookie(tag);
    const named = this.namesSecret(tag);
    const resume = secret || named ? this.hideValues(tag) : tag.attributes;
    if (after === null || empty || resume > after) return resume;
    const value = local === 'value' && key?.after !== undefined && BLANK.test(this.text.slice(key.after, index));
    if (value || (secret && !this.placeholder(after))) this.hidden = { name, depth: 1, start: after };
    else if (local === 'key' || local === 'name') this.key = { name, start: after };
    // The <data name="Password"> of a resource file holds a label, every other such tag a setting.
    else if (named && local !== 'data') this.key = { after };
    return resume;
  }

  pagingCookie({ local, attributes, stop }) {
    return local === 'pagingcookie' || (local === 'cookie' && PAGE_ATTRIBUTE.test(this.text.slice(attributes, stop)));
  }

  // Whether a key or name attribute of the tag holds a secret name.
  namesSecret({ attributes, stop }) {
    for (const [, , quoted, bare] of this.text.slice(attributes, stop).matchAll(KEY_ATTRIBUTE))
      if (this.secretName(quoted ?? bare)) return true;
    return false;
  }

  // Hides every value attribute of the tag; a value without its closing quote runs to the end of the text.
  hideValues({ attributes, stop }) {
    let from = attributes;
    for (;;) {
      VALUE_ATTRIBUTE.lastIndex = from;
      const match = VALUE_ATTRIBUTE.exec(this.text.slice(0, stop));
      if (!match) return from;
      const start = match.index + match[0].length;
      const quoted = quotedValue(this.text, start);
      if (quoted) this.hide(quoted.start, quoted.close);
      from = quoted?.end ?? start + /^[^\s>]*/.exec(this.text.slice(start, stop))[0].length;
      if (!quoted) this.hide(start, from);
    }
  }

  // A word in angle brackets in a text without any closed tag is no element.
  placeholder(after) {
    this.markup ??= this.form.markup.test(this.text);
    return !this.markup && AFTER_PLACEHOLDER.test(this.text.slice(after, after + 1));
  }
}

/**
 * Masks the credentials of XML and HTML text and keeps its tags: the content of an element with a secret name, the
 * <value> element after a <key> or <name> element that holds a secret name or in a tag with such a key or name (except the
 * <data> of a resource file), and the value attribute of a tag with a secret name, key or name. `isSecretName` answers for one name. A value that the end of the text cuts is masked to that end.
 */
export function redactMarkup(text, isSecretName) {
  let result = text;
  for (const form of FORMS)
    if (result.search(form.open) >= 0) result = new MarkupPass(result, form, isSecretName).run();
  return result;
}
