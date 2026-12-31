// Conversion of a written column value under the store, portal or direct Dataverse reader's rules.
import { DataError } from './data-error.mjs';
import { floatParameterError } from './dataverse-condition-checks.mjs';
import { parseDataverseDecimalString } from './dataverse-decimal-input.mjs';
import { displayDouble } from './dataverse-json-reader.mjs';
import { attachDataverseReaderDetails } from './dataverse-reader-details.mjs';
import {
  fieldKind,
  GUID_PATTERN,
  isDateOnlyField,
  isoUtc,
  parseDateValue,
  dateTimeRangeError,
} from './dataverse-values.mjs';
import { isExactNumeric, exactNumeric, decimalParts, compareNumeric, roundNumeric } from './exact-numeric.mjs';
import { attachODataReaderDetails, odataConversionDetails } from './webapi-error-details.mjs';

function numericTypeName(kind) {
  if (kind === 'money') return 'Microsoft.Xrm.Sdk.Money';
  return kind === 'double' ? 'System.Double' : 'System.Decimal';
}
/** The column's imported MinValue/MaxValue bound a numeric write (Dataverse validation). */
// A refused number as the service prints it. A whole decimal written as a fraction or with an exponent keeps one decimal.
function boundText(value, kind, lexeme) {
  if (kind === 'double') return displayDouble(Number(isExactNumeric(value) ? value.value : value));
  const text = String(isExactNumeric(value) ? value.value : value);
  return kind !== 'integer' && /[.e]/i.test(lexeme ?? '') && /^-?\d+$/.test(text) ? `${text}.0` : text;
}
/** A limit as the platform prints it: 1E-12 (recorded for the exchange rate of a currency). */
const limitText = (limit) => String(limit ?? '').replace('e', 'E');
// The range of a float, decimal or currency column whose definition states no bound: the range that the platform supports
// for the type, which no column of the type exceeds (Microsoft.Xrm.Sdk.Metadata.DoubleAttributeMetadata,
// DecimalAttributeMetadata and MoneyAttributeMetadata, MinSupportedValue and MaxSupportedValue). The supported range of a
// whole number and of a big integer is that of Edm.Int32 and Edm.Int64, which the conversion of the value refuses.
const SUPPORTED_RANGE = {
  double: [-100000000000, 100000000000],
  decimal: [-100000000000, 100000000000],
  money: [-922337203685477, 922337203685477],
};
// A currency value is outside the supported range from the next whole unit on: the service takes 922337203685477.5807 and
// stores 922337203685477.63, above the limit the type documents (live December 2026, exact-json-bodies.test.mjs).
const MONEY_FIRST_OUTSIDE = ['-922337203685478', '922337203685478'];
// The first number beyond System.Decimal: no decimal or currency value is as large.
const BEYOND_DECIMAL = 2 ** 96;
const boundsOf = (definition, kind) => {
  const supported = SUPPORTED_RANGE[kind];
  return supported
    ? [definition.minValue ?? supported[0], definition.maxValue ?? supported[1]]
    : [definition.minValue, definition.maxValue];
};
const COLUMN_LIMITS = ['minValue', 'maxValue', 'maxLength', 'precision'];
/** The definition with the limits a write is checked by. A column that the metadata API made or changed keeps its range,
 * length and decimals in its column facts (dataverse-metadata-tables.mjs columnFrom and updateColumnLimits). */
