import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseFragment } from 'parse5';
import YAML from '../../lense/yaml-lazy.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { identityMapUrl } from '../../lense/source-map.mjs';
import { liquidCodeEnd } from './text-scanning.mjs';

const debugging = new AsyncLocalStorage();
// A runtime request owns its debugger policy, including nested templates and controls.
// Concurrent runtimes must never share a mutable process-wide switch.
export const runWithSourceDebugging = (enabled, run) => debugging.run(enabled, run);
/**
 * Keeps the debugger policy that applies now for an annotation that is made later: the answer runs `run` under it. A page
 * copy that is annotated when a template first reads it (liquid.mjs deferPageCopy) is annotated as its request decides,
 * wherever the read happens.
 */
export function sourceDebuggingOfNow() {
  const enabled = debugging.getStore();
  return (run) => debugging.run(enabled, run);
}

export function exportFieldFile(record, suffix) {
  const field = { 'source.html': 'source', 'copy.html': 'copy', 'custom_javascript.js': 'customjavascript' }[suffix];
  const file = record?._profileSourceFiles?.[field] ?? record?._file;
  if (!file) return null;
  const side = file.replace(/\.ya?ml$/i, '.' + suffix);
  if (!record?._profileSourceFiles?.[field] && side !== file && fs.existsSync(side)) return side;
  const value = record?.[field] ?? record?.['adx_' + field] ?? record?.['mspp_' + field];
  return field ? { file, field, value } : file;
}

// A script body that holds its own end tag: the element ends there, so a comment after the body would be page text. An
// end tag name that the body only starts or leaves open would take the comment in as its attributes.
const endsScriptElement = (text) => /<\/script(?:[\t\n\f\r />]|$)/i.test(text);

const DEBUG_COMMENT = /\n\/\/# sourceURL=file:\S+(?:\n\/\/# sourceMappingURL=data:\S+)?\n/g;
/** The source ranges of the script bodies of a page or a part of one. */
function scriptBodies(html) {
  const bodies = [];
  const pending = [parseFragment(html, { sourceCodeLocationInfo: true })];
  while (pending.length) {
    const node = pending.pop();
    const { startTag, endTag } = node.sourceCodeLocation ?? {};
    if (node.tagName === 'script' && startTag)
      bodies.push({ start: startTag.endOffset, end: endTag?.startOffset ?? html.length });
    for (const child of node.childNodes ?? []) pending.push(child);
    if (node.content) pending.push(node.content);
  }
  return bodies;
}

/**
 * The debugger comments of rendered markup that stand outside a script element, as { start, end } ranges. A template is
 * annotated before Liquid renders it, so an output or include inside a script can still end the element ahead of the
 * comment, and a captured script can be printed as escaped text, into an attribute or into a text box.
 */
export function strayDebugComments(html) {
  if (!html.includes('\n//# sourceURL=file:')) return [];
  const bodies = scriptBodies(html);
  return [...html.matchAll(DEBUG_COMMENT)]
    .map((match) => ({ start: match.index, end: match.index + match[0].length }))
    .filter(({ start, end }) => !bodies.some((body) => body.start <= start && end <= body.end));
}

