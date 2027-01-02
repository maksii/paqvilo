// The keys of a declarative rule (a `plugins` entry of a preset, dataset or state). A key no code reads changes nothing, so
// it is reported (RULE_KEY_UNKNOWN) with the key it was probably meant to be. mirage/docs/data-packs.md lists the keys.
import { closeMatches } from './close-matches.mjs';

/** The operators the store evaluates itself (data.mjs evaluatePluginOperator); a pack adds others. */
export const RULE_OPERATORS = Object.freeze([
  'concat',
  'coalesce',
  'lower',
  'upper',
  'sum',
  'multiply',
  'uuid',
  'sequence',
  'now',
  'split',
  'join',
  'length',
  'lookup',
  'find',
  'findMany',
  'related',
  'reference',
]);

// `description` is for the reader of the rule.
const RULE = [
  'id',
  'name',
  'description',
  'entity',
  'enabled',
  'operations',
  'when',
  'validate',
  'values',
  'defaults',
  'set',
  'secondary',
  'pluginSteps',
  'after',
];
const VALIDATION = ['field', 'required', 'pattern', 'min', 'max', 'oneOf', 'assert', 'unique', 'message', 'innerCode'];
const ACTION = ['foreach', 'entity', 'operation', 'match', 'requireMatch'];
const ROW_ACTION = [...ACTION, 'set'];
const FILE_ACTION = [...ACTION, 'column', 'fileName', 'contentType', 'content', 'contentBase64'];
const FILE_OPERATIONS = new Set(['uploadFile', 'deleteFile']);

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function* unread(value, names, path = '') {
  for (const key of Object.keys(value)) if (!names.includes(key)) yield { key, path: path + key, names };
}

// An expression: `{ literal }` answers its value as it is, and an operator of a pack reads what it likes from its own.
function* expressionKeys(value, path) {
  if (!isObject(value)) return;
  if (Object.hasOwn(value, 'literal')) {
    yield* unread(value, ['literal'], `${path}.`);
    return;
  }
  if (RULE_OPERATORS.includes(value.op)) {
    const matching = value.op === 'find' || value.op === 'findMany';
    yield* unread(value, matching ? ['op', 'args', 'match'] : ['op', 'args'], `${path}.`);
    if (matching) yield* columnKeys(value.match, `${path}.match`);
  }
  yield* listKeys(value.args, `${path}.args`, expressionKeys);
}
// The keys of `set`, `defaults` and `match` are column names, those of `values` the rule's own names; their values are expressions.
function* columnKeys(columns, path) {
  if (isObject(columns))
    for (const [name, value] of Object.entries(columns)) yield* expressionKeys(value, `${path}.${name}`);
}
function* listKeys(list, path, keysOf) {
  if (Array.isArray(list)) for (const [index, value] of list.entries()) yield* keysOf(value, `${path}[${index}]`);
}
function* validationKeys(validation, path) {
  if (isObject(validation)) yield* unread(validation, VALIDATION, `${path}.`);
}
function* actionKeys(action, path) {
  if (!isObject(action)) return;
  const file = FILE_OPERATIONS.has(action.operation);
  yield* unread(action, file ? FILE_ACTION : ROW_ACTION, `${path}.`);
  for (const name of ['foreach', 'fileName', 'contentType', 'content', 'contentBase64'])
    yield* expressionKeys(action[name], `${path}.${name}`);
  yield* columnKeys(action.match, `${path}.match`);
  yield* columnKeys(action.set, `${path}.set`);
}
function* ruleKeys(rule) {
  yield* unread(rule, RULE);
  if (isObject(rule.after)) yield* unread(rule.after, ['delayMs'], 'after.');
  yield* listKeys(rule.validate, 'validate', validationKeys);
  yield* columnKeys(rule.values, 'values');
  yield* columnKeys(rule.defaults, 'defaults');
  yield* columnKeys(rule.set, 'set');
  yield* listKeys(rule.secondary, 'secondary', actionKeys);
}

/**
 * One RULE_KEY_UNKNOWN warning per key of `rules` that nothing reads: { code, severity, pack, rule, key, path, nearest,
 * message }. `packOf(rule)` names the data pack the rule came from, or null.
 */
export function unknownRuleKeys(rules = [], packOf = () => null) {
  return rules.filter(isObject).flatMap((rule) =>
    [...ruleKeys(rule)].map(({ key, path, names }) => {
      const [nearest = null] = closeMatches(key, names);
      const pack = packOf(rule);
      const id = rule.id ?? rule.name ?? null;
      const owner = pack ? ` of data pack ${pack}` : '';
      const meant = nearest ? ` Did you mean ${nearest}?` : '';
      return {
        code: 'RULE_KEY_UNKNOWN',
        severity: 'warning',
        pack,
        rule: id,
        key,
        path,
        nearest,
        message: `Rule ${id ?? '(no ID)'}${owner} has the key ${path}, which nothing reads; it is ignored.${meant}`,
      };
    }),
  );
}
