// How Liquid carries text that came from a `user` or `request` object while Site/EnableDefaultHtmlEncoding is on, as a
// hosted site does (captures of 2026-12-22). One rule explains the captures:
//
//   An output encodes such text once, before its first filter. Everything else takes it as the visitor sent it: an
//   argument, an include parameter, a loop over a list of `user`, and the filters of an assignment. What a filter, an
//   argument or a parameter makes of it is ordinary text, which prints as it is.
//
// Only a value assigned without a filter, and the pieces of a list split from one, keep a form of their own. USES lists
// what each use takes from each form; a later capture changes one cell there and a line of docs/liquid-parity.md.
//
// A `read` is { value, request }: the Liquid value and its form as request text, or null for ordinary values.
// `request.sent` is the text as the visitor sent it, where `value` holds the encoded text.
import { htmlEncode } from './liquid-dotnet.mjs';

const SENT = 'as sent';
const ENCODED = 'encoded';

// `not recorded` marks the cells without a capture. They take the encoded text.
const USES = {
  // A value read straight from `user`, `request` or `params`.
  direct: {
    page: ENCODED,
    capture: ENCODED,
    fetchxml: ENCODED,
    cycle: SENT,
    argument: SENT,
    parameter: SENT,
    with: SENT,
    url_decode: ENCODED,
    comparison: SENT,
    loop: /* not recorded */ ENCODED,
  },
  // {% assign a = params.q %}: filters read the encoded text, except url_decode.
  assigned: {
    page: ENCODED,
    capture: SENT,
    fetchxml: ENCODED,
    cycle: SENT,
    argument: ENCODED,
    parameter: SENT,
    with: /* not recorded */ ENCODED,
    url_decode: SENT,
    comparison: ENCODED,
    loop: ENCODED,
  },
  // {% assign n = user.name %}: filters read the text as it is stored.
  'assigned user': {
    page: SENT,
    capture: SENT,
    fetchxml: /* not recorded */ ENCODED,
    cycle: SENT,
    argument: /* not recorded */ ENCODED,
    parameter: SENT,
    with: /* not recorded */ ENCODED,
    url_decode: SENT,
    comparison: ENCODED,
    loop: /* not recorded */ ENCODED,
  },
  // A member of a list split from an assigned value. The list holds encoded text, and only the page encodes it again.
  piece: {
    page: ENCODED,
    capture: /* not recorded */ SENT,
    fetchxml: SENT,
    cycle: /* not recorded */ SENT,
    argument: SENT,
    parameter: /* not recorded */ SENT,
    with: /* not recorded */ SENT,
    url_decode: SENT,
    comparison: SENT,
    loop: /* not recorded */ SENT,
  },
};

const DIRECT = Object.freeze({ form: 'direct' });
const DIRECT_USER = Object.freeze({ form: 'direct', user: true });
const PIECE = Object.freeze({ form: 'piece' });
const ASSIGNED_USER = Object.freeze({ form: 'assigned user' });

/** The root objects whose values are request text, with what a value read from each is. */
export const REQUEST_ROOTS = new Map([
  ['user', DIRECT_USER],
  ['request', DIRECT],
  ['params', DIRECT],
]);

/** An output with one of these filters is not encoded before them. */
const ESCAPING_FILTERS = new Set(['escape', 'h']);
/**
 * Filters without a capture that can turn encoded text into markup: they decode percent-encoded characters or render the
 * text. Their result is printed without markup characters.
 */
const MARKUP_FILTERS = new Set([
  'add_query',
  'remove_query',
  'path',
  'path_and_query',
  'base',
  'host',
  'liquid',
  'html_safe_escape',
]);

