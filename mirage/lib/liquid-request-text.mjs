// How Liquid carries text that came from a `user` or `request` object while Site/EnableDefaultHtmlEncoding is on, as a
// hosted site does (captures of 2026-12-22). One rule explains the captures:
//
//   An output encodes such text once, before its first filter. Everything else takes it as the visitor sent it: an
//   argument, an include parameter, a loop over a list of `user`, and the filters of an assignment. What a filter, an
//   argument or a parameter makes of it (`derived`) prints as it is on a page.
//
// A derived text keeps its encoded twin, `safe`. A fetchxml body prints that one where no capture shows the text, because as
// sent it lets a visitor rewrite the query. Recorded as sent there (`asSent`) is what an argument, an assignment with a
// filter and an include parameter make of a text of `params`.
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
    fetchxml: /* see queryText */ ENCODED,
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

const DIRECT = Object.freeze({ form: 'direct', address: true });
const DIRECT_OBJECT = Object.freeze({ form: 'direct' });
// `decodes`: url_decode in an output prints percent-encoded markup of it.
const DIRECT_PARAMS = Object.freeze({ form: 'direct', params: true, decodes: true });
const DIRECT_USER = Object.freeze({ form: 'direct', user: true, decodes: true });
const DIRECT_USER_MEMBER = Object.freeze({ form: 'direct', user: true });
const PIECE = Object.freeze({ form: 'piece' });
const ASSIGNED_USER = Object.freeze({ form: 'assigned user' });

/** The root objects whose values are request text, with what a value read from each is. */
export const REQUEST_ROOTS = new Map([
  ['user', DIRECT_USER],
  ['request', DIRECT],
  ['params', DIRECT_PARAMS],
]);

/** An output with one of these filters is not encoded before them. */
const ESCAPING_FILTERS = new Set(['escape', 'h']);
/** Filters whose text holds no markup. */
const ESCAPING_RESULTS = new Set([...ESCAPING_FILTERS, 'xml_escape', 'escape_once']);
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

/** Filters whose result can hold characters that their encoded input did not show. */
const DECODING_FILTERS = new Set([...MARKUP_FILTERS, 'url_decode']);

