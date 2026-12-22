// How Liquid carries text that came from a `user` or `request` object while Site/EnableDefaultHtmlEncoding is on, as a
// hosted site does (captures of 2026-12-22). One rule covers every recorded output:
//
// - A value read straight from the object is `direct`. A comparison sees the text the visitor sent. A filter, a loop
//   or an assignment takes its HTML-encoded text, except url_decode and the escaping filters, which take the sent text.
// - An output without filters prints the `original` of what it reads. The page HTML-encodes that original; a tag that
//   collects its body into a text (capture, fetchxml) takes it as it is. An output with filters prints their result.
// - The original of an assigned variable is still the sent text, so the page encodes it once. A piece of a list that a
//   filter made from the encoded text has no other original than itself, so the page encodes it a second time.
//
// A `read` is { value, request }: the Liquid value and, for request text, { direct: true } or { original }.
import { htmlEncode } from './liquid-dotnet.mjs';

/** The root objects whose values are request text. */
export const REQUEST_ROOTS = new Set(['user', 'request', 'params']);
export const DIRECT = Object.freeze({ direct: true });
const ESCAPING_FILTERS = new Set(['escape', 'h', 'escape_once', 'xml_escape']);
const SENT_TEXT_FILTERS = new Set(['url_decode', 'escape', 'h', 'xml_escape']);

const isDirectText = ({ value, request }) => Boolean(request?.direct) && typeof value === 'string';
/** The value a filter or an assignment takes from a read. */
const heldValue = (read) => (isDirectText(read) ? htmlEncode(read.value) : read.value);

/** Lists filters made from request text, with the original of the whole text when the list holds nothing else. */
const requestLists = new WeakMap();
function rememberList(list, read, input) {
  const source = requestLists.get(read.value);
  if (!Array.isArray(list) || !(read.request || source)) return;
  let whole = null;
  if (list.length === 1) whole = list[0] === input ? originalText(read, input) : (source?.whole ?? null);
  requestLists.set(list, { whole });
}

/** The text an output prints before the page encodes it; `text` is the plain output form of the value. */
function originalText({ value, request }, text) {
  if (request?.direct) return typeof value === 'string' ? value : text;
  return request ? request.original : text;
}

/** What a member (index, first, last, property or loop item) of a value is: `request` is what the value itself is. */
export function memberRequest(request, owner, member) {
  if (request?.direct) return request;
  const list = typeof member === 'string' ? requestLists.get(owner) : null;
  return list ? { original: list.whole ?? member } : null;
}

/** What an item is that a loop takes from a collection. */
export const itemRequest = (collection, item) => memberRequest(null, collection, item);

/** The value and request text a variable holds after `assign`; a loop reads its collection the same way. */
export const assignedRead = (read) =>
  isDirectText(read) ? { value: heldValue(read), request: { original: read.value } } : read;

/** The text an output prints; `text` is the plain output form of the value. */
export function printedText({ value, request, encodeOutput }, text, collecting) {
  if (encodeOutput) return htmlEncode(text);
  if (!request) return text;
  const original = originalText({ value, request }, text);
  return collecting ? original : htmlEncode(original);
}

/** One filter over a read. `invoke(input, args)` runs it; `known` is false for a name without a filter. */
export async function filteredRead(name, read, args, { invoke, known }) {
  const values = args.map((arg) => arg.value);
  // `default` and an unknown filter hand on one of their operands unchanged, so it stays what it was.
  if (name === 'default' || !known) {
    const value = await invoke(read.value, values);
    return [read, ...args].find((operand) => operand.value === value) ?? { value, request: null };
  }
  const textInput = read.value == null || typeof read.value === 'string';
  // A list, object, number or date of a request object has no encoded text: what its filters print is encoded instead.
  if (read.encodeOutput || (read.request?.direct && !textInput))
    return { value: await invoke(read.value, values), request: null, encodeOutput: !ESCAPING_FILTERS.has(name) };
  const input = SENT_TEXT_FILTERS.has(name) ? read.value : heldValue(read);
  const value = await invoke(input, textInput ? args.map(heldValue) : values);
  rememberList(value, read, input);
  return { value, request: null };
}

/** The result of a filter chain: a text that passed through unchanged is taken as its encoded text. */
export function filterResult(read) {
  if (isDirectText(read)) return { value: heldValue(read), request: null };
  return read.request?.direct ? read : { ...read, request: null };
}