const isText = (value) => typeof value === 'string';
const encodeMarkup = (text) => text.replaceAll(/[<>"']/g, (character) => htmlEncode(character));

/** The text one use of USES takes from a read. */
function textFor({ value, request }, use) {
  if (!request || !isText(value)) return value;
  const sent = request.sent ?? value;
  return USES[request.form][use] === SENT ? sent : htmlEncode(sent);
}

/** Lists that filters made from an assigned value: `whole` is its form where the list holds only the whole text. */
const requestLists = new WeakMap();

/** What a member (index, first, last or property) of a value is. */
export function memberRequest(request, owner, member) {
  if (request?.form === 'direct') return request;
  const list = isText(member) ? requestLists.get(owner) : null;
  return list ? (list.whole ?? PIECE) : null;
}

/** What an item is that a loop takes from a collection: an item of a list of `user` is ordinary text. */
export const itemRequest = ({ value, request }, item) =>
  request?.form === 'direct' ? null : memberRequest(request, value, item);

/** The value and form a variable holds after `assign`. An assigned list or object still is the one it was read from. */
export function assignedRead(read) {
  const { value, request } = read;
  if (request?.form !== 'direct' || !isText(value)) return read;
  return request.user
    ? { value, request: ASSIGNED_USER }
    : { value: htmlEncode(value), request: { form: 'assigned', sent: value } };
}

const ordinary = (read, use) => (isText(read.value) ? { value: textFor(read, use), request: null } : read);

/** The value an include parameter holds. */
export const parameterRead = (read) => ordinary(read, 'parameter');
/** The value a loop takes its items from: the characters of a text are ordinary text. */
export const collectionRead = (read) => ordinary(read, 'loop');
/** The value `include ... with` (or `for`) hands to the template, once for each character of a text. */
export const handedRead = (read) => ordinary(read, 'with');
/** The value a condition compares. */
export const comparedValue = (read) => textFor(read, 'comparison');

/** The text an output prints at a `place`: the page, the body of a capture or fetchxml, or a cycle tag. */
export function printedText(read, text, place = 'page') {
  const { value, request } = read;
  return request ? textFor({ value: isText(value) ? value : text, request }, place) : text;
}

/** One chain of filters over a read, in an output or (`assigning`) in an assignment. */
export class RequestFilters {
  #form;
  #assigning;
  #escapes;
  /** Whether no filter has changed the text yet. */
  #untouched = true;
  #guarded;

  constructor(read, names, assigning) {
    this.read = read;
    this.value = read.value;
    this.#form = read.request?.form ?? null;
    this.#assigning = assigning;
    this.#escapes = names.some((name) => ESCAPING_FILTERS.has(name));
    const printed = this.#form === 'direct' && !assigning;
    if (printed && isText(read.value) && !this.#escapes) this.value = htmlEncode(read.value);
    this.#guarded = isText(read.value) && (printed || this.#form === 'assigned');
  }

  /** Whether json writes the text without quotes, as recorded for a value read straight from a request object. */
  get unquotedJson() {
    return this.#untouched && this.#form === 'direct';
  }

  #input(name) {
    if (!this.#untouched) return this.value;
    if (name === 'url_decode' && this.#form === 'assigned') return textFor(this.read, name);
    // Recorded: json writes a stored text as it is, but encoded when it holds a less-than sign.
    if (name === 'json' && this.#form === 'assigned user' && isText(this.value) && this.value.includes('<'))
      return htmlEncode(this.value);
    return this.value;
  }

  /**
   * Runs one filter; `args` are reads and `invoke(input, values)` runs it on plain values. `known` is false for a name
   * without a filter, which hands on its input.
   */
  async apply(name, args, { invoke, known }) {
    const input = this.#input(name);
    const values = args.map((arg) => textFor(arg, 'argument'));
    let value;
    try {
      value = await invoke(input, values);
    } catch (error) {
      throw encodedError(error, [
        { ...this.read, taken: input },
        ...args.map((arg, i) => ({ ...arg, taken: values[i] })),
      ]);
    }
    if (this.#guarded && MARKUP_FILTERS.has(name) && isText(value)) value = encodeMarkup(value);
    if (Array.isArray(value)) this.#rememberList(value, input);
    if (value !== input || (known && name !== 'default')) this.#untouched = false;
    this.value = value;
  }

  #rememberList(list, input) {
    const source = requestLists.get(input);
    if (!source && this.#form !== 'assigned') return;
    let whole = null;
    if (list.length === 1)
      whole = this.#untouched && list[0] === this.read.value ? this.read.request : (source?.whole ?? null);
    requestLists.set(list, { whole });
  }

  /** What the chain made: ordinary text, except that an output still encodes what it made of a list or an object. */
  result() {
    const { value, request } = this.read;
    const encoded = this.#form === 'direct' && !this.#assigning && !this.#escapes && value != null && !isText(value);
    return { value: this.value, request: encoded ? request : null };
  }
}

/** An error of a filter that quotes text as it was sent shows it encoded. */
function encodedError(error, reads) {
  if (error instanceof Error)
    for (const { value, request, taken } of reads)
      if (request?.form === 'direct' && isText(value) && value && taken === value)
        error.message = error.message.replaceAll(value, () => htmlEncode(value));
  return error;
}
