// How a hosted site encodes text of the request and of the visitor (recorded 2026-12-22 and 2026-12-24): it changes the text
// of a template before the template is parsed. While Site/EnableDefaultHtmlEncoding is on, it writes ` | encode ` into the
// text of the page, and of every included template, apart. What stands directly behind the name of an object decides. A
// member is `params.q`, `request.params['q']` or `user.fullname`, with a dot there; `params['q']` is one for step 2 only,
// and `request['params'].q` and `user['fullname']` are none:
//
//   1. The assigns, on each line as it is written. For each of `request`, `params` and `user`, the last assign on the line
//      whose value starts with a member of that object. Without a filter in that assign, after its value. With one, before
//      the first `|` that follows the start of the line's first assign, whatever that `|` belongs to: another assign, an
//      output, a script or plain text. The first assign is the first one without a hyphen after `{%`: what stands before it
//      does not count, and neither does a line without one. A last assign that uses `escape` stays as it is, and so do the
//      earlier ones of its object.
//   2. The outputs that start with a member of one of the objects or with `params[`, before the first filter, also when
//      step 1 has written there. An output that uses `escape` or starts with `{{-` stays as it is.
//   3. A variable that holds a whole object, `assign r = params` without a filter: every output of the template that starts
//      with `r.` counts as in step 2, on the lines above too. The assign has to be the first of its line, and the only one
//      there of that whole object.
//
// Nothing else is encoded: a condition, a filter argument, an include parameter, a loop, `{{ r['q'] }}`,
// `assign a = params['q']` and every earlier assign on the line take the text as the visitor sent it. After that the template
// is ordinary Liquid, so no value needs to remember where it is from. A hyphen before the end of a tag no longer stands there
// when a filter is written behind it, so the white space after that tag stays.
//
// Not recorded, and read here in the plainest way: `assign a = params[k]` and `assign a = request['params'].q` are left
// alone like `assign a = params['q']`; the text that step 1 writes for one object is no `|` for another.
const NAME = String.raw`[\p{L}\p{Mn}\p{Nd}\p{Pc}-]`;
const OBJECT = '(request|params|user)';
const OUTPUT = new RegExp(String.raw`^\{\{\s*(?:${OBJECT}\.|params\[)`, 'iu');
const VARIABLE_OUTPUT = new RegExp(String.raw`^\{\{\s*(${NAME}+)\.`, 'u');
const ESCAPE = /\|\s*escape(?![\p{L}\p{Mn}\p{Nd}\p{Pc}])/u;
const ASSIGN = /^\{%-?\s*assign(?![\p{L}\p{Mn}\p{Nd}\p{Pc}])/u;
const ASSIGNED_MEMBER = new RegExp(String.raw`^\{%-?\s*assign[^=]*=\s*${OBJECT}\.`, 'iu');
const ASSIGNED_WHOLE = new RegExp(String.raw`^\{%-?\s*assign\s+(${NAME}+)\s*=\s*${OBJECT}\s*-?%\}$`, 'iu');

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
  return code.length - 2;
}
const usesEscape = (code) => ESCAPE.test(code.replaceAll(/"[^"]*"|'[^']*'/g, ''));

/** The assigns of a line that the site reads: from the first one without a hyphen after `{%`. */
function assignsOf(codes) {
  const assigns = codes.filter(({ code }) => ASSIGN.test(code));
  const first = assigns.findIndex(({ code }) => code[2] !== '-');
  return first < 0 ? [] : assigns.slice(first);
}

/** Where the site writes a filter for the assigns of a line (step 1). */
function assignPlaces(line, assigns) {
  const last = new Map();
  for (const assign of assigns) {
    const object = ASSIGNED_MEMBER.exec(assign.code)?.[1].toLowerCase();
    if (object) last.set(object, assign);
  }
  return [...last.values()]
    .filter(({ code }) => !usesEscape(code))
    .map(({ code, at }) => {
      const place = at + filtersAt(code);
      return line[place] === '|' ? line.indexOf('|', assigns[0].at) : place;
    });
}

/** The variables of a line that hold a whole object (step 3). */
function wholeObjects(assigns) {
  const found = assigns.map(({ code }) => ASSIGNED_WHOLE.exec(code));
  const [, name, object] = found[0] ?? [];
  const same = found.filter((match) => match?.[2].toLowerCase() === object?.toLowerCase());
  return name && same.length === 1 ? [name] : [];
}

/** Whether the site writes a filter into an output (steps 2 and 3). */
const encodesOutput = (code, variables) =>
  (OUTPUT.test(code) || variables.has(VARIABLE_OUTPUT.exec(code)?.[1])) && !usesEscape(code);

/** What the site writes into the text of a template: { at, text }, in order, one for each place. */
export function encodeInserts(source) {
  const lines = [];
  let start = 0;
  for (const line of source.split('\n')) {
    const codes = codeOn(line);
    lines.push({ line, start, codes, assigns: assignsOf(codes) });
    start += line.length + 1;
  }
  const variables = new Set(lines.flatMap(({ assigns }) => wholeObjects(assigns)));
  const inserts = new Map();
  for (const { line, start: from, codes, assigns } of lines) {
    // A second filter at the same `|` goes before the `|` of the first; that of an output goes before the space too.
    for (const [at, { length }] of Map.groupBy(assignPlaces(line, assigns), (place) => place))
      inserts.set(from + at, ' '.repeat(length) + '| encode '.repeat(length));
    for (const { code, at } of codes) {
      if (!encodesOutput(code, variables)) continue;
      const place = from + at + filtersAt(code);
      inserts.set(place, ` | encode ${inserts.get(place) ?? ''}`);
    }
  }
  return [...inserts].map(([at, text]) => ({ at, text })).toSorted((a, b) => a.at - b.at);
}

/** A part with the `inserts` in it. Plain text is cut there, so that its pieces keep their place in the source; the place of
 * a written text is the `|` after it. */
function writtenPart(part, inserts) {
  const pieces = [];
  let from = 0;
  for (const { at, text } of inserts) {
    pieces.push(
      { token: part.token.slice(from, at), from: part.from + from, to: part.from + at },
      { token: text, from: part.from + at, to: part.from + at + 1 },
    );
    from = at;
  }
  pieces.push({ token: part.token.slice(from), from: part.from + from, to: part.to });
  return part.code
    ? [{ ...part, token: pieces.map(({ token }) => token).join('') }]
    : pieces.filter(({ token }) => token !== '');
}

/**
 * The parts of a template with the `inserts` written into them. A part is { token, from, to, code }: its text, its range, and
 * whether it is a tag or an output.
 */
export function writeEncodes(parts, inserts) {
  let next = 0;
  return parts.flatMap((part) => {
    const here = [];
    for (; inserts[next]?.at < part.to; next++) here.push({ ...inserts[next], at: inserts[next].at - part.from });
    return here.length ? writtenPart(part, here) : [part];
  });
}
