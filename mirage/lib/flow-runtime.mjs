import { assertKnownOptions } from './known-options.mjs';
import { DataError } from './data-error.mjs';
import { logicAppsCall, logicAppsInputs, logicAppsParameters } from './flow-logic-apps.mjs';
import { randomUUID, createHash } from 'node:crypto';
import { STATUS_CODES } from './node-builtins.mjs';
import { validateServiceProfile } from './local-organization-service.mjs';
import {
  createConnectorRuntime,
  connectorOf,
  referenceOf,
  parseRetryPolicy,
  durationMs,
  dataverseParameters,
  CHANGESET_OPERATIONS,
  DATAVERSE_CONNECTOR,
  CHILD_FLOW_CONNECTOR,
  HTTP_AUTHENTICATION_TYPES,
  askOutside,
  triggerProfile,
} from './connector-runtime.mjs';
import { FLOW_ACTIONS, CONTROL_ACTIONS, LOCAL_ITERATIONS, assertIterations, flowValueText } from './flow-actions.mjs';
import { COLLECTION_FUNCTIONS, compareTexts } from './flow-collection-functions.mjs';
import { CONTENT_FUNCTIONS, flowText, formValue, formValues, multipartBody } from './flow-content-functions.mjs';
import { headerValue, responseContentType } from './http-content.mjs';
import { DATE_FUNCTIONS, evaluateDateFunction, waitDue } from './flow-dates.mjs';
import { FLOW_EXPRESSION_ARITY, MISPLACED_FUNCTIONS, isLanguageFunction } from './flow-expression-functions.mjs';
import { NUMBER_FUNCTIONS, decimalArithmetic, floatDecimals, isDecimalResult } from './flow-number-functions.mjs';
import { flowTicks } from './flow-ticks.mjs';
import {
  comparisonFailure,
  controlFailureText,
  controlResultFailure,
  flowTypeName,
  inputsFailureText,
  httpActionFailure,
  isNoAnswerInTime,
  integerFailure,
  loopScopeFailure,
  misplacedFunctionFailure,
  oneParameterFailure,
  parameterFailure,
  selectionFailure,
  skippedByBranch,
  skippedByCondition,
  skippedByParent,
  skippedWithoutItems,
  startsWithFailure,
  triggerFailureText,
  unknownFunctionFailure,
} from './flow-template-errors.mjs';
import { TIME_FUNCTIONS } from './flow-time-functions.mjs';
import { MAX_TIMER_DELAY, realNow, systemClock, systemIds } from './runtime-clock.mjs';
import { inspectSchema, validateFlowInput } from './flow-input-schema.mjs';
import { judgedAction } from './flow-judging.mjs';
import { itemFailure, missingPropertyFailure, propertyKey, sameName } from './flow-property-names.mjs';
export { validateFlowInput } from './flow-input-schema.mjs';
import { WINDOWS_TIME_ZONES } from './windows-time-zones.mjs';
import { effectiveEnvironmentVariables } from './secret-resolver.mjs';
import {
  isExactNumeric,
  parseExactJson,
  stringifyExactJson,
  decimalParts,
  compareNumeric,
  sumNumeric,
  multiplyNumeric,
  divideNumeric,
  exactNumeric,
} from './exact-numeric.mjs';
const EMPTY_VARIABLE_VALUES = Object.freeze({
  integer: () => 0,
  float: () => 0,
  boolean: () => false,
  string: () => '',
  array: () => [],
  object: () => null,
});
const VARIABLE_KINDS = Object.freeze({
  integer: 'integer',
  float: 'number',
  boolean: 'boolean',
  string: 'string',
  array: 'array',
  object: 'object',
});
const isNumberValue = (value) => isExactNumeric(value) || typeof value === 'number';
// What the variable that an action changes in place has to hold.
const CHANGED_IN_PLACE = {
  IncrementVariable: [isNumberValue, 'Numeric variable required.'],
  DecrementVariable: [isNumberValue, 'Numeric variable required.'],
  AppendToArrayVariable: [Array.isArray, 'Array variable required.'],
  AppendToStringVariable: [(value) => typeof value === 'string', 'String variable required.'],
};
// Microsoft's workflow definitions write a variable type in small letters or with a capital first letter, `Integer` for one.
export const variableType = (type) =>
  typeof type === 'string' && /^[A-Z][a-z]+$/.test(type) ? type.toLowerCase() : type;
/** Refuses a value that a variable of this type cannot take; `variable` is undefined when the run has none of this name. */
export function assertVariableValue(variable, value, name) {
  if (!variable) fail('Unknown flow variable.', 400, 'LocalFlowExpression');
  validateFlowInput(value, { type: VARIABLE_KINDS[variableType(variable.type)] }, name);
}
/** Refuses to change the value `prior` in place when the action, or what it adds, is of another kind. */
export function assertChangedInPlace({ type }, prior, added) {
  const [taken, message] = CHANGED_IN_PLACE[type];
  if (!taken(prior) || (type !== 'AppendToArrayVariable' && !taken(added))) fail(message);
}
/** The number that an Increment or Decrement variable action makes of `prior`. */
export function changedNumber({ type }, variable, prior, delta) {
  const adds = type === 'IncrementVariable';
  if (!isExactNumeric(prior) && !isExactNumeric(delta)) return prior + (adds ? delta : -delta);
  const kind = variableType(variable.type) === 'integer' ? 'Int64' : 'Decimal';
  return sumNumeric([prior, adds ? delta : multiplyNumeric([delta, -1])], kind);
}
/** The value that a variable starts with when its action names none. */
export const emptyVariable = (declared) => {
  const type = variableType(declared);
  if (!own(EMPTY_VARIABLE_VALUES, type)) fail('Unsupported variable type.');
  return EMPTY_VARIABLE_VALUES[type]();
};
const connectorAction = (action) => action?.type === 'OpenApiConnection' || action?.type === 'OpenApiConnectionWebhook';
const withoutAuthentication = (inputs) => {
  if (!inputs || typeof inputs !== 'object' || !Object.hasOwn(inputs, 'authentication')) return inputs;
  const { authentication, ...rest } = inputs; // NOSONAR: authentication is dropped on purpose
  return rest;
};
/**
 * The inputs of an action as it resolves them. A connector action's `authentication` names the connection's key
 * (`@parameters('$authentication')`, or a child flow's `X-MS-APIM-Tokens` trigger header); the local connection supplies identity,
 * so it is not evaluated.
 */
export function evaluatedInputs(action) {
  if (action.type === 'ApiConnection') return logicAppsInputs(action.inputs);
  return connectorAction(action) ? withoutAuthentication(action.inputs) : action.inputs;
}
const own = (o, k) => o != null && Object.hasOwn(o, k),
  clone = (v) => (v === undefined ? null : structuredClone(v));
const fail = (message, status = 501, code = 'LocalFlowUnsupported') => {
  throw new DataError(message, status, code);
};
const unsafe = (k) => ['__proto__', 'constructor', 'prototype'].includes(k);
// Action results of a loop iteration layer over the enclosing results (Object.create), so an iteration reads its own actions first.
const hasResult = (results, name) => {
  if (unsafe(String(name))) return false;
  for (let at = results; at && at !== Object.prototype; at = Object.getPrototypeOf(at))
    if (Object.hasOwn(at, name)) return true;
  return false;
};
// The action an expression names. Letter case does not matter for outputs(), body() and actions() (recorded 2026-12-31).
const resultName = (results, name) => {
  if (hasResult(results, name)) return name;
  for (let at = results; at && at !== Object.prototype; at = Object.getPrototypeOf(at)) {
    const key = propertyKey(at, name);
    if (key !== undefined) return key;
  }
  return name;
};
// The actions with every runAfter key in the spelling of the action it names: a key in another letter case names the same
// action (recorded 2026-12-31). Answers the same object when nothing differs.
function actionsWithDeclaredRunAfter(map, depth = 0) {
  if (!map || typeof map !== 'object' || Array.isArray(map) || depth > 16) return map;
  let changed = false;
  const entries = Object.entries(map).map(([name, action]) => {
    const next = actionWithDeclaredRunAfter(action, map, depth);
    changed ||= next !== action;
    return [name, next];
  });
  return changed ? Object.fromEntries(entries) : map;
}
function declaredRunAfter(runAfter, map) {
  if (!runAfter || typeof runAfter !== 'object' || Array.isArray(runAfter)) return runAfter;
  const keys = Object.keys(runAfter),
    declared = keys.map((key) => propertyKey(map, key) ?? key);
  // Two keys for one action stay as they are written, so the unknown one is reported.
  if (declared.every((key, index) => key === keys[index]) || new Set(declared).size < keys.length) return runAfter;
  return Object.fromEntries(keys.map((key, index) => [declared[index], runAfter[key]]));
}
function actionWithDeclaredRunAfter(action, map, depth) {
  if (!action || typeof action !== 'object' || Array.isArray(action)) return action;
  const changes = {},
    set = (key, value) => value !== action[key] && (changes[key] = value),
    inner = (branch) => {
      const actions = actionsWithDeclaredRunAfter(branch?.actions, depth + 1);
      return actions === branch?.actions ? branch : { ...branch, actions };
    };
  set('runAfter', declaredRunAfter(action.runAfter, map));
  set('actions', actionsWithDeclaredRunAfter(action.actions, depth + 1));
  set('else', inner(action.else));
  set('default', inner(action.default));
  if (action.cases && typeof action.cases === 'object') {
    const cases = Object.entries(action.cases).map(([name, branch]) => [name, inner(branch)]);
    if (cases.some(([name, branch]) => branch !== action.cases[name])) changes.cases = Object.fromEntries(cases);
  }
  return Object.keys(changes).length ? { ...action, ...changes } : action;
}
/** The definition with the names of runAfter spelled as the actions are. */
export function withDeclaredRunAfter(definition) {
  const actions = actionsWithDeclaredRunAfter(definition?.actions);
  return actions === definition?.actions ? definition : { ...definition, actions };
}
const builtins = new Set([...CONTROL_ACTIONS, ...Object.keys(FLOW_ACTIONS)]);
// A variable that an action writes (concurrent branches writing the same one need an explicit mock).
const WRITES = new Set([
  'SetVariable',
  'IncrementVariable',
  'DecrementVariable',
  'AppendToArrayVariable',
  'AppendToStringVariable',
]);
/** How deep child flows nest. The runs of row triggers that start each other are counted apart (flow-triggers.mjs). */
const FLOW_MAX_DEPTH = 16;
// A waiting action stops the interpreter: executeFlowDefinition answers { status: 'Waiting', suspended } instead of failing.
class FlowSuspended extends Error {
  constructor(actionPath, wait) {
    super('The flow run is waiting.');
    this.actionPath = actionPath;
    this.wait = wait;
  }
}
// Without an explicit connector runtime only the built-in Dataverse provider is routed, synchronously.
const legacyRuntime = createConnectorRuntime();
// The connector call an action or trigger makes, or null for built-in actions.
const connectorCall = (action) => {
  if (action?.type === 'ApiConnection') return logicAppsCall(action.inputs);
  if (action?.type === 'Http') return { connectorId: 'http', operationId: 'Http', connectionName: null };
  if (action?.type === 'Workflow')
    return { connectorId: CHILD_FLOW_CONNECTOR, operationId: 'RunChildFlow', connectionName: null };
  if (['OpenApiConnection', 'OpenApiConnectionWebhook'].includes(action?.type) && action.inputs?.host?.apiId)
    return {
      connectorId: connectorOf(action.inputs.host.apiId),
      operationId: action.inputs.host.operationId ?? null,
      connectionName: action.inputs.host.connectionName ?? null,
    };
  return null;
};
// The time limit of a connector action: it does not end a call (recorded 2026-12-24, two runs).
const callLimitOk = (limit) => Object.keys(limit ?? {}).join() === 'timeout' && durationMs(limit.timeout) !== null;
const paginationOk = (value) =>
  value &&
  typeof value === 'object' &&
  Object.keys(value).length === 1 &&
  Number.isInteger(value.minimumItemCount) &&
  value.minimumItemCount > 0 &&
  value.minimumItemCount <= 100000;
const secureOk = (value) =>
  value &&
  typeof value === 'object' &&
  Object.keys(value).length === 1 &&
  Array.isArray(value.properties) &&
  value.properties.every((p) => ['inputs', 'outputs'].includes(p));
// A connector action's runtimeConfiguration: paginationPolicy and secureData (outputs are then never journalled).
const runtimeConfigurationOk = (value, _dataverse) =>
  Boolean(value) &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.keys(value).length > 0 &&
  Object.entries(value).every(([k, v]) =>
    k === 'paginationPolicy' ? paginationOk(v) : k === 'secureData' && secureOk(v),
  );
// A Foreach's runtimeConfiguration.concurrency.repetitions (1-50): the degree of parallelism of its iterations
// (https://learn.microsoft.com/azure/logic-apps/logic-apps-workflow-actions-triggers#change-for-each-concurrency).
const foreachConcurrencyOk = (value) =>
  Boolean(value) &&
  typeof value === 'object' &&
  Object.keys(value).length === 1 &&
  value.concurrency &&
  typeof value.concurrency === 'object' &&
  Object.keys(value.concurrency).length === 1 &&
  Number.isInteger(value.concurrency.repetitions) &&
  value.concurrency.repetitions >= 1 &&
  value.concurrency.repetitions <= 50;
// A static result that is Disabled has no effect on the run: the action runs normally. Enabled static results (mocked
// outputs) are not approximated.
const disabledStaticResult = (value) =>
  Boolean(value) &&
  typeof value === 'object' &&
  Object.keys(value).every((k) => ['staticResultOptions', 'name'].includes(k)) &&
  value.staticResultOptions === 'Disabled' &&
  typeof value.name === 'string';
// An action's runtimeConfiguration without its Disabled staticResult; null when nothing else is left.
const withoutDisabledStaticResult = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !disabledStaticResult(value.staticResult))
    return value;
  const rest = { ...value };
  delete rest.staticResult;
  return Object.keys(rest).length ? rest : null;
};
// A Dataverse row trigger's runtimeConfiguration.concurrency.runs (1-100,
// https://learn.microsoft.com/azure/logic-apps/logic-apps-limits-and-config#looping-debatching-limits): committed-event
// runs are durable jobs run one at a time, which satisfies any such limit.
const triggerConcurrencyOk = (value) =>
  Boolean(value) &&
  typeof value === 'object' &&
  Object.keys(value).length === 1 &&
  value.concurrency &&
  typeof value.concurrency === 'object' &&
  Object.keys(value.concurrency).length === 1 &&
  Number.isInteger(value.concurrency.runs) &&
  value.concurrency.runs >= 1 &&
  value.concurrency.runs <= 100;
// operationOptions an action may carry locally: Sequential on a Foreach, DisableAsyncPattern on an HTTP or connector action
// (https://learn.microsoft.com/azure/logic-apps/logic-apps-workflow-actions-triggers#operation-options).
const operationOptionsOk = (action, connector) =>
  typeof action.operationOptions === 'string' &&
  action.operationOptions
    .split(',')
    .map((s) => s.trim())
    .every((o) => (o === 'Sequential' && action.type === 'Foreach') || (o === 'DisableAsyncPattern' && connector));
// Binding of one call: the reference it names, whether it resolves to a usable connection, and the provider.
function bindingOf(runtime, call, { connectionReferences, principal } = {}) {
  try {
    const r = runtime.resolve({ ...call, connectionReferences, principal });
    return {
      referenceLogicalName: r.referenceLogicalName,
      bound: r.bound,
      provider: r.provider,
      connectionId: r.connectionId,
      warnings: r.warnings ?? [],
    };
  } catch (error) {
    if (!error.code) throw error;
    return {
      referenceLogicalName: referenceOf(connectionReferences, call.connectionName),
      bound: false,
      provider: null,
      connectionId: null,
    };
  }
}
const unsupportedTriggerSettings = [
  'runtimeConfiguration',
  'runTimeConfiguration',
  'splitOn',
  'recurrence',
  'operationOptions',
];
// Secured outputs of an Http Request trigger (recorded 2026-12-22): the flow runs and answers as without the setting, and
// what the trigger received is kept secret (flowSealed, flow-runs.mjs). Another trigger with secured data is not recorded.
const securedTrigger = (trigger) => {
  const settings = trigger?.runtimeConfiguration;
  return (
    trigger?.type === 'Request' &&
    trigger.kind === 'Http' &&
    Object.keys(settings ?? {}).join() === 'secureData' &&
    secureOk(settings.secureData) &&
    settings.secureData.properties.every((property) => property === 'outputs')
  );
};
// Schema Validation on an Http Request trigger is the operationOptions value EnableSchemaValidation, the only option it accepts.
const schemaValidationOption = (trigger) =>
  trigger.kind === 'Http' &&
  typeof trigger.operationOptions === 'string' &&
  trigger.operationOptions.split(',').every((option) => option.trim() === 'EnableSchemaValidation');
// The schema's keywords are inspected for every Request trigger, so an unsupported schema fails whatever the body is. The body of
// an Http trigger is checked against the schema only when Schema Validation is on.
// A Power Pages trigger's input is never refused: the flow runs with what was sent (hosted session F8, envelope group, two
// runs, for a missing required field, a string for a number, an undeclared property and {}; the string for a number again
// 2027-01-01 on a standard and an enhanced site, two runs each).
/**
 * @param {object} trigger
 * @param {unknown} input
 * @param {{ isRequest?: boolean, diagnostic?: Function }} [options] `diagnostic` receives FLOW_TRIGGER_SCHEMA_MISMATCH for
 *   the request that starts a Power Pages flow (`isRequest`). A resume does not repeat it.
 */
export function validateTriggerInput(trigger, input, { isRequest = false, diagnostic } = {}) {
  const schema = trigger.inputs?.schema ?? {};
  if (trigger.kind === 'powerpages') {
    if (isRequest) reportSchemaMismatch(input, schema, diagnostic);
    return;
  }
  inspectSchema(schema, 0, { schemas: 0, checks: 0 });
  if (trigger.kind === 'Http' && !schemaValidationOption(trigger)) return;
  validateFlowInput(input, schema);
}
/** The hosted site says nothing about input that does not fit the trigger, so the finding does. */
function reportSchemaMismatch(input, schema, diagnostic) {
  try {
    validateFlowInput(input, schema);
  } catch (error) {
    diagnostic({
      code: 'FLOW_TRIGGER_SCHEMA_MISMATCH',
      severity: 'warning',
      message: `The page sent input that does not fit the trigger of this flow: ${error.message} The flow runs with what was sent, as on a hosted site.`,
    });
  }
}
const responseStatus = (code) => Number.isInteger(code) && code >= 200 && code <= 599 && (code < 300 || code >= 400);
// Recurrence (https://learn.microsoft.com/azure/connectors/connectors-native-recurrence#add-the-recurrence-trigger): frequency
// Second..Month, interval, optional startTime and timeZone, and a schedule of hours and minutes (Day, Week, Month), weekDays
// (Week) and monthDays (Month, -1 the last day: #workflow-definition---recurrence). timeZone is an IANA name resolved through
// Intl (no time-zone table): a startTime without Z or offset is wall-clock time in it; with Z the zone is ignored.
export const RECURRENCE_FREQUENCIES = Object.freeze({
  Second: 1000,
  Minute: 60000,
  Hour: 3600000,
  Day: 86400000,
  Week: 604800000,
  Month: null,
});
const WEEK_DAYS = Object.freeze(['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']);
const zoneFormats = new Map();
/** The wall-clock parts of an instant in an IANA time zone (month 0-based). */
export function zoneParts(ms, zone) {
  let format = zoneFormats.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    zoneFormats.set(zone, format);
  }
  const p = Object.fromEntries(format.formatToParts(ms).map((x) => [x.type, Number(x.value)]));
  return { year: p.year, month: p.month - 1, day: p.day, hour: p.hour, minute: p.minute, second: p.second };
}
/** The instant of a wall-clock time in a zone. A time in a daylight-saving gap keeps the offset before the change and a repeated
 * time takes its first instant, as the documented DST tables show (concepts-schedule-automated-recurring-tasks-workflows). */
