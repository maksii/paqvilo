// How Liquid carries text that came from a `user` or `request` object while Site/EnableDefaultHtmlEncoding is on, as a
// hosted site does (captures of 2026-12-22). FORMS says how each form of such text prints: as the visitor sent it only
// where a capture shows that, and encoded everywhere else.
//
// A `read` is { value, request }: the Liquid value and what it is as request text, or null for all other values. Every
// request object names its `form`, and `user` is true for text of `user`. Its other members say what `value` holds:
// - direct: the sent text, read straight from `request` or `params`. A comparison, a filter argument and an include
//   parameter get it. A filter or an assignment takes its HTML-encoded text, except url_decode and escape.
// - encode: the sent text, or a list or object that holds it. `decoded` marks the result of url_decode, `pieces` a split
//   of it, `root` a value read straight from `user`, `whole` a text whose parts keep its form.
// - original: encoded text of a variable or a piece of a list, with the text it was made from.
// - safe: sent text beside other text, with the same text whose sent part is encoded. `argument` marks what a filter
//   argument or an include parameter made.
// - none of these: encoded text that a filter made (HELD).
import { htmlEncode } from './liquid-dotnet.mjs';

const SENT = 'as sent';
const ONCE = 'encoded once';
const TWICE = 'encoded twice';

// How each form prints: in a page, in the body of a capture, in a fetchxml body. A later recording changes one cell here
// (and the row of the guide, docs/liquid-parity.md). `not recorded` marks the cells without a capture. A row with one cell
// is decided before the text reaches a place. `filtered` and `piece` hold encoded text only: they have no text to print as
// sent.
const FORMS = {
  'request: value': [ONCE, ONCE, ONCE],
  'request: assigned': [ONCE, SENT, ONCE],
  'request: filtered': [ONCE, ONCE, ONCE],
  'request: piece': [TWICE, /* not recorded */ ONCE, ONCE],
  'request: only piece': [ONCE, /* not recorded */ ONCE, ONCE],
  'request: url_decode': [SENT, /* not recorded */ ONCE, ONCE],
  'request: url_decode piece': [SENT, /* not recorded */ ONCE, ONCE],
  'request: append argument': [SENT, /* not recorded */ ONCE, ONCE],
  'request: replace argument': [SENT, /* not recorded */ ONCE, ONCE],
  'request: default argument': [SENT, /* not recorded */ ONCE, ONCE],
  'request: parameter': [SENT, /* not recorded */ ONCE, ONCE],
  'request: captured': [SENT, /* not recorded */ ONCE, ONCE],
  'user: value': [ONCE, /* not recorded */ ONCE, ONCE],

  // Not recorded in any place.
  // An item of a loop over the pieces of a decoded text, or its member first or last.
  'request: url_decode item': [ONCE, ONCE, ONCE],
  'request: url_decode filtered': [ONCE, ONCE, ONCE],
  // Percent-encoded markup that url_decode (or a URL filter) finds in text that is encoded already.
  'request: encoded url_decode': [ONCE],
  // The items of a loop over a text, and include ... with (or for) a text. The first cell also says which text they hold.
  'request: loop': [ONCE, ONCE, ONCE],
  'request: with': [ONCE, ONCE, ONCE],
  // The result of `liquid` or `html_safe_escape`.
  'request: rendered': [ONCE, ONCE, ONCE],
  'request: other argument': [ONCE, ONCE, ONCE],
  'request: argument filtered': [ONCE, ONCE, ONCE],
  'request: captured filtered': [ONCE, ONCE, ONCE],
  // An assigned value as an argument or a parameter: as sent hands on the sent text, which then prints like a direct one.
  'request: assigned argument': [ONCE],
  'request: assigned parameter': [ONCE],
  // Any other text (a loop item, a decoded or mixed text) as an argument or a parameter.
  'request: derived argument': [ONCE, ONCE, ONCE],
  'request: derived parameter': [ONCE, ONCE, ONCE],
  // A list or object: an item of a loop over it, and what a filter makes of it or of an item.
  'request: item': [ONCE, ONCE, ONCE],
  'request: collection filtered': [ONCE, ONCE, ONCE],
  'request: cycle': [ONCE],
  'user: assigned': [ONCE, ONCE, ONCE],
  'user: filtered': [ONCE, ONCE, ONCE],
  'user: url_decode': [ONCE, ONCE, ONCE],
  'user: item': [ONCE, ONCE, ONCE],
  'user: argument': [ONCE, ONCE, ONCE],
  'user: parameter': [ONCE, ONCE, ONCE],
  'user: cycle': [ONCE],
};
const PLACES = ['page', 'capture', 'fetchxml'];

