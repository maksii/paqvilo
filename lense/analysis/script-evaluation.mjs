// Which parts of a value run while the value is made, whoever reads it later: `{ totals: fetch(url) }` sends its request
// even when nothing reads `totals`, and `{ totals: () => fetch(url) }` does not. It reads the text of ScriptScan. What it
// cannot tell, such as a function handed to a call, counts as running.

const SPACE = /\s/;
// The words that stand before a parenthesis that is no list of arguments.
const NO_CALL = new Set(
  'if for while switch catch with return typeof await void in of do else case yield delete throw instanceof new'.split(
    ' ',
  ),
);
const LAST_WORD = /(?:^|[^\w$.])([a-z]+)$/;
const CONTROL = /(?:^|[^\w$.])(?:if|for|while|switch|catch|with|for\s+await)$/;
const USED_AT_ONCE = /^(?:\?\.|[.([`])/;
const BIND = /^\.\s*bind\s*\(/;

/** The place after the last character before `index` that is no space. */
function endBefore(code, index) {
  let end = index;
  while (end > 0 && SPACE.test(code[end - 1])) end--;
  return end;
}
function nextPlace(code, index) {
  let next = index;
  while (next < code.length && SPACE.test(code[next])) next++;
  return next;
}
const wordsBefore = (code, end) => code.slice(Math.max(0, end - 40), end);

/** Whether the value that ends before `index` is called or read in the same expression; `bind` only makes a function. */
export function isUsedAtOnce(scan, index) {
  let next = nextPlace(scan.code, index);
  for (;;) {
    const after = scan.code.slice(next, next + 60);
    const bind = BIND.exec(after);
    if (!bind) return USED_AT_ONCE.test(after);
    const close = scan.pairAt(next + bind[0].length - 1)?.close;
    if (close === undefined) return true;
    next = nextPlace(scan.code, close + 1);
  }
}

/** The end of the expression that starts at `start`. An arrow in it reaches to its end, which `ends` has by its place. */
function arrowBodyEnd(scan, start, ends) {
  let index = start;
  while (index < scan.code.length) {
    if (ends.has(index)) return ends.get(index);
    const character = scan.code[index];
    if (',;)]}'.includes(character)) return index;
    const last = '([{'.includes(character) ? (scan.pairAt(index)?.close ?? scan.code.length) : index;
    index = last + 1;
  }
  return scan.code.length;
}

/** Every function of a script: `{ start, end, outer, block }` from its parameters to the end of its body. */
function functionLiterals(scan) {
  const { code } = scan;
  const lists = new Map(scan.pairs.filter(({ kind }) => kind === '(').map((pair) => [pair.close, pair]));
  const found = [];
  for (const block of scan.pairs) {
    if (block.kind !== '{') continue;
    const list = lists.get(endBefore(code, block.open) - 1);
    if (list && !CONTROL.test(wordsBefore(code, endBefore(code, list.open))))
      found.push({ start: list.open, end: block.close, outer: list.parent, block });
  }
  // From the right, so that the end of a chain such as a => b => c is read once.
  const ends = new Map();
  for (const { index } of [...code.matchAll(/=>/g)].reverse()) {
    const head = endBefore(code, index);
    const list = lists.get(head - 1);
    let start = list?.open ?? head;
    if (!list) while (start > 0 && /[\w$]/.test(code[start - 1])) start--;
    const body = nextPlace(code, index + 2);
    const end = code[body] === '{' ? scan.pairAt(body).close : arrowBodyEnd(scan, body, ends);
    ends.set(index, end);
    found.push({ start, end, outer: scan.around(start), block: null });
  }
  return found;
}
const literals = new WeakMap();
function functionsAround(scan, offset, from) {
  if (!literals.has(scan)) literals.set(scan, functionLiterals(scan));
  return literals
    .get(scan)
    .filter(({ start, end }) => start >= from && offset >= start && offset <= end)
    .toSorted((a, b) => b.start - a.start);
}

/** Whether a bracket pair hands what it holds to a call, or is itself called or read at once. */
function isConsumed(scan, pair) {
  if (isUsedAtOnce(scan, pair.close + 1)) return true;
  if (pair.kind !== '(') return false;
  const end = endBefore(scan.code, pair.open);
  const isCall =
    /[\w$)\]}"'`.]/.test(scan.code[end - 1] ?? '') && !NO_CALL.has(LAST_WORD.exec(wordsBefore(scan.code, end))?.[1]);
  // In (url = '…', fetch(url)) a later part can use an earlier one.
  return isCall || scan.parts(pair).length > 1;
}
function isHandedOn(scan, innermost, from) {
  for (let pair = innermost; pair && pair.open >= from; pair = pair.parent) if (isConsumed(scan, pair)) return true;
  return false;
}

/** Whether the name at `offset` is what a call, a `new` or a tagged template calls, also as `Shop.orders.load()`. */
function isCalled(scan, offset) {
  const { code } = scan;
  const name = /^[\w$]+/.exec(code.slice(offset, offset + 200));
  if (!name) return false;
  if (/(?:^|[^\w$.])new\s+(?:[\w$]+\s*\.\s*)*$/.test(code.slice(Math.max(0, offset - 200), offset))) return true;
  let next = nextPlace(code, offset + name[0].length);
  for (;;) {
    const member = /^\??\.\s*(?:[\w$]+\s*)?/.exec(code.slice(next, next + 200));
    if (member) next += member[0].length;
    else if (code[next] === '[') next = nextPlace(code, scan.pairAt(next).close + 1);
    else return code[next] === '(' || code[next] === '`';
  }
}

/** Whether the code at `offset`, which lies in the value that starts at `from`, runs or is handed on as the value is made. */
export function runsWithValue(scan, from, offset) {
  const functions = functionsAround(scan, offset, from);
  if (!functions.length) return isCalled(scan, offset) || isHandedOn(scan, scan.around(offset), from);
  return functions.every(
    ({ end, outer, block }, index) =>
      (block && isUsedAtOnce(scan, end + 1)) || isHandedOn(scan, outer, functions[index + 1]?.start ?? from),
  );
}
