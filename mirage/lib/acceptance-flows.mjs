// The keys an acceptance flow and each of its steps accept. A key the runner would ignore is refused before the run
// starts: a step that checks less than its author wrote must not pass.
import { closeMatches } from './close-matches.mjs';
import { assertKnownOptions, REMOVED_ACCEPTANCE_OPTIONS } from './known-options.mjs';
import { isLookupMatch } from './record-match.mjs';

const FLOW_KEYS = ['name', 'mode', 'steps', 'allowedHttpStatuses'];
const COMMON_KEYS = ['action', 'description', 'timeout', 'mutation', 'frame'];
// The locators in the order the runner prefers them, and the keys that only refine one of them.
const LOCATORS = ['selector', 'role', 'label', 'text'];
const LOCATOR_KEYS = [...LOCATORS, 'name', 'exact'];

const filled = (value) => typeof value === 'string' && value.trim() !== '';
// Playwright and the rich text controls also take a number as the text to look for.
const shownText = (value) => filled(value) || Number.isFinite(value);
const plainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const kinds = {
  boolean: [(value) => typeof value === 'boolean', 'true or false'],
  string: [(value) => typeof value === 'string', 'a string'],
  filled: [filled, 'a non-empty string'],
  shownText: [shownText, 'a non-empty text'],
  anyText: [(value) => typeof value === 'string' || Number.isFinite(value), 'a text'],
  option: [(value) => value !== undefined, 'the option to select'],
  integer: [Number.isInteger, 'an integer'],
  count: [(value) => Number.isInteger(value) && value >= 0, 'an integer of 0 or more'],
  strings: [(value) => Array.isArray(value) && value.every((item) => typeof item === 'string'), 'an array of strings'],
  fields: [plainObject, 'an object of column values'],
  // The runner compares part of a text; an empty or non-text value would match every record or none.
  parts: [(value) => plainObject(value) && Object.values(value).every(filled), 'an object of non-empty strings'],
  lookups: [
    (value) => plainObject(value) && Object.values(value).every(isLookupMatch),
    'an object of row IDs, { id, logical_name } or null',
  ],
  columns: [(value) => Array.isArray(value) && value.length > 0 && value.every(filled), 'an array of column names'],
  locator: [plainObject, 'an object with a selector, role, label or text'],
  frames: [
    (value) => filled(value) || (Array.isArray(value) && value.length > 0 && value.every(filled)),
    'a selector or an array of selectors',
  ],
};

const recordFilters = {
  fields: 'fields',
  contains: 'parts',
  lookups: 'lookups',
  empty: 'columns',
  count: 'count',
};
const record = {
  required: { entity: 'filled' },
  optional: { ...recordFilters, variable: 'filled', idColumn: 'filled' },
};

/** A program supplies its own table reader and gets the matches back, so no flow or variable keys apply. */
export function assertRecordQuery(query) {
  const call = 'waitForRecords(readRows, query)';
  assertKnownOptions(call, query, ['entity', ...Object.keys(recordFilters), 'timeoutMs', 'pollMs']);
  checkValues(call, query, record.required, true);
  checkValues(call, query, recordFilters);
  for (const key of ['timeoutMs', 'pollMs']) {
    const ms = query[key];
    if (ms !== undefined && (!Number.isInteger(ms) || ms < 1 || ms > 2 ** 31 - 1))
      throw new TypeError(`${call} takes an integer from 1 to 2147483647 as '${key}'.`);
  }
}

// The keys of each action, besides the common ones, with the kind of value each takes. `target` steps act on one element.
const ACTIONS = new Map(
  Object.entries({
    navigate: { required: { path: 'filled' }, optional: { waitUntil: 'filled', status: 'integer' } },
    load: {},
    reveal: { required: { selector: 'filled', trigger: 'locator' } },
    click: { target: true },
    fill: { target: true, required: { value: 'string' } },
    type: { target: true, required: { value: 'string' } },
    richtext: { required: { field: 'filled', value: 'anyText' }, optional: { mode: 'filled' } },
    richtextText: { required: { field: 'filled', value: 'shownText' }, optional: { mode: 'filled' } },
    select: { target: true, required: { value: 'option' } },
    check: { target: true, optional: { checked: 'boolean' } },
    visible: { target: true, optional: { visible: 'boolean' } },
    text: { target: true, optional: { value: 'shownText' } },
    value: { target: true, required: { value: 'string' }, optional: { contains: 'boolean' } },
    url: { required: { path: 'filled' }, optional: { queryName: 'filled', value: 'string', waitUntil: 'filled' } },
    settle: {},
    identity: { optional: { contactId: 'filled', roles: 'strings', waitUntil: 'filled' } },
    preset: { required: { id: 'filled' } },
    record,
    rememberRecord: record,
    waitRecord: record,
    screenshot: { optional: { name: 'filled' } },
  }),
);

