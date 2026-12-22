// XPath 1.0 (https://www.w3.org/TR/1999/REC-xpath-19991116/) over the nodes of flow-xml.mjs, for the workflow function
// xpath(). Variables, id(), the namespace axis and prefixes in name tests are refused: a flow has no way to declare them.
import { xmlFailure, xmlNodeText } from './flow-xml.mjs';

const MAX_LENGTH = 8192;
const MAX_DEPTH = 64;
// The nodes one evaluation may visit.
const MAX_VISITS = 500_000;
// The tokens after any white space: a literal, a number, a symbol or a name with an optional prefix.
const NAME = String.raw`[\p{L}_][\p{L}\p{Nd}\p{M}_.-]*`;
const TOKENS = [
  ['string', /"[^"]*"|'[^']*'/uy],
  ['number', /\d+(?:\.\d*)?|\.\d+/uy],
  ['symbol', /\.\.|::|\/\/|<=|>=|!=|[()[\].@,/|+\-=<>*$]/uy],
  ['name', new RegExp(String.raw`${NAME}(?::(?!:)(?:\*|${NAME}))?`, 'uy')],
];
const SPACE = /\s*/uy;
const AXES = new Set([
  'ancestor',
  'ancestor-or-self',
  'attribute',
  'child',
  'descendant',
  'descendant-or-self',
  'following',
  'following-sibling',
  'parent',
  'preceding',
  'preceding-sibling',
  'self',
]);
const NODE_TYPES = new Set(['node', 'text', 'comment', 'processing-instruction']);
const OPERATOR_NAMES = new Set(['and', 'or', 'div', 'mod']);
// The binary operators from the weakest to the strongest.
const LEVELS = [['or'], ['and'], ['=', '!='], ['<', '<=', '>', '>='], ['+', '-'], ['*', 'div', 'mod']];

const invalid = (message) => xmlFailure(`The XPath expression is not valid: ${message}.`);

// ---- Reading
// A name or * after an operand is an operator (XPath 1.0, 3.7).
const endsOperand = (token) =>
  Boolean(token) &&
  (['string', 'number', 'name'].includes(token.type) || [')', ']', '.', '..', '*'].includes(token.text));
function tokensOf(source) {
  if (source.length > MAX_LENGTH) throw invalid(`it is longer than ${MAX_LENGTH} characters`);
  const text = source.trimEnd(),
    tokens = [];
  let at = 0;
  while (at < text.length) {
    SPACE.lastIndex = at;
    at += SPACE.exec(text)[0].length;
    const token = tokenAt(text, at, tokens.at(-1));
    if (!token) throw invalid(`position ${at} is not understood`);
    tokens.push(token);
    at += token.length;
  }
  return tokens;
}
function tokenAt(source, at, previous) {
  for (const [type, pattern] of TOKENS) {
    pattern.lastIndex = at;
    const text = pattern.exec(source)?.[0];
    if (text !== undefined) return { ...typedToken(type, text, endsOperand(previous)), length: text.length };
  }
  return null;
}
function typedToken(type, text, afterOperand) {
  if (type === 'string') return { type, text: text.slice(1, -1) };
  if (afterOperand && (text === '*' || OPERATOR_NAMES.has(text))) return { type: 'operator', text };
  return { type, text };
}

