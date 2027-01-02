// A plug-in step whose mode depends on the record (`cases` of its operation entry, mirage/docs/operations.md). The choice
// for one record is made once and kept with the record while the operation runs: the stage, the rules that model the step
// and its asynchronous job then agree, also when a later step changes the column that the case reads.
import { createHash } from 'node:crypto';
import { DataError } from './data-error.mjs';
import { compileFilter, expressionPaths, parseODataExpression } from './odata-query.mjs';
import { casesOf, casesText, conditionText } from './operation-keys.mjs';
import { copyStepConstructorSettings } from './plugin-constructor-configuration.mjs';
import { stepChoices } from './plugin-execution-lifetime.mjs';
import { pluginStepMatchesEntity } from './plugin-message-admission.mjs';
import { sdkValueToRecord } from './plugin-sdk-values.mjs';
import { systemClock } from './runtime-clock.mjs';

const same = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
const own = (object, name) => Object.hasOwn(object ?? {}, name);

/** The choices made for `record` in its running operation, by step id. One object, so its holders share later choices. */
export function choicesOf(record) {
  if (!stepChoices.has(record)) stepChoices.set(record, {});
  return stepChoices.get(record);
}

// A queued job can outlive its configuration: the cases it was decided with are named by their digest.
const digests = new WeakMap();
function digestOf(cases) {
  if (!digests.has(cases))
    digests.set(cases, createHash('sha256').update(JSON.stringify(cases)).digest('hex').slice(0, 16));
  return digests.get(cases);
}

const matches = (entry, item, { record, target }, now) =>
  (entry.message === undefined || same(entry.message, item.message)) &&
  (entry.stage === undefined || entry.stage === item.stage) &&
  (entry.targetHas ?? []).every((name) => own(target, name)) &&
  !(entry.targetLacks ?? []).some((name) => own(target, name)) &&
  (entry.when === undefined || compileFilter(entry.when, now)(record));

// The position of the first case the record meets, or null. A condition that fails is the failure of the step: falling
// back to the default could skip the code that validates the record.
function firstMatch(item, subject) {
  const now = (subject.store?.clock ?? systemClock).now();
  for (const [index, entry] of casesOf(item.configuration).entries())
    try {
      if (matches(entry, item, subject, now)) return { index };
    } catch (error) {
      return {
        failure: `Case ${index + 1} of plug-in step ${item.name ?? item.id} cannot be evaluated: ${error.message}`,
      };
    }
  return { index: null };
}

function withCase(item, index) {
  const { cases, ...otherwise } = item.configuration;
  const configuration = index === null ? { ...otherwise, mode: item.mode } : cases[index];
  const condition = index === null ? null : conditionText(configuration);
  return copyStepConstructorSettings(item, {
    ...item,
    mode: configuration.mode,
    configuration,
    stepCase: { case: index === null ? null : index + 1, condition, mode: configuration.mode },
  });
}

const caseFailure = (message) => new DataError(message, 500, 'LocalPluginCaseFailed');

/**
 * The step as it runs for one record: itself without cases, else with the mode of the first case that the record meets.
 * `record` is the pending row (the stored values under those of the Target), `target` the Target, and `choices` what was
 * already chosen for the record. The row is loaded for the write anyway, so this reads nothing. A condition that failed
 * is kept as the choice, so that its job fails too instead of asking a record that changed since.
 */
export function chosenStep(item, { record, target, choices = choicesOf(record), store }) {
  const cases = casesOf(item.configuration);
  if (!cases.length) return item;
  const digest = digestOf(cases);
  let choice = choices[item.id];
  if (choice?.digest !== digest) {
    choice = { digest, ...firstMatch(item, { record, target, store }) };
    choices[item.id] = choice;
  }
  if (choice.failure) throw caseFailure(choice.failure);
  return withCase(item, choice.index);
}

/** The pending row of each Target of a multiple message, as chosenStep takes them. */
export const caseRows = ({ targets = [], previousRecords = [], records = [], rowChoices = [] }) =>
  targets.map((entity, index) => {
    const target = sdkValueToRecord(entity);
    const record = records[index] ?? { ...previousRecords[index], ...target };
    return { record, target, choices: rowChoices[index] ?? choicesOf(record) };
  });

/**
 * { item } as `choose` decides it, or { item, failure } when it cannot be told. The choice is made before the first step
 * of the stage, from the record as it was sent. The failure counts only where the step runs: in its stage or in its job.
 */
export function decidedStep(item, choose) {
  try {
    return { item: choose(item) };
  } catch (error) {
    return { item, failure: error };
  }
}

/** A step of a multiple message runs once for all its Targets, so they have to choose the same mode. */
export function chosenGroupStep(item, rows, store) {
  if (!casesOf(item.configuration).length) return item;
  // Every row is decided before one of them can fail.
  const decided = rows.map((row) => decidedStep(item, () => chosenStep(item, { ...row, store })));
  const failed = decided.find(({ failure }) => failure);
  if (failed) throw failed.failure;
  const chosen = decided.map((entry) => entry.item);
  const [first] = chosen;
  const agrees = (other) =>
    other.mode === first.mode && (first.mode !== 'mock' || other.stepCase.case === first.stepCase.case);
  if (chosen.every(agrees)) return first ?? withCase(item, null);
  throw new DataError(
    `The Targets of this ${item.message} choose different modes for plug-in step ${item.name ?? item.id} ` +
      `(${[...new Set(chosen.map((entry) => entry.mode))].join(', ')}), and the step runs once for all of them. ` +
      'Send the records of each mode in a request of their own.',
    501,
    'LocalPluginCaseMixed',
  );
}

