// Bounded JSON Schema validation for imported flow inputs and ParseJson actions.
// This is a local subset, not a general schema resolver or code generator.
import { DataError } from './data-error.mjs';
import { isExactNumeric, decimalParts, compareNumeric } from './exact-numeric.mjs';
import { flowTypeName } from './flow-template-errors.mjs';

const own = (value, key) => value != null && Object.hasOwn(value, key);
const map = (value) => value && typeof value === 'object' && !Array.isArray(value) && !isExactNumeric(value);
const types = new Set(['null', 'boolean', 'string', 'number', 'integer', 'array', 'object']);
const combinations = ['allOf', 'anyOf', 'oneOf'];
const unsupportedKeywords = new Set([
  '$ref',
  '$dynamicRef',
  '$recursiveRef',
  'not',
  'if',
  'then',
  'else',
  'const',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minLength',
  'maxLength',
  'pattern',
  'minItems',
  'maxItems',
  'uniqueItems',
  'contains',
  'minContains',
  'maxContains',
  'prefixItems',
  'additionalItems',
  'minProperties',
  'maxProperties',
  'patternProperties',
  'propertyNames',
  'dependencies',
  'dependentRequired',
  'dependentSchemas',
  'unevaluatedItems',
  'unevaluatedProperties',
]);
const unsupported = (message) => {
  throw new DataError(message, 501, 'LocalFlowUnsupported');
};
const WORK_LIMIT = 10_000,
  WORK_PER_ENTRY = 1000,
  MAX_WORK = 1_000_000;
// The evaluation checks a value may use: a list of rows needs more than one small object, so each object and array inside the
// value adds to the limit. The schema traversal keeps the fixed limit, since a schema does not grow with its data.
function evaluationLimit(value) {
  const open = [value];
  let limit = WORK_LIMIT - WORK_PER_ENTRY;
  while (open.length && limit < MAX_WORK) {
    const current = open.pop();
    if (!Array.isArray(current) && !map(current)) continue;
    limit += WORK_PER_ENTRY;
    for (const child of Object.values(current)) if (child && typeof child === 'object') open.push(child);
  }
  return Math.min(Math.max(limit, WORK_LIMIT), MAX_WORK);
}
const bounded = (depth, state, kind, count = 1) => {
  if (depth > 32) unsupported('The cloud-flow input schema exceeds the local nesting limit.');
  state[kind] += count;
  if (state[kind] <= WORK_LIMIT) return;
  if (kind === 'schemas')
    unsupported(
      `The cloud-flow input schema exceeds the local validation work limit of ${WORK_LIMIT} schema traversal checks.`,
    );
  state.limit ??= evaluationLimit(state.value);
  if (state.checks > state.limit)
    unsupported(
      `The cloud-flow input exceeds the local validation work limit of ${state.limit} evaluation checks for its size.`,
    );
};

/** Keyword and limit checks of a schema; they fail for an unsupported schema whatever the body is. */
export function inspectSchema(schema, depth, state) {
  bounded(depth, state, 'schemas');
  if (typeof schema === 'boolean') return;
  if (!map(schema)) unsupported('A cloud-flow schema must be an object or boolean.');
  const keywords = Object.keys(schema);
  bounded(depth, state, 'schemas', keywords.length);
  inspectKeywords(keywords);
  if (own(schema, 'type')) {
    const declared = Array.isArray(schema.type) ? schema.type : [schema.type];
    bounded(depth, state, 'schemas', declared.length);
    if (!declared.length || declared.some((type) => !types.has(type)))
      unsupported('Cloud-flow schema type must name supported JSON types.');
  }
  inspectEnumAndRequired(schema, depth, state);
  if (own(schema, 'properties')) {
    if (!map(schema.properties)) unsupported('Cloud-flow schema properties must be an object.');
    for (const child of Object.values(schema.properties)) inspectSchema(child, depth + 1, state);
  }
  inspectChildSchemas(schema, depth, state);
  inspectCombinations(schema, depth, state);
}

function inspectKeywords(keywords) {
  for (const key of keywords)
    if (unsupportedKeywords.has(key)) unsupported('Unsupported cloud-flow schema keyword: ' + key);
}

function inspectEnumAndRequired(schema, depth, state) {
  if (own(schema, 'enum') && (!Array.isArray(schema.enum) || !schema.enum.length))
    unsupported('Cloud-flow schema enum must be a nonempty array.');
  if (!own(schema, 'required')) return;
  if (!Array.isArray(schema.required)) unsupported('Cloud-flow schema required must be an array of property names.');
  bounded(depth, state, 'schemas', schema.required.length);
  if (schema.required.some((name) => typeof name !== 'string'))
    unsupported('Cloud-flow schema required must be an array of property names.');
}

function inspectChildSchemas(schema, depth, state) {
  for (const keyword of ['items', 'additionalProperties'])
    if (own(schema, keyword)) inspectSchema(schema[keyword], depth + 1, state);
}

function inspectCombinations(schema, depth, state) {
  for (const keyword of combinations) {
    if (!own(schema, keyword)) continue;
    const branches = schema[keyword];
    if (!Array.isArray(branches) || !branches.length)
      unsupported('Cloud-flow schema ' + keyword + ' must be a nonempty array of schemas.');
    for (const branch of branches) inspectSchema(branch, depth + 1, state);
  }
}

