// A bounded reading of page scripts without running or fully parsing them: comments, strings and brackets, the blocks
// around a place, and the assignment that gave a variable its value there. What it cannot tell is null, never a guess.

import { replaceHtmlComments, replaceLiquidComments } from '../../mirage/lib/text-scanning.mjs';

const blank = (text) => text.replaceAll(/[^\r\n]/g, ' ');
const OPEN = { '(': ')', '[': ']', '{': '}' };
const QUOTES = new Set(["'", '"', '`']);
// A slash after one of these starts a regular expression, after anything else it divides.
const BEFORE_EXPRESSION = /(?:^|[([{,;=:!&|?+\-*%~^<>]|\b(?:return|typeof|case|in|of|do|else|void|delete))$/;
const LINE_END = /[\r\n]/g;
const FLAGS = /[a-z]*/y;

function lineEnd(text, index) {
  const end = text.indexOf('\n', index);
  return end < 0 ? text.length : end;
}
function closeOf(text, close, index) {
  const end = text.indexOf(close, index);
  return end < 0 ? text.length : end + close.length;
}

function commentEnd(text, index) {
  if (text.startsWith('//', index)) return lineEnd(text, index);
  return text.startsWith('/*', index) ? closeOf(text, '*/', index + 2) : -1;
}

const escapesNext = (line, index) => index + 1 < line.length && !'\u2028\u2029'.includes(line[index + 1]);

/** Where an expression ends whose body goes on at `index` with a character that is no backslash, or -1. */
function bodyEnd(character, index, close, ends) {
  if (character === '/') return index + 1;
  if (character === '[') return close < 0 ? -1 : ends[close + 1];
  return ends[index + 1];
}

/**
 * For every place of the line that goes on at `from`: the end of a regular expression whose body goes on there, or -1.
 * Places count from `from`. Filled from the right, so that a line is read once however many of its slashes could start an
 * expression.
 */
function expressionEnds(text, from) {
  LINE_END.lastIndex = from;
  const line = text.slice(from, LINE_END.exec(text)?.index ?? text.length);
  const ends = new Int32Array(line.length + 2).fill(-1);
  // Where a character class that is open at the next place, and at the one after it, closes.
  let close = -1,
    later = -1;
  for (let index = line.length - 1; index >= 0; index--) {
    const character = line[index];
    let own = character === ']' ? index : close;
    if (character === '\\') {
      const isEscape = escapesNext(line, index);
      ends[index] = isEscape ? ends[index + 2] : -1;
      own = isEscape ? later : -1;
    } else ends[index] = bodyEnd(character, index, close, ends);
    later = close;
    close = own;
  }
  return { from, to: from + line.length, ends };
}

/** Collects the parts to blank: comments for both texts, the content of strings for the code only. */
class Masker {
  constructor(text) {
    this.text = text;
    this.comments = [];
    this.strings = [];
    this.line = null;
    this.marks = new Map();
  }

  /** The first place of `mark` from `index` on. Kept until the reading passes it, so that no stretch is searched twice. */
  next(mark, index) {
    let place = this.marks.get(mark) ?? -1;
    if (place < index) {
      place = this.text.indexOf(mark, index);
      if (place < 0) place = Infinity;
      this.marks.set(mark, place);
    }
    return place;
  }

  /** The end of a Liquid output or tag that starts at `index` and closes on its line, or -1. */
  liquidEnd(index) {
    const close = { '{{': '}}', '{%': '%}' }[this.text.slice(index, index + 2)];
    if (!close) return -1;
    const end = this.next(close, index + 2);
    return end === Infinity || end > this.next('\n', index) ? -1 : end + 2;
  }

  /** The end of the regular expression that starts at `index`, or -1. */
  regexEnd(index) {
    const before = this.text.slice(Math.max(0, index - 40), index).trimEnd();
    if (!BEFORE_EXPRESSION.test(before)) return -1;
    const body = index + 1;
    if (!this.line || body < this.line.from || body > this.line.to) this.line = expressionEnds(this.text, body);
    const end = this.line.from + this.line.ends[body - this.line.from];
    // Two slashes without a body are no expression.
    if (end <= body + 1) return -1;
    FLAGS.lastIndex = end;
    return end + FLAGS.exec(this.text)[0].length;
  }

  /** Reads code from `index` to `end`, or to the brace that closes a template expression. */
  code(index, end, nested = false) {
    let depth = 0;
    while (index < end) {
      const character = this.text[index];
      if (nested && character === '}' && depth === 0) return index;
      if (character === '{') depth++;
      if (character === '}') depth--;
      index = this.step(index, end);
    }
    return index;
  }

  step(index, end) {
    const character = this.text[index];
    if (QUOTES.has(character)) return this.string(index, end);
    if (character === '{') {
      const close = this.liquidEnd(index);
      if (close > 0) return this.hide(this.strings, index, close);
    }
    if (character !== '/') return index + 1;
    const comment = commentEnd(this.text, index);
    if (comment > 0) return this.hide(this.comments, index, Math.min(comment, end));
    const regex = this.regexEnd(index);
    return regex > 0 ? this.hide(this.strings, index, regex) : index + 1;
  }

  hide(list, start, end) {
    list.push([start, end]);
    return end;
  }

  string(start, end) {
    const quote = this.text[start];
    let from = start + 1;
    let index = from;
    while (index < end && this.text[index] !== quote) {
      if (quote !== '`' && this.text[index] === '\n') break;
      if (quote === '`' && this.text.startsWith('${', index)) {
        this.hide(this.strings, from, index + 2);
        from = this.code(index + 2, end, true);
        index = from + 1;
      } else index += this.text[index] === '\\' ? 2 : 1;
    }
    this.hide(this.strings, from, Math.min(index, end));
    return Math.min(index + 1, end);
  }
}

function hidden(text, ranges) {
  const parts = [];
  let cursor = 0;
  for (const [start, end] of ranges.toSorted((a, b) => a[0] - b[0])) {
    if (end <= cursor) continue;
    const from = Math.max(start, cursor);
    parts.push(text.slice(cursor, from), blank(text.slice(from, end)));
    cursor = end;
  }
  return parts.join('') + text.slice(cursor);
}

/** The first match of a global pattern from `from` on as `[start, end]`, or null. */
function found(pattern, text, from) {
  pattern.lastIndex = from;
  const match = pattern.exec(text);
  return match && [match.index, pattern.lastIndex];
}
const SCRIPT_START = /<script\b/gi;
// As a browser reads it: white space, a slash or the bracket ends the name, and anything may follow up to the bracket.
const SCRIPT_END = /<\/script[\t\n\f\r />]/gi;

/** The content of every script element. One without an end tag is none, and then no later one has an end tag either. */
function scriptContents(text) {
  const contents = [];
  for (let open = found(SCRIPT_START, text, 0); open;) {
    const start = text.indexOf('>', open[1]) + 1;
    const end = start && found(SCRIPT_END, text, start);
    if (!end) break;
    contents.push([start, end[0]]);
    // The match can hold the bracket already.
    open = found(SCRIPT_START, text, closeOf(text, '>', end[1] - 1));
  }
  return contents;
}

/** The parts of a source that hold script: the script elements of markup, or a whole text without any. */
function scriptRanges(text, kind) {
  if (kind !== 'html') return [[0, text.length]];
  const scripts = scriptContents(text);
  return scripts.length ? scripts : [[0, text.length]];
}

/** A pattern for a variable by its name, never as a property of something else, followed by `after`. */
export function variablePattern(name, after, { before = '', flags = 'g' } = {}) {
  const escaped = name.replaceAll('$', String.raw`\$`);
  return new RegExp(String.raw`(?<![\w$.])` + before + escaped + after, flags);
}

/** The run of `characters` that a text ends with. */
export function trailingRun(text, characters = /[\w$]/) {
  let start = text.length;
  while (start > 0 && characters.test(text[start - 1])) start--;
  return text.slice(start);
}

/** The name that the text before a value gives it, as `name:` or `name =`: `{ name, sign, before }`, else null. */
export function assignment(text) {
  const signed = text.trimEnd();
  const sign = signed.at(-1);
  if (sign !== ':' && sign !== '=') return null;
  const named = signed.slice(0, -1).trimEnd().replace(/["']$/, '');
  const name = trailingRun(named);
  return name ? { name, sign, before: named.slice(0, -name.length).trimEnd() } : null;
}

const escaped = (name) => name.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
/** Every place of a name as a whole word. */
export const wordPattern = (name) => new RegExp(String.raw`(?<![\w$])${escaped(name)}(?![\w$])`, 'g');

const CONTROL = /\b(?:if|for|while|switch|catch|with)\s*(?:await\s*)?$/;

export class ScriptScan {
  /** `text` keeps the strings and leaves out the comments; `code` leaves out both. Offsets are those of the source. */
  constructor(source, kind) {
    let text = source;
    if (kind === 'html') text = replaceLiquidComments(replaceHtmlComments(text, blank), blank);
    const masker = new Masker(text);
    const ranges = scriptRanges(text, kind);
    for (const [start, end] of ranges) masker.code(start, end);
    this.text = hidden(text, masker.comments);
    this.code = hidden(this.text, masker.strings);
    this.pairs = this.bracketPairs(ranges);
    this.assignments = new Map();
  }

  /** Every bracket pair in the order of its opening, with the pair around it. */
  bracketPairs(ranges) {
    const pairs = [];
    for (const [start, end] of ranges) {
      const open = [];
      for (let index = start; index < end; index++) {
        const character = this.code[index];
        if (Object.hasOwn(OPEN, character)) {
          const pair = { open: index, close: end, kind: character, parent: open.at(-1) ?? null };
          open.push(pair);
          pairs.push(pair);
        } else if (open.length && character === OPEN[open.at(-1).kind]) open.pop().close = index;
      }
    }
    return pairs;
  }

  /** The innermost pair around a place, or null. */
  around(position) {
    let low = 0,
      high = this.pairs.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (this.pairs[middle].open < position) low = middle + 1;
      else high = middle;
    }
    let pair = this.pairs[low - 1] ?? null;
    while (pair && pair.close < position) pair = pair.parent;
    return pair;
  }

  /** The brace pairs around a place, the innermost first. */
  blocks(position) {
    const blocks = [];
    for (let pair = this.around(position); pair; pair = pair.parent) if (pair.kind === '{') blocks.push(pair);
    return blocks;
  }

  /** The parameter text of a function whose body is `block`; null for another block. */
  parameters(block) {
    const before = this.code.slice(Math.max(0, block.open - 2000), block.open).trimEnd();
    const arrow = before.endsWith('=>');
    const head = arrow ? before.slice(0, -2).trimEnd() : before;
    if (!head.endsWith(')')) return arrow ? trailingRun(head) || null : null;
    const close = this.code.slice(0, block.open).trimEnd().length;
    const end = this.code.lastIndexOf(')', arrow ? close - 2 : close);
    const list = this.pairs.find((pair) => pair.close === end && pair.kind === '(');
    if (!list || CONTROL.test(this.code.slice(Math.max(0, list.open - 40), list.open))) return null;
    return this.code.slice(list.open + 1, list.close);
  }

  /** Every `name = value` of a variable, with the start of the value and whether the statement declares it. */
  assigned(name) {
    if (!this.assignments.has(name)) {
      const pattern = variablePattern(name, String.raw`\s*(\+?=)(?![=>])\s*`, {
        before: String.raw`(?:(const|let|var)\s+)?`,
      });
      this.assignments.set(
        name,
        [...this.code.matchAll(pattern)].map((match) => ({
          index: match.index,
          value: match.index + match[0].length,
          declares: Boolean(match[1]),
          appends: match[2] === '+=',
          block: this.blocks(match.index)[0] ?? null,
        })),
      );
    }
    return this.assignments.get(name);
  }

  /**
   * The assignments of a variable that a place can see, the last one last: those before it from the declaration on. Empty
   * for a parameter and for a variable without a visible assignment.
   */
  visible(name, position) {
    const around = [...this.blocks(position), null];
    const before = this.assigned(name).filter((item) => item.index < position);
    const word = variablePattern(name, String.raw`(?![\w$])`, { flags: '' });
    for (const block of around) {
      const declared = before.findLast((item) => item.declares && item.block === block);
      if (declared) return before.filter((item) => item.index >= declared.index && this.within(item.index, block));
      if (block && word.test(this.parameters(block) ?? '')) return [];
    }
    // Without a declaration only what the same function assigned before is known.
    const own = around.find((block) => block && this.parameters(block) !== null) ?? null;
    return before.filter((item) => !item.declares && this.within(item.index, own));
  }

  /** Whether only one of two places can run: they are in different branches of one if … else. */
  excludes(one, other) {
    const [first, second] = one < other ? [one, other] : [other, one];
    const later = new Map(this.blocks(second).map((block) => [block.parent, block]));
    for (const block of this.blocks(first)) {
      const end = later.get(block.parent);
      if (end && end !== block) return this.elseChain(block, end);
    }
    return false;
  }

  elseChain(block, end) {
    let next = block;
    while (next && next !== end) {
      if (!/^\s*else\b/.test(this.code.slice(next.close + 1, next.close + 200))) return false;
      const after = next.close;
      next = this.pairs.find((pair) => pair.open > after && pair.kind === '{' && pair.parent === block.parent);
    }
    return next === end;
  }

  /**
   * The assignments that can give a variable its value at a place: the last one and those of the branches beside it.
   * With `origin`, a place that runs before, without those of the branches that exclude it.
   */
  reaching(name, position, origin = position) {
    const visible = this.visible(name, position).filter((item) => !this.excludes(item.index, origin));
    const last = visible.at(-1);
    return visible.filter((item) => item === last || this.excludes(item.index, last.index));
  }

  within(position, block) {
    return !block || (position > block.open && position < block.close);
  }

  /** The end of the expression that starts at `start`: before the comma, semicolon or bracket that ends it. */
  expressionEnd(start, limit = this.code.length) {
    let index = start;
    while (index < limit) {
      const character = this.code[index];
      if (',;)]}'.includes(character)) return index;
      if (Object.hasOwn(OPEN, character)) index = this.pairAt(index)?.close ?? limit;
      index++;
    }
    return limit;
  }

  pairAt(open) {
    let low = 0,
      high = this.pairs.length - 1;
    while (low <= high) {
      const middle = (low + high) >> 1;
      if (this.pairs[middle].open === open) return this.pairs[middle];
      if (this.pairs[middle].open < open) low = middle + 1;
      else high = middle - 1;
    }
    return null;
  }

  /** The parts of a bracket pair between its commas: `{ start, end }` without the space around them. */
  parts(pair) {
    const parts = [];
    let start = pair.open + 1;
    while (start < pair.close) {
      const end = this.expressionEnd(start, pair.close);
      const part = this.trimmed(start, end);
      if (part) parts.push(part);
      start = end + 1;
    }
    return parts;
  }

  trimmed(start, end) {
    const text = this.text.slice(start, end);
    const lead = text.length - text.trimStart().length;
    return text.trim() ? { start: start + lead, end: start + text.trimEnd().length } : null;
  }

  /** The entries of an object literal: `{ name, at, value }`. A spread entry has the name null, a computed
   * one also `computed`, the part between its brackets. */
  entries(pair) {
    return this.parts(pair).map((part) => {
      const text = this.text.slice(part.start, part.end);
      if (text.startsWith('['))
        return { name: null, at: part.start, value: null, computed: this.parts(this.pairAt(part.start))[0] };
      const quoted = /^(["'`])((?:(?!\1)[^\\\r\n])*)\1\s*:/.exec(text);
      const plain = /^([A-Za-z_$][\w$]*)\s*(?::|$)/.exec(text);
      const match = quoted ?? plain;
      if (!match || match[0].includes('${') || match[0].includes('{{'))
        return { name: null, at: part.start, value: null };
      const value = this.trimmed(part.start + match[0].length, part.end);
      return { name: quoted ? quoted[2] : plain[1], at: part.start + (quoted ? 1 : 0), value: value ?? part };
    });
  }
}