export function zonedInstant({ year, month, day, hour = 0, minute = 0, second = 0 }, zone) {
  const wall = Date.UTC(year, month, day, hour, minute, second),
    offset = (at) => {
      const p = zoneParts(at, zone);
      return Date.UTC(p.year, p.month, p.day, p.hour, p.minute, p.second) - Math.floor(at / 1000) * 1000;
    };
  const first = wall - offset(wall),
    second2 = wall - offset(first);
  if (second2 === first) return first;
  const p = zoneParts(second2, zone);
  return Date.UTC(p.year, p.month, p.day, p.hour, p.minute, p.second) === wall ? second2 : first;
}
const knownZone = (zone) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};
function recurrenceIntegers(v, min, max, name, errors) {
  const list = [v].flat();
  if (
    !list.length ||
    list.some((n) => !Number.isInteger(n) || ((n < min || n > max) && !(name === 'monthDays' && n === -1)))
  )
    errors.push(
      'Recurrence schedule ' +
        name +
        ' must be integers from ' +
        (name === 'monthDays' ? '1 to 31 or -1' : min + ' to ' + max) +
        '.',
    );
  return [...new Set(list)].sort((a, b) => a - b);
}
function parseRecurrenceScheduleDays(s, frequency, schedule, errors) {
  if (s.weekDays !== undefined) {
    const days = [s.weekDays].flat();
    if (frequency !== 'Week') errors.push('Recurrence schedule weekDays needs the Week frequency.');
    if (!days.length || days.some((d) => !WEEK_DAYS.includes(d)))
      errors.push('Recurrence schedule weekDays must name Monday to Sunday.');
    schedule.weekDays = [...new Set(days.map((d) => WEEK_DAYS.indexOf(d)))];
  }
  if (s.monthDays !== undefined) {
    if (frequency !== 'Month') errors.push('Recurrence schedule monthDays needs the Month frequency.');
    schedule.monthDays = recurrenceIntegers(s.monthDays, 1, 31, 'monthDays', errors);
  }
}
function parseRecurrenceSchedule(value, errors) {
  const s = value.schedule;
  let schedule = null;
  if (!s || typeof s !== 'object' || Array.isArray(s)) errors.push('Recurrence schedule must be an object.');
  else {
    schedule = {};
    for (const key of Object.keys(s))
      if (!['hours', 'minutes', 'weekDays', 'monthDays'].includes(key))
        errors.push(
          'Unsupported recurrence schedule setting: ' + key + '; configure an explicit flow mock or disable it.',
        );
    if (!['Day', 'Week', 'Month'].includes(value.frequency))
      errors.push('A recurrence schedule needs the Day, Week or Month frequency.');
    if (s.hours !== undefined) schedule.hours = recurrenceIntegers(s.hours, 0, 23, 'hours', errors);
    if (s.minutes !== undefined) schedule.minutes = recurrenceIntegers(s.minutes, 0, 59, 'minutes', errors);
    parseRecurrenceScheduleDays(s, value.frequency, schedule, errors);
  }
  return schedule;
}
/* NOSONAR: single-pass routine, splitting it would change shared state */ function parseRecurrence(value) {
  const errors = [];
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return { errors: ['A recurrence needs { frequency, interval }.'] };
  for (const key of Object.keys(value))
    if (!['frequency', 'interval', 'startTime', 'timeZone', 'schedule'].includes(key))
      errors.push('Unsupported recurrence setting: ' + key + '; configure an explicit flow mock or disable it.');
  if (!own(RECURRENCE_FREQUENCIES, value.frequency))
    errors.push('Recurrence frequency must be Second, Minute, Hour, Day, Week or Month.');
  const interval = Number(value.interval ?? 1);
  if (!Number.isInteger(interval) || interval < 1) errors.push('Recurrence interval must be a positive integer.');
  // An IANA name Intl knows is used as is; a Windows id maps through the CLDR windowsZones table (windows-time-zones.mjs).
  // 'Coordinated Universal Time' (a Windows display name) is assumed to mean UTC.
  const named =
    value.timeZone === undefined || value.timeZone === 'Coordinated Universal Time' ? 'UTC' : String(value.timeZone);
  const zone = knownZone(named) ? named : (WINDOWS_TIME_ZONES[named] ?? named);
  if (!knownZone(zone))
    errors.push(
      'Recurrence timeZone ' +
        value.timeZone +
        ' is neither a Windows time-zone id in the CLDR table nor an IANA time zone the local Intl database knows.',
    );
  const text = String(value.startTime ?? ''),
    local = value.startTime !== undefined && !/(?:[zZ])|(?:[+-]\d\d:?\d\d$)/.test(text),
    wall = /^(\d{4})-(\d\d)-(\d\d)T(\d{1,2}):(\d\d)(?::(\d\d))?(?:\.\d+)?$/.exec(text);
  let start;
  if (value.startTime === undefined) start = null;
  else if (local && zone !== 'UTC' && errors.length === 0) {
    if (wall)
      start = zonedInstant(
        {
          year: +wall[1],
          month: +wall[2] - 1,
          day: +wall[3],
          hour: +wall[4],
          minute: +wall[5],
          second: +(wall[6] ?? 0),
        },
        zone,
      );
    else start = Number.NaN;
  } else start = Date.parse(local ? text + 'Z' : text);
  if (value.startTime !== undefined && !Number.isFinite(start)) errors.push('Recurrence startTime must be a date.');
  const schedule = value.schedule !== undefined ? parseRecurrenceSchedule(value, errors) : null;
  return { errors, frequency: value.frequency, interval, start, zone, schedule };
}
const unsupportedTrigger = (trigger, detail = '') => ({
  supported: false,
  kind: trigger.type ?? 'unknown',
  errors: [
    'Unsupported trigger ' +
      (trigger.type ?? 'unknown') +
      '/' +
      (trigger.kind ?? trigger.inputs?.host?.operationId ?? '') +
      detail +
      '; configure an explicit flow mock or disable it.',
  ],
});
function inspectRequestTrigger(trigger, settingErrors) {
  const requestInputs = (allowed) => {
    for (const key of Object.keys(trigger.inputs ?? {}))
      if (!allowed.includes(key)) settingErrors.push('Unsupported Request trigger input: ' + key);
  };
  if (trigger.kind === 'Button' || trigger.kind === 'powerpages') {
    requestInputs(['schema']);
    return {
      supported: !settingErrors.length,
      kind: trigger.kind === 'Button' ? 'manual' : 'powerpages',
      errors: settingErrors,
    };
  }
  if (trigger.kind === 'Http') {
    requestInputs(['schema', 'method', 'triggerAuthenticationType', 'triggerAllowedUsers']);
    if (trigger.inputs?.method !== undefined && !/^[A-Za-z]+$/.test(String(trigger.inputs.method)))
      settingErrors.push('Request trigger method must be an HTTP method.');
    return {
      supported: !settingErrors.length,
      kind: 'http',
      method: trigger.inputs?.method ? String(trigger.inputs.method).toUpperCase() : null,
      errors: settingErrors,
    };
  }
  return unsupportedTrigger(trigger);
}
function inspectRecurrenceTrigger(trigger, settingErrors) {
  const recurrence = parseRecurrence(trigger.recurrence);
  settingErrors.push(...recurrence.errors);
  return {
    supported: !settingErrors.length,
    kind: 'recurrence',
    recurrence: recurrence.errors.length
      ? null
      : {
          frequency: recurrence.frequency,
          interval: recurrence.interval,
          start: recurrence.start,
          zone: recurrence.zone,
          schedule: recurrence.schedule,
        },
    errors: settingErrors,
  };
}
function inspectPerformedTrigger(trigger, settingErrors) {
  const p = {};
  for (const [key, value] of Object.entries(trigger.inputs?.parameters ?? {})) {
    const field = key.replace(/^subscriptionRequest\//, '');
    if (!['catalog', 'category', 'entityname', 'sdkmessagename'].includes(field) || own(p, field))
      settingErrors.push('Unsupported Dataverse action trigger parameter: ' + key);
    else p[field] = value;
  }
  if (typeof p.sdkmessagename !== 'string' || !/^[A-Za-z_][\w.]*$/.test(p.sdkmessagename))
    settingErrors.push('The Dataverse action trigger needs an action name (sdkmessagename).');
  const table =
    p.entityname == null || ['', 'none', '(none)'].includes(String(p.entityname).toLowerCase())
      ? null
      : String(p.entityname);
  if (table !== null && !/^[a-z]\w*$/i.test(table))
    settingErrors.push('Dataverse action trigger table must be a logical name or none.');
  return {
    supported: !settingErrors.length,
    kind: 'dataverse-action',
    message: p.sdkmessagename ?? null,
    table,
    catalog: p.catalog ?? null,
    category: p.category ?? null,
    errors: settingErrors,
  };
}
function inspectConnectorTrigger(trigger, apiId, operationId, connectors, settingErrors) {
  const connectorId = connectorOf(apiId),
    hosted = connectors?.flowTriggers?.(connectorId, operationId);
  if (!hosted) return unsupportedTrigger(trigger, ' (' + connectorId + '; no pack flowTriggers entry hosts it)');
  let recurrence = null;
  if (own(trigger, 'recurrence')) {
    const parsed = parseRecurrence(trigger.recurrence);
    settingErrors.push(...parsed.errors);
    recurrence = { frequency: parsed.frequency, interval: parsed.interval, start: parsed.start };
    if (typeof hosted.poll !== 'function')
      settingErrors.push(
        'The pack flowTriggers entry for ' +
          connectorId +
          '/' +
          operationId +
          ' has no poll function for a recurrence.',
      );
  }
  return {
    supported: !settingErrors.length,
    kind: 'connector',
    connectorId,
    operationId,
    polling: own(trigger, 'recurrence'),
    ...(recurrence && !settingErrors.length ? { recurrence } : {}),
    errors: settingErrors,
  };
}
function inspectDataverseTrigger(trigger, settingErrors) {
  const raw = trigger.inputs.parameters ?? {},
    p = {};
  const errors = [];
  for (const [key, value] of Object.entries(raw)) {
    const field = key.replace(/^subscriptionRequest\//, '');
    if (
      !['message', 'entityname', 'scope', 'filteringattributes', 'filterexpression'].includes(field) ||
      Object.hasOwn(p, field)
    )
      errors.push('Unsupported Dataverse trigger parameter: ' + key);
    else p[field] = value;
  }
  if (!/^[a-z]\w*$/i.test(p.entityname ?? '')) errors.push('Dataverse trigger table is missing.');
  if (![1, 2, 3, 4, 5, 6, 7].includes(p.message))
    errors.push('Dataverse trigger change type must be an exported callback-registration message1-7.');
  if (p.scope !== 4)
    errors.push(
      'Dataverse trigger scope requires an identity/ownership adapter; only explicit Organization(4) is implemented.',
    );
  errors.push(...settingErrors);
  if (
    p.filteringattributes !== undefined &&
    (typeof p.filteringattributes !== 'string' ||
      (p.filteringattributes.trim() !== '' &&
        p.filteringattributes.split(',').some((v) => !/^\s*(?:[a-z]\w*|_[a-z]\w*_value)\s*$/i.test(v))))
  )
    errors.push('Trigger select columns require scalar logical names.');
  if (p.filterexpression !== undefined && typeof p.filterexpression !== 'string')
    errors.push('Trigger filter must be a source OData string.');
  return {
    supported: !errors.length,
    kind: 'dataverse',
    table: p.entityname,
    message: p.message,
    scope: p.scope,
    selectColumns:
      typeof p.filteringattributes === 'string' && p.filteringattributes.trim()
        ? p.filteringattributes.split(',').map((s) => s.trim())
        : [],
    filter: p.filterexpression ?? null,
    errors,
  };
}
/** The trigger kind a definition runs locally: manual (Button), powerpages, http (Request kind Http, started on demand),
 * recurrence, dataverse (row trigger) or connector (a pack flowTriggers entry; pass the connector runtime as connectors). */
export function inspectFlowTrigger(definition, { connectors } = {}) {
  const triggers = Object.values(definition?.triggers ?? {});
  if (triggers.length !== 1) return { supported: false, kind: 'unknown', errors: ['One source trigger is required.'] };
  const trigger = triggers[0],
    apiId = String(trigger.inputs?.host?.apiId ?? ''),
    operationId = trigger.inputs?.host?.operationId ?? null,
    dataverse = apiId.endsWith('/shared_commondataserviceforapps') && operationId === 'SubscribeWebhookTrigger';
  const performed = apiId.endsWith('/shared_commondataserviceforapps') && operationId === 'BusinessEventsTrigger';
  // A Recurrence trigger and a polling connector trigger carry their own recurrence; on any other trigger it is unsupported.
  const ownRecurrence =
    trigger.type === 'Recurrence' ||
    (['OpenApiConnectionWebhook', 'OpenApiConnection'].includes(trigger.type) && !dataverse && !performed);
  const settingErrors = unsupportedTriggerSettings
    .filter(
      (key) =>
        own(trigger, key) &&
        !(key === 'recurrence' && ownRecurrence) &&
        !(key === 'operationOptions' && schemaValidationOption(trigger)) &&
        !(
          key === 'runtimeConfiguration' &&
          (securedTrigger(trigger) || (dataverse && triggerConcurrencyOk(trigger.runtimeConfiguration)))
        ),
    )
    .map((key) => 'Unsupported source trigger setting: ' + key);
  settingErrors.push(...inspectTriggerConditions(trigger));
  if (trigger.type === 'Request') return inspectRequestTrigger(trigger, settingErrors);
  if (trigger.type === 'Recurrence') return inspectRecurrenceTrigger(trigger, settingErrors);
  if (performed && trigger.type === 'OpenApiConnectionWebhook') return inspectPerformedTrigger(trigger, settingErrors);
  if (['OpenApiConnectionWebhook', 'OpenApiConnection'].includes(trigger.type) && !dataverse)
    return inspectConnectorTrigger(trigger, apiId, operationId, connectors, settingErrors);
  if (!['OpenApiConnectionWebhook', 'OpenApiConnection'].includes(trigger.type)) return unsupportedTrigger(trigger);
  return inspectDataverseTrigger(trigger, settingErrors);
}
function equivalent(a, b) {
  if (isExactNumeric(a) || isExactNumeric(b)) return compareNumeric(a, b) === 0;
  if ((typeof a === 'boolean' && typeof b === 'number') || (typeof b === 'boolean' && typeof a === 'number'))
    return Number(a) === Number(b);
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && a.length !== b.length) return false;
  const ak = Object.keys(a),
    bk = Object.keys(b);
  return ak.length === bk.length && ak.every((k) => own(b, k) && equivalent(a[k], b[k]));
}
/** The case of a Switch for its value, as [name, case], or undefined when its default branch runs. */
export const switchCase = ({ cases }, value) => Object.entries(cases ?? {}).find(([, c]) => equivalent(c.case, value));
const ARITHMETIC_FUNCTIONS = new Set(['add', 'sub', 'mul', 'div', 'mod']);
const UNSUPPORTED_FUNCTION = 'Unsupported local flow function: ';
const isMisplaced = (name) => own(MISPLACED_FUNCTIONS, name.toLowerCase());
// The same refusal as fail(), with the function name carried on the error for the action inspection.
const unsupportedFunction = (name) => {
  try {
    fail(UNSUPPORTED_FUNCTION + name + (isMisplaced(name) ? '. ' + MISPLACED_FUNCTIONS[name.toLowerCase()] : ''));
  } catch (error) {
    error.unsupportedFunction = name;
    throw error;
  }
};
const invalidOperandCount = (name) => {
  try {
    fail('Invalid argument count for ' + name);
  } catch (error) {
    error.invalidOperandCount = true;
    throw error;
  }
};
// The functions that read an action by its name. A flow that calls one without a name cannot be turned on (recorded 2026-12-24;
// outputs() follows the others).
const ACTION_FUNCTIONS = new Set(['body', 'outputs', 'actionbody', 'actionoutputs']);
const missingActionName = (name) => {
  try {
    fail(`The template language function '${name}' must have at least one parameter.`);
  } catch (error) {
    error.missingActionName = true;
    throw error;
  }
};
// An evaluated number is an Integer when it is an exact numeric with scale 0 or a JavaScript integer, otherwise a Float.
// The equals function converts a null or undefined operand to "" when the other operand is a string or null.
// Switch and contains use equivalent directly, so they keep the exact match.
function blankForComparison(value, other) {
  return value == null && (typeof other === 'string' || other === null) ? '' : value;
}
function equalsFlowValues(a, b) {
  return equivalent(blankForComparison(a, b), blankForComparison(b, a));
}
function numericValueKind(value) {
  if (isExactNumeric(value)) return decimalParts(value).scale === 0 ? 'integer' : 'float';
  return Number.isInteger(value) ? 'integer' : 'float';
}
// A literal keeps the type its token declares: 5 is an Integer and 5.0 is a Float.
function literalNumericKind(node) {
  return node.numericType ?? (Number.isInteger(node.value) ? 'integer' : 'float');
}
function checkFlowCall(node) {
  const n = node.name.toLowerCase(),
    signature = Object.hasOwn(FLOW_EXPRESSION_ARITY, n) && FLOW_EXPRESSION_ARITY[n];
  if (!signature) unsupportedFunction(node.name);
  if (!node.args.length && ACTION_FUNCTIONS.has(n)) missingActionName(node.name);
  if (node.args.length < signature[0] || node.args.length > signature[1]) invalidOperandCount(node.name);
  return n;
}
// A call that is evaluated: a function that the language does not have or does not take here fails the expression, as recorded
// 2026-12-22 and 2026-12-24.
function evaluatedCall(node) {
  const n = node.name.toLowerCase();
  if (!isLanguageFunction(n)) throw unknownFunctionFailure(node.name);
  if (isMisplaced(n)) throw misplacedFunctionFailure(node.name);
  if (n === 'iterationindexes' ? node.args.length !== 1 : ACTION_FUNCTIONS.has(n) && node.args.length > 1)
    throw oneParameterFailure(node.name);
  return checkFlowCall(node);
}
// A condition object is { operator: operand | operands }. The designer writes and/or around a single row, so these
// groups take one or more operands; the and()/or() expression functions keep their own arity.
const CONDITION_GROUPS = new Set(['and', 'or']);
const isConditionObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && !isExactNumeric(value);
// The operands of and, or and not are conditions themselves, so null or a number among them is refused. A comparison also
// takes them as values.
const LOGICAL_OPERATORS = new Set([...CONDITION_GROUPS, 'not']);
const isNestedCondition = (operand, operator) =>
  LOGICAL_OPERATORS.has(operator) ? typeof operand === 'object' && !Array.isArray(operand) : isConditionObject(operand);
function flowConditionCall(value) {
  if (!isConditionObject(value) || Object.keys(value).length !== 1) fail('Unsupported flow condition.');
  const [name, args] = Object.entries(value)[0],
    operator = name.toLowerCase(),
    operands = [args].flat();
  if (!CONDITION_GROUPS.has(operator)) checkFlowCall({ name, args: operands });
  else if (!operands.length || operands.length > FLOW_EXPRESSION_ARITY[operator][1]) invalidOperandCount(name);
  return { name, operator, operands };
}
// Operands are evaluated in order, and only until the result is known.
function evaluateConditionGroup(operator, operands, evaluateOne) {
  const decisive = operator === 'or';
  for (const operand of operands) {
    const value = evaluateOne(operand);
    if (typeof value !== 'boolean') fail('Boolean arguments required.', 400, 'LocalFlowExpression');
    if (value === decisive) return decisive;
  }
  return !decisive;
}
function flowVariable(name, state) {
  // In any letter case, as parameters() (recorded 2026-12-31).
  const key = propertyKey(state.variables, name);
  if (key === undefined) fail('Unknown flow variable.', 400, 'LocalFlowExpression');
  return state.variables[key];
}
// variables() reports the type it was declared with; the name is evaluated once for both the value and the type.
function evaluateVariableOperand(node, state) {
  const variable = flowVariable(evaluate(node.args[0], state), state);
  return { value: variable.value, kind: variable.type === 'integer' ? 'integer' : 'float' };
}
function evaluateArithmeticOperand(node, n, state) {
  const operands = node.args.map((arg) => evaluateOperand(arg, state)),
    integer = operands.every((operand) => operand.kind === 'integer');
  return {
    value: evaluateArithmetic(
      n,
      operands.map((operand) => operand.value),
      node.name,
      integer,
    ),
    kind: integer ? 'integer' : 'float',
  };
}
// The functions whose number is a Float, also when it is a whole one.
const FLOAT_FUNCTIONS = new Set(['float', 'decimal', 'pow']);
// Evaluates a numeric operand once and returns its value with the Integer or Float kind taken from that evaluation.
function evaluateOperand(node, state) {
  if (node.kind === 'literal') return { value: node.value, kind: literalNumericKind(node) };
  if (node.kind !== 'call') {
    const value = evaluate(node, state);
    return { value, kind: numericValueKind(value) };
  }
  const n = evaluatedCall(node);
  if (ARITHMETIC_FUNCTIONS.has(n)) return evaluateArithmeticOperand(node, n, state);
  if (n === 'variables') return evaluateVariableOperand(node, state);
  const value = evaluate(node, state);
  return { value, kind: FLOAT_FUNCTIONS.has(n) ? 'float' : numericValueKind(value) };
}
// Inspect only expression syntax, never evaluate values or access a runtime identity.
// A dynamic variable name or malformed expression makes its read set unknown.
function visitFlowVariableReadNode(node, effects) {
  if (node.kind === 'call') {
    if (node.name.toLowerCase() === 'variables') {
      if (node.args.length === 1 && node.args[0].kind === 'literal' && typeof node.args[0].value === 'string')
        effects.reads.add(node.args[0].value);
      else effects.unknownReads = true;
    }
    for (const arg of node.args) visitFlowVariableReadNode(arg, effects);
  } else if (node.kind === 'property') {
    visitFlowVariableReadNode(node.object, effects);
    visitFlowVariableReadNode(node.key, effects);
  }
}
function inspectVariableReadExpression(value, effects) {
  try {
    if (value.startsWith('@') && !value.startsWith('@{')) {
      visitFlowVariableReadNode(parseFlowExpression(value.slice(1)), effects);
      return;
    }
    let cursor = 0;
    while (cursor < value.length) {
      const start = value.indexOf('@{', cursor);
      if (start < 0) break;
      const end = flowInterpolationEnd(value, start);
      if (!(start > cursor && value[start - 1] === '@')) {
        if (end === value.length) fail('Unterminated interpolated flow expression.');
        visitFlowVariableReadNode(parseFlowExpression(value.slice(start + 2, end)), effects);
      }
      cursor = end + 1;
    }
  } catch {
    // An action still reports its ordinary expression failure when executed alone.
    // With a concurrent writer, an unprovable read set cannot establish determinism.
    effects.unknownReads = true;
  }
}
function flowVariableReads(value, effects, depth = 0) {
  if (depth > 64) {
    effects.unknownReads = true;
    return;
  }
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) flowVariableReads(child, effects, depth + 1);
    return;
  }
  if (typeof value !== 'string' || value.startsWith('@@') || (!value.startsWith('@') && !value.includes('@{'))) return;
  inspectVariableReadExpression(value, effects);
}
// Project structured built-in inputs to the fields their runtime actually resolves.
// Schema descriptions, table headers/formats and variable declarations are literal metadata.
function flowReadInputs(action) {
  const inputs = action.inputs;
  if (WRITES.has(action.type)) return inputs?.value;
  switch (action.type) {
    case 'InitializeVariable':
      return (inputs?.variables ?? []).map((variable) => variable.value);
    case 'ParseJson':
      return inputs?.content;
    case 'Table':
      return [inputs?.from, ...(Array.isArray(inputs?.columns) ? inputs.columns.map((column) => column?.value) : [])];
    case 'Select':
      return [inputs?.from, inputs?.select];
    case 'Query':
      return [inputs?.from, inputs?.where];
    case 'Join':
      return [inputs?.from, inputs?.joinWith];
    default:
      return inputs;
  }
}
function inspectRunAfterCycles(map, prefix, errors) {
  const visiting = new Set(),
    visited = new Set();
  const check = (name) => {
    if (visiting.has(name)) {
      errors.push('Flow runAfter dependency cycle: ' + prefix + name);
      return;
    }
    if (visited.has(name)) return;
    visiting.add(name);
    for (const dep of Object.keys(map[name]?.runAfter ?? {})) if (own(map, dep)) check(dep);
    visiting.delete(name);
    visited.add(name);
  };
  for (const name of Object.keys(map)) check(name);
}
// Every action of a map with the actions it depends on, itself included: name -> Set. The walk also ends on a cycle.
function flowActionLineages(map) {
  const names = Object.keys(map),
    dependencies = new Map(
      names.map((name) => [name, Object.keys(map[name]?.runAfter ?? {}).filter((dep) => own(map, dep))]),
    );
  return new Map(
    names.map((name) => {
      const lineage = new Set([name]);
      for (const current of lineage) for (const dep of dependencies.get(current)) lineage.add(dep);
      return [name, lineage];
    }),
  );
}
// Two actions exclude each other when, somewhere in their lineages, two different actions accept no common status of the
// same predecessor. Actions that accept the same statuses of a predecessor form one class; `opposed` names, for a class,
// the classes that share no status with it, and only the classes that oppose another one are kept for each lineage.
function runAfterClasses(map) {
  const byDependency = new Map(),
    classesOf = new Map();
  for (const [name, action] of Object.entries(map))
    for (const [dependency, statuses] of Object.entries(action?.runAfter ?? {})) {
      if (!Array.isArray(statuses)) continue;
      const id = runAfterClassId(name, statuses),
        classes = byDependency.get(dependency) ?? new Map(),
        entry = classes.get(id) ?? { statuses, opposed: new Set() };
      classes.set(id, entry);
      byDependency.set(dependency, classes);
      classesOf.set(name, [...(classesOf.get(name) ?? []), entry]);
    }
  for (const classes of byDependency.values()) opposeClasses([...classes.values()]);
  return (lineage) =>
    new Set([...lineage].flatMap((name) => (classesOf.get(name) ?? []).filter((entry) => entry.opposed.size)));
}
// An invalid list (reported on its own) is a class for its action alone, so an action never opposes itself.
function runAfterClassId(name, statuses) {
  const valid = statuses.length > 0 && statuses.every((status) => typeof status === 'string');
  return valid ? JSON.stringify([...new Set(statuses)].sort((a, b) => Number(a > b) - Number(a < b))) : '/' + name;
}
function opposeClasses(classes) {
  for (const a of classes)
    for (const b of classes) if (a !== b && !a.statuses.some((status) => b.statuses.includes(status))) a.opposed.add(b);
}
function branchesExclusive(a, b) {
  const [few, many] = a.size <= b.size ? [a, b] : [b, a];
  for (const entry of few) for (const other of entry.opposed) if (many.has(other)) return true;
  return false;
}
/** The action maps inside an action, as [map, key prefix]: its own, those of its else and default branch, then its cases. */
export const actionBranches = (action, key) => [
  [action.actions, key + '/'],
  [action.else?.actions, key + '/else/'],
  [action.default?.actions, key + '/default/'],
  ...Object.entries(action.cases ?? {}).map(([c, v]) => [v?.actions, key + '/case:' + c + '/']),
];
function flowActionEffects(action, key, steps, acc) {
  if (acc === undefined) acc = { vars: new Set(), reads: new Set(), unknownReads: false, response: false };
  if (!action || typeof action !== 'object' || ['mock', 'disabled'].includes(steps[key]?.mode)) return acc;
  if (WRITES.has(action.type) && typeof action.inputs?.name === 'string') acc.vars.add(action.inputs.name);
  if (action.type === 'Response') acc.response = true;
  flowVariableReads([flowReadInputs(action), action.expression, action.foreach], acc);
  for (const [child, at] of actionBranches(action, key))
    for (const [name, childAction] of Object.entries(child ?? {}))
      flowActionEffects(childAction, at + name, steps, acc);
  return acc;
}
function reportConcurrentActionEffects(prefix, a, b, ea, eb, errors) {
  // variables() finds its variable in any letter case.
  const readBy = (effects) => (value) =>
    effects.unknownReads || [...effects.reads].some((name) => sameName(name, value));
  const shared = [...ea.vars].filter((value) => eb.vars.has(value)),
    read = [...ea.vars].filter(readBy(eb)).concat([...eb.vars].filter(readBy(ea)));
  if (!shared.length && !read.length && !(ea.response && eb.response)) return;
  let branchEffect;
  if (shared.length) branchEffect = 'write the variable ' + shared.join(', ');
  else if (read.length) branchEffect = 'write and read the variable ' + [...new Set(read)].join(', ');
  else branchEffect = 'both answer a Response';
  errors.push(
    'Concurrent action branches ' +
      branchEffect +
      ' and depend on the interleaving' +
      ((ea.vars.size && eb.unknownReads) || (eb.vars.size && ea.unknownReads)
        ? ' (a dynamic or malformed expression has an unknown variable read set)'
        : '') +
      '; configure an explicit workflow mock: ' +
      prefix +
      a +
      ' / ' +
      prefix +
      b,
  );
}
// The source actions of one definition.
const MAX_ACTIONS = 250;
function inspectActionMapConcurrency(map, prefix, inheritedSkip, steps, errors) {
  inspectRunAfterCycles(map, prefix, errors);
  const names = Object.keys(map),
    effectCache = new Map();
  const effectOf = (name) => {
    if (!effectCache.has(name)) effectCache.set(name, flowActionEffects(map[name], prefix + name, steps));
    return effectCache.get(name);
  };
  // A map over the action limit is refused, so its branches need no comparison.
  if (inheritedSkip || names.length > MAX_ACTIONS) return 0;
  const lineages = flowActionLineages(map),
    classesIn = runAfterClasses(map),
    classes = new Map(names.map((name) => [name, classesIn(lineages.get(name))]));
  let parallel = 0;
  for (let a = 0; a < names.length; a++)
    for (let b = a + 1; b < names.length; b++) {
      const [x, y] = [names[a], names[b]];
      if (lineages.get(x).has(y) || lineages.get(y).has(x) || branchesExclusive(classes.get(x), classes.get(y)))
        continue;
      parallel++;
      reportConcurrentActionEffects(prefix, x, y, effectOf(x), effectOf(y), errors);
    }
  return parallel;
}

/** Whether a flow definition answers with a Response action anywhere (scopes, branches and loops included). */
export const answersWithResponse = (actions) =>
  Object.values(actions ?? {}).some(
    (action) =>
      action?.type === 'Response' ||
      answersWithResponse(action?.actions) ||
      answersWithResponse(action?.else?.actions) ||
      answersWithResponse(action?.default?.actions) ||
      Object.values(action?.cases ?? {}).some((branch) => answersWithResponse(branch?.actions)),
  );

