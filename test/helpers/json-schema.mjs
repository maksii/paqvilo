// Test-only: the part of JSON Schema draft-07 that schemas/*.schema.json use. An unknown keyword is an error of the
// test, so a schema can never rely on a check that this file does not make.
const NAMES = new Set(['$schema', 'title', 'description', 'deprecated', 'definitions']);
const typeName = (value) => {
  if (value === null) return 'null';
  return Array.isArray(value) ? 'array' : typeof value;
};
const isMap = (value) => typeName(value) === 'object';
const hasType = (value, type) => (type === 'integer' ? Number.isInteger(value) : typeName(value) === type);
const number = (check) => (limit, value) => typeof value !== 'number' || check(value, limit);
const list = (check) => (limit, value) => !Array.isArray(value) || check(value.length, limit);

const CHECKS = {
  type: (types, value) => [types].flat().some((type) => hasType(value, type)),
  enum: (values, value) => values.includes(value),
  pattern: (source, value) => typeof value !== 'string' || new RegExp(source, 'u').test(value),
  maxLength: (limit, value) => typeof value !== 'string' || value.length <= limit,
  minimum: number((value, limit) => value >= limit),
  maximum: number((value, limit) => value <= limit),
  minItems: list((length, limit) => length >= limit),
  maxItems: list((length, limit) => length <= limit),
  required: (keys, value) => !isMap(value) || keys.every((key) => Object.hasOwn(value, key)),
};
const NESTED = new Set([
  '$ref',
  'anyOf',
  'properties',
  'patternProperties',
  'propertyNames',
  'additionalProperties',
  'items',
]);
const nothing = () => {};

/**
 * The errors of `value` against `shape`, a part of `document`; empty when it is valid. A member with the value
 * undefined only has to have a known name. `visit({ shape, value, parent, key, at })` is called for every part of a
 * valid value with the shape that accepted it; `follow(name)` tells whether the parts behind a `$ref` are visited too.
 */
export function schemaErrors(document, shape, value, { visit = nothing, follow = () => true } = {}) {
  const inspect = (current, item, place, report) => {
    if (current.$ref) {
      const name = current.$ref.replace('#/definitions/', '');
      return inspect(document.definitions[name], item, place, follow(name) ? report : nothing);
    }
    for (const keyword of Object.keys(current))
      if (!Object.hasOwn(CHECKS, keyword) && !NESTED.has(keyword) && !NAMES.has(keyword))
        throw new Error(`test/helpers/json-schema.mjs does not know the keyword ${keyword}`);
    const failed = Object.keys(CHECKS).filter(
      (keyword) => Object.hasOwn(current, keyword) && !CHECKS[keyword](current[keyword], item),
    );
    if (failed.length) return [`${place.at || '(root)'}: ${failed.join(', ')}`];
    report({ shape: current, value: item, ...place });
    if (current.anyOf) return alternatives(current.anyOf, item, place, report);
    if (Array.isArray(item) && current.items)
      return item.flatMap((entry, key) =>
        inspect(current.items, entry, { parent: item, key, at: `${place.at}[${key}]` }, report),
      );
    return isMap(item) ? members(current, item, place.at, report) : [];
  };
  const alternatives = (shapes, item, place, report) => {
    const results = shapes.map((alternative) => inspect(alternative, item, place, nothing));
    const match = results.findIndex((errors) => !errors.length);
    return match < 0 ? results.flat() : inspect(shapes[match], item, place, report);
  };
  const members = (current, item, at, report) => {
    const { properties = {}, patternProperties = {}, propertyNames = {}, additionalProperties = {} } = current;
    return Object.entries(item).flatMap(([key, entry]) => {
      // No mapping of the schemas has two patterns, or a name and a pattern, that match one key.
      const matching = Object.keys(patternProperties).find((source) => new RegExp(source, 'u').test(key));
      const known = Object.hasOwn(properties, key);
      if (!known && !matching && additionalProperties === false) return [`${at}.${key}: unknown key`];
      const name = inspect(propertyNames, key, { at: `${at}.${key}: key` }, nothing);
      if (name.length || entry === undefined) return name;
      const next = known ? properties[key] : (patternProperties[matching] ?? additionalProperties);
      return inspect(next, entry, { parent: item, key, at: `${at}.${key}` }, report);
    });
  };
  return inspect(shape, value, { parent: null, key: null, at: '' }, visit);
}
