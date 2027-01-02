// The text of a page copy, as the portal search indexes it and the search summary reads it.
const LIQUID_DELIMITERS = [
  ['{%', '%}'],
  ['{{', '}}'],
];
// The end of the Liquid tag or output that opens at `at` (after its nearest closing delimiter), or -1. `missing` holds
// the closing delimiters absent from the text after an earlier position, so later openings skip the search.
function liquidEnd(text, at, missing) {
  for (const [open, close] of LIQUID_DELIMITERS) {
    if (!text.startsWith(open, at) || missing.has(close)) continue;
    const end = text.indexOf(close, at + open.length);
    if (end !== -1) return end + close.length;
    missing.add(close);
  }
  return -1;
}
// Each Liquid tag ({% %}) and output ({{ }}) as a space, ended by its nearest closing delimiter; an opening that is never
// closed stays as text. A linear scan: each position is searched at most once per delimiter.
function withoutLiquid(text) {
  const missing = new Set();
  let result = '';
  let emitted = 0;
  let at = text.indexOf('{');
  while (at !== -1) {
    const end = liquidEnd(text, at, missing);
    if (end === -1) {
      at = text.indexOf('{', at + 1);
      continue;
    }
    result += `${text.slice(emitted, at)} `;
    emitted = end;
    at = text.indexOf('{', end);
  }
  return result + text.slice(emitted);
}
// Each markup tag (a < through the next >) as a space; a < with no > after it stays as text.
function withoutTags(text) {
  let result = '';
  let emitted = 0;
  let at = text.indexOf('<');
  while (at !== -1) {
    const end = text.indexOf('>', at + 1);
    if (end === -1) break;
    result += `${text.slice(emitted, at)} `;
    emitted = end + 1;
    at = text.indexOf('<', emitted);
  }
  return result + text.slice(emitted);
}

/** The page copy as text: markup, Liquid tags and outputs removed, whitespace collapsed. */
export const pageText = (html) =>
  withoutTags(withoutLiquid(String(html ?? '')).replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' '))
    .replaceAll('&nbsp;', ' ')
    .replace(/\s+/g, ' ')
    .trim();