export function inspectFlowDefinition(
  definition,
  steps = {},
  { connectors, connectionReferences, principal, maxIterations = LOCAL_ITERATIONS, childFlow } = {},
) {
  definition = withDeclaredRunAfter(definition);
  const actions = [],
    errors = [],
    connections = new Map(),
    runtime = connectors ?? legacyRuntime,
    packActions = runtime.flowActions?.() ?? {};
  const declared = declaredIn(definition),
    offPath = readsOffPath(definition?.actions),
    executable = [];
  let count = 0,
    badRequest = false,
    parallel = 0;
  const unsentAuthentication = [],
    unknownFunctions = [],
    misplacedFunctions = [];
  // Only Basic and Raw authentication of an Http action is sent (connector-runtime.mjs httpRequest).
  const inspectHttpAuthentication = (action, key, connection) => {
    const authentication = action.inputs?.authentication;
    if (action.type !== 'Http' || authentication == null || !['http', 'fixture'].includes(connection?.provider)) return;
    const type = typeof authentication === 'string' ? authentication : String(authentication.type);
    if (HTTP_AUTHENTICATION_TYPES.includes(type.toLowerCase())) return;
    unsentAuthentication.push({ key, connection, type: type.startsWith('@') ? 'set by an expression' : type });
  };
  const bind = (call, key) => {
    const binding = bindingOf(runtime, call, { connectionReferences, principal }),
      id = call.connectionName ?? call.connectorId,
      entry = connections.get(id) ?? {
        name: call.connectionName,
        connectorId: call.connectorId,
        referenceLogicalName: binding.referenceLogicalName,
        connectionId: binding.connectionId,
        provider: binding.provider,
        bound: binding.bound,
        usedBy: [],
        warnings: binding.warnings ?? [],
      };
    entry.usedBy.push(key);
    connections.set(id, entry);
    return binding;
  };
  const inspectActionRoute = (name, action, key, mode) => {
    const call = ['OpenApiConnection', 'OpenApiConnectionWebhook', 'ApiConnection', 'Http', 'Workflow'].includes(
        action.type,
      )
        ? connectorCall(action)
        : null,
      dataverse = call?.connectorId === DATAVERSE_CONNECTOR && action.type === 'OpenApiConnection';
    const routed = Boolean(call) && (Boolean(connectors) || dataverse || call.connectorId === CHILD_FLOW_CONNECTOR),
      connection = routed ? bind(call, key) : null;
    const connector =
      routed &&
      (action.type !== 'ApiConnection' || (connection.bound && connection.provider?.startsWith('pack:'))) &&
      runtime.supports(call.connectorId, call.operationId, connection.provider ?? undefined) &&
      (connection.bound || !call.connectionName);
    const packAction = !call && own(packActions, action.type),
      supported = builtins.has(action.type) || packAction || connector;
    actions.push({
      key,
      name,
      type: action.type,
      operationId:
        action.type === 'ApiConnection' ? (call?.operationId ?? null) : (action.inputs?.host?.operationId ?? null),
      supported,
      mode,
      external:
        (action.type === 'OpenApiConnection' && !(dataverse && connector)) ||
        ['Http', 'ApiConnection', 'ApiConnectionWebhook', 'OpenApiConnectionWebhook'].includes(action.type),
      ...(connection
        ? {
            connection: {
              referenceLogicalName: connection.referenceLogicalName,
              bound: connection.bound,
              provider: connection.provider,
            },
          }
        : {}),
    });
    return { call, dataverse, routed, connection, connector, supported };
  };
  const inspectActionSupport = ({
    action,
    key,
    mode,
    inheritedSkip,
    inLoop,
    supported,
    connection,
    call,
    routed,
    override,
  }) => {
    if (!inheritedSkip && !supported && !['mock', 'disabled'].includes(mode)) {
      let message;
      if (connection && call.connectionName && !connection.bound)
        message =
          'Unbound connection reference ' +
          (connection.referenceLogicalName ?? call.connectionName) +
          ' for action ' +
          key +
          '; bind a local connection or configure an explicit action mock or disable it.';
      else {
        let reason = '';
        if (routed && runtime.unsupportedReason?.(call.connectorId, call.operationId))
          reason = ': ' + runtime.unsupportedReason(call.connectorId, call.operationId).replace(/\.$/, '');
        message =
          'Unsupported action ' +
          key +
          ' (' +
          action.type +
          ')' +
          reason +
          '; configure an explicit action mock or disable it.';
      }
      errors.push(message);
    }
    if (override && !['exported', 'mock', 'disabled'].includes(mode)) errors.push('Invalid action mode ' + key);
    if (action.type === 'Response' && inLoop) errors.push('Response is not allowed within a loop: ' + key);
  };
  const inspectActionSettings = (action, key, connector, dataverse) => {
    const configuration = withoutDisabledStaticResult(action.runtimeConfiguration);
    for (const setting of ['runtimeConfiguration', 'retryPolicy', 'operationOptions', 'limit', 'staticResults'])
      if (
        own(action, setting) &&
        !(
          setting === 'runtimeConfiguration' &&
          (configuration === null ||
            (connector && runtimeConfigurationOk(configuration, dataverse)) ||
            (action.type === 'Foreach' && foreachConcurrencyOk(configuration)))
        ) &&
        !(setting === 'operationOptions' && operationOptionsOk(action, connector)) &&
        !(setting === 'limit' && (action.type === 'Until' || (connector && callLimitOk(action.limit))))
      )
        errors.push(
          'Unsupported action setting ' + key + '/' + setting + '; configure an explicit mock or disable it.',
        );
  };
  const inspectConcurrentForeach = (action, key, inLoop) => {
    if (
      action.type !== 'Foreach' ||
      inLoop ||
      /* NOSONAR */ !((action.runtimeConfiguration?.concurrency?.repetitions ?? 1) > 1) ||
      String(action.operationOptions ?? '').includes('Sequential')
    )
      return;
    // The variables the loop body writes, without its mocked and disabled actions at any depth.
    const written = new Set();
    for (const [name, child] of Object.entries(action.actions ?? {}))
      for (const variable of flowActionEffects(child, key + '/' + name, steps).vars) written.add(variable);
    if (written.size)
      errors.push(
        'Foreach ' +
          key +
          ' runs its iterations concurrently and writes the variable ' +
          [...written].join(', ') +
          '; Mirage refuses concurrent variable writes because their result depends on the interleaving: set concurrency to 1 or configure an explicit workflow mock.',
      );
  };
  const inspectRetryPolicy = (action, key, connector) => {
    if (!(action.inputs && typeof action.inputs === 'object' && own(action.inputs, 'retryPolicy'))) return;
    if (builtins.has(action.type)) {
      badRequest = true;
      errors.push('A retry policy is not allowed on built-in action ' + key);
    } else if (!connector) errors.push('Unsupported action retry policy ' + key);
    else
      try {
        parseRetryPolicy(action.inputs.retryPolicy);
      } catch (error) {
        badRequest = true;
        errors.push('Invalid retry policy ' + key + ': ' + error.message);
      }
  };
  const inspectUntilAction = (action, key) => {
    const limit = action.limit ?? {};
    if (typeof action.expression !== 'string' && !(action.expression && typeof action.expression === 'object'))
      errors.push('Until requires an expression: ' + key);
    if (
      !limit ||
      typeof limit !== 'object' ||
      Array.isArray(limit) ||
      Object.keys(limit).some((k) => !['count', 'timeout'].includes(k)) ||
      (limit.count !== undefined && !(Number.isInteger(limit.count) && limit.count >= 1 && limit.count <= 5000)) ||
      (limit.timeout !== undefined && durationMs(limit.timeout) === null)
    )
      errors.push('Until limit takes count (1-5000) and an ISO 8601 timeout: ' + key);
    else if ((limit.count ?? 60) > maxIterations)
      errors.push(
        'Until ' +
          key +
          ' limit.count ' +
          (limit.count ?? 60) +
          ' exceeds the local iteration limit (' +
          maxIterations +
          ').',
      );
  };
  const inspectDataverseParameters = (action, key, connector, dataverse) => {
    if (!(connector && dataverse)) return;
    const spec = dataverseParameters(action.inputs.host.operationId);
    for (const [parameter, value] of Object.entries(action.inputs.parameters ?? {}))
      if (!spec?.allowed(parameter) || (parameter === 'item' && !takesItem(action, value)))
        errors.push('Unsupported Dataverse parameter ' + key + '/' + parameter);
    // A column that no source has is asked for as metadata (flow-readiness.mjs), and the action fails when it runs.
    errors.push(...extraParameters(unknownFieldsOf(action, runtime).related));
  };
  const inspectChangeSet = (action, key) => {
    const inner = Object.entries(action.actions ?? {}),
      names = new Set(inner.map(([, child]) => child?.inputs?.host?.connectionName ?? null));
    if (!inner.length) errors.push('A changeset needs at least one action: ' + key);
    if (names.size > 1) errors.push('Changeset actions must share one Dataverse connection: ' + key);
    for (const [name, child] of inner) {
      const call = connectorCall(child);
      if (
        child?.type !== 'OpenApiConnection' ||
        call?.connectorId !== DATAVERSE_CONNECTOR ||
        !CHANGESET_OPERATIONS.includes(call.operationId)
      )
        errors.push('A changeset holds only Dataverse Add, Update, Upsert and Delete row actions: ' + key + '/' + name);
      if (Object.keys(child?.runAfter ?? {}).length)
        errors.push('Changeset actions cannot depend on each other: ' + key + '/' + name);
      if (steps[key + '/' + name])
        errors.push('Changeset actions run together; configure the changeset, not ' + key + '/' + name);
    }
  };
  const inspectActionRunAfter = (action, key, map) => {
    if (
      action.runAfter != null &&
      (!action.runAfter || typeof action.runAfter !== 'object' || Array.isArray(action.runAfter))
    )
      errors.push('Invalid runAfter ' + key);
    for (const [dependency, statuses] of Object.entries(action.runAfter ?? {}))
      if (
        !own(map, dependency) ||
        !Array.isArray(statuses) ||
        statuses.length === 0 ||
        statuses.some((x) => !['Succeeded', 'Failed', 'Skipped', 'TimedOut'].includes(x))
      )
        errors.push('Invalid runAfter dependency ' + key + '/' + dependency);
  };
  const inspectExecutableAction = (action, key, depth, connector, dataverse, inLoop) => {
    const name = key.split('/').at(-1);
    if (action.type === 'InitializeVariable' && depth > 0)
      errors.push('InitializeVariable requires the workflow global level: ' + key);
    if (action.type === 'Response') {
      const raw = action.inputs?.statusCode ?? 200;
      if ((typeof raw !== 'string' || !raw.startsWith('@')) && !responseStatus(Number(raw)))
        errors.push('Response requires a 2xx, 4xx or 5xx status code: ' + key);
    }
    inspectActionSettings(action, key, connector, dataverse);
    inspectConcurrentForeach(action, key, inLoop);
    inspectRetryPolicy(action, key, connector);
    if (action.type === 'Until') inspectUntilAction(action, key);
    inspectDataverseParameters(action, key, connector, dataverse);
    if (action.type === 'ChangeSet') inspectChangeSet(action, key);
    const expressions = inspectActionExpressions(action, key);
    errors.push(
      ...expressions.errors,
      ...undeclaredActions(action, name, declared),
      ...undeclaredVariables(action, name, declared.variables),
      ...(offPath.get(key) ?? []),
    );
    if (action.type === 'Workflow' && childFlow) {
      const id = canonicalId(action.inputs?.host?.workflowReferenceName);
      const child = childFlow(id);
      const fault = childFlowFault(id, child);
      // A child that no flow can start has its own reason (childFlowRefusal).
      if (fault && !childTriggerRefusal(child.definition)) errors.push(fault.message);
    }
    executable.push([name, action]);
    unknownFunctions.push(...expressions.unknown.map((name) => ({ key, name })));
    misplacedFunctions.push(...expressions.misplaced.map((name) => ({ key, name })));
  };
  const visitBranches = (action, key, depth, skipped, loop) => {
    if (action.actions) visit(action.actions, key + '/', depth + 1, skipped, loop);
    if (action.else?.actions) visit(action.else.actions, key + '/else/', depth + 1, skipped, loop);
    for (const [caseName, branch] of Object.entries(action.cases ?? {})) {
      if (branch === null && !skipped)
        errors.push(
          `Case ${caseName} of Switch ${key} is null: a case is an object with its value (case) and its actions. Correct it or remove it.`,
        );
      visit(branch?.actions ?? {}, key + '/case:' + caseName + '/', depth + 1, skipped, loop);
    }
    if (action.default?.actions) visit(action.default.actions, key + '/default/', depth + 1, skipped, loop);
  };
  const visit = (map, prefix = '', depth = 0, inheritedSkip = false, inLoop = false) => {
    if (depth > 16 || !map || typeof map !== 'object' || Array.isArray(map)) {
      errors.push('Invalid or excessive action nesting.');
      return;
    }
    for (const [name, action] of Object.entries(map)) {
      const key = prefix + name;
      count++;
      if (unsafe(name) || !action || typeof action !== 'object') {
        errors.push('Invalid action ' + key);
        continue;
      }
      judgedAction(key, () => {
        const override = steps[key],
          mode = override?.mode ?? 'exported',
          routedAction = inspectActionRoute(name, action, key, mode);
        const { call, dataverse, routed, connection, connector, supported } = routedAction;
        inspectActionSupport({
          action,
          key,
          mode,
          inheritedSkip,
          inLoop,
          supported,
          connection,
          call,
          routed,
          override,
        });
        if (!inheritedSkip && !['mock', 'disabled'].includes(mode))
          inspectExecutableAction(action, key, depth, connector, dataverse, inLoop);
        if (supported && !inheritedSkip && !['mock', 'disabled'].includes(mode))
          inspectHttpAuthentication(action, key, connection);
        inspectActionRunAfter(action, key, map);
        const skipped = inheritedSkip || ['disabled', 'mock'].includes(mode),
          loop = inLoop || ['Foreach', 'Until'].includes(action.type);
        visitBranches(action, key, depth, skipped, loop);
      });
    }
    parallel += inspectActionMapConcurrency(map, prefix, inheritedSkip, steps, errors);
  };
  visit(definition?.actions ?? {});
  errors.push(...repeatedVariables(executable));
  if (count > MAX_ACTIONS) errors.push('Local flow limit is ' + MAX_ACTIONS + ' source actions.');
  const triggers = Object.entries(definition?.triggers ?? {}),
    triggerCall = triggers.length === 1 ? connectorCall(triggers[0][1]) : null;
  if (triggerCall && (connectors || triggerCall.connectorId === DATAVERSE_CONNECTOR))
    bind(triggerCall, 'trigger:' + triggers[0][0]);
  for (const key of Object.keys(steps))
    if (!actions.some((a) => a.key === key)) errors.push('Unknown configured action ' + key);
  const warnings = [...connections.values()].flatMap((entry) =>
    entry.warnings.map((warning) => ({
      code: warning.code,
      severity: 'warning',
      connector: entry.connectorId,
      connectionId: entry.connectionId,
      actions: entry.usedBy,
      message: `Connector ${entry.connectorId} (connection ${entry.connectionId}): ${warning.message}`,
    })),
  );
  if (unsentAuthentication.length)
    warnings.push({
      code: 'HTTP_AUTHENTICATION_NOT_SENT',
      severity: 'warning',
      connector: 'http',
      connectionId: unsentAuthentication[0].connection.connectionId ?? null,
      actions: unsentAuthentication.map(({ key }) => key),
      message:
        'Http requests go out without the authentication of ' +
        unsentAuthentication.map(({ key, type }) => `${key} (${type})`).join(', ') +
        ': only the types Basic and Raw are sent locally.',
    });
  for (const [functions, problem] of [
    [unknownFunctions, NO_FUNCTION],
    [misplacedFunctions, MISPLACED_FUNCTION],
  ])
    if (functions.length)
      warnings.push({
        code: 'FLOW_FUNCTION_UNKNOWN',
        severity: 'warning',
        actions: [...new Set(functions.map(({ key }) => key))],
        message:
          problem +
          [...new Set(functions.map(({ key, name }) => `${name} (${key})`))].join(', ') +
          ': the action fails when it runs, as it does in Power Automate.',
      });
  const conditionFault = triggerConditionFault(definition);
  if (conditionFault)
    warnings.push({ code: 'FLOW_FUNCTION_UNKNOWN', severity: 'warning', actions: [], message: conditionFault });
  return {
    supported: errors.length === 0,
    ...(badRequest ? { badRequest } : {}),
    ...(parallel ? { parallel } : {}),
    actions,
    connections: [...connections.values()].map(({ warnings, ...entry }) => entry),
    // Connector warnings of the bound connections (a custom connector OAuth flow that needs a static token): the flow
    // still runs, and a call on that connection answers 501 OperationUnsupported. An Http action whose authentication is not
    // sent and a function that the language does not have are warnings too.
    ...(warnings.length ? { warnings } : {}),
    errors,
    inputSchema: Object.values(definition?.triggers ?? {}).find((t) => t.type === 'Request')?.inputs?.schema ?? null,
  };
}
/** Parse WDL expressions without JavaScript evaluation or ambient process access. */
export function parseFlowExpression(source) {
  let i = 0,
    depth = 0;
  const nodeDepths = new WeakMap();
  const checkedNode = (node) => {
    let height = 1;
    let children = [];
    if (node.kind === 'call') children = node.args;
    else if (node.kind === 'property') children = [node.object, node.key];
    for (const child of children) height = Math.max(height, 1 + (nodeDepths.get(child) ?? 1));
    if (height > 64) fail('Flow expression nesting exceeds 64.');
    nodeDepths.set(node, height);
    return node;
  };
  const ws = () => {
    while (/\s/.test(source[i] ?? '') && i < source.length) i++;
  };
  const parseString = () => {
    i++;
    let value = '';
    for (;;) {
      if (i >= source.length) fail('Unterminated flow expression string.');
      if (source[i] === "'") {
        i++;
        if (source[i] === "'") {
          value += "'";
          i++;
          continue;
        }
        break;
      }
      value += source[i++];
    }
    return { kind: 'literal', value };
  };
  const parseArguments = () => {
    i++;
    const args = [];
    ws();
    while (source[i] !== ')') {
      args.push(parse());
      ws();
      if (source[i] === ',') {
        i++;
        ws();
        if (source[i] === ')') fail('Flow expression argument is missing.');
        continue;
      }
      if (source[i] !== ')') fail('Flow expression argument separator is missing.');
    }
    i++;
    return args;
  };
  const parsePrimary = () => {
    if (source[i] === "'") return parseString();
    const rest = source.slice(i),
      token = /^-?(?=\.?\d)\d*(?:\.\d+)?/.exec(rest) ?? /^[a-zA-Z_]\w*/.exec(rest);
    if (!token) fail('Unsupported flow expression syntax.');
    i += token[0].length;
    ws();
    if (source[i] === '(') return { kind: 'call', name: token[0], args: parseArguments() };
    if (/^-?\.?\d/.test(token[0]))
      return {
        kind: 'literal',
        value: token[0].includes('.') ? Number(token[0]) : exactNumeric(token[0], 'Int64'),
        numericType: token[0].includes('.') ? 'float' : 'integer',
      };
    if (['true', 'false', 'null'].includes(token[0])) return { kind: 'literal', value: JSON.parse(token[0]) };
    return fail('Unsupported bare flow expression identifier.');
  };
  /* NOSONAR: single-pass routine, splitting it would change shared state */ const parseProperties = (node) => {
    for (;;) {
      ws();
      let optional = false;
      if (source[i] === '?') {
        optional = true;
        i++;
      }
      if (source[i] === '[') {
        i++;
        const key = parse();
        ws();
        if (source[i++] !== ']') fail('Flow property bracket is missing.');
        node = checkedNode({ kind: 'property', object: node, key, optional, source });
      } else if (source[i] === '.') {
        i++;
        const key = /^\w+/.exec(source.slice(i));
        if (!key) fail('Flow property name is missing.');
        i += key[0].length;
        node = checkedNode({
          kind: 'property',
          object: node,
          key: { kind: 'literal', value: key[0] },
          optional,
          source,
        });
      } else {
        if (optional) fail('Optional property operator needs a property.');
        break;
      }
    }
    return node;
  };
  const parse = () => {
    if (++depth > 64) fail('Flow expression nesting exceeds 64.');
    ws();
    let node = checkedNode(parsePrimary());
    node = parseProperties(node);
    depth--;
    return node;
  };
  const result = parse();
  ws();
  if (i !== source.length) fail('Unsupported trailing flow expression syntax.');
  return result;
}

// The diagnostic keeps its code and message. What failed (an unsupported function, by name, an operand count or a missing action
// name) is carried as a non-enumerable property.
function flowDiagnostic(error) {
  const diagnostic = { code: error.code ?? 'LocalFlowUnsupported', message: error.message };
  for (const property of ['unsupportedFunction', 'invalidOperandCount', 'missingActionName'])
    if (error[property] !== undefined)
      Object.defineProperty(diagnostic, property, { value: error[property], enumerable: false });
  return diagnostic;
}
/** Pure syntax/function diagnostics. Dynamic properties and argument types require an explicit runtime input. */
export function inspectFlowExpression(source) {
  try {
    if (typeof source !== 'string') fail('A flow expression must be a string.');
    const root = parseFlowExpression(source.startsWith('@') ? source.slice(1) : source),
      pending = [root];
    while (pending.length) {
      const node = pending.pop();
      if (node.kind === 'call') {
        checkFlowCall(node);
        pending.push(...node.args);
      } else if (node.kind === 'property') pending.push(node.object, node.key);
    }
    return { supported: true, diagnostics: [] };
  } catch (error) {
    return { supported: false, diagnostics: [flowDiagnostic(error)] };
  }
}

// A function that the language does not have: it fails the action, or the call of the trigger, when it is evaluated.
const NO_FUNCTION = 'Workflow expressions have no function ';
const MISPLACED_FUNCTION = 'The inputs of an action do not take the function ';
const isUnknownFunction = ({ unsupportedFunction: name }) => name !== undefined && !isLanguageFunction(name);
const unknownConditionFunctions = (trigger) =>
  [trigger?.conditions]
    .flat()
    .flatMap((condition) => inspectFlowExpression(condition?.expression).diagnostics)
    .filter(isUnknownFunction)
    .map((diagnostic) => diagnostic.unsupportedFunction);
/** Why no call of the trigger starts a run: its conditions call a function that the language does not have. Else null. */
export function triggerConditionFault(definition) {
  const unknown = unknownConditionFunctions(Object.values(definition?.triggers ?? {})[0]);
  if (!unknown.length) return null;
  const names = [...new Set(unknown)].join(', ');
  return `${NO_FUNCTION}${names} (trigger condition): a call of the trigger fails and starts no run, as in Power Automate.`;
}
function inspectTriggerConditions(trigger) {
  if (!own(trigger, 'conditions')) return [];
  if (!Array.isArray(trigger.conditions) || trigger.conditions.length > 100)
    return ['Trigger conditions must be an array of at most 100 expression objects.'];
  const errors = [];
  for (let index = 0; index < trigger.conditions.length; index++) {
    const condition = trigger.conditions[index];
    if (
      !condition ||
      typeof condition !== 'object' ||
      Array.isArray(condition) ||
      Object.keys(condition).some((key) => key !== 'expression') ||
      typeof condition.expression !== 'string' ||
      !condition.expression.startsWith('@') ||
      condition.expression.startsWith('@{') ||
      condition.expression.startsWith('@@')
    ) {
      errors.push('Trigger condition ' + index + ' requires an @expression.');
      continue;
    }
    for (const diagnostic of inspectFlowExpression(condition.expression).diagnostics.filter(
      (found) => !isUnknownFunction(found),
    ))
      errors.push('Trigger condition ' + index + ': ' + diagnostic.message);
  }
  return errors;
}