class Parser {
  constructor(source) {
    this.tokens = tokensOf(source);
    this.at = 0;
    this.depth = 0;
  }
  get next() {
    return this.tokens[this.at];
  }
  is(text) {
    const token = this.next;
    return Boolean(token) && token.type !== 'string' && token.type !== 'name' && token.text === text;
  }
  accept(text) {
    if (!this.is(text)) return false;
    this.at++;
    return true;
  }
  expect(text) {
    if (!this.accept(text)) throw invalid(`'${text}' is missing`);
  }
  parse() {
    const expression = this.expression();
    if (this.next) throw invalid(`'${this.next.text}' is unexpected`);
    return expression;
  }
  expression() {
    if (++this.depth > MAX_DEPTH) throw invalid('it nests too deeply');
    const node = this.binary(0);
    this.depth--;
    return node;
  }
  binary(level) {
    if (level === LEVELS.length) return this.unary();
    let left = this.binary(level + 1);
    for (;;) {
      const operator = LEVELS[level].find((text) => this.is(text) && (text !== '*' || this.next.type === 'operator'));
      if (!operator) return left;
      this.at++;
      left = { kind: 'binary', operator, left, right: this.binary(level + 1) };
    }
  }
  unary() {
    let negative = false,
      signed = false;
    while (this.accept('-')) {
      negative = !negative;
      signed = true;
    }
    const operand = this.union();
    return signed ? { kind: 'negate', negative, operand } : operand;
  }
  union() {
    let left = this.path();
    while (this.accept('|')) left = { kind: 'union', left, right: this.path() };
    return left;
  }
  // A path starts with a primary expression (a function call, a literal, parentheses) or with a location step.
  path() {
    const primary = this.primary();
    if (!primary) return this.location();
    const predicates = this.predicates(),
      start = predicates.length ? { kind: 'filter', primary, predicates } : primary;
    if (!this.is('/') && !this.is('//')) return start;
    return { kind: 'path', start, steps: this.steps([]) };
  }
  primary() {
    const token = this.next;
    if (!token) throw invalid('it ends too early');
    if (token.type === 'string' || token.type === 'number') {
      this.at++;
      return { kind: 'literal', value: token.type === 'number' ? Number(token.text) : token.text };
    }
    if (this.is('$')) throw invalid('variables are not available');
    if (this.accept('(')) {
      const inner = this.expression();
      this.expect(')');
      return inner;
    }
    const call = token.type === 'name' && this.tokens[this.at + 1]?.text === '(' && !NODE_TYPES.has(token.text);
    return call ? this.call() : null;
  }
  call() {
    const name = this.next.text,
      args = [];
    this.at += 2;
    if (!this.accept(')')) {
      do args.push(this.expression());
      while (this.accept(','));
      this.expect(')');
    }
    const signature = Object.hasOwn(FUNCTIONS, name) ? FUNCTIONS[name] : null;
    if (!signature) throw invalid(`the function '${name}' is not available`);
    if (args.length < signature.min || args.length > signature.max)
      throw invalid(`'${name}' does not take ${args.length} arguments`);
    return { kind: 'call', name, args };
  }
  location() {
    if (!this.is('/') && !this.is('//')) return { kind: 'path', start: null, steps: this.steps([this.step()]) };
    const root = { kind: 'root' };
    if (this.is('/') && !this.startsStep(this.tokens[this.at + 1])) {
      this.at++;
      return root;
    }
    return { kind: 'path', start: root, steps: this.steps([]) };
  }
  startsStep(token) {
    return Boolean(token) && (token.type === 'name' || ['.', '..', '@', '*'].includes(token.text));
  }
  steps(steps) {
    for (;;) {
      if (this.accept('//')) steps.push({ axis: 'descendant-or-self', test: { type: 'node' }, predicates: [] });
      else if (!this.accept('/')) return steps;
      steps.push(this.step());
    }
  }
  step() {
    if (this.accept('.')) return { axis: 'self', test: { type: 'node' }, predicates: [] };
    if (this.accept('..')) return { axis: 'parent', test: { type: 'node' }, predicates: [] };
    let axis = 'child';
    if (this.accept('@')) axis = 'attribute';
    else if (this.tokens[this.at + 1]?.text === '::' && this.next.type === 'name') {
      axis = this.next.text;
      if (!AXES.has(axis)) throw invalid(`the axis '${axis}' is not available`);
      this.at += 2;
    }
    return { axis, test: this.nodeTest(), predicates: this.predicates() };
  }
  nodeTest() {
    if (this.accept('*')) return { type: 'name', name: null };
    const token = this.next;
    if (token?.type !== 'name') throw invalid(token ? `'${token.text}' is unexpected` : 'it ends too early');
    this.at++;
    if (NODE_TYPES.has(token.text) && this.accept('(')) {
      const target = token.text === 'processing-instruction' && this.next?.type === 'string' ? this.next.text : null;
      if (target !== null) this.at++;
      this.expect(')');
      return { type: token.text, target };
    }
    if (token.text.includes(':'))
      throw invalid(`the prefix of '${token.text}' has no namespace; use local-name() and namespace-uri()`);
    return { type: 'name', name: token.text };
  }
  predicates() {
    const found = [];
    while (this.accept('[')) {
      found.push(this.expression());
      this.expect(']');
    }
    return found;
  }
}

