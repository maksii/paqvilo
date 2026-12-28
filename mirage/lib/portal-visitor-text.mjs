// The places of an imported portal that print a visitor's text as HTML. A hosted site encodes most outputs of the request
// and of the user (liquid-request-text.mjs); these it does not, so markup in the address reaches the page. Only a value
// that is certainly such a text counts: read directly, or through one assign that nothing else in the template replaces.
import fs from 'node:fs';
import path from 'node:path';
import { collectAnalysisInputs } from '../../lense/analysis/inventory.mjs';
import { encodeInserts, usesEscape } from './liquid-request-text.mjs';
import { lineCounter } from './portal-fetch-top.mjs';
import { liquidCodeEnd } from './text-scanning.mjs';

const QUOTED = `'[^']*'|"[^"]*"`;
const PATH = new RegExp(String.raw`^[a-z_][\w-]*(?:\.[\w-]+|\[(?:${QUOTED}|[\w-]+)\])*$`, 'i');
const USER_TEXT = /^(?:adx_|mspp_)?(?:fullname|firstname|middlename|lastname|nickname|jobtitle|description)$/;

/**
 * Whether a path reads a text of the visitor; `.q` and `['q']` name the same member, and `[k]` one that is not known. An
 * object answers to its name in any case, also where the site encodes only the lower-case one.
 */
function isVisitorText(path) {
  const [first = '', ...members] = Array.from(
    path.matchAll(/'([^']*)'|"([^"]*)"|\[[\w-]+\]|[\w-]+/g),
    ([name, a, b]) => a ?? b ?? name,
  );
  const object = first.toLowerCase();
  if (object === 'request' && members[0]?.toLowerCase() === 'params') members.shift();
  else if (object === 'request') return members.length === 1 && members[0] === 'url';
  else if (object === 'user') return members.length === 1 && USER_TEXT.test(members[0]);
  else if (object !== 'params') return false;
  return members.length === 1;
}
// Filters that hand markup on as it is, with a literal argument only. A hosted site does so for `escape_once` too, and for a
// filter that does not exist, such as `escapex`.
const PASSES = new RegExp(
  String.raw`^(?:strip|lstrip|rstrip|upcase|downcase|default|append|prepend|escape\w+)(?:\s*:\s*(?:${QUOTED}|\d+))?$`,
);
// A tag that can give a variable another value.
const WRITES = /^(?!if\b|unless\b|elsif\b|case\b|when\b|include\b|cycle\b|end)\w+\s+([\w-]+)/;
const NOT_RUN = /\{%-?\s*(comment|raw|literal)\s*-?%\}[\s\S]*?\{%-?\s*end\1\s*-?%\}/g;

/** The pieces of a text between the marks (`|` or `,`) outside its quoted texts, trimmed. */
const pieces = (text, mark) =>
  (text.match(new RegExp(`(?:${QUOTED}|[^${mark}'"])+`, 'g')) ?? []).map((piece) => piece.trim());

const PRINTED = 'a hosted site prints this text of the visitor without encoding it';
const ADVICE = {
  output: `${PRINTED}. Add | escape.`,
  name: `${PRINTED}: it knows only params, request and user in lower case. Correct the name, or add | escape.`,
  escape: `${PRINTED}: a "| escape" in another filter name or in a text turns the encoding off. Add | escape.`,
  include: 'a hosted site quotes this text of the visitor as HTML when no such template exists. Never include by it.',
  culture: 'a hosted site quotes this text of the visitor as HTML when it is no culture. Use a fixed culture.',
};

