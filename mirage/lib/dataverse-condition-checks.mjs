// The platform's own refusals of a query condition (FetchXML <condition> and the Dataverse OData query functions share
// them): the value count and type an operator takes and the column types it works on. They answer before any row is read.
// Only a Dataverse caller gets them; the portal and Liquid keep their own wording.
import { DataError } from './data-error.mjs';
import { readConditionDate } from './condition-dates.mjs';
import { CRM_FUNCTIONS, HIERARCHY_OPERATORS } from './dataverse-conditions.mjs';
import {
  DATE_OPERATORS,
  TIME_PRECISION_OPERATORS,
  conditionGuid,
  fieldKind,
  isDateOnlyField,
  isManagedProperty,
} from './dataverse-values.mjs';

/** The database's refusal of a float parameter that holds no number: its name and its place in the statement. */
export const floatParameterError = (name, place) =>
  new DataError(
    ` Sql error: The supplied value is not a valid instance of data type. Check the source data for invalid values and update the correct data type. The incoming tabular data stream (TDS) remote procedure call (RPC) protocol stream is incorrect. Parameter ${place} ("@${name}"): The supplied value is not a valid instance of data type float. Check the source data for invalid values. An example of an invalid value is data of numeric type with scale greater than precision. CRM ErrorCode: -2147185343 Sql ErrorCode: -2146232060 Sql Number: 8023`,
    400,
    'InvalidValue',
    { innerCode: '0x80048d41' },
  );

/** The names the platform gives the faults it raises while it runs a query (details.platformName). */
export const QUERY_FAULTS = {
  '0x80040203': 'InvalidArgument',
  '0x80040216': 'UnExpected',
  '0x80040239': 'InvalidDateTime',
  '0x80041103': 'QueryBuilderNoAttribute',
  '0x80041135': 'QueryBuilderInvalidDateGrouping',
  '0x80041139': 'QueryBuilderInvalidAttributeValue',
};

const OPERATOR_NAMES = new Map([
  ...Object.entries(CRM_FUNCTIONS)
    .filter(([, { operator }]) => operator)
    .map(([name, { operator }]) => [operator, name]),
  ['eq', 'Equal'],
  ['ne', 'NotEqual'],
  ['neq', 'NotEqual'],
  ['gt', 'GreaterThan'],
  ['ge', 'GreaterEqual'],
  ['lt', 'LessThan'],
  ['le', 'LessEqual'],
  ['like', 'Like'],
  ['not-like', 'NotLike'],
  ['begins-with', 'BeginsWith'],
  ['not-begin-with', 'DoesNotBeginWith'],
  ['ends-with', 'EndsWith'],
  ['not-end-with', 'DoesNotEndWith'],
  ['not-on', 'NotOn'],
  ['mask', 'Mask'],
  ['not-mask', 'NotMask'],
  ['null', 'Null'],
  ['not-null', 'NotNull'],
]);
/** The SDK ConditionOperator name of a FetchXML operator, as the platform's messages spell it. */
export const platformOperatorName = (operator) => OPERATOR_NAMES.get(operator) ?? operator;

const refuse = (message, innerCode, status = 400, details = {}) => {
  throw new DataError(message, status, status === 500 ? 'SqlError' : 'InvalidQuery', { innerCode, ...details });
};
// An operand that does not convert: FetchXML refuses it while it reads the document, before the query runs.
const refuseOperand = (message, innerCode) => refuse(message, innerCode, 400, { operand: true });

const CALENDAR_OPERATORS = new Set(['on', 'not-on', 'on-or-before', 'on-or-after']);
const LIST_OPERATORS = new Set(['in', 'not-in']);
const CHOICES_OPERATORS = new Set(['contain-values', 'not-contain-values']);
const RANGE_OPERATORS = new Set(['between', 'not-between']);
const PERIOD_AND_YEAR_OPERATORS = new Set([
  'in-fiscal-period-and-year',
  'in-or-before-fiscal-period-and-year',
  'in-or-after-fiscal-period-and-year',
]);
const COUNTED_FISCAL_OPERATORS = new Set([
  'last-x-fiscal-years',
  'next-x-fiscal-years',
  'last-x-fiscal-periods',
  'next-x-fiscal-periods',
]);
const PRINCIPAL_OPERATORS = new Set([
  'eq-userid',
  'ne-userid',
  'eq-userteams',
  'eq-useroruserteams',
  'eq-useroruserhierarchyandteams',
  'eq-businessid',
  'ne-businessid',
]);
const MONTH_OPERATORS = new Map([
  ['last-x-months', -1],
  ['olderthan-x-months', -1],
  ['next-x-months', 1],
  ['last-x-years', -12],
  ['olderthan-x-years', -12],
  ['next-x-years', 12],
]);