// ---- Values
const isNodeSet = Array.isArray;
function numberText(value) {
  if (Number.isNaN(value)) return 'NaN';
  if (!Number.isFinite(value)) return value > 0 ? 'Infinity' : '-Infinity';
  const text = String(value === 0 ? 0 : value);
  return text.includes('e') ? BigInt(Math.trunc(value)).toString() : text;
}
function toText(value) {
  if (isNodeSet(value)) return value.length ? xmlNodeText(value[0]) : '';
  return typeof value === 'number' ? numberText(value) : String(value);
}
function toNumber(value) {
  if (typeof value === 'number') return value;
  if (typeof value === 'boolean') return Number(value);
  const text = toText(value);
  return /^[ \t\r\n]*-?(?:\d+(?:\.\d*)?|\.\d+)[ \t\r\n]*$/.test(text) ? Number(text) : Number.NaN;
}
function toBoolean(value) {
  if (typeof value === 'number') return value !== 0 && !Number.isNaN(value);
  return isNodeSet(value) || typeof value === 'string' ? value.length > 0 : value;
}
function nodeSet(value, name) {
  if (!isNodeSet(value)) throw invalid(`'${name}' requires nodes`);
  return value;
}
const COMPARE = {
  '=': (a, b) => a === b,
  '!=': (a, b) => a !== b,
  '<': (a, b) => a < b,
  '<=': (a, b) => a <= b,
  '>': (a, b) => a > b,
  '>=': (a, b) => a >= b,
};
const MIRRORED = { '=': '=', '!=': '!=', '<': '>', '<=': '>=', '>': '<', '>=': '<=' };
const isEquality = (operator) => operator === '=' || operator === '!=';
function compareScalars(operator, a, b) {
  const has = (type) => typeof a === type || typeof b === type;
  let convert = toNumber;
  if (isEquality(operator) && has('boolean')) convert = toBoolean;
  else if (isEquality(operator) && !has('number')) convert = toText;
  return COMPARE[operator](convert(a), convert(b));
}
function compareValues(operator, a, b, visit) {
  if (!isNodeSet(a))
    return isNodeSet(b) ? compareValues(MIRRORED[operator], b, a, visit) : compareScalars(operator, a, b);
  if (typeof b === 'boolean') return compareScalars(operator, toBoolean(a), b);
  if (!isNodeSet(b)) return a.some((node) => compareScalars(operator, xmlNodeText(node), b));
  const texts = b.map(xmlNodeText);
  visit(a.length * texts.length);
  return a.some((node) => {
    const text = xmlNodeText(node);
    return texts.some((other) => compareScalars(operator, text, other));
  });
}
function calculate(operator, a, b) {
  if (operator === '+') return a + b;
  if (operator === '-') return a - b;
  if (operator === '*') return a * b;
  return operator === 'div' ? a / b : a % b;
}
const roundNumber = (value) => (Number.isFinite(value) ? Math.floor(value + 0.5) : value);

