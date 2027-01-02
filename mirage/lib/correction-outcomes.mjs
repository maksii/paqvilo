// What a capture of the hosted site says of each correction that claims to match it, also of one whose record did not
// differ before: confirmed, contradicted, not-readable, not-captured or not-applied. It reads the field that the entry
// names and no other, and no text here holds a value.
import { replacesNothing } from './corrections-apply.mjs';
import { targetText } from './corrections-report.mjs';
import { VARIABLE, isRoleField, namesEverything } from './corrections.mjs';
import { INCOMPLETE_LINKS, roleIds } from './hosted-configuration.mjs';
import { portalField } from './portal-field.mjs';

const lower = (value) => String(value).toLowerCase();
// An entry that is not needed any more claims the same as one that applied: the run has its value.
const IN_FORCE = new Set(['applied', 'not-needed']);
// The first of these that one field has is the outcome of an entry with several.
const ORDER = ['contradicted', 'not-captured', 'not-readable', 'confirmed'];

const CONFIRMED = { outcome: 'confirmed' };
const contradicted = (why) => ({ outcome: 'contradicted', why });
const notReadable = (why) => ({ outcome: 'not-readable', why });
const notCaptured = (why) => ({ outcome: 'not-captured', why });
const OTHER_VALUE = 'the hosted site has another value';
const HIDDEN = 'the capture holds only a hash of the hosted value, and the whole value is another one';

/** The outcome of a compared row (hosted-comparison.mjs). */
function rowOutcome({ result, why, uncaptured, whitespace, links }) {
  if (result === 'not-readable') return uncaptured ? notCaptured(why) : notReadable(why);
  if (result === 'equal' || whitespace) return CONFIRMED;
  return contradicted(links ? 'the hosted site names another record' : OTHER_VALUE);
}

function rolesOutcome({ change, claim }, row, hosted, { localRole }) {
  const { text, incomplete } = hosted.values[row.field];
  const onHosted = new Set(
    text
      .split(',')
      .filter(Boolean)
      .map((id) => localRole(id) ?? id),
  );
  const own = claim.roles ?? roleIds(portalField(row.record, row.field));
  const found = own.filter((id) => onHosted.has(id)).length;
  if (change === 'include' && found === own.length) return CONFIRMED;
  if (change === 'exclude' && found) return contradicted('the hosted site assigns one of the roles');
  // What an incomplete list lacks proves nothing.
  if (incomplete) return notReadable(INCOMPLETE_LINKS[incomplete]);
  if (change === 'include') return contradicted('the hosted site does not assign every role');
  if (change === 'exclude') return CONFIRMED;
  return found === own.length && onHosted.size === own.length
    ? CONFIRMED
    : contradicted('the hosted site assigns other roles');
}

/** Whether a hosted list has what an entry adds, or lacks what it removes. */
function listOutcome({ change, members }, text) {
  const items = new Set((text ?? '').split(',').map((item) => item.trim()));
  const has = (item) => namesEverything(text) || items.has(item);
  if (change === 'include')
    return members.every(has) ? CONFIRMED : contradicted('the hosted list lacks an item that the entry adds');
  return members.some(has) ? contradicted('the hosted list has an item that the entry removes') : CONFIRMED;
}

/** Whether a hosted text or list has what this entry itself states, whatever other entries do to the field. */
function ownOutcome(entry, text) {
  if (entry.change !== 'replace') return listOutcome(entry, text);
  return replacesNothing(text ?? '', entry.claim.replace)
    ? CONFIRMED
    : contradicted('the hosted text does not have the wanted lines');
}

/** The text that the run has in the field of a row: a row of a web file holds only the hash of its content. */
function runText({ kind, field, record, values }) {
  const content = kind === 'webfile' && field === 'filecontent' ? record._suppliedFile?.content : undefined;
  return content === undefined ? values.export : content.toString('utf8');
}

function fieldOutcome(entry, row, hosted, context) {
  const { field } = row;
  if (field === 'statecode') {
    const state = hosted.values.statecode?.text ?? 'active';
    return state === row.values.export ? CONFIRMED : contradicted(`the record is ${state} on the hosted site`);
  }
  if (Object.hasOwn(hosted.values, field) && isRoleField(field)) return rolesOutcome(entry, row, hosted, context);
  const incomplete = hosted.values[field]?.incomplete;
  if (incomplete) return notReadable(INCOMPLETE_LINKS[incomplete]);
  // A content page that only names its root page says so too.
  if (field === 'isroot' && hosted.values.rootwebpageid && !hosted.values.isroot) return CONFIRMED;
  const compared = context.compareField(row, hosted);
  if (compared.binding?.hosted)
    return notReadable(`the hosted setting takes its value from the variable ${compared.binding.hosted}`);
  const whole = rowOutcome(compared);
  if (!['replace', 'include', 'exclude'].includes(entry.change)) return whole;
  // Another entry can have made the value that is equal: the claim of this one is then checked on that value.
  if (whole === CONFIRMED) return context.isShared(entry) ? ownOutcome(entry, runText(row)) : whole;
  // The other entries of the field, or none, decide about the rest of a text or a list.
  if (whole.outcome !== 'contradicted') return whole;
  const { secret, text } = hosted.values[field] ?? {};
  if (secret) return notReadable(HIDDEN);
  return ownOutcome(entry, text);
}