/** The outputs and tags of a template, each as { 0: code, index }. A mark that nothing ends is text. */
function* codeOf(text) {
  const mark = /\{[{%]/g;
  let tagsEnd = true;
  for (let start = mark.exec(text); start; start = mark.exec(text)) {
    const isTag = start[0] === '{%';
    if (isTag && !tagsEnd) continue;
    const end = liquidCodeEnd(text, mark.lastIndex, isTag);
    // Without another end the rest of the text is not read again for each mark.
    if (end >= 0) {
      yield { 0: text.slice(start.index, end), index: start.index };
      mark.lastIndex = end;
    } else if (isTag) tagsEnd = false;
    else return;
  }
}

/** One output or tag: { at, end, form, reads, writes, value, passes }; `reads` is what `form` hands to the page. */
function statement({ 0: code, index: at }) {
  const body = code.slice(2, -2).replace(/^-/, '').replace(/-$/, '').trim();
  const [first = '', ...filters] = pieces(body, '|');
  const part = { at, code, end: at + code.length, writes: code[1] === '%' ? WRITES.exec(body)?.[1] : undefined };
  const culture = filters.find((filter) => /^format\s*:/.test(filter));
  if (culture) return { ...part, form: 'culture', reads: pieces(culture, ',')[1] };
  const passes = filters.every((filter) => PASSES.test(filter));
  if (code[1] === '{') return passes ? { ...part, form: 'output', reads: first } : part;
  const [name, ...rest] = first.split(/\s+/);
  if (name === 'include') return { ...part, form: 'include', reads: rest[0]?.replace(/,$/, '') };
  const value = name === 'assign' && passes ? first.slice(first.indexOf('=') + 1).trim() : '';
  return { ...part, value: PATH.test(value) ? value : undefined, filtered: filters.length > 0 };
}

/** What a path reads, with the variable's only assign in place of the variable: { name, assign }. */
function resolved({ reads, at }, writers) {
  const [variable] = /^[\w-]+/.exec(reads);
  const [assign, another] = writers.get(variable) ?? [];
  if (!assign) return { name: reads };
  if (another || !assign.value || assign.at > at) return {};
  const member = reads.slice(variable.length);
  // The filter of an assign changes a text, not the texts of a collection.
  if (member) return assign.filtered ? {} : { name: assign.value + member };
  return { name: assign.value, assign };
}

/** Why the site does not encode an output: a key of ADVICE. `name` is what it reads, `from` where it was read. */
function outputForm(name, from) {
  if (usesEscape(from.code)) return 'escape';
  return /^[^.[]*[A-Z]/.test(name) ? 'name' : 'output';
}

/** The visitor's texts that a template prints as HTML: { offset, form }, in order; `form` is a key of ADVICE. */
function* unencodedVisitorTexts(source) {
  const text = source.replaceAll(NOT_RUN, (block) => block.replaceAll(/[^\r\n]/g, ' '));
  const statements = Array.from(codeOf(text), statement);
  const inserts = encodeInserts(source);
  const encoded = (part) => part !== undefined && inserts.some(({ at }) => at >= part.at && at < part.end);
  const writers = Map.groupBy(statements, ({ writes }) => writes);
  for (const part of statements) {
    if (!part.form || !PATH.test(part.reads ?? '')) continue;
    const { name = '', assign } = resolved(part, writers);
    if (!isVisitorText(name) || encoded(assign) || (part.form === 'output' && encoded(part))) continue;
    yield { offset: part.at, form: part.form === 'output' ? outputForm(name, assign ?? part) : part.form };
  }
}

// Web templates, page copies and content snippets: the sources that run as Liquid. A field of a record has no file.
const runsAsLiquid = ({ kind, field, file }) =>
  kind === 'html' && (field !== undefined || /\.(?:webtemplate|webpage|contentsnippet)\.[^/\\]*$/i.test(file));

/** The warnings of `mirage inspect` for the Liquid sources of an imported portal, within the analysis `limits`. */
export function portalVisitorTextFindings({ sourceDir }, limits) {
  const root = fs.realpathSync.native(sourceDir);
  const { units } = collectAnalysisInputs([{ path: root, id: 'source' }], limits, { platform: false });
  const lineOf = lineCounter();
  return units.filter(runsAsLiquid).flatMap((unit) =>
    [...unencodedVisitorTexts(unit.text)].map(({ offset, form }) => {
      const line = unit.exactLocation ? lineOf(unit, offset) : unit.line;
      return {
        code: 'PORTAL_VISITOR_TEXT_UNENCODED',
        severity: 'warning',
        file: path.join(root, unit.file),
        line,
        message: `${unit.file} line ${line}: ${ADVICE[form]}`,
      };
    }),
  );
}