// ---- Functions
const text = (args, context) => (args.length ? toText(args[0]) : xmlNodeText(context.node));
const firstNode = (args, context, name) => (args.length ? nodeSet(args[0], name)[0] : context.node);
function substring(args) {
  const start = roundNumber(toNumber(args[1])),
    end = args.length > 2 ? start + roundNumber(toNumber(args[2])) : Infinity;
  return [...toText(args[0])].filter((char, index) => index + 1 >= start && index + 1 < end).join('');
}
function translate(args) {
  const [value, from, to] = args.map((arg) => [...toText(arg)]);
  return value
    .map((char) => {
      const at = from.indexOf(char);
      return at < 0 ? char : (to[at] ?? '');
    })
    .join('');
}
function language(args, context) {
  const wanted = toText(args[0]).toLowerCase();
  for (let node = context.node; node; node = node.parent) {
    const found = node.attributes?.find(({ name }) => name === 'xml:lang')?.value.toLowerCase();
    if (found !== undefined) return found === wanted || found.startsWith(wanted + '-');
  }
  return false;
}
const FUNCTIONS = {
  last: { min: 0, max: 0, run: (args, context) => context.size },
  position: { min: 0, max: 0, run: (args, context) => context.position },
  count: { min: 1, max: 1, run: ([nodes]) => nodeSet(nodes, 'count').length },
  'local-name': { min: 0, max: 1, run: (args, context) => firstNode(args, context, 'local-name')?.local ?? '' },
  'namespace-uri': {
    min: 0,
    max: 1,
    run: (args, context) => firstNode(args, context, 'namespace-uri')?.namespace ?? '',
  },
  name: { min: 0, max: 1, run: (args, context) => firstNode(args, context, 'name')?.name ?? '' },
  string: { min: 0, max: 1, run: text },
  concat: { min: 2, max: Infinity, run: (args) => args.map(toText).join('') },
  'starts-with': { min: 2, max: 2, run: ([a, b]) => toText(a).startsWith(toText(b)) },
  contains: { min: 2, max: 2, run: ([a, b]) => toText(a).includes(toText(b)) },
  'substring-before': {
    min: 2,
    max: 2,
    run: ([a, b]) => toText(a).slice(0, Math.max(0, toText(a).indexOf(toText(b)))),
  },
  'substring-after': {
    min: 2,
    max: 2,
    run([a, b]) {
      const at = toText(a).indexOf(toText(b));
      return at < 0 ? '' : toText(a).slice(at + toText(b).length);
    },
  },
  substring: { min: 2, max: 3, run: substring },
  'string-length': { min: 0, max: 1, run: (args, context) => [...text(args, context)].length },
  'normalize-space': {
    min: 0,
    max: 1,
    run: (args, context) =>
      text(args, context)
        .split(/[ \t\r\n]+/)
        .filter(Boolean)
        .join(' '),
  },
  translate: { min: 3, max: 3, run: translate },
  boolean: { min: 1, max: 1, run: ([value]) => toBoolean(value) },
  not: { min: 1, max: 1, run: ([value]) => !toBoolean(value) },
  true: { min: 0, max: 0, run: () => true },
  false: { min: 0, max: 0, run: () => false },
  lang: { min: 1, max: 1, run: language },
  number: { min: 0, max: 1, run: (args, context) => toNumber(args.length ? args[0] : [context.node]) },
  sum: { min: 1, max: 1, run: ([nodes]) => nodeSet(nodes, 'sum').reduce((sum, node) => sum + toNumber([node]), 0) },
  floor: { min: 1, max: 1, run: ([value]) => Math.floor(toNumber(value)) },
  ceiling: { min: 1, max: 1, run: ([value]) => Math.ceil(toNumber(value)) },
  round: { min: 1, max: 1, run: ([value]) => roundNumber(toNumber(value)) },
};

