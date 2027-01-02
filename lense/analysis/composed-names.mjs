// Function names that scripts, markup or Liquid put together, such as window['load' + kind]() or load{{ kind }}(). A string
// that ends with the first letters of a name is no proof: the composed text has to look a member up or be called.
import { trailingRun, wordPattern } from './script-scan.mjs';

const COMPOSED = /(?<![\w$])([A-Za-z_$][\w$]{2,})(\{\{|\$\{|["'`]\s*\+)/g;
// What follows the built part of a name that is called where it stands, also in the text of a handler.
const CALLED = {
  '{{': /^[^{}]{0,200}\}\}[\w$]*\(/,
  '${': /^[^{}]{0,200}\}[\w$]*\(/,
  '+': /^[^;\r\n"'`]{0,200}\+\s*["'`][\w$]*\(/,
};
// The string holds nothing before the name but the objects that lead to it.
const STRING_START = /["'`](?:[\w$]{1,80}\.){0,5}$/;
const NO_VALUE_BEFORE = /(?:^|[^\w$.])(?:return|typeof|in|of|case|else|do|void|await|yield)$/;
const TOKEN = /[\w$]+(?:-[\w$]+)*/g;
const PARAMETERS = /^[^(){}=]{0,200}\(([^()]*)\)/;
const SINGLE_PARAMETER = /^(?:["'\w$]+\s*:\s*)?(?:async\s+)?([\w$]+)\s*=>/;

const tokens = (text) => text.match(TOKEN) ?? [];
const camel = (name) => name.replace(/^data-/, '').replaceAll(/-(\w)/g, (_, letter) => letter.toUpperCase());

// How far back a statement is read, as one line of a bundle can hold a whole program.
const MAX_STATEMENT = 300;
/** The text between the last of the characters `stops` and `index`. */
function statementBefore(text, index, stops) {
  const limit = Math.max(0, index - MAX_STATEMENT);
  let start = index;
  while (start > limit && !stops.includes(text[start - 1])) start--;
  return text.slice(start, index);
}

/** The first name in a statement that stands before one of the `signs`; `=` is an assignment and no part of `==` or `=>`. */
function nameBefore(statement, signs, nameOf) {
  for (let index = 0; index < statement.length; index++) {
    const sign = statement[index];
    if (!signs.includes(sign) || (sign === '=' && /[=>]/.test(statement[index + 1] ?? ''))) continue;
    const name = nameOf(statement.slice(0, index).trimEnd());
    if (name) return name;
  }
  return null;
}
/** The variable, key or attribute that a statement gives a value: `name =`, `name:`, `'name':`. */
const heldName = (statement) =>
  nameBefore(statement, '=:', (before) => trailingRun(before.replace(/["']$/, ''), /[\w$-]/));
/** The variable that a statement assigns. */
const assignedName = (statement) => nameBefore(statement, '=', (before) => trailingRun(before));

/** Whether a bracket pair reads a member of the value before it; `[a, b]` is a list. */
function readsMember(scan, { kind, open }) {
  if (kind !== '[') return false;
  const before = scan.code.slice(Math.max(0, open - 40), open).trimEnd();
  return /(?:[\w$)\]]|\?\.)$/.test(before) && !NO_VALUE_BEFORE.test(before);
}

function isInScript({ unit, text }, index) {
  if (unit.kind !== 'html' || !/<script\b/i.test(text)) return true;
  const before = text.slice(0, index).toLowerCase();
  return before.lastIndexOf('<script') > before.lastIndexOf('</script');
}

export class ComposedNames {
  constructor(sources) {
    this.sources = sources;
    this.judged = new Map();
    this.functions = new Map();
  }

  /** The places of each text that something is appended to. */
  get stems() {
    this.found ??= Map.groupBy(
      this.sources.flatMap((source) =>
        [...source.text.matchAll(COMPOSED)].map(({ 0: all, 1: stem, 2: tail, index }) => ({
          source,
          stem,
          index,
          end: index + all.length,
          form: tail.endsWith('+') ? '+' : tail,
        })),
      ),
      ({ stem }) => stem,
    );
    return this.found;
  }

  has(name) {
    for (let length = 3; length < name.length; length++) if (this.isName(name.slice(0, length))) return true;
    return false;
  }

  isName(stem) {
    if (!this.judged.has(stem))
      this.judged.set(
        stem,
        (this.stems.get(stem) ?? []).some((place) => this.isUsedAsName(place)),
      );
    return this.judged.get(stem);
  }

  isUsedAsName({ source, stem, index, end, form }) {
    const { text, scan } = source;
    if (CALLED[form].test(text.slice(end, end + 300))) return true;
    // load{{ kind }} outside a string is an identifier of the script.
    if (form === '{{' && scan && source.code.startsWith(stem, index) && isInScript(source, index)) return true;
    const opening = STRING_START.exec(text.slice(Math.max(0, index - 500), index));
    if (!opening) return false;
    const start = index - opening[0].length;
    return this.isLookup(source, start) || this.holders(source, start).some((name) => this.isLookedUp(name));
  }

  /** Whether the string at `start` stands in the brackets of a member, or is given to a function that looks it up. */
  isLookup({ scan }, start) {
    for (let pair = scan?.around(start); pair && pair.kind !== '{'; pair = pair.parent) {
      if (readsMember(scan, pair)) return true;
      if (pair.kind === '(' && this.looksUpParameter(trailingRun(scan.code.slice(0, pair.open).trimEnd()))) return true;
    }
    return false;
  }

  /** The names under which the string at `start` is kept: a variable, a key, an attribute or the function that returns it. */
  holders(source, start) {
    const statement = statementBefore(source.text, start, ';{},()[]\r\n');
    const name = heldName(statement);
    const returned = /\breturn\b|=>/.test(statement) ? source.functionAt(start)?.name : null;
    return [...new Set([name, name && camel(name), returned].filter(Boolean))];
  }

  /** Whether the brackets of a member name `holder`, or a variable that takes its value from it. */
  isLookedUp(holder) {
    this.lookups ??= new Set(
      this.sources.flatMap(({ scan }) =>
        (scan?.pairs ?? [])
          .filter((pair) => readsMember(scan, pair))
          .flatMap(({ open, close }) => tokens(scan.text.slice(open + 1, Math.min(close, open + 300)))),
      ),
    );
    if (this.lookups.has(holder)) return true;
    return this.sources.some(
      ({ raw, scan, text }) =>
        scan &&
        raw.includes(holder) &&
        [...text.matchAll(wordPattern(holder))].some(({ index }) => {
          const variable = assignedName(statementBefore(text, index, ';{}\r\n'));
          return variable !== null && this.lookups.has(variable);
        }),
    );
  }

  /** Whether a function of the sources uses one of its parameters as the name of a member. */
  looksUpParameter(name) {
    if (!name) return false;
    if (!this.functions.has(name))
      this.functions.set(
        name,
        this.sources.some((source) =>
          source.functions.some((item) => item.name === name && hasParameterLookup(source.scan, item)),
        ),
      );
    return this.functions.get(name);
  }
}

function hasParameterLookup(scan, { start, end }) {
  const head = scan.code.slice(start, start + 500);
  const given = new Set(tokens((SINGLE_PARAMETER.exec(head) ?? PARAMETERS.exec(head))?.[1] ?? ''));
  return scan.pairs.some(
    (pair) =>
      pair.open > start &&
      pair.close < end &&
      readsMember(scan, pair) &&
      tokens(scan.code.slice(pair.open + 1, pair.close)).some((token) => given.has(token)),
  );
}
