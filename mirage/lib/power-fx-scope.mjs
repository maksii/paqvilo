import { DataError } from './data-error.mjs';
import { placeRow } from './power-fx-rows.mjs';
import {
  ErrorKind,
  FxError,
  fxError,
  FxEnum,
  FxUntyped,
  FxRecordRef,
  FxDataSource,
  ALIASES,
  isBlank,
  isRecord,
  readAll,
} from './power-fx-values.mjs';
export class FxNameError extends DataError {
  constructor(name, span = null) {
    super(`Name isn't valid. '${name}' isn't recognized.`, 400, 'PowerFxNameUnknown', { name, span });
  }
}

// The record that holds the value a name reads, for a write that replaces it: { record, name }, or null when the name is
// not a stored value (a row itself, a control, a data source).
export function nameOwner(fx, { name, global }) {
  if (!global) {
    const scopes = fx.scopes.toReversed();
    const scope = scopes.find((candidate) => scopeOwner(candidate, name) || candidate.name === name);
    if (scope) return scopeOwner(scope, name);
    if (fx.host.scope && field(fx.host.scope, name) !== MISSING) return storedField(fx.host.scope, name);
  }
  for (const record of [fx.host.context, fx.host.variables])
    if (record && Object.hasOwn(record, name)) return { record, name };
  return null;
}

// A With or ForAll scope holds the name as a variable of the scope or as a column of its record.
function scopeOwner(scope, name) {
  if (scope.vars) return Object.hasOwn(scope.vars, name) ? { record: scope.vars, name } : null;
  const column = scope.name !== name && scope.record !== undefined && field(scope.record, name) !== MISSING;
  return column ? storedField(scope.record, name) : null;
}
function storedField(owner, name) {
  const record = owner instanceof FxRecordRef ? owner.record : owner;
  return { record, name: fieldName(record, name) };
}

export const MISSING = Symbol('missing');
// A record field by name, then case-insensitively, then by display-name alias; MISSING when the record has none.
export function field(record, name) {
  if (record instanceof FxRecordRef) record = record.record;
  if (!isRecord(record)) return MISSING;
  if (Object.hasOwn(record, name)) return record[name];
  const alias = record[ALIASES]?.get(name) ?? record[ALIASES]?.get(name.toLowerCase());
  if (alias) return Object.hasOwn(record, alias) ? record[alias] : null;
  return MISSING;
}
export const fieldName = (record, name) => {
  if (!isRecord(record) || Object.hasOwn(record, name)) return name;
  return record[ALIASES]?.get(name) ?? record[ALIASES]?.get(name.toLowerCase()) ?? name;
};

// Property selection on a value: a record field (blank when absent), a related record's field, an untyped object's
// property, a table column (a single-column table of that name).
export function member(fx, value, name) {
  if (value instanceof FxEnum) {
    const key = name.toLowerCase();
    if (!value.entries.has(key)) throw new FxNameError(`${value.name}.${name}`);
    return value.entries.get(key);
  }
  if (value instanceof FxError || isBlank(value)) return value ?? null;
  if (value instanceof FxRecordRef) return member(fx, value.record, name);
  if (value instanceof FxUntyped) {
    const raw = value.raw;
    return raw !== null &&
      typeof raw === 'object' &&
      !Array.isArray(raw) &&
      Object.hasOwn(raw, name) &&
      raw[name] !== null
      ? new FxUntyped(raw[name])
      : null;
  }
  if (value instanceof FxDataSource) value = readAll(fx, value, 'property selection');
  if (Array.isArray(value)) return value.map((row) => ({ [name]: member(fx, row, name) }));
  if (isRecord(value)) {
    const found = field(value, name);
    return found === MISSING ? (fx?.host?.rowMember?.(value, name) ?? null) : found;
  }
  return fxError(ErrorKind.InvalidArgument, `The value has no property '${name}'.`);
}

// The value of a table's item: a record written out there (`{...}`) keeps its place in the formula as the row's identity.
export function evaluateRow(fx, item) {
  const value = fx.ev(item);
  return item.t === 'rec' ? placeRow(value, item.at) : value;
}