export function withColumnLimits(definition) {
  const facts = definition?.columnMetadata;
  if (facts?.isManaged !== false || facts.isCustomizable !== true) return definition;
  const limits = COLUMN_LIMITS.filter((name) => facts[name] != null && facts[name] !== definition[name]);
  if (!limits.length) return definition;
  return { ...definition, ...Object.fromEntries(limits.map((name) => [name, facts[name]])) };
}
function assertBounds(value, definition, code, innerCode, { entity, attribute, kind, options }) {
  const [minValue, maxValue] = boundsOf(definition, kind);
  const min = Number(minValue),
    max = Number(maxValue);
  // A float is compared as the double it is: one outside the exact-number representation (1e200) still has an order.
  const double = kind === 'double' && typeof value === 'number';
  // The supported range of a currency bounds its whole units (MONEY_FIRST_OUTSIDE); a declared bound is exact.
  const below = (limit) =>
    kind === 'money' && definition.minValue == null
      ? compareNumeric(value, MONEY_FIRST_OUTSIDE[0]) <= 0
      : compareNumeric(value, limit) < 0;
  const above = (limit) =>
    kind === 'money' && definition.maxValue == null
      ? compareNumeric(value, MONEY_FIRST_OUTSIDE[1]) >= 0
      : compareNumeric(value, limit) > 0;
  if (
    (minValue != null && Number.isFinite(min) && (double ? value < min : below(minValue))) ||
    (maxValue != null && Number.isFinite(max) && (double ? value > max : above(maxValue)))
  ) {
    const text = boundText(value, kind, options?.dataverseHttpReader?.numberLexemeFor?.(attribute, value));
    const message =
      kind === 'integer'
        ? `A validation error occurred. The value ${text} of '${attribute}' on record of type '${entity}' is outside the valid range. Minimum Value: ${minValue ?? ''}, Maximum value: ${maxValue ?? ''}`
        : `A validation error occurred for ${entity}.${attribute}. The value ${text} of type ${numericTypeName(kind)} is outside the valid range(${limitText(minValue)} to ${limitText(maxValue)}).`;
    throw new DataError(message, 400, code, {
      innerCode,
      minValue: minValue ?? null,
      maxValue: maxValue ?? null,
    });
  }
}
/** A choice write must be one of the column's exported options (PicklistValueOutOfRange). */
function assertOption(value, definition, { entity, attribute }) {
  const options = Array.isArray(definition.options) ? definition.options : [];
  if (
    definition.optionSetOpen !== true &&
    options.length &&
    !options.some((option) => Number(option?.value) === value)
  ) {
    if (['state', 'status'].includes(String(definition.dataverseType ?? definition.type ?? '').toLowerCase()))
      throw new DataError(
        'State code is invalid or state code is valid but status code is invalid for a specified state code.',
        400,
        'InvalidStateCodeStatusCode',
        { innerCode: '0x80048408' },
      );
    throw new DataError(
      `A validation error occurred. The value ${value} of '${attribute}' on record of type '${entity}' is outside the valid range. Accepted Values: ${options.map((option) => option.value).join(',')}`,
      400,
      'PicklistValueOutOfRange',
      { innerCode: '0x8004431a', value },
    );
  }
}
/** Validate and normalise one Web API column value from its Dataverse type. */
export function coerceValue(entity, attribute, value, definition, options = {}) {
  const kind = fieldKind(definition);
  if (
    isExactNumeric(value) &&
    !['integer', 'decimal', 'money', 'double'].includes(kind) &&
    !options.dataverseHttpReader
  )
    throw new DataError(
      'An exact numeric value cannot be stored in nonnumeric column ' + entity + '.' + attribute,
      400,
      'InvalidValue',
      { innerCode: '0x80048d19' },
    );
  // An exact numeric echoes the literal the client sent (its digits), never the internal marker object.
  let literal;
  if (isExactNumeric(value)) literal = value.value;
  else if (typeof value === 'object') literal = JSON.stringify(value);
  else literal = String(value);
  const originalValue = value;
  const conversion = (type) =>
    attachDataverseReaderDetails(
      attachODataReaderDetails(
        new DataError(`Cannot convert the literal '${literal}' to the expected type '${type}'.`, 400, 'InvalidValue', {
          innerCode: '0x80048d19',
        }),
        options.odataErrorDetails ? odataConversionDetails(originalValue, type, attribute, options) : null,
      ),
      originalValue,
      attribute,
      options.dataverseHttpReader,
      type,
    );
  validateHttpExactNumeric(entity, attribute, value, kind, definition, options, conversion);
  value = coerceHttpDecimalInput(value, kind, options, conversion);
  return coerceByKind(kind, entity, attribute, value, definition, options, conversion);
}

