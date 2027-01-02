// Where a Web API address goes that one source holds and another one uses: a content snippet that Liquid writes into an object
// of a script, whose entry a request sends to a flow. Every use has to be known, else there is no answer.
import { assignment, trailingRun, wordPattern } from './script-scan.mjs';
import { commonTarget, textTarget } from './webapi-requests.mjs';

const isQuote = (character) => character === '"' || character === "'" || character === '`';

export class SentText {
  /** `references` is the References of webapi-reachability.mjs. */
  constructor(references) {
    this.references = references;
  }

  /** 'flow' or 'data' when the text of a request is only sent there, else null. */
  target(unit, { from, end }) {
    const source = this.references.units.get(unit);
    if (!source) return null;
    const { content, text } = source;
    const isWhole = /^["'`\s]*$/.test(text.slice(0, from)) && /^["'`;\s]*$/.test(text.slice(end));
    return content?.kind === 'contentsnippet' && isWhole
      ? this.insertions(content, new Set())
      : this.follow(source, from, new Set());
  }

  /** Where the output of a snippet goes, from each `{{ snippets['…'] }}`. */
  insertions(content, seen) {
    if (this.references.undecided(content)) return null;
    const targets = [];
    for (const { source, index, isLookup } of this.references.snippetMentions(content)) {
      const before = source.text.slice(Math.max(0, index - 200), index);
      const output = /\{\{-?\s*$/.exec(before);
      if (!isLookup || !output) return null;
      const open = index - output[0].length;
      targets.push(this.follow(source, isQuote(source.text[open - 1]) ? open - 1 : open, seen));
    }
    return commonTarget(targets);
  }

  /** Where the value goes that starts at `from`. */
  follow(source, from, seen) {
    if (!source.scan) return null;
    const own = textTarget(source.scan, from);
    if (own) return own;
    const held = heldAs(source, from);
    if (!held || seen.has(held.name) || this.references.isOpen(held)) return null;
    return this.readers(held.name, new Set([...seen, held.name]));
  }

  /** Where every read of a name goes. Which object a member belongs to is not told apart, so all of them count. */
  readers(name, seen) {
    const targets = [];
    for (const source of this.references.sources) {
      if (!source.raw.includes(name)) continue;
      const declared = new Set(source.functions.filter((item) => item.name === name).map(({ at }) => at));
      for (const { index } of source.text.matchAll(wordPattern(name))) {
        if (declared.has(index) || isDefinition(source, index, name)) continue;
        const from = readAt(source, index, name);
        const target = from === null ? null : this.follow(source, from, seen);
        if (!target) return null;
        targets.push(target);
      }
    }
    return commonTarget(targets);
  }
}

/** The name that holds the value at `from`, with the objects that lead to it: `{ name, containers }`, or null. */
function heldAs({ scan, functions, content }, from) {
  const entry = functions.find(({ value = null }) => value === from);
  // A snippet that is one object has no name here: it goes where its text is written.
  if (entry) return { name: entry.name, containers: entry.containers.map((container) => container ?? content) };
  const given = assignment(scan.text.slice(Math.max(0, from - 300), from));
  if (given?.sign !== '=') return null;
  if (/[\])]\s*\.$/.test(given.before)) return null;
  const owner = given.before.endsWith('.') ? trailingRun(given.before.slice(0, -1)) : null;
  return { name: given.name, containers: owner ? [owner] : [] };
}

/** `name = …`, `object['name'] = …` and the key of an object. */
function isDefinition({ text }, index, name) {
  const after = text.slice(index + name.length, index + name.length + 60);
  if (/^(?:["']\s*\])?\s*=(?![=>])/.test(after)) return true;
  return /^["']?\s*:/.test(after) && /[{,]\s*["']?$/.test(text.slice(Math.max(0, index - 200), index));
}

/** Where the expression starts that reads a name, or null for a mention that is no code. */
function readAt({ scan, code, text }, index, name) {
  if (!scan) return null;
  const isKey =
    /\[\s*["']$/.test(text.slice(Math.max(0, index - 20), index)) && /^["']\s*\]/.test(text.slice(index + name.length));
  if (!isKey && !code.startsWith(name, index)) return null;
  const path = isKey ? text.slice(0, index).replace(/\[\s*["']$/, '') : text.slice(0, index);
  return path.length - trailingRun(path, /[\w$.?]/).length;
}
