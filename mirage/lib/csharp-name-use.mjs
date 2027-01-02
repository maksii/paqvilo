// Whether C# sources show that their code reads a name. This is not a compiler: only the forms below show it, and a name
// that stands anywhere else is only named. A string literal that is the name shows it when it is an argument of a call or
// of an indexer, when it is compared, or when it initializes a constant, field or variable that the code refers to.

const STARTS = /\/\/|\/\*|[$@]{0,2}"|'/g;
const NOT_A_CALL = new Set(['if', 'while', 'switch', 'return', 'foreach', 'for', 'lock', 'using']);
const QUOTED = { '"': /(?:\\.|[^"\\\n])*"/y, "'": /(?:\\.|[^'\\\n])+'/y, '@': /(?:""|[^"])*"/y };

const endOf = (text, mark, from) => {
  const at = text.indexOf(mark, from);
  return at < 0 ? text.length : at + mark.length;
};

/** Where the comment or literal that `opening` starts at `at` ends; `opening` alone when nothing closes it. */
function tokenEnd(text, at, opening) {
  if (opening === '//') return endOf(text, '\n', at) - 1;
  if (opening === '/*') return endOf(text, '*/', at + 2);
  const body = at + opening.length;
  let quotes = 1;
  if (opening !== "'") while (text[body - 1 + quotes] === '"') quotes++;
  // A raw literal ends with as many quotes as it starts with.
  if (quotes > 2) return endOf(text, '"'.repeat(quotes), body - 1 + quotes);
  const rest = QUOTED[opening.includes('@') ? '@' : opening.at(-1)];
  rest.lastIndex = body;
  return rest.test(text) ? rest.lastIndex : body;
}

/** The code of a file without the text of its comments and literals, and its string literals. */
function parsed(text) {
  const literals = [];
  const parts = [];
  let done = 0;
  for (const { 0: opening, index } of text.matchAll(STARTS)) {
    if (index < done) continue;
    const end = tokenEnd(text, index, opening);
    const comment = opening.startsWith('/');
    if (opening.endsWith('"')) {
      const value = text
        .slice(index, end)
        .replace(/^[$@]*"+/, '')
        .split('"')[0];
      literals.push({ start: index, end, value: value.toLowerCase() });
    }
    parts.push(text.slice(done, index), (comment ? ' ' : '"').repeat(end - index));
    done = end;
  }
  parts.push(text.slice(done));
  return { code: parts.join(''), literals };
}

/** The name that `text` ends with, or '' when it ends with none. */
function lastName(text) {
  let at = text.length;
  while (at && /\w/.test(text[at - 1])) at--;
  return /^[A-Za-z_]/.test(text.slice(at)) ? text.slice(at) : '';
}

/** The bracket that is open at `end`, and the code before it. */
function openBracket(code, end) {
  let depth = 0;
  for (let at = end - 1; at >= 0; at--) {
    if (')]}'.includes(code[at])) depth++;
    else if ('([{'.includes(code[at])) {
      if (!depth) return { bracket: code[at], before: code.slice(0, at).trimEnd() };
      depth--;
    }
  }
  return null;
}

function isArgument(code, start) {
  const open = openBracket(code, start);
  if (open?.bracket === '[') return /[\w\])]$/.test(open.before);
  if (open?.bracket !== '(') return false;
  const called = lastName(open.before);
  return open.before.endsWith('>') || (called !== '' && !NOT_A_CALL.has(called));
}

/** Words that stand before a use of a name; any other word there is the type of a new declaration. */
const BEFORE_A_USE = new Set(['return', 'case', 'await', 'in', 'throw', 'else']);

/** Whether the name at `at` is used there, not declared again or assigned. */
function isUse(code, at, length) {
  const after = code.slice(at + length).trimStart();
  if (after.startsWith('=') && !/^=[=>]/.test(after)) return false;
  const before = code.slice(0, at).trimEnd();
  if (before.endsWith('=>')) return true;
  if (/[>\]?]$/.test(before)) return false;
  const word = lastName(before);
  return !word || BEFORE_A_USE.has(word);
}

/** Whether the code refers to what is declared at `at`: as `Type.name` anywhere, or by its name in the same file. */
function isReferred(name, { code, at }, codes) {
  const owner = [...code.slice(0, at).matchAll(/\b(?:class|struct|record|interface)\s+([A-Za-z_]\w*)/g)].at(-1)?.[1];
  const qualified = owner && new RegExp(String.raw`\b${owner}\s*\.\s*${name}\b`);
  if (qualified && codes.some((other) => qualified.test(other))) return true;
  return [...code.matchAll(new RegExp(String.raw`(?<![\w.])${name}\b`, 'g'))].some(
    (use) => use.index !== at && isUse(code, use.index, name.length),
  );
}

function isRead({ start, end }, code, codes) {
  const before = code.slice(0, start).trimEnd();
  if (/(?:==|!=|\bcase)$/.test(before) || /^\s*(?:==|!=)/.test(code.slice(end))) return true;
  if (!before.endsWith('=')) return isArgument(code, start);
  const assigned = before.slice(0, -1).trimEnd();
  const name = lastName(assigned);
  const at = assigned.length - name.length;
  // An assignment to a member of another object says nothing about who reads it.
  if (!name || code.slice(0, at).trimEnd().endsWith('.')) return false;
  return isReferred(name, { code, at }, codes);
}

/** `(text) => (name) => boolean` for the files of one assembly, whose texts are `texts`. */
export function csharpReads(texts) {
  const files = new Map(texts.map((text) => [text, parsed(text)]));
  const codes = [...files.values()].map(({ code }) => code);
  return (text) => {
    const { code, literals } = files.get(text);
    return (name) => literals.some((literal) => literal.value === name.toLowerCase() && isRead(literal, code, codes));
  };
}