function validateHttpExactNumeric(entity, attribute, value, kind, definition, options, conversion) {
  if (
    !isExactNumeric(value) ||
    ['integer', 'decimal', 'money', 'double'].includes(kind) ||
    !options.dataverseHttpReader
  )
    return;
  const expected = httpExactNumericType(kind, definition);
  if (expected) throw conversion(expected);
  throw new DataError(
    'An exact numeric value cannot be stored in nonnumeric column ' + entity + '.' + attribute,
    400,
    'InvalidValue',
    { innerCode: '0x80048d19' },
  );
}

function httpExactNumericType(kind, definition) {
  if (kind === 'string' || kind === 'multichoice') return 'Edm.String';
  if (kind === 'boolean') return 'Edm.Boolean';
  if (kind === 'choice') return 'Edm.Int32';
  if (kind === 'datetime') return isDateOnlyField(definition) ? 'Edm.Date' : 'Edm.DateTimeOffset';
  return null;
}

function coerceHttpDecimalInput(value, kind, options, conversion) {
  if (!options.dataverseHttpReader || !['decimal', 'money'].includes(kind)) return value;
  // A body the Web API payload reader converted has had its spellings checked there (dataverse-records.mjs readPayload).
  if (options.dataverseHttpReader.decimalsRead && typeof value !== 'string') return value;
  const compatible = options.dataverseHttpReader.ieee754Compatible === true;
  if (typeof value === 'string') {
    if (!compatible) throw conversion('Edm.Decimal');
    const parsed = parseDataverseDecimalString(value);
    if (parsed === null) throw conversion('Edm.Decimal');
    return parsed;
  }
  if (compatible && (typeof value === 'number' || isExactNumeric(value))) throw conversion('Edm.Decimal');
  return value;
}

function coerceByKind(kind, entity, attribute, value, definition, options, conversion) {
  switch (kind) {
    case 'string':
      return coerceString(entity, attribute, value, definition, options, conversion);
    case 'integer':
      return coerceInteger(entity, attribute, value, definition, kind, conversion);
    case 'decimal':
    case 'money':
    case 'double':
      return coerceDecimal(entity, attribute, value, definition, kind, options, conversion);
    case 'boolean':
      return coerceBoolean(value, conversion);
    case 'choice':
      return coerceChoice(entity, attribute, value, definition, options, conversion);
    case 'multichoice':
      return coerceMultiChoice(entity, attribute, value, definition, options, conversion);
    case 'datetime':
      return coerceDateTime(value, definition, options, conversion);
    case 'guid':
      if (typeof value !== 'string' || !GUID_PATTERN.test(value)) throw conversion('Edm.Guid');
      return value.toLowerCase();
    default:
      return value;
  }
}