export function debugScript(body, target, { line = 0, column = 0, source, inline } = {}) {
  if (debugging.getStore() === false) return body;
  if (!body || !target) return body;
  const file = typeof target === 'string' ? target : target.file;
  const sourceUrl = pathToFileURL(file);
  if (inline !== undefined) sourceUrl.searchParams.set('inline', String(inline));
  const text = String(body);
  if (/\/\/[#@]\s*sourceMappingURL=/.test(text) || endsScriptElement(text)) return text;
  void source; // NOSONAR: void is intentional here
  const sourceText = fs.readFileSync(file, 'utf8');
  let subsequentColumn = 0;
  if (target.field) {
    let scalar;
    if (/\.ya?ml$/i.test(file)) {
      const document = YAML.parseDocument(sourceText, { keepSourceTokens: true, uniqueKeys: false });
      YAML.visit(document, {
        Pair(_key, pair) {
          if (
            [target.field, 'adx_' + target.field, 'mspp_' + target.field].includes(pair.key?.value) &&
            pair.value?.type === 'BLOCK_LITERAL' &&
            (target.value === undefined || pair.value.value === target.value)
          )
            scalar ??= pair.value;
        },
      });
    }
    // Encoded/folded fields are not line-preserving. Name their export without
    // inventing identity mappings to unrelated lines in the containing document.
    if (!scalar) return withComment(text, `\n//# sourceURL=${sourceUrl.href}\n`);
    if (scalar) {
      const offset = sourceText.indexOf(scalar.srcToken.source, scalar.range[0]);
      if (offset >= 0) {
        const prefix = sourceText.slice(0, offset),
          indent = /^[ \t]*/.exec(scalar.srcToken.source)[0].length;
        line += prefix.split(/\r\n?|\n/).length - 1;
        column += indent;
        subsequentColumn = indent;
      }
    }
  }
  return (
    text +
    `\n//# sourceURL=${sourceUrl.href}\n//# sourceMappingURL=${identityMapUrl(file, text.split(/\r\n?|\n/).length, sourceText, { line, column, subsequentColumn })}\n`
  );
}

// A page's copy is annotated when its context is built and again when the editable tag parses it: text that already ends
// with this very comment stays as it is, so the offsets of the first pass still prove its source.
const withComment = (text, comment) => (text.endsWith(comment) ? text : text + comment);

/** Append debugger metadata only to executable inline script bodies. */
export function debugMarkup(source, file, { onEdits } = {}) {
  if (debugging.getStore() === false) return source;
  if (!source || !file || !/<script\b/i.test(String(source))) return source;
  const text = String(source),
    tree = parseFragment(markupOutsideLiquid(text), { sourceCodeLocationInfo: true }),
    patches = [];
  let inline = 0;
  const visit = (node) => {
    if (node.tagName === 'script' && !node.attrs.some((attr) => attr.name === 'src')) {
      const type = node.attrs.find((attr) => attr.name === 'type')?.value ?? '';
      const loc = node.sourceCodeLocation;
      if (loc?.endTag && /^(?:module|(?:text|application)\/(?:java|ecma)script)?$/i.test(type)) {
        const body = text.slice(loc.startTag.endOffset, loc.endTag.startOffset);
        patches.push({
          from: loc.startTag.endOffset,
          to: loc.endTag.startOffset,
          body: debugScript(body, file, {
            line: loc.startTag.endLine - 1,
            column: loc.startTag.endCol - 1,
            source: text,
            inline: ++inline,
          }),
        });
      }
    }
    for (const child of node.childNodes ?? []) visit(child);
  };
  visit(tree);
  let result = text;
  patches.sort((a, b) => b.from - a.from);
  for (const patch of patches) result = result.slice(0, patch.from) + patch.body + result.slice(patch.to);
  onEdits?.(patches);
  return result;
}

// HTML-like strings inside Liquid expressions/tags are data, not inline scripts.
// Mask tokens only for HTML parsing, retaining every offset and newline so
// executable script locations still map to the unmodified authored source.
function liquidTagName(text, begin, end, kind) {
  if (kind !== '%') return null;
  return /^-?\s*(\w+)/.exec(text.slice(begin + 2, end < 0 ? text.length : end - 2))?.[1]?.toLowerCase();
}
function markupOutsideLiquid(text) {
  const chunks = [];
  const endRaw = /\{%-?\s*endraw\s*-?%\}/g;
  let from = 0,
    cursor = 0,
    raw = false;
  while (cursor < text.length) {
    if (raw) {
      // Raw termination has its own grammar; quotes/unmatched tokens in its
      // literal body cannot swallow endraw or turn later expressions into HTML.
      endRaw.lastIndex = cursor;
      const closing = endRaw.exec(text);
      if (!closing) break;
      chunks.push(text.slice(from, closing.index), closing[0].replace(/[^\r\n]/g, ' '));
      cursor = from = closing.index + closing[0].length;
      raw = false;
      continue;
    }
    const begin = text.indexOf('{', cursor);
    if (begin < 0) break;
    const kind = text[begin + 1];
    if (kind !== '{' && kind !== '%') {
      cursor = begin + 1;
      continue;
    }
    const end = liquidCodeEnd(text, begin + 2, kind === '%');
    const finish = end < 0 ? text.length : end;
    const name = liquidTagName(text, begin, end, kind);
    if (name === 'raw') raw = true;
    chunks.push(text.slice(from, begin), text.slice(begin, finish).replace(/[^\r\n]/g, ' '));
    cursor = from = finish;
  }
  chunks.push(text.slice(from));
  return chunks.join('');
}
