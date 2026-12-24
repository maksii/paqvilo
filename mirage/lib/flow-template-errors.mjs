// The error texts of workflow expressions, as recorded from hosted flows on 2026-12-22 and 2026-12-23. A function fails with
// LocalFlowExpression and the inner text; the step whose inputs hold the expression reports it as InvalidTemplate with the
// text of inputsFailureText(), a condition or a loop with that of controlFailureText() (flow-runtime.mjs). A function that is
// not listed here has a local text.
import { DataError } from './data-error.mjs';
import { decimalParts, isExactNumeric } from './exact-numeric.mjs';

const failure = (message) => new DataError(message, 400, 'LocalFlowExpression');
const usage = (name) => `Please see https://aka.ms/logicexpressions${name && '#' + name} for usage details.`;

/** The message of an action whose inputs hold an expression that failed with `text`. */
export const inputsFailureText = (action, text) =>
  `Unable to process template language expressions in action '${action}' inputs at line '0' and column '0': '${text}'.`;

/** The message of an If, Switch, Foreach or Until whose own expression failed with `text`. A hosted Until names line 1 and a
 * column that depends on the stored definition; the column is always 0 here. */
export const controlFailureText = (action, text, { until = false } = {}) =>
  `Unable to process template language expressions for action '${action}' at line '${until ? 1 : 0}' and column '0': '${text}'.`;
/** The message of a trigger condition that failed with `text`: the caller's answer, as no run starts. */
export const triggerFailureText = (text) => `The template language expression evaluation failed: '${text}'.`;
// The own expression of a condition or a loop that gives a value of another type: [code, message].
const CONTROL_RESULTS = {
  If: (action, expression, type) => [
    'ExpressionEvaluationFailed',
    `The execution of template action '${action}' failed: The result of the evaluation of 'if' action expression '${expression}' is not a valid. It is of type '${type}' but a boolean value is expected.`,
  ],
  Switch: (action, expression, type) => [
    'ExpressionEvaluationFailed',
    `The execution of template action '${action}' failed: The result of the evaluation of 'scope' action expression '${expression}' is not valid. It is of type '${type}' but is expected to be a value of type 'String, Integer'.`,
  ],
  Foreach: (action, expression, type) => [
    'ExpressionEvaluationFailed',
    `The execution of template action '${action}' failed: the result of the evaluation of 'foreach' expression '${expression}' is of type '${type}'. The result must be a valid array.`,
  ],
  Until: (action, expression, type) => [
    'ActionUntilConditionFailed',
    `The execution of template action '${action}' failed. The 'Until' condition expression '${expression}' result is not valid. It is of type '${type}' but a boolean value is expected.`,
  ],
};
/** The failure of an If, Switch, Foreach or Until (`kind`) whose expression gives a value of a type that it does not take. */
export function controlResultFailure(kind, action, expression, value) {
  const [code, message] = CONTROL_RESULTS[kind](
    action,
    typeof expression === 'string' ? expression : JSON.stringify(expression),
    flowTypeName(value),
  );
  return new DataError(message, 400, code);
}

const NO_ANSWER_IN_TIME = [
  'BadRequest',
  'Http request failed: the server did not respond within the timeout limit. Please see logic app limits at https://aka.ms/logic-apps-limits-and-config#http-limits.',
];
// Why an Http action got no answer, as the provider marks its error (`noAnswer`): the code and message of the service (recorded
// 2026-12-23, two runs). A service that is not reachable for another reason keeps the local code and message.
const NO_ANSWER = {
  host: (host) => ['UnresolvableHostName', `The provided host name '${host}' could not be resolved.`],
  uri: () => [
    'BadRequest',
    "The provided 'Http' action URI '*sanitized*' is not valid. The URI must be a well formed absolute URI not referencing local host or UNC path.",
  ],
  tls: () => [
    'BadRequest',
    "Http request failed as there is an error: 'The SSL connection could not be established, see inner exception.'.",
  ],
  timeout: () => NO_ANSWER_IN_TIME,
};
/** Whether an action's error, also one read from a journal or a mock, is that of a call without an answer in time. */
export const isNoAnswerInTime = (error) =>
  error?.code === NO_ANSWER_IN_TIME[0] && error.message === NO_ANSWER_IN_TIME[1];