// The characters XML 1.0 has no place for.
// eslint-disable-next-line no-control-regex -- Text with these bytes is refused, as the platform does.
const XML_INVALID = /[\0-\x08\v\f\x0E-\x1F\uFFFE\uFFFF]/; // NOSONAR: control characters are what this finds
/** What the platform's XML writer says of the first character it cannot write, or null. */
export function xmlCharacterProblem(text) {
  const found = XML_INVALID.exec(text)?.[0];
  if (!found) return null;
  const code = found.codePointAt(0).toString(16).toUpperCase().padStart(2, '0');
  return `'${found === '\u0000' ? '.' : found}', hexadecimal value 0x${code}, is an invalid character.`;
}
function coerceString(entity, attribute, value, definition, options, conversion) {
  if (typeof value !== 'string') throw conversion('Edm.String');
  const cause = options.dataverseWebApi && xmlCharacterProblem(value);
  if (cause) {
    // An Upsert hands its Target to the RetrieveMultiple steps of its existence check; writing it out for them fails first.
    // Without such a step the column rule answers (live 2026-12-17, both ways).
    if (options.upsertReadSteps) {
      const message = `System.ArgumentException: ${cause}`;
      throw new DataError(message, 400, 'InvalidValue', {
        innerCode: '0x80040216',
        cdsAnnotations: { 'Microsoft.PowerApps.CDS.InnerError.Message': message },
      });
    }
    // The Upsert refuses it before any step of the write (live 2026-12-17 values.text.5.patch).
    throw new DataError(`Invalid character in field '${attribute}': ${cause}`, 400, 'InvalidValue', {
      innerCode: '0x80040278',
      ...(options.preValidationSourceOperation === 'upsert' ? { beforeSteps: true } : {}),
    });
  }
  if (value === '') return null;
  // A surrogate without its pair cannot be stored.
  if (options.dataverseHttpReader) value = value.toWellFormed();
  const max = Number(definition.maxLength);
  if (Number.isFinite(max) && max > 0 && value.length > max)
    throw new DataError(
      `A validation error occurred.  The length of the '${attribute}' attribute of the '${entity}' entity exceeded the maximum allowed length of '${max}'.`,
      400,
      'StringLengthExceeded',
      { innerCode: '0x80044331' },
    );
  const declared = String(definition.dataverseType ?? definition.type ?? '').toLowerCase();
  const email =
    (declared !== 'memo' && String(definition.format ?? '').toLowerCase() === 'email') || declared === 'email';
  return email ? value.trim().toLowerCase() || null : value;
}

function coerceInteger(entity, attribute, value, definition, kind, conversion) {
  const int64 = String(definition.dataverseType ?? definition.type ?? '').toLowerCase() === 'bigint';
  const type = int64 ? 'Edm.Int64' : 'Edm.Int32';
  if (int64 && (isExactNumeric(value) || (typeof value === 'string' && /^[+-]?\d+$/.test(value.trim())))) {
    const parts = decimalParts(typeof value === 'string' ? value.trim() : value);
    if (
      parts?.scale !== 0 ||
      compareNumeric(value, '-9223372036854775808') < 0 ||
      compareNumeric(value, '9223372036854775807') > 0 ||
      (isExactNumeric(value) && !['Literal', 'Int64'].includes(value.numericType))
    )
      throw conversion(type);
    value = exactNumeric(parts.coefficient.toString(), 'Int64');
    assertBounds(value, definition, 'IntegerValueOutOfRange', '0x8004432f', { entity, attribute, kind });
    return value;
  }
  if (typeof value === 'string' && /^[+-]?\d+$/.test(value.trim())) value = Number(value.trim());
  if (typeof value !== 'number' || !Number.isInteger(value)) throw conversion(type);
  if (int64 ? !Number.isSafeInteger(value) : value < -2147483648 || value > 2147483647) throw conversion(type);
  assertBounds(value, definition, 'IntegerValueOutOfRange', '0x8004432f', { entity, attribute, kind });
  return value;
}

/* NOSONAR */ function coerceDecimal(entity, attribute, value, definition, kind, options, conversion) {
  if (isExactNumeric(value) && kind !== 'double')
    return coerceExactDecimal(entity, attribute, value, definition, kind, options, conversion);
  if (isExactNumeric(value) && kind === 'double' && value.numericType === 'Literal') value = Number(value.value);
  if (kind === 'double' && options.dataverseWebApi && (value === 'Infinity' || value === '-Infinity'))
    throw new DataError(
      `A validation error occurred for ${entity}.${attribute}. The value ${value === 'Infinity' ? '∞' : '-∞'} of type System.Double is outside the valid range(${boundsOf(definition, kind).join(' to ')}).`,
      400,
      'DecimalValueOutOfRange',
      { innerCode: '0x80044330' },
    );
  if (kind === 'double' && value === 'NaN' && options.dataverseHttpReader) return notANumber(attribute, options);
  if (
    kind === 'double' &&
    typeof value === 'string' &&
    /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())
  )
    value = Number(value.trim());
  if (typeof value !== 'number' || !Number.isFinite(value))
    throw conversion(kind === 'double' ? 'Edm.Double' : 'Edm.Decimal');
  // A number that no System.Decimal holds does not convert, as the exact number of the same size does not.
  if (kind !== 'double' && Math.abs(value) >= BEYOND_DECIMAL) throw conversion('Edm.Decimal');
  let precision = 2;
  if (Number.isInteger(definition.precision)) precision = definition.precision;
  else if (kind === 'double') precision = null;
  let result = value;
  if (precision != null)
    result = kind === 'double' ? roundDouble(value, precision) : roundDecimalNumber(value, precision);
  // A decimal is checked and stated as it arrived, before it is rounded to its precision (live open34 decimal.0.direct).
  const checked = kind === 'double' ? result : value;
  assertBounds(checked, definition, 'DecimalValueOutOfRange', '0x80044330', { entity, attribute, kind, options });
  return result;
}