function recordOutcome(entry, context) {
  const { table } = entry.target;
  const [row] = entry.claim.rows;
  const why = context.unreadable(table);
  if (why) return why.uncaptured ? notCaptured(why.text) : notReadable(why.text);
  if (!row) return notCaptured('no value of this record is compared');
  const { hosted, unclear } = context.hostedOf(row.record);
  if (unclear) return notReadable(unclear);
  if (!hosted) {
    const hidden = context.missingWhy(table);
    if (hidden) return notReadable(hidden);
    return entry.change === 'active' && row.values.export === 'inactive'
      ? CONFIRMED
      : contradicted('the hosted site has no such record');
  }
  const outcomes = entry.claim.rows.map((item) => ({
    ...fieldOutcome(entry, item, hosted, context),
    field: item.field,
  }));
  const { field, ...worst } = outcomes.toSorted((a, b) => ORDER.indexOf(a.outcome) - ORDER.indexOf(b.outcome))[0];
  return entry.change === 'create' && worst.why ? { ...worst, why: `${field}: ${worst.why}` } : worst;
}

function variableOutcome({ target, claim }, { variables, isDefined }) {
  const row = variables.get(lower(target.record));
  if (!row) return notCaptured('the capture was taken without this variable');
  if (claim.valueless && row.result !== 'not-readable')
    return isDefined(target.record) ? CONFIRMED : contradicted('the hosted environment does not define it');
  return rowOutcome(row);
}

function outcomeOf(entry, context) {
  if (!IN_FORCE.has(entry.status)) return { outcome: 'not-applied', why: entry.message ?? entry.status };
  if (entry.target.table === VARIABLE) return variableOutcome(entry, context);
  return recordOutcome(entry, context);
}

const fieldKey = ({ target, record, field }) =>
  [target.table, record?.id ?? target.record, field].map((part) => lower(part)).join('\0');

/** `isShared(entry)`: whether another entry changed the same field of the same record in this run. */
function sharedFields(entries) {
  const applied = Map.groupBy(
    entries.filter(({ status }) => status === 'applied'),
    fieldKey,
  );
  return (entry) => (applied.get(fieldKey(entry)) ?? []).some(({ id }) => id !== entry.id);
}

/**
 * The outcome of each entry with `purpose: matches-live`. `entries` are those of correctedComparison, and `context` reads
 * the capture: `unreadable(kind)`, `missingWhy(kind)`, `hostedOf(record)`, `compareField(row, hosted)`, `localRole(id)`,
 * the compared `variables` by lower-case name and `isDefined(name)`.
 */
export function correctionOutcomes(entries, given) {
  const context = { ...given, isShared: sharedFields(entries) };
  return entries
    .filter(({ purpose }) => purpose === 'matches-live')
    .map((entry) => {
      const { id, status, change, target, field, record } = entry;
      return {
        id,
        ...outcomeOf(entry, context),
        status,
        change,
        target,
        ...(field ? { field } : {}),
        ...(record ? { record } : {}),
      };
    });
}

const place = ({ target, field }) => targetText(target, field);

/** A finding for each entry that the capture contradicts. */
export const contradictionFindings = (outcomes, { profile, environment }) =>
  outcomes
    .filter(({ outcome }) => outcome === 'contradicted')
    .map(({ id, why, ...entry }) => ({
      severity: 'warning',
      code: 'HOSTED_CORRECTION_CONTRADICTED',
      key: id,
      kind: 'correction',
      profile,
      environment,
      message: `The correction ${id} claims to match the hosted site and does not: ${place(entry)}: ${why}.`,
    }));

const WORDS = {
  confirmed: 'confirmed',
  contradicted: 'contradicted',
  'not-readable': 'not readable',
  'not-captured': 'not captured',
  'not-applied': 'not applied',
};

/** The lines of a report: one for each entry that is not confirmed, and the numbers. */
export function outcomeLines(outcomes) {
  if (!outcomes.length) return [];
  const count = (wanted) => outcomes.filter(({ outcome }) => outcome === wanted).length;
  return [
    ...outcomes
      .filter(({ outcome }) => outcome !== 'confirmed')
      .map((entry) => `  ${WORDS[entry.outcome].padEnd(12)}  correction ${entry.id} (${place(entry)}): ${entry.why}`),
    `  corrections that claim to match the hosted site: ${Object.entries(WORDS)
      .map(([outcome, word]) => `${count(outcome)} ${word}`)
      .join(', ')}.`,
  ];
}