function equalValue(a, b, depth, state) {
  bounded(depth, state, 'checks');
  if (isExactNumeric(a) || isExactNumeric(b))
    return (
      (isExactNumeric(a) || typeof a === 'number') &&
      (isExactNumeric(b) || typeof b === 'number') &&
      compareNumeric(a, b) === 0
    );
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && a.length !== b.length) return false;
  const keys = Object.keys(a),
    other = Object.keys(b);
  bounded(depth, state, 'checks', keys.length + other.length);
  return (
    keys.length === other.length && keys.every((key) => own(b, key) && equalValue(a[key], b[key], depth + 1, state))
  );
}

// The mismatch of a schema branch, which only its combination reads: one error, so that many rows do not each build another.
const BRANCH_MISMATCH = new DataError('The value does not match this schema branch.', 400, 'InvalidRequest');
function validate(value, schema, name, depth, state) {
  bounded(depth, state, 'checks');
  const invalid = (message, errorType) => {
    if (state.branches) throw BRANCH_MISMATCH;
    const error = new DataError(`Cloud-flow input ${name} ${message}.`, 400, 'InvalidRequest');
    // What a ParseJson reports about the mismatch (schemaErrors).
    Object.defineProperty(error, 'mismatch', { value: { value, schema, name, errorType }, enumerable: false });
    throw error;
  };
  if (schema === true) return;
  if (schema === false) invalid('is rejected by a false schema', 'valid');
  const matches = (type) => {
    if (type === 'null') return value === null;
    if (type === 'array') return Array.isArray(value);
    if (type === 'object') return Boolean(map(value));
    if (type === 'integer')
      return Number.isInteger(value) || (isExactNumeric(value) && decimalParts(value).scale === 0);
    if (type === 'number') return (typeof value === 'number' && Number.isFinite(value)) || isExactNumeric(value);
    return typeof value === type;
  };
  if (schema.type && ![schema.type].flat().some(matches)) invalid('has an invalid type', 'type');
  if (schema.enum && !schema.enum.some((entry) => equalValue(entry, value, depth, state)))
    invalid('is not an allowed value', 'enum');
  validateCombinations(value, schema, name, depth, state, invalid);
  if (map(value)) validateObject(value, schema, name, depth, state, invalid);
  if (Array.isArray(value) && own(schema, 'items')) validateArray(value, schema.items, name, depth, state);
}

function validateCombinations(value, schema, name, depth, state, invalid) {
  for (const keyword of combinations) {
    if (!own(schema, keyword)) continue;
    validateCombination(value, keyword, schema, name, depth, state, invalid);
  }
}

function validateCombination(value, keyword, schema, name, depth, state, invalid) {
  let matching = 0;
  state.branches++;
  for (const branch of schema[keyword]) {
    try {
      validate(value, branch, name, depth + 1, state);
      matching++;
    } catch (error) {
      if (error !== BRANCH_MISMATCH) throw error;
    }
  }
  state.branches--;
  if (
    (keyword === 'allOf' && matching !== schema[keyword].length) ||
    (keyword === 'anyOf' && matching === 0) ||
    (keyword === 'oneOf' && matching !== 1)
  )
    invalid('does not satisfy ' + keyword, keyword);
}

function validateObject(value, schema, name, depth, state, invalid) {
  const required = schema.required ?? [],
    entries = Object.entries(value);
  bounded(depth, state, 'checks', required.length + entries.length);
  for (const key of required) if (!own(value, key)) invalid('is missing required property ' + key, 'required');
  for (const [key, child] of entries) {
    if (own(schema.properties, key)) validate(child, schema.properties[key], name + '.' + key, depth + 1, state);
    else if (schema.additionalProperties === false)
      invalid('contains undeclared property ' + key, 'additionalProperties');
    else if (own(schema, 'additionalProperties'))
      validate(child, schema.additionalProperties, name + '.' + key, depth + 1, state);
  }
}

function validateArray(value, items, name, depth, state) {
  value.forEach((child, index) => validate(child, items, name + '[' + index + ']', depth + 1, state));
}

// The place of a schema inside `root`, as a JSON pointer; null when it is not there.
function schemaPointer(root, schema, pointer = '#') {
  if (root === schema) return pointer;
  if (!root || typeof root !== 'object') return null;
  for (const [key, child] of Object.entries(root)) {
    const found = schemaPointer(child, schema, pointer + '/' + key);
    if (found) return found;
  }
  return null;
}
const jsonTypeName = (value) => {
  const type = flowTypeName(value);
  return type === 'Float' ? 'Number' : type;
};
/** The `errors` output of a ParseJson for a failure of validateFlowInput: the first mismatch. The text of a wrong type is
 * recorded (hosted flows, 2026-12-23, two runs); any other mismatch keeps the local text. */
export function schemaErrors(error, root) {
  const { value, schema, name, errorType } = error.mismatch,
    expected = [schema.type].flat().map((type) => String(type).charAt(0).toUpperCase() + String(type).slice(1));
  return [
    {
      message:
        errorType === 'type'
          ? `Invalid type. Expected ${expected.join(', ')} but got ${jsonTypeName(value)}.`
          : error.message,
      lineNumber: 0,
      linePosition: 0,
      path: name.replace(/^content\.?/, ''),
      value,
      schemaId: schemaPointer(root, schema),
      errorType,
      childErrors: [],
    },
  ];
}

export function validateFlowInput(value, schema = {}, name = 'body', depth = 0) {
  const state = { schemas: 0, checks: 0, limit: null, branches: 0, value };
  inspectSchema(schema, depth, state);
  validate(value, schema, name, depth, state);
}