const isText = (value) => typeof value === 'string';
const derived = (safe, asSent = false) => ({ form: 'derived', safe, asSent });
const encodeMarkup = (text) => text.replaceAll(/[<>"']/g, (character) => htmlEncode(character));
const encodeQuotes = (text) => text.replaceAll(/["']/g, (character) => htmlEncode(character));
const encodeTags = (text) => text.replaceAll(/[<>"]/g, (character) => htmlEncode(character));

/**
 * A text of `request` itself outside an output. request.url shows a quote and markup decoded. A filter argument takes the
 * quote and the greater-than sign so (recorded); everything else stays percent-encoded, as in the address.
 */
const addressText = (text, use) => text.replaceAll(use === 'argument' ? /</g : /[<>"]/g, encodeURIComponent);

/**
 * An assigned `user` text in a fetchxml body: recorded as stored with an ampersand, which breaks the query, and encoded
 * with a quote. A text with both was not recorded and is encoded, because its quote could rewrite the query.
 */
const queryText = (text) => (/[<>"']/.test(text) ? htmlEncode(text) : text);

/** The text one use of USES takes from a read. */
function textFor({ value, request }, use) {
  if (!request || request.form === 'derived' || !isText(value)) return value;
  const text = request.sent ?? value;
  if (request.form === 'assigned user' && use === 'fetchxml') return queryText(text);
  const sent =
    request.address && use !== 'comparison' && USES[request.form][use] === SENT ? addressText(text, use) : text;
  return USES[request.form][use] === SENT ? sent : htmlEncode(sent);
}

/** The encoded text of a read. */
function safeText({ value, request }) {
  if (request?.form === 'derived') return request.safe;
  return request?.form === 'direct' || request?.form === 'assigned user' ? htmlEncode(value) : value;
}

/** Whether a read is a text of `params`, or what a recorded use made of one: a fetchxml body takes its results as sent. */
const isParameterText = ({ value, request }) => isText(value) && Boolean(request?.params || request?.asSent);

/** Lists that filters made from an assigned value: `whole` is its form where the list holds only the whole text. */
const requestLists = new WeakMap();
/** Other lists that filters made from request text, with whether their texts are encoded already. */
const derivedLists = new WeakMap();
const isRequestList = (value) => requestLists.has(value) || derivedLists.has(value);
const isRequestRead = ({ value, request }) => Boolean(request) || isRequestList(value);

const memberText = (member, encoded) => (encoded || !isText(member) ? member : htmlEncode(member));
/** The value of a read, or of a list, with every text encoded. */
function safeValue(read) {
  const { value, request } = read;
  if (isText(value)) return safeText(read);
  if (!Array.isArray(value) || !(derivedLists.has(value) || request?.form === 'direct')) return value;
  const encoded = derivedLists.get(value)?.encoded ?? false;
  return value.map((member) => memberText(member, encoded));
}

/** How a value a filter takes relates to its encoded form: `both` for one without a character to encode. */
function textKind(value, safe) {
  if (Array.isArray(value)) return derivedLists.get(value)?.encoded === false ? 'mixed' : 'same';
  if (!isText(value)) return 'both';
  const encoded = htmlEncode(value);
  if (safe === value) return encoded === value ? 'both' : 'same';
  return safe === encoded ? 'plain' : 'mixed';
}

/** What a member of a list or object of request text is: an object still is one of the request. */
function derivedMember(member, encoded) {
  if (isText(member)) return derived(memberText(member, encoded));
  return member !== null && typeof member === 'object' ? DIRECT : null;
}

/** What a member (index, first, last or property) of a value is. */
export function memberRequest(request, owner, member, name = null) {
  if (request?.address && String(name).toLowerCase() === 'params') return DIRECT_PARAMS;
  if (request?.form === 'direct') return request.user && Array.isArray(owner) ? DIRECT_USER_MEMBER : request;
  const list = isText(member) ? requestLists.get(owner) : null;
  if (list) return list.whole ?? PIECE;
  return derivedLists.has(owner) ? derivedMember(member, derivedLists.get(owner).encoded) : null;
}

/** What an item is that a loop takes from a collection: a text of a list of `user` prints as it is stored. */
export function itemRequest({ value, request }, item) {
  if (request?.form === 'direct') return derivedMember(item, false);
  if (request?.form === 'derived') return derivedMember(item, request.safe === value);
  return memberRequest(request, value, item);
}

/** The value and form a variable holds after `assign`. An assigned list or object still is the one it was read from. */
export function assignedRead(read) {
  const { value, request } = read;
  if (request?.form !== 'direct' || !isText(value)) return read;
  return request.user
    ? { value, request: ASSIGNED_USER }
    : {
        value: htmlEncode(value),
        request: { form: 'assigned', sent: value, address: request.address, params: request.params },
      };
}

/** The text one use takes from a read, with its encoded twin. */
const handed = (read, use) =>
  read.request && isText(read.value) ? { value: textFor(read, use), request: derived(safeText(read)) } : read;

/** The value an include parameter holds. */
export const parameterRead = (read) => {
  const taken = handed(read, 'parameter');
  return isParameterText(read) ? { value: taken.value, request: derived(taken.request.safe, true) } : taken;
};
/** The value a loop takes its items from. */
export const collectionRead = (read) => handed(read, 'loop');
/** The value `include ... with` (or `for`) hands to the template, once for each character of a text. */
export const handedRead = (read) => handed(read, 'with');
/** The value a condition compares. */
export const comparedValue = (read) => textFor(read, 'comparison');

/**
 * The text an output prints at a `place` (the page, the body of a capture or fetchxml, or a cycle tag), and its encoded
 * twin, which is null for ordinary values.
 */
export function printedText(read, text, place = 'page') {
  const { value, request } = read;
  if (!request) return { text, safe: null };
  if (!isText(value)) {
    const printed = request.form === 'derived' ? text : textFor({ value: text, request }, place);
    return { text: printed, safe: printed };
  }
  if (request.form === 'derived')
    return { text: place === 'fetchxml' && !request.asSent ? request.safe : text, safe: request.safe };
  const printed = textFor(read, place);
  return { text: printed, safe: USES[request.form][place] === SENT ? safeText(read) : printed };
}

/** The encoded twins of the texts that a buffer holds, by position. */
const twins = new WeakMap();
/** Remembers the twin of the text a buffer got last. */
export function noteTwin(buffer, safe) {
  if (safe === null) return;
  if (!twins.has(buffer)) twins.set(buffer, new Map());
  twins.get(buffer).set(buffer.length - 1, safe);
}
/** The text of a buffer with every request text in it encoded; null for a buffer without one. */
export function bufferTwin(buffer) {
  const known = twins.get(buffer);
  return known ? buffer.map((text, index) => known.get(index) ?? text).join('') : null;
}
/** What the text collected in a buffer is. */
export function collectedRequest(buffer) {
  const safe = bufferTwin(buffer);
  return safe === null ? null : derived(safe);
}

/** One chain of filters over a read, in an output or (`assigning`) in an assignment. */
export class RequestFilters {
  #form;
  #assigning;
  #escapes;
  /** Whether no filter has changed the text yet. */
  #untouched = true;
  #guarded;
  /** The value with every request text encoded, and whether the value holds such text at all. */
  #safe;
  #requestText;
  /** Whether a fetchxml body takes the result as sent, and whether every request text so far was one of `params`. */
  #asSent;
  #parametersOnly;

  constructor(source, names, assigning) {
    const handsOn = assigning && source.request?.form === 'direct' && source.request.address && isText(source.value);
    const read = handsOn ? { ...source, value: addressText(source.value) } : source;
    this.read = read;
    this.value = read.value;
    this.#form = read.request?.form ?? null;
    this.#assigning = assigning;
    this.#escapes = names.some((name) => ESCAPING_FILTERS.has(name));
    const printed = this.#form === 'direct' && !assigning;
    if (printed && isText(read.value) && !this.#escapes) this.value = htmlEncode(read.value);
    this.#guarded = isText(read.value) && (printed || this.#form === 'assigned');
    this.#requestText = isRequestRead(read);
    this.#safe = safeValue(read);
    this.#parametersOnly = !this.#requestText || isParameterText(source);
    this.#asSent = isParameterText(source) && (assigning || Boolean(source.request.asSent));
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
    const safeValues = args.map(safeValue);
    const taken = args.filter(isRequestRead);
    this.#requestText ||= taken.length > 0;
    this.#asSent ||= taken.length > 0;
    this.#parametersOnly &&= taken.every(isParameterText) && !MARKUP_FILTERS.has(name);
    // Before the filter runs: its result can come with provenance that belongs to the text that prints.
    const twin = this.#requestText ? await this.#twin(name, input, values, safeValues, invoke) : null;
    let value;
    try {
      value = await invoke(input, values);
    } catch (error) {
      throw encodedError(error, [[input, this.#safe], ...values.map((taken, index) => [taken, safeValues[index]])]);
    }
    if (this.#guarded && isText(value)) value = this.#withoutMarkup(name, value);
    if (Array.isArray(value)) this.#rememberList(value, input, twin);
    this.value = value;
    this.#safe = twin && isText(value) ? this.#safeResult(name, value, twin) : safeValue({ value, request: null });
    if (value !== input || (known && name !== 'default')) this.#untouched = false;
  }

  /** The result of a filter that decodes, without markup where none was recorded. */
  #withoutMarkup(name, value) {
    if (MARKUP_FILTERS.has(name)) return encodeMarkup(value);
    if (name !== 'url_decode' || this.#form !== 'direct' || this.#assigning) return value;
    // Recorded: url_decode in an output prints percent-encoded markup of a parameter, and of a `user` column
    // as the first filter and without a quote. Of request.url it prints a single quote and an ampersand, and no other markup.
    const { params, address, decodes } = this.read.request;
    if (params) return value;
    if (decodes && this.#untouched) return encodeQuotes(value);
    return address ? encodeTags(value) : encodeMarkup(value);
  }

  /**
   * What the filter makes of the encoded texts. `same`: it takes no other text than those. `plain`: no text it takes holds
   * markup of the page's author, so its result can be encoded as a whole.
   */
  async #twin(name, input, values, safeValues, invoke) {
    const encodedList = derivedLists.get(input)?.encoded ?? this.#form !== 'direct';
    const taken = Array.isArray(input) ? [encodedList ? 'same' : 'plain'] : [textKind(input, this.#safe)];
    for (const [index, value] of values.entries()) taken.push(textKind(value, safeValues[index]));
    if (taken.every((kind) => kind === 'same' || kind === 'both')) return { same: true };
    // Liquid in the text can change variables, so it is rendered once. json adds quotes of its own.
    if (name === 'liquid' || (name !== 'json' && !taken.includes('same') && !taken.includes('mixed')))
      return { plain: true };
    try {
      return { value: await invoke(this.#safe, safeValues) };
    } catch {
      return { plain: true };
    }
  }

  #safeResult(name, value, twin) {
    if (name === 'liquid') return encodeMarkup(value);
    if (ESCAPING_RESULTS.has(name) && !/[<>"']/.test(value)) return value;
    if (twin.plain || (!twin.same && !isText(twin.value))) return htmlEncode(value);
    const safe = twin.same ? value : twin.value;
    if (!DECODING_FILTERS.has(name)) return safe;
    // Recorded in a fetchxml body: a less-than sign that url_decode finds in an output breaks the query. Encoding the
    // other characters keeps it from doing anything else.
    if (name === 'url_decode' && this.#untouched && this.read.request?.params && !this.#assigning)
      return safe.replaceAll(/[>"']/g, (character) => htmlEncode(character));
    return encodeMarkup(safe);
  }

  #rememberList(list, input, twin) {
    const source = requestLists.get(input);
    if (!source && this.#form !== 'assigned') {
      if (twin) derivedLists.set(list, { encoded: twin.same === true });
      return;
    }
    let whole = null;
    if (list.length === 1)
      whole = this.#untouched && list[0] === this.read.value ? this.read.request : (source?.whole ?? null);
    requestLists.set(list, { whole });
  }

  /**
   * What the chain made. What it made of an object is encoded when it prints, and so is what an output made of a list.
   */
  result() {
    const { value, request } = this.read;
    const { form } = this.read.request ?? {};
    const whole = value != null && !isText(value) && !(this.#assigning && Array.isArray(value));
    // The text of a whole object is not one parameter: nothing decodes markup out of it.
    if (form === 'direct' && whole && !this.#escapes)
      return { value: this.value, request: request.params ? DIRECT_OBJECT : request };
    return {
      value: this.value,
      request:
        this.#requestText && isText(this.value) ? derived(this.#safe, this.#asSent && this.#parametersOnly) : null,
    };
  }
}

/** An error of a filter that quotes request text shows it encoded; `texts` are pairs of a text and its encoded form. */
function encodedError(error, texts) {
  if (error instanceof Error)
    for (const [taken, safe] of texts)
      if (isText(taken) && taken && isText(safe) && safe !== taken)
        error.message = error.message.replaceAll(taken, () => safe);
  return error;
}