const WINDOW_OPERATORS = /^(last|next|olderthan)-x-(minutes|hours|days|weeks)$/;
const WINDOW_UNIT = { minutes: 60000, hours: 3600000, days: 86400000, weeks: 604800000 };

const KIND_TYPE_NAMES = {
  string: 'String',
  integer: 'Integer',
  decimal: 'Decimal',
  double: 'Double',
  money: 'Money',
  boolean: 'Boolean',
  datetime: 'DateTime',
  choice: 'Picklist',
};
// The AttributeTypeCode name of a column that holds no principal; null for one that can.
function nonPrincipalTypeName(definition) {
  if (isManagedProperty(definition)) return 'ManagedProperty';
  const raw = String(definition?.dataverseType ?? definition?.type ?? '').toLowerCase();
  if (['memo', 'ntext', 'textarea'].includes(raw)) return 'Memo';
  if (raw === 'bigint') return 'BigInt';
  if (raw === 'state') return 'State';
  if (raw === 'status') return 'Status';
  return KIND_TYPE_NAMES[fieldKind(definition)] ?? null;
}
// The column type name the multi-select refusal prints.
function databaseTypeName(definition) {
  const raw = String(definition?.dataverseType ?? definition?.type ?? '').toLowerCase();
  if (['memo', 'ntext', 'textarea'].includes(raw)) return 'ntext';
  if (['string', 'text', 'email', 'nvarchar'].includes(raw)) return 'nvarchar';
  if (['choice', 'optionset', 'picklist'].includes(raw)) return 'picklist';
  return raw;
}

const INTEGER_TEXT = /^[+-]?\d+$/;
const DECIMAL_TEXT = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
const DOUBLE_TEXT = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const NON_FINITE = new Set(['INF', '-INF', 'NaN', 'Infinity', '-Infinity']);
/** Whether a double's text converts to a value SQL Server takes as no float parameter. */
export const isNonFiniteDouble = (definition, value) =>
  fieldKind(definition) === 'double' && NON_FINITE.has(String(value ?? '').trim());

// The largest magnitudes a converted number holds; beyond them .NET raises an OverflowException.
const MAX_DECIMAL = 79228162514264337593543950335n;
const CLR_RANGES = {
  'System.Int32': ['an Int32', (text) => Number(text) >= -2147483648 && Number(text) <= 2147483647],
  'System.Decimal': ['a Decimal', (text) => BigInt(/\d*/.exec(text.replace(/^[+-]/, ''))[0] || '0') <= MAX_DECIMAL],
  'System.Double': ['a Double', (text) => NON_FINITE.has(text) || Number.isFinite(Number(text))],
};
const FORMAT_MESSAGE = 'Input string was not in a correct format.';
const GUID_LENGTH = 'Guid should contain 32 digits with 4 dashes (xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx).';
// .NET Framework's Guid(string) trims the text and names an empty one apart (live cov9-fetchxml
// empty-value-typed-columns.key.eq.spaces).
const GUID_MESSAGE = (text) => (text === '' ? 'Unrecognized Guid format.' : GUID_LENGTH);
const CONVERSIONS = {
  integer: ['System.Int32', (text) => INTEGER_TEXT.test(text), FORMAT_MESSAGE],
  choice: ['System.Int32', (text) => INTEGER_TEXT.test(text), FORMAT_MESSAGE],
  decimal: ['System.Decimal', (text) => DECIMAL_TEXT.test(text), FORMAT_MESSAGE],
  money: ['System.Decimal', (text) => DECIMAL_TEXT.test(text), FORMAT_MESSAGE],
  double: ['System.Double', (text) => DOUBLE_TEXT.test(text) || NON_FINITE.has(text), FORMAT_MESSAGE],
  boolean: [
    'System.Boolean',
    (text) => /^(?:true|false|0|1)$/i.test(text),
    (text) => `The string '${text}' is not a valid Boolean value.`,
  ],
  guid: ['System.Guid', (text) => conditionGuid(text) != null, GUID_MESSAGE],
  lookup: ['System.Guid', (text) => conditionGuid(text) != null, GUID_MESSAGE],
};