// The reader takes NaN and the database refuses it. `sqlParameter` is the column's place in the statement, 0 in a bulk copy;
// a pre-check that runs no statement leaves the value to the write.
function notANumber(attribute, { sqlParameter }) {
  if (sqlParameter === undefined) return 'NaN';
  if (sqlParameter === 0)
    throw new DataError(
      ' Sql error: Generic SQL error. CRM ErrorCode: -2147204784 Sql ErrorCode: -2146232060 Sql Number: 8043',
      500,
      'InvalidValue',
      { innerCode: '0x80044150', httpStatus: 500 },
    );
  throw floatParameterError(`${attribute}0`, sqlParameter);
}

function coerceExactDecimal(entity, attribute, value, definition, kind, options, conversion) {
  if (!['Literal', kind === 'money' ? 'Money' : 'Decimal'].includes(value.numericType)) throw conversion('Edm.Decimal');
  const parts = decimalParts(value);
  if (
    !parts ||
    parts.scale > 28 ||
    compareNumeric(value, '-79228162514264337593543950335') < 0 ||
    compareNumeric(value, '79228162514264337593543950335') > 0
  )
    throw conversion('Edm.Decimal');
  const result = roundNumeric(
    value,
    Number.isInteger(definition.precision) ? definition.precision : 2,
    kind === 'money' ? 'Money' : 'Decimal',
  );
  assertBounds(value, definition, 'DecimalValueOutOfRange', '0x80044330', { entity, attribute, kind, options });
  return result;
}

function roundDecimalNumber(value, precision) {
  const text = String(Math.abs(value));
  if (/e/i.test(text)) return Number(value.toFixed(precision));
  const scaled = Math.round(Number(`${text}e${precision}`));
  // From 1e21 on a number prints with an exponent, which the next line could not append to; it has no decimals to round.
  if (Number.isNaN(scaled) || scaled >= 1e21) return value;
  const rounded = Number(`${scaled}e-${precision}`);
  return value < 0 ? -rounded : rounded;
}

// Math.Round of a double: the scaled value goes to the nearest whole number, a tie to the even one.
function roundDouble(value, precision) {
  const power = 10 ** precision;
  const scaled = value * power;
  if (Math.abs(value) >= 1e16 || !Number.isFinite(scaled)) return value;
  const floor = Math.floor(scaled);
  const tie = scaled - floor === 0.5;
  return (tie && floor % 2 === 0 ? floor : Math.floor(scaled + 0.5)) / power;
}

function coerceBoolean(value, conversion) {
  if (typeof value === 'string' && /^(true|false)$/i.test(value.trim())) value = value.trim().toLowerCase() === 'true';
  if (typeof value !== 'boolean') throw conversion('Edm.Boolean');
  return value;
}

function coerceChoice(entity, attribute, value, definition, options, conversion) {
  let raw = value && typeof value === 'object' ? value.value : value;
  if (typeof raw === 'string' && /^[+-]?\d+$/.test(raw.trim())) raw = Number(raw.trim());
  if (typeof raw !== 'number' || !Number.isInteger(raw)) throw conversion('Edm.Int32');
  if (
    options.dataverseWebApi &&
    raw === -1 &&
    String(definition.dataverseType ?? definition.type ?? '').toLowerCase() === 'picklist'
  )
    return raw;
  assertOption(raw, definition, { entity, attribute });
  return raw;
}