/** The failure of an Http action without an answer. A `sealed` run does not name the host. */
export function httpActionFailure(error, sealed) {
  const { kind, host } = error.noAnswer ?? {};
  if (!kind) return error;
  const [code, message] = NO_ANSWER[kind](sealed ? '*sanitized*' : host);
  return new DataError(message, 400, code);
}
/** The error of an action that its runAfter skipped: `dependency` ended with a status that `accepted` does not name. */
export const skippedByCondition = (action, dependency, accepted, status) => ({
  code: 'ActionConditionFailed',
  message: `The execution of template action '${action}' is skipped: the 'runAfter' condition for action '${dependency}' is not satisfied. Expected status values '${accepted.join(', ')}' and actual value '${status}'.`,
});
/** The error of an action in a branch of a condition or a Switch that was not taken. */
export const skippedByBranch = (action) => ({
  code: 'ActionBranchingConditionNotSatisfied',
  message: `The execution of template action '${action}' skipped: the branching condition for this action is not satisfied.`,
});
/** The error of an action inside `parent`, a scope, condition or loop that was skipped or whose own expression failed. */
export const skippedByParent = (action, parent, status, code) => ({
  code: 'ActionDependencyFailed',
  message: `The execution of template action '${action}' is skipped: dependant action '${parent}' completed with status '${status}' and code '${code}'.`,
});
/** The error of an action in a Foreach that has no items. */
export const skippedWithoutItems = (action) => ({
  code: 'ActionConditionFailed',
  message: `The execution of template action '${action}' is skipped: there are no items to repeat.`,
});
/** A Select or a Table whose `from` is no array. */
export const fromFailure = (kind, value) =>
  new DataError(
    `The 'from' property value in the '${kind}' action inputs is of type '${flowTypeName(value)}'. The value must be ${kind === 'table' ? "of type 'Array'" : 'an array'}.`,
    400,
    'BadRequest',
  );
/** A Table without `columns` over items that are no objects; its code is the one of another type of `from`. */
export const columnsFailure = () =>
  new DataError(
    "The property 'columns' must be specified unless the 'from' property value is an array of objects.",
    400,
    'BadRequest',
  );
/** A Join whose `from` is no array. */
export const joinFailure = (action, value) =>
  new DataError(
    inputsFailureText(
      action,
      `Deserialized JSON type 'Newtonsoft.Json.Linq.${flowTypeName(value) === 'Object' ? 'JObject' : 'JValue'}' is not compatible with expected type 'Newtonsoft.Json.Linq.JArray'. Path 'from'.`,
    ),
    400,
    'InvalidTemplate',
  );

/** A function that the language does not have. */
export const unknownFunctionFailure = (name) => failure(`The template function '${name}' is not defined or not valid.`);

/** A function that the language has, but not in the inputs of an action. */
export const misplacedFunctionFailure = (name) =>
  failure(`The template function '${name}' is not expected at this location.`);
/** A function of one parameter that is called with another number of them. */
export const oneParameterFailure = (name) =>
  failure(`The template language function '${name}' must have only one parameter.`);

/** The type of a value as these texts name it. 'Object', 'Null' and 'String' are recorded; the other names are JTokenType's. */
export function flowTypeName(value) {
  if (value == null) return 'Null';
  if (Array.isArray(value)) return 'Array';
  if (isExactNumeric(value)) return decimalParts(value)?.scale ? 'Float' : 'Integer';
  if (typeof value === 'number') return Number.isInteger(value) ? 'Integer' : 'Float';
  return { string: 'String', boolean: 'Boolean' }[typeof value] ?? 'Object';
}

/** A parameter of another type than the function takes: `expected` is 'an array or a string', 'a string'... */
export const parameterFailure = (name, expected, value) =>
  failure(
    `The template language function '${name}' expects its parameter to be ${expected}. The provided value is of type '${flowTypeName(value)}'. ${usage(name)}`,
  );

/** int() of a value that is no integer. */
export const integerFailure = () =>
  failure(
    "The template language function 'int' was invoked with a parameter that is not valid. The value cannot be converted to the target type.",
  );
/** A comparison with null, recorded for greater(). */
export const comparisonFailure = (name) =>
  failure(
    `The template language function '${name}' expects all of its parameters to be either integer or decimal numbers. Found invalid parameter types: 'Null'.`,
  );
const SIMPLE_TYPES = ['String', 'Integer', 'Float', 'Boolean'];
const simpleTypes = SIMPLE_TYPES.join(', ');
const sortFailure = (text) => failure(`The template language function 'sort' ${text} ${usage('sort')}`);
/** Throws when sort() does not take these values, the items of an array or the values of their property `name`: all of them
 * have one simple type, where 1.5 and 3 differ. A plain array takes null among its texts or numbers, and whole numbers beside
 * others (recorded 2026-12-23 and 2026-12-24). */
