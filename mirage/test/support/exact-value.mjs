// A value as text can hold it, so that two states compare exactly.
import { types } from 'node:util';

/**
 * `value` with its type, its own keys in their order and the kinds JSON does not keep (undefined, -0, a bigint, a Date,
 * a Map, a typed array, the holes and extra keys of an array). Two values are the same when their results are deeply
 * equal.
 */
export function exact(value) {
  if (value === undefined) return ['undefined'];
  if (typeof value === 'number') return Object.is(value, -0) ? ['-0'] : ['number', String(value)];
  if (typeof value === 'bigint') return ['bigint', String(value)];
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return ['Date', value.toISOString()];
  if (value instanceof Map) return ['Map', [...value].map(([key, item]) => [exact(key), exact(item)])];
  if (types.isTypedArray(value)) return [value.constructor.name, [...value]];
  if (Array.isArray(value)) return ['Array', value.length, Object.keys(value).map((key) => [key, exact(value[key])])];
  return ['Object', Object.keys(value).map((key) => [key, exact(value[key])])];
}
