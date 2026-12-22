// How a hosted site encodes text of the request and of the visitor (recorded 2026-12-22): it changes the text of a
// template before the template is parsed. While Site/EnableDefaultHtmlEncoding is on, it writes ` | encode ` into each
// line of the page, and of every included template, apart:
//
//   1. into every output that starts with `request`, `params` or `user`, before the first filter. An output that uses
//      `escape` stays as it is;
//   2. for each of the three objects, for the last assign on the line whose value starts with that object. Without a
//      filter in that assign, after its value. With one, before the first `|` that follows the start of the line's first
//      assign, whatever that `|` belongs to: another assign, an output, a script or plain text.
//
// Nothing else is encoded: a condition, a filter argument, an include parameter, a loop and every earlier assign on the
// line take the text as the visitor sent it. After that the template is ordinary Liquid, so no value needs to remember
// where it is from.
//
// Not recorded, and read here in the plainest way: a `|` that step 1 wrote counts as a `|` of the line; an assign with
// `escape` is no exception; `{%-` is `{%`; `raw`, `comment` and `literal` are text like any other;
// `user | has_role: 'x'` is no assign of `user` text, while the whole `params` is one, as `request.params` is; an output
// of any whole object is encoded.
const OUTPUT = /^\{\{-?\s*(?:request|params|user)(?![\p{L}\p{Mn}\p{Nd}\p{Pc}-])/iu;
const ESCAPE = /\|\s*escape(?![\p{L}\p{Mn}\p{Nd}\p{Pc}])/u;
const ASSIGN = /^\{%-?\s*assign(?![\p{L}\p{Mn}\p{Nd}\p{Pc}])/u;
const ASSIGNED_OBJECT = /^\{%-?\s*assign[^=]*=\s*(request(?=[.[])|user(?=[.[])|params(?![\p{L}\p{Mn}\p{Nd}\p{Pc}-]))/iu;

/** The outputs and tags that start and end on a line, as { code, at }. */
function codeOn(line) {
  const found = [];
  const last = { '{{': line.lastIndexOf('}}'), '{%': line.lastIndexOf('%}') };
  const opening = /\{\{|\{%/g;
  for (let match = opening.exec(line); match; match = opening.exec(line)) {
    const { 0: open, index: at } = match;
    if (last[open] < opening.lastIndex) continue;
    opening.lastIndex = line.indexOf(open === '{{' ? '}}' : '%}', opening.lastIndex) + 2;
    found.push({ code: line.slice(at, opening.lastIndex), at });
  }
  return found;
}

/** Where the filters of an output or an assign start: at its first `|` outside a quoted text, or where it closes. */
function filtersAt(code) {
  for (const { 0: found, index } of code.matchAll(/"[^"]*"|'[^']*'|\|/g)) if (found === '|') return index;
  return code.length - (code.at(-3) === '-' ? 3 : 2);
}
const usesEscape = (code) => ESCAPE.test(code.replaceAll(/"[^"]*"|'[^']*'/g, ''));

/** Where the site writes ` | encode ` on one line. */
function linePlaces(line) {
  const outputs = [];
  const lastAssigns = new Map();
  let firstAssign = -1;
  for (const { code, at } of codeOn(line)) {
    if (OUTPUT.test(code) && !usesEscape(code)) outputs.push(at + filtersAt(code));
    if (!ASSIGN.test(code)) continue;
    if (firstAssign < 0) firstAssign = at;
    const object = ASSIGNED_OBJECT.exec(code)?.[1].toLowerCase();
    if (object) lastAssigns.set(object, at + filtersAt(code));
  }
  const firstPipe = () =>
    Math.min(line.indexOf('|', firstAssign), outputs.find((place) => place > firstAssign) ?? Infinity);
  const assigns = [...lastAssigns.values()].map((place) => (line[place] === '|' ? firstPipe() : place));
  return [...outputs, ...assigns].toSorted((a, b) => a - b);
}

/** The places in the text of a template before which the site writes ` | encode `, in order. */
export function encodePlaces(source) {
  const places = [];
  let start = 0;
  for (const line of source.split('\n')) {
    for (const place of linePlaces(line)) places.push(start + place);
    start += line.length + 1;
  }
  return places;
}

/**
 * A part with ` | encode ` at its places. Plain text is cut there, so that its pieces keep their place in the source; the
 * place of the written text is the `|` after it. A second one at the same `|` goes before the `|` of the first.
 */
function writtenPart(part, places) {
  const pieces = [];
  let from = 0;
  for (const [at, { length }] of Map.groupBy(places, (place) => place)) {
    pieces.push({ token: part.token.slice(from, at), from: part.from + from, to: part.from + at });
    const token = ' '.repeat(length) + '| encode '.repeat(length);
    pieces.push({ token, from: part.from + at, to: part.from + at + 1 });
    from = at;
  }
  pieces.push({ token: part.token.slice(from), from: part.from + from, to: part.to });
  return part.code
    ? [{ ...part, token: pieces.map(({ token }) => token).join('') }]
    : pieces.filter(({ token }) => token !== '');
}

/**
 * The parts of a template with ` | encode ` before each of the `places`. A part is { token, from, to, code }: its text, its
 * range, and whether it is a tag or an output.
 */
export function writeEncodes(parts, places) {
  let next = 0;
  return parts.flatMap((part) => {
    const here = [];
    // Counted from the end, because a tag comes without the `-` of its `{%-`.
    while (places[next] < part.to) here.push(part.token.length - part.to + places[next++]);
    return here.length ? writtenPart(part, here) : [part];
  });
}