export function checkSortTypes(values, name) {
  const types = new Set(values.map(flowTypeName));
  if (name == null) {
    if (['String', 'Integer', 'Float'].some((type) => types.has(type))) types.delete('Null');
    if (types.has('Integer')) types.delete('Float');
    if (types.size > 1 || ![...types].every((type) => SIMPLE_TYPES.includes(type)))
      throw sortFailure(
        `expects all elements of the array to be comparable values of the same simple type: ${simpleTypes}. To sort an array of objects, provide a sortBy property name.`,
      );
    return;
  }
  const expects = 'expects the sortBy parameter of an object array to';
  if (types.size > 1)
    throw sortFailure(`${expects} reference a parameter that is the same type for each object in the array.`);
  if (![...types].every((type) => SIMPLE_TYPES.includes(type)))
    throw sortFailure(`${expects} contain a value that is one of the following simple types: ${simpleTypes}.`);
}
/** sort() by a property that an item does not have. */
export const sortFieldFailure = (name) =>
  sortFailure(`did not find the named sortField '${name}' on one or more objects in the array.`);
/** startsWith() of something that is no text. */
export const startsWithFailure = (value) =>
  failure(
    `The template language function 'startsWith' expects its first parameter to be of type string. The provided value is of type '${flowTypeName(value)}'. ${usage('startswith')}`,
  );

// A failure whose text quotes values, with the text of a run that keeps values secret.
const quoting = (message, ...values) =>
  Object.assign(failure(message(...values)), { sealed: message(...values.map(() => '(hidden)')) });
/** iterationIndexes() of a name that is no Until loop around the action. */
export const loopScopeFailure = (name) =>
  quoting(
    (action) =>
      `Template language expression cannot be evaluated: the template action '${action}' is not defined at current scope.`,
    name,
  );
/** A time zone that is not known; the recorded text ends with a space. */
export const timeZoneFailure = (name, zone) =>
  quoting(
    (value) =>
      `In the template language function '${name}', the value provided for the time zone id '${value}' was not valid. `,
    zone,
  );
/** A local time that a clock change skips or repeats in its time zone. */
export const localTimeFailure = (name, timestamp, zone) =>
  quoting(
    (time, value) =>
      `The template language function '${name}' was given a timestamp '${time}' that was invalid or ambiguous in the source time zone '${value}'.`,
    timestamp,
    zone,
  );

// A long text is cut in the message (a local bound): the error counts against the size of the run and is logged.
const SHOWN_TEXT = 10_000;
const shownText = (text) =>
  text.length > SHOWN_TEXT ? `${text.slice(0, SHOWN_TEXT)}... (${text.length} characters)` : text;
/** json() of a text that is not JSON, with the `reason` of its reader (flow-json-text.mjs). The text is part of the message;
 * `sealed` is the message of a run that keeps values secret. */
export function jsonTextFailure(text, reason) {
  const message = (value, why) =>
    `The template language function 'json' parameter is not valid. The provided value ${value} cannot be parsed: '${why}'. ${usage('json')}`;
  return Object.assign(failure(message(`'${shownText(text)}'`, reason)), {
    sealed: message('(hidden)', 'The text is not valid JSON.'),
  });
}

/** A property selected from a value that has none; `expression` is the whole expression that selects it. */
export const selectionFailure = (expression, property, value) =>
  failure(
    `The template language expression '${expression}' cannot be evaluated because property '${property}' cannot be selected. Property selection is not supported on values of type '${flowTypeName(value)}'. ${usage('')}`,
  );

const providedType = (body) => body?.['$content-type'] ?? '<null>';
/** A form data function of a body that is no form data. */
export const formDataFailure = (name, body) =>
  failure(
    `The template language function '${name}' failed to retrieve formdata contents from outputs. The output content is not a valid form data content. Supported form data content types are 'multipart/form-data' and 'application/x-www-form-urlencoded' and the provided content type is '${providedType(body)}'.`,
  );
/** A form field that occurs more than once where one value is expected. */
export const repeatedFieldFailure = (name, field) =>
  failure(
    `The template language function '${name}' failed to retrieve formdata contents from outputs. There are more than one items matching the field name '${field}'.`,
  );
/** A multipart function of a body without parts. */
export const multipartFailure = (name, body) =>
  failure(
    `The template language function '${name}' failed to retrieve multipart contents from outputs. The supported multipart content type is 'multipart/*' and the provided content type is '${providedType(body)}'. `,
  );
/** xml() of form data or multipart content. */
export const xmlContentFailure = (kind) =>
  failure(
    `The template language function 'xml' expects its parameter to be an object containing a content of a known type. The provided content type '${kind}' is not supported.`,
  );
/** xpath() of content that is not XML. */
export const xpathContentFailure = () =>
  failure("The template language function 'xpath' failed to parse the provided XML.");