// Every string an action evaluates: its inputs (Select, Query and Table sources included), the Switch expression and the
// foreach source. An If or Until condition is inspected by its operators instead.
export function valueStrings(value) {
  if (typeof value === 'string') return [value];
  return value && typeof value === 'object' ? Object.values(value).flatMap(valueStrings) : [];
}
// Each @{...} segment of an interpolated string, except a segment escaped as @@{...}. Every source starts with @,
// so inspectFlowExpression parses exactly the text the runtime parses.
function interpolationSources(value) {
  const sources = [];
  let start = value.indexOf('@{');
  while (start >= 0) {
    const end = flowInterpolationEnd(value, start);
    // One without its end is no expression, so it is as malformed as an empty one.
    const closed = end < value.length;
    if (!(start > 0 && value[start - 1] === '@')) sources.push('@' + (closed ? value.slice(start + 2, end) : ''));
    start = value.indexOf('@{', end + 1);
  }
  return sources;
}
// The expression sources a string holds, following resolveFlowValue: "@@" is literal text, a string that starts with
// "@" but not "@{" is one expression, and anything else is read for interpolated segments.
export function expressionSources(value) {
  if (value.startsWith('@@')) return [];
  if (value.startsWith('@') && !value.startsWith('@{')) return [value];
  return interpolationSources(value);
}
function stringDiagnostics(value) {
  return valueStrings(value)
    .flatMap(expressionSources)
    .flatMap((source) => inspectFlowExpression(source).diagnostics);
}
// The errors the runtime raises for a condition's operators: an unsupported function or operator, a wrong operand count
// and a value that is no condition, in nested groups and operand expressions too.
function conditionDiagnostics(value) {
  if (typeof value === 'string')
    return stringDiagnostics(value).filter((diagnostic) => refusesFlow(diagnostic) || diagnostic.invalidOperandCount);
  try {
    const { operator, operands } = flowConditionCall(value);
    return operands.flatMap((operand) =>
      isNestedCondition(operand, operator)
        ? conditionDiagnostics(operand)
        : valueStrings(operand).flatMap(conditionDiagnostics),
    );
  } catch (error) {
    // An operator is no function: one that is unknown refuses the flow.
    const { code, message } = flowDiagnostic(error);
    return [{ code, message }];
  }
}
// An Until without an expression object or string already has its own error.
function hasCondition(action) {
  if (action.type === 'If') return true;
  return (
    action.type === 'Until' && ['string', 'object'].includes(typeof action.expression) && action.expression !== null
  );
}
// Only an unsupported function and a missing action name refuse the flow for an ordinary expression: a malformed one keeps its
// runtime failure, which an action can route with runAfter. So does a function that the language does not have, in the inputs of
// an action (recorded 2026-12-22) and in a condition, a loop or a Switch (recorded 2026-12-23), and one that the inputs of an
// action do not take (recorded 2026-12-24).
// Answers { errors, unknown, misplaced }: the refusals, and the names of the functions that only fail their action.
const refusesFlow = ({ unsupportedFunction: name, missingActionName: missing }) => name !== undefined || missing;
function inspectActionExpressions(action, key) {
  const condition = hasCondition(action),
    inputs = stringDiagnostics(action.inputs).filter(refusesFlow),
    // A webhook may take listCallbackUrl(), so it stays refused there.
    misplaced = String(action.type).endsWith('Webhook')
      ? []
      : inputs.filter(({ unsupportedFunction: name }) => name !== undefined && isMisplaced(name));
  const found = [
    ...inputs.filter((diagnostic) => !misplaced.includes(diagnostic)),
    ...stringDiagnostics([action.foreach, condition ? undefined : action.expression]).filter(refusesFlow),
    ...(condition ? conditionDiagnostics(action.expression) : []),
  ];
  return {
    errors: found
      .filter((diagnostic) => !isUnknownFunction(diagnostic))
      .map(
        (diagnostic) =>
          'Unsupported expression in ' +
          key +
          ': ' +
          diagnostic.message +
          '; configure an explicit action mock or disable it.',
      ),
    unknown: found.filter(isUnknownFunction).map((diagnostic) => diagnostic.unsupportedFunction),
    misplaced: misplaced.map((diagnostic) => diagnostic.unsupportedFunction),
  };
}

/** Why an action fails whenever it runs: the functions in its expressions that do not exist, or not in its inputs. */
export function actionFunctionFaults(key, action) {
  const { unknown, misplaced } = inspectActionExpressions(action, key);
  return [
    [unknown, NO_FUNCTION],
    [misplaced, MISPLACED_FUNCTION],
  ].flatMap(([names, problem]) =>
    names.length
      ? [`Action ${key}: ${problem}${[...new Set(names)].join(', ')}. It fails when it runs, as in Power Automate.`]
      : [],
  );
}

// The names of every action of a definition and of the variables its actions initialize, whatever their scope.
function declaredNames(actions, names, depth = 0) {
  if (!actions || typeof actions !== 'object' || depth > 16) return names;
  for (const [name, action] of Object.entries(actions)) {
    names.actions[name] = true;
    if (!action || typeof action !== 'object') continue;
    judgedAction(name, () => {
      if (action.type === 'InitializeVariable')
        for (const variable of [action.inputs?.variables].flat())
          if (variable?.name) names.variables[variable.name] = true;
      for (const branch of [action, action.else, action.default, ...Object.values(action.cases ?? {})])
        declaredNames(branch?.actions, names, depth + 1);
    });
  }
  return names;
}
function literalReferences(source) {
  const found = [],
    pending = [];
  try {
    pending.push(parseFlowExpression(source.slice(1)));
  } catch {
    return found; // A malformed expression has its own failure.
  }
  while (pending.length) {
    const node = pending.pop();
    if (node.kind === 'property') pending.push(node.object, node.key);
    if (node.kind !== 'call') continue;
    pending.push(...node.args);
    const [name] = node.args;
    if (name?.kind === 'literal' && typeof name.value === 'string')
      found.push({ reads: node.name.toLowerCase(), name: name.value });
    else if (name) found.push({ reads: node.name.toLowerCase(), name: null });
  }
  return found;
}
const literalReferencesOf = (value) => valueStrings(value).flatMap(expressionSources).flatMap(literalReferences);
/** Whether an expression in `value`, an action or a trigger, reads the flow parameter, or one that only the run can name. */
export const readsParameter = (value, parameter) =>
  literalReferencesOf(value).some(
    ({ reads, name }) => reads === 'parameters' && (name === null || name.toLowerCase() === parameter.toLowerCase()),
  );
const declaredIn = (definition) => ({
  ...declaredNames(definition?.actions, { actions: {}, variables: {} }),
  triggers: definition?.triggers ?? {},
});
// A flow whose action inputs name an action in outputs() or body(), or a variable, that the flow does not have cannot be turned on
// (recorded 2026-12-31 and 2027-01-01, two runs each, with these texts). Names match in any letter case.
const missingNames = (action, functions, names) => [
  ...new Set(
    literalReferencesOf(action.inputs)
      .filter(({ reads, name }) => functions.includes(reads) && name !== null && propertyKey(names, name) === undefined)
      .map(({ name }) => name),
  ),
];
function undeclaredActions(action, name, declared) {
  const missing = [
    ...new Set([
      ...missingNames(action, ['outputs'], declared.actions),
      // body() of a trigger is not recorded.
      ...missingNames(action, ['body'], { ...declared.actions, ...declared.triggers }),
    ]),
  ];
  if (!missing.length) return [];
  return [
    `The template validation failed: 'The action(s) '${missing.join(', ')}' referenced by 'inputs' in action '${name}' are not defined in the template.'.`,
  ];
}
const undeclaredVariables = (action, name, declared) =>
  missingNames(action, ['variables'], declared).map(
    (variable) =>
      `The inputs of workflow run action '${name}' of type '${action.type}' are not valid. The variable '${variable}' must be initialized before it can be used inside action '${name}'.`,
  );

/**
 * The actions that an action reads and cannot, as the texts of the refusals by the key of the reading action. body(), outputs() and
 * actions() read an action on the runAfter path only, not one of a parallel branch or a later one in the same loop, and body() reads
 * neither its own action nor a scope or loop around it. That holds for the inputs and for the expression of an If, Switch, Foreach
 * and Until. Such a flow cannot be turned on (recorded 2027-01-01, two runs each; the texts also have the place in the file). Not
 * recorded, and not refused here: outputs() and actions() of the action itself or of one around it, and an expression that reads
 * its own action or one inside it.
 */
function readsOffPath(actions) {
  const declared = actionNames(actions),
    found = new Map();
  const visit = (map, prefix, readable, around, depth) => {
    if (!isActionMap(map) || depth > 16) return;
    const lineages = flowActionLineages(map),
      inside = new Map(Object.keys(map).map((name) => [name, Object.keys(actionNames({ [name]: map[name] }))]));
    for (const [name, action] of Object.entries(map)) {
      if (!action || typeof action !== 'object') continue;
      const before = [...lineages.get(name)].filter((other) => other !== name),
        reached = new Set([...readable, ...before.flatMap((other) => inside.get(other))]),
        enclosing = new Set([...around, name]);
      const wrong = [
        ...actionsReadBy(action.inputs, declared)
          .filter(({ reads, read }) => !reached.has(read) && (reads === 'body' || !enclosing.has(read)))
          .map(({ read }) => (read === name ? selfText(name) : offPathText(name, read))),
        ...actionsReadBy([action.expression, action.foreach], declared)
          .filter(({ read }) => !reached.has(read) && !around.has(read) && !inside.get(name).includes(read))
          .map(({ read }) => offPathText(name, read, action.type)),
      ];
      if (wrong.length) found.set(prefix + name, [...new Set(wrong)]);
      for (const [children, path] of actionBranches(action, prefix + name))
        visit(children, path, reached, enclosing, depth + 1);
    }
  };
  visit(actions, '', new Set(), new Set(), 0);
  return found;
}
// A map over the action limit is refused for that, so its paths need no look.
const isActionMap = (map) =>
  Boolean(map) && typeof map === 'object' && !Array.isArray(map) && Object.keys(map).length <= MAX_ACTIONS;
const actionNames = (actions) => declaredNames(actions, { actions: {}, variables: {} }).actions;
const ACTION_READS = new Set(['body', 'outputs', 'actions']);
// The declared actions that a value reads by name, each with the function that reads it.
const actionsReadBy = (value, declared) =>
  literalReferencesOf(value)
    .filter(({ reads, name }) => ACTION_READS.has(reads) && name !== null)
    .map(({ reads, name }) => ({ reads, read: propertyKey(declared, name) }))
    .filter(({ read }) => read !== undefined);
const offPathText = (name, read, type) => {
  const place = type === 'Until' ? 'exist in current scope, either be' : 'either be';
  return `The template validation failed: 'The inputs of template action '${name}' cannot reference action '${read}'. Action '${read}' must ${place} in 'runAfter' path or within a scope action on the 'runAfter' path of action '${name}', or be a Trigger.'.`;
};
const selfText = (name) =>
  `The template validation failed: 'The 'inputs' property of template action '${name}' is not valid. The action cannot reference itself.'.`;
// The variables of these [name, action] entries that are initialized more than once, by several actions or by one that lists the
// name twice: such a flow cannot be turned on. Letter case does not count, and the text has the later spelling; its list of
// actions is empty for several (recorded 2027-01-01, two runs each).
function repeatedVariables(actions) {
  const initialized = new Map(),
    repeated = new Map();
  const entries = actions
    .filter(([, { type }]) => type === 'InitializeVariable')
    .flatMap(([action, { inputs }]) => [inputs?.variables ?? []].flat().map((variable) => [action, variable?.name]));
  for (const [action, name] of entries) {
    if (!name) continue;
    const key = String(name).toLowerCase();
    if (!initialized.has(key)) initialized.set(key, action);
    else if (!repeated.has(key)) repeated.set(key, { name, listed: initialized.get(key) === action ? action : '' });
  }
  return [...repeated.values()].map(
    ({ name, listed }) =>
      `A variable must only be initialized once. The variables '${name}' are initialized in two or more of these actions '${listed}'.`,
  );
}
/**
 * Why the service does not turn on a parent of this child flow ({ name, definition, connectionReferences }), as the recorded
 * { code, message }, or null: the child has no Response action, also not in a branch (recorded 2026-12-24, two runs), or runs with
 * the connections of its caller (recorded 2027-01-01, three runs). A child that the sources do not hold is not checked.
 */
export function childFlowFault(id, child) {
  if (!child?.definition) return null;
  const refused = `The workflow with id '${id}', name ${child.name ?? id} cannot be used as a child workflow because`;
  if (!answersWithResponse(child.definition.actions))
    return {
      code: 'ChildFlowMissingResponseOperation',
      message: `${refused} it is missing a response action.`,
    };
  if (Object.values(child.connectionReferences ?? {}).some((reference) => reference?.runtimeSource === 'invoker'))
    return {
      code: 'ChildFlowUnsupportedForInvokerConnections',
      message: `${refused} child workflows only support embedded connections.`,
    };
  return null;
}
// Whether the row of an action may be written like this: an expression, or an object of "Add a new row" (recorded 2027-01-01, two
// runs). An object of the other operations is not recorded and refused.
const takesItem = (action, value) =>
  !value || typeof value !== 'object' || action.inputs.host.operationId === 'CreateRecord';
// The own fields that a Dataverse action does not have, as the recorded text (connector-runtime.mjs unknownFields).
function unknownFieldsOf(action, connectors) {
  const call = action?.type === 'OpenApiConnection' ? connectorCall(action) : null;
  const known = call?.connectorId === DATAVERSE_CONNECTOR;
  return (
    (known && connectors?.unknownFields?.(call.operationId, action.inputs.parameters)) || { related: [], columns: [] }
  );
}
const extraParameters = (names) =>
  names.map(
    (name) =>
      `Flow save failed with code 'WorkflowOperationParametersExtraParameter' and message 'The API operation does not contain a definition for parameter '${name}'.'.`,
  );
// Every action of a flow as [name, action], the ones inside an action after it.
function allActions(actions, depth = 0) {
  if (!isActionMap(actions) || depth > 16) return [];
  return Object.entries(actions).flatMap(([name, action]) =>
    action && typeof action === 'object'
      ? [[name, action], ...actionBranches(action, '').flatMap(([map]) => allActions(map, depth + 1))]
      : [],
  );
}
/**
 * Why Power Automate does not turn on a flow with this definition, as the recorded { code, message }; empty for one without such a
 * fault. The service tells the first one: an unknown action, then a reference off the path, then a repeated variable (recorded
 * 2027-01-01, two runs each). The place of the others in that order is not recorded. `connectors` know the fields of a table.
 */
export function turnOnRefusals(exported, connectors) {
  const { actions } = withDeclaredRunAfter(exported) ?? {};
  const all = allActions(actions),
    declared = declaredIn(exported);
  const refusal = (code) => (message) => ({ code, message });
  return [
    ...[
      ...all.flatMap(([name, action]) => undeclaredActions(action, name, declared)),
      ...[...readsOffPath(actions).values()].flat(),
      ...repeatedVariables(all),
      ...all.flatMap(([name, action]) => undeclaredVariables(action, name, declared.variables)),
    ].map(refusal('InvalidFlow')),
    ...all
      .map(([, action]) => unknownFieldsOf(action, connectors))
      .flatMap(({ related, columns }) => extraParameters([...related, ...columns]))
      .map(refusal('InvalidOpenApiFlow')),
  ];
}
/**
 * The connection references of other connectors than Dataverse that an action names and no local connection serves. An action that
 * is mocked or disabled, also through the one around it, names none, and neither does a definition that cannot be judged.
 */
export function unboundReferences({ definition, steps = {}, connectors, connectionReferences }) {
  const replaced = Object.keys(steps).filter((key) => ['mock', 'disabled'].includes(steps[key]?.mode));
  const runs = (key) => !key.startsWith('trigger:') && !replaced.some((at) => key === at || key.startsWith(at + '/'));
  let connections;
  try {
    ({ connections } = inspectFlowDefinition(definition, steps, { connectors, connectionReferences }));
  } catch {
    return []; // The report of the flow says why it cannot be judged.
  }
  return connections
    .filter(
      ({ bound, connectorId, referenceLogicalName, usedBy }) =>
        !bound && connectorId !== DATAVERSE_CONNECTOR && referenceLogicalName && usedBy.some(runs),
    )
    .map(({ referenceLogicalName }) => referenceLogicalName);
}