/** The root objects whose values are request text, with what a value read from each is. */
const DIRECT = Object.freeze({ direct: true, form: 'request: value' });
export const REQUEST_ROOTS = new Map([
  ['user', Object.freeze({ encode: true, root: true, user: true, form: 'user: value' })],
  ['request', DIRECT],
  ['params', DIRECT],
]);
const HELD = Object.freeze({ form: 'request: filtered' });

const ESCAPING_FILTERS = new Set(['escape', 'h', 'escape_once', 'xml_escape']);
/** Filters whose result can hold characters that their input had percent-encoded. */
const DECODING_FILTERS = new Set(['url_decode', 'add_query', 'remove_query', 'path', 'path_and_query', 'base', 'host']);
/** Filters that render the text as markup or as Liquid, so the result can hold anything the visitor wrote. */
const RENDERING_FILTERS = new Set(['liquid', 'html_safe_escape']);

const isText = (value) => typeof value === 'string';
const isDirectText = ({ value, request }) => Boolean(request?.direct) && isText(value);
const isMixed = (request) => Boolean(request) && 'safe' in request;
const isSent = (request) => Boolean(request?.direct || request?.encode) || isMixed(request);
const isAssigned = (request) => request?.form === 'request: assigned';
const argumentForm = (filter) => `request: ${filter} argument`;
/** Whether FORMS has a row of its own for a request value as an argument of this filter. */
const hasArgumentForm = (filter) => Object.hasOwn(FORMS, argumentForm(filter));
/** The value a filter or an assignment takes from a read. */
const heldValue = (read) => (isDirectText(read) ? htmlEncode(read.value) : read.value);
const encodeMarkup = (text) => text.replaceAll(/[<>"']/g, (character) => htmlEncode(character));

/** Sent text in a form that is encoded when it is printed. */
const sentAs = (form, { user = false } = {}) => ({ encode: true, user, form });
const itemOf = (request) => sentAs(request.user ? 'user: item' : 'request: item', request);

/** The cell of FORMS for a request object; `place` is a body of PLACES, `cycle`, or nothing for the page. */
function printing(request, place) {
  if (place === 'cycle') return FORMS[request.user ? 'user: cycle' : 'request: cycle'][0];
  return FORMS[request.form][PLACES.indexOf(place ?? 'page')];
}

/** The text of a read with every part the visitor sent encoded; `text` is its plain output form. */
function safeText({ request }, text) {
  if (isMixed(request)) return request.safe;
  return request?.direct || request?.encode ? htmlEncode(text) : text;
}
const safeValue = (read) => (isText(read.value) ? safeText(read, read.value) : read.value);

/** Lists filters made from encoded request text: `whole` is the original of a list that holds only the whole text. */
const requestLists = new WeakMap();
function rememberList(list, read, input) {
  const source = requestLists.get(read.value);
  if (!Array.isArray(list) || !(read.request || source)) return;
  const held = source ? source.held : read.request === HELD;
  let whole = null;
  if (list.length === 1 && !held) whole = list[0] === input ? originalText(read) : (source?.whole ?? null);
  requestLists.set(list, { whole, held });
}
const originalText = ({ value, request }) => (request.direct ? value : request.original);

/** What a text taken from a list of encoded request text is. */
function pieceOf({ whole, held }, member) {
  if (held) return HELD;
  return whole === null
    ? { original: member, form: 'request: piece' }
    : { original: whole, form: 'request: only piece' };
}

/** What a member of sent text is; `indexed` tells a member read by its index. */
function sentMember(request, member, indexed) {
  if (request.whole) return request;
  if (request.pieces && isText(member))
    return indexed
      ? { encode: true, decoded: true, form: 'request: url_decode piece' }
      : sentAs('request: url_decode item');
  return itemOf(request);
}

/** What a member (index, first, last or property) of a value is; `indexed` tells a member read by its index. */
export function memberRequest(request, owner, member, indexed = false) {
  if (request?.direct || request?.root) return request;
  if (request?.encode) return sentMember(request, member, indexed);
  if (!isText(member)) return null;
  if (isMixed(request)) return itemOf(request);
  const list = requestLists.get(owner);
  if (list) return pieceOf(list, member);
  return request ? HELD : null;
}

/** What an item is that a loop takes from a collection. */
export function itemRequest({ value, request }, item) {
  return request?.direct || request?.root ? itemOf(request) : memberRequest(request, value, item);
}

/** The value and request text a variable holds after `assign`. */
export function assignedRead(read) {
  if (isDirectText(read))
    return { value: heldValue(read), request: { original: read.value, form: 'request: assigned' } };
  return read.request?.root ? { value: read.value, request: sentAs('user: assigned', read.request) } : read;
}

/** An assigned value as an argument or a parameter: its encoded text, or the sent text where FORMS says so. */
function handedOn(read, form) {
  const sent = isAssigned(read.request) && FORMS[form][0] === SENT;
  return sent ? { value: read.request.original, request: DIRECT } : read;
}

/** The value and request text an include parameter holds. */
export function parameterRead(given) {
  const read = handedOn(given, 'request: assigned parameter');
  const { value, request } = read;
  if (!request || !isText(value)) return read;
  if (request.direct)
    return { value, request: { safe: htmlEncode(value), argument: true, form: 'request: parameter' } };
  const form = request.user ? 'user: parameter' : 'request: derived parameter';
  if (request.encode) return { value, request: sentAs(form, request) };
  return { value, request: isMixed(request) ? { safe: request.safe, user: request.user, form } : HELD };
}

/** A text that a loop or `include ... with` takes apart: its encoded text, or the sent text where FORMS says so. */
function takenApart(read, form) {
  const assigned = assignedRead(read);
  if (!isAssigned(assigned.request) || FORMS[form][0] !== SENT) return assigned;
  return { value: assigned.request.original, request: { encode: true, whole: true, form } };
}

/** The value a loop takes its items from. */
export const collectionRead = (read) => takenApart(read, 'request: loop');

/** The value `include ... with` (or `for`) hands to the template. */
export function handedRead(read) {
  const { value, request } = takenApart(read, 'request: with');
  return { value, request: request?.original === undefined ? request : HELD };
}

/** The text an output prints at a `place`: the page, the body of a capture or fetchxml, or a cycle tag. */
export function printedText(read, text, place) {
  const { request } = read;
  if (!request) return text;
  const how = printing(request, place);
  if (how === TWICE) return htmlEncode(text);
  return how === SENT ? (request.original ?? text) : safeText(read, text);
}

/** Keeps what a capture printed of request text: `sent` holds the texts it took as they were sent. */
export function noteCaptured(captured, { request }, printed, place = 'capture') {
  if (!captured || !request) return;
  captured.any = true;
  if (printing(request, place) === SENT && htmlEncode(printed) !== printed) captured.sent.add(printed);
}

/** The captured text with the parts of `sent` encoded. */
function encodedParts(text, sent) {
  const parts = [...sent].sort((a, b) => b.length - a.length);
  const pattern = parts.map((part) => part.replaceAll(/[\\^$.*+?()[\]{}|]/g, String.raw`\$&`)).join('|');
  return text.replaceAll(new RegExp(pattern, 'g'), (part) => htmlEncode(part));
}

/** What the text of a capture is. */
export function capturedRequest(text, { any, sent }) {
  if (!sent.size) return any ? { safe: text, form: 'request: filtered' } : null;
  let safe = null;
  return {
    form: 'request: captured',
    // Read only by a filter or another body, so an ordinary capture does not pay for it.
    get safe() {
      if (safe === null) safe = encodedParts(text, sent);
      return safe;
    },
  };
}

/** The form a filter gives to sent text, or to text that holds it. */
function filteredForm(name, request) {
  if (request.user) return name === 'url_decode' ? 'user: url_decode' : 'user: filtered';
  if (request.decoded || request.pieces || request.form.startsWith('request: url_decode'))
    return 'request: url_decode filtered';
  if (request.direct || request.encode) return 'request: collection filtered';
  if (request.argument) return 'request: argument filtered';
  return request.form === 'request: captured' ? 'request: captured filtered' : request.form;
}

/** Text without a character to encode is its own safe text. */
async function mixedText(value, safe, request) {
  return { value, request: { ...request, safe: /[<>"'&]/.test(value) ? await safe() : value } };
}

const isEscaped = (name, value) => ESCAPING_FILTERS.has(name) && isText(value) && !/[<>"]/.test(value);

/** A filter over a value that is encoded when it is printed. */
async function filteredSent(name, { value: input, request }, values, invoke) {
  const value = await invoke(input, values);
  // escape_once can be set to return its input unchanged.
  if (isEscaped(name, value)) return { value, request: HELD };
  const result = { user: request.user, form: filteredForm(name, request) };
  if (name === 'json' && isText(input))
    return { value, request: { ...result, safe: await invoke(htmlEncode(input), values) } };
  return { value, request: { ...result, encode: true, pieces: Boolean(request.decoded) && name === 'split' } };
}

/** A filter over text that holds sent text beside other text. */
async function filteredMixed(name, { value: input, request }, args, invoke) {
  const safeArgs = args.map(safeValue);
  const result = { user: request.user, form: filteredForm(name, request) };
  // Liquid in the text can change variables, so it is rendered once.
  if (name === 'liquid') {
    const value = await invoke(request.safe, safeArgs);
    return { value, request: { ...result, safe: value } };
  }
  const value = await invoke(
    input,
    args.map((arg) => arg.value),
  );
  if (isEscaped(name, value)) return { value, request: HELD };
  if (Array.isArray(value)) {
    const list = await invoke(request.safe, safeArgs);
    requestLists.set(list, { whole: null, held: true });
    return { value: list, request: null };
  }
  if (!isText(value)) return { value, request: null };
  // A chain of append, replace and default over an argument is recorded to stay as it was.
  const kept =
    request.argument && hasArgumentForm(name) && args.every((arg) => !isSent(arg.request) || arg.request.direct);
  return mixedText(value, () => invoke(request.safe, safeArgs), kept ? { argument: true, form: request.form } : result);
}

/** What the text is that a filter made with sent text as an argument. */
function argumentRequest(name, requests) {
  if (requests.some((request) => request.user)) return { user: true, form: 'user: argument' };
  if (!requests.every((request) => request.direct)) return { form: 'request: derived argument' };
  return { argument: true, form: hasArgumentForm(name) ? argumentForm(name) : 'request: other argument' };
}

/** The result of a filter over encoded or other text, with `input` as the filter took it. */
async function filteredHeld(name, read, args, input, value, invoke) {
  const requestText = input != null && Boolean(read.request || requestLists.has(input));
  const sent = args.map((arg) => arg.request).filter(isSent);
  if (!isText(value)) {
    if (input != null) rememberList(value, read, input);
    return { value, request: name === 'concat' && sent.length ? itemOf(sent[0]) : null };
  }
  if (!sent.length) return { value, request: requestText || args.some((arg) => arg.request) ? HELD : null };
  return mixedText(value, () => invoke(input, args.map(safeValue)), argumentRequest(name, sent));
}

/** An error of a filter that quotes request text shows it encoded. */
function encodedError(error, reads) {
  for (const read of reads)
    if (isSent(read.request) && isText(read.value) && read.value && error instanceof Error)
      error.message = error.message.replaceAll(read.value, () => safeValue(read));
  return error;
}

/**
 * One filter over a read; `args` are reads. `invoke(input, values)` runs it on plain values; `known` is false for a name
 * without a filter.
 */
export async function filteredRead(name, read, givenArgs, { invoke, known }) {
  const args = givenArgs.map((arg) => handedOn(arg, 'request: assigned argument'));
  const values = args.map((arg) => arg.value);
  try {
    // `default` and an unknown filter hand on their input unchanged.
    if (name === 'default' || !known) return await filteredUnchanged(name, read, args, values, invoke);
    return await filtered(name, read, args, values, invoke);
  } catch (error) {
    throw encodedError(error, [read, ...args]);
  }
}

/** A filter that can return its input, which then stays what it was, or an argument in place of it. */
async function filteredUnchanged(name, read, args, values, invoke) {
  const { value: input, request } = read;
  const value = await invoke(input, values);
  if (value === input) return request?.decoded ? { value, request: sentAs(filteredForm(name, request)) } : read;
  if (!isText(value)) return { value, request: args[0]?.request ?? null };
  return filteredHeld(name, { value: input, request: null }, args, input, value, invoke);
}

async function filtered(name, read, args, values, invoke) {
  const { value: input } = read;
  const request = input == null ? null : read.request;
  // A list, object, number or date of a request object has no encoded text: what its filters print is encoded instead.
  if (request?.encode || (request?.direct && !isText(input))) return filteredSent(name, read, values, invoke);
  if (DECODING_FILTERS.has(name)) return filteredDecoded(name, read, args, values, invoke);
  if (isMixed(request)) return filteredMixed(name, read, args, invoke);
  if (request?.direct && (name === 'escape' || name === 'h'))
    return { value: await invoke(input, values), request: HELD };
  if (request && RENDERING_FILTERS.has(name))
    return { value: await invoke(input, values), request: sentAs('request: rendered') };
  const held = heldValue(read);
  return filteredHeld(name, { value: input, request }, args, held, await invoke(held, values), invoke);
}

/** A filter that decodes percent-encoded text: what it decodes was not encoded before. */
async function filteredDecoded(name, read, args, values, invoke) {
  if (isDirectText(read) && name === 'url_decode')
    return {
      value: await invoke(read.value, values),
      request: { encode: true, decoded: true, form: 'request: url_decode' },
    };
  const value = await invoke(heldValue(read), values);
  if (!isText(value) || !(read.request || args.some((arg) => arg.request))) return { value, request: null };
  return { value: FORMS['request: encoded url_decode'][0] === SENT ? value : encodeMarkup(value), request: HELD };
}

/** The result of a filter chain: a text that passed through unchanged is taken as its encoded text. */
export function filterResult(read) {
  if (isDirectText(read) || read.request?.original !== undefined) return { value: heldValue(read), request: HELD };
  return read;
}

/** Whether json writes the text without quotes, as recorded for a value read straight from a request object. */
export const isUnquotedJson = ({ request }) => Boolean(request?.direct || request?.root);