/** The .NET type a condition on the column takes, when the platform converts its value; else null. */
export const conditionClrType = (definition) => CONVERSIONS[fieldKind(definition)]?.[0] ?? null;

// A date condition's value: a year from 1753 to 9999.
function assertConditionDateValue(value, text) {
  const year = value == null ? 0 : (readConditionDate(text)?.year ?? 0);
  if (year < 1753 || year > 9999) {
    const shown = value == null ? '' : ` for ${text}`;
    refuseOperand(`The date-time format${shown} is invalid, or value is outside the supported range.`, '0x80040239');
  }
}
/**
 * Refuse a condition value the column's type cannot hold, as the platform converts it. `empty`: an empty value converts,
 * to a null parameter or to Guid.Empty for a GUID (FetchXML: live cov7-fetchxml date-value-forms.*.eq.empty, cov9-fetchxml
 * empty-value-typed-columns.*); a value of spaces is still refused.
 */
export function assertConditionValue({ value, definition, attribute, table, empty = false }) {
  if (empty && value === '') return;
  const kind = fieldKind(definition),
    text = String(value ?? '').trim();
  if (kind === 'datetime') {
    assertConditionDateValue(value, text);
    return;
  }
  const conversion = CONVERSIONS[kind];
  if (!conversion) return;
  const [clrType, reads, unreadable] = conversion;
  const readable = reads(text);
  const range = CLR_RANGES[clrType];
  if (readable && (!range || range[1](text))) return;
  let raised = `Value was either too large or too small for ${range?.[0]}.`;
  if (!readable) raised = typeof unreadable === 'function' ? unreadable(text) : unreadable;
  refuseOperand(
    `An exception System.${readable ? 'Overflow' : 'Format'}Exception was thrown while trying to convert input value '[REDACTED]' to attribute '${table}.${attribute}'. Expected type of attribute value: ${clrType}. Exception raised: ${raised}`,
    '0x80040203',
  );
}

// The operators a multi-select choice column takes, beside the null tests (live open49 operator.*, open50 bare.*, valued.*).
const CHOICES_COLUMN_OPERATORS = new Set(
  'eq ne neq in not-in like not-like null not-null contain-values not-contain-values'.split(' '),
);
/** Refuse an operand that is no option: one Int32, spaces and a sign allowed (live open49 filter.*, fetch.*). */
export function assertChoiceOption(value, { list = false } = {}) {
  const text = String(value ?? '');
  if (text === '')
    refuse(
      list ? 'Passed value should be of type System.String. Actual Type: System.DBNull' : 'Expected non-empty string.',
      '0x80040203',
    );
  if (!INTEGER_TEXT.test(text.trim()) || !CLR_RANGES['System.Int32'][1](text.trim()))
    refuse('Passed value should be a valid option value', '0x80040203');
}
export function assertChoicesOperator(operator) {
  if (!CHOICES_COLUMN_OPERATORS.has(operator))
    refuse(
      `The condition operator ${platformOperatorName(operator)} is not valid for MultiSelectPicklistAttribute type`,
      '0x80048415',
    );
}
// The count of a date operator is read before the column is looked at (live open50 counted.*.x).
function assertChoicesCondition(operator, name, values) {
  if (DATE_OPERATORS.has(operator) && !PERIOD_AND_YEAR_OPERATORS.has(operator) && values.length)
    assertInteger(name, values[0]);
  assertChoicesOperator(operator);
  const list = LIST_OPERATORS.has(operator) || CHOICES_OPERATORS.has(operator);
  if (list || ['eq', 'ne', 'neq'].includes(operator)) for (const value of values) assertChoiceOption(value, { list });
}