/** Refuses values of another kind than `expected` names; a `required` key must be there. */
function checkValues(where, step, expected, required = false) {
  for (const [key, kind] of Object.entries(expected ?? {})) {
    const [valid, what] = kinds[kind];
    if (step[key] === undefined && !required) continue;
    if (!valid(step[key]))
      throw new TypeError(`${where} ${step[key] === undefined ? 'needs' : 'takes'} ${what} as '${key}'.`);
  }
}

/** Refuses a target without a locator, and locator keys the runner would ignore beside the one it uses. */
function checkLocator(where, target) {
  const given = (names) => names.filter((name) => target[name] !== undefined);
  const locators = given(LOCATORS);
  if (!locators.length) throw new TypeError(`${where} needs a selector, role, label or text.`);
  for (const name of [...locators, ...given(['name'])])
    if (!shownText(target[name])) throw new TypeError(`${where} takes a non-empty text as '${name}'.`);
  checkValues(where, target, { exact: 'boolean' });
  const [used, ...others] = locators;
  const ignored = [
    ...others,
    ...given(['name']).filter(() => used !== 'role'),
    ...given(['exact']).filter(() => used === 'selector'),
  ];
  const names = ignored.map((name) => `'${name}'`).join(' and ');
  if (ignored.length)
    throw new TypeError(
      `${where} would ignore ${names} beside '${used}'. ` +
        "An element is found by one of selector, role (with name), label or text; 'exact' does not apply to a " +
        "selector. Check the text of an element with the action 'text' and its 'value'.",
    );
}

// What a step of each action must add to its values to check anything at all.
const CHECKS = {
  text(where, step) {
    if (step.value === undefined && (step.selector !== undefined || (step.role !== undefined && !step.name)))
      throw new TypeError(`${where} needs the expected text as 'value'.`);
  },
  value(where, step) {
    if (step.contains && step.value === '')
      throw new TypeError(`${where} needs a non-empty 'value' with 'contains', because every value contains ''.`);
  },
  url(where, step) {
    if ((step.queryName === undefined) !== (step.value === undefined))
      throw new TypeError(`${where} needs 'queryName' and 'value' together.`);
  },
  reveal: (where, step) => {
    assertKnownOptions(`The trigger of ${where}`, step.trigger, LOCATOR_KEYS);
    checkLocator(`The trigger of ${where}`, step.trigger);
  },
};

/** Throws a TypeError that names the step and the key when the runner would ignore a key or could not check a value. */
export function assertAcceptanceStep(step, flowName, index) {
  const place = (action) => `step ${index + 1}${action} of flow '${flowName}'`;
  if (!plainObject(step)) throw new TypeError(`${place('')} must be an object with an action.`);
  const definition = ACTIONS.get(step.action);
  if (!definition) {
    const [nearest] = closeMatches(step.action, ACTIONS.keys());
    const hint = nearest ? ` (did you mean '${nearest}'?)` : '';
    throw new TypeError(
      `Unsupported acceptance action '${step.action}' in ${place('')}${hint}. ` +
        `Actions: ${[...ACTIONS.keys()].join(', ')}.`,
    );
  }
  const where = place(` (${step.action})`);
  const { target, required = {}, optional = {} } = definition;
  assertKnownOptions(where, step, [
    ...COMMON_KEYS,
    ...new Set([...(target ? LOCATOR_KEYS : []), ...Object.keys(required), ...Object.keys(optional)]),
  ]);
  checkValues(where, step, { frame: 'frames', ...optional });
  checkValues(where, step, required, true);
  if (target) checkLocator(where, step);
  if (Object.hasOwn(CHECKS, step.action)) CHECKS[step.action](where, step);
}

/** Validates every flow of a run before anything is written or started. */
export function validateAcceptanceFlows(flows) {
  if (!Array.isArray(flows) || !flows.length) throw new Error('Provide explicit acceptance flows.');
  for (const [index, flow] of flows.entries()) {
    if (!plainObject(flow) || !filled(flow.name))
      throw new TypeError(`Acceptance flow ${index + 1} must be an object with a non-empty name.`);
    const where = `Acceptance flow '${flow.name}'`;
    assertKnownOptions(where, flow, FLOW_KEYS, REMOVED_ACCEPTANCE_OPTIONS);
    if (![undefined, 'local', 'live'].includes(flow.mode))
      throw new TypeError(`${where} takes 'local' or 'live' as 'mode'.`);
    if (!Array.isArray(flow.steps)) throw new TypeError(`${where} needs an array of steps.`);
    if (
      flow.allowedHttpStatuses !== undefined &&
      !(Array.isArray(flow.allowedHttpStatuses) && flow.allowedHttpStatuses.every(Number.isInteger))
    )
      throw new TypeError(`${where} takes an array of HTTP statuses as 'allowedHttpStatuses'.`);
    for (const [step, definition] of flow.steps.entries()) assertAcceptanceStep(definition, flow.name, step);
  }
  return flows;
}