// ---- Axes. Each answers its nodes in the order of the axis: away from the context node.
const childrenOf = (node) => node.children ?? [];
function* descendants(node) {
  for (const child of childrenOf(node)) {
    yield child;
    yield* descendants(child);
  }
}
function* ancestors(node) {
  for (let parent = node.parent; parent; parent = parent.parent) yield parent;
}
function siblings(node, forward) {
  if (node.type === 'attribute' || !node.parent) return [];
  const all = node.parent.children,
    at = all.indexOf(node);
  return forward ? all.slice(at + 1) : all.slice(0, at).reverse();
}
function* following(node) {
  if (node.type === 'attribute') yield* descendants(node.parent);
  for (const base of [node.type === 'attribute' ? node.parent : node, ...ancestors(node)])
    for (const sibling of siblings(base, true)) {
      yield sibling;
      yield* descendants(sibling);
    }
}
function* preceding(node) {
  for (const base of [node.type === 'attribute' ? node.parent : node, ...ancestors(node)])
    for (const sibling of siblings(base, false)) yield* [sibling, ...descendants(sibling)].reverse();
}
const AXIS_NODES = {
  ancestor: ancestors,
  'ancestor-or-self': (node) => [node, ...ancestors(node)],
  attribute: (node) => (node.attributes ?? []).filter(({ declaration }) => !declaration),
  child: childrenOf,
  descendant: descendants,
  *'descendant-or-self'(node) {
    yield node;
    yield* descendants(node);
  },
  following,
  'following-sibling': (node) => siblings(node, true),
  parent: (node) => (node.parent ? [node.parent] : []),
  preceding,
  'preceding-sibling': (node) => siblings(node, false),
  self: (node) => [node],
};
function matches(node, axis, test) {
  if (test.type === 'node') return true;
  if (test.type === 'processing-instruction')
    return node.type === 'instruction' && (test.target === null || node.name === test.target);
  if (test.type !== 'name') return node.type === test.type;
  if (node.type !== (axis === 'attribute' ? 'attribute' : 'element')) return false;
  // A name without a prefix names a node without a namespace.
  return test.name === null || (node.local === test.name && !node.namespace);
}
const inDocumentOrder = (nodes) => [...new Set(nodes)].sort((a, b) => a.order - b.order);

class Evaluation {
  constructor() {
    this.visits = 0;
  }
  visit = (count = 1) => {
    this.visits += count;
    if (this.visits > MAX_VISITS) throw xmlFailure('The XPath expression visits too many nodes.');
  };
  value(node, context) {
    switch (node.kind) {
      case 'literal':
        return node.value;
      case 'root':
        return [rootOf(context.node)];
      case 'negate': {
        const value = toNumber(this.value(node.operand, context));
        return node.negative ? -value : value;
      }
      case 'union':
        return inDocumentOrder([
          ...nodeSet(this.value(node.left, context), '|'),
          ...nodeSet(this.value(node.right, context), '|'),
        ]);
      case 'filter':
        return this.filter(nodeSet(this.value(node.primary, context), '[]'), node.predicates);
      case 'path':
        return this.path(node, context);
      case 'call':
        return FUNCTIONS[node.name].run(
          node.args.map((arg) => this.value(arg, context)),
          context,
        );
      default:
        return this.binary(node, context);
    }
  }
  binary({ operator, left, right }, context) {
    const a = this.value(left, context);
    if (operator === 'or') return toBoolean(a) || toBoolean(this.value(right, context));
    if (operator === 'and') return toBoolean(a) && toBoolean(this.value(right, context));
    const b = this.value(right, context);
    if (Object.hasOwn(COMPARE, operator)) return compareValues(operator, a, b, this.visit);
    return calculate(operator, toNumber(a), toNumber(b));
  }
  path({ start, steps }, context) {
    let nodes = start ? nodeSet(this.value(start, context), '/') : [context.node];
    for (const step of steps) nodes = inDocumentOrder(nodes.flatMap((node) => this.step(node, step)));
    return nodes;
  }
  step(node, { axis, test, predicates }) {
    const found = [];
    for (const candidate of AXIS_NODES[axis](node)) {
      this.visit();
      if (matches(candidate, axis, test)) found.push(candidate);
    }
    return this.filter(found, predicates);
  }
  // A predicate with a number keeps the node at that position.
  filter(nodes, predicates) {
    let kept = nodes;
    for (const predicate of predicates) {
      const size = kept.length;
      this.visit(size);
      kept = kept.filter((node, index) => {
        const value = this.value(predicate, { node, position: index + 1, size });
        return typeof value === 'number' ? value === index + 1 : toBoolean(value);
      });
    }
    return kept;
  }
}
const rootOf = (node) => (node.parent ? rootOf(node.parent) : node);

/** The value of an XPath expression over a document: nodes in document order, a string, a number or a boolean. */
export function evaluateXPath(document, source) {
  const evaluation = new Evaluation();
  return evaluation.value(new Parser(source).parse(), { node: document, position: 1, size: 1 });
}
