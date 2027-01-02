// The functions of the sources that read an object with a key they are given, such as `pick(record, 'x_name')` where pick
// returns `record[key]`: with the key written out, such a call reads that one entry and does not pass the object on. Only
// the function that is called is read, not what it calls. Without a sure answer a function is no such helper.
import { trailingRun, wordPattern } from './script-scan.mjs';

const PARAMETER = /^([A-Za-z_$][\w$]*)(?:\s*=(?![=>])[^]*)?$/;
/** What may stand before the parameters of a function: its key in an object, async, the word function and its name. */
const HEAD = /^(?:["']?[\w$]+["']?\s*:)?[\w$\s]*$/;
const ASSIGNED = /\.\s*([A-Za-z_$][\w$]*)\s*=(?![=>])\s*/g;
const LITERAL = /^(["'`])(?:(?!\1|\$\{|\{[{%])[^\\\r\n])+\1$/;
const LIQUID = /\{[{%]/;
const escaped = (name) => name.replaceAll('$', String.raw`\$`);

/** The parameter list of the function that starts at `start`, or null. */
function parameterList(scan, start, end) {
  const open = scan.code.indexOf('(', start);
  if (open < 0 || open > end || !HEAD.test(scan.text.slice(start, open))) return null;
  return scan.pairAt(open);
}

/** The functions that a source gives to a property, as `Shop.pick = function (…) {…}`; `end` is null for another value. */
function assignedFunctions(scan) {
  return [...scan.code.matchAll(ASSIGNED)].map((match) => {
    const start = match.index + match[0].length;
    const at = match.index + /^\.\s*/.exec(match[0])[0].length;
    const list = parameterList(scan, start, scan.code.length);
    const after = list ? scan.code.slice(list.close + 1) : '';
    const body = /^\s*(?:=>\s*)?/.exec(after)[0].length + (list?.close ?? 0) + 1;
    const isArrow = /^\s*=>/.test(after);
    const isFunction =
      list && (isArrow || (scan.code[body] === '{' && /\bfunction\b/.test(scan.code.slice(start, list.open))));
    const block = isFunction && scan.code[body] === '{' ? scan.pairAt(body) : null;
    return { name: match[1], at, start, end: isFunction ? (block?.close ?? scan.expressionEnd(body)) : null };
  });
}

/** How a function can use a parameter that holds an object without handing it on; `key` is a pattern for its keys. */
function usesOf(key) {
  const entry = String.raw`(?:\?\.\s*)?\[\s*(${key})\s*\]`;
  return {
    keyed: [
      { after: new RegExp(`^${entry}`) },
      { before: /\($/, after: new RegExp(String.raw`^(?:\|\||\?\?)\s*\{\s*\}\s*\)\s*${entry}`) },
      {
        before: /(?:\bObject\.hasOwn|\.hasOwnProperty\.call)\($/,
        after: new RegExp(String.raw`^,\s*(${key})\s*\)`),
      },
      { after: new RegExp(String.raw`^(?:\?\.|\.)\s*hasOwnProperty\(\s*(${key})\s*\)`) },
    ],
    tested: [
      { after: /^\??\.\s*[A-Za-z_$]/ },
      { after: /^(?:\?\.\s*)?\[\s*(["'])\s*\1\s*\]/ },
      { after: /^(?:&&|[!=]==?|\?(?![?.]))/ },
      { before: /(?:!|\btypeof)$/ },
      { before: /\bif\s*\($/, after: /^\)/ },
    ],
    within: new RegExp(String.raw`(?<![\w$.])(${key})\s+in$`),
  };
}

const fits = ({ before, after }, text) => (!before || before.test(text.before)) && (!after || after.exec(text.after));

class Helper {
  constructor(scan, { start, end }) {
    Object.assign(this, { scan, end });
    this.list = end === null ? null : parameterList(scan, start, end);
    /** The positions of the keys by the position of the object that they are read from. */
    this.objects = new Map();
    if (!this.list) return;
    this.parameters = scan.parts(this.list).map((part) => ({
      name: PARAMETER.exec(scan.text.slice(part.start, part.end))?.[1] ?? null,
      at: part.start,
    }));
    const own = scan.code.slice(this.list.open, end);
    if (LIQUID.test(scan.text.slice(this.list.open, end)) || /(?<![\w$.])(?:arguments|eval)\b/.test(own)) return;
    const fixed = this.parameters.filter((parameter) => parameter.name && this.isFixed(parameter));
    if (!fixed.length) return;
    const uses = usesOf(fixed.map(({ name }) => escaped(name)).join('|'));
    for (const [position, parameter] of this.parameters.entries()) {
      const keys = parameter.name ? this.keysOf(parameter, uses) : null;
      if (keys?.size) this.objects.set(position, [...keys]);
    }
  }

  /** Every place of a parameter in the function but that of its declaration. */
  places({ name, at }) {
    const code = this.scan.code.slice(0, this.end + 1);
    const pattern = wordPattern(name);
    pattern.lastIndex = this.list.open;
    return Array.from(code.matchAll(pattern), ({ index }) => index).filter(
      (index) => index !== at && !/(?<!\.\.)\.\s*$/.test(code.slice(Math.max(0, index - 20), index)),
    );
  }

  /** Whether a parameter keeps its value, and no function or declaration inside gives its name to something else. */
  isFixed(parameter) {
    const { code } = this.scan;
    const name = escaped(parameter.name);
    const own = code.slice(this.list.open, this.end + 1);
    const declared = String.raw`\b(?:const|let|var|function|class)\b\s*(?:[{[][^=;]*(?<![\w$]))?${name}(?![\w$])`;
    if (new RegExp(declared).test(own) || new RegExp(String.raw`\bfor\s*\(\s*${name}(?![\w$])`).test(own)) return false;
    return this.places(parameter).every((index) => {
      const after = code.slice(index + parameter.name.length, index + parameter.name.length + 20);
      if (/^\s*(?:=(?!=)|\+\+|--|(?:[-+*/%&|^]|\*\*|&&|\|\||\?\?|<<|>>>?)=)/.test(after)) return false;
      return !/(?:\+\+|--)\s*$/.test(code.slice(Math.max(0, index - 10), index)) && !this.isInParameters(index);
    });
  }

  /** Whether a place lies in the parameter list of a function inside this one. */
  isInParameters(index) {
    const { code } = this.scan;
    for (let pair = this.scan.around(index); pair && pair.open > this.list.open; pair = pair.parent) {
      if (pair.kind !== '(') continue;
      const after = code.slice(pair.close + 1, pair.close + 100);
      if (/^\s*=>/.test(after)) return true;
      if (/^\s*\{/.test(after) && !/\b(?:if|for|while|switch)\s*$/.test(code.slice(0, pair.open).slice(-20)))
        return true;
    }
    return false;
  }

  /** The positions of the keys that a parameter is read with; null when it goes anywhere else. */
  keysOf(parameter, { keyed, tested, within }) {
    const { code } = this.scan;
    const keys = new Set();
    for (const index of this.places(parameter)) {
      const end = index + parameter.name.length;
      const text = {
        before: code.slice(Math.max(0, index - 100), index).trimEnd(),
        after: code.slice(end, end + 200).trimStart(),
      };
      const key = keyed.map((use) => fits(use, text)).find(Boolean)?.[1] ?? within.exec(text.before)?.[1];
      if (key) keys.add(this.parameters.findIndex(({ name }) => name === key));
      else if (!tested.some((use) => fits(use, text))) return null;
    }
    return keys;
  }

  /** Whether a place names an object parameter of this function, and so nothing outside it. */
  owns(index, name) {
    if (!this.list || index <= this.list.open || index > this.end) return false;
    return [...this.objects.keys()].some((position) => this.parameters[position].name === name);
  }
}

/** The helpers of `sources`, each with its `text`, `code`, `scan` and the `functions` that it names. */
export class KeyHelpers {
  constructor(sources) {
    this.sources = sources.filter(({ scan }) => scan);
    this.bySource = new Map();
    this.byName = new Map();
  }

  /** The functions of a source by the place of their names. */
  helpersIn(source) {
    if (!this.bySource.has(source)) {
      const { scan, functions } = source;
      const own = functions.map((item) => (item.callable === false ? { ...item, end: null } : item));
      this.bySource.set(
        source,
        new Map([...assignedFunctions(scan), ...own].map((item) => [item.at, new Helper(scan, item)])),
      );
    }
    return this.bySource.get(source);
  }

  /** Whether a mention in a source is that of an object parameter of a helper. */
  isParameter(source, index, name) {
    return (
      Boolean(source.scan) &&
      this.helpersIn(source)
        .values()
        .some((helper) => helper.owns(index, name))
    );
  }

  /**
   * What every function of a name reads: the positions of the keys by that of the object. Empty when one of them does
   * something else with the object, or when the name can mean something that is not seen here.
   */
  named(name) {
    if (!this.byName.has(name)) this.byName.set(name, this.read(name));
    return this.byName.get(name);
  }

  read(name) {
    const found = [];
    for (const source of this.sources) {
      if (!source.text.includes(name)) continue;
      const helpers = this.helpersIn(source);
      for (const { index } of source.text.matchAll(wordPattern(name))) {
        if (helpers.has(index)) found.push(helpers.get(index).objects);
        else if (!isCall(source, index, name)) return new Map();
      }
    }
    const [first = new Map(), ...others] = found;
    const shape = (objects) => JSON.stringify([...objects]);
    return others.every((objects) => shape(objects) === shape(first)) ? first : new Map();
  }

  /** The call that has the text from `start` to `end` as the end of an argument: its helper, arguments and position. */
  callOf({ scan }, start, end) {
    const pair = scan?.around(start);
    if (pair?.kind !== '(' || /^\s*(?:\{|=>)/.test(scan.code.slice(pair.close + 1, pair.close + 100))) return null;
    const callee = trailingRun(scan.code.slice(Math.max(0, pair.open - 200), pair.open), /[\w$.]/);
    const before = scan.code.slice(0, pair.open - callee.length).slice(-20);
    if (!/^[A-Za-z_$]/.test(callee) || /\b(?:function|new)\s*$/.test(before)) return null;
    const given = scan.parts(pair).map((part) => ({ ...part, text: scan.text.slice(part.start, part.end) }));
    const position = given.findIndex((part) => part.start <= start && part.end === end);
    if (position < 0 || given.some(({ text }) => text.startsWith('...'))) return null;
    return { objects: this.named(callee.slice(callee.lastIndexOf('.') + 1)), given, position };
  }

  /** Whether the object named at a place is only given to a helper, with every key written out. */
  readsByName(source, index, name) {
    const call = this.callOf(source, index, index + name.length);
    const keys = call?.objects.get(call.position);
    if (!keys || !/^[\w$.?]+$/.test(call.given[call.position].text)) return false;
    return keys.every((key) => LITERAL.test(call.given[key]?.text ?? ''));
  }

  /** Whether a helper hands out the entry of this name, which can be an object that is then read as a whole. */
  handsOut(name) {
    const quoted = new RegExp(String.raw`(["'\`])${escaped(name)}\1`, 'g');
    return this.sources.some((source) =>
      source.text.matchAll(quoted).some(({ 0: text, index }) => {
        const call = this.callOf(source, index, index + text.length);
        return call?.objects.values().some((keys) => keys.includes(call.position)) ?? false;
      }),
    );
  }
}

/** Whether a mention of a function calls it; any other can give the name to another function, or the function away. */
function isCall({ scan, text }, index, name) {
  const end = index + name.length;
  // In a string only window['pick'] can stand for the function.
  if (!scan.code.startsWith(name, index)) return !/^["'`]\s*\]/.test(text.slice(end, end + 5));
  const open = end + /^\s*(?:\?\.\s*)?/.exec(scan.code.slice(end, end + 50))[0].length;
  const pair = scan.code[open] === '(' ? scan.pairAt(open) : null;
  if (!pair || /\bfunction[\s*]*$/.test(scan.code.slice(Math.max(0, index - 20), index))) return false;
  return !/^\s*\{/.test(scan.code.slice(pair.close + 1, pair.close + 100));
}