/** Whether every condition of the trigger is true. A condition that fails throws; for an HTTP trigger that is InvalidTemplate. */
export function evaluateFlowTriggerConditions(definition, { input, parameters = {}, store = null, ...unknown } = {}) {
  assertKnownOptions('evaluateFlowTriggerConditions(definition, options)', unknown, ['input', 'parameters', 'store']);
  return triggerConditionsMet(definition, { input, parameters, store });
}
// sealed() tells whether the run keeps its values secret: the failure then does not quote them.
function triggerConditionsMet(definition, { input, parameters, store, sealed = () => false }) {
  const trigger = Object.values(definition?.triggers ?? {})[0],
    errors = inspectTriggerConditions(trigger);
  if (errors.length) fail(errors.join(' '));
  if (!trigger?.conditions) return true;
  const state = {
    input,
    parameters,
    variables: {},
    results: Object.create(null),
    items: [],
    clock: store?.clock ?? systemClock,
    ids: store?.ids ?? systemIds,
  };
  try {
    const results = trigger.conditions.map(({ expression }) =>
      evaluate(parseFlowExpression(expression.slice(1)), state),
    );
    // A text is no true condition (recorded 2026-12-23).
    return results.every((result) => result === true);
  } catch (error) {
    // What a caller gets is recorded; the other triggers have none and report the reason in a diagnostic.
    if (error?.code !== 'LocalFlowExpression' || !/^http$/i.test(trigger.kind ?? '')) throw error;
    throw new DataError(
      triggerFailureText((error.sealed && sealed() && error.sealed) || error.message),
      400,
      'InvalidTemplate',
    );
  }
}
function evaluateProperty(node, state) {
  let object = evaluate(node.object, state);
  const key = evaluate(node.key, state),
    parts = typeof key === 'string' && propertyKey(object, key) === undefined ? key.split('/') : [key];
  for (const name of parts) {
    const part = propertyKey(object, name) ?? name;
    if (unsafe(String(part))) fail('Unsafe flow property.');
    // A text, a number or a yes/no value has no properties, also not behind ?[...].
    if (object != null && (typeof object !== 'object' || isExactNumeric(object)))
      throw selectionFailure(node.source, part, object);
    if (object == null || !own(object, part)) {
      if (node.optional) return null;
      throw missingPropertyFailure(node.source, name, object);
    }
    object = object[part];
  }
  return object;
}
function evaluateVariableFunction(n, a, state) {
  switch (n) {
    case 'variables':
      if (!own(state.variables, a[0])) fail('Unknown flow variable.', 400, 'LocalFlowExpression');
      return state.variables[a[0]].value;
    case 'parameters':
      if (!own(state.parameters, a[0])) fail('Unknown flow parameter.', 400, 'LocalFlowExpression');
      return state.parameters[a[0]];
    case 'body':
      if (!hasResult(state.results, a[0])) fail('Action output is unavailable.', 400, 'LocalFlowExpression');
      return state.flow?.bodies?.get(state.results[a[0]]) ?? state.results[a[0]].outputs?.body ?? null;
    case 'outputs':
      if (!hasResult(state.results, a[0])) fail('Action output is unavailable.', 400, 'LocalFlowExpression');
      return state.results[a[0]].outputs ?? null;
    case 'actions':
      if (!hasResult(state.results, a[0])) fail('Action output is unavailable.', 400, 'LocalFlowExpression');
      return state.results[a[0]];
    case 'item':
      if (!state.items.length) fail('item() requires a foreach context.');
      return state.items.at(-1).value;
    case 'items': {
      const item = state.items.findLast((x) => x.name === a[0]);
      if (!item) fail('Unknown foreach context.');
      return item.value;
    }
    default:
      return undefined;
  }
}
function requireNumericArguments(a, name) {
  if (a.some((v) => !isExactNumeric(v) && (typeof v !== 'number' || !Number.isFinite(v))))
    fail('Numeric arguments required for ' + name, 400, 'LocalFlowExpression');
}
function evaluateExactArithmetic(n, a, integer) {
  const type = integer ? 'Int64' : 'Decimal';
  if (n === 'add') return sumNumeric(a, type);
  if (n === 'sub') return sumNumeric([a[0], multiplyNumeric([a[1], -1])], type);
  if (n === 'mul') return multiplyNumeric(a, type);
  return divideNumeric(a[0], a[1], { integer, modulo: n === 'mod' });
}
function evaluatePlainArithmetic(n, a, integer) {
  if (n === 'add') return a[0] + a[1];
  if (n === 'sub') return a[0] - a[1];
  if (n === 'mul') return a[0] * a[1];
  if (n === 'div' && integer) return Math.trunc(a[0] / a[1]);
  if (n === 'div') return a[0] / a[1];
  return a[0] % a[1];
}
function evaluateArithmetic(n, a, name, integer) {
  requireNumericArguments(a, name);
  if (['div', 'mod'].includes(n) && compareNumeric(a[1], 0) === 0)
    fail('Division by zero.', 400, 'LocalFlowExpression');
  if (a.some(isDecimalResult)) return decimalArithmetic(n, a);
  if (a.some(isExactNumeric)) return evaluateExactArithmetic(n, a, integer);
  return evaluatePlainArithmetic(n, a, integer);
}
function evaluateInt(value) {
  const raw = isExactNumeric(value) ? value.value : value;
  if (typeof raw !== 'number' && (typeof raw !== 'string' || !/^[-+]?\d+$/.test(raw))) throw integerFailure();
  const exact = exactNumeric(raw, 'Int64');
  if (
    decimalParts(exact).scale ||
    compareNumeric(exact, '-9223372036854775808') < 0 ||
    compareNumeric(exact, '9223372036854775807') > 0
  )
    fail('Integer conversion exceeds Int64.', 400, 'LocalFlowExpression');
  return exact;
}
function evaluateBooleanFunction(n, a) {
  if (n === 'and' || n === 'or') {
    if (a.some((value) => typeof value !== 'boolean')) fail('Boolean arguments required.', 400, 'LocalFlowExpression');
    return n === 'and' ? a.every(Boolean) : a.some(Boolean);
  }
  if (n === 'not') {
    if (typeof a[0] !== 'boolean') fail('not() requires a boolean.', 400, 'LocalFlowExpression');
    return !a[0];
  }
  if (n === 'coalesce') return a.find((value) => value !== null && value !== undefined) ?? null;
  if (typeof a[0] !== 'boolean') fail('if() requires a boolean.', 400, 'LocalFlowExpression');
  return a[0] ? a[1] : a[2];
}
// Two strings compare by language, without letter case (recorded 2026-12-23). Numbers compare numerically,
// and any other operand mix is a 400.
function compareComparisonOperands(a, name) {
  if (typeof a[0] === 'string' && typeof a[1] === 'string') return compareTexts(a[0], a[1]);
  if (a.includes(null) && a.every((value) => value === null || isExactNumeric(value) || typeof value === 'number'))
    throw comparisonFailure(name);
  requireNumericArguments(a, name);
  return compareNumeric(a[0], a[1]);
}
function evaluateComparison(n, a, name) {
  const compared = compareComparisonOperands(a, name);
  if (n === 'greater') return compared > 0;
  if (n === 'greaterorequals') return compared >= 0;
  if (n === 'less') return compared < 0;
  return compared <= 0;
}
// concat() reads null as empty text, as string() and an interpolation do.
const concatFlowValues = (values) => values.map(flowText).join('');
function flowLength(value) {
  if (typeof value !== 'string' && !Array.isArray(value))
    throw parameterFailure('length', 'an array or a string', value);
  return value.length;
}
function evaluateFlowCollection(n, a) {
  if (n === 'empty')
    return (
      a[0] == null ||
      a[0] === '' ||
      (Array.isArray(a[0]) && a[0].length === 0) ||
      (typeof a[0] === 'object' && Object.keys(a[0]).length === 0)
    );
  if (typeof a[0] === 'string') return a[0].includes(a[1]);
  if (Array.isArray(a[0])) return a[0].some((value) => equivalent(value, a[1]));
  if (a[0] && typeof a[0] === 'object' && !isExactNumeric(a[0])) return propertyKey(a[0], a[1]) !== undefined;
  return fail('contains() requires a collection.', 400, 'LocalFlowExpression');
}
function evaluateStringMatch(n, a, name) {
  if (n === 'startswith' && typeof a[0] !== 'string') throw startsWithFailure(a[0]);
  if (a.some((value) => typeof value !== 'string')) fail(name + '() requires strings.', 400, 'LocalFlowExpression');
  if (n === 'startswith') return a[0].toLowerCase().startsWith(a[1].toLowerCase());
  return a[0].toLowerCase().endsWith(a[1].toLowerCase());
}
function evaluateJoin(a) {
  if (!Array.isArray(a[0]) || typeof a[1] !== 'string')
    fail('join() requires an array and a string delimiter.', 400, 'LocalFlowExpression');
  const parts = a[0].map(flowValueText),
    length = parts.reduce((sum, part) => sum + part.length, 0) + Math.max(0, parts.length - 1) * a[1].length;
  if (length > 104857600) fail('join() output exceeds 104857600 characters.', 400, 'LocalFlowExpression');
  return parts.join(a[1]);
}
function evaluateSubstring(a) {
  if (
    typeof a[0] !== 'string' ||
    a.slice(1).some((value) => typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
  )
    fail('substring() requires text and non-negative safe integer indexes.', 400, 'LocalFlowExpression');
  const length = a.length === 3 ? a[2] : a[0].length - a[1];
  if (a[1] > a[0].length || length > a[0].length - a[1])
    fail('substring() indexes exceed the string bounds.', 400, 'LocalFlowExpression');
  return a[0].slice(a[1], a[1] + length);
}
function evaluateRangeCollection(n, a, name) {
  if ((!Array.isArray(a[0]) && !(n === 'take' && typeof a[0] === 'string')) || !Number.isSafeInteger(a[1]) || a[1] < 0)
    fail(
      name + '() requires a supported collection and a non-negative safe integer count.',
      400,
      'LocalFlowExpression',
    );
  return n === 'skip' ? a[0].slice(a[1]) : a[0].slice(0, a[1]);
}
function evaluateFirstLast(n, a, name) {
  if (typeof a[0] !== 'string' && !Array.isArray(a[0]))
    fail(name + '() requires a string or array.', 400, 'LocalFlowExpression');
  return n === 'first' ? (a[0][0] ?? null) : (a[0].at(-1) ?? null);
}
function evaluateTextFunction(n, a) {
  if (n === 'split') {
    if (a.some((value) => typeof value !== 'string')) fail('split() requires two strings.', 400, 'LocalFlowExpression');
    if (!a[1]) fail('split() with an empty delimiter requires native evidence.');
    return a[0].split(a[1]);
  }
  if (n === 'tolower' || n === 'toupper' || n === 'trim') {
    if (typeof a[0] !== 'string') fail('String argument required.', 400, 'LocalFlowExpression');
    if (n === 'tolower') return a[0].toLowerCase();
    if (n === 'toupper') return a[0].toUpperCase();
    return a[0].trim();
  }
  if (a.some((value) => typeof value !== 'string')) fail('replace() requires strings.', 400, 'LocalFlowExpression');
  if (!a[1]) fail('replace() with an empty search text requires native evidence.');
  return a[0].split(a[1]).join(a[2]);
}
function evaluateCollectionFunction(n, a, node) {
  switch (n) {
    case 'length':
      return flowLength(a[0]);
    case 'empty':
    case 'contains':
      return evaluateFlowCollection(n, a);
    case 'startswith':
    case 'endswith':
      return evaluateStringMatch(n, a, node.name);
    case 'join':
      return evaluateJoin(a);
    case 'substring':
      return evaluateSubstring(a);
    case 'skip':
    case 'take':
      return evaluateRangeCollection(n, a, node.name);
    case 'first':
    case 'last':
      return evaluateFirstLast(n, a, node.name);
    case 'split':
    case 'tolower':
    case 'toupper':
    case 'trim':
    case 'replace':
      return evaluateTextFunction(n, a);
    default:
      return undefined;
  }
}
// iterationIndexes(loop): the index (from 0) of the current iteration of an enclosing Until loop.
function iterationIndex(name, state) {
  if (!own(state.indexes, name)) throw loopScopeFailure(name);
  return state.indexes[name];
}
const bodyOf = (name, state) => evaluateVariableFunction('body', [name], state);
/** The functions that compute a value from their evaluated arguments, by their lower-case name. */
const VALUE_FUNCTIONS = {
  ...COLLECTION_FUNCTIONS,
  ...CONTENT_FUNCTIONS,
  ...NUMBER_FUNCTIONS,
  ...TIME_FUNCTIONS,
  formdatavalue: ([name, key], state) => formValue('formDataValue', bodyOf(name, state), key),
  formdatamultivalues: ([name, key], state) => formValues('formDataMultiValues', bodyOf(name, state), key),
  multipartbody: ([name, index], state) => multipartBody('multipartBody', bodyOf(name, state), index),
  triggerformdatavalue: ([key], state) => formValue('triggerFormDataValue', state.input, key),
  triggerformdatamultivalues: ([key], state) => formValues('triggerFormDataMultiValues', state.input, key),
  triggermultipartbody: ([index], state) => multipartBody('triggerMultipartBody', state.input, index),
  iterationindexes: ([name], state) => iterationIndex(name, state),
};
const VALUE_FUNCTION_TOOLS = Object.freeze({ sameValue: (a, b) => sameJsonValue(a, b) });
/** The value of a parsed expression. Every argument of a call is evaluated, whatever the others are. */
export function evaluate(node, state) {
  if (node.kind === 'literal') return node.value;
  if (node.kind === 'property') return evaluateProperty(node, state);
  const n = evaluatedCall(node);
  if (ARITHMETIC_FUNCTIONS.has(n)) return evaluateArithmeticOperand(node, n, state).value;
  const a = node.args.map((arg) => evaluate(arg, state));
  if (DATE_FUNCTIONS.has(n)) return evaluateDateFunction(n, a, state);
  if (own(VALUE_FUNCTIONS, n)) return VALUE_FUNCTIONS[n](a, state, VALUE_FUNCTION_TOOLS);
  switch (n) {
    case 'ticks':
      return flowTicks(a[0]);
    case 'triggerbody':
      return state.input;
    case 'triggeroutputs':
      return { body: state.input };
    case 'trigger':
      return { name: state.flow?.trigger ?? null, outputs: { body: state.input } };
    case 'variables':
      return flowVariable(a[0], state).value;
    case 'parameters': {
      const key = propertyKey(state.parameters, a[0]);
      if (key === undefined) fail('Unknown flow parameter.', 400, 'LocalFlowExpression');
      return state.parameters[key];
    }
    case 'actionbody':
      return evaluateVariableFunction('body', a, state);
    case 'actionoutputs':
      return evaluateVariableFunction('outputs', a, state);
    case 'body':
    case 'outputs':
    case 'actions':
      return evaluateVariableFunction(n, [resultName(state.results, a[0])], state);
    case 'item':
      return evaluateVariableFunction(n, a, state);
    case 'items': {
      return evaluateVariableFunction(n, a, state);
    }
    case 'concat':
      return concatFlowValues(a);
    case 'equals':
      return equalsFlowValues(a[0], a[1]);
    case 'and':
    case 'or':
    case 'not':
    case 'coalesce':
    case 'if':
      return evaluateBooleanFunction(n, a);
    case 'greater':
    case 'greaterorequals':
    case 'less':
    case 'lessorequals':
      return evaluateComparison(n, a, node.name);
    case 'string':
      return flowText(a[0]);
    case 'int':
      return evaluateInt(a[0]);
    case 'length':
    case 'empty':
    case 'contains':
    case 'startswith':
    case 'endswith':
    case 'join':
    case 'substring':
    case 'skip':
    case 'take':
    case 'first':
    case 'last':
    case 'split':
    case 'tolower':
    case 'toupper':
    case 'trim':
    case 'replace':
      return evaluateCollectionFunction(n, a, node);
    case 'createarray':
      return a;
    case 'union':
      return evaluateUnion(a);
    case 'workflow':
      return evaluateWorkflow(state);
    case 'result':
      return evaluateScopeResult(a[0], state);
    default:
      unsupportedFunction(node.name);
  }
}
// Equality of two JSON values for union(): same type and the same members, exact numbers compared by value.
function sameJsonValue(a, b) {
  const numeric = (v) => isExactNumeric(v) || typeof v === 'number';
  if (numeric(a) || numeric(b)) return numeric(a) && numeric(b) && compareNumeric(a, b) === 0;
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const ak = Object.keys(a),
    bk = Object.keys(b);
  return ak.length === bk.length && ak.every((k) => own(b, k) && sameJsonValue(a[k], b[k]));
}
// union(): arrays answer every distinct item in order of first appearance, as its last equal instance (the key order of an
// object item is the last one's); objects merge, a later property winning. A hosted flow also keeps an integer and a float
// of the same value apart (1 and 1.0): a JSON number here is one value, so they are one item.
const isUnionObject = (c) => c && typeof c === 'object' && !Array.isArray(c) && !isExactNumeric(c);
function mergeUnionObjects(collections) {
  const merged = {};
  for (const collection of collections)
    for (const [key, item] of Object.entries(collection)) {
      if (unsafe(key)) fail('Unsafe flow property.');
      merged[key] = item;
    }
  return merged;
}
function evaluateUnion(collections) {
  if (collections.every(Array.isArray)) {
    const items = [];
    for (const item of collections.flat()) {
      const at = items.findIndex((kept) => sameJsonValue(kept, item));
      if (at < 0) items.push(item);
      else items[at] = item;
    }
    return items;
  }
  if (collections.every(isUnionObject)) return mergeUnionObjects(collections);
  return fail('union() requires arrays or objects, not both.', 400, 'LocalFlowExpression');
}
// workflow(): the run's flow (state.flow, set by executeFlowDefinition) in the documented shape. name stands for the flow's
// resource id (locally the process id) and tags.logicAppName repeats it; tags.xrmWorkflowId is the process id; run.name is the
// run's id and run.id a path that ends in it; flowDisplayName and environmentName are its Power Automate tags. id, type, location and
// run.type are local values in the Logic Apps shape. The other tags of a hosted flow (licence, state, creation, trigger type)
// cannot be derived from the sources and are left out.
function evaluateWorkflow(state) {
  const flow = state.flow;
  if (!flow) fail('workflow() is available only while a flow runs.', 400, 'LocalFlowExpression');
  const id = '/workflows/' + (flow.name ?? '');
  return {
    id,
    name: flow.name,
    type: 'Microsoft.Logic/workflows',
    location: 'local',
    run: { id: id + '/runs/' + flow.runId, name: flow.runId, type: 'Microsoft.Logic/workflows/runs' },
    tags: {
      flowDisplayName: flow.displayName,
      environmentName: flow.environmentName,
      logicAppName: flow.name,
      xrmWorkflowId: flow.name,
    },
  };
}
/** The actions that hold other actions, at every depth, by name. */
export function flowScopes(definition) {
  const scopes = new Map();
  const walk = (map) => {
    for (const [name, action] of Object.entries(map ?? {})) {
      if (!action || typeof action !== 'object') continue;
      if (GROUP_ACTIONS.has(action.type)) scopes.set(name, action);
      walk(action.actions);
      walk(action.else?.actions);
      walk(action.default?.actions);
      for (const branch of Object.values(action.cases ?? {})) walk(branch?.actions);
    }
  };
  walk(definition?.actions);
  return scopes;
}
// The run's flow for workflow() and result(): context.flow { processId, name } of a tracked run (runTrackedFlow), the local
// environment id (store.state.dataverse.environmentId, else 'local'), every group of actions by name, and the action
// timings and loop turns only when the definition calls result(). name is the process id: a
// Solution export carries no flow resource id. runId is the tracked run's id, else the correlation id, so every action of
// one run reads the same value and two runs read different ones.
function flowIdentity(definition, context, store, correlationId) {
  const reportsResults = /\bresult\s*\(/i.test(JSON.stringify(definition?.actions ?? {}));
  return {
    name: canonicalId(context.flow?.processId) || null,
    displayName: context.flow?.name ?? null,
    runId: context.runId ?? correlationId,
    environmentName: store?.state?.dataverse?.environmentId ?? 'local',
    trigger: Object.keys(definition?.triggers ?? {})[0] ?? null,
    scopes: flowScopes(definition),
    // Action result -> its start and end time; result of a Foreach or an Until -> the action results of each of its turns.
    timings: reportsResults ? new WeakMap() : null,
    turns: reportsResults ? new WeakMap() : null,
    // Result of an action in a turn of a Foreach that ended -> the bodies of that action in all turns.
    bodies: new WeakMap(),
    readsBody: bodyReads(definition?.actions),
  };
}
// Whether an expression of these actions reads body() of an action by this name, or of one that only the run can name.
function bodyReads(actions) {
  const names = new Set(
    literalReferencesOf(actions)
      .filter(({ reads }) => reads === 'body' || reads === 'actionbody')
      .map(({ name }) => name?.toLowerCase() ?? null),
  );
  return (name) => names.has(null) || names.has(name.toLowerCase());
}
// After a Foreach, body() of an action directly in it is the list of its bodies, one for each turn (recorded 2027-01-01, two
// runs). outputs() and actions() are not recorded there and read the last turn.
function keepBodies(actions, turns, flow) {
  for (const name of Object.keys(actions ?? {}).filter((action) => flow.readsBody(action))) {
    const results = turns.filter((turn) => own(turn, name)).map((turn) => turn[name]);
    const bodies = results.map(({ outputs }) => outputs?.body ?? null);
    for (const result of results) flow.bodies.set(result, bodies);
  }
}
// What a run and a group of actions with a failed action say (recorded 2026-12-23 and 2026-12-24, two runs).
const FAILED_INSIDE = Object.freeze({
  code: 'ActionFailed',
  message: 'An action failed. No dependent actions succeeded.',
});
// The actions that hold other actions. Such an action has no outputs, and no code when it succeeded.
const GROUP_ACTIONS = new Set(['Scope', 'If', 'Switch', 'Foreach', 'Until']);
// How the own expression of an If, Switch or Foreach fails its action, before an action inside it starts.
const CONTROL_EXPRESSION_CODES = new Set(['InvalidTemplate', 'ExpressionEvaluationFailed']);
// The run's failed action as its failure reports it: the action's path, its iteration path inside a loop, and the status code
// of an answer that failed it.
const failedActionOf = ({ key, at, action, status, error, outputs }) => ({
  action: key,
  ...(at === key ? {} : { iteration: at }),
  type: action.type ?? null,
  status,
  code: error?.code ?? null,
  ...(Number.isInteger(outputs?.statusCode) && outputs.statusCode >= 400 ? { statusCode: outputs.statusCode } : {}),
  message: error?.message ?? null,
});
// The first dependency whose status the action does not accept, with the statuses it accepts.
const unmetDependency = (action, results) =>
  Object.entries(action.runAfter ?? {}).find(
    ([key, statuses]) => hasResult(results, key) && !statuses.includes(results[key].status),
  ) ?? [];
// The error of an action that its runAfter skips.
function runAfterError(name, action, results) {
  const [dependency, accepted] = unmetDependency(action, results);
  return dependency ? skippedByCondition(name, dependency, accepted, results[dependency].status) : null;
}
const TEMPLATE_CODES = new Set(['LocalFlowExpression', 'InvalidTemplate']);
// The code of an action whose answer has an error status. An Http action has no name for 429 (recorded 2026-12-23).
const answerCodeName = (action, status) =>
  (action.type === 'Http' && status === 429 ? null : STATUS_CODES[status]?.replace(/[^A-Za-z]/g, '')) ?? String(status);
// The code of a failed action whose expression failed: a Select and a Filter array report the error code itself.
const templateCode = (action, code) =>
  TEMPLATE_CODES.has(code) && !['Select', 'Query'].includes(action.type) ? 'BadRequest' : code;
// A child flow that answered 201 or 202 has the reason phrase (recorded 2026-12-24, two runs).
const succeededCode = (action, { outputs }) =>
  action.type === 'Workflow' && Number.isInteger(outputs?.statusCode)
    ? answerCodeName(action, outputs.statusCode)
    : 'OK';
// { outputs?, code?, error? } of one action result as result() reports it (recorded 2026-12-22 to 2026-12-24, two runs).
function reported(action, entry) {
  if (entry.status === 'Skipped') return { code: 'ActionSkipped', error: entry.error };
  if (entry.status === 'Succeeded')
    return GROUP_ACTIONS.has(action.type) ? {} : { outputs: entry.outputs, code: succeededCode(action, entry) };
  const status = entry.outputs?.statusCode;
  if (Number.isInteger(status) && status >= 400)
    return { outputs: entry.outputs, code: answerCodeName(action, status) };
  const error = entry.error ?? entry.outputs?.error;
  if (TEMPLATE_CODES.has(error?.code))
    return {
      code: templateCode(action, 'InvalidTemplate'),
      error: { code: 'InvalidTemplate', message: error.message },
    };
  if (error)
    return {
      ...(GROUP_ACTIONS.has(action.type) ? {} : { outputs: entry.outputs }),
      code: error.code ?? entry.status,
      error,
    };
  return { outputs: entry.outputs, code: entry.status };
}
// The result that actions() answers, with the code that result() reports (recorded 2026-12-24, two runs). No expression reads a
// cancelled action: only the end of the run cancels one.
function withCode(action, result) {
  const { code } = result.status === 'Cancelled' ? {} : reported(action, result);
  return code === undefined ? result : { ...result, code };
}
// The actions directly inside a group: of a condition those of both branches, of a Switch those of all cases and the default.
const directActions = (group) =>
  [
    group.actions,
    group.else?.actions,
    ...Object.values(group.cases ?? {}).map((branch) => branch?.actions),
    group.default?.actions,
  ].flatMap((actions) => Object.entries(actions ?? {}));
// result(scope): the results of the actions directly inside a completed group of the run, in definition order, each
// { name, outputs?, startTime, endTime, clientTrackingId, code, status, error? }. clientTrackingId is the run's id
// (workflow().run.name). reported() gives the code, the error and the outputs. Inputs are not kept locally, and a secureData
// action reports no outputs.
// result(loop), recorded 2026-12-23 in two runs. A Foreach answers one group for each action directly in it, whose outputs are
// the results of that action in the order of the turns. An Until answers the results of its last turn. A loop that took no turn
// answers its skipped actions as a scope does.
function evaluateScopeResult(name, state) {
  const flow = state.flow,
    scope = typeof name === 'string' && !unsafe(name) ? flow?.scopes.get(name) : null;
  if (!scope) fail('result() requires the name of a scope action of this flow.', 400, 'LocalFlowExpression');
  if (!hasResult(state.results, name) || ['Running', 'Waiting'].includes(state.results[name].status))
    fail('result() requires a completed scope.', 400, 'LocalFlowExpression');
  const actions = directActions(scope),
    turns = flow.turns.get(state.results[name]) ?? [];
  if (scope.type === 'Foreach' && turns.length)
    return actions.map(([child, action]) =>
      turnsResult(
        child,
        turns
          .filter((results) => own(results, child))
          .map((results) => ({
            ...actionResult(child, action, results, flow),
            afterFailure: skippedByFailure(child, scope.actions, results),
          })),
        flow,
      ),
    );
  const last = turns.at(-1) ?? state.results;
  return actions
    .filter(([child]) => hasResult(last, child))
    .map(([child, action]) => {
      const { clientTrackingId, ...entry } = actionResult(child, action, last, flow);
      return turns.length ? { ...entry, repetitionCount: turns.length } : { ...entry, clientTrackingId };
    });
}
// Whether a failure skipped the action in this turn: of the action that it runs after, or (not recorded) of one before that.
function skippedByFailure(name, map, results) {
  let current = name;
  while (current && results[current]?.status === 'Skipped') [current] = unmetDependency(map[current] ?? {}, results);
  return current !== name && ['Failed', 'TimedOut'].includes(results[current]?.status);
}
// The results of one action in the turns of a Foreach. A failed turn decides the status, then a turn that a failure skipped, at
// any position; a turn that was skipped for another reason counts only when every turn was skipped (recorded 2026-12-24).
function turnsResult(name, turns, flow) {
  const outputs = turns.map(({ afterFailure, ...entry }) => entry),
    statuses = outputs.map(({ status }) => status),
    failed = statuses.some((status) => ['Failed', 'TimedOut'].includes(status)),
    skippedTurn = statuses.every((status) => status === 'Skipped') ? 0 : turns.findIndex((turn) => turn.afterFailure),
    skipped = !failed && skippedTurn >= 0,
    times = (key) => outputs.map((entry) => entry[key]).toSorted((a, b) => Number(a > b) - Number(a < b));
  return {
    name,
    outputs,
    startTime: times('startTime')[0] ?? null,
    endTime: times('endTime').at(-1) ?? null,
    clientTrackingId: flow.runId,
    ...(skipped
      ? { code: 'ActionSkipped', status: 'Skipped', error: clone(outputs[skippedTurn]?.error ?? null) }
      : { code: 'NotSpecified', status: failed ? 'Failed' : 'Succeeded' }),
    repetitionCount: outputs.length,
  };
}
// One action result as result() reports it, read from the results of its scope or of one turn of its loop.
function actionResult(name, action, results, flow) {
  const entry = results[name],
    times = flow.timings.get(entry) ?? {},
    secure = action.runtimeConfiguration?.secureData?.properties?.includes('outputs'),
    { outputs, code, error } = reported(action, entry);
  return {
    name,
    ...(secure || outputs === undefined ? {} : { outputs: clone(outputs) }),
    startTime: times.startTime ?? null,
    endTime: times.endTime ?? null,
    clientTrackingId: flow.runId,
    ...(code === undefined ? {} : { code }),
    status: entry.status,
    ...(entry.iterationCount === undefined ? {} : { iterationCount: entry.iterationCount }),
    ...(error ? { error: clone(error) } : {}),
  };
}
function flowInterpolationEnd(value, start) {
  let end = start + 2,
    quoted = false;
  for (; end < value.length; end++) {
    if (value[end] === "'") {
      if (quoted && value[end + 1] === "'") {
        end++;
        continue;
      }
      quoted = !quoted;
    }
    if (value[end] === '}' && !quoted) break;
  }
  return end;
}
function resolveFlowInterpolation(value, state) {
  let result = '',
    cursor = 0;
  while (cursor < value.length) {
    const start = value.indexOf('@{', cursor);
    if (start < 0) {
      result += value.slice(cursor);
      break;
    }
    const escaped = start > cursor && value[start - 1] === '@';
    const end = flowInterpolationEnd(value, start);
    if (escaped) {
      result += value.slice(cursor, start - 1) + value.slice(start, end + 1);
      cursor = end + 1;
      continue;
    }
    if (end === value.length) fail('Unterminated interpolated flow expression.');
    result += value.slice(cursor, start);
    const answer = evaluate(parseFlowExpression(value.slice(start + 2, end)), state);
    result += flowText(answer);
    cursor = end + 1;
  }
  return result;
}
export function resolveFlowValue(value, state) {
  if (Array.isArray(value)) return value.map((v) => resolveFlowValue(v, state));
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => {
        if (unsafe(k)) fail('Unsafe flow input key.');
        return [k, resolveFlowValue(v, state)];
      }),
    );
  if (typeof value !== 'string' || (!value.startsWith('@') && !value.includes('@{'))) return value;
  if (value.startsWith('@@')) return value.slice(1);
  if (value.startsWith('@') && !value.startsWith('@{')) {
    const answer = evaluate(parseFlowExpression(value.slice(1)), state);
    return /\bdecimal\s*\(/i.test(value) ? floatDecimals(answer) : answer;
  }
  return resolveFlowInterpolation(value, state);
}
/** The value of an If or Until condition: an expression, or an object of operators. */
export function evaluateCondition(value, state) {
  if (typeof value === 'string') return resolveFlowValue(value, state);
  const { name, operator, operands } = flowConditionCall(value);
  const operand = (v) => (isNestedCondition(v, operator) ? evaluateCondition(v, state) : resolveFlowValue(v, state));
  if (CONDITION_GROUPS.has(operator)) return evaluateConditionGroup(operator, operands, operand);
  const args = operands.map((v) => ({ kind: 'literal', value: operand(v) }));
  return evaluate({ kind: 'call', name, args }, state);
}
/** The values that a condition evaluates whatever its other operands are: of an and/or group only the first operand. */
export function surelyEvaluated(value) {
  if (!isConditionObject(value)) return [value];
  return Object.entries(value).flatMap(([name, args]) => {
    const operands = [args].flat();
    return (CONDITION_GROUPS.has(name.toLowerCase()) ? operands.slice(0, 1) : operands).flatMap(surelyEvaluated);
  });
}
// What the own expression of a control action has to answer; an If and an Until take a yes/no value.
const CONTROL_VALUES = {
  Foreach: Array.isArray,
  Switch: (value) => ['String', 'Integer'].includes(flowTypeName(value)),
};
/** The value of the own expression of a control action; one of another kind fails the action. */
export function controlValue({ type }, name, expression, value) {
  const taken = CONTROL_VALUES[type] ?? ((met) => typeof met === 'boolean');
  if (!taken(value)) throw controlResultFailure(type, name, expression, value);
  return value;
}
/** The answer of a Response action from its resolved inputs: { status, body, headers? }. */
export function responseOf(answer) {
  const status = Number(answer.statusCode ?? 200);
  if (!responseStatus(status)) fail('Invalid or duplicate flow response.');
  const { headers } = answer;
  if (
    headers !== undefined &&
    (!headers ||
      typeof headers !== 'object' ||
      Array.isArray(headers) ||
      Object.entries(headers).some(
        ([k, v]) => !/^[!#$%&'*+.^`|~\w-]+$/.test(k) || typeof v !== 'string' || /[\r\n]/.test(v),
      ))
  )
    fail('Invalid flow Response headers.');
  return { status, body: own(answer, 'body') ? answer.body : null, ...(headers ? { headers } : {}) };
}
/** The status that a Terminate action gives the run. */
export function terminalStatus({ runStatus }) {
  if (!['Succeeded', 'Failed', 'Cancelled'].includes(runStatus))
    fail('Terminate runStatus must be Succeeded, Failed or Cancelled.', 400, 'LocalFlowExpression');
  return runStatus;
}
// A skipped leaf inherits its predecessor's completion status. A successful
// error handler therefore resolves the failed branch without rewriting history.
// Answers the names of the actions whose failure no handler resolved; none when the map succeeded.
function failedCompletion(map, results) {
  const predecessors = new Set(Object.values(map ?? {}).flatMap((action) => Object.keys(action.runAfter ?? {})));
  const known = new Map(),
    causes = new Set();
  const failed = (name) => {
    if (known.has(name)) return known.get(name);
    known.set(name, false);
    const status = results[name]?.status;
    let answer = ['Failed', 'TimedOut'].includes(status);
    if (answer) causes.add(name);
    else if (status !== 'Succeeded')
      // Asks each dependency: every cause counts.
      for (const dependency of Object.keys(map[name]?.runAfter ?? {})) answer = failed(dependency) || answer;
    known.set(name, answer);
    return answer;
  };
  for (const name of Object.keys(map ?? {})) if (!predecessors.has(name)) failed(name);
  return causes;
}
// Runs a generator that yields connector calls: synchronous while every answer is synchronous, a Promise after the first async one.
function drive(iterator, answer) {
  const step = (method, arg) => {
    for (;;) {
      const next = iterator[method](arg);
      if (next.done) return next.value;
      let value;
      try {
        value = answer(next.value);
      } catch (error) {
        method = 'throw';
        arg = error;
        continue;
      }
      if (typeof value?.then === 'function')
        return value.then(
          (v) => step('next', v),
          (e) => step('throw', e),
        );
      method = 'next';
      arg = value;
    }
  };
  return step('next');
}
// A parameter value from an environment variable's text, typed by the flow parameter's declared type.
function typedParameter(text, type) {
  const kind = String(type ?? '').toLowerCase();
  if (['int', 'integer', 'float', 'number'].includes(kind)) {
    const value = Number(text);
    return text.trim() !== '' && Number.isFinite(value) ? value : text;
  }
  if (['bool', 'boolean'].includes(kind)) {
    if (/^true$/i.test(text)) return true;
    if (/^false$/i.test(text)) return false;
    return text;
  }
  if (['object', 'array'].includes(kind)) {
    try {
      return parseExactJson(text);
    } catch {
      return text;
    }
  }
  return text;
}
/** Flow parameters: one bound to an environment variable (metadata.schemaName) takes its effective value (Solution value
 * plus profile, project and _sim overrides) over the exported defaultValue; Secret ones are listed for the resolver, never read here. */
function flowParameters(definition, store) {
  const effective = store?.state ? effectiveEnvironmentVariables(store.state) : {},
    values = {},
    secrets = [];
  for (const [name, spec] of Object.entries(definition?.parameters ?? {})) {
    if (unsafe(name)) continue;
    const schema = spec?.metadata?.schemaName,
      entry = schema ? effective[String(schema).toLowerCase()] : null;
    if (entry?.secret) {
      secrets.push([name, entry.reference]);
      continue;
    }
    if (entry && entry.value !== null) values[name] = typedParameter(entry.value, spec.type);
    else if (own(spec, 'defaultValue')) values[name] = spec.defaultValue;
  }
  return { values, secrets };
}
// The run failure naming the action that failed it (D-R3-4): error.action and error.failedAction { action, iteration?, type,
// status, code, statusCode?, message }, read by the run store, the diagnostics and the flow-run span (error.action,
// output.failedAction).
function named(error, failed) {
  if (failed && error && typeof error === 'object')
    Object.assign(error, { action: failed.action, failedAction: failed });
  return error;
}
// What a Dataverse action answers for a row that does not exist (recorded 2026-12-23, two runs).
const missingRowAnswer = ({ code, message, details }) =>
  code === 'NotFound' && details?.innerCode === '0x80040217'
    ? { statusCode: 404, body: { error: { code: details.innerCode, message } } }
    : {};
const CONNECTOR_ACTIONS = new Set(['OpenApiConnection', 'OpenApiConnectionWebhook', 'ApiConnection']);
// What the Dataverse connector answers for a request that Dataverse refuses, or null for a failure of another kind (recorded
// 2026-12-24 for the statuses 400, 403 and 404, two runs).
function dataverseRefusal(action, { status, message, details }) {
  if (!CONNECTOR_ACTIONS.has(action.type) || connectorCall(action)?.connectorId !== DATAVERSE_CONNECTOR) return null;
  if (!(status >= 400 && status < 500) || !/^0x[0-9a-f]{8}$/i.test(details?.innerCode ?? '')) return null;
  return { statusCode: status, body: { error: { code: details.innerCode, message } } };
}
// A connector action that failed with an answer has a code and no error of its own: the reason is in the body of the answer. One
// without an answer has the error of the service (recorded 2026-12-24, two runs). Null for every other result.
function connectorFailure(action, outputs, failure) {
  if (!CONNECTOR_ACTIONS.has(action.type)) return null;
  if (outputs?.statusCode >= 400 && !outputs.error) return { code: answerCodeName(action, outputs.statusCode) };
  return isNoAnswerInTime(failure) ? { code: failure.code, error: failure } : null;
}
// { error? } of a failed action that is no refused connector call. A call that ran names its local error as the cause.
function actionError(called, error, failure) {
  if (failure && !called) return { error: failure };
  if (error?.code === 'ActionFailed') return { error: { code: error.code, message: error.message } };
  if (!called || !error) return {};
  const cause = { code: error.code ?? 'LocalFlowError' };
  return { error: { code: 'ActionFailed', message: error.message, cause } };
}
// The result of an action that ended, as actions() answers it: { status, code?, outputs?, error?, iterationCount? }. An Until has
// the number of its turns also when an action inside it failed (recorded 2026-12-24, two runs), and none when its own condition
// failed.
function endedResult(action, { status, outputs, error, failure, called, turns, unanswered }) {
  const answered = outputs !== undefined && !unanswered,
    counted = action.type === 'Until' && !error && turns.length > 0;
  return withCode(action, {
    status,
    ...(answered ? { outputs } : {}),
    ...(counted ? { iterationCount: turns.length } : {}),
    ...(connectorFailure(action, outputs, failure) ?? actionError(called && !unanswered, error, failure)),
  });
}
// How the run history names the end of a run that a failed action failed (recorded 2026-12-23, two runs). The caller and the
// diagnostics receive the local error, which names the action.
const recordedFailure = ({ code = 'LocalFlowFailed', message, action }) =>
  code === 'LocalFlowFailed' && action ? { ...FAILED_INSIDE } : { code, message };
const flowFailure = (failed, text = 'Local triggered flow actions failed') =>
  new DataError(
    failed ? `${text} at ${failed.action}: ${failed.message ?? failed.status}` : text + '.',
    400,
    'LocalFlowFailed',
  );
/** Who may call an HTTP Request trigger, as its inputs name it (flow-trigger-callers.mjs checkTriggerCaller). */
export function flowTriggerCallers(definition, store) {
  const { triggerAuthenticationType, triggerAllowedUsers } = Object.values(definition?.triggers ?? {})[0]?.inputs ?? {};
  return resolveFlowValue(
    { triggerAuthenticationType, triggerAllowedUsers },
    { variables: {}, parameters: flowParameters(definition, store).values, results: {}, items: [] },
  );
}
/** A sealed run (tracing): a Secret flow parameter, a secureData trigger or action, so no span of the run captures a payload. */
const flowSealed = (definition, parameters) =>
  parameters.secrets.length > 0 || JSON.stringify([definition?.triggers, definition?.actions]).includes('"secureData"');
function settleFlowIteration(state, result) {
  if (result === false) state.ok = false;
}
function failFlowIteration(state, cause) {
  if (cause instanceof FlowSuspended) state.first ??= cause;
  else throw cause;
}
function fillFlowIterations(count, degree, body, state, call, stopped) {
  while (state.next < count && state.inflight.size < degree && !state.first && !stopped()) {
    const i = state.next++;
    let result;
    try {
      result = drive(body(i), call);
    } catch (cause) {
      if (cause instanceof FlowSuspended) {
        state.first ??= cause;
        continue;
      }
      throw cause;
    }
    if (typeof result?.then === 'function') {
      const promise = result
        .then(
          (value) => settleFlowIteration(state, value),
          (error) => failFlowIteration(state, error),
        )
        .finally(() => state.inflight.delete(promise));
      promise.catch(() => {});
      state.inflight.add(promise);
    } else settleFlowIteration(state, result);
  }
}
function startFlowActions(start, { stopped, pending, step, map, prefix, frame, ctl, call, drive, inflight }) {
  for (const name of start) {
    if (stopped()) break;
    pending.delete(name);
    const done = drive(step(name, map, prefix, frame, ctl), call);
    if (typeof done?.then === 'function') {
      const promise = done.then(
        () => {
          inflight.delete(name);
        },
        (cause) => {
          inflight.delete(name);
          throw cause;
        },
      );
      promise.catch(() => {});
      inflight.set(name, promise);
    }
  }
}
function* executeForeachAction({
  name,
  action,
  frame,
  span,
  resolve,
  key,
  maxIterations,
  capture,
  each,
  run,
  iteration,
  markFailed,
  skipAll,
}) {
  const values = resolve(action.foreach);
  controlValue(action, name, action.foreach, values);
  assertIterations('Foreach', values.length, maxIterations);
  if (!values.length) skipAll();
  const degree =
    frame.loops.length || String(action.operationOptions ?? '').includes('Sequential')
      ? 1
      : (action.runtimeConfiguration?.concurrency?.repetitions ?? 1);
  if (span && capture()) span.setInput(() => ({ items: values.length }));
  let started = 0;
  try {
    if (
      !(yield* each(values.length, degree, (i) => {
        started++;
        return run(action.actions, key + '/', iteration(i, values[i]), span);
      }))
    )
      markFailed();
  } finally {
    span?.set({ iterations: started });
  }
}
// now(mark) reads the run's clock: a resumed run gets the time of the first run for each mark, so a wait inside the loop counts
// and an earlier iteration ends as it did. An iteration that succeeds settles the failures of the ones before it: only a
// failure in the last iteration fails the action
// (https://learn.microsoft.com/azure/logic-apps/logic-apps-control-flow-loops#until-loop).
function* executeUntilAction({ action, span, key, iteration, run, stopped, condition, scope, now, recovered }) {
  const limit = action.limit ?? {},
    count = limit.count ?? 60,
    timeout = durationMs(limit.timeout ?? 'PT1H'),
    started = now('start');
  let met = false,
    status = 'Succeeded';
  for (let i = 0; i < count && !stopped(); i++) {
    span?.set({ iterations: i + 1 });
    const f = iteration(i),
      failed = !(yield* run(action.actions, key + '/', f, span));
    if (!failed && status === 'Failed') recovered();
    status = failed ? 'Failed' : 'Succeeded';
    if (stopped()) break;
    if (condition(action.expression, scope(f))) {
      met = true;
      break;
    }
    // Over its time limit the loop ends as it does at its count limit (recorded 2026-12-23).
    if (now(i) - started >= timeout) break;
  }
  return { status, outputs: { conditionMet: met } };
}
// The JSON size of a run's state, without serialising all of it after every action: the input and the parameters are
// measured once, a result or a variable only when it changes, in place of its earlier size.
function createStateMeter(state, { withoutInput }) {
  const bytes = (value) => Buffer.byteLength(JSON.stringify(value)),
    sizes = new Map(),
    kinds = new Set();
  let fixed = null,
    changing = 0;
  return {
    set(kind, name, value) {
      const id = kind + '/' + name,
        // The entry without its braces, with the comma to the next one.
        size = bytes({ [name]: value }) - 1;
      // The first entry of a kind has no comma.
      if (!kinds.has(kind)) changing--;
      kinds.add(kind);
      changing += size - (sizes.get(id) ?? 0);
      sizes.set(id, size);
    },
    /** The parameters changed: measure the fixed part again. */
    refresh() {
      fixed = null;
    },
    total() {
      fixed ??= bytes({ ...state, variables: {}, results: {}, ...(withoutInput ? { input: undefined } : {}) });
      return fixed + changing;
    },
  };
}
/** Executes imported definitions only. External actions never become successful implicit no-ops.
 * Connector actions go through `connectors` (createConnectorRuntime); without it only built-in Dataverse actions run.
 * Returns the result synchronously while every provider answers synchronously, otherwise a Promise: always await it.
 * With context.runId (a tracked run, runTrackedFlow) a waiting action (an approval, a Wait delay) answers
 * { status: 'Waiting', suspended: { actionPath, wait }, actions, response? }; journal(actionPath, { status, outputs, secure,
 * attempts? }) receives every executed connector action (secure: outputs under secureData or inputs naming a Secret parameter).
 * context.signal (an AbortSignal) cancels the run: no action is scheduled after it aborts, provider calls receive it, and the
 * run answers { status: 'Cancelled', actions } (or throws FlowRunCancelled when its trigger expects a Response it never sent).
 * So does context.removed() once it answers true, except that a provider call in flight goes on.
 * onOutcome({ status, error? }) receives the run outcome when a Response answered the caller: the Response is the caller's
 * answer, the outcome is the run's (a later failed action fails the run although the caller got its Response). */
export function executeFlowDefinition({
  definition,
  input,
  store,
  serviceProfile,
  steps = {},
  diagnostic = () => {},
  limits = {},
  connectors,
  connectionReferences,
  context = {},
  secrets = context?.secrets ?? null,
  journal = null,
  parameters: frozen = null,
  onOutcome = null,
  sealed = false,
}) {
  definition = withDeclaredRunAfter(definition);
  const contract = inspectFlowDefinition(definition, steps, {
      connectors,
      connectionReferences,
      principal: serviceProfile,
      maxIterations: Math.min(limits.maxIterations ?? LOCAL_ITERATIONS, 1000),
    }),
    trigger = inspectFlowTrigger(definition, { connectors });
  if (!contract.supported)
    fail(
      contract.errors.join(' '),
      contract.badRequest ? 400 : 501,
      contract.badRequest ? 'InvalidRequest' : 'LocalFlowUnsupported',
    );
  if (!trigger.supported) fail(trigger.errors.join(' '));
  const triggers = Object.values(definition?.triggers ?? {});
  if (!input || typeof input !== 'object' || Array.isArray(input) || isExactNumeric(input))
    fail('The cloud-flow input must be an object.', 400, 'InvalidRequest');
  validateTriggerInput(triggers[0], input, { isRequest: context?.powerPagesRequest, diagnostic });
  // A tracked run passes the non-secret parameter values frozen at its start (runTrackedFlow), so a resume replays them.
  const parameters = flowParameters(definition, store),
    state = {
      input,
      variables: {},
      parameters: frozen ? clone(frozen) : parameters.values,
      results: Object.create(null),
      items: [],
      clock: store?.clock ?? systemClock,
      ids: store?.ids ?? systemIds,
    };
  const conditions = {
    input,
    parameters: state.parameters,
    store,
    sealed: () => sealed || flowSealed(definition, parameters),
  };
  if (!triggerConditionsMet(definition, conditions)) return { status: 'Skipped', reason: 'TriggerConditionFalse' };
  if (serviceProfile) validateServiceProfile(serviceProfile);
  const runtime = connectors ?? createConnectorRuntime({ store }),
    correlationId = context.correlationId ?? randomUUID();
  state.flow = flowIdentity(definition, context, store, correlationId);
  // The portal already bounds its form and JSON envelopes. A single Response can read a
  // large form and return a short answer without copying the request into working state.
  // Any flow capable of writes must fit the full budget before the first action runs.
  const portalReply =
    context?.boundedPortalInput === true &&
    trigger.kind === 'powerpages' &&
    contract.actions.length === 1 &&
    contract.actions[0].type === 'Response';
  const meter = createStateMeter(state, { withoutInput: portalReply });
  const checkStateSize = () => {
    if (meter.total() > 4 * 1024 * 1024) fail('Local flow state exceeds 4 MiB.', 413, 'LocalFlowLimit');
  };
  checkStateSize();
  let budget = 0,
    response,
    terminated = false,
    terminatedFailure = null,
    terminatedCancelled = false,
    // A Response that failed because its caller no longer waits (context.responseClosed).
    responseClosedFailed = false,
    cancelled = false,
    // The Failed and TimedOut actions of the run, as { key, loops, failed }, without those a later Until iteration settled.
    failures = [];
  // The action that failed the run (D-R3-4): the latest Failed or TimedOut action that no handler resolved, an enclosing
  // action (Scope, If, loop) keeping the inner action that failed it.
  const failedAction = () => failures.at(-1)?.failed ?? null;
  // The same for what reports the run: the error text of a sealed run can hold a secured value.
  const reportedAction = () => {
    const failed = failedAction();
    return failed && sealedRun() ? { ...failed, message: null } : failed;
  };
  const isInside = (entry, prefix, frame) =>
    entry.key.startsWith(prefix) && frame.loops.every((index, level) => entry.loops[level] === index);
  // A group of actions ended: forget the failures in it that one of its error handlers resolved.
  const keepCauses = (causes, prefix, frame) => {
    failures = failures.filter((entry) => {
      if (!isInside(entry, prefix, frame)) return true;
      const path = entry.key.slice(prefix.length);
      return [...causes].some((name) => path === name || path.startsWith(name + '/'));
    });
  };
  // An Until iteration succeeded: forget the failures of its loop's earlier iterations, in the same enclosing iterations.
  const recoverLoop = (key, frame) => {
    failures = failures.filter(
      (entry) => !entry.key.startsWith(key + '/') || frame.loops.some((index, level) => entry.loops[level] !== index),
    );
  };
  // Journalled action paths a resume replays as mocks; a live provider call while one is unconsumed means the replay diverged.
  // context.journal: the journalled outcomes a resume replays, keyed by action path plus the loop iteration ('path', 'path#2' for a
  // loop body's second iteration, 'path#1.3' inside nested loops), so an action inside a loop replays each iteration's answer.
  const unconsumed = new Set(context.replay ?? []),
    replayed = context.journal ?? {},
    // The volatile tape of a tracked run (volatileDraw); null outside one, where every draw is taken as it comes.
    volatileTape = context.volatile ?? null;
  let suspension = null,
    sealedMemo;
  // Tracing (docs/design/tracing.md): one flow-action span per executed action, parented explicitly by its enclosing action
  // (If, Scope, Foreach, Switch, Until) or the flow-run span current at the start, since generator steps cross awaits. A
  // sealed run (a Secret parameter, any secureData trigger or action, or a sealed parent or origin run: `sealed`) captures no payloads at
  // all, since a sealed value can reach any later action; the seal is known at every level and the level is read per capture.
  const traces = store?.traces?.enabled ? store.traces : null,
    flowSpan = traces?.current() ?? null,
    actionSpans = new Map(),
    sealedRun = () => (sealedMemo ??= sealed || flowSealed(definition, parameters)),
    capture = () => traces?.settings().level === 'full' && !sealedRun();
  // A no-op span (level off, or the trace at spansPerTrace) is no parent: its children keep the ambient one.
  const childOf = (span) => (span?.spanId ? { parentSpanId: span.spanId, traceId: span.traceId } : {});
  // The run's clock (store.clock, the system clock by default). Only a finite limits.timeoutMs sets a deadline.
  const runClock = () => Number(store?.clock?.now?.() ?? Date.now());
  // The deadline bounds work of this computer, wherever the server's time stands.
  const workClock = () => realNow(store?.clock ?? systemClock);
  const maxActions = Math.min(limits.maxActions ?? 2000, 10000),
    maxIterations = Math.min(limits.maxIterations ?? LOCAL_ITERATIONS, 1000),
    timeoutMs = Number(limits.timeoutMs ?? Number.NaN),
    deadline = Number.isFinite(timeoutMs) ? workClock() + timeoutMs : Infinity;
  // A provider call receives the time left on an explicit deadline, capped at the longest timer delay, so a pending call is
  // bounded by the run's limit and no timer fires early.
  const providerTimeout = () =>
    deadline === Infinity ? {} : { timeoutMs: Math.min(MAX_TIMER_DELAY, Math.max(0, deadline - workClock())) };
  const signal = context.signal ?? null;
  const stopped = () => {
    if (terminated || cancelled) return true;
    if (signal?.aborted || context.removed?.()) {
      cancelled = true;
      return true;
    }
    return false;
  };
  // Every frame (the run, a Scope or condition branch, a loop iteration) has its foreach items and loop indexes; an iteration
  // has its own action results layered over its parent's. A waiting action suspends anywhere in a tracked run: its journal key
  // names the iteration, so the resume replays the earlier iterations and continues at the waiting one.
  const root = { items: [], loops: [], indexes: {}, results: state.results },
    scope = (frame) =>
      frame === root ? state : { ...state, items: frame.items, indexes: frame.indexes, results: frame.results };
  const atOf = (key, frame) =>
    frame.loops.some((i) => i > 0) ? key + '#' + frame.loops.map((i) => i + 1).join('.') : key;
  const canSuspend = () => Boolean(context.runId),
    attempts = new Map();
  // Secure outputs (runtimeConfiguration.secureData outputs) are sealed in the journal (flow-runs.mjs); an action that only takes a Secret
  // parameter as input journals its outputs (inputs are never journalled), so its run resumes.
  const secure = (action) => Boolean(action.runtimeConfiguration?.secureData?.properties?.includes('outputs'));
  // An action that may call a provider or wait. Once a branch is suspended these are deferred to the resume, so no provider
  // call (an approval) is made twice; built-in actions of other branches keep running (a Response answers before the run waits).
  const mayWait = (action) =>
    Boolean(connectorCall(action)) || ['Wait', 'ChangeSet'].includes(action.type) || own(packActions, action.type);
  const delay = (inputs, name) => ({
    kind: 'delay',
    id: store?.ids?.uuid?.() ?? randomUUID(),
    until: waitDue(inputs, runClock(), name, { sealed: sealedRun() }),
  });
  const packActions = runtime.flowActions?.() ?? {};
  // An expression that fails while an action is evaluated fails that action as InvalidTemplate. The text around the reason is
  // the one of the inputs of `name`, or `around(name, reason)`.
  const evaluated = (name, evaluate, around = inputsFailureText) => {
    try {
      return evaluate();
    } catch (error) {
      if (error?.code !== 'LocalFlowExpression') throw error;
      const text = (sealedRun() && error.sealed) || error.message;
      throw new DataError(around(name, text), 400, 'InvalidTemplate');
    }
  };
  // The data operations of an action (Select, Query, Join, Table, ParseJson) draw through the action's draw context (volatileDraw).
  const dataContext = (name, frame, draws) => {
    const sc = { ...scope(frame), draws };
    return {
      name,
      resolve: (v) => evaluated(name, () => resolveFlowValue(v, sc)),
      maxIterations,
      validate: validateFlowInput,
      // The map of a Select or the condition of a Query for the current item: a failure is reported with the whole of it.
      resolveItem(expression) {
        try {
          return resolveFlowValue(expression, sc);
        } catch (error) {
          if (error?.code !== 'LocalFlowExpression') throw error;
          throw itemFailure(name, expression, (sealedRun() && error.sealed) || error.message);
        }
      },
      each: (values, fn) =>
        values.map((value) => {
          sc.items.push({ name, value });
          try {
            return fn(value);
          } finally {
            sc.items.pop();
          }
        }),
    };
  };
  // The FLOW_ACTION diagnostic, and a trace event on the action span (a skipped action has none: the flow-run span).
  const trace = (key, action, status, error, span = flowSpan) => {
    const flowName = () => (flowSpan?.name ? ' in ' + flowSpan.name : '');
    // The sentence ends with one full stop: an error message that already ends a sentence is not given a second one.
    const errorMessage = () => (error?.message ? ': ' + error.message.replace(/[.!?]$/, '') : '');
    diagnostic({
      code: 'FLOW_ACTION',
      // Human facts (Findings): the action name, its flow and trigger table (from the flow-run span, when traced).
      name: key,
      flow: flowSpan?.name ?? null,
      entity: flowSpan?.entity ?? null,
      message: `${key} (${action.type}) ${status}${flowName()}${errorMessage()}.`,
      action: key,
      type: action.type,
      mode: steps[key]?.mode ?? 'exported',
      status,
      ...(error ? { error: { code: error.code ?? 'LocalFlowError', message: error.message } } : {}),
    });
    span?.event('trace', {
      message: `${key} ${status}`,
      attributes: {
        action: key,
        type: action.type,
        status,
        ...(error ? { code: error.code ?? 'LocalFlowError' } : {}),
      },
    });
  };
  const variable = (name, value) => {
    const v = state.variables[name];
    assertVariableValue(v, value, name);
    v.value = clone(value);
    meter.set('variables', name, v);
  };
  // An action result is recorded in its frame and, for the run's actions output, in the run's results (the last iteration's).
  // With result() in the definition every action result keeps its start and end time (state.flow.timings). A tracked run
  // keeps them on its volatile tape, so an action that a resume runs again reports the times of its first run.
  const taped = (key, fresh) => {
    if (!volatileTape) return fresh();
    if (!Object.hasOwn(volatileTape, key)) volatileTape[key] = fresh();
    return volatileTape[key];
  };
  const stamp = (at, kind) =>
    new Date(taped(`${at}|${kind}|0`, () => Math.trunc(runClock()))).toISOString().replace(/Z$/, '0000Z');
  const timed = (result, at, startTime) => {
    if (state.flow.timings && at !== undefined)
      state.flow.timings.set(result, { startTime: startTime ?? stamp(at, 'started'), endTime: stamp(at, 'ended') });
    return result;
  };
  const record = (frame, name, result, local, at, startTime) => {
    timed(result, at, startTime);
    if (local) local[name] = result;
    frame.results[name] = result;
    if (frame.results !== state.results) state.results[name] = result;
    meter.set('results', name, result);
  };
  // because(name): the error of an action without a runAfter of its own that explains it.
  const skip = (map, prefix, frame, because = skippedByBranch) => {
    for (const [name, action] of Object.entries(map ?? {})) {
      skipOne(name, action, prefix + name, frame, runAfterError(name, action, frame.results) ?? because(name));
      skipInside(action, prefix + name, frame, (inner) => skippedByParent(inner, name, 'Skipped', 'ActionSkipped'));
    }
  };
  const skipOne = (name, action, key, frame, error, local) => {
    const result = withCode(action, { status: 'Skipped', ...(error ? { error } : {}) });
    record(frame, name, result, local, atOf(key, frame));
    trace(key, action, 'Skipped');
  };
  // The actions inside a skipped action, or inside a condition or a loop whose own expression failed.
  const skipInside = (action, key, frame, because) => {
    skip(action.actions, key + '/', frame, because);
    skip(action.else?.actions, key + '/else/', frame, because);
    for (const [branch, c] of Object.entries(action.cases ?? {}))
      skip(c?.actions, key + '/case:' + branch + '/', frame, because);
    skip(action.default?.actions, key + '/default/', frame, because);
  };
  // Runs a set of generators (loop iterations) with at most `degree` in flight; answers false when one failed. After a
  // suspension no further iteration starts (the resume continues there); errors other than a suspension stop the run.
  const each = function* (count, degree, body) {
    const state = { ok: true, next: 0, first: null, inflight: new Set() };
    while ((state.next < count || state.inflight.size) && !stopped()) {
      fillFlowIterations(count, degree, body, state, call, stopped);
      if (state.inflight.size) yield { wait: Promise.race(state.inflight) };
      else if (state.first) break;
    }
    if (state.inflight.size) yield { wait: Promise.all(state.inflight) };
    if (state.first) throw state.first;
    return state.ok;
  };
  // The error of a failed action that a resume replays from its journal, or that a mock stands for, read from its outputs: what
  // actionError() gave the call itself, so actions('X')?['error'] is the same before and after a wait.
  const replayedFailure = (outputs, call) => {
    const { code = 'LocalFlowError', message } = outputs?.error ?? {};
    if (typeof message === 'string')
      return call && code !== 'ActionTimedOut' ? { code: 'ActionFailed', message, cause: { code } } : { code, message };
    return Number.isInteger(outputs?.statusCode) && outputs.statusCode >= 400 ? answerFailure(outputs) : null;
  };
  // Why a call got no answer, as the service words it. For a connector action only its time limit is recorded.
  const unansweredCall = (action, error) =>
    action.type === 'Http' || (CONNECTOR_ACTIONS.has(action.type) && error?.noAnswer?.kind === 'timeout')
      ? httpActionFailure(error, sealedRun())
      : error;
  const answerFailure = ({ statusCode }) => ({
    code: 'ActionFailed',
    message: 'The action answered status ' + statusCode + '.',
  });
  const actionSpanStatus = (status) => {
    if (['Failed', 'TimedOut'].includes(status)) return 'error';
    if (status === 'Cancelled') return 'cancelled';
    return 'ok';
  };
  const recordChangeSetResults = (action, key, frame, span, status, outputs) => {
    for (const [name, child] of Object.entries(action.actions ?? {})) {
      const answer = status === 'Succeeded' ? (outputs?.body?.responses ?? []).find((r) => r.name === name) : null;
      record(
        frame,
        name,
        withCode(
          child,
          answer
            ? { status: 'Succeeded', outputs: { statusCode: answer.statusCode, body: answer.body } }
            : {
                status: status === 'Skipped' ? 'Skipped' : 'Failed',
                outputs: { error: { code: 'ChangeSetRolledBack', message: 'The changeset did not commit.' } },
              },
        ),
      );
      trace(key + '/' + name, child, frame.results[name].status, undefined, span);
    }
  };
  const endActionSpan = (span, at, status, error, outputs) => {
    if (outputs !== undefined && capture()) span.output(() => outputs);
    span.end({
      status: actionSpanStatus(status),
      ...(error ? { error } : {}),
      attributes: { status, ...(attempts.has(at) ? { attempts: attempts.get(at).length } : {}) },
    });
  };
  const finishStep = ({
    name,
    key,
    at,
    action,
    frame,
    ctl,
    span,
    outputs,
    status,
    error,
    failure,
    called,
    started,
    turns,
    unanswered,
  }) => {
    const result = endedResult(action, { status, outputs, error, failure, called, turns, unanswered });
    if (turns.length) state.flow.turns?.set(result, turns);
    if (action.type === 'Foreach') keepBodies(action.actions, turns, state.flow);
    record(frame, name, result, ctl.local, at, started);
    trace(key, action, status, error, span);
    if (['Failed', 'TimedOut'].includes(status) && !failures.some((entry) => isInside(entry, key + '/', frame)))
      failures.push({ key, loops: frame.loops, failed: failedActionOf({ key, at, action, status, error, outputs }) });
    if (action.type === 'ChangeSet') recordChangeSetResults(action, key, frame, span, status, outputs);
    if (called && journal && status !== 'Cancelled')
      journal(at, {
        status,
        outputs: clone(outputs),
        secure: secure(action),
        ...(attempts.has(at) ? { attempts: attempts.get(at) } : {}),
      });
    actionSpans.delete(at);
    if (span) endActionSpan(span, at, status, error, outputs);
    attempts.delete(at);
    checkStateSize();
  };
  // One action of a frame (one place for both scheduler rules below): runAfter statuses, deferral after a suspension, the
  // action itself and its recorded result and journal entry.
  /* NOSONAR */ const step = function* (name, map, prefix, frame, ctl) {
    const action = map[name],
      key = prefix + name,
      // The step's scope carries its draw context, so the volatile draws of its inputs are keyed by its path (volatileDraw).
      sc = { ...scope(frame), draws: { at: atOf(key, frame), next: 0, tape: volatileTape } },
      resolve = (v) => evaluated(name, () => resolveFlowValue(v, sc)),
      resolveExpression = (v) => evaluated(name, () => resolveFlowValue(v, sc), controlFailureText),
      // The condition of an If, or of an Until in the scope of its iteration.
      test = (v, at = sc) => {
        const until = action.type === 'Until',
          met = evaluated(
            name,
            () => evaluateCondition(v, at),
            (...parts) => controlFailureText(...parts, { until }),
          );
        return controlValue(action, name, v, met);
      };
    if (++budget > maxActions || workClock() > deadline)
      fail('Local flow execution limit exceeded.', 504, 'LocalFlowTimeout');
    const statuses = action.runAfter ?? {};
    if (Object.entries(statuses).some(([dep, allowed]) => !allowed.includes(ctl.local[dep]?.status))) {
      skipOne(name, action, key, frame, runAfterError(name, action, ctl.local), ctl.local);
      skipInside(action, key, frame, (inner) => skippedByParent(inner, name, 'Skipped', 'ActionSkipped'));
      return;
    }
    if (suspension && mayWait(action)) {
      ctl.held.add(name);
      return;
    }
    const at = atOf(key, frame),
      started = state.flow.timings ? stamp(at, 'started') : undefined;
    const override = own(replayed, at)
      ? { mode: 'mock', status: replayed[at].status, outputs: replayed[at].outputs }
      : steps[key];
    // The action's resolved inputs, once: the span's full-level input and the Compose/provider cases share them.
    let resolvedInputs;
    const inputsOf = () => {
      resolvedInputs ??= [resolve(evaluatedInputs(action))];
      return resolvedInputs[0];
    };
    const span =
      traces?.start({
        kind: 'flow-action',
        name: at,
        module: 'flows',
        operation: String(action.type ?? 'action').toLowerCase(),
        attributes: {
          type: action.type ?? null,
          path: key,
          // Each loop iteration's actions are executions of their own (D-R3-30, as in the run history): the 0-based index of
          // the innermost Apply to each / Do until iteration (the span name, at, keeps every enclosing index).
          ...(frame.loops.length ? { iteration: frame.loops.at(-1) } : {}),
          ...(override?.mode ? { mode: override.mode } : {}),
          ...(own(replayed, at) ? { replayed: true } : {}),
          ...(sealedRun() ? { secure: true } : {}),
        },
        ...childOf(ctl.parent ?? flowSpan),
        ...(capture() ? { input: inputsOf } : {}),
      }) ?? null;
    if (span) actionSpans.set(at, span);
    let outputs = GROUP_ACTIONS.has(action.type) ? undefined : {},
      status = 'Succeeded',
      error,
      failure = null,
      called = false;
    // An Http action that got no answer: it has an error and no outputs.
    let unanswered = false;
    // The action results of each turn of a Foreach or an Until, by its index, for result().
    const turns = [];
    // One failure rule for every provider-backed action (connector, Http, child flow, pack action): an answer of 400 or above
    // fails the action with ActionFailed and keeps { statusCode, headers, body } as its outputs. Thrown provider errors and an
    // exhausted retry fail it too (catch below). A child flow that answered 400, 429 or 500 fails the parent action on the
    // service too (recorded 2026-12-23, two runs).
    const failedAnswer = () => {
      if (Number.isInteger(outputs?.statusCode) && outputs.statusCode >= 400) {
        status = 'Failed';
        error = answerFailure(outputs);
      }
    };
    const iteration = (i, value) => ({
      items: value === undefined ? frame.items : [...frame.items, { name, value }],
      loops: [...frame.loops, i],
      indexes: value === undefined ? { ...frame.indexes, [name]: i } : frame.indexes,
      results: Object.create(frame.results),
    });
    const keptTurn = (i, value) => {
      const turn = iteration(i, value);
      turns[i] = turn.results;
      return turn;
    };
    try {
      if (override?.mode === 'disabled') {
        status = 'Skipped';
      } else if (override?.mode === 'mock') {
        unconsumed.delete(at);
        status = override.status ?? 'Succeeded';
        if (!['Succeeded', 'Failed', 'Skipped', 'TimedOut'].includes(status)) fail('Invalid mock action status.');
        // A Wait has no outputs.
        outputs = action.type === 'Wait' && override.outputs == null ? undefined : clone(override.outputs ?? {});
        if (['Failed', 'TimedOut'].includes(status))
          failure = replayedFailure(
            outputs,
            !['Wait', 'Http'].includes(action.type) && mayWait(action) && !isNoAnswerInTime(outputs?.error),
          );
        // The journal and a mock hold the error of a call without an answer as { error }.
        unanswered =
          (action.type === 'Http' || isNoAnswerInTime(failure)) &&
          failure !== null &&
          outputs?.statusCode === undefined;
      } else
        switch (action.type) {
          case 'Compose':
            outputs = inputsOf();
            break;
          case 'InitializeVariable':
            for (const v of action.inputs?.variables ?? []) {
              if (unsafe(v.name) || own(state.variables, v.name)) fail('Duplicate or unsafe variable.');
              // An empty Value box is left out of the definition: the variable starts as the type's empty value, and an
              // object as null (measured on a hosted flow for every type).
              const empty = emptyVariable(v.type);
              state.variables[v.name] = { type: variableType(v.type), value: null };
              if (own(v, 'value')) variable(v.name, resolve(v.value));
              else state.variables[v.name].value = empty;
              meter.set('variables', v.name, state.variables[v.name]);
            }
            break;
          case 'SetVariable':
            variable(action.inputs.name, resolve(action.inputs.value));
            break;
          case 'IncrementVariable':
          case 'DecrementVariable': {
            const name = action.inputs.name,
              prior = state.variables[name]?.value,
              delta = resolve(action.inputs.value ?? 1);
            assertChangedInPlace(action, prior, delta);
            variable(name, changedNumber(action, state.variables[name], prior, delta));
            break;
          }
          case 'AppendToArrayVariable': {
            const name = action.inputs.name,
              prior = state.variables[name]?.value;
            assertChangedInPlace(action, prior);
            variable(name, [...prior, resolve(action.inputs.value)]);
            break;
          }
          case 'AppendToStringVariable': {
            const name = action.inputs.name,
              prior = state.variables[name]?.value,
              value = resolve(action.inputs.value);
            assertChangedInPlace(action, prior, value);
            variable(name, prior + value);
            break;
          }
          case 'If': {
            const met = test(action.expression);
            skip(met ? action.else?.actions : action.actions, key + (met ? '/else/' : '/'), frame);
            if (!(yield* run(met ? action.actions : action.else?.actions, key + (met ? '/' : '/else/'), frame, span)))
              status = 'Failed';
            break;
          }
          case 'Scope':
            if (!(yield* run(action.actions, key + '/', frame, span))) status = 'Failed';
            break;
          case 'Foreach':
            yield* executeForeachAction({
              name,
              action,
              frame,
              span,
              resolve: resolveExpression,
              key,
              maxIterations,
              capture,
              each,
              run,
              iteration: keptTurn,
              markFailed: () => {
                status = 'Failed';
              },
              skipAll: () => skipInside(action, key, frame, skippedWithoutItems),
            });
            break;
          case 'Switch': {
            const value = resolveExpression(action.expression);
            controlValue(action, name, action.expression, value);
            const entry = switchCase(action, value);
            for (const [branch, c] of Object.entries(action.cases ?? {}))
              if (branch !== entry?.[0]) skip(c.actions, key + '/case:' + branch + '/', frame);
            if (entry) skip(action.default?.actions, key + '/default/', frame);
            if (
              !(yield* run(
                entry ? entry[1].actions : action.default?.actions,
                key + (entry ? '/case:' + entry[0] + '/' : '/default/'),
                frame,
                span,
              ))
            )
              status = 'Failed';
            break;
          }
          case 'Response': {
            // A caller that no longer waits for the run (its request answered, or it never waited): the action fails.
            if (context.responseClosed?.()) {
              responseClosedFailed = true;
              fail('The caller no longer waits for this Response.', 400, 'LocalFlowResponseClosed');
            }
            const answer = responseOf(resolve(action.inputs ?? {}));
            if (response) fail('Invalid or duplicate flow response.');
            response = answer;
            const { status: statusCode, ...sent } = answer;
            outputs = { statusCode, ...sent };
            break;
          }
          // Terminate stops the run with runStatus Succeeded, Failed (its runError message) or Cancelled
          // (https://learn.microsoft.com/azure/logic-apps/logic-apps-workflow-actions-triggers#terminate-action).
          case 'Terminate': {
            const answer = resolve(action.inputs ?? {}),
              ending = terminalStatus(answer);
            terminated = true;
            if (ending === 'Cancelled') terminatedCancelled = true;
            else if (ending === 'Failed') {
              terminatedFailure = new DataError(
                answer.runError?.message ?? 'Flow terminated with failure.',
                400,
                'LocalFlowTerminated',
              );
              throw terminatedFailure;
            }
            break;
          }
          case 'ApiConnection':
          case 'OpenApiConnection':
          case 'OpenApiConnectionWebhook':
          case 'Http':
          case 'Workflow': {
            const inputs = inputsOf();
            called = true;
            const answer = yield { action, key, at, inputs };
            if (answer?.suspended)
              throw new FlowSuspended(at, { ...answer.suspended, ...(secure(action) ? { secure: true } : {}) });
            outputs = answer;
            failedAnswer();
            break;
          }
          case 'ChangeSet': {
            const requests = Object.entries(action.actions ?? {}).map(([n, a]) => ({
              name: n,
              operationId: a.inputs.host.operationId,
              parameters: resolve(a.inputs.parameters ?? {}),
            }));
            called = true;
            outputs = yield {
              action: Object.values(action.actions)[0],
              key,
              at,
              inputs: { parameters: { requests } },
              operationId: 'ExecuteChangeset',
            };
            failedAnswer();
            break;
          }
          case 'Until':
            ({ status, outputs } = yield* executeUntilAction({
              action,
              span,
              key,
              iteration: keptTurn,
              run,
              stopped,
              condition: test,
              // The condition does not know the index of its own loop (recorded 2026-12-24).
              scope: (turn) => ({ ...scope(turn), indexes: frame.indexes, draws: sc.draws }),
              now: (mark) => taped(`${at}|until|${mark}`, runClock),
              recovered: () => recoverLoop(key, frame),
            }));
            break;
          case 'Wait': {
            const wait = delay(resolve(action.inputs), name);
            if (!canSuspend())
              fail(
                'A Wait action needs a flow run that can suspend; mock or disable this action.',
                501,
                'FlowSuspendNotWired',
              );
            throw new FlowSuspended(at, wait);
          }
          default:
            if (own(FLOW_ACTIONS, action.type)) {
              outputs = FLOW_ACTIONS[action.type](action, dataContext(name, frame, sc.draws));
              break;
            }
            if (own(packActions, action.type)) {
              const inputs = resolve(action.inputs ?? {});
              called = true;
              outputs = yield { packAction: packActions[action.type], request: { type: action.type, inputs }, key, at };
              if (!outputs || typeof outputs !== 'object' || Array.isArray(outputs))
                fail('The pack flow action returned no outputs object.', 502, 'ProviderFailed');
              failedAnswer();
              break;
            }
            fail('Unsupported action ' + key);
        }
    } catch (error_) {
      const cause = called ? unansweredCall(action, error_) : error_;
      if (cause instanceof FlowSuspended) {
        suspension ??= cause;
        ctl.held.add(name);
        actionSpans.delete(at);
        span
          ?.event('suspended', { attributes: { wait: cause.wait?.kind ?? null } })
          .end({ attributes: { status: 'Waiting', waiting: true } });
        return;
      }
      if (cause?.code === 'NotResumable') {
        actionSpans.delete(at);
        span?.fail(cause);
        throw cause;
      }
      // An action whose provider call the run's cancellation aborted is Cancelled, not Failed.
      error = cause;
      if (signal?.aborted && called) status = 'Cancelled';
      else if (cause.status === 504) status = 'TimedOut';
      else status = 'Failed';
      // An action that failed before it called a provider has an error and no outputs (recorded 2026-12-22), except for a
      // ParseJson that does not match its schema. An Http action without an answer has none either (recorded 2026-12-23): its
      // error stays in `outputs` for the journal only, and so does that of a connector action that got no answer in time (recorded
      // 2026-12-24). Another failed call keeps its error in the outputs too: what a hosted action has then is not recorded.
      failure = { code: cause.code ?? 'LocalFlowError', message: cause.message };
      // An Until reads its condition after a turn, so its actions have run.
      if (['If', 'Switch', 'Foreach'].includes(action.type) && CONTROL_EXPRESSION_CODES.has(cause.code))
        skipInside(action, key, frame, (inner) =>
          skippedByParent(inner, name, 'Failed', templateCode(action, cause.code)),
        );
      outputs = called
        ? (dataverseRefusal(action, cause) ?? { ...missingRowAnswer(cause), error: failure })
        : cause.actionOutputs;
      unanswered = called && (action.type === 'Http' || isNoAnswerInTime(failure));
    }
    // Recorded for each group with a failed action (2026-12-24, two runs): a code and an error, and no outputs.
    if (GROUP_ACTIONS.has(action.type) && status === 'Failed') failure ??= { ...FAILED_INSIDE };
    finishStep({
      name,
      key,
      at,
      action,
      frame,
      ctl,
      span,
      outputs,
      status,
      error,
      failure,
      called,
      started,
      turns,
      unanswered,
    });
  };
  // The branch scheduler. Every action whose runAfter dependencies have all settled starts at once (concurrent branches run
  // together; a provider call that answers asynchronously leaves its sibling branches running) and a join waits for every
  // dependency, then applies its runAfter status sets (Succeeded, Failed, Skipped, TimedOut:
  // https://learn.microsoft.com/azure/logic-apps/error-exception-handling#manage-the-run-after-behavior). Terminate and a
  // cancellation stop the scheduling at once: nothing after them starts
  // (https://learn.microsoft.com/azure/logic-apps/logic-apps-workflow-actions-triggers#terminate-action). A suspended action
  // (Wait, approval, waiting child flow) holds only its own branch: the other ready branches keep running, and the run waits
  // when no branch can progress, so a concurrent Response answers first, as a Wait never blocks a sibling branch natively
  // (https://learn.microsoft.com/power-automate/guidance/coding-guidelines/implement-parallel-execution).
  // While a resume still has journalled outcomes to replay, a live provider call waits for the replayed ones to run first.
  /* NOSONAR */ const run = function* (map, prefix = '', frame = root, parent = null) {
    const pending = new Set(Object.keys(map ?? {})),
      held = new Set(),
      local = {},
      inflight = new Map(),
      ctl = { held, local, parent };
    const settled = (dep) => !pending.has(dep) && !held.has(dep) && !inflight.has(dep);
    while ((pending.size || inflight.size) && !stopped()) {
      const ready = [...pending].filter((name) => Object.keys(map[name].runAfter ?? {}).every(settled));
      let start = unconsumed.size
        ? ready.filter((name) => !mayWait(map[name]) || own(replayed, atOf(prefix + name, frame)))
        : ready;
      if (!start.length && !inflight.size) start = ready;
      startFlowActions(start, { stopped, pending, step, map, prefix, frame, ctl, call, drive, inflight });
      if (start.length) continue;
      if (inflight.size) {
        yield { wait: Promise.race(inflight.values()) };
        continue;
      }
      if (held.size) break;
      fail('Flow runAfter dependency cycle.');
    }
    if (inflight.size) yield { wait: Promise.all(inflight.values()) };
    if (held.size && !terminated && !cancelled) throw suspension;
    const causes = failedCompletion(map, local);
    // Terminate and a cancellation leave actions without a result, so nothing tells which failure is resolved.
    if (!stopped()) keepCauses(causes, prefix, frame);
    return !causes.size;
  };
  // Secret parameters resolve as the flow's principal (secret-resolver.mjs); the value stays in state, never in diagnostics.
  const resolveSecret = ({ secret, name }) =>
    secrets
      ? secrets.resolve(secret, {
          principalId: serviceProfile?.userId ?? context.initiatingUserId ?? null,
          purpose: 'flow-parameter:' + name,
        })
      : { status: 'unbound' };
  const diverged = (key) => {
    throw new DataError(
      'The flow run cannot resume: ReplayDiverged (action ' +
        key +
        ' would call its provider while journalled actions ' +
        [...unconsumed].join(', ') +
        ' are unreplayed).',
      409,
      'NotResumable',
    );
  };
  const invokeConnector = (request) => {
    const { action, at, inputs } = request;
    const target = { ...connectorCall(action), ...(request.operationId ? { operationId: request.operationId } : {}) },
      connection = runtime.resolve({ ...target, connectionReferences, principal: serviceProfile }),
      minimum = action.runtimeConfiguration?.paginationPolicy?.minimumItemCount;
    const { retryPolicy, ...rest } = inputs ?? {},
      retry = retryPolicy === undefined ? null : parseRetryPolicy(retryPolicy);
    let parameters;
    if (action.type === 'ApiConnection') parameters = logicAppsParameters(rest, connection);
    else if (action.type === 'Http') parameters = rest;
    else if (action.type === 'Workflow')
      parameters = { workflowReferenceName: rest.host?.workflowReferenceName ?? null, body: rest.body ?? {} };
    else parameters = rest.parameters ?? {};
    return runtime.invoke({
      connectorId: target.connectorId,
      operationId: target.operationId,
      parameters,
      connection,
      ...(minimum ? { pagination: { minimumItemCount: minimum } } : {}),
      ...(retry ? { retry } : {}),
      context: {
        caller: 'flow',
        initiatingUserId: context.initiatingUserId ?? null,
        correlationId,
        runId: context.runId ?? null,
        actionPath: at,
        ...(signal ? { signal } : {}),
        ...providerTimeout(),
        ...(String(action.operationOptions ?? '').includes('DisableAsyncPattern') ? { asyncPattern: false } : {}),
        canSuspend: canSuspend(),
        // secure: the connector span (and a child flow's run span) captures no payload of this sealed run.
        ...(store?.traces?.enabled && sealedRun() ? { secure: true } : {}),
        ...(context.waitTimeoutMs ? { waitTimeoutMs: context.waitTimeoutMs } : {}),
        ...(context.runChildFlow
          ? {
              runChildFlow: (target, body) =>
                context.runChildFlow(target, body, { canSuspend: canSuspend(), sealed: sealedRun() }),
            }
          : {}),
        ...(retry
          ? {
              onAttempt: (attempt) => {
                const list = attempts.get(at) ?? [];
                list.push(attempt);
                attempts.set(at, list);
              },
            }
          : {}),
        ...ownCommit(context),
      },
    });
  };
  // A provider call runs inside its action span, so connector spans and the writes they make nest under it.
  const call = (request) => {
    const span = request.at === undefined ? null : actionSpans.get(request.at);
    return span ? traces.run(span, () => callProvider(request)) : callProvider(request);
  };
  const callProvider = (request) => {
    if (own(request, 'wait')) return request.wait;
    if (own(request, 'secret')) return resolveSecret(request);
    if (unconsumed.size) diverged(request.key);
    if (own(request, 'packAction')) {
      const facts = {
        caller: 'flow',
        initiatingUserId: context.initiatingUserId ?? null,
        correlationId,
        runId: context.runId ?? null,
        actionPath: request.key,
        principal: serviceProfile ?? null,
        ...(signal ? { signal } : {}),
        ...providerTimeout(),
      };
      return askOutside(store, correlationId, () => request.packAction(structuredClone(request.request), facts));
    }
    return invokeConnector(request);
  };
  // Power Pages request flows can omit the Response action entirely.
  const rowLike = ['dataverse', 'dataverse-action', 'recurrence', 'connector'].includes(trigger.kind),
    answersWithout =
      rowLike ||
      context.background ||
      (trigger.kind === 'http' && !context.childFlow) ||
      (trigger.kind === 'powerpages' && !contract.actions.some((action) => action.type === 'Response'));
  const resolveSecretParameters = function* () {
    for (const [name, secret] of parameters.secrets) {
      const answer = yield { secret, name };
      if (answer?.status === 'resolved') state.parameters[name] = answer.value;
      else {
        state.parameters[name] = null;
        diagnostic({
          code: 'FLOW_PARAMETER_SECRET_UNRESOLVED',
          parameter: name,
          status: answer?.status ?? 'unbound',
        });
      }
    }
    if (parameters.secrets.length) meter.refresh();
  };
  const reportResponseOutcome = (outcome, failure) => {
    if (!(response && !rowLike)) return null;
    const cause = terminatedFailure ?? failure,
      failed = failedAction();
    onOutcome?.({
      status: outcome,
      ...(outcome === 'Failed'
        ? {
            error: {
              code: cause?.code ?? 'LocalFlowFailed',
              message: cause?.message ?? flowFailure(failed, 'Local flow actions failed after the Response').message,
              ...(failed ? { action: failed.action } : {}),
            },
            ...(failed ? { failedAction: clone(reportedAction()) } : {}),
          }
        : {}),
    });
    return response;
  };
  const settleRunOutcome = (outcome, succeeded, failure) => {
    const responseAnswer = reportResponseOutcome(outcome, failure);
    if (responseAnswer) return responseAnswer;
    if (outcome === 'Cancelled') {
      if (!answersWithout)
        throw new DataError('The flow run was cancelled before it answered with a Response.', 409, 'FlowRunCancelled');
      return { status: 'Cancelled', actions: clone(state.results) };
    }
    if (terminatedFailure) throw named(terminatedFailure, reportedAction());
    if (unconsumed.size) diverged('(end of run)');
    if (answersWithout) {
      if (!succeeded) throw named(flowFailure(failedAction()), reportedAction());
      return { status: 'Succeeded', actions: clone(state.results) };
    }
    // A Power Pages run that Terminate ends Succeeded before its Response stays Succeeded although its caller had no answer
    // (hosted session F8, outcomes group and its flow-run rows): `unanswered` tells the caller.
    if (terminated && outcome === 'Succeeded' && trigger.kind === 'powerpages')
      return { status: 'Succeeded', actions: clone(state.results), unanswered: true };
    // That run ends with the hosted run error of its failed Response (hosted session F8, flow-run rows of the delay and
    // envelope groups); every other run without a Response keeps LocalFlowFailed.
    if (responseClosedFailed)
      throw named(new DataError(FAILED_INSIDE.message, 400, FAILED_INSIDE.code), reportedAction());
    // Without error.action, so the run history keeps this error (recordedFailure).
    const incomplete = new DataError('Local flow completed without a Response.', 400, 'LocalFlowFailed');
    if (!succeeded && failedAction()) incomplete.failedAction = reportedAction();
    throw incomplete;
  };
  return drive(
    (function* () {
      yield* resolveSecretParameters();
      let succeeded,
        failure = null;
      try {
        succeeded = yield* run(definition.actions);
      } catch (cause) {
        if (cause instanceof FlowSuspended)
          return {
            status: 'Waiting',
            suspended: { actionPath: cause.actionPath, wait: clone(cause.wait) },
            actions: clone(state.results),
            ...(response ? { response } : {}),
          };
        // After the Response answered, a failure is the run's outcome, not the caller's answer.
        if (!response || cause?.code === 'NotResumable') throw cause;
        failure = cause;
        succeeded = false;
      }
      let outcome;
      if ((stopped() && !terminated) || terminatedCancelled) outcome = 'Cancelled';
      else if (terminatedFailure || failure || !succeeded) outcome = 'Failed';
      else outcome = 'Succeeded';
      return settleRunOutcome(outcome, succeeded, failure);
    })(),
    call,
  );
}

// ---- tracked runs (flow-runs.mjs)

const canonicalId = (value) =>
  String(value ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();
/** The run store's definition fingerprint: a resume refuses a definition that changed since the run started. */
export const flowDefinitionHash = (definition) =>
  createHash('sha256')
    .update(stringifyExactJson(definition ?? null))
    .digest('hex');
/**
 * Without a pack flowIdentities profile, the identity of the trigger's own Dataverse connection (project connections). It reads
 * the row of the trigger and runs the actions that name no connection; the others run as the identities of their own.
 */
export function triggerPrincipal(connectors, definition, connectionReferences) {
  const host = Object.values(definition?.triggers ?? {})[0]?.inputs?.host;
  if (!connectors || !host?.apiId) return undefined;
  try {
    const call = { apiId: host.apiId, connectionName: host.connectionName ?? null, connectionReferences };
    const { principal } = connectors.resolve(call);
    return principal ? triggerProfile(principal) : undefined;
  } catch {
    return undefined;
  }
}
/**
 * One flow run through the run store `runs` (flow-runs.mjs): start (or resume: { runId, outcome, waitId? } replays the journal as
 * mocks), execute (flowCommit says when its writes commit), journal the executed connector actions, then suspend on a
 * waiting action or complete Succeeded/Failed.
 * begin(fn) makes the write that records the start of the run (a durable job ends in the same commit).
 * flowOf(processId) answers a child flow's { definition, mode, steps, serviceProfile, connectors, connectionReferences, secrets }
 * (organization-host.mjs cloudFlow). Without runs this is executeFlowDefinition alone.
 * A Waiting answer carries runId; onRun(runId) is called once the run is started or resumed.
 * name: the flow's display name (the flow-run span name); sealed: a sealed parent run's child (tracing captures no payload);
 * target: the trigger row { entity, recordId } of a row-triggered run (the flow-run span's entity and record id).
 * Tracing: one flow-run span per run (or resume), ended with the run's status; a resume is an async segment parented by the
 * run's first span, which the trace store remembers as 'flow-run:<runId>' (never the run entry; after a restart a resume is a
 * new root). A run's seal (its own, or its parent's) is kept in the run entry, so its resume and children stay sealed.
 */
export async function runTrackedFlow(options) {
  const trace = { span: null, status: null, failure: null, sealed: false };
  try {
    return endFlowRun(trace, await trackedFlow(options, trace));
  } catch (error) {
    failFlowRun(trace, error);
    throw error;
  }
}
/**
 * When the writes of a run commit. Each Dataverse action is a request of its own: it is committed when it answers, and only
 * a change set is atomic (https://learn.microsoft.com/power-automate/dataverse/change-set). So between its actions a run
 * holds no transaction: a service that it calls sees its rows and can change them, it sees what others wrote meanwhile, and
 * the later write to a row stays. Recorded 2026-12-23 in two runs, also for a child flow; change sets are documented only.
 * A run that starts inside a transaction joins it instead: it must not commit what its caller has not committed.
 * Answers how one action commits (connector-runtime.mjs calls it), or null for a run that joins. commit: the host's own way.
 */
export const flowCommit = (store, commit = (fn) => store.transact(fn, { cloneResult: false, tracked: true })) =>
  store?.transact && !store.inTransaction?.() ? commit : null;
const ownCommit = ({ commit }) => (commit ? { commit } : {});
/** The flow-run span of an untracked run (exported-operations.mjs): fn's answer, synchronous when fn answers synchronously. */
export function traceFlowRun(store, meta, fn) {
  const trace = { span: flowRunSpan(store, meta), status: null, failure: null, sealed: Boolean(meta?.sealed) };
  if (!trace.span) return fn();
  const failed = (error) => {
    failFlowRun(trace, error);
    throw error;
  };
  let answer;
  try {
    answer = store.traces.run(trace.span, fn);
  } catch (error) {
    failed(error);
  }
  return typeof answer?.then === 'function'
    ? answer.then((value) => endFlowRun(trace, value), failed)
    : endFlowRun(trace, answer);
}
// The flow-run span (docs/design/tracing.md): actor kind flow; the trigger input only at level full. A resume (parent: the
// run's first span, null when it is no longer remembered: a new root) is an async segment of that run's trace, whatever
// context resumed it.
function flowRunSpan(
  store,
  {
    processId = null,
    name = null,
    trigger = null,
    depth = 0,
    input,
    resume = false,
    parent = null,
    sealed = false,
    target = null,
  },
) {
  const traces = store?.traces;
  if (!traces?.enabled) return null;
  const id = canonicalId(processId) || null;
  return traces.start({
    kind: 'flow-run',
    name: name || id || 'flow',
    module: 'flows',
    operation: 'run',
    actor: { kind: 'flow', id, name: name || null },
    // target: the trigger row { entity, recordId } of a row-triggered run (D-R3-1), so record filters find the run.
    entity: target?.entity ?? null,
    recordId: target?.recordId ?? null,
    // secure: a sealed run (no payload captured), so a reader sees why its input and output are absent.
    attributes: {
      processId: id,
      trigger,
      depth,
      ...(resume ? { resume: true } : {}),
      ...(sealed ? { secure: true } : {}),
    },
    ...(sealed ? {} : { input: () => input }),
    ...(resume ? { traceId: parent?.traceId ?? null, parentSpanId: parent?.spanId ?? null, async: true } : {}),
  });
}
// The failing action of a failed run on its flow-run span (D-R3-4): attribute failedAction (its path) and, unless the run is
// sealed, output.failedAction { action, iteration?, type, status, code, statusCode?, message }; error.action comes with the
// error.
function nameFailedAction({ span, sealed }, failed) {
  if (!failed) return;
  span.set({ failedAction: failed.action });
  if (!sealed) span.output(() => ({ status: 'Failed', failedAction: failed }));
}
// A run that threw (LocalFlowFailed, a Terminate failure, a provider error): the span fails with that error; a run cancelled
// before it answered its Response (FlowRunCancelled) ends cancelled.
function failFlowRun(trace, error) {
  if (!trace.span) return;
  if (error?.code === 'FlowRunCancelled') {
    trace.span.end({ status: 'cancelled', error, attributes: { status: 'Cancelled' } });
    return;
  }
  nameFailedAction(trace, error?.failedAction ?? null);
  trace.span.fail(error);
}
// Ends the flow-run span with the run's status (trace.status, else the answer's): Failed and TimedOut are errors (with the
// run's own error and failing action when a Response answered first: trace.failure), Cancelled is cancelled, a waiting run
// ends ok with waiting: true and a suspended event (its resume opens a new span).
function endFlowRun(trace, answer) {
  const { span, status } = trace;
  if (!span) return answer;
  const outcome = status ?? (typeof answer?.status === 'string' ? answer.status : 'Succeeded');
  if (outcome === 'Waiting')
    span.event('suspended', {
      attributes: { actionPath: answer.suspended?.actionPath ?? null, wait: answer.suspended?.wait?.kind ?? null },
    });
  const failed = ['Failed', 'TimedOut'].includes(outcome),
    failure = failed ? trace.failure : null,
    failedAction = failure?.failedAction ?? null;
  // At level full (never for a sealed run) the run's output: its outcome, the Response it answered and the failing action.
  if (failedAction) span.set({ failedAction: failedAction.action });
  if (!trace.sealed)
    span.output(() => ({
      status: outcome,
      ...(Number.isInteger(answer?.status) ? { response: { status: answer.status, body: answer.body ?? null } } : {}),
      ...(failedAction ? { failedAction } : {}),
    }));
  const spanStatus = () => {
    if (failed) return 'error';
    if (outcome === 'Cancelled') return 'cancelled';
    return 'ok';
  };
  span.end({
    status: spanStatus(),
    ...(failure?.error ? { error: failure.error } : {}),
    attributes: {
      status: outcome,
      ...(outcome === 'Waiting' ? { waiting: true } : {}),
      ...(Number.isInteger(answer?.status) ? { responseStatus: answer.status } : {}),
    },
  });
  return answer;
}
const within = (store, span, fn) => (span ? store.traces.run(span, fn) : fn());
// A child flow starts with a Button trigger or an HTTP request trigger. The callers that an HTTP trigger names are those of its
// URL: they do not restrict a parent flow (recorded 2026-12-24, two runs).
const childTriggerRefusal = (definition) =>
  ['manual', 'http'].includes(inspectFlowTrigger(definition).kind)
    ? null
    : new DataError(
        'A child flow needs a manual (Button) or an HTTP Request trigger.',
        400,
        'ChildFlowTriggerUnsupported',
      );
/**
 * Why a flow ({ definition, mode } or null) does not start as a child of another, or null. The activation does not count:
 * the local run starts a Draft child too. flow-readiness.mjs reports the same reasons.
 */
export function childFlowRefusal(flow) {
  if (!flow?.definition)
    return new DataError(
      'The child flow has no exported definition in the selected sources.',
      404,
      'ChildFlowNotFound',
    );
  if (['mock', 'disabled', 'handler'].includes(flow.mode))
    return new DataError(
      'The child flow is locally ' + flow.mode + '; only its exported definition can run as a child.',
      501,
      'ChildFlowNotExecutable',
    );
  return childTriggerRefusal(flow.definition);
}
// How a run ends that ran and gave no Response; every other error is a local reason why a child does not run or go on.
const WITHOUT_RESPONSE = new Set(['LocalFlowFailed', 'ActionFailed', 'LocalFlowTerminated', 'FlowRunCancelled']);
/**
 * The outputs of a parent's Workflow action whose child run ended with this error code and no Response (recorded 2026-12-24, two
 * runs), or null for an error that a hosted flow does not have.
 */
export const childWithoutResponse = (code, runId) =>
  WITHOUT_RESPONSE.has(code)
    ? {
        statusCode: 502,
        headers: {},
        body: {
          error: {
            code: 'NoResponse',
            message: `The server did not receive a response from an upstream server. Request tracking id '${runId}'.`,
          },
        },
      }
    : null;
// The outputs of a parent's Workflow action from the Response of its child, of the kind Http or PowerApp: the Response's own
// headers, then the content type of its body, and no body for an empty one (recorded 2026-12-24, two runs).
function childFlowAnswer({ status, headers, body }) {
  const type = headerValue(headers, 'content-type') === undefined ? responseContentType(body) : undefined;
  return {
    statusCode: status,
    headers: { ...headers, ...(type ? { 'Content-Type': type } : {}) },
    ...(body == null || body === '' ? {} : { body }),
  };
}
async function runTrackedChildFlow({
  target,
  body,
  canSuspend,
  sealedParent,
  runs,
  flowOf,
  depth,
  args,
  correlationId,
  commit,
  cancelled,
}) {
  if (depth + 1 > FLOW_MAX_DEPTH)
    throw new DataError('Child flows nest deeper than ' + FLOW_MAX_DEPTH + ' levels.', 400, 'ChildFlowDepthExceeded');
  const flow = typeof flowOf === 'function' ? flowOf(canonicalId(target)) : null;
  const refusal = childFlowRefusal(flow);
  if (refusal) throw refusal;
  let childId = null;
  const answer = await runTrackedFlow({
    onRun: (id) => (childId = id),
    runs,
    processId: target,
    name: flow.name ?? null,
    sealed: sealedParent,
    trigger: 'ChildFlow',
    flowOf,
    depth: depth + 1,
    definition: flow.definition,
    input: body,
    store: args.store,
    serviceProfile: flow.serviceProfile,
    steps: flow.steps,
    connectors: flow.connectors ?? args.connectors,
    connectionReferences: flow.connectionReferences,
    secrets: flow.secrets ?? args.secrets,
    diagnostic: args.diagnostic,
    limits: args.limits,
    context: { correlationId, initiatingUserId: args.context?.initiatingUserId ?? null },
    commit,
  }).catch((error) => {
    const unanswered = cancelled() ? null : childWithoutResponse(error?.code, childId);
    if (!unanswered) throw error;
    return { unanswered };
  });
  if (answer?.unanswered) return answer.unanswered;
  if (answer?.status === 'Skipped')
    throw new DataError(
      'The child flow did not start because its trigger conditions were false.',
      409,
      'ChildFlowNotStarted',
    );
  // The parent action ends with the child's Response (https://learn.microsoft.com/power-automate/create-child-flows): a child
  // that answered before it waits answers the parent now and keeps running. A child that waits before answering suspends the
  // parent on a wait of kind child: flow-runs.mjs records the ownership (parent run, child run) and the child's completion
  // resumes the parent; the child is never cancelled for it (a parent inside a loop suspends on its iteration's journal key). A parent that cannot
  // suspend (an untracked run) still cancels it.
  if (answer?.status === 'Waiting' && answer.response) return childFlowAnswer(answer.response);
  if (answer?.status === 'Waiting') {
    if (canSuspend) return { statusCode: 202, headers: {}, body: null, suspended: { kind: 'child', id: answer.runId } };
    await runs.cancel(answer.runId);
    throw new DataError(
      'A child flow that waits cannot resume a parent action that has no run id to suspend on (an untracked run); the child was cancelled.',
      501,
      'ChildFlowSuspendUnsupported',
    );
  }
  return childFlowAnswer(answer);
}
function restoreTrackedFlowRun(resumed, { resume, sealed, args, processId, name, target, trigger, trace }) {
  const {
    steps: resumedSteps,
    configured,
    input,
    correlationId,
    parameters,
    replay = [],
    journal: replayJournal = {},
    volatile = {},
    background = false,
    sealed: origin = false,
    depth = 0,
    chain = null,
  } = resumed;
  const steps = configured ?? resumedSteps;
  const runId = resume.runId;
  sealed ||= origin;
  const traces = args.store?.traces,
    first = traces?.enabled ? (traces.recall?.('flow-run:' + runId) ?? null) : null;
  // A resume keeps the name and trigger row of the run's first span (its target is not passed again).
  const firstSpan = first?.spanId ? traces.span(first.spanId) : null;
  trace.span = flowRunSpan(args.store, {
    processId,
    name: name ?? firstSpan?.name ?? null,
    target: target ?? (firstSpan?.entity ? { entity: firstSpan.entity, recordId: firstSpan.recordId } : null),
    sealed,
    trigger,
    depth,
    input,
    resume: true,
    parent: first,
  });
  // A resume the registry knows nothing about (after a restart) is the run's span from now on (D-M-4).
  if (!first?.traceId && trace.span?.traceId)
    traces.remember?.('flow-run:' + runId, { traceId: trace.span.traceId, spanId: trace.span.spanId ?? null });
  trace.sealed = sealed;
  return {
    steps,
    input,
    correlationId,
    parameters,
    replay,
    replayJournal,
    volatile,
    background,
    sealed,
    runId,
    depth,
    chain,
  };
}
// What a run sets on the store while it goes on (its trigger chain) is its own, also between its commits. The actions of a
// run that joined its caller's transaction end with that transaction, so none moves the point to which the caller rolls back.
async function inFlowRun(store, fn) {
  if (!store?.withOperationContext) return fn();
  if (!store.inTransaction()) return store.withOperationContext(fn, { fresh: true });
  const joined = store.pluginInTransaction;
  store.pluginInTransaction = true;
  try {
    return await fn();
  } finally {
    store.pluginInTransaction = joined;
  }
}
async function withFlowChain(store, chain, fn) {
  const outer = store.flowChain;
  store.flowChain = chain;
  try {
    return await fn();
  } finally {
    store.flowChain = outer;
  }
}
/* NOSONAR: single-pass routine, splitting it would change shared state */ async function trackedFlow(
  {
    runs = null,
    processId,
    name = null,
    sealed = false,
    trigger = null,
    commit,
    begin = (fn) => fn(),
    flowOf = runs?.flowOf ?? null,
    depth = 0,
    resume = null,
    onRun = null,
    target = null,
    ...args
  },
  trace,
) {
  if (!runs) {
    if (args.store?.traces?.enabled)
      sealed ||= flowSealed(args.definition, flowParameters(args.definition, args.store));
    trace.span = flowRunSpan(args.store, { processId, name, trigger, depth, input: args.input, sealed, target });
    trace.sealed = sealed;
    await begin(() => null);
    return inFlowRun(args.store, () =>
      within(args.store, trace.span, () =>
        executeFlowDefinition({
          ...args,
          sealed,
          context: { ...args.context, flow: { processId, name }, commit: flowCommit(args.store, commit) },
        }),
      ),
    );
  }
  const definitionHash = flowDefinitionHash(args.definition);
  let runId,
    steps = args.steps ?? {},
    input = args.input,
    correlationId = args.context?.correlationId ?? null,
    parameters,
    replay = [];
  // The non-secret parameter values are frozen at run start; a resume replays them instead of the current environment
  // variable values (assumed: a native run binds its parameter values once per run).
  // An on-demand run (context.background: no Response needed) keeps that context across a resume.
  let chained = (fn) => fn(),
    replayJournal = {},
    background = Boolean(args.context?.background),
    // The volatile draws of the run's earlier attempts (volatileDraw), kept with its suspension in the run store.
    volatileTape = {};
  // A resume replays the journal by iteration key (context.journal); the steps are the ones configured at start, so a first-iteration mock never stands in for a later iteration.
  if (resume) {
    const restored = restoreTrackedFlowRun(
      await runs.resume(resume.runId, resume.outcome, { definitionHash, waitId: resume.waitId }),
      {
        resume,
        sealed,
        args,
        processId,
        name,
        target,
        trigger,
        trace,
      },
    );
    steps = restored.steps;
    input = restored.input;
    correlationId = restored.correlationId;
    parameters = restored.parameters;
    replay = restored.replay;
    replayJournal = restored.replayJournal;
    volatileTape = restored.volatile;
    background = restored.background;
    runId = restored.runId;
    sealed = restored.sealed;
    // The run goes on at its own nesting depth and in its own trigger chain, so a wait never lifts either limit. Without a
    // chain it starts none: the caller of the resume lends it nothing.
    depth = restored.depth;
    chained = (fn) => withFlowChain(args.store, restored.chain, fn);
  } else {
    const declared = flowParameters(args.definition, args.store);
    parameters = declared.values;
    // The seal is computed at every level (it is kept in the run entry, which must not depend on the trace level).
    sealed ||= flowSealed(args.definition, declared);
    if (!triggerConditionsMet(args.definition, { input, parameters, store: args.store, sealed: () => sealed })) {
      args.diagnostic?.({
        code: 'FLOW_TRIGGER_SKIPPED',
        processId: canonicalId(processId),
        reason: 'TriggerConditionFalse',
      });
      return { status: 'Skipped', reason: 'TriggerConditionFalse' };
    }
    trace.span = flowRunSpan(args.store, { processId, name, trigger, depth, input, sealed, target });
    trace.sealed = sealed;
    const chain = args.store?.flowChain ?? null,
      started = await begin(() =>
        runs.start({
          processId: canonicalId(processId),
          trigger,
          input,
          correlationId,
          definitionHash,
          steps,
          parameters,
          background,
          sealed,
          secureInput: Object.values(args.definition?.triggers ?? {}).some(securedTrigger),
          depth,
          chain,
          target,
        }),
      );
    runId = started.id;
    if (trace.span?.traceId)
      args.store.traces.remember?.('flow-run:' + runId, {
        traceId: trace.span.traceId,
        spanId: trace.span.spanId ?? null,
      });
  }
  trace.span?.set({ runId });
  onRun?.(runId);
  // A child flow (action type Workflow) is its own tracked run, one level deeper. It commits as its parent does.
  const runChildFlow = (target, body, { canSuspend = false, sealed: sealedParent = false } = {}) =>
    runTrackedChildFlow({
      target,
      body,
      canSuspend,
      sealedParent,
      runs,
      flowOf,
      depth,
      args,
      correlationId,
      commit,
      cancelled: () => Boolean(signal?.aborted),
    });
  // The run's cancellation signal (runs.cancel aborts it) joins the caller's; outcome: the run's own end after a Response answered.
  const journal = [],
    cancel = runs.signalOf?.(runId) ?? null,
    signal =
      cancel && args.context?.signal
        ? AbortSignal.any([cancel, args.context.signal])
        : (cancel ?? args.context?.signal ?? null);
  let result,
    failure,
    outcome = null;
  try {
    result = await inFlowRun(args.store, () =>
      chained(() =>
        within(args.store, trace.span, () =>
          executeFlowDefinition({
            ...args,
            sealed,
            input,
            steps,
            ...(parameters ? { parameters } : {}),
            journal: (path, entry) => journal.push([path, entry]),
            onOutcome: (value) => {
              outcome = value;
            },
            context: {
              ...args.context,
              flow: { processId, name },
              ...(background ? { background } : {}),
              // A parent waits for the Response of its child flow, whatever the trigger of the child is.
              childFlow: runs.get(runId)?.triggertype === 'ChildFlow',
              // A request that stopped waiting for this run (flow-runs.mjs closeResponse) fails its Response action.
              ...(typeof runs.responseClosed === 'function'
                ? { responseClosed: () => runs.responseClosed(runId) }
                : {}),
              // A reset does not wait for a run between two actions: a run that is not recorded any more writes nothing more.
              ...(typeof runs.recorded === 'function' ? { removed: () => !runs.recorded(runId) } : {}),
              correlationId,
              runId,
              runChildFlow,
              replay,
              journal: replayJournal,
              volatile: volatileTape,
              ...(signal ? { signal } : {}),
              commit: flowCommit(args.store, commit),
            },
          }),
        ),
      ),
    );
  } catch (error) {
    failure = error;
  }
  if (runs.get(runId)?.status !== 'Running') {
    trace.status = runs.get(runId)?.status ?? null;
    if (failure) throw failure;
    return result;
  } // cancelled meanwhile: its status stays
  // One commit; a run cancelled just now has no journal to keep.
  if (journal.length)
    await args.store.transact(
      async () => {
        if (runs.get(runId)?.status !== 'Running') return;
        for (const [path, entry] of journal) await runs.journal(runId, path, entry);
      },
      { nested: true, tracked: true },
    );
  if (failure) {
    await runs.complete(
      runId,
      failure.code === 'FlowRunCancelled'
        ? { status: 'Cancelled' }
        : { status: 'Failed', error: recordedFailure(failure), failedAction: failure.failedAction ?? null },
    );
    throw failure;
  }
  if (result?.status === 'Waiting') {
    await runs.suspend(runId, {
      actionPath: result.suspended.actionPath,
      wait: result.suspended.wait,
      volatile: volatileTape,
    });
    return { ...result, runId };
  }
  // A Response answer is kept as the run's outputs, so a parent waiting on this run as its child resumes with it.
  if (result?.status === 'Cancelled') {
    await runs.complete(runId, { status: 'Cancelled' });
    return result;
  }
  // The run's outcome is its own: the Response answered the caller, a later failure still fails the run.
  trace.status = outcome?.status ?? 'Succeeded';
  trace.failure = outcome;
  await runs.complete(runId, {
    status: outcome?.status ?? 'Succeeded',
    ...(outcome?.error ? { error: recordedFailure(outcome.error), failedAction: outcome.failedAction ?? null } : {}),
    ...(Number.isInteger(result?.status) ? { outputs: childFlowAnswer(result) } : {}),
  });
  return result;
}