const assertInteger = (name, value) => {
  if (!/^\s*[+-]?\d+\s*$/.test(String(value ?? '')) || Math.abs(Number(value)) > 2147483647)
    refuseOperand(`Attribute 'value' must be a valid integer for condition operator: ${name}`, '0x80041139');
  return Number(value);
};

function assertYear(year) {
  // The message names 1900; the calendar starts with the first SQL Server date (live 2026-12-17: 1753 reads, 1752 does not).
  if (year < 1753 || year > 2100)
    refuse(
      'The specified date format is invalid or is out of the valid range. Specify a valid fiscal year in the format: yyyy, where yyyy is a fiscal year between 1900 and 2100.',
      '0x80040203',
    );
}

function assertDateCondition(operator, name, values, definition, now) {
  if (fieldKind(definition) !== 'datetime')
    refuse(
      `The condition operator ${name}  is being used in the wrong context. For example, datetime operators can be used only with datetime fields.`,
      '0x80041120',
    );
  if (TIME_PRECISION_OPERATORS.has(operator) && isDateOnlyField(definition))
    refuse('The operator is not valid or it is not supported.', '0x80048415');
  if (PERIOD_AND_YEAR_OPERATORS.has(operator)) {
    if (values.length !== 2)
      refuseOperand(`Wrong number of values specified for condition operator: ${name}`, '0x80041106');
    // FetchXML reads both as Int32 without a check of its own (live 2026-12-17).
    if (!values.every((value) => INTEGER_TEXT.test(String(value ?? '').trim())))
      refuse(FORMAT_MESSAGE, '0x0', 500, { operand: true });
    assertYear(Number(values[1]));
    return;
  }
  if (!values.length) return;
  const count = assertInteger(name, values[0]);
  assertDateCount(operator, count);
  assertDateRange(operator, count, now);
}

/** Refuse the count operand of a date operator outside the range the operator takes. */
function assertDateCount(operator, count) {
  if (operator === 'in-fiscal-year') assertYear(count);
  else if (COUNTED_FISCAL_OPERATORS.has(operator)) {
    if (count < 1 || count > 100) refuse('The value for x must be between 1 and 100.', '0x80040203');
  } else if (operator !== 'in-fiscal-period' && count < 1)
    refuse('The condition value should be greater than zero.', '0x80040203');
}

/** Refuse a date operator whose counted window or month step from `now` leaves the dates .NET holds. */
function assertDateRange(operator, count, now) {
  const step = MONTH_OPERATORS.get(operator);
  const window = WINDOW_OPERATORS.exec(operator);
  // A window that leaves the dates .NET holds.
  if (window) {
    const end = now + (window[1] === 'next' ? 1 : -1) * count * WINDOW_UNIT[window[2]];
    if (end < -62135596800000 || end > 253402300799999) refuse('An unexpected error occurred.', '0x80040216');
  }
  if (!step) return;
  const year = new Date(now).getUTCFullYear() + (step * count) / 12;
  if (year < 1 || year > 9999) refuse('An unexpected error occurred.', '0x80040216');
}

function assertPrincipalCondition(operator, name, definition) {
  const type = nonPrincipalTypeName(definition);
  if (operator === 'eq-useroruserhierarchy') {
    if (type)
      refuse(
        ` Sql error: Generic SQL error. CRM ErrorCode: -2147204784 Sql ErrorCode: -2146232060 Sql Number: ${type === 'String' || type === 'Memo' ? 8169 : 206}`,
        '0x80044150',
        500,
      );
    return;
  }
  if (type) refuse(`Condition Operator ${name} does not work with attribute type ${type}`, '0x8004034b');
}

// The database's & takes no text (402: the types are incompatible) and no date (8117: the operand type is invalid) (live
// cov6-fetchxml mask-operators.{text,date}.*).
const MASK_OPERATORS = new Set(['mask', 'not-mask']);
const MASK_SQL_NUMBERS = { string: 402, datetime: 8117 };
function assertMaskCondition(definition) {
  const number = MASK_SQL_NUMBERS[fieldKind(definition)];
  if (number)
    refuse(
      ` Sql error: Generic SQL error. CRM ErrorCode: -2147204784 Sql ErrorCode: -2146232060 Sql Number: ${number}`,
      '0x80044150',
      500,
    );
}