/**
 * Decides the steps of the single message for each record of a bulk request before the first step of the stage runs, as a
 * single request does. Without it a step of the multiple message could change the column that a case reads. `rows`
 * answers { record, target, choices } of each record.
 */
export function settleRowCases(steps, { store, entity, operation, stage, rows }) {
  const undecided = steps.filter(
    (item) =>
      casesOf(item.configuration).length &&
      item.enabled &&
      item.stage === stage &&
      same(item.message, operation) &&
      pluginStepMatchesEntity(item, entity, store),
  );
  if (!undecided.length) return;
  for (const row of rows()) for (const item of undecided) decidedStep(item, () => chosenStep(item, { ...row, store }));
}

/** What was chosen for this execution, for its finding. The text names the condition and no value of the record. */
export const choiceText = ({ case: number, condition, mode }) =>
  number === null ? `No case matches: the step runs as ${mode}.` : `Case ${number} (${condition}) chose ${mode}.`;

// The columns that the conditions of a case name; a lookup can be written as its _value property.
const columnsOf = ({ when, targetHas = [], targetLacks = [] }) => [
  ...new Set([
    ...(when
      ? expressionPaths(parseODataExpression(when, { dialect: 'extended' })).map(
          ([name]) => /^_(.+)_value$/.exec(name)?.[1] ?? name,
        )
      : []),
    ...targetHas,
    ...targetLacks,
  ]),
];
const conditionKey = ({ when, targetHas, targetLacks, message, stage }) =>
  JSON.stringify([when?.trim(), targetHas, targetLacks, message?.toLowerCase(), stage]);

// Why no record can meet the case at `index`, or null.
function impossible(item, cases, index, idColumn) {
  const { targetHas = [], targetLacks = [], message, stage } = cases[index];
  if (message !== undefined && !same(message, item.message)) return `the step is registered on ${item.message}`;
  if (stage !== undefined && stage !== item.stage) return `the step is registered at stage ${item.stage}`;
  const both = targetHas.filter((name) => targetLacks.includes(name));
  if (both.length) return `targetHas and targetLacks both name ${both.join(', ')}`;
  if (same(item.message, 'delete') && targetHas.some((name) => name !== idColumn))
    return 'the Target of a Delete has no columns';
  const key = conditionKey(cases[index]);
  const earlier = cases.slice(0, index).findIndex((entry) => conditionKey(entry) === key);
  return earlier < 0 ? null : `case ${earlier + 1} asks the same`;
}

/** The findings about the cases of the steps. `columns(table)` gives the names of its columns, or null when unknown. */
export function caseFindings(steps, columns) {
  const findings = [];
  for (const item of steps) {
    const cases = casesOf(item.configuration);
    const known = cases.length && item.entity ? columns(item.entity) : null;
    // An export names few of the platform's own columns of a standard table, so only the added ones are judged there.
    const judged = (name) => item.entity.includes('_') || name.includes('_');
    for (const [index, entry] of cases.entries()) {
      const report = (code, problem) =>
        findings.push({
          code,
          severity: 'warning',
          stepId: item.id,
          name: item.name ?? null,
          case: index + 1,
          message: `Case ${index + 1} (${conditionText(entry)}) of plug-in step ${item.name ?? item.id} ${problem}`,
        });
      const reason = impossible(item, cases, index, known?.idColumn);
      if (reason) report('PLUGIN_STEP_CASE_UNREACHABLE', `never matches: ${reason}.`);
      const unknown = known ? columnsOf(entry).filter((name) => judged(name) && !known.names.has(name)) : [];
      if (unknown.length)
        report(
          'PLUGIN_STEP_CASE_COLUMN_UNKNOWN',
          `names ${unknown.join(', ')}, which ${item.entity} does not have in the selected sources.`,
        );
    }
  }
  return findings;
}

/** The findings about rules that model a step with cases on another table: the rule cannot ask for its record. */
export const caseRuleFindings = (rules, stepOf) =>
  rules.flatMap((rule) =>
    (rule.pluginSteps ?? []).flatMap((name) => {
      const item = stepOf(name);
      if (!item || !casesText(item) || !item.entity || rule.entity === '*' || rule.entity === item.entity) return [];
      return [
        {
          code: 'PLUGIN_RULE_STEP_CASES_UNUSED',
          severity: 'warning',
          rule: rule.id ?? null,
          stepId: item.id,
          message: `Rule ${rule.id ?? rule.name} on ${rule.entity} models plug-in step ${item.name ?? item.id}, whose cases read records of ${item.entity}. The rule always applies.`,
        },
      ];
    }),
  );