// Whether a value may hold more than one option of a multi-select choice, as an array or as comma-separated text.
export const holdsSeveral = (value) =>
  Array.isArray(value) ? value.length > 1 : typeof value === 'string' && value.includes(',');

function coerceMultiChoice(entity, attribute, value, definition, options, conversion) {
  if (options.dataverseWebApi) return coerceWebApiMultiChoice(entity, attribute, value, definition, conversion);
  if (typeof value === 'string' && /^\s*\[/.test(value)) {
    try {
      value = JSON.parse(value)
        .map((item) => (item && typeof item === 'object' ? item.Value : item))
        .join(',');
    } catch {
      throw conversion('Edm.String');
    }
  }
  let parts = null;
  if (Array.isArray(value)) parts = value;
  else if (typeof value === 'string') parts = value.split(',').filter((part) => part.trim() !== '');
  if (!parts) throw conversion('Edm.String');
  const numbers = new Set();
  for (const part of parts) {
    const number = Number(typeof part === 'string' ? part.trim() : part);
    if (!Number.isInteger(number)) throw conversion('Edm.Int32');
    assertOption(number, definition, { entity, attribute });
    numbers.add(number);
  }
  // Portal Web API writes take the Dataverse Web API form: distinct options, ordered when they are stored (orderChoices).
  return options.portalRequest === true ? [...numbers].join(',') : value;
}

function coerceWebApiMultiChoice(entity, attribute, value, definition, conversion) {
  if (typeof value !== 'string') throw conversion('Edm.String');
  if (value.trim() === '')
    throw new DataError('Edm Object passed should have the options selected. ', 400, 'InvalidValue', {
      innerCode: '0x80060888',
    });
  const numbers = new Set();
  for (const part of value.split(',')) {
    const text = part.trim();
    const number = /^[+-]?\d+$/.test(text) ? Number(text) : Number.NaN;
    if (!Number.isInteger(number))
      throw new DataError(`The optionset values sent ${text} are not valid integers.`, 400, 'InvalidValue', {
        innerCode: '0x80060888',
      });
    assertOption(number, definition, { entity, attribute });
    numbers.add(number);
  }
  return [...numbers].join(',');
}

function coerceDateTime(value, definition, options, conversion) {
  if (typeof value !== 'string')
    throw conversion(options.dataverseWebApi && isDateOnlyField(definition) ? 'Edm.Date' : 'Edm.DateTimeOffset');
  if (
    options.dataverseWebApi &&
    isDateOnlyField(definition) &&
    (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !parseDateValue(value))
  )
    throw conversion('Edm.Date');
  const parsed = parseDateValue(value);
  const timestamp =
    /* NOSONAR */ /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,7})?)?(?:Z|[+-]\d{2}:?\d{2})?$/i.exec(
      value.trim(),
    );
  if (!parsed && invalidTimestampParts(timestamp)) throw conversion('Edm.DateTimeOffset');
  const year = parsed ? new Date(parsed.ms).getUTCFullYear() : Number.NaN;
  if (!parsed || year < 1753 || year > 9999) throw dateTimeRangeError(value, parsed);
  return isDateOnlyField(definition) ? isoUtc(parsed.ms, { dateOnly: true }) : isoUtc(parsed.ms);
}

function invalidTimestampParts(timestamp) {
  return (
    timestamp &&
    (+timestamp[2] < 1 ||
      +timestamp[2] > 12 ||
      +timestamp[3] < 1 ||
      +timestamp[3] > 31 ||
      new Date(Date.UTC(+timestamp[1], +timestamp[2] - 1, +timestamp[3])).getUTCDate() !== +timestamp[3] ||
      +timestamp[4] > 23 ||
      +timestamp[5] > 59 ||
      +(timestamp[6] ?? 0) > 59)
  );
}