function assertHierarchyCondition(attribute, primaryKey) {
  if (attribute !== primaryKey)
    refuse(
      `The attribute passed for the hierarchy ConditionOperator : ${attribute} is NOT a primary key.`,
      '0x80040203',
    );
}

function assertLanguageCondition(definition) {
  const kind = fieldKind(definition);
  if (kind === 'guid' || kind === 'lookup')
    refuse(
      ' Sql error: Generic SQL error. CRM ErrorCode: -2147204784 Sql ErrorCode: -2146232060 Sql Number: 206',
      '0x80044150',
      500,
    );
  if (kind === 'string')
    refuse(
      "Database type value conversion failed; Database exception details: The value '[REDACTED]' of type 'nvarchar' cannot be converted to type 'int'..",
      '0x80048d44',
    );
}

/**
 * Refuse a condition the platform refuses before it reads a row. `operator` is the FetchXML operator name, `values` its
 * literal operands, `attributeId` the column's metadata id (the platform prints it for an empty value list). `empty`: an
 * empty item of an `in` list converts (assertConditionValue).
 */
export function assertPlatformCondition({
  operator,
  values = [],
  definition,
  attribute,
  table,
  attributeId,
  primaryKey,
  now = Date.now(),
  empty = false,
}) {
  const name = platformOperatorName(operator),
    kind = fieldKind(definition);
  if (kind === 'multichoice') {
    assertOperandCount({ operator, name, kind, values, definition, attribute, attributeId });
    return assertChoicesCondition(operator, name, values);
  }
  if (HIERARCHY_OPERATORS.has(operator)) {
    if (values[0] != null) assertConditionValue({ value: values[0], definition, attribute, table });
    return assertHierarchyCondition(attribute, primaryKey);
  }
  if (PRINCIPAL_OPERATORS.has(operator) || operator === 'eq-useroruserhierarchy')
    return assertPrincipalCondition(operator, name, definition);
  if (operator === 'eq-userlanguage') return assertLanguageCondition(definition);
  if (MASK_OPERATORS.has(operator)) return assertMaskCondition(definition);
  assertOperandCount({ operator, name, kind, values, definition, attribute, attributeId });
  if (DATE_OPERATORS.has(operator)) return assertDateCondition(operator, name, values, definition, now);
  if (LIST_OPERATORS.has(operator) || RANGE_OPERATORS.has(operator) || CALENDAR_OPERATORS.has(operator))
    assertOperandValues({ operator, kind, values, definition, attribute, table, empty });
}
// The values of a list, range or calendar operator, each converted to the column's type.
function assertOperandValues({ operator, kind, values, definition, attribute, table, empty }) {
  for (const value of values.filter((item) => item !== null || !LIST_OPERATORS.has(operator))) {
    // An empty day is refused when the query runs (live cov7-fetchxml date-value-forms.*.on.empty).
    if (CALENDAR_OPERATORS.has(operator) && kind === 'datetime' && value === '')
      refuse('The date-time format is invalid, or value is outside the supported range.', '0x80040239');
    assertConditionValue({ value, definition, attribute, table, empty: empty && operator === 'in' });
  }
}
// The operands an operator takes: their number, and the kind of column it compares.
function assertOperandCount({ operator, name, kind, values, definition, attribute, attributeId }) {
  if (CHOICES_OPERATORS.has(operator) && kind !== 'multichoice')
    refuse(
      `Condition Operator ${name} is not valid for attribute type ${databaseTypeName(definition)}. This operator is only supported for MultiSelectPicklist attributes.`,
      '0x80048415',
    );
  if ((LIST_OPERATORS.has(operator) || CHOICES_OPERATORS.has(operator)) && !values.length)
    refuse(
      `The value passed for ConditionOperator.${name} is empty. Attribute Name: ${attribute}, Attribute Id: ${attributeId}`,
      '0x80040203',
    );
  if (RANGE_OPERATORS.has(operator) && values.length !== 2)
    refuseOperand(`Wrong number of values specified for condition operator: ${name}`, '0x80041106');
}
